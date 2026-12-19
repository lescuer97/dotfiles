import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { temporaryDirectory } from './test-fixture.ts'
import { history, ask, steer } from '../coordinator/chat.ts'
import { createPlan } from '../plans/create.ts'
import type { ParentBus } from '../bus/rpc.ts'
import { actionFixture } from './actions-fixture.ts'
import { observerRequest } from '../bus/driver.ts'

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

test('operator orders steer exactly one current specialist through the registered broker', async t => {
  const { run, trial, receipts, control, reply, evidence, release, finish } = await actionFixture(t)
  await run.execution.start()
  const [wp2, wp3] = trial.calls
  reply({ answer: 'Repeat the original check.', offered: { kind: 'steer', instructions: 'Rerun the original acceptance check' } })
  assert.match(String(await run.chat.send('Have WP2’s running worker rerun its original check')), /WP2 · T4 · worker · Guidance delivered/)
  assert.match(String(await run.chat.send('Tell the worker to rerun its check', { scope: 'WP3' })), /WP3 · T5 · worker · Guidance delivered/)
  assert.deepEqual(trial.steering.map(value => value.id), [wp2.runId, wp3.runId])
  assert.equal(control.confirms, 0)
  assert.deepEqual(evidence().context.attempts.map((a: { packageId: string }) => a.packageId), ['WP3'])
  const send = receipts.findLast(r => r.action === 'chat.send')!
  const nested = receipts.filter(r => r.parentId === send.requestId)
  assert.ok(['turn.context', 'turn.decide', 'turn.apply', 'turn.respond'].every(action => nested.some(r => r.action === action)))
  const applied = nested.find(r => r.action === 'turn.apply')!
  const steered = receipts.find(r => r.action === 'worker.steer' && r.parentId === applied.requestId)!
  assert.equal(steered.actor, 'operator')
  assert.equal(steered.target, 'run')
  assert.ok(receipts.some(r => r.action === 'worker.status' && r.parentId === steered.requestId))

  reply({ answer: 'Which work package?' })
  assert.match(String(await run.chat.send('Retry it')), /Which single target.*WP2.*WP3/)
  reply({ answer: 'No stop requested.' })
  assert.match(String(await run.chat.send('> Stop WP2\n\nWhat would you do?')), /No stop requested/)
  reply({ answer: 'Stop WP2.', offered: { kind: 'stop' } })
  assert.match(String(await run.chat.send('Stop WP2')), /Stop declined/)
  assert.equal(control.confirms, 1)
  assert.equal(trial.methods.filter(m => m === 'stop').length, 0)
  for (const bad of [{ packageId: 'WP3' }, { requestId: 'foreign' }, { command: 'touch unauthorized' }]) {
    reply({ answer: 'Invalid', offered: { kind: 'steer', instructions: 'Inspect the existing inputs', ...bad } })
    await assert.rejects(run.chat.send('Fix WP2'), /out-of-scope/)
  }
  reply({ answer: 'Guidance', offered: { kind: 'steer', instructions: 'Check existing inputs' } })
  await assert.rejects(run.chat.send('Fix WP2', { observer: true }), /out-of-scope/)
  await assert.rejects(observerRequest.run({ id: 'observer', signal: new AbortController().signal }, () =>
    run.chat.send('Fix WP2', { observer: false })), /out-of-scope/)
  assert.equal(trial.steering.length, 2)
  reply({ answer: 'Race', wait: true, offered: { kind: 'steer', instructions: 'Check existing inputs' } })
  const raced = assert.rejects(run.chat.send('Fix WP2 now'), /WP2 changed/)
  await t.waitFor(() => assert.match(evidence().message, /^Fix WP2 now$/))
  trial.observed = true
  await finish(wp2, { implemented: false, category: 'ambiguity', summary: 'A decision is required' })
  release()
  await raced
  assert.deepEqual(trial.steering.map(value => value.id), [wp2.runId, wp3.runId])
  trial.observed = false
  control.confirm = true
  reply({ answer: 'Stop WP3.', offered: { kind: 'stop' } })
  assert.match(String(await run.chat.send('Stop WP3')), /WP3.*Runner exit verified/)
  assert.equal(trial.methods.filter(m => m === 'stop').length, 1)
  assert.equal((await run.execution.inspect()).attempts.find(a => a.runId === wp3.runId)?.operatorStopped, true)
})

test('a non-permission finding can explain, retry, and independently reverify one idle package', async t => {
  const { run, trial, reply, evidence, finish } = await actionFixture(t)
  await run.execution.start()
  trial.observed = true
  const [unrelated, worker] = trial.calls
  const fail = { implemented: false, category: 'ambiguity', summary: 'The preferences fixture exited without a result' }
  await finish(worker, fail)
  reply({ answer: 'The preferences fixture exited without a result.' })
  const before = trial.methods.length
  assert.match(String(await run.chat.send('Why is WP3 blocked?', { scope: 'WP3' })), /fixture exited/)
  assert.match(evidence().context.attempts.at(-1).evidence, /preferences fixture/)
  assert.equal(trial.methods.length, before)
  reply({ answer: 'Retry the work.', offered: { kind: 'retry',
    instructions: 'Inspect the existing edits and preserve the original acceptance check.' } })
  assert.match(String(await run.chat.send('Can you fix WP3?', { scope: 'WP3' })), /WP3 · T5 · worker retry queued/)
  const retry = trial.calls.at(-1)!
  assert.equal(retry.cwd, worker.cwd)
  assert.match(retry.task, /Inspect the existing edits.*preserve the original acceptance check/)
  await finish(retry, fail)
  reply({ answer: 'Recheck.', offered: { kind: 'reverify' } })
  assert.match(String(await run.chat.send('Recheck the existing edits', { scope: 'WP3' })), /WP3 · T5 · independent verification queued/)
  assert.equal(trial.calls.at(-1)!.agent, 'debug')
  assert.match(trial.calls.at(-1)!.task, /Acceptance: Preferences persist/)
  assert.ok((await run.execution.inspect()).attempts.some(a => a.runId === unrelated.runId && a.state === 'running'))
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
