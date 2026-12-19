import { createHash } from 'node:crypto'
import type { GitHubAccess } from '../review/github-access.ts'
import { accepted, publishingRows } from '../review/pull-requests.ts'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { pendingFinish } from '../review/cleanup.ts'
import { attention } from './attention.ts'
import { previewApproval } from '../plans/approval.ts'
import { active, reviewPlan, type Source } from '../plans/binding.ts'
import type { Row } from './board.ts'
import { history } from '../coordinator/chat.ts'
import type { RunPreview } from './panel.ts'
import { rowsFor } from './view.ts'
import { scope, type sections } from './sections.ts'

type Item = Parameters<typeof sections>[0][number]
type Snapshot = RunPreview['state']

function waitingForMerges(plan: RunPreview['plan'], state: Snapshot) {
  const integrated = new Set(state.milestones.map(m => m.packageId))
  return plan.packages.some(p => p.blockers.length && !integrated.has(p.id) && p.blockers.every(id => integrated.has(id)))
}

export function phaseFor(plan: ReturnType<typeof reviewPlan>, state: Snapshot, started: boolean) {
  if (plan.packages.every(p => state.milestones.some(m => m.packageId === p.id)) && !state.attempts.some(active))
    return 'final'
  if (state.paused) return 'paused'
  return started || state.attempts.length ? 'running' : 'ready'
}

