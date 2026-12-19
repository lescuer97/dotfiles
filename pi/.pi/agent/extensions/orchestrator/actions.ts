import { createHash } from 'node:crypto'
import { active, currentException, git, taskCorrections, type Attempt, type Run, type Source, type Workspace, reviewPlan } from './binding.ts'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { reviewPaths } from './review.ts'
import { repeated } from './health.ts'
import { reviewText } from './rework.ts'
import { object } from './rpc.ts'
import { checkWorkspace } from './worktrees.ts'

const bounded = (text: string, size: number) => reviewText(text).slice(0, size)
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const outsideGrant = /\b(?:sudo|chmod|chown|git\s+(?:push|clean|commit(?:-tree)?|merge|rebase|update-ref|reset\s+--hard|worktree\s+(?:prune|remove))|rm\s+-[a-z]*r[a-z]*f|(?:grant|elevate)\s+(?:new\s+)?(?:access|permissions?))\b/i
const weakensCheck = /\b(?:skip|weaken|omit|waive)\s+(?:the\s+)?(?:original|required|approved)\s+check\b/i

export type Guard = { packageId: string; requestId?: string; stamp: string }
type Manager = 'pnpm' | 'yarn' | 'uv' | 'cargo'
const locks: Record<Manager, string> = { pnpm: 'pnpm-lock.yaml', yarn: 'yarn.lock', uv: 'uv.lock', cargo: 'Cargo.lock' }
export type LockedInput = { name: string; version?: string; manager?: Manager }
export type RecoveryMode = 'setup' | 'retry' | 'correction' | 'diagnose' | 'strategy'
export type AutomaticDecision = { requestId: string; guard?: Guard; mode?: RecoveryMode | 'reason' | 'wait';
  input?: LockedInput; detail: string; retryAt?: number }

function packageStamp(run: Run, plan: ReturnType<typeof reviewPlan>, packageId: string) {
  const tree = run.workspaces.find(w => w.packageId === packageId)
  const head = tree && checkWorkspace(plan.cwd, tree)
  if (tree && head !== tree.base) throw Error('Unexpected worktree history')
  return stateStamp(run, plan, packageId, head)
}

function stateStamp(run: Run, plan: ReturnType<typeof reviewPlan>, packageId: string, identity: string | undefined) {
  return hash([plan.fingerprint, run.approval, run.paused, run.workspaces.find(w => w.packageId === packageId), identity,
    run.milestones.find(m => m.packageId === packageId),
    run.attempts.filter(a => a.packageId === packageId),
    run.rounds.findLast(r => r.packageId === packageId)])
}

export function guardFor(run: Run, plan: ReturnType<typeof reviewPlan>, packageId: string, requestId: string): Guard {
  return { packageId, requestId, stamp: packageStamp(run, plan, packageId) }
}

export function checkGuard(run: Run, source: Source, guard: Guard) {
  const plan = reviewPlan(source)
  if (run.approval?.fingerprint !== plan.fingerprint || packageStamp(run, plan, guard.packageId) !== guard.stamp ||
      run.milestones.some(m => m.packageId === guard.packageId))
    throw Error(`${guard.packageId} changed. Inspect the current state before retrying.`)
  if (guard.requestId && !run.attempts.some(a => a.requestId === guard.requestId && a.packageId === guard.packageId))
    throw Error('Original attempt changed. Refresh first.')
}

const denied = /denied|EACCES|EPERM|forbidden|credentials?|unauthori[sz]ed|quota|sudo|authenticat/i
const moduleName = /^(?:@[\w-][\w.-]*\/)?[\w-][\w.-]*$/

function jsonFile(path: string, limit: number) {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat?.isFile() || stat.size > limit || realpathSync(path) !== path) return
  return object(JSON.parse(readFileSync(path, 'utf8')))
}

export function installedInput(tree: Workspace, input: LockedInput) {
  if (input.manager) {
    // Non-npm setup has no portable installation receipt. Only fresh Debug
    // evidence of the full original check can establish that it worked.
    const lock = join(tree.cwd, locks[input.manager])
    return !!lstatSync(lock, { throwIfNoEntry: false })?.isFile() && realpathSync(lock) === lock
  }
  if (!input.version || !moduleName.test(input.name)) return false
  const manifest = jsonFile(join(tree.cwd, 'node_modules', input.name, 'package.json'), 1024 * 1024)
  return manifest?.name === input.name && manifest.version === input.version
}

