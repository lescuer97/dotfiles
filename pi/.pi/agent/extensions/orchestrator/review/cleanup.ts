import { prepareFinalBranch, finalBranch } from './final-branch.ts'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, linkSync, lstatSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { active, git, reviewPlan, type Source, type Workspace } from '../plans/binding.ts'
import { clean, type Context } from '../host.ts'
import { integration } from '../workspace/integration.ts'
import type { inspectExecution } from '../execution/scheduler.ts'
import { checkoutClean, checkWorkspace } from '../workspace/worktrees.ts'

type State = Awaited<ReturnType<typeof inspectExecution>>

function readTree(cwd: string, commit: string) {
  const files = new Map<string, string>()
  const links = new Map<string, string>()
  for (const entry of git(cwd, 'ls-tree', '-rz', commit).split('\0').filter(Boolean)) {
    const [mode, kind, oid] = entry.slice(0, entry.indexOf('\t')).split(' ')
    const path = entry.slice(entry.indexOf('\t') + 1)
    if (files.has(path) || links.has(path)) throw Error('Unsupported reviewed tree')
    if (kind === 'blob') files.set(path, mode + ' ' + oid)
    else if (mode === '160000' && kind === 'commit') links.set(path, oid)
    else throw Error('Unsupported reviewed tree')
  }
  return { files, links }
}

function checkSubmodule(parent: string, cwd: string, pin: string) {
  const changed = () => Error('Unreviewed submodule state: ' + cwd)
  if (!lstatSync(cwd).isDirectory()) throw changed()
  if (!readdirSync(cwd).length) return // Git leaves an empty directory for an uninitialized gitlink.
  const dotGit = join(cwd, '.git')
  const stat = lstatSync(dotGit, { throwIfNoEntry: false })
  let admin = dotGit
  if (stat?.isFile()) {
    const pointer = /^gitdir: ([^\r\n]+)\r?\n?$/.exec(readFileSync(dotGit, 'utf8'))?.[1]
    // Only allow ordinary Git gitfiles into this checkout's submodule storage.
    // Leading ../ is normal; internal dot segments could hide a symlink hop.
    if (!pointer || /(?:^|\/)\.{1,2}(?:\/|$)/.test(pointer.replace(/^(?:\.\.\/)+/, ''))) throw changed()
    admin = resolve(cwd, pointer)
    const modules = join(git(parent, 'rev-parse', '--absolute-git-dir'), 'modules')
    if (!admin.startsWith(modules + sep)) throw changed()
  } else if (!stat?.isDirectory()) throw changed()
  if (realpathSync(admin) !== admin) throw changed()
  const [root, gitDir, common] = git(cwd, 'rev-parse', '--show-toplevel', '--absolute-git-dir',
    '--path-format=absolute', '--git-common-dir').split('\n')
  if (root !== cwd || gitDir !== admin || common !== admin || git(cwd, 'rev-parse', 'HEAD') !== pin ||
      git(cwd, 'diff', '--cached', '--name-only', '--ignore-submodules=none', 'HEAD')) throw changed()
  exactTree(cwd, pin, readTree(cwd, pin), true)
}

