import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createBroker, services, sidebarBus, type Receipt } from '../bus/broker.ts'
import { Unconfirmed } from '../bus/rpc.ts'
import { observerRequest } from '../bus/driver.ts'
import { temporaryDirectory } from './test-fixture.ts'

test('comments preserve arrival order and isolate drafts even when package IDs overlap', async t => {
  const cwd = temporaryDirectory(t)
  writeFileSync(join(cwd, 'example'), 'xyz')
  const checkout = async (id?: string) => {
    if (id === undefined) await setImmediate()
    return cwd
  }
  const a = createBroker('A', checkout)
  const b = createBroker('B', checkout)
  t.after(async () => { await Promise.all([a.broker.stop(), b.broker.stop()]) })
  await Promise.all([a.broker.start(), b.broker.start()])
  const submit = (params: object) => a.broker.call('orchestrator.comment', {
    orchestratorId: 'A', file: { name: 'example', path: 'example' },
    selection: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 4, text: 'xyz' },
    comment: 'Note', ...params,
  })
  for (const bad of [{ orchestratorId: 'B' }, { packageId: '' }, { packageId: null },
    { comment: ' ' }]) await assert.rejects(submit(bad))
  assert.equal(a.draft.text, '')
  await Promise.all([submit({}), submit({ packageId: 'WP2' }), submit({})])
  assert.deepEqual(a.draft.text.match(/^## .+$/gm), ['## General', '## WP2', '## General'])
  assert.equal(b.draft.text, '')
})

test('private sidebar bus carries scans, refreshes, actions and observer requests once', async t => {
  const events: string[] = []
  let trusted = true
  const bus = sidebarBus({
    async menu() { return ['WP1'] },
    async snapshot() { return ['A'] },
    async version() { return 'v1' },
    async action(action, key) { events.push(key + ' ' + action) },
    async remote(key, action, message) { return [key, action, message].join(' ') },
    changed() { events.push('refresh') },
  }, { restore: async () => events.push('restore') }, () => trusted, 'project', async () => undefined)
  t.after(() => bus.close())
  await bus.ready
  await bus.commands.restore()
  assert.deepEqual(await bus.snapshot(), ['A'])
  assert.deepEqual(await bus.menu(), ['WP1'])
  assert.equal(await bus.version(), 'v1')
  await bus.action('resume', 'plan')
  assert.equal(await bus.remote('plan', 'chat', 'why'), 'plan chat why')
  bus.changed()
  trusted = false
  await assert.rejects(bus.action('resume', 'plan'), /unavailable/)
  await assert.rejects(bus.commands.restore(), /unavailable/)
  assert.deepEqual(events, ['restore', 'plan resume', 'refresh'])
})

test('command receipts link nested calls across owners and omit arguments, results and errors', async t => {
  const { broker } = createBroker('test', async () => '')
  const receipts: Receipt[] = []
  broker.localBus.on('command.receipt', receipt => receipts.push(receipt))
  let trusted = true
  let calls = 0
  const secret = 'fixture-secret'
  const child = services(broker, () => trusted, 'B')('scheduler', {
    dispatch: (value: string) => { calls++; return value },
  })
  const parent = services(broker, () => true, 'A')('worker', {
    native: () => child.dispatch(secret),
    fail: () => { throw Error(secret) },
    steer: () => { throw new Unconfirmed(secret) },
  })
  await broker.start()
  t.after(() => broker.stop())
  assert.equal(await parent.native(), secret)
  assert.deepEqual(receipts.map(r => [r.actor, r.target, r.outcome]), [
    ['scheduler', 'B', 'completed'], ['worker', 'A', 'completed'],
  ])
  assert.equal(receipts[0].parentId, receipts[1].requestId)
  assert.notEqual(receipts[0].requestId, receipts[1].requestId)
  trusted = false
  await assert.rejects(parent.native(), /unavailable/)
  assert.equal(calls, 1)
  assert.equal(receipts[2].outcome, 'rejected')
  await assert.rejects(parent.fail(), /fixture-secret/)
  assert.equal(receipts.at(-1)?.outcome, 'failed')
  await observerRequest.run({ id: 'mail', signal: new AbortController().signal }, () =>
    assert.rejects(parent.steer(), Unconfirmed))
  assert.equal(receipts.at(-1)?.parentId, 'mail')
  assert.equal(receipts.at(-1)?.actor, 'observer')
  assert.equal(receipts.at(-1)?.outcome, 'unconfirmed')
  assert.ok(!JSON.stringify(receipts).includes(secret))
  broker.localBus.on('command.receipt', () => { throw Error('listener failure') })
  trusted = true
  assert.equal(await parent.native(), secret)
  assert.equal(calls, 2)
  await assert.rejects(parent.fail(), /fixture-secret/)
})
