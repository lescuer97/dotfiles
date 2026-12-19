import { repeated } from '../coordinator/health.ts'
import { active, canSkip, type reviewPlan } from '../plans/binding.ts'
import type { Row } from './board.ts'
import type { inspectExecution } from '../execution/scheduler.ts'

export function attention(key: string, title: string, plan: ReturnType<typeof reviewPlan>,
  state: Awaited<ReturnType<typeof inspectExecution>>): Row[] {
  const rows: Row[] = []
  for (const pkg of plan.packages) {
    if (state.milestones.some(m => m.packageId === pkg.id)) continue
    const tree = state.workspaces.find(w => w.packageId === pkg.id)
    const queuedRecovery = state.corrections.findLast(c => c.packageId === pkg.id)?.retired.find(a => a.recovery?.mode)
    if (tree?.pendingSetup) rows.push({
      id: key + ':setup-' + pkg.id, label: pkg.id + ' · Review workspace setup',
      action: 'setup ' + pkg.id + ' ' + tree.pendingSetup, tone: 'warn',
      details: [title, pkg.title, tree.cwd, 'Setup needs approval before verification can continue.',
        ...(queuedRecovery ? [queuedRecovery.task + ' · ' + queuedRecovery.agent, queuedRecovery.recovery!.detail] : [])],
    })
    const review = state.reviews.findLast(r => r.packageId === pkg.id)
    const current = new Map(state.attempts.filter(a => a.packageId === pkg.id &&
      (a.stage ? review && a.round === review.round : pkg.tasks.some(t => t.id === a.task)))
      .map(a => [a.stage ?? a.task, a]))
    const attempts = [...current.values()]
    const blocked = attempts.filter(a => a.state === 'blocked')
    const loop = blocked.find(a => repeated(a, state.corrections, review?.hasConfirmedCorrection ? pkg.id : undefined))
    const uncertain = attempts.filter(a => a.state === 'uncertain')
    const stopping = attempts.filter(a => a.state === 'running' && a.operatorStopped)
    if (!uncertain.length && !blocked.length && !stopping.length && !review?.stale) continue
    const pending = attempts.filter(a => active(a) && a.state !== 'uncertain').map(a => a.stage ?? a.task)
    const details = [title, pkg.id + ' · ' + pkg.title]
    const history = state.corrections.filter(c => c.packageId === pkg.id)
    if (loop) details.push((loop.progress ? 'Same failure with no observed progress.' : 'Same failure three times.') +
      ' Automatic correction stopped. Inspect the evidence and provide new guidance.')
    if (history.length) details.push('Correction history · '+history.length+' attempts')
    if (review?.stale) details.push(review.issue ?? 'The reviewed snapshot changed. A new review is required.')
    for (const a of stopping) details.push('', (a.stage ?? a.task) + ' · ' + a.agent + ' · Stop not yet confirmed',
      'Wait for exact exit proof or reconcile the original runner. No automatic retry.', 'Request ' + a.requestId)
    for (const a of uncertain) {
      details.push('', (a.stage ?? a.task) + ' · Launch unconfirmed',
        'Pi did not confirm the runner. Approval is unavailable until checks and the commit draft finish.',
        'Choose Resume on the plan to look up the original runner. If lookup fails, reconcile before retrying.',
        ...(a.stage && !['simplify', 'document'].includes(a.stage)
          ? ['Once you confirm the runner stopped, open this finding to retry' + (canSkip(a.stage) ? ' or skip this step.' : '.')] : []),
        ...(a.evidence ? [a.evidence] : []), ...(a.recovery ? [a.recovery.detail] : []), 'Request ' + a.requestId)
    }
    for (const a of blocked) {
      if (a.repair) details.push('Repair ' + a.repair.status + ' · ' + a.repair.description,
        'Inspect files before retrying or repeating checks. No automatic replay.')
      details.push('', (a.stage ? 'Round ' + a.round + ' · ' + a.stage : a.task) + ' · ' + a.agent,
        a.need ? 'Permission · ' + a.need + ' · choose an action' : a.category ?? a.check, a.evidence || 'No evidence recorded.')
      if (a.recovery) details.push(`Recovery ${a.recovery.status} · ${a.recovery.detail}`)
      else if (state.paused) details.push('Plan paused. Resume only after inspecting the original attempt.')
    }
    if (pending.length) details.push('', 'Wait for outstanding specialists before retrying · ' + pending.join(', '))
    rows.push({ id: key + ':attention-' + pkg.id, label: pkg.id + ' ' + (loop ? 'Repeated failure · ' + (loop.stage ?? loop.task) : pkg.title),
      action: 'resolve ' + pkg.id, details, tone: 'warn' })
  }
  return rows
}
