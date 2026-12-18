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
      return () => broker.localBus.off('draft.append', append)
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
