import { monitor } from '../coordinator/health.ts'
import { ServiceBroker, type Context } from 'moleculer'
import { formatComment } from './comment.ts'
import { serialQueue } from '../execution/pool.ts'
import { CapacityFull, object, Unconfirmed } from './rpc.ts'
import { observerRequest } from './driver.ts'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, randomUUID } from 'node:crypto'
import { basename } from 'node:path'

const local = { logger: false, internalServices: false, skipProcessEventRegistration: true } as const

// Local-only services keep typed arguments (including Sets) inside this process.
// Clients capture only action names. Every invocation must reach a live broker.
type Handlers = Record<string, (...args: any[]) => unknown>
type Client<T extends Handlers> = {
  [K in keyof T]: (...args: Parameters<T[K]>) => Promise<Awaited<ReturnType<T[K]>>>
}

type Command = {
  requestId: string
  parentId?: string
  actor: 'operator' | 'observer' | 'scheduler' | 'worker' | 'editor'
  target: string
  action: string
}
export type Receipt = Command & { failureKey?: string; outcome: 'completed' | 'rejected' | 'failed' | 'unconfirmed' }
export const commandContext = new AsyncLocalStorage<Command>()

// Only trusted local code supplies identity. Never retain arguments, results or
// raw errors here. Recoverable effects keep their evidence in the owning run.
async function invoke<T>(broker: ServiceBroker, target: string, action: string, available: () => boolean,
  handle: () => T) {
  const parent = commandContext.getStore()
  const observer = observerRequest.getStore()
  const actor = action === 'scheduler.dispatch' ? 'scheduler' : action === 'worker.native' ? 'worker'
    : action.startsWith('orchestrator.') ? 'editor' : parent?.actor ?? (observer ? 'observer' : 'operator')
  const command: Command = { requestId: randomUUID(), parentId: parent?.requestId ?? observer?.id, actor, target: basename(target), action }
  let failureKey: string | undefined
  let outcome: Receipt['outcome'] = 'rejected'
  try {
    if (!broker.started || !available()) throw Error('Coordinator unavailable')
    outcome = 'failed'
    const result = await commandContext.run(command, handle)
    outcome = 'completed'
    return result
  } catch (error) {
    if (error instanceof Unconfirmed) outcome = 'unconfirmed'
    else if (outcome === 'failed' && error instanceof Error && !(error instanceof CapacityFull))
      failureKey = createHash('sha256').update(error.name + '\n' + error.message).digest('hex')
    throw error
  } finally {
    // A diagnostic listener must not turn a committed effect into a retry.
    try { broker.localBus.emit('command.receipt', { ...command, outcome, failureKey }) }
    catch { /* The owning transaction retains recovery evidence. */ }
  }
}

export function services(broker: ServiceBroker, available: () => boolean, target = broker.nodeID) {
  return function register<T extends Handlers>(name: string, handlers: T): Client<T> {
    const actions: Record<string, (ctx: Context<{ args: unknown[] }>) => unknown> = {}
    const client: Handlers = {}
    for (const [key, handle] of Object.entries(handlers)) {
      actions[key] = ctx => invoke(broker, target, name + '.' + key, available, () => handle(...ctx.params.args))
      client[key] = async (...args) => {
        if (!broker.started) throw Error('Coordinator unavailable')
        return broker.call(name + '.' + key, { args })
      }
    }
    broker.createService({ name, actions })
    return client as Client<T>
  }
}

export function createBroker(orchestratorId: string, checkout: (packageId?: string) => Promise<string>) {
  const broker = new ServiceBroker({ ...local, nodeID: orchestratorId })
  const draft = {
    text: '',
    onAppend(append: (suffix: string) => void) {
      broker.localBus.on('draft.append', append)
      return () => { broker.localBus.off('draft.append', append) }
    },
  }
  const enqueue = serialQueue()
  const pending = new Map<string, number>()

  function check(params: unknown) {
    if (!broker.started || object(params).orchestratorId !== orchestratorId) throw Error('Orchestrator unavailable')
  }

  broker.createService({
    name: 'orchestrator',
    actions: {
      ping(ctx: Context) {
        check(ctx.params)
        if (Object.keys(object(ctx.params)).length !== 1) throw Error('Invalid ping')
        return { online: true }
      },
      comment(ctx: Context) {
        // Serialize the lookup as well as the append to preserve arrival order.
        return invoke(broker, orchestratorId, 'orchestrator.comment', () => true, () => {
          check(ctx.params)
          const { packageId } = object(ctx.params)
          if (packageId !== undefined && (typeof packageId !== 'string' || !/^WP[1-9]\d*$/.test(packageId)))
            throw Error('Invalid package')
          const scope = packageId ?? 'General'
          pending.set(scope, (pending.get(scope) ?? 0) + 1)
          return enqueue(async () => {
            const cwd = await checkout(packageId)
            check(ctx.params)
            const block = formatComment(ctx.params, cwd)
            const suffix = (draft.text ? '\n\n' : '') + block
            draft.text += suffix
            // A closed editor cannot undo the append. A rejection would invite duplicates.
            try { broker.localBus.emit('draft.append', suffix) }
            catch { /* Reopening the draft reads the committed text. */ }
            return { accepted: true }
          }).finally(() => {
            const count = pending.get(scope) ?? 1
            if (count === 1) pending.delete(scope)
            else pending.set(scope, count - 1)
          })
        })
      },
    },
  })
  return { broker, draft, pendingFeedback: (packageId: string) => pending.has(packageId) || pending.has('General') }
}

export type ChatDraft = ReturnType<typeof createBroker>['draft']

// Private to this dashboard, including before a plan has a run broker.
// Never register UI capabilities on the editor socket.
export function sidebarBus<T, S, P extends Handlers>(handlers: {
  menu(): Promise<T>
  snapshot(): Promise<S>
  version(): Promise<string>
  action(action: string, key: string): Promise<void | boolean>
  remote(path: string, action: string, message?: string): Promise<string>
  changed(): void
}, project: P, available: () => boolean, target: string, probe: typeof import('../review/github-access.ts').githubAccess) {
  const broker = new ServiceBroker({ ...local })
  const { changed, snapshot, ...requests } = handlers
  const register = services(broker, available, target)
  const plan = register('plan', { snapshot })
  const github = register('github', { probe })
  const sidebar = register('sidebar', requests)
  const commands = register('project', project)
  broker.localBus.on('sidebar.changed', changed)
  const tracker = monitor(broker, () => broker.localBus.emit('sidebar.changed'))
  const ready = broker.start()
  return {
    ...sidebar, commands, ready, github, snapshot: plan.snapshot, findings: tracker.findings,
    changed: () => broker.localBus.emit('sidebar.changed'),
    async close() { tracker.close(); await ready; await broker.stop() },
  }
}
