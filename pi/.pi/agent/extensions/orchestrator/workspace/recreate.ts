import { createHash, randomUUID } from 'node:crypto'
import { closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { active, git, type Run, type Workspace, type reviewPlan } from '../plans/binding.ts'
import { integration } from './integration.ts'
import { checkWorkspace, checkoutClean } from './worktrees.ts'
import { sensitivePath } from '../coordinator/actions.ts'

type Plan = ReturnType<typeof reviewPlan>
type Edit = { path: string; mode?: number; bytes?: Buffer }
const budget = 16 * 1024 * 1024
const digest = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')
const present = (file: string) => lstatSync(file, { throwIfNoEntry: false })
const plain = (path: string) => /^[\w.+@ -]+(?:\/[\w.+@ -]+)*$/.test(path) &&
  !path.split('/').some(s => ['.', '..', '.git'].includes(s.toLowerCase())) && !sensitivePath.test(path)

// Each intermediate component is checked before looking at the next. A
// symlink or file/directory replacement is not a transferable edit.
function parents(cwd: string, path: string, create = false) {
  for (const part of path.split('/').slice(0, -1)) {
    cwd = join(cwd, part)
    if (!present(cwd)) {
      if (!create) return false
      mkdirSync(cwd)
    }
    if (!present(cwd)?.isDirectory()) throw Error('Unsupported directory entry in ' + path)
  }
  return true
}

function trackedEdits(project: string, tree: Workspace): Edit[] {
  const { cwd, base } = tree
  const readGit = (...args: string[]) => git(cwd, '-c', 'diff.autoRefreshIndex=false', ...args)
  const paths = [...new Set([
    ...readGit('diff', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', '--no-renames', '--name-only', '-z', base, '--').split('\0'),
    ...readGit('ls-files', '-z', '--others', '--exclude-standard').split('\0'),
  ].filter(Boolean))].sort()
  if (paths.length > 160) throw Error('Too many files to recreate safely; preserve the original checkout and reconcile manually')
  let remaining = budget
  return paths.map(path => {
    if (!plain(path)) throw Error('Unsupported or sensitive worktree path; reconcile manually')
    const baseEntry = git(project, '--literal-pathspecs', 'ls-tree', '-z', base, '--', path)
    if (baseEntry && !/^100(?:644|755) blob /.test(baseEntry)) throw Error('Unsupported Git object at ' + path)
    const file = join(cwd, path)
    const stat = parents(cwd, path) && present(file)
    if (!stat && baseEntry) return { path }
    if (!stat || !stat.isFile() || stat.nlink !== 1 || stat.size > remaining)
      throw Error('Unsupported file or recreation byte limit at ' + path)
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW)
    try {
      const current = fstatSync(fd)
      if (current.ino !== stat.ino || current.dev !== stat.dev || current.size !== stat.size || current.mode !== stat.mode)
        throw Error('File changed while inspecting ' + path)
      const buffer = Buffer.alloc(current.size)
      // Bound the read even if someone appends after fstat.
      const size = readSync(fd, buffer, 0, buffer.length, 0)
      const after = fstatSync(fd)
      if (size !== current.size || after.size !== current.size || after.mtimeMs !== current.mtimeMs || after.ctimeMs !== current.ctimeMs)
        throw Error('File changed while inspecting ' + path)
      remaining -= size
      return { path, mode: current.mode & 0o777, bytes: buffer }
    } finally { closeSync(fd) }
  })
}

function editsIdentity(edits: Edit[]) {
  return edits.map(e => [e.path, e.mode, e.bytes && digest(e.bytes)])
}

function historyProof(project: string, tree: Workspace) {
  const common = realpathSync(git(project, 'rev-parse', '--path-format=absolute', '--git-common-dir'))
  const admin = tree.gitDir
  const ref = 'refs/heads/' + tree.branch
  const pointer = (name: string) => {
    const path = join(admin, name)
    const stat = present(path)
    if (!stat?.isFile() || stat.size > 4096) throw Error('Invalid worktree admin pointer')
    return readFileSync(path, 'utf8').trimEnd()
  }
  if (dirname(admin) !== join(common, 'worktrees') || realpathSync(admin) !== admin ||
      !['HEAD', 'gitdir', 'commondir', 'index'].every(name => present(join(admin, name))?.isFile()) ||
      git(project, '--git-dir=' + admin, 'rev-parse', '--path-format=absolute', '--git-common-dir') !== common ||
      pointer('gitdir') !== join(tree.cwd, '.git') ||
      pointer('HEAD') !== 'ref: ' + ref ||
      git(project, 'rev-parse', '--verify', ref) !== tree.base)
    throw Error('Worktree admin, branch or pinned base no longer matches the ownership receipt')
  const match = git(project, 'worktree', 'list', '--porcelain', '-z').split('\0\0').filter(entry => {
    const fields = entry.split('\0')
    return fields.includes('worktree ' + tree.cwd) || fields.includes('branch ' + ref)
  })
  if (match.length !== 1 || !['worktree ' + tree.cwd, 'branch ' + ref, 'HEAD ' + tree.base].every(field => match[0].split('\0').includes(field)))
    throw Error('Worktree ownership is ambiguous')
  const adminGit = (...args: string[]) => git(project, '--git-dir=' + admin, '-c', 'diff.autoRefreshIndex=false', ...args)
  if (adminGit('diff', '--cached', '--raw', '--ignore-submodules=none', tree.base, '--') ||
      /(?:^|\0)[a-zS] /.test(adminGit('ls-files', '-v', '-z')))
    throw Error('Staged, conflicted or hidden files require manual worktree reconciliation')
}

export function recreation(directory: string, plan: Plan, run: Run, id: string) {
  const tree = run.workspaces.find(w => w.packageId === id)
  if (run.approval?.fingerprint !== plan.fingerprint || !tree || !plan.packages.some(p => p.id === id) ||
      run.milestones.some(m => m.packageId === id) ||
      run.attempts.some(a => a.packageId === id && (active(a) || a.resolveInputs ||
        a.repair?.status === 'pending' || a.repair?.status === 'unconfirmed')))
    throw Error('Recreation needs an approved, idle, unintegrated package with a recorded checkout')
  const parent = join(realpathSync(directory), 'worktrees')
  const main = integration(directory, plan)
  if (!main || dirname(tree.cwd) !== parent || realpathSync(parent) !== parent ||
      tree.branch !== `${main.prefix}/${basename(tree.cwd)}` || !basename(tree.cwd).startsWith(id.toLowerCase() + '-'))
    throw Error('Worktree is outside the recorded project ownership boundary')
  const stat = present(tree.cwd)
  if (stat && (!stat.isDirectory() || checkWorkspace(plan.cwd, tree) !== tree.base))
    throw Error('Foreign worktree or unexpected history; reconcile manually')
  historyProof(plan.cwd, tree)
  const edits = stat ? trackedEdits(plan.cwd, tree) : []
  const token = digest(JSON.stringify([plan.fingerprint, tree, !!stat, editsIdentity(edits), run.paused,
    run.attempts.filter(a => a.packageId === id), run.rounds.filter(r => r.packageId === id),
    run.corrections.filter(c => c.packageId === id).length]))
  return { tree: { ...tree }, parent, prefix: main.prefix, missing: !stat, edits, token }
}

export function verifyRecreated(plan: Plan, tree: Workspace, state: ReturnType<typeof recreation>) {
  if (checkWorkspace(plan.cwd, tree) !== state.tree.base) throw Error('Replacement checkout moved')
  historyProof(plan.cwd, tree)
  if (JSON.stringify(editsIdentity(trackedEdits(plan.cwd, tree))) !== JSON.stringify(editsIdentity(state.edits)))
    throw Error('Recreated checkout does not contain the exact supported changes')
}

export function recreateCheckout(plan: Plan, state: ReturnType<typeof recreation>) {
  const { tree, parent, prefix, edits } = state
  const name = `${tree.packageId.toLowerCase()}-recreated-${randomUUID()}`
  const cwd = join(parent, name)
  const branch = `${prefix}/${name}`
  if (realpathSync(parent) !== parent) throw Error('Worktree parent changed before recreation')
  historyProof(plan.cwd, tree)
  if (present(cwd) || git(plan.cwd, 'branch', '--list', branch)) throw Error('Recreation destination collision; nothing was overwritten')
  try {
    mkdirSync(cwd, { mode: 0o700 })
    git(plan.cwd, '-c', 'core.hooksPath=/dev/null', 'worktree', 'add', '-b', branch, cwd, tree.base)
    const next = { packageId: tree.packageId, cwd, branch, gitDir: realpathSync(git(cwd, 'rev-parse', '--absolute-git-dir')), base: tree.base }
    if (checkWorkspace(plan.cwd, next) !== tree.base || !checkoutClean(cwd)) throw Error('New checkout is not clean at the pinned base')
    for (const edit of edits) {
      parents(cwd, edit.path, true)
      const path = join(cwd, edit.path)
      const existing = present(path)
      if (existing && (!existing.isFile() || existing.nlink !== 1)) throw Error('Unsafe destination for ' + edit.path)
      if (!edit.bytes) unlinkSync(path) // A tracked deletion, only in the proof-checked fresh checkout.
      else {
        const fd = openSync(path, constants.O_NOFOLLOW | constants.O_WRONLY |
          (existing ? constants.O_TRUNC : constants.O_CREAT | constants.O_EXCL), edit.mode)
        try {
          writeFileSync(fd, edit.bytes)
          fchmodSync(fd, edit.mode!)
        } finally { closeSync(fd) }
      }
    }
    verifyRecreated(plan, next, state)
    return next
  } catch (error) {
    throw Error(`Recreation failed: ${error instanceof Error ? error.message : String(error)}. Original receipt retained; inspect any partial new checkout at ${cwd}.`)
  }
}
