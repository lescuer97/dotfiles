import { createBroker, services } from '../bus/broker.ts'
import { verifyDependencies } from '../execution/dependencies.ts'
import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { boundTestPlan } from './test-fixture.ts'
import { nativeReport, trialBus, trialController } from './trial-bus.ts'
import { actionFixture } from './actions-fixture.ts'
import { history } from '../coordinator/chat.ts'
import { attention } from '../ui/attention.ts'
import { SetupRequired } from '../workspace/environment.ts'

async function checkExport(t: TestContext, limit?: number) {
  const fixture = await actionFixture(t, limit)
  await fixture.finish(await fixture.startObserved(), { implemented: true, summary: 'Export implemented' })
  return { ...fixture, debug: fixture.trial.calls.at(-1)! }
}

const missingFixture = { check: 'Exports persist', passed: false, category: 'permission', need: 'dependencies',
  evidence: "Cannot find module 'export-fixture'" }
const fixtureLock = '{"packages":{"node_modules/export-fixture":{"version":"1.0.0"}}}'

test('retry preserves edits, archives failed checks, and requires resume and independent debug', {timeout: 90000}, async t => {
  const { directory, source, plan } = await boundTestPlan(t,
    '## WP1 — Save\n- [ ] T1 — Save filters\n  - Done when: Filters persist\n', { detached: true, stateDirectory: 'state' })
  const { bus, calls } = trialBus()
  const controller = trialController(bus, directory, source)
  const tree = await controller.provision('WP1', plan.head)
  const [first] = await controller.start()
  await assert.rejects(controller.retry('T1', true), /blocked task/)
  const file = join(tree.cwd, 'partial.txt')
  writeFileSync(file, 'work in progress')
  const failure = {runId: first, terminal: 'observed' as const, success: false, summary: 'missing worker receipt'}
  await controller.completed(failure)
  await controller.retry('T1', true)
  let checks = 0
  const reopened = trialController(bus, directory, source, {
    async prepareEnvironment(cwd) {
      assert.equal(cwd, tree.cwd)
      if (++checks === 1) throw Error('setup failed')
    },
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
  const { cwd, directory, source, plan } = await boundTestPlan(t,
    '## WP1 — Search\n- [ ] T1 — Save filters\n  - Done when: Filters persist\n', { detached: true, stateDirectory: 'state' })
  const trial = trialBus()
  const controller = trialController(trial.bus, directory, source)
  await controller.provision('WP1', plan.head)
  const [runId] = await controller.start()
  const { toolCallId } = trial.calls[0]
  assert.equal(await controller.native(runId,
    nativeReport({ runId, toolCallId, agent: 'worker' }, { implemented: true, summary: 'ready' })), false)
  const reopened = trialController(trial.bus, directory, source)
  const { broker } = createBroker('recovery', async () => cwd)
  t.after(() => broker.stop())
  const register = services(broker, () => true)
  reopened.connectSettlement(register('worker', { settle: reopened.settle, reconcile: reopened.reconcile, status: reopened.status }),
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
    'worker.status', 'worker.status', 'worker.status',
  ])
})

test('resume treats a completed orphan with empty status results as a missing report', async t => {
  const { directory, source, plan } = await boundTestPlan(t,
    '## WP1 — Search\n- [ ] T1 — Save filters\n  - Done when: Filters persist\n', { detached: true, stateDirectory: 'state' })
  const trial = trialBus()
  const controller = trialController(trial.bus, directory, source)
  await controller.provision('WP1', plan.head)
  await controller.start()
  trial.observed = true
  const [worker] = trial.calls
  assert.equal(await controller.native(worker.runId, nativeReport(worker, { implemented: true, summary: 'ready' })), true)
  const [, debug] = trial.calls
  trial.statusMetadata = { mode: 'single', results: [], state: 'complete' }

  const reopened = trialController(trial.bus, directory, source)
  await reopened.resume()
  const { attempts, retries } = await reopened.inspect()
  const retired = retries.flatMap(r => r.retired).find(a => a.runId === debug.runId)
  assert.equal(retired?.reportIssue, true)
  assert.match(retired?.evidence ?? '', /JSON report was missing/)
  assert.ok(!attempts.some(a => a.state === 'verified'))
  assert.deepEqual(trial.calls.map(c => c.agent), ['worker', 'debug', 'debug'])
  assert.notEqual(trial.calls[2].runId, debug.runId)
  assert.match(trial.calls[2].task, /Acceptance: Filters persist/)
})

test('native events triage a proven debug setup blocker once, then verify the unchanged check', async t => {
  const { run, attach, trial, receipts, report, directory, debug } = await checkExport(t)
  assert.equal(debug.agent, 'debug')
  writeFileSync(join(debug.cwd, 'package.json'), '{"dependencies":{"export-fixture":"1.0.0"}}')
  writeFileSync(join(debug.cwd, 'package-lock.json'), fixtureLock)
  writeFileSync(join(debug.cwd, '.gitignore'), 'node_modules/\n')
  const body = { ...missingFixture, evidence: 'Existing local check failed: ' + missingFixture.evidence }
  const event = report(debug, body)
  trial.observed = false
  const onReport = trial.listeners.get('subagent:async-complete')!
  const onTerminal = trial.listeners.get('subagent:process-terminal')!
  onReport({ ...event, toolCallId: 'foreign' })
  onReport(event)
  await t.waitFor(async () => assert.equal((await run.execution.inspect()).attempts.find(a => a.runId === debug.runId)?.report?.summary, body.evidence))
  assert.equal(trial.calls.length, 3)
  trial.observed = true
  trial.ambiguous = true
  assert.equal(await run.worker.native(debug.runId), false)
  assert.equal(trial.calls.length, 3)
  trial.ambiguous = false
  receipts.length = 0
  run.broker.localBus.on('command.receipt', () => { throw Error('diagnostic failure') })
  run.broker.localBus.on('recovery.result', () => { throw Error('refresh failure') })
  onTerminal({ runId: debug.runId })
  onTerminal({ runId: debug.runId })
  onReport(event)
  await t.waitFor(() => assert.equal(trial.calls.length, 4))
  const setup = trial.calls.at(-1)!
  assert.equal(setup.agent, 'worker')
  assert.equal(setup.cwd, debug.cwd)
  assert.match(setup.task, /Install only existing locked project prerequisites/)
  assert.match(setup.task, /Acceptance: Exports persist/)
  const before = await run.execution.inspect()
  const original = before.corrections[0].retired.find(a => a.runId === debug.runId)!
  assert.equal(original.exit?.process, 'native')
  assert.equal(before.attempts.find(a => a.runId === setup.runId)?.recoveryOf?.requestId, original.requestId)
  assert.ok(before.attempts.some(a => a.packageId === 'WP3' && a.state === 'running'))
  assert.ok(!before.attempts.some(a => a.task === 'T4' && a.state === 'verified'))
  const settled = receipts.find(r => r.action === 'worker.settle')!
  const dispatched = receipts.find(r => r.action === 'scheduler.dispatch')!
  const triage = receipts.find(r => r.action === 'recovery.triage')!
  assert.ok(settled.parentId && settled.parentId === dispatched.parentId)
  assert.ok(receipts.some(r => r.action === 'worker.status' && r.parentId === settled.parentId))
  assert.equal(triage.parentId, dispatched.requestId)
  assert.ok(receipts.some(r => r.action === 'review.correctAutomatic' && r.parentId === triage.requestId))
  assert.ok(receipts.some(r => r.action === 'recovery.apply' && r.parentId === triage.requestId))
  assert.match(history(directory).join('\n'), /WP2 · T4 · debug · queued.*locked local setup/)

  await run.close()
  const reopened = await attach()
  t.after(() => reopened.close())
  assert.equal((await reopened.execution.inspect()).paused, true)
  await reopened.execution.resume()
  assert.equal(await reopened.worker.native(debug.runId, event), false)
  assert.equal(trial.calls.length, 4)
  const module = join(debug.cwd, 'node_modules', 'export-fixture')
  mkdirSync(module, { recursive: true })
  writeFileSync(join(module, 'package.json'), '{"name":"export-fixture","version":"1.0.0"}')
  assert.ok(await reopened.worker.native(setup.runId, report(setup, { implemented: true, summary: 'Local input resolves' })))
  const recheck = trial.calls.at(-1)!
  assert.equal(recheck.agent, 'debug')
  assert.equal(recheck.cwd, debug.cwd)
  assert.match(recheck.task, /Acceptance: Exports persist/)
  assert.ok(!(await reopened.execution.inspect()).attempts.some(a => a.task === 'T4' && a.state === 'verified'))
  assert.ok(await reopened.worker.native(recheck.runId, report(recheck, {
    check: 'Exports persist', passed: true, evidence: 'Full original fixture check passed',
  })))
  assert.equal((await reopened.execution.inspect()).attempts.find(a => a.runId === recheck.runId)?.state, 'verified')
  assert.match(history(directory).join('\n'), /WP2 · T4 · debug · verified.*Full original fixture check passed/)
  assert.equal(trial.calls.length, 6)
  assert.match(trial.calls.at(-1)!.task, /Stage: simplify;/)
  assert.deepEqual((await reopened.execution.inspect()).milestones, [])
})

test('denied acquisition leaves specific attention and does not hold a separate eligible package', async t => {
  const { run, trial, finish, directory, reply, evidence, debug } = await checkExport(t, 1)
  writeFileSync(join(debug.cwd, 'package.json'), '{}')
  writeFileSync(join(debug.cwd, 'package-lock.json'), '{}')
  await finish(debug, { ...missingFixture, evidence: missingFixture.evidence + '; acquisition denied by project policy' })
  assert.equal(trial.calls.length, 3)
  assert.match(trial.calls[2].task, /Preferences persist/)
  const state = await run.execution.inspect()
  assert.equal(state.paused, false)
  const finding = attention(directory, 'Plan', run.plan, state).find(r => r.action === 'resolve WP2')!
  assert.match(finding.details.join('\n'), /T4 · debug.*acquisition denied.*\nRecovery deferred/s)
  assert.match(history(directory).join('\n'), /WP2 · T4 · debug · deferred/)
  reply({ answer: 'The exact export check could not load its dependency.' })
  const before = trial.methods.length
  assert.match(String(await run.chat.send('Why is WP2 blocked?', { scope: 'WP2' })), /could not load/)
  assert.match(evidence().context.attempts.at(-1).evidence, /acquisition denied/)
  assert.equal(trial.methods.length, before)
})

test('transient retries and compatible corrections share one durable recovery budget', async t => {
  const { run, attach, trial, finish, report } = await checkExport(t)
  const failure = (category: string, evidence: string) => ({ check: 'Exports persist', passed: false, category, evidence })
  const runCheck = async (category: string, evidence: string) => {
    const debug = trial.calls.at(-1)!
    assert.equal(debug.agent, 'debug')
    assert.match(debug.task, /Acceptance: Exports persist/)
    await finish(debug, failure(category, evidence))
  }
  await runCheck('infrastructure', 'Existing export check hit EAGAIN')
  await t.waitFor(() => assert.equal(trial.calls.length, 4), { timeout: 5000 })
  await runCheck('changes-requested', 'Export check found that the original values do not persist')
  assert.equal(trial.calls.at(-1)!.agent, 'worker')
  await finish(trial.calls.at(-1)!, { implemented: true, summary: 'Preserved values' })
  await runCheck('infrastructure', 'Export check temporarily hit EBUSY')
  await t.waitFor(() => assert.equal(trial.calls.length, 7), { timeout: 5000 })
  const recheck = trial.calls.at(-1)!
  assert.equal(recheck.agent, 'debug')
  assert.equal((await run.execution.inspect()).corrections.length, 3)
  await run.close()
  const reopened = await attach()
  t.after(() => reopened.close())
  await reopened.execution.resume()
  const count = trial.calls.length
  const event = report(recheck, failure('infrastructure', 'The original process hit ETXTBSY'))
  assert.equal(await reopened.worker.native(recheck.runId, event), true)
  assert.equal(await reopened.worker.native(recheck.runId, event), false)
  assert.equal(trial.calls.length, count)
  const state = await reopened.execution.inspect()
  assert.equal(state.corrections.length, 3)
  assert.match(state.attempts.find(a => a.runId === recheck.runId)!.recovery!.detail, /limit reached/)
  assert.ok(state.attempts.some(a => a.packageId === 'WP3' && a.state === 'running'))
})

test('a setup report cannot substitute for the actual locked input or a clean setup-only boundary', async t => {
  for (const edit of [false, true]) await t.test(edit ? 'repository changed' : 'locked input still absent', async t => {
    const { run, trial, finish, debug } = await checkExport(t, 1)
    writeFileSync(join(debug.cwd, 'package.json'), '{}')
    writeFileSync(join(debug.cwd, 'package-lock.json'), fixtureLock)
    await finish(debug, missingFixture)
    const setup = trial.calls.at(-1)!
    assert.equal(setup.agent, 'worker')
    assert.match(setup.task, /Install only existing locked project prerequisites/)
    if (edit) writeFileSync(join(debug.cwd, 'not-a-deliverable'), 'unapproved\n')
    await finish(setup, { implemented: true, summary: 'Setup completed' })
    const state = await run.execution.inspect()
    const blocked = state.attempts.find(a => a.runId === setup.runId)!
    assert.equal(blocked.state, 'blocked')
    assert.match(blocked.evidence!, edit ? /changed repository files/ : /did not produce the actual locked dependency/)
    assert.match(trial.calls.at(-1)!.task, /Preferences persist/)
    assert.equal(state.paused, false)
  })
})

test('a rejected settlement service cannot be bypassed to dispatch recovery', async t => {
  const { run, trial, report, debug } = await checkExport(t)
  const event = report(debug, { check: 'Exports persist', passed: false, category: 'infrastructure', evidence: 'EAGAIN in local check' })
  const call = run.broker.call.bind(run.broker)
  const mock = t.mock.method(run.broker, 'call', ((action: string, params?: object) =>
    action === 'worker.settle' ? Promise.reject(Error('Settlement unavailable')) : call(action, params)) as typeof call)
  await assert.rejects(run.worker.native(debug.runId, event), /Settlement unavailable/)
  const state = await run.execution.inspect()
  assert.equal(state.attempts.find(a => a.runId === debug.runId)?.report?.summary, 'EAGAIN in local check')
  assert.equal(state.corrections.length, 0)
  assert.equal(trial.calls.length, 3)
  mock.mock.restore()
  assert.equal(await run.worker.native(debug.runId), true)
  await t.waitFor(() => assert.equal(trial.calls.length, 4), { timeout: 5000 })
})

test('setup approval gates recovery without pausing another package', async t => {
  const { run, trial, finish, directory, debug } = await checkExport(t, 1)
  writeFileSync(join(debug.cwd, 'package.json'), '{}')
  writeFileSync(join(debug.cwd, 'package-lock.json'), fixtureLock)
  const call = run.broker.call.bind(run.broker)
  const required = new SetupRequired('fixture')
  const mock = t.mock.method(run.broker, 'call', ((action: string, params?: object) =>
    action === 'workspace.install' ? Promise.reject(required) : call(action, params)) as typeof call)
  await finish(debug, missingFixture)
  mock.mock.restore()
  const state = await run.execution.inspect()
  assert.equal(state.workspaces.find(w => w.packageId === 'WP2')?.pendingSetup, required.token)
  assert.match(trial.calls.at(-1)!.task, /Preferences persist/)
  assert.equal(trial.calls.length, 3)
  assert.equal(state.paused, false)
  assert.match(history(directory).join('\n'), /WP2 · T4 · debug · deferred.*Review workspace setup/)
  assert.ok(attention(directory, 'Plan', run.plan, state).some(r => r.action?.startsWith('setup WP2') &&
    r.details.includes('T4 · debug')))
})

test('failed recovery preparation still offers the granted slot to another package', async t => {
  const { run, trial, finish, debug } = await checkExport(t, 1)
  writeFileSync(join(debug.cwd, 'package.json'), '{}')
  writeFileSync(join(debug.cwd, 'package-lock.json'), fixtureLock)
  const call = run.broker.call.bind(run.broker)
  const mock = t.mock.method(run.broker, 'call', ((action: string, params?: object) =>
    action === 'workspace.install' ? Promise.reject(Error('setup failed')) : call(action, params)) as typeof call)
  await finish(debug, missingFixture)
  mock.mock.restore()
  const state = await run.execution.inspect()
  const failed = state.attempts.find(a => a.packageId === 'WP2' && a.recoveryOf?.mode === 'setup')
  assert.equal(failed?.state, 'blocked')
  assert.equal(failed.recovery?.status, 'failed')
  assert.equal(failed.runId, undefined)
  assert.equal(state.paused, false)
  assert.equal(trial.calls.length, 3)
  assert.match(trial.calls.at(-1)!.task, /Preferences persist/)
})
