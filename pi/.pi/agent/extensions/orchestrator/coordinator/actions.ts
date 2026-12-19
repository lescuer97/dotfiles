import { createHash } from 'node:crypto'
import { active, currentException, git, permissionBlock, taskCorrections, type Attempt, type Run, type Source, type Workspace, reviewPlan } from '../plans/binding.ts'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { reviewPaths } from '../review/review.ts'
import { repeated } from './health.ts'
import { reviewText, reworkTarget } from '../review/rework.ts'
import { object } from '../bus/rpc.ts'
import { checkWorkspace } from '../workspace/worktrees.ts'

const bounded = (text: string, size: number) => reviewText(text).slice(0, size)
const unique = (values: string[]) => [...new Set(values)]
const ids = (text: string, pattern: RegExp) => unique(text.toUpperCase().match(pattern) ?? [])
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const outsideGrant = /\b(?:sudo|chmod|chown|git\s+(?:push|clean|commit(?:-tree)?|merge|rebase|update-ref|reset\s+--hard|worktree\s+(?:prune|remove))|rm\s+-[a-z]*r[a-z]*f|(?:grant|elevate)\s+(?:new\s+)?(?:access|permissions?))\b/i
const weakensCheck = /\b(?:skip|weaken|omit|waive)\s+(?:the\s+)?(?:original|required|approved)\s+check\b/i

export type Kind = 'steer' | 'stop' | 'retry' | 'reverify' | 'acquire' | 'exception' | 'rework' | 'restart' | 'recreate_worktree' | 'repair' | 'revise'
export type Guard = { packageId: string; requestId?: string; stamp: string }
type Selection = { kind: Kind; target: Guard; task?: string; stage?: Attempt['stage']; agent?: Attempt['agent']; runId?: string; check?: string; reviewToken?: string }
export type Turn = { message: string; scope?: string }
export type ActionContext = ReturnType<typeof actionContext>
export type Decision = { answer: string; action?: { kind: Kind; packageId: string; requestId?: string; instructions?: string }
  inspect?: { kind: 'worktree' | 'activity' | 'inputs'; packageId: string; requestId?: string } }
type Manager = 'pnpm' | 'yarn' | 'uv' | 'cargo'
const locks: Record<Manager, string> = { pnpm: 'pnpm-lock.yaml', yarn: 'yarn.lock', uv: 'uv.lock', cargo: 'Cargo.lock' }
export type LockedInput = { name: string; version?: string; manager?: Manager }
export type RecoveryMode = 'setup' | 'retry' | 'correction' | 'diagnose' | 'strategy'
export type AutomaticDecision = { requestId: string; guard?: Guard; mode?: RecoveryMode | 'reason' | 'wait';
  input?: LockedInput; detail: string; retryAt?: number }

