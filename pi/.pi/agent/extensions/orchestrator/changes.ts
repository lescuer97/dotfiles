import { spawn, spawnSync } from 'node:child_process'
import { lstatSync, realpathSync } from 'node:fs'
import { resolve, sep } from 'node:path'
import { git, type Workspace } from './binding.ts'
import type { Row } from './board.ts'
import { reviewPaths } from './review.ts'

const diffOptions = ['--no-ext-diff', '--no-textconv', '--no-color', '--no-renames']
const sensitive = /(^|\/)(\.env($|\.)|\.npmrc$|id_rsa$|credentials\.json$)|\.(pem|key|p12)$|[\x00-\x1f\x7f]/i

export function editable(cwd: string, file: string) {
  try {
    return file.startsWith(realpathSync(cwd) + sep) && realpathSync(file) === file &&
      lstatSync(file).isFile() && !sensitive.test(file.slice(cwd.length + 1))
  } catch { return false }
}

export async function editFile(cwd: string, path: string): Promise<void> {
  const file = resolve(cwd, path)
  if (!editable(cwd, file)) throw Error('Select a regular, non-sensitive file inside this worktree')
  const [editor, ...args] = (process.env.EDITOR?.trim() || 'nvim').split(/\s+/)
  await new Promise<void>((complete, fail) => {
    const child = spawn(editor, [...args, '--', file], { cwd, stdio: 'inherit' })
    child.on('error', fail)
    child.on('close', code => code === 0 ? complete() : fail(Error('Editor exited with status ' + code)))
  })
}

function patch(cwd: string, revisions: string[], name: string, added: boolean) {
  if (sensitive.test(name)) return ['Sensitive or unsafe path. Preview withheld.']
  if (added && !editable(cwd, resolve(cwd, name))) return ['Cannot preview this untracked file.']
  const range = added ? ['--no-index', '--', '/dev/null', name] : [...revisions, '--', name]
  const result = spawnSync('git', ['--no-replace-objects', '--literal-pathspecs', 'diff', ...diffOptions, ...range],
    { cwd, encoding: 'utf8', maxBuffer: 512 * 1024 })
  if (result.error || (result.status !== 0 && !(added && result.status === 1))) {
    return ['Diff unavailable or larger than 512 KiB. Inspect separately before approving.']
  }
  return result.stdout.split('\n')
}

function files(cwd: string, revisions: string[], names: string[], added = new Set<string>()): Row[] {
  return names.map(name => {
    const file = resolve(cwd, name)
    const open = revisions.length === 1 && editable(cwd, file)
    // Only materialize the selected file. Reopening the view refreshes its diff.
    let lines: string[] | undefined
    return {
      id: 'diff:' + revisions.join(':') + ':' + name,
      label: (added.has(name) ? '+ ' : '') + name,
      level: 1,
      action: open ? 'file ' + file : undefined,
      get details() {
        return lines ??= [name, open ? 'Enter to open in editor' : 'Read only', '',
          ...patch(cwd, revisions, name, added.has(name))]
      },
    }
  })
}

export function changes(workspace: Workspace): Row[] {
  const { cwd, base, packageId } = workspace
  const { all, added } = reviewPaths(workspace)
  return [{
    id: 'changes:' + packageId, label: 'Changes · ' + all.length, tone: 'accent',
    details: [packageId + ' · Working tree', cwd, 'Base ' + base, '',
      ...all.map(name => (added.includes(name) ? '+ ' : '  ') + name)],
  }, ...files(cwd, [base], all, new Set(added))]
}

export function deliveryRows(cwd: string, head: string, tip: string): Row[] {
  for (const hash of [head, tip]) {
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(hash)) throw Error('Expected a full commit ID')
  }
  const args = ['diff', ...diffOptions]
  const names = git(cwd, ...args, '--name-only', '-z', head, tip, '--').split('\0').filter(Boolean)
  const stats = git(cwd, ...args, '--stat', head, tip, '--')
  return [{
    id: 'delivery:' + tip, label: 'Final diff · ' + names.length, tone: 'good',
    details: ['Integrated changes', head + ' → ' + tip, '', ...stats.split('\n')],
  }, ...files(cwd, [head, tip], names)]
}
