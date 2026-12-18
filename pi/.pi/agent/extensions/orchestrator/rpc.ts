// Supplied by the parent session. No CLI fallback or launch retry.
export interface ParentBus {
  on(channel: string, handler: (value: unknown) => void): () => void
  emit(channel: string, value: unknown): void
  signal?: AbortSignal
}

export function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {}
}

export class Unconfirmed extends Error {}
export class CapacityFull extends Error {}

export async function call(bus: ParentBus, requestId: string, method: 'spawn' | 'status' | 'ping' | 'steer' | 'stop', params: object) {
  let off = () => {}
  let cancel = () => {}
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await new Promise<Record<string, unknown>>((resolve, reject) => {
      bus.signal?.throwIfAborted()
      cancel = () => reject(new Unconfirmed('Pi session closed; reconcile before continuing'))
      bus.signal?.addEventListener('abort', cancel, { once: true })
      off = bus.on(`subagents:rpc:v1:reply:${requestId}`, value => {
        const reply = object(value)
        if (reply.version !== 1 || reply.requestId !== requestId) return
        if (reply.success !== true) {
          const { code, message } = object(reply.error)
          const reason = typeof message === 'string' ? message.slice(0, 500) : 'No error details'
          // pi-subagents rejects this exact request before creating a runner.
          if (method === 'spawn' && code === 'execution_failed' && /^Active async run capacity exhausted: \d+\/\d+ used\.$/.test(reason))
            return reject(new CapacityFull(reason))
          return reject(Error(`Subagent ${method} failed: ${reason}`))
        }
        const data = object(reply.data)
        resolve(method === 'ping' || method === 'stop' ? data : object(data.details))
      })
      timer = setTimeout(() => reject(new Unconfirmed(`No ${method} receipt; reconcile reservation`)), 15000)
      bus.emit('subagents:rpc:v1:request', { version: 1, method, requestId, params })
    })
  } finally {
    bus.signal?.removeEventListener('abort', cancel)
    clearTimeout(timer)
    off()
  }
}
