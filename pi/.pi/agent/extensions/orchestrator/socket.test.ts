import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, statSync } from 'node:fs'
import { connect, Server } from 'node:net'
import { dirname } from 'node:path'
import { test } from 'node:test'
import { listenSocket } from './socket.ts'

test('socket accepts a connection, sends zero bytes and closes once', async t => {
  const listener = await listenSocket()
  t.after(listener.close)
  if (process.platform === 'linux') assert.match(listener.path, /^\0pi-orch-[\da-f-]{36}$/)
  else assert.ok(statSync(listener.path).isSocket())

  const client = connect(listener.path)
  const end = once(client, 'end')
  client.resume()
  await end
  assert.equal(client.bytesRead, 0)

  await Promise.all([listener.close(), listener.close()])
  await assertUnavailable(listener.path)
})

function assertUnavailable(path: string) {
  const client = connect(path)
  return assert.rejects(once(client, 'connect', { signal: AbortSignal.timeout(2000) }),
    { code: path.startsWith('\0') ? 'ECONNREFUSED' : 'ENOENT' }).finally(() => client.destroy())
}

test('shutdown disconnects an idle client even with a custom handler', async t => {
  let resolve!: () => void
  const accepted = new Promise<void>(done => { resolve = done })
  const listener = await listenSocket(() => resolve())
  t.after(listener.close)
  const client = connect(listener.path)
  const closed = once(client, 'close')
  client.resume()
  await accepted
  await listener.close()
  await closed
  await assertUnavailable(listener.path)
})

test('pathname fallback keeps a private short directory and removes it on close or bind failure', async t => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  Object.defineProperty(process, 'platform', { value: 'darwin' })
  t.after(() => Object.defineProperty(process, 'platform', platform))
  const other = await listenSocket()
  t.after(other.close)
  assert.match(other.path, /^\/tmp\/pi-orch-.{6}\/bus\.sock$/)
  assert.equal(statSync(dirname(other.path)).mode & 0o777, 0o700)
  assert.ok(statSync(other.path).isSocket())
  let attempted = ''
  t.mock.method(Server.prototype, 'listen', function (this: Server, path: string) {
    attempted = path
    queueMicrotask(() => this.emit('error', Error('bind failed')))
    return this
  })
  await assert.rejects(listenSocket(), /bind failed/)
  assert.ok(attempted)
  assert.equal(existsSync(dirname(attempted)), false)
  assert.ok(statSync(other.path).isSocket())
  await other.close()
  assert.equal(existsSync(dirname(other.path)), false)
  await assertUnavailable(other.path)
})

test('Linux releases the abstract address after SIGKILL', { skip: process.platform !== 'linux', timeout: 5000 }, async t => {
  const module = new URL('./socket.ts', import.meta.url).href
  const child = spawn(process.execPath, ['--input-type=module', '-e',
    `import { listenSocket } from ${JSON.stringify(module)}; process.send((await listenSocket()).path)`],
    { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
  t.after(() => { child.kill('SIGKILL') })
  const [path] = await once(child, 'message', { signal: AbortSignal.timeout(2000) })
  assert.match(path, /^\0pi-orch-[\da-f-]{36}$/)
  const client = connect(path)
  try {
    await once(client, 'connect', { signal: AbortSignal.timeout(2000) })
  } finally { client.destroy() }
  const closed = once(child, 'exit', { signal: AbortSignal.timeout(2000) })
  assert.ok(child.kill('SIGKILL'))
  assert.deepEqual(await closed, [null, 'SIGKILL'])
  await assertUnavailable(path)
})

test('after binding, accept errors reach the owner without crashing the host', async t => {
  const listen = t.mock.method(Server.prototype, 'listen')
  const errors: Error[] = []
  const listener = await listenSocket(undefined, error => errors.push(error))
  t.after(listener.close)
  const server = listen.mock.calls[0].this as Server
  const error = Error('accept failed')
  server.emit('error', error)
  assert.deepEqual(errors, [error])
  await listener.close()
  await assertUnavailable(listener.path)
})
