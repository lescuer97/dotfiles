import { prepareFinalBranch, finalBranch } from './final-branch.ts'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, linkSync, lstatSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { active, git, reviewPlan, type Source, type Workspace } from '../plans/binding.ts'
import { clean, type Context } from '../host.ts'
import { integration } from '../workspace/integration.ts'
import type { inspectExecution } from '../execution/scheduler.ts'
import { checkWorkspace, pinnedClean } from '../workspace/worktrees.ts'

type State = Awaited<ReturnType<typeof inspectExecution>>

// Git status alone skips ignored files, clean filters and some index flags.
// Require literal blob equality before removing even a generated worktree.
function exactTree(cwd: string, commit: string) {
  const files = new Map<string, string>()
  for (const entry of git(cwd, 'ls-tree', '-rz', commit).split('\0').filter(Boolean)) {
    const [mode, kind, oid] = entry.slice(0, entry.indexOf('\t')).split(' ')
    const path = entry.slice(entry.indexOf('\t') + 1)
    if (kind !== 'blob' || files.has(path)) throw Error('Unsupported reviewed tree')
    files.set(path, mode + ' ' + oid)
  }
  const ignored = new Set(git(cwd, 'ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory')
    .split('\0').filter(Boolean).map(path => path.replace(/\/$/, '')))
  function visit(base: string) {
    for (const name of readdirSync(join(cwd, base))) {
      const path = join(base, name)
      if (path === '.git' || ignored.has(path)) continue
      const full = join(cwd, path)
      const stat = lstatSync(full)
      if (stat.isDirectory()) {
        visit(path)
        continue
      }
      if (!files.has(path) || !(stat.isSymbolicLink() || stat.isFile())) throw Error('Extra or ignored path: ' + path)
      const data = stat.isSymbolicLink() ? readlinkSync(full, 'buffer') : readFileSync(full)
      const mode = stat.isSymbolicLink() ? '120000' : stat.mode & 0o100 ? '100755' : '100644'
      const hash = createHash(commit.length === 64 ? 'sha256' : 'sha1')
        .update('blob ' + data.length + '\0').update(data).digest('hex')
      if (files.get(path) !== mode + ' ' + hash) throw Error('Unreviewed change: ' + path)
      files.delete(path)
    }
  }
  visit('')
  if (files.size) throw Error('Missing reviewed files')
  return ignored.size > 0
}

type Mode = 'accept' | 'reject'
type Finish = {
  mode: Mode
  fingerprint: string
  tip: string
  prefix: string
  kept: string[]
  delivery?: ReturnType<typeof prepareFinalBranch>
}

// A full disk or interrupted write must never expose a partial JSON receipt.
function publishReceipt(path: string, value: unknown) {
  const temp = path + '.' + randomUUID()
  try {
    writeFileSync(temp, JSON.stringify(value), { mode: 0o600, flag: 'wx' })
    linkSync(temp, path)
  } finally { rmSync(temp, { force: true }) }
}

export function pendingFinish(directory: string): Finish | undefined {
  const path = join(directory, 'finish.json')
  if (existsSync(path)) return JSON.parse(readFileSync(path, 'utf8'))
}

