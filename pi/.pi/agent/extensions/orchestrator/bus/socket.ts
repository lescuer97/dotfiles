import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, rmdirSync } from 'node:fs'
import { createServer, type Socket } from 'node:net'
import { join } from 'node:path'

export async function listenSocket(
  handler: (socket: Socket) => void = socket => socket.end(),
  onError: (error: Error) => void = error => process.emitWarning(error),
) {
  const clients = new Set<Socket>()
  const server = createServer(socket => {
    clients.add(socket)
    socket.once('close', () => clients.delete(socket))
    socket.on('error', () => socket.destroy())
    handler(socket)
  })

  // Linux publishes abstract names in /proc/net/unix; don't put the broker ID there.
  // Elsewhere keep the pathname short even with a long TMPDIR.
  const directory = process.platform === 'linux' ? undefined : mkdtempSync('/tmp/pi-orch-')
  const path = directory ? join(directory, 'bus.sock') : '\0pi-orch-' + randomUUID()
  if (!directory) server.maxConnections = 32
  try {
    await once(server.listen(path), 'listening')
  } catch (error) {
    if (directory) rmdirSync(directory)
    throw error
  }

  // Accept errors after a successful bind must not bring down the Pi host.
  server.on('error', onError)
  let closing: Promise<void> | undefined
  async function shutdown() {
    // Node unlinks the bound socket on close. Never recursively remove the directory.
    const closed = new Promise<void>(resolve => server.once('close', resolve))
    server.close()
    for (const socket of clients) socket.destroy()
    await closed
    if (directory) rmdirSync(directory)
  }
  return { path, close: () => closing ??= shutdown() }
}