// Git status alone skips ignored files, clean filters and some index flags.
// Check literal blobs in retained checkouts, including tracked submodule files.
function exactTree(cwd: string, commit: string, tree: ReturnType<typeof readTree>, submodule = false) {
  const files = new Map(tree.files)
  const links = new Map(tree.links)
  const ignored = new Set(git(cwd, 'ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory')
    .split('\0').filter(Boolean).map(path => path.replace(/\/$/, '')))
  function visit(base: string) {
    const names = readdirSync(join(cwd, base))
    if (submodule && !names.length) throw Error('Extra submodule directory: ' + join(cwd, base))
    for (const name of names) {
      const path = join(base, name)
      const full = join(cwd, path)
      const pin = links.get(path)
      if (pin) {
        checkSubmodule(cwd, full, pin)
        links.delete(path)
        continue
      }
      if (path === '.git' || ignored.has(path)) continue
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
  if (files.size || links.size) throw Error('Missing reviewed files or submodule directories')
  return ignored.size > 0 || tree.links.size > 0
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
  const originalPins = readTree(cwd, plan.head).links
  function reviewedTree(commit: string) {
    const tree = readTree(cwd, commit)
    if (tree.links.size !== originalPins.size || [...tree.links].some(([path, pin]) => originalPins.get(path) !== pin))
      throw Error('Reviewed submodule pins differ from the original base')
    return tree
  }
  function inspect(path: string, branch: string, commit: string) {
    const tree = reviewedTree(commit)
    if (existsSync(path) && exactTree(path, commit, tree)) kept.push(path)
    else removals.set(branch, commit)
  }
  function verify(w: Workspace) {
    const m = state.milestones.find(item => item.packageId === w.packageId)
    if (!m || dirname(w.cwd) !== root || !w.branch.startsWith(prefix + '/wp') || !/^wp[0-9]+-[a-z0-9-]+$/.test(w.branch.slice(prefix.length + 1))) throw Error('Not an owned package checkout')
    if (m.noChange) {
      if (m.commitCount !== 0 || m.noChange.base !== w.base || git(cwd, 'merge-base', w.base, m.tip) !== w.base ||
          (existsSync(w.cwd) ? checkWorkspace(cwd, w) !== w.base || existsSync(join(w.gitDir, 'locked')) : !pending))
        throw Error('No-change package checkout moved, dirty or locked')
      try { inspect(w.cwd, w.branch, w.base) }
      catch (error) { throw Error('No-change package checkout dirty or unsupported: ' + String(error), { cause: error }) }
      if (existsSync(w.cwd) && !checkoutClean(w.cwd)) throw Error('No-change package checkout dirty')
      return w.base
    }
    const parents = git(cwd, 'show', '-s', '--format=%P', m.tip).split(' ')
    const commit = parents.length === 2 ? parents[1] : m.tip
    const count = m.commitCount
    if (!Number.isSafeInteger(count) || count < 1 || git(cwd, 'rev-parse', commit + '~' + count) !== w.base ||
        git(cwd, 'rev-list', '--merges', w.base + '..' + commit)) throw Error('Unexpected package history')
    for (const id of git(cwd, 'rev-list', w.base + '..' + commit).split('\n')) {
      if (id !== commit) reviewedTree(id)
    }
    if (existsSync(w.cwd)) {
      const head = checkWorkspace(cwd, w)
      const staged = (against: string) => git(w.cwd, 'diff', '--cached', '--name-only', '--ignore-submodules=none', against)
      if ((head !== w.base && head !== commit) || existsSync(join(w.gitDir, 'locked')) ||
          (staged('HEAD') && (!pending || staged(commit))))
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
          existsSync(join(git(main, 'rev-parse', '--absolute-git-dir'), 'locked')))
        throw Error('Integration checkout dirty or locked')
    } else if (!pending) throw Error('Missing integration checkout')
    inspect(main, prefix + '/main', tip!)
    if (existsSync(main) && git(main, 'status', '--porcelain', '--ignore-submodules=none'))
      throw Error('Integration checkout dirty or locked')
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
      if (m.tip !== tip) reviewedTree(m.tip)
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
    if (pending && JSON.stringify(kept) !== JSON.stringify(pending.kept)) throw Error('Retained worktrees changed during cleanup')
    return commits
  }
  const commits = check()
  if (!pending && !accept) {
    if (!await ui.confirm('Reject delivery and permanently remove disposable work?', clean([
      'Reviewed commits may become unrecoverable.',
      'Original checkout and remote branches are unchanged. Stop services before cleanup.',
      'Remove these local branches and their clean worktrees:', ...removals.keys(),
      ...(kept.length ? ['Keep these worktrees and branches because they contain ignored files or pinned submodules:', ...kept] : []),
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
    if (exactTree(w.cwd, commit, reviewedTree(commit))) throw Error('Retained path appeared during cleanup')
    git(cwd, 'worktree', 'remove', '--', w.cwd)
  }
  if (existsSync(main) && !kept.includes(main)) {
    if (integration(directory, plan, tip)?.prefix !== prefix || exactTree(main, tip, reviewedTree(tip))) throw Error('Retained path appeared during cleanup')
    git(cwd, 'worktree', 'remove', '--', main)
  }
  // Either every ref changes together or no ref changes. A retry after the
  // transaction need only restore the publication receipt and archive the run.
  const refs = [...removals.keys()].map(b => 'refs/heads/' + b)
  const present = refs.length && git(cwd, 'for-each-ref', '--format=%(refname)', ...refs)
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