function automaticRetry(a: Attempt, tree: Workspace): Pick<AutomaticDecision, 'mode' | 'input'> | undefined {
  if (!a.evidence || a.stage || !['debug', 'worker'].includes(a.agent) || denied.test(a.evidence)) return
  if (a.category === 'infrastructure' && /\b(?:EAGAIN|EBUSY|ETXTBSY)\b/.test(a.evidence)) return { mode: 'retry' }
  if (a.agent !== 'debug' || !['permission', 'infrastructure'].includes(a.category ?? '') || a.need === 'network') return
  const missing = /\bCannot find (?:module|package) ['"]([@\w][@/\w.-]*)['"]/i.exec(a.evidence)?.[1]
  if (!missing) {
    const manager = /ModuleNotFoundError: No module named/i.test(a.evidence) ? 'uv'
      : /(?:no matching package named|failed to download.*crate)/i.test(a.evidence) ? 'cargo' : undefined
    if (manager && installedInput(tree, { name: 'locked project inputs', manager }))
      return { mode: 'setup', input: { name: 'locked project inputs', manager } }
    return
  }
  const name = missing.split('/').slice(0, missing.startsWith('@') ? 2 : 1).join('/')
  if (!moduleName.test(name)) return
  const modules = join(tree.cwd, 'node_modules')
  const scope = name.startsWith('@') ? join(modules, name.split('/')[0]) : modules
  if ([modules, scope].some(path => lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) ||
      lstatSync(join(modules, name), { throwIfNoEntry: false }) ||
      !jsonFile(join(tree.cwd, 'package.json'), 1024 * 1024)) return
  const shrinkwrap = join(tree.cwd, 'npm-shrinkwrap.json')
  const lock = jsonFile(lstatSync(shrinkwrap, { throwIfNoEntry: false }) ? shrinkwrap : join(tree.cwd, 'package-lock.json'), 8 * 1024 * 1024)
  const version = object(object(lock?.packages)['node_modules/' + name] ?? object(lock?.dependencies)[name]).version
  if (typeof version === 'string' && /^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/.test(version))
    return { mode: 'setup', input: { name, version } }
  const managers = (['pnpm', 'yarn'] as const).filter(manager => installedInput(tree, { name, manager }))
  if (!lock && managers.length === 1) return { mode: 'setup', input: { name, manager: managers[0] } }
}

export function recoveryBudget(run: Run, packageId: string, task: string, blocked: Attempt[]) {
  const prior = taskCorrections(run, packageId, task)
  const automatic = prior.slice(prior.findLastIndex(c => c.human) + 1)
  const durable = automatic.filter(c => !c.retired.some(a => a.recovery?.mode === 'retry'))
  return {
    durable, totalLimit: automatic.length >= 5, retryLimit: automatic.length - durable.length >= 2,
    correctionLimit: durable.length >= 3 || blocked.some(a => repeated(a, durable, task)),
  }
}

export function automaticDecision(run: Run, source: Source, packageId: string, requestId: string): AutomaticDecision | undefined {
  const plan = reviewPlan(source)
  const a = run.attempts.find(a => a.packageId === packageId && a.requestId === requestId)
  if (run.paused || run.approval?.fingerprint !== plan.fingerprint || a?.exit?.fingerprint !== plan.fingerprint ||
      a.state !== 'blocked' || a.operatorStopped || a.resolveInputs || a.repair ||
      (a.recovery?.status === 'deferred' && !a.recovery.awaitingResume) ||
      run.milestones.some(m => m.packageId === packageId) || run.attempts.some(b => b.packageId === packageId && active(b))) return
  const defer = (detail: string) => ({ requestId, detail })
  const tree = run.workspaces.find(w => w.packageId === packageId)
  const task = plan.packages.find(p => p.id === packageId)?.tasks.find(t => t.id === a.task)
  if (!tree || tree.pendingSetup) return defer('Workspace setup needs approval before recovery.')
  const { durable, totalLimit, retryLimit, correctionLimit } = recoveryBudget(run, packageId, a.stage ? packageId : a.task, [a])
  if (totalLimit)
    return defer('Automatic recovery limit reached. Inspect and provide new guidance.')
  if (run.attempts.filter(b => b.packageId === packageId && b.state === 'blocked').length > 1)
    return defer('Several blockers remain. Select the affected task before retrying.')
  if (a.recoveryOf?.mode === 'setup')
    return defer('Locked setup did not resolve the original blocker. Inspect the setup and check reports before retrying.')
  if (denied.test(a.evidence ?? ''))
    return defer('The operation was denied. Resolve the specific permission or provide verified local inputs; no automatic retry.')
  if (task?.doneWhen === a.check && !run.rounds.some(r => r.packageId === packageId) &&
      !currentException(run, packageId, task.id, a.check)) {
    try {
      const guard = guardFor(run, plan, packageId, requestId)
      const retry = automaticRetry(a, tree)
      if (retry?.mode === 'retry') {
        if (retryLimit) return defer('Temporary infrastructure retry limit reached.')
        const retryAt = a.recovery?.retryAt
        if (!retryAt || retryAt > Date.now()) return { requestId, guard, retryAt, mode: 'wait',
          detail: 'Backing off after a temporary local infrastructure failure. Checkout and check will be revalidated.' }
        return { requestId, guard, mode: 'retry',
          detail: `Queued ${a.agent} to retry the unchanged check after temporary infrastructure backoff.` }
      }
      if (correctionLimit)
        return defer('Automatic recovery limit reached or the same failure repeated. Inspect and provide new guidance.')
      if (retry?.mode === 'setup') return { requestId, ...retry, guard,
        detail: `Queued the worker for locked local setup (${retry.input!.name}), then independent verification of the full original check.` }
      if (a.category === 'infrastructure' && a.need !== 'network' && !a.reportIssue) {
        if (a.agent === 'worker' && !durable.some(c => c.retired.some(b => b.recovery?.mode === 'diagnose')))
          return { requestId, guard, mode: 'diagnose', detail: 'Queued read-only Debug to reproduce the original check and isolate the blocker.' }
        if (a.agent === 'debug' && !durable.some(c => c.retired.some(b => b.recovery?.mode === 'strategy')))
          return { requestId, guard, mode: 'reason', detail: 'Independent Debug observed a blocker without a known deterministic remedy.' }
      }
    } catch { return defer('Checkout or local inputs could not be confirmed. Reconcile before retrying.') }
  }
  return defer('No safe automatic action. Inspect the evidence and choose a scoped retry or resolve the blocker.')
}

export const safeGuidance = (value: unknown, exception = false): value is string =>
  typeof value === 'string' && !!value.trim() && value.length <= 2000 &&
  !outsideGrant.test(value) && !/```|\$\(|&&|\|\|/.test(value) && (exception || !weakensCheck.test(value))

export const sensitivePath = /(?:^|[/._-])(?:credentials?|secrets?|private[_-]?keys?|\.?env|\.?npmrc|id_rsa|id_ed25519)(?:$|[/._-])|\.(?:pem|key|p12|pfx)$/i
export function inspectWorkspace(run: Run, source: Source, id: string, kind: 'worktree' | 'inputs') {
  const plan = reviewPlan(source)
  const tree = run.workspaces.find(w => w.packageId === id)
  if (!tree || run.approval?.fingerprint !== plan.fingerprint) return { unavailable: 'No current approved checkout' }
  let head
  try { head = checkWorkspace(plan.cwd, tree) } catch { return { unavailable: 'Checkout identity changed' } }
  if (head !== tree.base) return { unavailable: 'Unexpected worktree history; reconcile manually' }
  if (kind === 'inputs') return {
    pendingSetup: !!tree.pendingSetup,
    inputs: ['package.json', 'npm-shrinkwrap.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock',
      'uv.lock', 'pyproject.toml', 'Cargo.lock', 'Cargo.toml', 'go.mod', 'go.sum', 'Gemfile.lock', 'composer.lock']
      .filter(name => lstatSync(join(tree.cwd, name), { throwIfNoEntry: false })?.isFile()),
  }
  const paths = reviewPaths(tree)
  const shown = paths.all.filter(p => !sensitivePath.test(p)).slice(0, 40)
  let diff = ''
  try {
    if (!paths.all.some(p => sensitivePath.test(p)) && shown.length)
      diff = bounded(git(tree.cwd, '--literal-pathspecs', 'diff', '--no-ext-diff', '--no-textconv',
        '--no-renames', '--stat=100,60', tree.base, '--', ...shown), 4000)
  } catch { diff = 'Diff summary unavailable' }
  return { head, paths: shown.map(p => bounded(p, 200)), omitted: paths.all.length - shown.length, diff }
}
