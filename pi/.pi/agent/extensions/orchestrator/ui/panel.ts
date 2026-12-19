import { editChat, type Sidebar } from './dashboard.ts'
import { canOpenNeovim } from '../bus/tmux.ts'
import { board, type Row } from './board.ts'
import { setupPreview } from '../workspace/environment.ts'
import { attention } from './attention.ts'
import { misplaced } from '../workspace/repair.ts'
import { history } from '../coordinator/chat.ts'
import { clean, type Context } from '../host.ts'
import { active, permissionBlock, canSkip } from '../plans/binding.ts'
import type { open } from '../coordinator/run.ts'

export type Run = Awaited<ReturnType<typeof open>>
export type RunPreview = Pick<Run, 'plan' | 'started' | 'directory'> & {
  findings?: Run['findings']
  capacity?: 'waiting' | 'exhausted'
  state: Awaited<ReturnType<Run['execution']['inspect']>>
}
export type Preferences = { width?: number; folded?: string[]; selected?: string; hidden?: boolean; nested?: boolean; top?: number }
const sidebars = new WeakMap<Context, Sidebar>()
type Choice = { id: string; action?: string }
export async function show(
  ctx: Context,
  rows: Row[],
  prefs: Preferences,
  watch?: (refresh?: (poll?: boolean) => void) => void,
  reload?: () => Promise<Row[]>,
  manual?: () => void,
) {
  if (reload) sidebars.set(ctx, { rows, prefs })
  let disposed = false
  try {
    const result = await ctx.ui.custom<Choice>(
      (tui, _theme, _keys, done) => {
        let finish = done
        if (reload) {
          // Collapse bursts of agent events into one refresh plus at most one queued pass.
          let loading = false
          let dirty = false
          let indicator: {row: Row; label: string} | undefined
          const refresh = async () => {
            dirty = true
            if (loading) return
            loading = true
            while (dirty && !disposed) {
              dirty = false
              try {
                const next = await reload()
                if (disposed || dirty) continue
                rows.splice(0, rows.length, ...next)
                tui.requestRender()
              } catch (e) {
                if (!disposed) ctx.ui.notify(clean(String(e)), 'error')
              }
            }
            loading = false
            if (indicator) {
              indicator.row.label = indicator.label
              if (!disposed && rows.includes(indicator.row)) tui.requestRender()
              indicator = undefined
            }
          }
          // Repeated version polls describe the same pending change. Only
          // explicit refreshes or coordinator events invalidate an in-flight scan.
          watch?.(poll => { if (!poll || !loading) void refresh() })
          finish = choice => {
            if (choice.action !== 'refresh') return done(choice)
            const row = rows.find(row => row.id === choice.id)
            if (row && !indicator) {
              indicator = { row, label: row.label }
              row.label = 'Refreshing…'
              tui.requestRender()
            }
            manual?.()
            void refresh()
          }
        }
        prefs.nested = !reload
        return board(tui, rows, prefs.selected ?? '', finish, prefs)
      },
      { overlay: true, overlayOptions: { width: '100%', anchor: 'center' } },
    )
    prefs.selected = result?.id
    return result?.action
  } finally {
    disposed = true
    watch?.()
  }
}

