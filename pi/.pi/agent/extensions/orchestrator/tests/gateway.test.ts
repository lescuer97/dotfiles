import assert from 'node:assert/strict'
import { once } from 'node:events'
import { connect } from 'node:net'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { ServiceBroker } from 'moleculer'
import { gateway } from '../bus/gateway.ts'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createBroker } from '../bus/broker.ts'
import { socketRequest, temporaryDirectory } from './test-fixture.ts'
import { listenSocket } from '../bus/socket.ts'

async function fixture(t: TestContext, timeoutMs?: number, latency = 0) {
  const calls: unknown[] = []
  const broker = {
    async call(action: string, params: { orchestratorId: string }) {
      await delay(latency)
      if (params.orchestratorId !== 'A') throw Error('private broker details')
      calls.push({ action, params })
      return action === 'orchestrator.ping' ? { online: true } : { accepted: true }
    },
  } as unknown as ServiceBroker
  const listener = await listenSocket(gateway(broker, timeoutMs))
  t.after(listener.close)
  return { listener, calls, send: socketRequest.bind(null, listener.path) }
}

const target = { action: 'orchestrator.ping', orchestratorId: 'A', requestId: 'req-1' }
const ping = JSON.stringify(target)

test('gateway decodes a split UTF-8 comment once and passes only parameters to the broker', async t => {
  const { calls, send } = await fixture(t)
  const params = { orchestratorId: 'A', comment: 'one\n猫' }
  const action = 'orchestrator.comment'
  const frame = Buffer.from(JSON.stringify({ ...target, action, ...params }) + '\n')
  const cut = frame.indexOf('猫') + 1
  assert.deepEqual(await send(frame.subarray(0, cut), frame.subarray(cut)), { ...target, action, accepted: true })
  assert.deepEqual(calls, [{ action, params }])
})

test('gateway enforces byte limit including newline and rejects invalid or private actions', async t => {
  const { calls, send } = await fixture(t)
  for (const bad of ['{\n', 'null\n', '{"action":"$node.list"}\n', ping.replace('"A"', '"B"') + '\n',
    Buffer.from([0xff, 10]), ping.padEnd(65536) + '\n']) {
    const result = await send(bad)
    assert.ok(result.error)
    assert.doesNotMatch(result.error, /private broker details/)
  }
  for (const action of ['orchestrator.ping', 'orchestrator.comment'])
    assert.deepEqual(await send(JSON.stringify({ action, orchestratorId: 'A' }) + '\n'), { error: 'Invalid request ID' })
  assert.deepEqual(calls, [])
  assert.deepEqual(await send(ping.padEnd(65535) + '\n'), { ...target, online: true })
  assert.deepEqual(calls, [{ action: 'orchestrator.ping', params: { orchestratorId: 'A' } }])
})

test('gateway closes incomplete requests on deadline or listener shutdown without dispatch', { timeout: 2000 }, async t => {
  for (const shutdown of [false, true]) {
    const { listener, calls } = await fixture(t, shutdown ? 5000 : 50)
    const client = connect(listener.path)
    const errors: NodeJS.ErrnoException[] = []
    client.on('error', error => errors.push(error))
    const closed = new Promise<boolean>(resolve => client.once('close', resolve))
    t.after(() => client.destroy())
    client.resume()
    await once(client, 'connect')
    client.write(ping)
    const forced = shutdown ? listener.close() : undefined
    const hadError = await closed
    await forced
    if (shutdown && hadError) assert.deepEqual(errors.map(error => error.code), ['ECONNRESET'])
    else {
      assert.equal(hadError, false)
      assert.deepEqual(errors, [])
    }
    assert.deepEqual(calls, [])
  }
})

test('a complete request can wait for the broker beyond the read deadline', async t => {
  const { calls, send } = await fixture(t, 50, 100)
  assert.deepEqual(await send(ping + '\n'), { ...target, online: true })
  assert.equal(calls.length, 1)
})

test('bad envelopes and stale targets leave the draft intact and the next request still works', async t => {
  const cwd = temporaryDirectory(t)
  writeFileSync(join(cwd, 'file'), 'x')
  const { broker, draft } = createBroker('A', async id => {
    if (id) throw Error('private checkout details')
    return cwd
  })
  await broker.start()
  const listener = await listenSocket(gateway(broker))
  t.after(async () => { await listener.close(); await broker.stop() })
  const send = (value: unknown) => socketRequest(listener.path, JSON.stringify(value) + '\n')
  const note = { ...target, action: 'orchestrator.comment', file: { name: 'file', path: 'file' },
    selection: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 2, text: 'x' }, comment: 'Keep' }
  draft.text = 'Prior'
  for (const { requestId: _id, ...uncorrelated } of [target, note])
    assert.deepEqual(await send(uncorrelated), { error: 'Invalid request ID' })
  assert.equal(draft.text, 'Prior')
  for (const bad of [false, [], 'ping', {}, { ...target, comment: 'wrong action' },
    ...[null, 1, [], {}, '', ' ', 'x'.repeat(129)].map(requestId => ({ ...note, requestId })),
    ...[null, 1, [], {}, '', 'B', undefined].map(orchestratorId => ({ ...note, orchestratorId })),
    ...[null, 1, [], {}, 'worker.stop', 'project.retire', 'orchestrator.ping'].map(action => ({ ...note, action })),
    { ...note, packageId: 'WP999' }, { ...note, packageId: ['WP1'] }, { ...note, file: [] },
    { ...note, selection: null }, { ...note, comment: true }, { ...note, accepted: true },
    { ...note, selection: { ...note.selection, endLine: 5 } }, { ...note, file: { ...note.file, cwd } }]) {
    const reply = await send(bad)
    assert.equal(typeof reply.error, 'string', JSON.stringify(bad))
    assert.doesNotMatch(JSON.stringify(reply), /private checkout|Keep/)
    assert.equal(draft.text, 'Prior')
  }
  assert.deepEqual(await send(target), { ...target, online: true })
  draft.onAppend(() => { throw Error('closed editor') })
  assert.deepEqual(await send({ ...note, requestId: 'req-2' }),
    { ...target, action: note.action, requestId: 'req-2', accepted: true })
  assert.equal(draft.text.split('Keep').length, 2)
  await broker.stop()
  assert.deepEqual(await send(target), { ...target, error: 'Request rejected' })
})