export function planItem(
  key: string,
  source: Source,
  title: string,
  markdown: string,
  run?: RunPreview,
  error?: string,
  github?: GitHubAccess,
) {
  const header: Row = { id: key + ':README', label: title, details: [source.path, '', markdown], tone: 'accent' }
  const item: Item = { key, title, phase: 'review', rows: [header], reviews: [] }
  const nested = (row: Row) => item.rows.push({ ...row, id: key + ':' + row.id, level: 1 + (row.level ?? 0) })
  function action(id: string, label: string, details: string[]) {
    nested({ id, action: id, label, details })
  }
  const revision = createHash('sha256').update(markdown).digest('hex')
  function remove(started: boolean) {
    nested({ id: 'delete', label: started ? '⚠ Cancel & delete plan' : '⚠ Delete plan', tone: 'warn',
      action: 'delete ' + revision, details: [source.path,
        'After confirmation · Remove this plan from the sidebar and rename its README to a hidden recovery file.',
        ...(started ? ['Stop this run and its agents. Remove clean temporary worktrees. Keep uncommitted changes and published work.'] : [])] })
  }
  function replace(archived = false) {
    nested({ id: 'replace', label: archived ? 'Use README as new plan' : '⚠ Cancel old & use README',
      tone: 'warn', action: 'replace ' + revision, details: [source.path,
        archived ? 'Start a fresh review with this README. Existing deliveries remain intact.' :
          'After confirmation · Stop the old run and its agents. Remove clean temporary worktrees. Preserve unfinished edits.',
        'Return this README to Plan Review without reusing old approvals or starting agents.', '', markdown] })
  }
  if (existsSync(join(key, 'archived.json'))) {
    item.phase = 'archived'
    header.tone = 'muted'
    for (const path of pendingFinish(key)?.kept ?? []) header.details.push('Preserved worktree · ' + path)
    header.details.push('', ...history(key))
    const delivery = github && accepted(key)
    if (github && delivery) item.rows.push(...publishingRows(key, delivery, github))
    replace(true)
    return item
  }
  function editDraft() {
    action('editDraft', 'Edit README', header.details)
    action('proposeDraft', 'Propose changes', ['Review the proposed README before saving.', '', markdown])
  }
  try {
    if (error) throw Error(error)
    if (!run) {
      if (existsSync(join(key, 'source.json')) || existsSync(join(key, 'session.sqlite'))) {
        item.phase = 'paused'
        replace()
        remove(true)
        action('reattach', 'Reattach for inspection', ['Restore this existing run without starting agents.'])
        return item
      }
      const plan = reviewPlan(source)
      const ready = previewApproval(key, plan.fingerprint)
      item.phase = ready ? 'ready' : 'review'
      action('chat', 'Chat with orchestrator', [...history(key).reverse(), source.path])
      if (!ready) editDraft()
      const details = [
        source.path,
        'Committed HEAD ' + plan.head,
        ...plan.packages.map((p) => p.id + ' · ' + p.title),
      ]
      if (ready) {
        nested({id:'launch', action:'launch ' + plan.fingerprint, tone:'warn', label:'Start & run agents',
          details:['Immediate · Create isolated worktrees and launch eligible agents. Local edits are excluded. No push.', ...details]})
        action('revoke', 'Return to review', ['Withdraw approval to edit this plan. No files change.'])
      } else nested({ id: 'approve', action: 'approve ' + plan.fingerprint, label: 'Approve plan',
        details:['Move to Ready. No worktrees or agent launches.', ...details, '', markdown]})
      remove(false)
      scope(plan).forEach(nested)
      return item
    }
    const plan = run.plan
    if (reviewPlan(source).fingerprint !== plan.fingerprint) throw Error('README or checkout changed')
    const state = run.state
    item.phase = phaseFor(plan, state, run.started)
    const pending = pendingFinish(key)
    if (pending) {
      action('delivery', 'Resume ' + pending.mode, ['Finish the previously authorized cleanup.', ...pending.kept])
      return item
    }
    const tasks = plan.packages.flatMap((p) => p.tasks)
    const verified = tasks.filter((t) => state.attempts.findLast((a) => a.task === t.id)?.state === 'verified')
    const progress = verified.length + '/' + tasks.length
    header.label = progress + ' ' + title
    header.details.unshift(progress + ' verified · ' + state.attempts.filter(active).length + ' active', '')
    item.attention = attention(key, title, plan, state)
    for (const finding of run.findings ?? []) {
      if (finding.action?.startsWith('activity ') && !state.attempts.some(a =>
        a.state === 'running' && finding.action === 'activity ' + a.runId)) continue
      if (finding.id === 'dispatch' && (state.paused || run.capacity)) continue
      item.attention.push({ ...finding, id: key + ':health-' + finding.id,
        details: [title, ...finding.details], tone: 'warn' })
    }
    if (github) item.rows.push(...publishingRows(key, { packages: state.milestones }, github))
    if (item.phase !== 'final') remove(true)
    for (const row of rowsFor(run)) {
      if (item.phase === 'final' && row.action &&
          !['delivery', 'chat', 'nvim'].includes(row.action)) continue
      if (item.phase === 'running' && row.action === 'start') continue
      if (item.phase === 'running' && row.action === 'resume' && !run.capacity && !state.attempts.some(a => a.state === 'uncertain')) {
        if (!waitingForMerges(plan, state)) continue
        row.label = 'Check merges & resume'
      }
      nested(row)
      const blocker = item.attention.find((r) => r.action === 'resolve ' + row.id)
      if (blocker) nested({ ...blocker, id: 'resolve ' + row.id, level: 1, label: 'Resolve blocker' })
      const fixes = state.corrections.filter((c) => c.packageId === row.id)
      if (fixes.length)
        nested({
          id: 'history ' + row.id,
          label: 'Corrections · ' + fixes.length,
          level: 1,
          details: fixes.flatMap((c, i) => [
            '#' + (i + 1) + ' · ' + (c.human ? 'Operator' : 'Automatic') + ' · ' + c.task,
            c.instruction,
            '',
          ]),
        })
    }
    for (const pkg of plan.packages) {
      if (state.milestones.some((m) => m.packageId === pkg.id)) continue
      const review = state.reviews.findLast((r) => r.packageId === pkg.id)
      if ((!review?.drafted && !review?.noChange) || review.stale) continue
      if (!item.reviews.length) item.reviews.push({
        id: key + ':inbox', label: title, action: 'chat', tone: 'accent',
        details: ['Chat with orchestrator · pending package reviews', ...history(key).reverse()],
      })
      const details = [pkg.title, 'Awaiting your approval · round ' + review.round,
        ...pkg.tasks.map(t => t.id + ' ' + t.title)]
      item.reviews[0].details.splice(1, 0, pkg.id + ' · ' + pkg.title)
      item.reviews.push({ id: key + ':inbox-' + pkg.id, label: pkg.id + ' · ' + pkg.title,
        level: 1, tone: 'warn', details })
      for (const row of item.rows) {
        const [mode, id] = row.action?.split(' ') ?? []
        if (id === pkg.id && ['changes', 'draft', 'milestone', 'nvim'].includes(mode))
          item.reviews.push({ ...row, id: key + ':inbox-' + row.action, level: 2 })
      }
    }
  } catch (e) {
    header.tone = 'warn'
    header.details.unshift(String(e))
    if (run || error) {
      item.phase = 'paused'
      if (!/plan or checkout changed|README or checkout changed|Unexpected plan syntax/i.test(String(e))) {
        action('reattach', 'Retry opening plan', [String(e)])
        remove(true)
        return item
      }
      try {
        const disk = reviewPlan(source)
        item.phase = 'review'
        header.label = 'Changed · ' + title
        header.details.unshift('The saved coordinator is separate from this README. Choose whether to replace it or reconcile edits.')
        replace()
        action('reconcile', 'Reconcile existing run', ['Apply compatible edits to the saved run and pause. Integrated packages cannot change.', markdown])
        scope(disk).forEach(nested)
      } catch (parseError) {
        header.details.unshift(String(parseError))
        replace()
      }
    }
    if (!run && !error) editDraft()
    remove(!!run || !!error)
  }
  return item
}
