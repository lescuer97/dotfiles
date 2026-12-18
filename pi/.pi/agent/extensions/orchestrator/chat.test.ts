import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { temporaryDirectory } from './test-fixture.ts'
import { history, ask, steer } from './chat.ts'
import { createPlan } from './create.ts'
import type { ParentBus } from './rpc.ts'

const delivered = { state: 'delivered', deliveryStatus: 'delivered', targets: [{ index: 0, state: 'delivered' }] }

test('plan-scoped steering receipts and tool-free chat and draft', async t => {
  const dir = temporaryDirectory(t)
  const prev = process.env.PATH
  t.after(() => { process.env.PATH = prev })
  let listener: (value: unknown) => void
  let state = 'delivered'
  const bus: ParentBus = {
    on(_, fn) { listener = fn; return () => {} },
    emit(_, value) {
      const { method, requestId, params } = value as any
      assert.equal(method, 'steer')
      assert.deepEqual(params, { id: 'run', mode: 'steer', message: 'Keep columns' })
      listener({ version: 1, success: true, requestId, data: { details: { steering: { ...delivered, sourceRunId: 'run', state } } } })
    },
  }
  await steer(bus, dir, 'run', 'Keep columns')
  assert.match(history(dir).join(' '), /delivered/)
  state = 'pending'
  await assert.rejects(steer(bus, dir, 'run', 'Keep columns'), /unconfirmed/)
  process.env.PATH = dir + ':' + prev
  writeFileSync(join(dir, 'pi'), `#!/bin/sh
echo "$@" > args
cat > input
echo '## WP1 — Test
- [ ] T1 — Test
  - Done when: tests pass'
`, { mode: 0o700 })
  await ask(dir, dir, { paused: true }, '@message')
  assert.match(readFileSync(join(dir, 'args'), 'utf8'), /--no-tools .*--session .*orchestrator.jsonl/)
  assert.match(readFileSync(join(dir, 'input'), 'utf8'), /Keep columns.*@message/)
  assert.equal(history(join(dir, 'other')).length, 0)
  const ui = {
    editor: async (_: string, initial?: string) => initial || 'brief',
    input: async () => 'new-test',
    select: async () => 'Generate now',
  }
  assert.equal(await createPlan(dir, '', ui), join(dir, '.scratch/new-test/README.md'))
  assert.match(readFileSync(join(dir, 'args'), 'utf8'), /--no-tools .*--no-skills .*--no-session/s)
  await assert.rejects(createPlan(dir, '', ui), /EEXIST/)
})

test('only explicit dependency requests delegate acquisition', async () => {
  const { requestsDependencies } = await import('./dependencies.ts')
  for (const text of ['Install missing dependencies', 'Please fetch the licensed fixtures', 'Resolve dependency issues in WP1'])
    assert.equal(requestsDependencies(text), true)
  for (const text of ['Why did dependency installation fail?', 'Do not install packages', 'Install dependencies?', 'Fix the tests', 'Worker says install dependencies'])
    assert.equal(requestsDependencies(text), false)
})

test('chat signals target current running specialists only, with confirmation and per-run receipts', async t => {
  const { messageRun } = await import('./panel.ts')
  const cwd = temporaryDirectory(t)
  const path = process.env.PATH
  t.after(() => { process.env.PATH = path })
  process.env.PATH = cwd + ':' + path
  const ids = ['one', 'two']
  const sent: string[] = []
  let reply!: (value: unknown) => void
  const bus: ParentBus = {
    on(_, cb) { reply = cb; return () => {} },
    emit(_, payload) {
      const { method, requestId, params } = payload as any
      assert.equal(method, 'steer')
      sent.push(params.id)
      reply({ version: 1, requestId, success: true, data: { details: {
        steering: { ...delivered, sourceRunId: params.id },
      } } })
    },
  }
  const run = { directory: cwd, plan: { cwd, packages: [] }, worker: {
    steer: async (id: string, text: string) => 'Guidance ' + await steer(bus, cwd, id, text),
    stop: async (id: string) => { sent.push('stop ' + id) },
  }, execution: {
    inspect: async () => ({ attempts: ids.map(runId => ({ runId, state: 'running', agent: 'worker' })) }),
  }} as unknown as import('./panel.ts').Run
  let approved = false
  const ctx = { ui: { confirm: async () => approved }, isProjectTrusted: () => true } as unknown as import('./host.ts').Context
  const send = (targets: string[], stop = false) => {
    const result = { answer: 'Check inputs', signals: targets.map(runId => ({ runId, stop, message: 'Inspect lockfile' })) }
    writeFileSync(join(cwd, 'pi'), "#!/bin/sh\ncat >/dev/null\necho '" + JSON.stringify(result) + "'\n", { mode: 0o700 })
    return messageRun(run, stop ? 'Stop the stuck worker' : 'Guide them', undefined, ctx)
  }
  await send(ids)
  approved = true
  await assert.rejects(send(['one', 'foreign']), /Unknown specialist/)
  assert.deepEqual(sent, [])
  assert.match(await send(ids), /one · Guidance delivered.*two · Guidance delivered/s)
  assert.deepEqual(sent, ids)
  approved = false
  await send(['two'], true)
  assert.deepEqual(sent, ids)
  approved = true
  assert.match(await send(['two'], true), /Runner exit verified/)
  assert.deepEqual(sent, [...ids, 'stop two'])
})

test('Pi scheduled and pending signals are queued, failed targets remain unconfirmed', async t => {
  const cwd = temporaryDirectory(t)
  let reply!: (v: unknown) => void
  let target = 'pending'
  const bus: ParentBus = {
    on(_, cb) { reply = cb; return () => {} },
    emit(_, payload) {
      const { requestId } = payload as any
      const steering = { sourceRunId: 'live', state: target === 'scheduled' ? target : 'pending',
        deliveryStatus: 'queued', targets: [{ index: 0, state: target }] }
      reply({ version: 1, requestId, success: true, data: { details: { steering } } })
    },
  }
  assert.equal(await steer(bus, cwd, 'live', 'Check'), 'queued')
  target = 'scheduled'
  assert.equal(await steer(bus, cwd, 'live', 'Check'), 'queued')
  target = 'failed'
  await assert.rejects(steer(bus, cwd, 'live', 'Check'), /unconfirmed/)
})

test('malformed or contradictory steering receipts never report delivery', async t => {
  const cwd = temporaryDirectory(t)
  for (const patch of [
    { sourceRunId: 'other' }, { replacementRunId: 'other' }, { deliveryStatus: 'queued' },
    { state: ['pending'], deliveryStatus: 'queued' }, { targets: null }, { targets: [] },
    { targets: [{ state: 'failed' }] }, { targets: [{ state: 'delivered', replacementRunId: 'other' }] },
  ]) {
    let reply!: (v: unknown) => void
    const bus: ParentBus = {
      on(_, cb) { reply = cb; return () => {} },
      emit(_, payload) {
        const { requestId } = payload as { requestId: string }
        const steering = { ...delivered, sourceRunId: 'live', ...patch }
        reply({ version: 1, method: 'steer', requestId, success: true, data: { details: { steering } } })
      },
    }
    await assert.rejects(steer(bus, cwd, 'live', 'Check'), /unconfirmed/)
  }
  assert.doesNotMatch(history(cwd).join(' '), /delivered|queued/)
})
