import { editPlan } from '../plans/edit.ts'
import { openNeovim } from '../bus/tmux.ts'
import { monitor } from './health.ts'
import { activityDigest, inspectAgent } from '../execution/inspector.ts'
import { discussReview, record, recoveryAdvice, steer } from './chat.ts'
import type { Guard } from './actions.ts'
import { registerTurns, type ChatSend } from './turns.ts'
import { stopAgents } from '../execution/cancel.ts'
import { verifyMerges } from '../review/pull-requests.ts'
import { mergeGate } from '../review/merge-gate.ts'
import { commandContext, createBroker, services } from '../bus/broker.ts'
import { gateway } from '../bus/gateway.ts'
import { listenSocket } from '../bus/socket.ts'
import { randomUUID } from 'node:crypto'
import { active, bindPlan, integrationBase, mergePrerequisites, reviewPlan, type Source, type Milestone } from '../plans/binding.ts'
import { clean, type Host, type Context } from '../host.ts'
import { ensureIntegration, integration } from '../workspace/integration.ts'
import { setup } from '../workspace/environment.ts'
import type { Pool } from '../execution/pool.ts'
import { executionController } from '../execution/scheduler.ts'
import type { RecoveryResult, RecoveryTicket } from '../execution/recovery.ts'
import { call, object, type ParentBus } from '../bus/rpc.ts'
import { checkWorkspace, PendingMerges } from '../workspace/worktrees.ts'
import { verifyDependencies } from '../execution/dependencies.ts'
import { reviewPaths } from '../review/review.ts'
import { missingRequiredReview } from '../review/milestone.ts'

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
  const stop = new AbortController()
  const available = () => !stop.signal.aborted && owner() && ctx.isProjectTrusted()
  const isOperator = () => commandContext.getStore()?.actor === 'operator' && available()
  function requireOperator() {
    if (!isOperator()) throw Error('Use the trusted coordinator window to request an action.')
  }
  const notify = (text: string, kind: 'info' | 'error' = 'info') => {
    if (!stop.signal.aborted) ctx.ui.notify(clean(text), kind)
  }
  const failed = (error: unknown) => notify(String(error), 'error')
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
          failed(error)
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
      if (tree.pendingSetup || checkWorkspace(plan.cwd, tree) !== tree.base) {
        ready.delete(tree.cwd)
        if (!tree.pendingSetup) notify(`${pkg.id} has unexpected checkout history. Reconcile manually.`, 'error')
        continue
      }
      const occupied = state.attempts.some(a => a.packageId === pkg.id && active(a))
      await workspace.install(tree.cwd, 'worker', occupied)
      ready.add(tree.cwd)
    }
  }
  const bus: ParentBus = {
    signal: stop.signal,
    on: (name, fn) => pi.events.on(name, fn),
    emit: (name, data) => pi.events.emit(name, data),
  }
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
      failed,
    },
  )
  function receive(value: unknown, completion: boolean) {
    const { runId } = object(value)
    if (typeof runId !== 'string' || stop.signal.aborted) return
    void worker.native(runId, completion ? value : undefined)
      .then(updated => { if (updated) changed() })
      .catch(failed)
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
      if (heading) scope = heading[1]
      if (line.trim() && (scope === id || scope === 'General')) return true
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
        failed(error)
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
      await recovery.report(args[0]).catch(failed)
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
      if (available()) void scheduler.wake().catch(failed)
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
      for (const result of results) await chat.recovery(result).catch(failed)
      for (const ticket of tickets) {
        reasonTickets.add(ticket)
        broker.localBus.emit('recovery.reason', ticket)
      }
    },
  })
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
    async feedback({ packageId: id, feedback }: { packageId: string; feedback: string }, guard?: Guard, expectedToken?: string) {
      requireOperator()
      bumpFeedback(id)
      feedbackOpen.set(id, (feedbackOpen.get(id) ?? 0) + 1)
      try {
        const { token, cwd, context } = await review.context(id)
        if (expectedToken && token !== expectedToken) throw Error('Review changed. Inspect and submit a fresh request.')
        requireOperator()
        return await discussReview(directory, cwd, id, context, feedback, async (instruction, answer) => {
          requireOperator()
          if (!await confirm(`Request changes · ${id}?`, answer + '\n\nExact worker instructions:\n' + instruction)) return false
          requireOperator()
          const receipt = await review.rework(id, token, instruction, guard)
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
  const send: ChatSend = registerTurns(register, directory, {
    workspace, worker, review, blocker, execution, actionContext: controller.actionContext,
    pi, ui: ctx.ui, confirm, available, isOperator, requireOperator, changed,
  })
  const chat = register('chat', {
    recovery(result: RecoveryResult) {
      if (!record(directory, 'Recovery ' + result.label, result.detail, result.key)) return
      try { broker.localBus.emit('recovery.result', result) }
      catch { /* Refresh failure does not invalidate the durable result. */ }
    },
    send,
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
  const reason = (ticket: RecoveryTicket) => { void recovery.reason(ticket).catch(failed) }
  broker.localBus.on('recovery.reason', reason)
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
    await recovery.restore().catch(failed)
    socket = await listenSocket(gateway(broker), failed)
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