export function operatorText(text: string) {
  return text.replace(/```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)/g, '\n')
    .split('\n').filter(line => !/^\s*>|^ {4}|\t/.test(line)).join('\n')
    .replace(/`[^`\n]*`|"[^"\n]*"|“[^”]*”|(?<!\w)'[^'\n]+'/g, ' ').trim()
}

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

export function checkRecreateGuard(run: Run, source: Source, guard: Guard) {
  const plan = reviewPlan(source)
  if (guard.requestId || stateStamp(run, plan, guard.packageId, 'recreate') !== guard.stamp)
    throw Error(`${guard.packageId} changed. Ask again before recreating the worktree.`)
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

export function actionContext(run: Run, source: Source, turn: Turn, owner: boolean) {
  const plan = reviewPlan(source)
  const current = run.approval?.fingerprint === plan.fingerprint
  const quoteFree = operatorText(turn.message)
  const named = ids(quoteFree, /\bWP[1-9]\d*\b/g)
  const tasks = ids(quoteFree, /\bT[1-9]\d*\b/g)
  const request = turn.scope ? run.attempts.find(a => a.requestId === turn.scope) : undefined
  const selected = request?.packageId ?? turn.scope
  const words = new Set(quoteFree.split(/[\s()[\],.:]+/))
  const namedRunners = run.attempts.filter(a => a.runId && words.has(a.runId))
  const matching = unique([...named, ...namedRunners.map(a => a.packageId),
    ...plan.packages.filter(p => p.tasks.some(t => tasks.includes(t.id))).map(p => p.id)])
  const conflict = matching.length > 1 || tasks.length > 1 || namedRunners.length > 1 ||
    (!!selected && matching.length === 1 && matching[0] !== selected)
  const scoped = selected ?? (matching.length === 1 ? matching[0] : undefined)
  const latest = new Map(run.attempts.map(a => [`${a.packageId}:${a.stage ?? a.task}`, a]))
  const busy = new Set(run.attempts.filter(active).map(a => a.packageId))
  const open = [...latest.values()].filter(a => (!scoped || a.packageId === scoped) &&
    (!tasks.length || tasks.includes(a.task)) && (!request || a.requestId === request.requestId) &&
    (!namedRunners.length || a.requestId === namedRunners[0].requestId))
  const blocked = open.filter(a => a.state === 'blocked' && !a.resolveInputs && !a.repair && !busy.has(a.packageId))
  const running = open.filter(a => a.state === 'running' && a.runId && !a.operatorStopped)
  const scopedRound = scoped ? run.rounds.findLast(r => r.packageId === scoped) : undefined
  const idleChecks = scoped && !blocked.length && !running.length && !scopedRound && !busy.has(scoped)
    ? open.filter(a => !a.stage && ['needs-check', 'implemented', 'verified'].includes(a.state)) : []
  // Live control requires a selection or an explicit package, task or runner.
  const candidates = [...running, ...blocked, ...idleChecks]
  const attempt = candidates.length === 1 && (scoped || candidates[0].state !== 'running') ? candidates[0] : undefined
  const packageId = scoped ?? attempt?.packageId
  const tree = run.workspaces.find(w => w.packageId === packageId)
  const round = scoped ? scopedRound : run.rounds.findLast(r => r.packageId === packageId)
  const idle = packageId === undefined || !busy.has(packageId)
  const targetTree = current && !conflict && !run.milestones.some(m => m.packageId === packageId) ? tree : undefined
  const canAct = owner && quoteFree && !outsideGrant.test(quoteFree)
  const packageOnly = scoped && idle && !tasks.length && !request
  const relevant = (id: string) => !packageId || id === packageId
  let review: ReturnType<ReturnType<typeof reworkTarget>['evidence']> | undefined
  let checkoutError: string | undefined
  let stamp: string | undefined
  if (targetTree && !targetTree.pendingSetup) {
    try { stamp = packageStamp(run, plan, targetTree.packageId) }
    catch { checkoutError = 'Checkout identity changed; reconcile first.' }
    if (stamp && round && idle) {
      try { review = reworkTarget(run, source, targetTree.packageId).evidence() }
      catch { /* No eligible review excerpt. */ }
    }
  }
  const actions: Selection[] = []
  if (canAct && targetTree && packageOnly)
    actions.push({ kind: 'recreate_worktree', target: { packageId: targetTree.packageId,
      stamp: stateStamp(run, plan, targetTree.packageId, 'recreate') } })
  if (canAct && stamp && targetTree) {
    const target = { packageId: targetTree.packageId, requestId: attempt?.requestId, stamp }
    const identity = { target, task: attempt?.stage ?? attempt?.task, stage: attempt?.stage, runId: attempt?.runId,
      agent: attempt?.agent, check: attempt?.check }
    const offer = (kind: Kind) => actions.push({ kind, ...identity })
    if (attempt?.state === 'running') {
      if (!run.paused) offer('steer')
      offer('stop')
    }
    if (attempt?.state === 'blocked' && (!attempt.stage ||
        (round && !round.stale && !round.draft && round.number === attempt.round && round.snapshot?.digest === attempt.digest))) {
      offer('retry')
      if (!attempt.stage || ['final', 'standards', 'spec', 'security'].includes(attempt.stage)) offer('reverify')
      if (permissionBlock(attempt)) {
        offer('acquire')
        if (attempt.agent === 'debug') offer('exception')
      }
    }
    if (attempt && idleChecks.includes(attempt)) offer('reverify')
    if (packageOnly) {
      const target = { packageId: targetTree.packageId, stamp }
      if (review) actions.push({ kind: 'rework', target, reviewToken: review.token })
      for (const kind of ['repair', 'restart', 'revise'] as const) actions.push({ kind, target, reviewToken: review?.token })
    }
  }
  const summaries = (attempts: Attempt[]) => attempts.slice(-24).map(a => ({
    packageId: a.packageId, task: a.task, stage: a.stage, agent: a.agent, runId: a.runId, requestId: a.requestId,
    state: a.state, category: a.category, need: a.need, check: bounded(a.check, 1200),
    evidence: bounded(a.evidence ?? '', 1000), recovery: a.recovery && bounded(a.recovery.detail, 800),
  }))
  const scopedAttempts = (attempts: Attempt[]) => attempts.filter(a => relevant(a.packageId))
  const labels = unique((conflict ? [...(selected ? [selected] : []), ...matching] : candidates.map(a =>
    `${a.packageId} · ${a.stage ?? a.task} · ${a.agent}`))).slice(0, 12)
  const restriction = !current ? 'The approved plan changed. Reconcile first.'
    : conflict || (!actions.length && labels.length > 1) ? `Which single target? ${labels.join('; ')}`
    : checkoutError ?? (tree?.pendingSetup ? `${packageId} needs workspace setup approval.` : undefined)
  return { actions, restriction, cwd: stamp && tree ? tree.cwd : plan.cwd,
    inspection: conflict ? [] : plan.packages.filter(p => !scoped || p.id === scoped).map(p => ({
      packageId: p.id, requests: open.filter(a => a.packageId === p.id && a.runId)
        .map(a => ({ requestId: a.requestId, runId: a.runId! })),
    })),
    evidence: {
      selected: scoped, paused: run.paused, current, owner, restriction, packageId,
      workspace: stamp && tree ? { cwd: tree.cwd, branch: tree.branch, base: tree.base } : undefined,
      approval: run.approval?.fingerprint,
      plan: bounded(JSON.stringify(plan.packages.filter(p => relevant(p.id))), 16000),
      attempts: summaries(scopedAttempts(run.attempts)),
      history: summaries(scopedAttempts([...run.retries.slice(-6), ...run.corrections.slice(-6)].flatMap(r => r.retired))),
      integrated: run.milestones.map(m => m.packageId), pendingSetup: !!tree?.pendingSetup,
      reviewState: round ? { round: round.number, drafted: !!round.draft, stale: !!round.stale } : undefined,
      review: review?.context,
    },
  }
}

const needsGuidance = (kind: Kind) => ['steer', 'retry', 'exception', 'revise'].includes(kind)
export const safeGuidance = (value: unknown, exception = false): value is string =>
  typeof value === 'string' && !!value.trim() && value.length <= 2000 &&
  !outsideGrant.test(value) && !/```|\$\(|&&|\|\|/.test(value) && (exception || !weakensCheck.test(value))

export function matchingAction(context: ActionContext, { kind, packageId, requestId }: Record<string, unknown>) {
  return context.actions.find(a => kind === a.kind && packageId === a.target.packageId && requestId === a.target.requestId)
}

const onlyKeys = (value: object, ...allowed: string[]) => Object.keys(value).every(key => allowed.includes(key))
function invalidProposal(): never {
  throw Error('Invalid or out-of-scope orchestrator proposal. No action taken.')
}

export function parseDecision(raw: string, context: ActionContext, speech: string, allowActions: boolean): Decision {
  const reply = object(JSON.parse(raw))
  if (typeof reply.answer !== 'string' || !reply.answer.trim() || reply.answer.length > 4000 ||
      !onlyKeys(reply, 'answer', 'action', 'inspect')) invalidProposal()
  const answer = reviewText(reply.answer)
  if (reply.action !== undefined) {
    const proposal = object(reply.action)
    const expected = matchingAction(context, proposal)
    const { order, instructions } = proposal
    if (reply.inspect !== undefined || !allowActions || !expected ||
        !onlyKeys(proposal, 'kind', 'packageId', 'requestId', 'instructions', 'order') ||
        typeof order !== 'string' || !order.trim() || !speech.includes(order)) invalidProposal()
    const { kind, target: { packageId, requestId } } = expected
    if (needsGuidance(kind) ? !safeGuidance(instructions, kind === 'exception') : instructions !== undefined) invalidProposal()
    return { answer, action: { kind, packageId, requestId,
      instructions: typeof instructions === 'string' ? reviewText(instructions.trim()) : undefined } }
  }
  if (reply.inspect === undefined) return { answer }
  const inspection = object(reply.inspect)
  const target = context.inspection.find(t => t.packageId === inspection.packageId)
  const { kind, requestId } = inspection
  if (!target || !onlyKeys(inspection, 'kind', 'packageId', 'requestId')) invalidProposal()
  if (kind === 'activity') {
    if (!target.requests.some(a => a.requestId === requestId)) invalidProposal()
  } else if ((kind !== 'worktree' && kind !== 'inputs') || requestId !== undefined) invalidProposal()
  return { answer, inspect: inspection as Decision['inspect'] }
}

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