export async function finishLocal(source: Source, directory: string, state: State, ui: Context['ui'], mode: Mode) {
  const plan = reviewPlan(source)
  const tip = state.milestones.at(-1)?.tip
  if (!tip || state.attempts.some(active) || plan.packages.some(p => !state.milestones.some(m => m.packageId === p.id))) {
    throw Error('Finish every package and wait for agents to exit')
  }
  const { cwd, fingerprint } = plan
  const root = join(realpathSync(directory), 'worktrees')
  const main = join(root, 'main')
  const pending = pendingFinish(directory)
  if (pending && (pending.mode !== mode || pending.fingerprint !== fingerprint || pending.tip !== tip))
    throw Error('Resume the original delivery decision')
  const prefix = pending?.prefix ?? integration(directory, plan, tip)?.prefix ?? ''
  if (!prefix || !/^orchestrator\/[a-f0-9]{16}$/.test(prefix) || plan.head !== state.milestones[0].target)
    throw Error('Expected the original reviewed integration checkout')
  const accept = mode === 'accept'
  const final = state.milestones.some(m => !m.noChange) ? finalBranch(fingerprint) : undefined
  const listed = (branch: string) => git(cwd, 'branch', '--list', branch)
  const kept: string[] = []
  const removals = new Map<string, string>()
  function inspect(path: string, branch: string, commit: string) {
    if (existsSync(path) && exactTree(path, commit)) kept.push(path)
    else removals.set(branch, commit)
  }
  function verify(w: Workspace) {
    const m = state.milestones.find(item => item.packageId === w.packageId)
    if (!m || dirname(w.cwd) !== root || !w.branch.startsWith(prefix + '/wp') || !/^wp[0-9]+-[a-z0-9-]+$/.test(w.branch.slice(prefix.length + 1))) throw Error('Not an owned package checkout')
    if (m.noChange) {
      if (m.commitCount !== 0 || m.noChange.base !== w.base || git(cwd, 'merge-base', w.base, m.tip) !== w.base ||
          (existsSync(w.cwd) ? !pinnedClean(cwd, w) || existsSync(join(w.gitDir, 'locked')) : !pending))
        throw Error('No-change package checkout moved, dirty or locked')
      inspect(w.cwd, w.branch, w.base)
      return w.base
    }
    const parents = git(cwd, 'show', '-s', '--format=%P', m.tip).split(' ')
    const commit = parents.length === 2 ? parents[1] : m.tip
    const count = m.commitCount
    if (!Number.isSafeInteger(count) || count < 1 || git(cwd, 'rev-parse', commit + '~' + count) !== w.base ||
        git(cwd, 'rev-list', '--merges', w.base + '..' + commit)) throw Error('Unexpected package history')
    if (existsSync(w.cwd)) {
      const head = checkWorkspace(cwd, w)
      if ((head !== w.base && head !== commit) || existsSync(join(w.gitDir, 'locked')) ||
          (git(w.cwd, 'diff', '--cached', '--name-only', 'HEAD') && (!pending || git(w.cwd, 'diff', '--cached', '--name-only', commit))))
        throw Error('Unexpected package history, staging or lock')
    } else if (!pending) throw Error('Missing package checkout')
    inspect(w.cwd, w.branch, commit)
    return commit
  }
  function check() {
    kept.length = 0
    removals.clear()
    if (reviewPlan(source).fingerprint !== fingerprint) throw Error('Source changed')
    if (accept && final && !pending && listed(final)) throw Error('Final branch already exists. No branches replaced.')
    if (existsSync(main)) {
      if (integration(directory, plan, tip)?.prefix !== prefix ||
          existsSync(join(git(main, 'rev-parse', '--absolute-git-dir'), 'locked')) || git(main, 'status', '--porcelain'))
        throw Error('Integration checkout dirty or locked')
    } else if (!pending) throw Error('Missing integration checkout')
    inspect(main, prefix + '/main', tip!)
    let previous = plan.head
    for (const m of state.milestones) {
      if (m.noChange) {
        if (m.branch || m.commitCount !== 0 || m.tip !== previous || m.target !== plan.head)
          throw Error('No-change milestone moved')
        continue
      }
      if (!m.branch || !/^orchestrator\/[a-f0-9]{12}\/WP[0-9]+$/.test(m.branch) || !m.branch.endsWith('/' + m.packageId) || !/^[a-f0-9]{40,64}$/.test(m.tip) ||
          git(cwd, 'merge-base', m.tip, tip!) !== m.tip || ((!pending || listed(m.branch)) &&
            git(cwd, 'rev-parse', 'refs/heads/' + m.branch) !== m.tip)) throw Error('Milestone moved')
      removals.set(m.branch, m.tip)
      previous = m.tip
    }
    const commits = state.workspaces.map(verify)
    const owned = new Map(state.workspaces.map(w => [w.branch, w.cwd]))
    owned.set(prefix + '/main', main)
    for (const entry of git(cwd, 'worktree', 'list', '--porcelain', '-z').split('\0\0')) {
      const fields = entry.split('\0')
      const branch = fields.find(f => f.startsWith('branch refs/heads/'))?.slice(18)
      if (branch && removals.has(branch) && owned.get(branch) !== fields[0].slice(9))
        throw Error('Branch used in another checkout')
    }
    if (pending && JSON.stringify(kept) !== JSON.stringify(pending.kept)) throw Error('Ignored paths changed during cleanup')
    return commits
  }
  const commits = check()
  if (!pending && !accept) {
    if (!await ui.confirm('Reject and permanently discard this work?', clean([
      'Reviewed commits may become unrecoverable.',
      'Original checkout and remote branches are unchanged. Stop services before cleanup.',
      'Remove these local branches and their clean worktrees:', ...removals.keys(),
      ...(kept.length ? ['Keep these worktrees and branches because they contain ignored files:', ...kept] : []),
    ].join('\n')))) return false
    const before = [...kept]
    check()
    if (JSON.stringify(before) !== JSON.stringify(kept)) throw Error('Extra or ignored path changed during confirmation')
  }
  // Pin the decision and replayed commit IDs before touching any checkout.
  const delivery = pending ? pending.delivery : accept ? prepareFinalBranch(cwd, state.milestones, fingerprint) : undefined
  if (accept !== !!delivery || (delivery && (delivery.branch !== final || !/^[a-f0-9]{40,64}$/.test(delivery.packages.at(-1)?.tip ?? '')))) throw Error('Invalid delivery receipt')
  if (!pending) publishReceipt(join(directory, 'finish.json'), {mode, fingerprint, tip, prefix, kept, delivery})
  for (const [i, w] of state.workspaces.entries()) {
    if (!existsSync(w.cwd) || kept.includes(w.cwd)) continue
    const commit = commits[i]
    if (verify(w) !== commit || kept.includes(w.cwd)) throw Error('Package changed during cleanup')
    if (checkWorkspace(cwd, w) !== commit) {
      git(w.cwd, 'read-tree', commit)
      git(w.cwd, 'update-ref', '--no-deref', 'refs/heads/' + w.branch, commit, w.base)
    }
    if (exactTree(w.cwd, commit)) throw Error('Ignored path appeared during cleanup')
    git(cwd, 'worktree', 'remove', '--', w.cwd)
  }
  if (existsSync(main) && !kept.includes(main)) {
    if (integration(directory, plan, tip)?.prefix !== prefix || exactTree(main, tip)) throw Error('Ignored path appeared during cleanup')
    git(cwd, 'worktree', 'remove', '--', main)
  }
  // Either every ref changes together or no ref changes. A retry after the
  // transaction need only restore the publication receipt and archive the run.
  const refs = [...removals.keys()].map(b => 'refs/heads/' + b)
  const present = git(cwd, 'for-each-ref', '--format=%(refname)', ...refs)
  if (present) {
    if (git(cwd, 'for-each-ref', '--format=%(worktreepath)', ...refs).trim()) throw Error('Branch in use')
    const commands = [...removals].map(([branch, oid]) => 'delete refs/heads/' + branch + ' ' + oid)
    if (delivery && final) commands.push('create refs/heads/' + final + ' ' + delivery.packages.at(-1)!.tip)
    execFileSync('git', ['update-ref', '--no-deref', '--stdin'], {cwd, input:commands.join('\n') + '\n', stdio:'pipe'})
  }
  if (delivery) {
    if (final && git(cwd, 'rev-parse', 'refs/heads/' + final) !== delivery.packages.at(-1)!.tip) throw Error('Final branch moved')
    const receipt = join(directory, 'accepted.json')
    if (!existsSync(receipt)) publishReceipt(receipt, delivery)
    else if (readFileSync(receipt, 'utf8') !== JSON.stringify(delivery)) throw Error('Delivery receipt changed')
  }
  return { kept }
}
