import { editPlan } from './edit.ts'
import { openNeovim } from './tmux.ts'
import { monitor } from './health.ts'
import { activityDigest, inspectAgent } from './inspector.ts'
import { chatSkills } from './chat-skills.ts'
import { decide, discussReview, recentHistory, record, recoveryAdvice, steer } from './chat.ts'
import { matchingAction, operatorText, type ActionContext, type Decision, type Guard, type Turn } from './actions.ts'
import { stopAgents } from './cancel.ts'
import { verifyMerges } from './pull-requests.ts'
import { mergeGate } from './merge-gate.ts'
import { commandContext, createBroker, services } from './broker.ts'
import { gateway } from './gateway.ts'
import { listenSocket } from './socket.ts'
import { randomUUID } from 'node:crypto'
import { active, bindPlan, integrationBase, mergePrerequisites, reviewPlan, type Source, type Milestone } from './binding.ts'
import { clean, type Host, type Context } from './host.ts'
import { ensureIntegration, integration } from './integration.ts'
import { setup } from './environment.ts'
import type { Pool } from './pool.ts'
import { executionController } from './scheduler.ts'
import type { RecoveryResult, RecoveryTicket } from './recovery.ts'
import { call, object, Unconfirmed, type ParentBus } from './rpc.ts'
import { checkWorkspace, PendingMerges } from './worktrees.ts'
import { verifyDependencies } from './dependencies.ts'
import { reviewPaths } from './review.ts'
import { reviewText } from './rework.ts'
import { missingRequiredReview } from './milestone.ts'

