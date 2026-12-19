import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { canOpenNeovim } from '../bus/tmux.ts'
import type { Row } from './board.ts'
import { active, type Attempt } from '../plans/binding.ts'
import { history } from '../coordinator/chat.ts'
import type { RunPreview } from './panel.ts'

function evidence(a: Attempt) {
  return [a.agent + ' · ' + (a.stage ?? a.task) + ' · ' + a.state, a.runId ?? a.requestId, a.evidence ?? ''].filter(Boolean)
}

export function rowsFor({ plan, directory, started, state, capacity }: RunPreview) {
  // Only display the expected location here. Validate the actual worktree when sending.
  const location = existsSync(join(directory, 'integration.json')) ? join(directory, 'worktrees', 'main') : plan.cwd
  const rows: Row[] = [
    { id: 'chat', action: 'chat', label: 'Chat with orchestrator', details: [...history(directory).reverse(), location] },
    { id: 'edit', action: 'edit', label: 'Edit README',
      details: ['Pause the run and edit this README. Enter saves and invalidates affected task results.'] },
    { id: 'propose', action: 'propose', label: 'Propose changes',
      details: ['Describe a revision in chat and inspect the proposed README.'] },
  ]
  if (canOpenNeovim && location !== plan.cwd && existsSync(location))
    rows.push({ id: 'nvim', action: 'nvim', label: 'Open Neovim · integration', details: [location] })
  if (!state.workspaces.length)
    rows.push({ id: 'start', action: state.paused ? 'resume' : 'start', label: 'Set up & run',
      details: ['Provision all eligible packages and start specialists. Project setup may require approval.'] })
  if (started && !state.paused && !state.attempts.length)
    rows.push({ id: 'pause', action: 'pause', label: 'Pause', details: ['Stop queued work.'] })
  return rows.concat(planRows(plan, state, capacity))
}