async function resolveBlock(ctx: Context, run: Run, id: string) {
  const { execution, review, plan, source, directory } = run
  const state = await execution.inspect()
  const finding = attention(directory, plan.path, plan, state).find((row) => row.action === 'resolve ' + id)
  if (!finding) throw Error('This finding is no longer current.')
  const round = state.reviews.findLast((r) => r.packageId === id)
  const pending = state.attempts.some((a) => a.packageId === id && active(a))
  const fix = !pending ? misplaced(source, plan.fingerprint, state, id) : undefined
  const rows: Row[] = [{ id: 'findings', label: id + ' · Findings', details: finding.details }]
  const control = (key: string, label: string, action = key, ...notes: string[]) =>
    rows.push({ id: key, action, label, details: [...notes, ...finding.details] })
  const permissions = state.attempts.filter(a => a.packageId === id && permissionBlock(a))
  const target = !pending && permissions.length === 1 ? permissions[0] : undefined
  const retryNote = target ? ['Ask to install missing dependencies to dispatch the resolver here. It can use the network and local shell. Verified inputs trigger a ' + target.agent + ' retry.'] : []
  control('chat', 'Ask orchestrator', 'chat ' + id, ...retryNote)
  if (fix) rows.push({ id: 'fix', label: 'Apply verified fix', action: 'fix', tone: 'good',
    details: [fix.description, fix.evidence, 'The coordinator rechecks file ownership and contents before acting. Resume to repeat checks.'] })
  const steps = state.attempts.filter((a) =>
    round && !round.stale && a.packageId === id && a.round === round.round && a.stage &&
    (a.state === 'blocked' || (a.state === 'uncertain' && !['simplify', 'document'].includes(a.stage))),
  )
  if (!pending && steps.some(step => step.stage === 'simplify' && step.state === 'blocked'))
    control('scope', 'Review additional files', 'scope',
      'On Resume, independently assess up to five additional tracked source or test files before retrying simplification.')
  for (const step of steps) {
    for (const mode of ['Retry', 'Skip']) {
      if (mode === 'Skip' && !canSkip(step.stage, round?.reworking)) continue
      const key = mode + ' ' + step.requestId
      rows.push({
        id: key,
        label: (step.state === 'uncertain' ? 'Verified stopped · ' : '') + mode + ' · ' + step.stage,
        tone: step.state === 'uncertain' ? 'warn' : undefined,
        action: key,
        details: [
          ...(step.state === 'uncertain' ? [
            'Select only if you verified the original runner stopped. Continuing while it runs risks duplicate work.',
            'Request ' + step.requestId,
          ] : []),
          mode === 'Skip' ? 'Record a reason and continue without this check.' : 'Retry this step on Resume.',
          ...finding.details,
        ],
      })
    }
  }
  if (!pending && !round?.stale) {
    if (!permissions.length) control('guide', 'Give instructions', 'guide', 'Send a scoped correction to the worker on resume.')
    if (round) control('retry', 'Repeat checks', 'repeat', 'Repeat the package review after a manual correction.')
    else
      for (const a of state.attempts.filter((a) => a.packageId === id && !a.stage && a.state === 'blocked')) {
        control('retry' + a.task, 'Retry worker · ' + a.task, 'retry ' + a.task)
        control('reverify' + a.task, 'Reverify · ' + a.task, 'reverify ' + a.task)
      }
  }
  control('plan', 'Edit plan', 'edit')
  if (canOpenNeovim && state.workspaces.some(w => w.packageId === id))
    control('nvim', 'Open Neovim', 'nvim ' + id)
  const action = await show(ctx, rows, {})
  if (!action) return
  const [mode, requestId] = action.split(' ')
  if (mode === 'Retry' || mode === 'Skip') {
    const step = steps.find((a) => a.requestId === requestId)
    if (!step || (mode === 'Skip' && !canSkip(step.stage, round?.reworking))) throw Error('Review step unavailable.')
    const label = id + ' · ' + step.stage
    let reason: string | undefined
    if (mode === 'Skip') {
      reason = (await ctx.ui.input('Reason for skipping ' + label))?.trim()
      if (!reason) return
    }
    await review.step(requestId, reason)
    ctx.ui.notify(label + (reason ? ' skipped.' : ' retry queued.') + ' Plan paused. Choose Resume to continue.')
    return
  }
  if (action === 'scope') {
    await review.scope(id, 'Check whether the reported defect requires additional files within the existing objective.')
  } else if (action === 'fix' && fix) {
    if (!await review.fix(id, fix.description, fix.evidence)) return
  } else if (action === 'guide') {
    const text = await ctx.ui.editor('Correction for ' + id + ' · Existing scope only')
    if (!text?.trim()) return
    await review.correct(id, text)
  } else if (action === 'repeat') {
    await review.repaired(id, 'Repeat independent checks on the current files. No further edits requested.')
  } else return perform(ctx, run, action)
  ctx.ui.notify(id + ' queued. Choose Resume to run verification and reviews.')
}

// Plan and package review chat share editor comments; blocker and runner drafts do not.
const drafts = new WeakMap<Context, Map<string, Run['draft']>>()

export async function conversationPane(ctx: Context, directory: string, action: string,
  send: (text: string) => Promise<string | false>, run?: Run) {
  const [mode, id] = action.split(' ')
  const title = id && (mode === 'steer' ? 'Guide ' : mode === 'changes' ? 'Request changes · ' : 'Ask orchestrator · ') + id
  let draft = action === 'chat' || mode === 'changes' ? run?.draft : undefined
  if (!draft) {
    const key = directory + ':' + action
    const saved = drafts.get(ctx) ?? new Map<string, Run['draft']>()
    draft = saved.get(key) ?? { text: '', onAppend: () => () => {} }
    saved.set(key, draft)
    drafts.set(ctx, saved)
  }
  const skills = mode === 'chat' ? await ctx.ui.chatSkills?.() : undefined
  for (;;) {
    const input = editChat(ctx, draft, history(directory), sidebars.get(ctx), title, skills)
    const text = await (ctx.ui.waitForChat ? ctx.ui.waitForChat(input) : input)
    if (!text?.trim()) return
    let sent = false
    try { sent = await send(text) !== false }
    finally { if (!sent) draft.text = text + (draft.text ? '\n\n' + draft.text : '') }
    if (!sent) return
  }
}

