import type { ServiceBroker } from 'moleculer'
import type { Socket } from 'node:net'

const maxBytes = 64 * 1024

async function dispatch(broker: ServiceBroker, frame: Buffer) {
  let request
  try {
    request = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(frame))
  } catch {
    return { error: 'Invalid UTF-8 JSON' }
  }
  if (!request || typeof request !== 'object' || Array.isArray(request)) return { error: 'Expected an object' }
  const { action, requestId, ...params } = request
  if (action !== 'orchestrator.ping' && action !== 'orchestrator.comment') return { error: 'Unknown action' }
  if (requestId === undefined) return broker.call(action, params)
  if (typeof params.orchestratorId !== 'string' || typeof requestId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(requestId)) return { error: 'Invalid request ID' }
  const identity = { action, requestId, orchestratorId: params.orchestratorId }
  try {
    const result: object = await broker.call(action, params)
    return { ...identity, ...result }
  } catch {
    return { ...identity, error: 'Request rejected' }
  }
}

export function gateway(broker: ServiceBroker, timeoutMs = 5000) {
  return (socket: Socket) => {
    // Clients may finish writing before the asynchronous broker reply is ready.
    socket.allowHalfOpen = true
    const chunks: Buffer[] = []
    let size = 0
    const disconnect = () => socket.destroy()
    const deadline = () => setTimeout(disconnect, timeoutMs)
    let timer = deadline()
    socket.once('close', () => clearTimeout(timer))
    socket.once('end', disconnect)

    function reply(value: unknown) {
      // Half-close so an oversized writer can finish and receive the rejection.
      // The deadline still bounds peers that never close their side.
      if (socket.destroyed) return
      timer = deadline()
      socket.end(JSON.stringify(value) + '\n')
    }

    socket.on('data', function read(chunk: Buffer) {
      size += chunk.length
      const newline = chunk.indexOf(10)
      chunks.push(chunk)
      if (newline < 0 && size < maxBytes) return
      // A complete request may wait on the scheduler queue during checkout validation.
      clearTimeout(timer)
      socket.off('end', disconnect)
      socket.off('data', read)
      if (size > maxBytes || newline < 0) return reply({ error: 'Request exceeds 64 KiB' })
      if (newline !== chunk.length - 1) return reply({ error: 'Expected one request' })
      void dispatch(broker, Buffer.concat(chunks, size)).then(reply).catch(() => reply({ error: 'Request rejected' }))
    })
  }
}
