import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { git, type Source } from './binding.ts'

const hash = (value: string) => createHash('sha256').update(value).digest('hex')

function checkedPath(source: Source) {
  const path = relative(source.cwd, resolve(source.cwd, source.path))
  if (!path || isAbsolute(path) || path === '..' || path.startsWith('..' + sep)) throw Error('Plan outside checkout')
  return path
}

export function projectAt(cwd: string) {
  const checkout = realpathSync(git(cwd, 'rev-parse', '--show-toplevel'))
  const worktrees = git(checkout, 'worktree', 'list', '--porcelain', '-z').split('\0\0')
    .map(record => record.split('\0')[0].slice('worktree '.length))
  const primary = realpathSync(worktrees[0])
  const home = process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent')
  const directory = resolve(existsSync(home) ? realpathSync(home) : home, 'orchestrator', hash(primary))
  return projectFrom({checkout, primary, directory, home, worktrees})
}

export function projectFrom(paths: {checkout: string; primary: string; directory: string; home: string; worktrees: string[]}) {
  const {checkout, primary, directory, home, worktrees} = paths
  const checkouts = new Set(worktrees)
  function location(source: Source) {
    const path = checkedPath(source)
    let key = hash(source.cwd === primary ? path : source.cwd + '\0' + path)
    // Keep retired sessions at their original paths so linked worktrees and evidence remain valid.
    while (existsSync(join(directory, key, 'cancelled.json'))) key = hash(key)
    return join(directory, key)
  }

  function validate(source: Source): Source {
    const path = join(source.cwd, checkedPath(source))
    if (!checkouts.has(source.cwd) ||
        realpathSync(path) !== path || !statSync(path).isFile() ||
        git(source.cwd, 'rev-parse', '--show-toplevel') !== source.cwd ||
        (source.cwd !== checkout && git(source.cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir') !==
          git(checkout, 'rev-parse', '--path-format=absolute', '--git-common-dir'))) {
      throw Error('Invalid orchestration registration')
    }
    return { cwd: source.cwd, path }
  }

  function read(run: string) {
    const file = join(run, 'source.json')
    if (realpathSync(file) !== file) throw Error('Unexpected registration path')
    const entry = validate(JSON.parse(readFileSync(file, 'utf8')).source)
    if (location(entry) !== run) throw Error('Registration moved')
    return entry
  }

  function registered(onInvalid?: (directory: string, error: unknown) => void): Source[] {
    if (!existsSync(directory)) return []
    return readdirSync(directory).filter(name => /^[a-f0-9]{64}$/.test(name) &&
      existsSync(join(directory, name, 'source.json')) && !existsSync(join(directory, name, 'cancelled.json'))).sort().flatMap(name => {
        const run = join(directory, name)
        try {
          return [read(run)]
        } catch (error) {
          if (!onInvalid) throw error
          onInvalid(run, error)
          return []
        }
      })
  }

  function save(source: Source) {
    const entry = { source: validate(source) }
    const run = location(source)
    mkdirSync(run, { recursive: true, mode: 0o700 })
    if (realpathSync(run) !== run) throw Error('Unexpected registration directory')
    const temp = join(run, randomUUID() + '.tmp')
    writeFileSync(temp, JSON.stringify(entry), { mode: 0o600, flag: 'wx' })
    renameSync(temp, join(run, 'source.json'))
  }

  const run = dirname(dirname(checkout))
  const root = dirname(run) === directory && dirname(checkout) === join(run, 'worktrees') &&
    existsSync(join(run, 'source.json')) ? read(run).cwd : checkout

  function discover(): Source[] {
    const drafts: Source[] = []
    for (const project of new Set([root, primary])) {
      const scratch = join(project, '.scratch')
      if (!existsSync(scratch) || realpathSync(scratch) !== scratch || !statSync(scratch).isDirectory()) continue
      for (const item of readdirSync(scratch, { withFileTypes: true })) {
        if (!item.isDirectory()) continue
        const path = join(scratch, item.name, 'README.md')
        if (existsSync(path) && realpathSync(path) === path && statSync(path).isFile()) drafts.push({ cwd: project, path })
      }
    }
    return drafts.sort((a, b) => a.path.localeCompare(b.path))
  }
  return { paths, root, home, directory, discover, registered, save, location }
}
