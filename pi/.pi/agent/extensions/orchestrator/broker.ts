import { ServiceBroker, type Context } from 'moleculer'
import { formatComment } from './comment.ts'
import { serialQueue } from './pool.ts'
import { object } from './rpc.ts'

const local = { logger: false, internalServices: false, skipProcessEventRegistration: true } as const

// Local-only services keep typed arguments (including Sets) inside this process.
// Clients capture only action names. Every invocation must reach a live broker.
type Handlers = Record<string, (...args: any[]) => unknown>
type Client<T extends Handlers> = {
  [K in keyof T]: (...args: Parameters<T[K]>) => Promise<Awaited<ReturnType<T[K]>>>
}

export function services(broker: ServiceBroker, available: () => boolean) {
  return function register<T extends Handlers>(name: string, handlers: T): Client<T> {
    const actions: Record<string, (ctx: Context<{ args: unknown[] }>) => unknown> = {}
    const client: Handlers = {}
    for (const [key, handle] of Object.entries(handlers)) {
      actions[key] = ctx => {
        if (!available()) throw Error('Coordinator unavailable')
        return handle(...ctx.params.args)
      }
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

  function check(params: unknown) {
    if (!broker.started || object(params).orchestratorId !== orchestratorId) throw Error('Orchestrator unavailable')
  }

  broker.createService({
    name: 'orchestrator',
    actions: {
      ping(ctx: Context) {
        check(ctx.params)
        return { online: true }
      },
      comment(ctx: Context) {
        // Serialize the lookup as well as the append to preserve arrival order.
        return enqueue(async () => {
          check(ctx.params)
          const { packageId } = object(ctx.params)
          if (packageId !== undefined && (typeof packageId !== 'string' || !/^WP[1-9]\d*$/.test(packageId)))
            throw Error('Invalid package')
          const cwd = await checkout(packageId)
          check(ctx.params)
          const block = formatComment(ctx.params, cwd)
          const suffix = (draft.text ? '\n\n' : '') + block
          draft.text += suffix
          broker.localBus.emit('draft.append', suffix)
          return { accepted: true }
        })
      },
    },
  })
  return { broker, draft }
}

export type ChatDraft = ReturnType<typeof createBroker>['draft']

// Private to this dashboard, including before a plan has a run broker.
// Never register UI capabilities on the editor socket.
export function sidebarBus<T, P extends Handlers>(handlers: {
  menu(): Promise<T>
  version(): Promise<string>
  action(action: string, key: string): Promise<void | boolean>
  remote(path: string, action: string, message?: string): Promise<string>
  changed(): void
}, project: P, available: () => boolean) {
  const broker = new ServiceBroker({ ...local })
  const { changed, ...requests } = handlers
  const register = services(broker, available)
  const sidebar = register('sidebar', requests)
  const commands = register('project', project)
  broker.localBus.on('sidebar.changed', changed)
  const ready = broker.start()
  return {
    ...sidebar, commands, ready,
    changed: () => broker.localBus.emit('sidebar.changed'),
    async close() { await ready; await broker.stop() },
  }
}
