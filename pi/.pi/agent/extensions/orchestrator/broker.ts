import { ServiceBroker, type Context } from 'moleculer'
import { formatComment } from './comment.ts'
import { serialQueue } from './pool.ts'
import { object } from './rpc.ts'

export function createBroker(orchestratorId: string, checkout: (packageId?: string) => Promise<string>) {
  const broker = new ServiceBroker({
    nodeID: orchestratorId,
    logger: false,
    internalServices: false,
    skipProcessEventRegistration: true,
  })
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
export function sidebarBus<T>(handlers: {
  menu(): Promise<T>
  version(): Promise<string>
  action(action: string, key: string): Promise<void | boolean>
  remote(path: string, action: string, message?: string): Promise<string>
  changed(): void
}) {
  const broker = new ServiceBroker({ logger: false, internalServices: false, skipProcessEventRegistration: true })
  broker.createService({
    name: 'sidebar',
    actions: {
      menu: () => handlers.menu(),
      version: () => handlers.version(),
      action: (ctx: Context<{action: string; key: string}>) => handlers.action(ctx.params.action, ctx.params.key),
      remote: (ctx: Context<{path: string; action: string; message?: string}>) =>
        handlers.remote(ctx.params.path, ctx.params.action, ctx.params.message),
    },
  })
  broker.localBus.on('sidebar.changed', handlers.changed)
  const ready = broker.start()
  async function request<R>(method: string, params = {}) {
    await ready
    return broker.call<R, object>('sidebar.' + method, params)
  }
  return {
    menu: () => request<T>('menu'),
    version: () => request<string>('version'),
    action: (action: string, key: string) => request<void | boolean>('action', { action, key }),
    remote: (path: string, action: string, message?: string) => request<string>('remote', { path, action, message }),
    changed: () => broker.localBus.emit('sidebar.changed'),
    async close() { await ready; await broker.stop() },
  }
}
