import { mergedPackages } from './pull-requests.ts'
import { createBroker } from './broker.ts'
import { gateway } from './gateway.ts'
import { listenSocket } from './socket.ts'
import { randomUUID } from 'node:crypto'
import { active, bindPlan, integrationBase, reviewPlan, type Source } from './binding.ts'
import { clean, type Host, type Context } from './host.ts'
import { ensureIntegration, integration } from './integration.ts'
import { setup } from './environment.ts'
import type { Pool } from './pool.ts'
import { executionController } from './scheduler.ts'
import { call, object, type ParentBus } from './rpc.ts'
import { checkWorkspace, PendingMerges } from './worktrees.ts'
import { repair } from './repair.ts'
import { reviewPaths } from './review.ts'

export async function open(
  pi: Pick<Host, 'events'>,
  ctx: Context,
  source: Source,
  directory: string,
  pool: Pool,
  fingerprint: string,
  changed: () => void,
) {
  let started = false
  let plan = reviewPlan(source)
  await bindPlan(directory, source, fingerprint)
  const ready = new Set<string>()
  const confirm = (title: string, message: string) => ctx.ui.confirm(clean(title), clean(message))
  async function prepare(ids?: string[]) {
    const state = await controller.inspect()
    if (reviewPlan(source).fingerprint !== fingerprint) throw Error('Plan changed')
    const main = ensureIntegration(directory, source)
    await setup(plan.cwd, main, 'orchestrator', confirm)
    const base = integrationBase(plan, state.milestones)
    const integrated = new Set(state.milestones.map(m => m.packageId))
    let merged: Set<string> | undefined
    for (const pkg of plan.packages) {
      if (ids && !ids.includes(pkg.id)) continue
      if (integrated.has(pkg.id) || !pkg.blockers.every(id => integrated.has(id))) continue
      if (pkg.blockers.length) {
        merged ??= await mergedPackages(plan.cwd, directory, state.milestones).catch(error => {
          notify(String(error), 'error')
          return new Set<string>()
        })
      }
      stop.signal.throwIfAborted()
      let tree
      try {
        tree = await controller.provision(pkg.id, base, merged)
      } catch (error) {
        if (!(error instanceof PendingMerges)) throw error
        const existing = state.workspaces.find(w => w.packageId === pkg.id)
        if (existing) ready.delete(existing.cwd)
        notify(pkg.id + ' · ' + error.message + '. Merge on GitHub, then Resume.')
        continue
      }
      const occupied = state.attempts.some(a => a.packageId === pkg.id && active(a))
      await setup(plan.cwd, tree.cwd, 'worker', confirm, occupied)
      ready.add(tree.cwd)
    }
  }
  const stop = new AbortController()
  const bus: ParentBus = {
    signal: stop.signal,
    on: (name, fn) => pi.events.on(name, fn),
    emit: (name, data) => pi.events.emit(name, data),
  }
  const controller = executionController(
    bus,
    directory,
    source,
    pool,
    cwd => ready.has(cwd),
    (state, id) => {
      stop.signal.throwIfAborted()
      return repair(source, fingerprint, state, id)
    },
    cwd => setup(plan.cwd, cwd, 'worker', confirm),
  )
  // Reattaching only authorizes inspection, never a new wave of agents.
  if ((await controller.inspect()).attempts.length) await controller.pause()
  const notify = (text: string, kind: 'info' | 'error' = 'info') => {
    if (!stop.signal.aborted) ctx.ui.notify(clean(text), kind)
  }
  function receive(value: unknown, completion: boolean) {
    const { runId } = object(value)
    if (typeof runId !== 'string' || stop.signal.aborted) return
    void controller
      .native(runId, completion ? value : undefined)
      .then(updated => { if (updated) changed() })
      .catch((error) => notify(String(error), 'error'))
  }
  const orchestratorId = randomUUID()
  async function checkout(packageId?: string) {
    const state = await controller.inspect()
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
  const { broker, draft } = createBroker(orchestratorId, checkout)
  let socket: Awaited<ReturnType<typeof listenSocket>> | undefined
  const off: Array<() => void> = []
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
    socket = await listenSocket(gateway(broker), error => notify(clean(String(error)), 'error'))
    off.push(pi.events.on('subagent:async-complete', e => receive(e, true)))
    off.push(pi.events.on('subagent:process-terminal', e => receive(e, false)))
  } catch (error) {
    await detach()
    throw error
  }
  let closing: Promise<void> | undefined
  async function shutdown() {
    await detach()
    await controller.inspect()
  }
  async function command(args: string) {
    if (args === 'pause') return controller.pause()
    if (reviewPlan(source).fingerprint !== fingerprint) throw Error('Checkout or plan changed; reconcile first')
    const [action, id, flag] = args.split(' ')
    if (action === 'milestone') {
      const proposal = await controller.proposal(id)
      const tip = await controller.integrate(proposal)
      notify(`Integrated ${id} at ${tip} on ${proposal.branch}.`)
      if (!(await controller.inspect()).paused) {
        await prepare(plan.packages.filter(p => p.blockers.includes(id)).map(p => p.id))
        await controller.start()
      }
      return
    }
    if (action === 'start' || action === 'resume') await prepare()
    else if (action !== 'review') throw Error('Unknown dashboard action')
    const ping = await call(bus, randomUUID(), 'ping', {})
    const caps = object(ping.capabilities)
    if (object(ping.session).sessionId !== ctx.sessionManager.getSessionId() ||
        caps.asyncSpawn !== true || object(caps.processTerminalProof).version !== 1)
      throw Error('Active pi-subagents session with runner proof required')
    const state = await controller.inspect()
    if (action === 'review') {
      const tree = state.workspaces.find(w => w.packageId === id)
      if (!tree) throw Error('Start the plan first')
      if (!ready.has(tree.cwd)) await prepare([id])
      if (!ready.has(tree.cwd)) throw Error('Waiting for prerequisite merges')
      checkWorkspace(plan.cwd, tree)
      await controller.review(id, reviewPaths(tree).all, flag === 'docs')
      return
    }
    if (!state.workspaces.length) throw Error('No eligible packages')
    if (action === 'resume') await controller.resume()
    else {
      if (state.paused || state.attempts.length) throw Error('Existing run. Choose Resume.')
      await controller.start()
    }
    started = true
  }
  return {
    orchestratorId,
    checkout,
    broker,
    draft,
    socketPath: socket.path,
    close: () => closing ??= shutdown(),
    command,
    controller,
    bus,
    source,
    directory,
    get started() {
      return started
    },
    get plan() {
      return plan
    },
    reload() {
      ready.clear()
      plan = reviewPlan(source)
      fingerprint = plan.fingerprint
    },
  }
}
