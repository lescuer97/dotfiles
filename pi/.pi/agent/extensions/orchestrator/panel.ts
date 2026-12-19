import { editChat, type Sidebar } from './dashboard.ts'
import { requestsDependencies } from './dependencies.ts'
import { canOpenNeovim } from './tmux.ts'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { board, type Row } from './board.ts'
import { setupPreview } from './environment.ts'
import { attention } from './attention.ts'
import { misplaced } from './repair.ts'
import { integration } from './integration.ts'
import { checkWorkspace } from './worktrees.ts'
import { planRows } from './view.ts'
import { history, ask, record } from './chat.ts'
import { clean, type Context } from './host.ts'
import { active, permissionBlock, canSkip } from './binding.ts'
import type { open } from './run.ts'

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

export function rowsFor({ plan, directory, started, state, capacity }: RunPreview) {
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
  if (canOpenNeovim && location !== plan.cwd && existsSync(location))
    rows.push({ id: 'nvim', action: 'nvim', label: 'Open Neovim · integration', details: [location] })
  if (!state.workspaces.length)
    rows.push({
      id: 'start',
      action: state.paused ? 'resume' : 'start',
      label: 'Set up & run',
      details: ['Provision all eligible packages and start specialists. Project setup may require approval.'],
    })
  if (started && !state.paused && !state.attempts.length)
    rows.push({ id: 'pause', action: 'pause', label: 'Pause', details: ['Stop queued work.'] })
  for (const row of planRows(plan, state, capacity)) {
    const attempt = state.attempts.find((a) => a.requestId === row.id)
    if (attempt?.runId && !row.action) row.action = 'activity ' + attempt.runId
    rows.push(row)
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

export async function messageRun(run: Pick<Run, 'execution' | 'worker' | 'blocker' | 'directory' | 'plan'>,
  message: string, id?: string, ctx?: Context, skills: import('./chat-skills.ts').ChatSkill[] = []): Promise<string> {
  const state = await run.execution.inspect()
  const acquire = !!ctx && requestsDependencies(message)
  const packages: string[] = message.toUpperCase().match(/\bWP[1-9]\d*\b/g) ?? []
  const candidates = state.attempts.filter(a => permissionBlock(a) && (!packages.length || packages.includes(a.packageId)))
  if (!id && acquire && candidates.length !== 1) {
    const answer = 'Open the specific permission blocker under Needs Attention and use Ask orchestrator there.'
    record(run.directory, 'You', message)
    record(run.directory, 'Orchestrator', answer)
    return answer
  }
  const target = id ? candidates.find(a => a.requestId === id) : acquire ? candidates[0] : undefined
  if (id && !target) throw Error('Blocker changed. Refresh the sidebar.')
  const tree = target && state.workspaces.find(w => w.packageId === target.packageId)
  if (target && !tree) throw Error('Missing package checkout')
  if (tree) checkWorkspace(run.plan.cwd, tree)
  const running = state.attempts.filter(a => a.runId && a.state === 'running')
  return ask(
    run.directory,
    tree?.cwd ?? integration(run.directory, run.plan)?.cwd ?? run.plan.cwd,
    {
      plan: run.plan.packages,
      attempts: state.attempts.filter(a => !target || a.packageId === target.packageId)
        .map(({ packageId, task, agent, stage, runId, state, evidence, need }) => ({ packageId, task, agent, stage, runId, state, evidence, need })),
      projectFiles: tree && ['package-lock.json','pnpm-lock.yaml','yarn.lock','bun.lock','uv.lock','Cargo.lock','go.mod']
        .filter(name => existsSync(join(tree.cwd, name))),
      reviews: state.reviews,
      milestones: state.milestones?.map(({ noChange, ...m }) => ({ ...m, ...(noChange && { verifiedBase: noChange.base }) })),
      paused: state.paused,
    },
    message,
    ctx && target && tree ? {
      acquire, task: target.task, agent: target.agent,
      async apply(decision, explanation) {
        let retainException = false
        if (target.agent !== 'debug' && 'instructions' in decision && message.trimStart().startsWith('/skill:') &&
            !await ctx.ui.confirm('Retry ' + target.task + ' with this guidance?', clean(decision.instructions)))
          return 'The task remains blocked.'
        if (target.agent === 'debug' && 'instructions' in decision) {
          const details = [target.check, '', decision.instructions, '',
            'Keeping an exception changes verification scope for this task, including regression checks and review. It grants no permissions. Revise the task to reset it.']
          const chosen = await show(ctx, [
            { id: 'back', action: 'back', label: 'Leave blocked', details },
            { id: 'once', action: 'once', label: 'Retry once · ' + target.task, details },
            { id: 'retain', action: 'retain', label: 'Approve verification exception · ' + target.task, details },
          ], {})
          if (chosen !== 'once' && chosen !== 'retain') return 'The task remains blocked.'
          retainException = chosen === 'retain'
        }
        if ('command' in decision) {
          const details = [explanation, '', clean(tree.cwd), '', decision.command,
            '', 'Runs once with local shell permissions, then retries ' + target.agent + '.']
          const chosen = await show(ctx, [
            { id: 'back', action: 'back', label: 'Leave blocked', details },
            { id: 'run', action: 'run', label: 'Run & retry · ' + target.task, details },
          ], {})
          if (chosen !== 'run') return 'No command run. The task remains blocked.'
        }
        if (!ctx.isProjectTrusted()) throw Error('A trusted project is required.')
        const paused = await run.blocker.resolve(target.requestId, decision, retainException)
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
    ctx && !target && running.length ? async signals => {
      const proposals = signals.map(({ runId, message, stop }) => {
        const a = running.find(a => a.runId === runId)
        if (!a) throw Error('Unknown specialist in proposal')
        return [stop ? 'STOP runner and its tools' : 'Guide', a.packageId, a.stage ?? a.task, a.agent, runId, message].join(' · ')
      })
      const title = signals.some(s => s.stop) ? 'Stop marked runners and their tools? Partial edits remain.' : 'Send guidance to running specialists?'
      if (!await ctx.ui.confirm(title, clean(proposals.join('\n\n'))))
        return 'No guidance sent.'
      const receipts: string[] = []
      for (const { runId, message, stop } of signals) {
        if (!ctx.isProjectTrusted()) throw Error('Project trust changed')
        const result = await (stop ? run.worker.stop(runId).then(() => 'Runner exit verified')
          : run.worker.steer(runId, message)).catch(e => String(e))
        receipts.push(runId + ' · ' + result)
      }
      return receipts.join('\n')
    } : undefined,
    skills,
  )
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
  const steps = state.attempts.filter((a) =>
    round && !round.stale && a.packageId === id && a.round === round.round && a.stage &&
    (a.state === 'blocked' || (a.state === 'uncertain' && !['simplify', 'document'].includes(a.stage))),
  )
  if (!pending && steps.some(step => step.stage === 'simplify' && step.state === 'blocked'))
    rows.push({ id: 'scope', action: 'scope', label: 'Review additional files',
      details: ['On Resume, independently assess up to five additional tracked source or test files before retrying simplification.', ...finding.details] })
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
  if (canOpenNeovim && state.workspaces.some(w => w.packageId === id))
    rows.push({ id: 'nvim', action: 'nvim ' + id, label: 'Open Neovim', details: finding.details })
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
    await review.fix(id, fix.description, fix.evidence)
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
  const title = id && (mode === 'steer' ? 'Guide ' : mode === 'changes' ? 'Request changes · ' : 'Permission blocker · ') + id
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
    if (run && mode === 'chat' && id) {
      const { attempts } = await run.execution.inspect()
      if (!attempts.some(a => a.requestId === id && permissionBlock(a) && !a.resolveInputs))
        return perform(ctx, run, 'chat')
    }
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
        mode === 'changes' ? run.chat.send(text, undefined, false, id) : run.chat.send(text, id), run)
  if (mode === 'edit' || mode === 'reconcile' || mode === 'propose' || mode === 'followup')
    return run.execution.edit(mode, id)
  if (mode === 'start' || mode === 'resume' || mode === 'pause') return run.execution[mode]()
  if (mode === 'milestone') return run.execution.integrate(id, flag === 'clean')
  if (mode === 'review-docs') return run.review.includeApiDocs(id)
  if (mode === 'review') return run.review.start(id, flag === 'docs')
  throw Error('Unknown dashboard action')
}
