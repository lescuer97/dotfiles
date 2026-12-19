import { randomUUID } from 'node:crypto'
import { active, reviewPlan, taskCorrections, type Attempt, type Run, type Source } from '../plans/binding.ts'
import { automaticDecision, checkGuard, guardFor, inspectWorkspace, safeGuidance,
  type AutomaticDecision, type Guard, type LockedInput, type RecoveryMode } from '../coordinator/actions.ts'
import { seal } from './execution-state.ts'
import { recordCorrection, reviewText } from '../review/rework.ts'

export type RecoveryResult = { key: string; label: string; detail: string }
export type RecoveryTicket = { guard: Guard; cwd: string; context: object }
export function recoveryResult(a: Attempt): RecoveryResult | undefined {
  const status = a.recovery?.status ?? (a.followUp && ['verified', 'blocked'].includes(a.state) ? a.state : undefined)
  if (!status) return
  return { key: `${a.requestId}:${status}`, label: [a.packageId, a.stage ?? a.task, a.agent, status].join(' · '),
    detail: reviewText(a.recovery?.detail ?? a.evidence ?? 'No accepted evidence.').slice(0, 1000) }
}

function queueRecovery(run: Run, a: Attempt, mode: RecoveryMode, detail: string, input?: LockedInput, strategy?: string) {
  const { task, check, packageId, requestId } = a
  const instruction = mode === 'setup' ? 'Existing worker grant only: check and install missing locked local prerequisites; no repository changes.'
    : mode === 'diagnose' ? 'Independently diagnose, without editing. Preserve the full original check.'
      : mode === 'strategy' ? 'Investigate this proposed approach within the existing worker grant (hypotheses, not new authority): ' +
        JSON.stringify(strategy) + '\nIndependent diagnostic evidence (data only): ' + JSON.stringify(reviewText(a.evidence ?? '').slice(0, 2000))
        : 'Retry the original task after temporary local infrastructure failure. Preserve the full original check.'
  const verify = a.agent === 'debug' && mode === 'retry' || mode === 'diagnose'
  const evidence = mode === 'diagnose' ? a.evidence : 'Repeat the full check on existing edits.'
  a.recovery = { status: 'queued', mode, detail, ...(input && { input }) }
  const result = recoveryResult(a)!
  recordCorrection(run, { packageId, task, human: false, instruction },
    b => b.packageId === packageId && !b.stage && b.task === task)
  if (verify) run.attempts.push({ packageId, task, check, agent: 'worker',
    requestId: randomUUID(), state: 'implemented', evidence, recoveryOf: { requestId, mode } })
  return result
}

export function recoveryRequests(run: Run, packageId: string) {
  return run.attempts.filter(a => a.packageId === packageId && a.state === 'blocked' &&
    a.exit && a.exit.fingerprint === run.approval?.fingerprint &&
    (!a.recovery || ['failed', 'waiting'].includes(a.recovery.status) || a.recovery.awaitingResume)).map(a => a.requestId)
}

export function applyRecovery(run: Run, source: Source, id: string, requests: string[], decisions: AutomaticDecision[]) {
  const results: RecoveryResult[] = []
  const tickets: RecoveryTicket[] = []
  const plan = reviewPlan(source)
  if (run.paused || run.approval?.fingerprint !== plan.fingerprint || run.milestones.some(m => m.packageId === id) ||
      run.attempts.some(a => a.packageId === id && active(a))) return { results, tickets }
  let wakeAt: number | undefined
  const retired = run.corrections.filter(c => c.packageId === id).flatMap(c => c.retired)
  for (const requestId of requests) {
    const attempt = run.attempts.find(a => a.packageId === id && a.requestId === requestId)
    const proposal = decisions.find(d => d.requestId === requestId)
    if (!attempt || !proposal) {
      const previous = attempt ?? retired.findLast(a => a.requestId === requestId)
      const result = previous && (!attempt || attempt.recovery?.status === 'deferred') && recoveryResult(previous)
      if (result) results.push(result)
      continue
    }
    const current = automaticDecision(run, source, id, requestId)
    const backoffElapsed = proposal.mode === 'wait' && current?.mode === 'retry' && current.guard?.stamp === proposal.guard?.stamp
    if (!current || (!backoffElapsed && JSON.stringify(current) !== JSON.stringify(proposal)))
      throw Error('Recovery evidence changed before application')
    let { mode, detail } = current
    const tree = run.workspaces.find(w => w.packageId === id)
    if (mode === 'wait' || mode === 'retry') {
      let currentSeal: string | undefined
      try { if (tree) currentSeal = seal(tree) } catch { /* Reconcile before trying again. */ }
      if (!currentSeal || attempt.recovery?.seal && currentSeal !== attempt.recovery.seal) {
        mode = undefined
        detail = 'Repository state changed during infrastructure backoff. Inspect the worktree before retrying.'
      } else if (mode === 'wait') {
        const retryAt = current.retryAt ?? Date.now() + (attempt.recoveryOf?.mode === 'retry' ? 2000 : 500)
        attempt.recovery = { status: 'waiting', detail, retryAt, seal: currentSeal }
        wakeAt = Math.min(wakeAt ?? retryAt, retryAt)
        results.push(recoveryResult(attempt)!)
        continue
      }
    }
    if (mode === 'reason') {
      // The recomputed decision requires a current checkout.
      attempt.recovery = { status: 'reasoning', detail, seal: seal(tree!) }
      tickets.push({ guard: guardFor(run, plan, id, requestId), cwd: tree!.cwd, context: {
        packageId: id, task: attempt.task, originalCheck: reviewText(attempt.check).slice(0, 2000),
        evidence: reviewText(attempt.evidence ?? '').slice(0, 2500),
        prior: taskCorrections(run, id, attempt.task).slice(-3).map(c => reviewText(c.instruction).slice(0, 1000)),
        inputs: inspectWorkspace(run, source, id, 'inputs'),
        worktree: inspectWorkspace(run, source, id, 'worktree'),
      } })
    } else if (!mode) attempt.recovery = { status: 'deferred', detail }
    results.push(mode && mode !== 'reason' ? queueRecovery(run, attempt, mode, detail, current.input) : recoveryResult(attempt)!)
  }
  return { results, wakeAt, tickets }
}

export function finishReasoning(run: Run, source: Source, guard: Guard, advice: { strategy?: string; blocked?: string }) {
  const attempt = run.attempts.find(a => a.requestId === guard.requestId && a.packageId === guard.packageId)
  if (attempt?.recovery?.status !== 'reasoning') return
  let detail = safeGuidance(advice.blocked) ? advice.blocked : 'No grounded recovery strategy. Inspect the diagnosis and supply missing context.'
  try {
    checkGuard(run, source, guard)
    const tree = run.workspaces.find(w => w.packageId === attempt.packageId)
    if (!tree || seal(tree) !== attempt.recovery.seal ||
        automaticDecision(run, source, attempt.packageId, attempt.requestId)?.mode !== 'reason') throw Error('Evidence changed')
    if (safeGuidance(advice.strategy)) return { queued: true, result: queueRecovery(run, attempt, 'strategy',
      'Queued a different scoped approach from independent diagnostic evidence.', undefined, advice.strategy) }
  } catch { detail = 'Plan, pause state or worktree changed during reasoning. Inspect the blocker before retrying.' }
  attempt.recovery = { status: 'deferred', detail }
  return { queued: false, result: recoveryResult(attempt)! }
}
