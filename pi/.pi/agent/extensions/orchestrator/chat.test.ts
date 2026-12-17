import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { temporaryDirectory } from './test-fixture.ts'
import { history, ask, steer } from './chat.ts'
import { createPlan } from './create.ts'
import type { ParentBus } from './rpc.ts'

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
      listener({ version: 1, success: true, requestId, data: { details: { steering: { sourceRunId: 'run', state } } } })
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
