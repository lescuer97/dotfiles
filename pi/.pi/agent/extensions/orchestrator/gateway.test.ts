import assert from 'node:assert/strict'
import { once } from 'node:events'
import { connect } from 'node:net'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { ServiceBroker } from 'moleculer'
import { gateway } from './gateway.ts'
import { socketRequest } from './test-fixture.ts'
import { listenSocket } from './socket.ts'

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

const ping = '{"action":"orchestrator.ping","orchestratorId":"A"}'

test('gateway decodes a split UTF-8 comment once and passes only parameters to the broker', async t => {
  const { calls, send } = await fixture(t)
  const params = { orchestratorId: 'A', comment: 'one\n猫' }
  const frame = Buffer.from(JSON.stringify({ action: 'orchestrator.comment', ...params }) + '\n')
  const cut = frame.indexOf('猫') + 1
  assert.deepEqual(await send(frame.subarray(0, cut), frame.subarray(cut)), { accepted: true })
  assert.deepEqual(calls, [{ action: 'orchestrator.comment', params }])
})

test('gateway enforces byte limit including newline and rejects invalid or private actions', async t => {
  const { calls, send } = await fixture(t)
  for (const bad of ['{\n', 'null\n', '{"action":"$node.list"}\n', ping.replace('"A"', '"B"') + '\n',
    Buffer.from([0xff, 10]), ping.padEnd(65536) + '\n']) {
    const result = await send(bad)
    assert.ok(result.error)
    assert.doesNotMatch(result.error, /private broker details/)
  }
  assert.deepEqual(calls, [])
  assert.deepEqual(await send(ping.padEnd(65535) + '\n'), { online: true })
  assert.deepEqual(calls, [{ action: 'orchestrator.ping', params: { orchestratorId: 'A' } }])
})

test('gateway closes incomplete requests on deadline or listener shutdown without dispatch', async t => {
  for (const shutdown of [false, true]) {
    const { listener, calls } = await fixture(t, shutdown ? 5000 : 50)
    const client = connect(listener.path)
    const closed = once(client, 'close')
    client.resume()
    await once(client, 'connect')
    client.write(ping)
    if (shutdown) await listener.close()
    await closed
    assert.deepEqual(calls, [])
  }
})

test('a complete request can wait for the broker beyond the read deadline', async t => {
  const { calls, send } = await fixture(t, 50, 100)
  assert.deepEqual(await send(ping + '\n'), { online: true })
  assert.equal(calls.length, 1)
})
