import { editChat } from './dashboard.ts'
import { requestsDependencies } from './dependencies.ts'
import { checkoutTools, openLazygit, openNeovim } from './tmux.ts'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { TUI } from '@earendil-works/pi-tui'
import { board, type Row } from './board.ts'
import { changes, editFile } from './changes.ts'
import { attention } from './attention.ts'
import { misplaced } from './repair.ts'
import { inspectAgent } from './inspector.ts'
import { integration } from './integration.ts'
import { checkWorkspace } from './worktrees.ts'
import { planRows } from './view.ts'
import { history, ask, steer } from './chat.ts'
import { editPlan } from './edit.ts'
import { clean, type Context } from './host.ts'
import { active, permissionBlock, canSkip, bindPlan, reviewPlan } from './binding.ts'
import type { open } from './run.ts'

export type Run = Awaited<ReturnType<typeof open>>
export type RunPreview = Pick<Run, 'plan' | 'started' | 'directory'> & {
  state: Awaited<ReturnType<Run['controller']['inspect']>>
}
export type Preferences = { width?: number; folded?: string[]; selected?: string; hidden?: boolean; nested?: boolean; top?: number }
type Choice = { id: string; action?: string }
export async function show(
  ctx: Context,
  rows: Row[],
  prefs: Preferences,
  watch?: (refresh?: (poll?: boolean) => void) => void,
  reload?: () => Promise<Row[]>,
  manual?: () => void,
) {
  let screen!: TUI
  let disposed = false
  try {
    const result = await ctx.ui.custom<Choice>(
      (tui, _theme, _keys, done) => {
        screen = tui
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
    return { action: result?.action, screen }
  } finally {
    disposed = true
    watch?.()
  }
}

export function rowsFor({ plan, directory, started, state }: RunPreview) {
  // Only display the expected location here. Validate the actual worktree when sending.
  const location = existsSync(join(directory, 'integration.json')) ? join(directory, 'worktrees', 'main') : plan.cwd
  const rows: Row[] = [
    {
      id: 'chat',
      label: 'Chat with orchestrator',
      action: 'chat',
      details: [...history(directory).reverse(), location],
    },
    {
      id: 'edit',
      label: 'Edit README',
      action: 'edit',
      details: ['Pause the run and edit this README. Enter saves and invalidates affected task results.'],
    },
    {
      id: 'propose',
      label: 'Propose changes',
      action: 'propose',
      details: ['Describe a revision in chat and inspect the proposed README.'],
    },
  ]
  if (location !== plan.cwd && existsSync(location)) {
    for (const [action, label] of checkoutTools)
      rows.push({ id: action, action, label: label + ' · integration', details: [location] })
  }
  if (!state.workspaces.length)
    rows.push({
      id: 'start',
      action: state.paused ? 'resume' : 'start',
      label: 'Set up & run',
      details: ['Provision all eligible packages and start specialists. Project setup may require approval.'],
    })
  if (started && !state.paused && !state.attempts.length)
    rows.push({ id: 'pause', action: 'pause', label: 'Pause', details: ['Stop queued work.'] })
  for (const row of planRows(plan, state)) {
    const attempt = state.attempts.find((a) => a.requestId === row.id)
    if (attempt?.runId && !row.action) row.action = 'activity ' + attempt.runId
    rows.push(row)
    if (row.action?.startsWith('diff ')) {
      for (const [tool, label] of checkoutTools) {
        const action = tool + ' ' + row.action.slice(5)
        rows.push({ ...row, id: action, action, label })
      }
    }
    if (state.milestones.some((m) => m.packageId === row.id)) {
      rows.push({
        id: 'followup ' + row.id,
        action: 'followup ' + row.id,
        label: 'Add follow-up',
        level: 1,
        details: ['Keep the integrated package intact.'],
      })
    }
  }
  return rows
}

export async function messageRun(run: Run, action: string, message: string, ctx?: Context) {
  const state = await run.controller.inspect()
  const [mode, id] = action.split(' ')
  if (mode === 'steer') {
    if (!state.attempts.some((a) => a.runId === id && a.state === 'running'))
      throw Error('Specialist is no longer running')
    await steer(run.bus, run.directory, id, message)
    return 'Guidance recorded'
  }
  const acquire = !!ctx && requestsDependencies(message)
  const packages: string[] = message.toUpperCase().match(/\bWP[1-9]\d*\b/g) ?? []
  const candidates = state.attempts.filter(a => permissionBlock(a) && (!packages.length || packages.includes(a.packageId)))
  if (!id && acquire && candidates.length !== 1)
    return 'Open the specific permission blocker under Needs Attention and use Ask orchestrator there.'
  const target = id ? candidates.find(a => a.requestId === id) : acquire ? candidates[0] : undefined
  if (id && !target) throw Error('Blocker changed. Refresh the sidebar.')
  const tree = target && state.workspaces.find(w => w.packageId === target.packageId)
  if (target && !tree) throw Error('Missing package checkout')
  if (tree) checkWorkspace(run.plan.cwd, tree)
  return ask(
    run.directory,
    tree?.cwd ?? integration(run.directory, run.plan)?.cwd ?? run.plan.cwd,
    {
      plan: run.plan.packages,
      attempts: state.attempts.filter(a => !target || a.packageId === target.packageId)
        .map(({ packageId, task, agent, state, evidence, need }) => ({ packageId, task, agent, state, evidence, need })),
      projectFiles: tree && ['package-lock.json','pnpm-lock.yaml','yarn.lock','bun.lock','uv.lock','Cargo.lock','go.mod']
        .filter(name => existsSync(join(tree.cwd, name))),
      reviews: state.reviews,
      milestones: state.milestones,
      paused: state.paused,
    },
    message,
    ctx && target && tree ? {
      acquire, task: target.task, agent: target.agent,
      async apply(decision, explanation) {
        let retainException = false
        if (target.agent === 'debug' && 'instructions' in decision) {
          const details = [target.check, '', decision.instructions, '',
            'Keeping an exception changes verification scope for this task, including regression checks and review. It grants no permissions. Revise the task to reset it.']
          const chosen = await show(ctx, [
            { id: 'back', action: 'back', label: 'Leave blocked', details },
            { id: 'once', action: 'once', label: 'Retry once · ' + target.task, details },
            { id: 'retain', action: 'retain', label: 'Approve verification exception · ' + target.task, details },
          ], {})
          if (chosen.action !== 'once' && chosen.action !== 'retain') return 'The task remains blocked.'
          retainException = chosen.action === 'retain'
        }
        if ('command' in decision) {
          const details = [explanation, '', clean(tree.cwd), '', decision.command,
            '', 'Runs once with local shell permissions, then retries ' + target.agent + '.']
          const chosen = await show(ctx, [
            { id: 'back', action: 'back', label: 'Leave blocked', details },
            { id: 'run', action: 'run', label: 'Run & retry · ' + target.task, details },
          ], {})
          if (chosen.action !== 'run') return 'No command run. The task remains blocked.'
        }
        if (!ctx.isProjectTrusted()) throw Error('A trusted project is required.')
        const paused = await run.controller.steerBlocked(target.requestId, decision, retainException)
        if ('dependencies' in decision) {
          const status = paused ? 'Queued dependency resolver. Choose Resume.' : 'Dependency resolver requested.'
          return status + ' ' + target.packageId + ' · ' + target.task + ' · ' + tree.cwd +
            '\nAfter verification the coordinator retries ' + target.agent + ' automatically.'
        }
        const result = retainException ? 'Verification exception saved.' : 'command' in decision ? 'Command succeeded.' : 'Guidance queued.'
        if (paused) return result + ' Plan paused. Choose Resume to retry ' + target.agent + '.'
        return result + ' ' + target.agent + ' retry requested for ' + target.task + '.'
      },
    } : undefined,
  )
}

async function diff(ctx: Context, run: Run, id: string) {
  const { plan, directory, controller } = run
  const tree = (await controller.inspect()).workspaces.find(w => w.packageId === id)
  if (!tree) throw Error('Missing package checkout')
  const prefs: Preferences = {}
  const comments: string[] = []
  for (;;) {
    checkWorkspace(plan.cwd, tree)
    const rows = changes(tree)
    for (const row of rows.slice(1)) row.action ??= 'review-file ' + row.id
    if (comments.length)
      rows.push({ id: 'send', action: 'send', label: 'Request changes · ' + comments.length, details: comments })
    const { action, screen } = await show(ctx, rows, prefs)
    if (!action) {
      if (comments.length && !(await ctx.ui.confirm('Discard pending comments?', clean(comments.join('\n')))))
        continue
      return
    }
    if (action === 'send') {
      const before = run.plan.fingerprint
      await controller.pause()
      await editPlan(directory, run.source, ctx.ui, 'feedback', id, comments)
      const now = reviewPlan(run.source).fingerprint
      if (now === before) continue
      await bindPlan(directory, run.source, now)
      run.reload()
      return
    }
    const row = rows.find((r) => r.action === action)!
    const path = row.details[0]
    const file = action.startsWith('file ') ? action.slice(5) : undefined
    const choice = await ctx.ui.select(clean(path), [
      ...(file && checkoutTools.has('nvim') ? ['Open Neovim'] : []),
      ...(file ? ['Pause & open in editor'] : []),
      'Comment on lines',
    ])
    if (choice === 'Comment on lines') {
      const note = await ctx.ui.input('Line range and feedback', '12–18  Preserve existing sessions')
      if (note?.trim()) comments.push(path + ' · ' + note)
    }
    if (!file || (choice !== 'Open Neovim' && choice !== 'Pause & open in editor')) continue
    const cwd = await run.checkout(id)
    if (cwd !== tree.cwd || !changes(tree).some(r => r.action === action))
      throw Error('File or checkout changed. Reopen the diff.')
    if (choice === 'Open Neovim') {
      await openNeovim(cwd, run, id, file)
      continue
    }
    await controller.pause()
    if ((await controller.inspect()).attempts.some(a => a.packageId === id && active(a)))
      throw Error('Package still has an active specialist. Wait for it to finish before editing.')
    screen.stop()
    try {
      await editFile(cwd, file)
    } finally {
      screen.start()
      screen.requestRender(true)
    }
  }
}

async function resolveBlock(ctx: Context, run: Run, id: string) {
  const { controller, plan, source, directory } = run
  const state = await controller.inspect()
  const finding = attention(directory, plan.path, plan, state).find((row) => row.action === 'resolve ' + id)
  if (!finding) throw Error('This finding is no longer current.')
  const round = state.reviews.findLast((r) => r.packageId === id)
  const pending = state.attempts.some((a) => a.packageId === id && active(a))
  const fix = !pending ? misplaced(source, plan.fingerprint, state, id) : undefined
  const rows: Row[] = [{ id: 'findings', label: id + ' · Findings', details: finding.details }]
  const permissions = state.attempts.filter(a => a.packageId === id && permissionBlock(a))
  const target = !pending && permissions.length === 1 ? permissions[0] : undefined
  rows.push({ id: 'chat', label: 'Ask orchestrator', action: target ? 'chat ' + target.requestId : 'chat',
    details: target ? ['Ask to install missing dependencies to dispatch the resolver here. It can use the network and local shell. Verified inputs trigger a ' + target.agent + ' retry.', ...finding.details] : finding.details })
  if (fix)
    rows.push({
      id: 'fix',
      label: 'Apply verified fix',
      action: 'fix',
      tone: 'good',
      details: [
        fix.description,
        fix.evidence,
        'The coordinator rechecks file ownership and contents before acting. Resume to repeat checks.',
      ],
    })
  rows.push({ id: 'diff', label: 'Inspect changes', action: 'diff', details: finding.details })
  const steps = state.attempts.filter((a) =>
    round && !round.stale && a.packageId === id && a.round === round.round && a.stage &&
    (a.state === 'blocked' || (a.state === 'uncertain' && !['simplify', 'document'].includes(a.stage))),
  )
  if (!pending && steps.some(step => step.stage === 'simplify' && step.state === 'blocked'))
    rows.push({ id: 'scope', action: 'scope', label: 'Review additional files',
      details: ['On Resume, independently assess up to five additional tracked source or test files before retrying simplification.', ...finding.details] })
  for (const step of steps) {
    for (const mode of ['Retry', 'Skip']) {
      if (mode === 'Skip' && !canSkip(step.stage)) continue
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
    if (!permissions.length) rows.push({
      id: 'guide',
      label: 'Give instructions',
      action: 'guide',
      details: ['Send a scoped correction to the worker on resume.', ...finding.details],
    })
    if (round)
      rows.push({
        id: 'retry',
        label: 'Repeat checks',
        action: 'repeat',
        details: ['Repeat the package review after a manual correction.', ...finding.details],
      })
    else
      for (const a of state.attempts.filter((a) => a.packageId === id && !a.stage && a.state === 'blocked')) {
        for (const mode of ['retry', 'reverify'])
          rows.push({
            id: mode + a.task,
            label: (mode === 'retry' ? 'Retry worker · ' : 'Reverify · ') + a.task,
            action: mode + ' ' + a.task,
            details: finding.details,
          })
      }
  }
  rows.push(
    { id: 'plan', label: 'Edit plan', action: 'edit', details: finding.details },
  )
  if (state.workspaces.some(w => w.packageId === id)) {
    for (const [action, label] of checkoutTools)
      rows.push({ id: action, action, label, details: finding.details })
  }
  const { action } = await show(ctx, rows, {})
  if (!action) return
  if (checkoutTools.has(action)) return perform(ctx, run, action + ' ' + id)
  if (action === 'diff') return diff(ctx, run, id)
  if (action === 'chat' || action.startsWith('chat ')) return promptMessage(ctx, run, action)
  const [mode, requestId] = action.split(' ')
  if (mode === 'Retry' || mode === 'Skip') {
    const step = steps.find((a) => a.requestId === requestId)
    if (!step || (mode === 'Skip' && !canSkip(step.stage))) throw Error('Review step unavailable.')
    const label = id + ' · ' + step.stage
    let reason: string | undefined
    if (mode === 'Skip') {
      reason = (await ctx.ui.input('Reason for skipping ' + label))?.trim()
      if (!reason) return
    }
    await controller.reviewStep(requestId, reason)
    ctx.ui.notify(label + (reason ? ' skipped.' : ' retry queued.') + ' Plan paused. Choose Resume to continue.')
    return
  }
  if (action === 'scope') {
    await controller.reviewScope(id, 'Check whether the reported defect requires additional files within the existing objective.')
  } else if (action === 'fix' && fix) {
    await controller.pause()
    const fresh = misplaced(source, plan.fingerprint, await controller.inspect(), id)
    if (!fresh || fresh.evidence !== fix.evidence || fresh.description !== fix.description)
      throw Error('Evidence changed. Inspect again.')
    fix.apply()
    await controller.repaired(id, fix.description + ' · ' + fix.evidence)
  } else if (action === 'guide') {
    const text = await ctx.ui.editor('Correction for ' + id + ' · Existing scope only')
    if (!text?.trim()) return
    await controller.correct(id, text)
  } else if (action === 'repeat') {
    await controller.repaired(id, 'Repeat independent checks on the current files. No further edits requested.')
  } else return perform(ctx, run, action)
  ctx.ui.notify(id + ' queued. Choose Resume to run verification and reviews.')
}

async function promptMessage(ctx: Context, run: Run, action: string, draft?: Run['draft']) {
  const [mode, id] = action.split(' ')
  const text = draft ? await editChat(ctx, draft)
    : await ctx.ui.editor(mode === 'chat' ? 'Ask the orchestrator' : 'Guide ' + id)
  if (!text?.trim()) return
  const answer = await messageRun(run, action, text, ctx).catch(error => {
    if (draft) draft.text = text + (draft.text ? '\n\n' + draft.text : '')
    throw error
  })
  await show(ctx, [
    { id: 'reply', label: mode === 'chat' ? 'Orchestrator' : 'Specialist', details: [answer] },
    { id: 'back', label: 'Back to plan', action: 'back', details: [answer] },
  ], {})
}

export async function perform(ctx: Context, run: Run, action: string): Promise<void> {
  const [mode, id] = action.split(' ')
  if (mode === 'lazygit') return openLazygit(await run.checkout(id))
  if (mode === 'nvim') return openNeovim(await run.checkout(id), run, id)
  if (mode === 'draft') {
    const { draft, groups } = await run.controller.proposal(id)
    await show(ctx, [
      ...groups.map(({ title, paths }, i) => ({
        id: 'commit-' + i,
        label: clean((i + 1) + '. ' + title),
        details: [id + ' · Commit ' + (i + 1) + ' of ' + groups.length, clean(title), ...paths.map(path => clean(path))],
      })),
      { id: 'description', label: 'Description & checks', details: [draft.description] },
      { id: 'back', label: 'Back to plan', action: 'back', details: ['Return without committing.'] },
    ], {})
    return
  }
  if (mode === 'resolve') return resolveBlock(ctx, run, id)
  if (mode === 'retry' || mode === 'reverify') {
    return run.controller.retry(id, mode === 'reverify')
  }
  if (mode === 'diff') return diff(ctx, run, id)
  if (mode === 'activity' || mode === 'steer') {
    for (;;) {
      const attempt = (await run.controller.inspect()).attempts.find((a) => a.runId === id)
      if (!attempt) throw Error('This attempt is no longer current')
      const details = await inspectAgent(run.bus, id).catch((e) => [String(e), attempt.evidence ?? ''])
      const rows: Row[] = [
        { id: 'activity', label: attempt.agent + ' · ' + attempt.state, details },
        { id: 'refresh', action: 'refresh', label: 'Refresh activity', details },
      ]
      if (attempt.state === 'running') rows.push({ id: 'guide', action: 'guide', label: 'Send guidance', details })
      const selection = await show(ctx, rows, {})
      if (selection.action === 'refresh') continue
      if (selection.action !== 'guide') return
      break
    }
  }
  if (mode === 'chat' || mode === 'steer') return promptMessage(ctx, run, action, action === 'chat' ? run.draft : undefined)
  if (mode === 'edit' || mode === 'reconcile' || mode === 'propose' || mode === 'followup') {
    await run.controller.pause()
    await editPlan(run.directory, run.source, ctx.ui, mode, id)
    await bindPlan(run.directory, run.source, reviewPlan(run.source).fingerprint)
    run.reload()
    return
  }
  await run.command(action)
}