export async function perform(ctx: Context, run: Run, action: string): Promise<void> {
  const [mode, id, flag] = action.split(' ')
  if (mode === 'setup') {
    const tree = (await run.execution.inspect()).workspaces.find(w => w.packageId === id)
    if (!tree || !flag || tree.pendingSetup !== flag) throw Error('Setup request changed. Refresh first.')
    const preview = setupPreview(run.plan.cwd, tree.cwd, flag)
    const details = [id, preview ?? 'Configuration or checkout changed. Discard this request and Resume to review setup again.']
    const rows = [{ id: 'decline', action: 'decline', label: 'Decline setup and pause plan', details }]
    if (preview) rows.push({ id: 'approve', action: 'approve', label: 'Trust setup and continue', details })
    const choice = await show(ctx, rows, { nested: true })
    if (choice === 'approve' && preview) await run.workspace.approve(id, flag)
    if (choice === 'decline') await run.workspace.decline(id, flag)
    return
  }
  if (mode === 'nvim') return run.editor.open(id)
  if (mode === 'draft') {
    const proposal = await run.review.proposal(id)
    const { draft, groups, kind } = proposal
    await show(ctx, [
      ...groups.map(({ title, paths }, i) => ({
        id: 'commit-' + i,
        label: clean((i + 1) + '. ' + title),
        details: [id + ' · Commit ' + (i + 1) + ' of ' + groups.length, clean(title), ...paths.map(path => clean(path))],
      })),
      { id: 'description', label: kind === 'no-change' ? 'Verified without changes' : 'Description & checks', details: [draft.description] },
      ...(proposal.kind === 'changes' ? [{ id: 'snapshot', label: 'Reviewed diff', details: [proposal.digest, clean(proposal.draft.preview)] }] : []),
      { id: 'back', label: 'Back to plan', action: 'back', details: ['Return without committing.'] },
    ], {})
    return
  }
  if (mode === 'resolve') return resolveBlock(ctx, run, id)
  if (mode === 'retry' || mode === 'reverify') {
    await run.worker.retry(id, mode === 'reverify')
    return
  }
  if (mode === 'activity' || mode === 'steer') {
    for (;;) {
      const attempt = (await run.execution.inspect()).attempts.find((a) => a.runId === id)
      if (!attempt) throw Error('This attempt is no longer current')
      const details = await run.worker.activity(id).catch((e) => [String(e), attempt.evidence ?? ''])
      const rows: Row[] = [
        { id: 'activity', label: attempt.agent + ' · ' + attempt.state, details },
        { id: 'refresh', action: 'refresh', label: 'Refresh activity', details },
      ]
      if (attempt.state === 'running') rows.push(
        { id: 'guide', action: 'guide', label: 'Send guidance', details },
        { id: 'stop', action: 'stop', label: 'Stop specialist & tools', tone: 'warn', details },
      )
      const selection = await show(ctx, rows, {})
      if (selection === 'stop') {
        if (!await ctx.ui.confirm('Stop this specialist and its tools?', clean([attempt.packageId, attempt.task, attempt.agent, id,
          'Partial edits remain. Inspect them before retrying.'].join('\n')))) continue
        if (!ctx.isProjectTrusted()) throw Error('Project trust changed')
        await run.worker.stop(id)
        return
      }
      if (selection === 'refresh') continue
      if (selection !== 'guide') return
      break
    }
  }
  if (mode === 'chat' || mode === 'steer' || mode === 'changes')
    return conversationPane(ctx, run.directory, action,
      text => mode === 'steer' ? run.worker.steer(id, text) :
        run.chat.send(text, mode === 'changes' ? { packageId: id } : { scope: id }), run)
  if (mode === 'edit' || mode === 'reconcile' || mode === 'propose' || mode === 'followup')
    return run.execution.edit(mode, id)
  if (mode === 'start' || mode === 'resume' || mode === 'pause') return run.execution[mode]()
  if (mode === 'milestone') return run.execution.integrate(id, flag === 'clean')
  if (mode === 'recreate') {
    ctx.ui.notify(clean(await run.workspace.recreate(id)))
    return
  }
  if (mode === 'review-docs') return run.review.includeApiDocs(id)
  if (mode === 'review') return run.review.start(id, flag === 'docs')
  throw Error('Unknown dashboard action')
}