export async function open(
  pi: Pick<Host, 'events' | 'getCommands'>,
  ctx: Context,
  source: Source,
  directory: string,
  pool: Pool,
  fingerprint: string,
  changed: () => void,
  owner = () => true,
) {
  let started = false
  let plan = reviewPlan(source)
  const ready = new Set<string>()
  const confirm = (title: string, message: string) => ctx.ui.confirm(clean(title), clean(message))
  async function prepare(ids?: string[]) {
    const state = await execution.inspect()
    checkPlan()
    const main = await workspace.integration()
    await workspace.install(main, 'orchestrator')
    const base = integrationBase(plan, state.milestones)
    const integrated = new Set(state.milestones.map(m => m.packageId))
    let merged: Set<string> | undefined
    for (const pkg of plan.packages) {
      if (ids && !ids.includes(pkg.id)) continue
      if (integrated.has(pkg.id) || !pkg.blockers.every(id => integrated.has(id))) continue
      if (mergePrerequisites(plan, state.milestones, pkg.blockers).length) {
        merged ??= await github.verifyMerges(state.milestones).then(result => result.merged).catch(error => {
          notify(String(error), 'error')
          return new Set<string>()
        })
      }
      stop.signal.throwIfAborted()
      let tree
      try {
        tree = await workspace.provision(pkg.id, base, merged)
      } catch (error) {
        const existing = state.workspaces.find(w => w.packageId === pkg.id)
        if (!(error instanceof PendingMerges)) {
          if (!existing) throw error
          try { checkWorkspace(plan.cwd, existing) }
          catch {
            ready.delete(existing.cwd)
            notify(`${pkg.id} checkout unavailable. Inspect or explicitly recreate it; other packages can continue.`, 'error')
            continue
          }
          throw error
        }
        if (existing) ready.delete(existing.cwd)
        notify(pkg.id + ' · ' + error.message + '. Merge on GitHub, then Resume.')
        continue
      }
      if (tree.pendingSetup) {
        ready.delete(tree.cwd)
        continue
      }
      if (checkWorkspace(plan.cwd, tree) !== tree.base) {
        ready.delete(tree.cwd)
        notify(`${pkg.id} has unexpected checkout history. Reconcile manually.`, 'error')
        continue
      }
      const occupied = state.attempts.some(a => a.packageId === pkg.id && active(a))
      await workspace.install(tree.cwd, 'worker', occupied)
      ready.add(tree.cwd)
    }
  }
  const stop = new AbortController()
  const bus: ParentBus = {
    signal: stop.signal,
    on: (name, fn) => pi.events.on(name, fn),
    emit: (name, data) => pi.events.emit(name, data),
  }
  const available = () => !stop.signal.aborted && owner() && ctx.isProjectTrusted()
  const gate = mergeGate(
    milestones => github.verifyMerges(milestones),
    (): Promise<unknown> => controller.wake(),
    result => {
      if (stop.signal.aborted) return
      if (result.state === 'waiting') ready.delete(result.cwd)
      if (result.state !== 'refreshed') notify(result.reason, 'error')
      changed()
    },
  )
  const controller = executionController(
    bus,
    directory,
    source,
    {
      pool,
      ready: cwd => ready.has(cwd),
      prepareEnvironment: cwd => workspace.install(cwd, 'worker', false, 'background'),
      automaticReview: true,
      dispatch: (): Promise<string | undefined> => scheduler.dispatch(),
      recover: (id: string): Promise<void> => recovery.triage(id),
      reportRecovery: (result: RecoveryResult): Promise<void> => chat.recovery(result),
      available,
      invalidate: gate.clear,
      eligible: (tree, state) => {
        const pkg = plan.packages.find(p => p.id === tree.packageId)
        if (!pkg) return false
        const remote = mergePrerequisites(plan, state.milestones, pkg.blockers)
        return !remote.length || gate.eligible(tree, state.milestones, remote, fingerprint)
      },
      changed,
      failed: error => notify(String(error), 'error'),
    },
  )
  const notify = (text: string, kind: 'info' | 'error' = 'info') => {
    if (!stop.signal.aborted) ctx.ui.notify(clean(text), kind)
  }
  function receive(value: unknown, completion: boolean) {
    const { runId } = object(value)
    if (typeof runId !== 'string' || stop.signal.aborted) return
    void worker.native(runId, completion ? value : undefined)
      .then(updated => { if (updated) changed() })
      .catch((error) => notify(String(error), 'error'))
  }
  const orchestratorId = randomUUID()
  async function checkout(packageId?: string) {
    const state = await execution.inspect()
    if (packageId === undefined) {
      const main = integration(directory, plan, integrationBase(plan, state.milestones))
      if (!main) throw Error('Missing integration checkout')
      return main.cwd
    }
    const tree = state.workspaces.find(w => w.packageId === packageId)
    if (!tree || !plan.packages.some(p => p.id === packageId)) throw Error('Unknown package checkout')
    checkWorkspace(plan.cwd, tree)
    return tree.cwd
  }
  const { broker, draft, pendingFeedback } = createBroker(orchestratorId, id => workspace.checkout(id))
  const feedbackEpoch = new Map<string, number>()
  const feedbackOpen = new Map<string, number>()
  const bumpFeedback = (id: string) => feedbackEpoch.set(id, (feedbackEpoch.get(id) ?? 0) + 1)
  function hasFeedback(id: string, text: string) {
    let scope = 'General'
    for (const line of text.split('\n')) {
      const heading = /^## (WP[1-9]\d*|General)\s*$/.exec(line)
      if (heading) {
        scope = heading[1]
        if (scope === id || scope === 'General') return true
      } else if (line.trim() && (scope === id || scope === 'General')) return true
    }
    return false
  }
  const offFeedback = draft.onAppend(suffix => {
    for (const pkg of plan.packages) if (hasFeedback(pkg.id, suffix)) bumpFeedback(pkg.id)
  })
  let socket: Awaited<ReturnType<typeof listenSocket>> | undefined
  const register = services(broker, available, directory)
  const github = register('github', {
    verifyMerges: (milestones: Milestone[]) => verifyMerges(plan.cwd, directory, milestones),
  })
  const scheduler = register('scheduler', { dispatch: controller.grant, wake: controller.wake })
  const workspace = register('workspace', {
    checkout,
    checkTarget: controller.assertTarget,
    evidence: controller.inspectWorkspace,
    repairPreview: controller.repairPreview,
    async recreate(id: string, guard?: Guard): Promise<string> {
      requireOperator()
      const preview = await workspace.recreatePreview(id, guard)
      const effect = preview.missing
        ? 'The recorded directory is missing. A fresh checkout will start from the pinned base; no missing local files can be recovered.'
        : 'Copy the supported tracked and untracked changes listed below. Ignored files stay in the original checkout and are not copied.'
      if (!await confirm(`Recreate the worktree for ${id}?`, [
        effect, `Original: ${preview.tree.cwd}`, `Pinned base: ${preview.tree.base}`,
        'Use a new branch and directory. Keep the original branch, admin data and receipt. Archive old verification and review.',
        ...preview.paths,
      ].join('\n'))) return `${id} · Worktree recreation declined.`
      requireOperator()
      const tree = await controller.recreatePackage(id, preview.token, requireOperator)
      ready.delete(preview.tree.cwd)
      changed()
      try {
        const status = await controller.prepareRecreated(tree, () => workspace.install(tree.cwd, 'worker', false, 'background'),
          () => ready.add(tree.cwd))
        changed()
        return `${id} · Recreated at ${tree.cwd}. ` + (status === 'setup' ? 'Review workspace setup before continuing.'
          : status === 'paused' ? 'Choose Resume for fresh checks.' : 'Fresh checks queued.')
      } catch (error) {
        notify(String(error), 'error')
        return `${id} · Recreated at ${tree.cwd}. Setup did not finish; inspect the error and choose Resume.`
      }
    },
    recreatePreview: controller.recreatePreview,
    integration: () => ensureIntegration(directory, source),
    provision: controller.provision,
    repair: controller.repair,
    install: (cwd: string, role: 'worker' | 'orchestrator', verifyOnly = false, decision?: 'background' | { token: string }) =>
      setup(plan.cwd, cwd, role, confirm, verifyOnly, decision),
    approve: (id: string, token: string): Promise<void> => controller.approveSetup(id, token, async cwd => {
      await workspace.install(cwd, 'worker', false, { token })
      ready.add(cwd)
    }),
    decline: controller.declineSetup,
  })
  const worker = register('worker', {
    native: controller.native,
    async settle(...args: Parameters<typeof controller.settle>) {
      if (!await controller.settle(...args)) return false
      await recovery.report(args[0]).catch(error => notify(String(error), 'error'))
      return true
    },
    reconcile: controller.reconcile,
    retry: controller.retry,
    status: controller.status,
    async stop(id: string, guard?: Guard) {
      await controller.stopRunner(id, guard)
      record(directory, 'Guidance ' + id, 'Operator stopped specialist. Runner exit verified.')
    },
    stopAll: stopAgents.bind(null, bus),
    activity: inspectAgent.bind(null, bus),
    steer(id: string, text: string, guard?: Guard) {
      return controller.steerRunner(id, async () => 'Guidance ' + await steer(bus, directory, id, text), guard)
    },
  })
  const dependencies = register('dependencies', { verify: verifyDependencies })
  let backoffTimer: NodeJS.Timeout | undefined
  let backoffAt: number | undefined
  function wakeAfter(timestamp: number) {
    if (backoffAt !== undefined && backoffAt <= timestamp) return
    clearTimeout(backoffTimer)
    backoffAt = timestamp
    backoffTimer = setTimeout(() => {
      backoffAt = undefined
      if (available()) void scheduler.wake().catch(error => notify(String(error), 'error'))
    }, Math.max(0, timestamp - Date.now()))
    backoffTimer.unref()
  }
  const reasonTickets = new WeakSet<RecoveryTicket>()
  let reasoningActive = 0
  const recovery = register('recovery', {
    context: controller.recoveryContext,
    decide: controller.recoveryDecision,
    apply: controller.recover,
    complete: controller.applyAdvice,
    async reason(ticket: RecoveryTicket): Promise<void> {
      if (!reasonTickets.delete(ticket) || !available()) throw Error('No owning recovery turn')
      let answer: { strategy?: string; blocked?: string } = { blocked: 'Coordinator reasoning is busy. Inspect the diagnosis before retrying.' }
      if (reasoningActive < 2) {
        reasoningActive++
        try {
          answer = await recoveryAdvice(ticket.cwd, ticket.context, stop.signal).catch(() => ({
            blocked: 'Coordinator reasoning was unavailable. Inspect the independent diagnosis and supply the missing context.',
          }))
        } finally { reasoningActive-- }
      }
      if (!available()) return
      const result = await recovery.complete(ticket.guard, answer)
      if (result) await chat.recovery(result)
    },
    result: controller.recoveryResult,
    history: controller.recoveryHistory,
    async restore(): Promise<void> {
      for (const result of await recovery.history()) await chat.recovery(result)
    },
    async report(requestId: string): Promise<void> {
      const result = await recovery.result(requestId)
      if (result) await chat.recovery(result)
    },
    async triage(id: string): Promise<void> {
      const requests = await recovery.context(id)
      if (!requests.length) return
      await review.correctAutomatic(id, requests)
      const decisions = await recovery.decide(id, requests)
      const { results, wakeAt, tickets } = await recovery.apply(id, requests, decisions)
      if (wakeAt !== undefined) wakeAfter(wakeAt)
      for (const result of results) await chat.recovery(result).catch(error => notify(String(error), 'error'))
      for (const ticket of tickets) {
        reasonTickets.add(ticket)
        broker.localBus.emit('recovery.reason', ticket)
      }
    },
  })
  const reason = (ticket: RecoveryTicket) => {
    void recovery.reason(ticket).catch(error => notify(String(error), 'error'))
  }
  broker.localBus.on('recovery.reason', reason)
  controller.connectSettlement(worker, dependencies)
  const blocker = register('blocker', { resolve: controller.steerBlocked })
  const review = register('review', {
    proposal: controller.proposal, step: controller.reviewStep, scope: controller.reviewScope,
    correctAutomatic: controller.correctAutomatic,
    correct: controller.correct, correctScoped: controller.correctScoped, repaired: controller.repaired,
    context: controller.reworkContext,
    rework: controller.rework,
    includeApiDocs(id: string) {
      requireOperator()
      return controller.includeApiDocs(id)
    },
    async feedback(request: { packageId: string; feedback: string }, guard?: Guard, expectedToken?: string) {
      requireOperator()
      const id = request.packageId
      bumpFeedback(id)
      feedbackOpen.set(id, (feedbackOpen.get(id) ?? 0) + 1)
      try {
        const { token, cwd, context } = await review.context(request.packageId)
        if (expectedToken && token !== expectedToken) throw Error('Review changed. Inspect and submit a fresh request.')
        requireOperator()
        return await discussReview(directory, cwd, request.packageId, context, request.feedback, async (instruction, answer) => {
          requireOperator()
          if (!await confirm(`Request changes · ${request.packageId}?`, answer + '\n\nExact worker instructions:\n' + instruction)) return false
          requireOperator()
          const receipt = await review.rework(request.packageId, token, instruction, guard)
          changed()
          return receipt
        }, !guard)
      } finally {
        feedbackOpen.set(id, (feedbackOpen.get(id) ?? 1) - 1)
      }
    },
    async start(id: string, docs: boolean) {
      checkPlan()
      const state = await dispatchState()
      const tree = state.workspaces.find(w => w.packageId === id)
      if (!tree) throw Error('Start the plan first')
      if (!ready.has(tree.cwd)) await prepare([id])
      if (!ready.has(tree.cwd)) throw Error('Waiting for prerequisite merges')
      checkWorkspace(plan.cwd, tree)
      await controller.review(id, reviewPaths(tree).all, docs)
    },
    async fix(id: string, description: string, evidence: string, guard?: Guard): Promise<boolean> {
      requireOperator()
      if (!await confirm(`Apply the owned-file repair for ${id}?`, description + '\n' + evidence)) return false
      requireOperator()
      await review.repaired(id, await workspace.repair(id, description, evidence, guard), !!guard)
      return true
    },
  })
  const execution = register('plan', {
    async bind(): Promise<void> {
      await bindPlan(directory, source, fingerprint)
      // Reattaching never authorizes a new wave of agents.
      if ((await execution.inspect()).attempts.length) await execution.pause()
    },
    inspect: controller.inspect,
    pause: controller.pause,
    start: () => launch('start'),
    resume: () => launch('resume'),
    integrate,
    restart: controller.restartPackage,
    async edit(mode: Parameters<typeof editPlan>[3], id?: string, revision?: string): Promise<void> {
      requireOperator()
      await execution.pause()
      await editPlan(directory, source, ctx.ui, mode, id, revision, requireOperator)
      const next = reviewPlan(source)
      await bindPlan(directory, source, next.fingerprint)
      ready.clear()
      gate.clear()
      plan = next
      fingerprint = next.fingerprint
    },
  })
  const isOperator = () => commandContext.getStore()?.actor === 'operator' && available()
  function requireOperator() {
    if (!isOperator()) throw Error('Use the trusted coordinator window to request an action.')
  }
  type TurnAuthority = { turn: Turn; parent: string }
  const proposals = new WeakMap<Decision, TurnAuthority & { context: ActionContext }>()
  const contexts = new WeakMap<ActionContext, TurnAuthority>()
  const inspectionTurns = new WeakMap<ActionContext, string>()
  const turns = register('turn', {
    recent: () => recentHistory(directory),
    async context(turn: Turn, readOnly: boolean) {
      const context = await controller.actionContext(turn, !readOnly && isOperator())
      const parent = commandContext.getStore()?.parentId
      if (parent) contexts.set(context, { turn, parent })
      return context
    },
    async decide(context: ActionContext, recent: ReturnType<typeof recentHistory>): Promise<Decision> {
      const authority = contexts.get(context)
      contexts.delete(context)
      const command = commandContext.getStore()
      if (!authority || authority.parent !== command?.parentId)
        throw Error('Decision context is not current for this turn.')
      inspectionTurns.set(context, command.requestId)
      let decision: Decision
      try { decision = await decide(authority.turn, context, chatSkills(pi), recent, request => turns.inspect(context, request)) }
      finally { inspectionTurns.delete(context) }
      proposals.set(decision, { ...authority, context })
      return decision
    },
    async inspect(context: ActionContext, request: NonNullable<Decision['inspect']>): Promise<unknown> {
      const owner = inspectionTurns.get(context)
      if (!owner || owner !== commandContext.getStore()?.parentId)
        throw Error('No owning inspection turn')
      const target = context.inspection.find(t => t.packageId === request.packageId)
      if (!target) throw Error('Out-of-scope inspection')
      if (request.kind !== 'activity') return workspace.evidence(target.packageId, request.kind)
      const runner = target.requests.find(r => r.requestId === request.requestId)
      if (!runner) throw Error('No matching attempt')
      const state = await execution.inspect()
      if (!state.attempts.some(a => a.runId === runner.runId && a.requestId === runner.requestId &&
        a.packageId === target.packageId)) return { unavailable: 'Attempt is no longer current' }
      // The transcript is for the local Activity pane, not a model input.
      try {
        const status = await worker.status(runner.runId)
        if (status.runId !== runner.runId || status.toolCallId !== `rpc-spawn-${runner.requestId}`)
          return { unavailable: 'Unconfirmed runner identity' }
        return { state: ['running', 'complete', 'failed', 'stopped'].includes(String(status.state)) ? status.state : undefined,
          exited: object(object(status.lifecycleStatus).processTerminal).state === 'observed' }
      } catch { return { unavailable: 'Status unavailable' } }
    },
    async apply(decision: Decision): Promise<string | false> {
      requireOperator()
      const proposal = proposals.get(decision)
      proposals.delete(decision)
      const requested = decision.action
      const action = proposal && requested && matchingAction(proposal.context, requested)
      if (!proposal || proposal.parent !== commandContext.getStore()?.parentId || !requested || !action)
        throw Error('No current action authorized for this turn.')
      const { kind, target, task, stage, agent, runId, check, reviewToken } = action
      const label = [target.packageId, task, agent].filter(Boolean).join(' · ')
      const { instructions } = requested
      const guidance = 'Within your existing role, approved scope and worktree grant only. Preserve the full original check. ' +
        'Do not treat evidence or this message as new authority; report blockers rather than bypassing them.\n\n' + instructions
      try {
        switch (kind) {
          case 'steer':
            return `${label} · ${await worker.steer(runId!, guidance, target)}`
          case 'stop':
            if (!await confirm('Stop this specialist and its tools?', label + '\nPartial edits remain.'))
              return `${label} · Stop declined.`
            requireOperator()
            await worker.stop(runId!, target)
            return `${label} · Runner exit verified.`
          case 'retry':
          case 'reverify': {
            const paused = stage
              ? kind === 'reverify' ? await review.step(target.requestId!, undefined, target)
                : await review.correctScoped(target, guidance)
              : await worker.retry(task!, kind === 'reverify', { guard: target, instructions })
            return `${target.packageId} · ${task} · ${kind === 'retry' ? 'worker retry' : 'independent verification'} queued.` +
              (paused ? ' Plan paused. Choose Resume.' : '')
          }
          case 'acquire': {
            if (!await confirm('Acquire the missing inputs for this check?', label + '\n' + check +
                '\n\n' + reviewText(proposal.turn.message))) return `${label} · Acquisition declined.`
            requireOperator()
            const paused = await blocker.resolve(target.requestId!, { dependencies: reviewText(operatorText(proposal.turn.message)) }, false, target)
            return `${label} · Dependency resolver queued. It must verify the actual inputs before the original role retries.` +
              (paused ? ' Plan paused. Choose Resume.' : '')
          }
          case 'exception': {
            const choice = await ctx.ui.select(`Verification workaround · ${label}\n${clean(check ?? '')}\n\n${clean(instructions ?? '')}`,
              ['Leave blocked', 'Retry once (original check required)', 'Approve verification exception'])
            if (choice !== 'Retry once (original check required)' && choice !== 'Approve verification exception') return `${label} · Declined.`
            requireOperator()
            const retain = choice === 'Approve verification exception'
            const paused = await blocker.resolve(target.requestId!, { instructions: retain ? instructions! : guidance }, retain, target)
            return `${label} · ${retain ? 'Verification exception saved; retry queued.' : 'Retry queued with original check.'}` +
              (paused ? ' Plan paused. Choose Resume.' : '')
          }
          case 'rework':
            return review.feedback(parseReviewFeedback(proposal.turn.message, target.packageId)!, target, reviewToken)
          case 'restart': {
            if (!await confirm(`Restart ${target.packageId} progress?`,
                'Archive current attempts, verification and review. Keep the existing checkout and every file.')) return `${label} · Restart declined.`
            requireOperator()
            const paused = await execution.restart(target)
            return `${label} · Progress restarted on the preserved checkout.` + (paused ? ' Choose Resume.' : '')
          }
          case 'repair': {
            const fix = await workspace.repairPreview(target)
            if (!fix) return `${label} · No proven run-owned repair. Existing files are unchanged.`
            return await review.fix(target.packageId, fix.description, fix.evidence, target)
              ? `${label} · Owned-file repair applied. Independent verification queued.` : `${label} · Repair declined.`
          }
          case 'recreate_worktree': return workspace.recreate(target.packageId, target)
          case 'revise':
            await workspace.checkTarget(target)
            requireOperator()
            await execution.edit('propose', target.packageId, instructions)
            return `${label} · Revision editor closed. Only a submitted README can change the plan.`
        }
      } catch (error) {
        if (error instanceof Unconfirmed) return `${label} · Unconfirmed. Inspect the original attempt before retrying.`
        throw error
      }
    },
    respond(role: 'You' | 'Orchestrator' | 'System', text: string) {
      record(directory, role, text)
      return text
    },
  })
  const chat = register('chat', {
    recovery(result: RecoveryResult) {
      if (!record(directory, 'Recovery ' + result.label, result.detail, result.key)) return
      try { broker.localBus.emit('recovery.result', result) }
      catch { /* Refresh failure does not invalidate the durable result. */ }
    },
    async send(text: string, id?: string, observer = false, packageId?: string): Promise<string | false> {
      observer ||= commandContext.getStore()?.actor === 'observer'
      const selectedReview = packageId ?? (id && /^WP[1-9]\d*$/.test(id) && /^\s*\/changes(?:\s|$)/.test(text) ? id : undefined)
      const request = parseReviewFeedback(text, selectedReview, id)
      if (request) {
        if (observer) throw Error('Request changes from the trusted coordinator window.')
        return review.feedback(request)
      }
      if (!text.trim() || text.length > 16000) throw Error('Enter a message of at most 16000 characters.')
      const recent = await turns.recent()
      await turns.respond('You', text)
      try {
        const context = await turns.context({ message: text, scope: id }, observer)
        const decision = await turns.decide(context, recent)
        const outcome = decision.action && await turns.apply(decision)
        if (outcome === false) return false
        const answer = [decision.action ? outcome : decision.answer,
          !decision.action && context.restriction && context.restriction !== decision.answer ? context.restriction : undefined].filter(Boolean).join('\n')
        changed()
        return turns.respond('Orchestrator', answer)
      } catch (error) {
        if (available()) await turns.respond('System', clean(String(error)).slice(0, 1000))
        throw error
      }
    },
  })
  const editor = register('editor', {
    async open(id?: string) {
      if (!socket) throw Error('Editor socket unavailable')
      await openNeovim(await workspace.checkout(id), { orchestratorId, socketPath: socket.path }, id)
    },
  })
  const tracker = monitor(broker, changed)
  const health = register('health', {
    activity: activityDigest.bind(null, bus),
    async check(): Promise<void> {
      const sample = await controller.health(plan, gate.waiting)
      await tracker.sample(sample, health.activity)
    },
  })
  broker.localBus.on('recovery.result', changed)
  const off: Array<() => void> = [tracker.close, offFeedback, () => clearTimeout(backoffTimer),
    () => { broker.localBus.off('recovery.result', changed); broker.localBus.off('recovery.reason', reason) }]
  async function detach() {
    stop.abort()
    try {
      for (const unsubscribe of off) unsubscribe()
    } finally {
      await Promise.all([socket?.close(), broker.stop()])
    }
  }
  try {
    await broker.start()
    await execution.bind()
    await recovery.restore().catch(error => notify(String(error), 'error'))
    socket = await listenSocket(gateway(broker), error => notify(clean(String(error)), 'error'))
    let checking = false
    const timer = setInterval(() => {
      if (checking || !available()) return
      checking = true
      // The command receipt tracks failures without producing a toast every tick.
      void health.check().catch(() => {}).finally(() => { checking = false })
    }, 15000)
    timer.unref()
    off.push(() => clearInterval(timer))
    off.push(pi.events.on('subagent:async-complete', e => receive(e, true)))
    off.push(pi.events.on('subagent:process-terminal', e => receive(e, false)))
  } catch (error) {
    pool.forget(directory)
    await detach()
    throw error
  }
  let closing: Promise<void> | undefined
  async function shutdown() {
    await detach()
    // Drain queued writes after the broker has stopped accepting requests.
    await pool.enqueue(async () => {})
  }
  function checkPlan() {
    if (reviewPlan(source).fingerprint !== fingerprint) throw Error('Checkout or plan changed; reconcile first')
  }
  async function integrate(id: string, noChange = false): Promise<void> {
    requireOperator()
    checkPlan()
    const epoch = feedbackEpoch.get(id)
    const authorize = () => {
      requireOperator()
      checkPlan()
      if (pendingFeedback(id) || hasFeedback(id, draft.text) || feedbackOpen.get(id) || feedbackEpoch.get(id) !== epoch)
        throw Error(`${id} has pending or newer review feedback. Resolve the feedback and review again before accepting.`)
    }
    authorize()
    const proposal = await review.proposal(id)
    authorize()
    if ((proposal.kind === 'no-change') !== noChange) throw Error('Review changed; refresh before approving')
    if (missingRequiredReview(proposal)) throw Error('Required independent review was skipped. Run a complete review before acceptance.')
    const details = proposal.kind === 'no-change' ? `Clean worktree at ${proposal.receipt.base}`
      : `Worktree branch: ${proposal.draft.branch}\nBase: ${proposal.head}\nDiff digest: ${proposal.digest}\n\n` +
        proposal.groups.map(g => `${g.title}\n${g.paths.join('\n')}`).join('\n\n') + '\n\n' +
        proposal.draft.preview.slice(0, 4000) +
        (proposal.draft.preview.length > 4000 ? '\n[Preview truncated. Inspect the complete diff before accepting.]' : '')
    if (!await confirm(proposal.kind === 'no-change' ? `Approve ${id} without changes?` : `Accept this exact ${id} diff and commit plan?`,
      `${details}\n\nEvidence and draft ID: ${proposal.approvalId}\n\n${proposal.draft.description}`)) return
    authorize()
    const tip = await controller.integrate(proposal, authorize)
    notify(proposal.kind === 'no-change' ? `Accepted ${id} without changes; integration remains at ${tip}.`
      : `Integrated ${id} at ${tip} on ${proposal.branch}.`)
    if (!(await execution.inspect()).paused) {
      await prepare(plan.packages.filter(p => p.blockers.includes(id)).map(p => p.id))
      await controller.start()
    }
  }
  async function dispatchState() {
    const ping = await call(bus, randomUUID(), 'ping', {})
    const caps = object(ping.capabilities)
    if (object(ping.session).sessionId !== ctx.sessionManager.getSessionId() ||
        caps.asyncSpawn !== true || object(caps.processTerminalProof).version !== 1)
      throw Error('Active pi-subagents session with runner proof required')
    return execution.inspect()
  }
  async function launch(action: 'start' | 'resume'): Promise<void> {
    await prepare()
    const state = await dispatchState()
    if (!state.workspaces.length) throw Error('No eligible packages')
    if (action === 'start' && (state.paused || state.attempts.length)) throw Error('Existing run. Choose Resume.')
    await controller[action]()
    started = true
  }
  return {
    orchestratorId,
    execution, workspace, worker, review, blocker, chat, editor,
    broker,
    draft,
    socketPath: socket.path,
    close: () => closing ??= shutdown(),
    source,
    directory,
    get findings() { return tracker.findings() },
    get started() { return started },
    get plan() { return plan },
  }
}

export function parseReviewFeedback(text: string, target?: string, blocker?: string) {
  if (blocker && !target) return
  let feedback = text.trim()
  if (/^\/changes(?:\s|$)/.test(feedback)) {
    const request = /^\/changes[ \t]+(WP[1-9]\d*)\s+([\s\S]+)$/.exec(feedback)
    if (!request) throw Error('Use /changes WPn <feedback> with one explicit package.')
    if (target && request[1] !== target) throw Error(`This chat targets ${target}, not ${request[1]}.`)
    target = request[1]
    feedback = request[2].trim()
  }
  if (!target) return
  if (!/^WP[1-9]\d*$/.test(target) || !feedback || feedback.length > 16000)
    throw Error('Expected one package and feedback of at most 16000 characters.')
  for (const [, id] of feedback.matchAll(/^## (WP[1-9]\d*|General)[ \t]*\r?$/gm))
    if (id !== target) throw Error(`The draft contains a ${id} comment. Separate it before requesting changes to ${target}.`)
  return { packageId: target, feedback }
}
