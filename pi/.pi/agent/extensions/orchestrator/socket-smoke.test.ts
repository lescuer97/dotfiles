import { ServiceBroker } from 'moleculer'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { existsSync, writeFileSync } from 'node:fs'
import { connect, Server } from 'node:net'
import { join } from 'node:path'
import { test } from 'node:test'
import { reviewPlan } from './binding.ts'
import type { Context, Host } from './host.ts'
import { Pool } from './pool.ts'
import { open } from './run.ts'
import { testCheckout } from './test-fixture.ts'

async function probe(path: string) {
  const client = connect(path)
  try {
    await once(client, 'connect', { signal: AbortSignal.timeout(2000) })
  } finally {
    client.destroy()
  }
}

async function assertUnavailable(path: string) {
  const abstract = path.startsWith('\0')
  if (!abstract) assert.equal(existsSync(path), false)
  await assert.rejects(probe(path), { code: abstract ? 'ECONNREFUSED' : 'ENOENT' })
}

test('two attached plans accept independent local connections and clean up', async t => {
  const { temp, cwd } = testCheckout(t)
  const pool = new Pool()
  const pi: Pick<Host, 'events'> = { events: { on: () => () => {}, emit: () => assert.fail('Unexpected agent request') } }
  const ctx = { cwd, isProjectTrusted: () => true } as Context
  async function attach(name: string) {
    const source = { cwd, path: name + '.md' }
    writeFileSync(join(cwd, source.path), '# Plan ' + name + '\n## WP1 — Search\n- [ ] T1 — Find records\n  - Done when: A record appears\n')
    const run = await open(pi, ctx, source, join(temp, name), pool, reviewPlan(source).fingerprint, () => {})
    t.diagnostic(name + ' ready')
    return run
  }
  const listen = t.mock.method(Server.prototype, 'listen')
  const signals = () => ['SIGINT', 'SIGTERM', 'beforeExit', 'exit'].map(name => process.listenerCount(name))
  const baseline = signals()
  const a = await attach('A')
  let b: Awaited<ReturnType<typeof open>> | undefined
  try {
    b = await attach('B')
    assert.deepEqual(signals(), baseline)
    assert.notEqual(a.orchestratorId, b.orchestratorId)
    assert.deepEqual(await a.broker.call('orchestrator.ping', { orchestratorId: a.orchestratorId }), { online: true })
    await assert.rejects(a.broker.call('orchestrator.ping', { orchestratorId: b.orchestratorId }))
    assert.notEqual(a.socketPath, b.socketPath)
    assert.ok(!a.socketPath.includes(a.orchestratorId) && !b.socketPath.includes(b.orchestratorId))
    let subscribed = false
    pi.events.on = () => {
      if (subscribed) throw Error('subscription failed')
      subscribed = true
      return () => { subscribed = false }
    }
    const stopped = t.mock.method(ServiceBroker.prototype, 'stop')
    await assert.rejects(attach('failed'), /subscription failed/)
    assert.equal(stopped.mock.callCount(), 1)
    stopped.mock.restore()
    assert.equal(subscribed, false)
    const failedPath = String(listen.mock.calls.at(-1)!.arguments[0])
    await assertUnavailable(failedPath)
    await probe(a.socketPath)
    await probe(b.socketPath)
    t.diagnostic('A and B connected')
    await Promise.all([a.close(), a.close()])
    assert.equal(a.broker.started, false)
    assert.deepEqual(await b.broker.call('orchestrator.ping', { orchestratorId: b.orchestratorId }), { online: true })
    await assertUnavailable(a.socketPath)
    await probe(b.socketPath)
    t.diagnostic('A closed, B reconnected')
  } finally {
    await Promise.all([a.close(), b?.close()])
  }
  await assertUnavailable(b.socketPath)
  t.diagnostic('B closed, both endpoints removed')
})
