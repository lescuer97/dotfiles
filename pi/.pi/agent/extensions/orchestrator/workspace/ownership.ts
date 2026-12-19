import { constants, copyFileSync, mkdirSync, lstatSync, readFileSync, readdirSync, realpathSync, unlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { execFileSync } from 'node:child_process'
import { dirname, join, relative, resolve } from 'node:path'
import { git, type Workspace } from '../plans/binding.ts'

function snapshot(cwd: string, path: string) {
  const full = resolve(cwd, path)
  if (relative(cwd, full) !== path || !path || path.startsWith('../') || path === '..' ||
      path.split('/').some(part => part.toLowerCase() === '.git') || realpathSync(full) !== full) throw Error('Unsafe path')
  const s = lstatSync(full, { bigint: true })
  if (!s.isFile() || s.nlink !== 1n || s.size > 1_000_000n) throw Error('Expected isolated file')
  const id = [s.dev, s.ino, s.birthtimeNs, s.mtimeNs, s.ctimeNs].join('/')
  return { id, times: [s.birthtimeNs, s.mtimeNs, s.ctimeNs].map(t => Number(t / 1000000n)), bytes: readFileSync(full) }
}

function inspect(w: Workspace, original: string, expected?: string) {
  const { cwd } = w
  if (original === expected || git(cwd, 'rev-parse', '--show-toplevel') !== cwd ||
      realpathSync(git(cwd, 'rev-parse', '--absolute-git-dir')) !== w.gitDir ||
      git(cwd, 'symbolic-ref', 'HEAD') !== 'refs/heads/' + w.branch || git(cwd, 'rev-parse', 'HEAD') !== w.base) {
    throw Error('Workspace changed')
  }
  for (const path of expected === undefined ? [original] : [original, expected]) {
    if (git(cwd, '--literal-pathspecs', 'ls-files', '-z', '--others', '--exclude-standard', '--', path) !== path + '\0') {
      throw Error('Expected untracked output')
    }
  }
  const a = snapshot(cwd, original)
  if (expected === undefined) return { ...a, expectedId: undefined }
  const b = snapshot(cwd, expected)
  if (a.id === b.id || !a.bytes.equals(b.bytes)) throw Error('Outputs differ')
  return { ...a, expectedId: b.id }
}

function transcript(directory: string, runId: string, cwd: string, path: string, file: ReturnType<typeof inspect>) {
  const metaPath = join(directory, 'subagent-artifacts', runId + '_worker_meta.json')
  if (realpathSync(metaPath) !== metaPath) return false
  const meta = JSON.parse(readFileSync(metaPath, 'utf8'))
  if (meta.runId !== runId || meta.agent !== 'worker' || meta.exitCode !== 0 ||
      !/^[a-f0-9-]{36}$/.test(meta.parentSessionId)) return false
  const parents = readdirSync(directory, { withFileTypes: true })
    .filter(e => e.isDirectory() && e.name.endsWith('_' + meta.parentSessionId))
  if (parents.length !== 1) return false
  const parent = join(directory, parents[0].name)
  const session = join(parent, runId, 'run-0', 'session.jsonl')
  if (realpathSync(session) !== session || lstatSync(session).size > 16_000_000) return false
  const [header, ...events] = readFileSync(session, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  if (header.type !== 'session' || header.cwd !== cwd || header.parentSession !== parent + '.jsonl') return false
  let absent = 0
  let proven = false
  for (let i = 0; i < events.length; i++) {
    const event = events[i]
    if (event.message?.role !== 'assistant') continue
    const calls = event.message.content.filter((item: { type: string }) => item.type === 'toolCall')
    for (const call of calls) {
      const arg = call.arguments
      if (call.name !== 'ls' && call.name !== 'write') continue
      if (call.name === 'ls' ? arg.path !== dirname(path) : arg.path !== path) continue
      const next = events[i + 1]
      const result = next?.message
      if (calls.length !== 1 || !call.id || next?.parentId !== event.id || result?.role !== 'toolResult' ||
          result.toolName !== call.name || result.toolCallId !== call.id || result.content.length !== 1) return false
      const text = result.content[0].text
      const end = Date.parse(next.timestamp)
      if (call.name === 'ls') {
        if (result.isError === true && text === 'Path not found: ' + join(cwd, arg.path)) absent = end
        continue
      }
      const start = Date.parse(event.timestamp)
      if (proven || !absent || !(start >= absent && start - absent < 60000 && end >= start && end - start < 5000) ||
          result.isError !== false || text !== 'Successfully wrote to ' + path ||
          typeof arg.content !== 'string' || !file.bytes.equals(Buffer.from(arg.content)) ||
          !file.times.every(t => t >= start && t <= end)) return false
      proven = true
    }
  }
  return proven
}

function proof(workspace: Workspace, original: string, expected: string | undefined, runIds: string[]) {
  try {
    const w = { ...workspace }
    const file = inspect(w, original, expected)
    const home = process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent')
    const root = realpathSync(join(home, 'sessions'))
    let owner: { directory: string; runId: string } | undefined
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const directory = join(root, entry.name)
      for (const runId of new Set(runIds)) {
        if (!/^[a-f0-9-]{36}$/.test(runId)) continue
        try {
          if (!transcript(directory, runId, w.cwd, original, file)) continue
        } catch { continue }
        if (owner) return
        owner = { directory, runId }
      }
    }
    if (!owner) return
    const { directory, runId } = owner
    return {
      evidence: 'Worker ' + runId + ' created ' + original + ' after confirming its directory was absent.' +
        (expected ? ' Exact duplicate of ' + expected + '.' : ''),
      file,
      remove(destination = expected) {
        if (!transcript(directory, runId, w.cwd, original, file)) throw Error('Worker evidence changed')
        const now = inspect(w, original, destination)
        if (now.id !== file.id || (expected !== undefined && now.expectedId !== file.expectedId) || !now.bytes.equals(file.bytes)) throw Error('Outputs changed')
        unlinkSync(join(w.cwd, original))
      },
    }
  } catch { /* Missing workspace or artifact evidence is never permission to remove a file. */ }
  return undefined
}

export function proveDuplicate(workspace: Workspace, original: string, expected: string, runIds: string[]) {
  if (!expected) return
  const p = proof(workspace, original, expected, runIds)
  if (p) return { remove: () => p.remove(), evidence: p.evidence }
}

export function proveOwned(workspace: Workspace, original: string, runIds: string[]) {
  const w = { ...workspace }
  const p = proof(w, original, undefined, runIds)
  if (!p) return
  return {
    evidence: p.evidence,
    move(expected: string) {
      const dest = resolve(w.cwd, expected)
      if (!expected || relative(w.cwd, dest) !== expected || expected === '..' || expected.startsWith('../') ||
          expected.split('/').some(part => part.toLowerCase() === '.git') ||
          git(w.cwd, '--literal-pathspecs', 'ls-files', '-z', '--', expected)) throw Error('Unsafe destination')
      try {
        execFileSync('git', ['check-ignore', '-q', '--', expected], { cwd: w.cwd, stdio: 'pipe' })
        throw Error('Ignored destination')
      } catch (e) { if ((e as {status?: number}).status !== 1) throw e }
      if (inspect(w, original).id !== p.file.id) throw Error('Source changed')
      let dir = w.cwd
      for (const part of expected.split('/').slice(0, -1)) {
        dir = join(dir, part)
        try { mkdirSync(dir) } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e }
        if (!lstatSync(dir).isDirectory() || realpathSync(dir) !== dir) throw Error('Unsafe parent directory')
      }
      copyFileSync(join(w.cwd, original), dest, constants.COPYFILE_EXCL)
      p.remove(expected)
    },
  }
}
