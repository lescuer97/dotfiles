import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createBroker } from './broker.ts'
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
  const { sidebarBus } = await import('./broker.ts')
  const events: string[] = []
  let trusted = true
  const bus = sidebarBus({
    async menu() { return ['WP1'] },
    async version() { return 'v1' },
    async action(action, key) { events.push(key + ' ' + action) },
    async remote(key, action, message) { return [key, action, message].join(' ') },
    changed() { events.push('refresh') },
  }, { restore: async () => events.push('restore') }, () => trusted)
  t.after(() => bus.close())
  await bus.ready
  await bus.commands.restore()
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