export function planRows(plan: RunPreview['plan'], state: RunPreview['state'], capacity?: RunPreview['capacity']): Row[] {
  const rows: Row[] = []
  function control(label: string, action: string, description: string, level = 0) {
    rows.push({ id: action, label, action, details: [description], level, tone: 'accent' })
  }
  const integrated = new Map(state.milestones.map(m => [m.packageId, m]))
  const latest = new Map(state.attempts.filter(a => !a.stage).map(a => [a.task, a]))
  const verified = (id: string) => latest.get(id)?.state === 'verified'
  if (plan.packages.every(p => integrated.has(p.id))) {
    control('Final delivery', 'delivery', 'Inspect the integrated changes and verification results.')
  } else if (state.workspaces.length) {
    if (!state.paused && state.attempts.length) control('Pause', 'pause', 'Stop new dispatches. Running specialists may finish.')
    if (capacity && !state.paused) {
      rows.push({ id: 'capacity', label: 'Waiting for capacity', tone: 'warn',
        details: [capacity === 'waiting' ? 'Pi is full. Retrying automatically.' : 'Automatic retries exhausted. Retry when a slot is free.'] })
      if (capacity === 'exhausted') control('Retry dispatch', 'resume', 'Reconcile current attempts and retry eligible work.')
    } else if (state.paused || state.attempts.length) control('Resume', 'resume', 'Reconcile existing attempts and dispatch eligible work.')
    else control('Start', 'start', 'Run eligible tasks in provisioned worktrees.')
  }
  for (const pkg of plan.packages) {
    const { id } = pkg
    const tree = state.workspaces.find(w => w.packageId === id)
    const milestone = integrated.get(id)
    const review = state.reviews.findLast(r => r.packageId === id)
    const attempts = state.attempts.filter(a => a.packageId === id)
    const waiting = pkg.blockers.filter(dep => !integrated.has(dep))
    const complete = pkg.tasks.every(t => verified(t.id))
    const live = attempts.some(active)
    const uncertain = attempts.find(a => a.state === 'uncertain')
    const blocked = pkg.tasks.some(t => latest.get(t.id)?.state === 'blocked') ||
      attempts.some(a => a.stage && a.round === review?.round && a.state === 'blocked')
    function status() {
      if (milestone) return milestone.noChange ? 'Accepted without changes' : 'Integrated'
      if (waiting.length) return 'Waiting for ' + waiting.join(', ')
      if (review?.stale) return 'Review outdated'
      if (review?.drafted || review?.noChange) return 'Awaiting approval'
      if (blocked) return 'Blocked'
      if (uncertain) return 'Launch unconfirmed · ' + (uncertain.stage ?? uncertain.task)
      if (review?.reworking) return live ? 'Reworking' : 'Rework queued'
      if (live) return 'Active'
      if (complete) return 'Ready for review'
      if (tree) return 'Provisioned'
      if (pkg.blockers.length) return 'Waiting for final branch · ' + pkg.blockers.join(', ') + ' · Check merges & resume'
      return 'Waiting for setup'
    }
    const attention = uncertain || blocked || review?.stale || review?.drafted || review?.noChange
    const icon = milestone ? '✓' : attention ? '!' : live ? '●' : '○'
    rows.push({
      id, label: icon + ' ' + id + ' ' + pkg.title, tone: milestone ? 'good' : attention ? 'warn' : live ? 'accent' : undefined,
      details: [status(), pkg.tasks.filter(t => verified(t.id)).length + '/' + pkg.tasks.length + ' verified',
        tree?.branch, tree?.cwd, milestone?.tip, review && 'Review round ' + review.round, review?.digest, review?.issue,
        ...state.corrections.flatMap(c => c.packageId === id && c.previousWorkspace ? ['Previous checkout retained · ' + c.previousWorkspace.cwd] : []),
        ...attempts.filter(a => a.stage).flatMap(evidence), '', pkg.context].filter((v): v is string => v !== undefined),
    })
    if (milestone) {
      const action = 'followup ' + id
      rows.push({ id: action, action, label: 'Add follow-up', level: 1, details: ['Keep the integrated package intact.'] })
    }
    for (const task of pkg.tasks) {
      const taskAttempts = attempts.filter(a => a.task === task.id && !a.stage)
      const current = latest.get(task.id)
      const pending = task.blockers.filter(dep => !verified(dep))
      const marker = !current ? '○' : current.state === 'verified' ? '✓' : active(current) ? '●' : current.state === 'blocked' ? '!' : '◐'
      rows.push({ id: task.id, level: 1, label: marker + ' ' + task.id + ' ' + task.title,
        tone: marker === '!' ? 'warn' : marker === '✓' ? 'good' : undefined,
        details: [current?.state ?? (pending.length || waiting.length ? 'Waiting' : 'Pending'), task.title,
          'Done when · ' + task.doneWhen, 'Dependencies · ' + (task.blockers.join(', ') || 'None'),
          ...taskAttempts.flatMap(evidence),
          ...state.retries.filter(r => r.task === task.id).flatMap(r => ['Previous attempt', ...r.retired.flatMap(evidence)])] })
      for (const a of taskAttempts) agentRow(a, 2)
      if (current?.state === 'blocked' && tree && !live && !milestone) {
        const reason = current.evidence || 'No completion evidence'
        control('Retry worker', 'retry ' + task.id, reason + '\nKeep edits and queue the worker again. Resume to dispatch.', 2)
        control('Reverify existing work', 'reverify ' + task.id, reason + '\nSkip implementation and independently check the existing files on resume.', 2)
      }
    }
    for (const a of attempts.filter(a => a.stage)) agentRow(a, 1)
    if (milestone || !tree) continue
    if (canOpenNeovim) control('Open Neovim', 'nvim ' + id, tree.cwd + '\nNeovim on the left, Lazygit on the right.', 1)
    if (!live) control('Recreate worktree', 'recreate ' + id,
      'Use a fresh branch and checkout at the pinned base. Preserve the old receipt and checkout; inspect the transfer before confirming.', 1)
    if (!state.documentApi?.[id] && !review?.drafted && !review?.noChange)
      control('Include API docs', 'review-docs ' + id, 'Include API documentation in this package’s review when that stage has not passed; otherwise use Review with API docs for a fresh round.', 1)
    if (complete && !live && !state.paused && (review?.round ?? 0) < 3 && (!review?.reworking || review.stale)) {
      const checks = 'Run simplification, checks, independent reviews, security and commit drafting in ' + tree.cwd
      control(review ? 'Review again' : 'Run reviews', 'review ' + id,
        checks + '\nWith no changes, inspect verified outcomes instead; no commits will be drafted.', 1)
      control('Review with API docs', 'review ' + id + ' docs', checks + '\nAlso document changed public APIs before verification.', 1)
    }
    if (review && !review.stale) {
      control('Request changes', 'changes ' + id,
        'Discuss feedback for ' + id + ' with the coordinator. Confirm exact instructions before rework. ' +
          (live ? 'Wait for package specialists to exit before sending; drafts are kept.' : 'The package will be rechecked and reviewed again.'), 1)
    }
    if (review?.drafted && !review.stale) {
      control('Commit plan & draft', 'draft ' + id, 'Inspect the proposed commits and description.', 1)
      control('Approve & integrate', 'milestone ' + id, 'Commit the reviewed snapshot locally and integrate it. Active plans continue eligible work. No push.', 1)
    }
    if (review?.noChange && !review.stale) {
      control('Verification evidence', 'draft ' + id, 'Inspect all independent checks at the pinned base.', 1)
      control('Approve without changes', 'milestone ' + id + ' clean', 'Accept the verified outcome without creating a commit, branch or PR. Local setup is not transferred.', 1)
    }
  }
  return rows

  function agentRow(a: Attempt, level: number) {
    const steer = a.state === 'running' && a.runId
    const action = a.runId ? (steer ? 'steer ' : 'activity ') + a.runId : undefined
    rows.push({ id: a.requestId, level, action,
      label: [a.agent, a.stage, a.state].filter(Boolean).join(' · '),
      tone: steer ? 'accent' : a.state === 'blocked' ? 'warn' : 'muted',
      details: [...evidence(a), ...(steer ? ['Enter to message this specialist.'] : [])] })
  }
}
