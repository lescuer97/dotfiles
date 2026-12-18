import { createBroker, services } from './broker.ts'
import { verifyDependencies } from './dependencies.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { testCheckout } from './test-fixture.ts'
import { bindPlan, git, reviewPlan } from './binding.ts'
import { trialBus } from './trial-bus.ts'
import { ensureIntegration } from './integration.ts'
import { executionController } from './scheduler.ts'

test('retry preserves edits, archives failed checks, and requires resume and independent debug', {timeout: 90000}, async t => {
  const { temp: root, cwd } = testCheckout(t)
  git(cwd, 'switch', '--detach', 'HEAD')
  const source = {cwd, path: 'example.md'}
  writeFileSync(join(cwd, source.path), '## WP1 — Save\n- [ ] T1 — Save filters\n  - Done when: Filters persist\n')
  const plan = reviewPlan(source)
  const directory = join(root, 'state')
  await bindPlan(directory, source, plan.fingerprint)
  ensureIntegration(directory, source)
  const { bus, calls } = trialBus()
  const controller = executionController(bus, directory, source)
  const tree = await controller.provision('WP1', plan.head)
  const [first] = await controller.start()
  await assert.rejects(controller.retry('T1', true), /blocked task/)
  const file = join(tree.cwd, 'partial.txt')
  writeFileSync(file, 'work in progress')
  const failure = {runId: first, terminal: 'observed' as const, success: false, summary: 'missing worker receipt'}
  await controller.completed(failure)
  await controller.retry('T1', true)
  let checks = 0
  const reopened = executionController(bus, directory, source, undefined, undefined, undefined, async cwd => {
    assert.equal(cwd, tree.cwd)
    if (++checks === 1) throw Error('setup failed')
  })
  const pending = await reopened.inspect()
  assert.equal(pending.paused, true)
  assert.equal(pending.attempts[0].state, 'implemented')
  assert.equal(pending.retries?.[0].retired[0].evidence, failure.summary)
  assert.deepEqual(await reopened.completed(failure), [])
  assert.equal(calls.length, 1)
  await assert.rejects(reopened.resume(), /setup failed/)
  const afterFailure = await reopened.inspect()
  assert.equal(afterFailure.paused, true)
  assert.deepEqual(afterFailure.attempts.map(a => a.state), ['implemented'])
  assert.equal(calls.length, 1)
  const [debug] = await reopened.resume()
  assert.equal(checks, 2)
  assert.equal(calls[1].agent, 'debug')
  await reopened.completed({...failure, runId: debug, summary: 'check failed'})
  await reopened.retry('T1', false)
  assert.equal((await reopened.inspect()).attempts.length, 0)
  await reopened.resume()
  assert.equal(calls[2].agent, 'worker')
  assert.equal(calls[2].cwd, tree.cwd)
  assert.match(calls[2].task, /check failed/)
  assert.equal((calls[2] as { acceptance?: {level:string} }).acceptance?.level, 'none')
  assert.equal(readFileSync(file, 'utf8'), 'work in progress')
})

test('resume replays a proven early report through worker settlement exactly once', { timeout: 90000 }, async t => {
  const { temp, cwd } = testCheckout(t)
  git(cwd, 'switch', '--detach', 'HEAD')
  const source = { cwd, path: 'example.md' }
  writeFileSync(join(cwd, source.path), '## WP1 — Search\n- [ ] T1 — Save filters\n  - Done when: Filters persist\n')
  const plan = reviewPlan(source)
  const directory = join(temp, 'state')
  await bindPlan(directory, source, plan.fingerprint)
  ensureIntegration(directory, source)
  const trial = trialBus()
  const controller = executionController(trial.bus, directory, source)
  await controller.provision('WP1', plan.head)
  const [runId] = await controller.start()
  const { toolCallId } = trial.calls[0]
  assert.equal(await controller.native(runId, { runId, toolCallId, mode: 'single', success: true, state: 'complete',
    results: [{ agent: 'worker', success: true, output: JSON.stringify({ implemented: true, summary: 'ready' }) }] }), false)
  const reopened = executionController(trial.bus, directory, source)
  const { broker } = createBroker('recovery', async () => cwd)
  t.after(() => broker.stop())
  const register = services(broker, () => true)
  reopened.connectSettlement(register('worker', { settle: reopened.settle, reconcile: reopened.reconcile }),
    register('dependencies', { verify: verifyDependencies }))
  await broker.start()
  const calls = t.mock.method(broker, 'call')
  trial.ambiguous = true
  trial.observed = true
  await assert.rejects(reopened.resume(), /Unconfirmed runner/)
  const pending = await reopened.inspect()
  assert.equal(pending.paused, true)
  assert.equal(pending.attempts[0].report?.summary, 'ready')
  assert.equal(trial.calls.length, 1)
  trial.ambiguous = false
  await reopened.resume()
  trial.observed = false
  await reopened.resume()
  assert.deepEqual(trial.calls.map(c => c.agent), ['worker', 'debug'])
  assert.deepEqual(calls.mock.calls.map(c => c.arguments[0]).sort(), [
    'worker.reconcile', 'worker.reconcile', 'worker.reconcile', 'worker.settle',
  ])
})
