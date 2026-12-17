import assert from 'node:assert/strict'
import { once } from 'node:events'
import { existsSync, statSync } from 'node:fs'
import { connect, Server } from 'node:net'
import { dirname } from 'node:path'
import { test } from 'node:test'
import { listenSocket } from './socket.ts'

test('private socket accepts a connection, sends zero bytes and closes once', async t => {
  const listener = await listenSocket()
  t.after(listener.close)
  const directory = dirname(listener.path)
  assert.equal(statSync(directory).mode & 0o777, 0o700)
  assert.ok(statSync(listener.path).isSocket())

  const client = connect(listener.path)
  const end = once(client, 'end')
  client.resume()
  await end
  assert.equal(client.bytesRead, 0)

  await Promise.all([listener.close(), listener.close()])
  assert.equal(existsSync(directory), false)
})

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
  assert.equal(existsSync(listener.path), false)
})

test('a failed bind removes its directory without touching another listener', async t => {
  const other = await listenSocket()
  t.after(other.close)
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
  assert.equal(existsSync(listener.path), false)
})
