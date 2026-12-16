import { randomUUID } from 'node:crypto'
import type { Source } from './binding.ts'
import { inspectReservations, recordLaunch, reserveScout } from './specialist.ts'

// Supplied by the parent session. No CLI fallback or launch retry.
export interface ParentBus {
  on(channel: string, handler: (value: unknown) => void): () => void
  emit(channel: string, value: unknown): void
  signal?: AbortSignal
}

export function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {}
}

export async function call(bus: ParentBus, requestId: string, method: 'spawn' | 'status' | 'ping', params: object) {
  let off = () => {}
  let cancel = () => {}
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await new Promise<Record<string, unknown>>((resolve, reject) => {
      bus.signal?.throwIfAborted()
      cancel = () => reject(Error('Pi session closed; reconcile before continuing'))
      bus.signal?.addEventListener('abort', cancel, { once: true })
      off = bus.on(`subagents:rpc:v1:reply:${requestId}`, value => {
        const reply = object(value)
        if (reply.version !== 1 || reply.requestId !== requestId) return
        if (reply.success !== true) return reject(Error(`Subagent ${method} failed; reconcile reservation`))
        const data = object(reply.data)
        resolve(method === 'ping' ? data : object(data.details))
      })
      timer = setTimeout(() => reject(Error(`No ${method} receipt; reconcile reservation`)), 15000)
      // The public tool uses nested options, but RPC validates SubagentFlatParams.
      const { options, ...fields } = object(params)
      const wire = method === 'spawn' ? { ...fields, ...object(options) } : params
      bus.emit('subagents:rpc:v1:request', { version: 1, method, requestId, params: wire })
    })
  } finally {
    bus.signal?.removeEventListener('abort', cancel)
    clearTimeout(timer)
    off()
  }
}

export async function dispatchScout(bus: ParentBus, directory: string, source: Source, task: string) {
  const { id, requestId, request } = await reserveScout(directory, source, task)
  const details = await call(bus, requestId, 'spawn', request)
  const runId = details.runId ?? details.asyncId
  if (typeof runId !== 'string') throw Error('Missing launch ID; reconcile reservation')
  return recordLaunch(directory, id, runId)
}

export async function reconcileScout(bus: ParentBus, directory: string, task: string) {
  const pending = (await inspectReservations(directory)).find(r => r.task === task)
  if (!pending?.requestId) throw Error('Missing reservation')
  if (pending.runId) return pending.runId
  const alias = `rpc-spawn-${pending.requestId}`
  const details = await call(bus, randomUUID(), 'status', { id: alias })
  if (details.toolCallId !== alias || typeof details.runId !== 'string') {
    throw Error('Unconfirmed launch; do not redispatch')
  }
  return recordLaunch(directory, pending.id, details.runId)
}
