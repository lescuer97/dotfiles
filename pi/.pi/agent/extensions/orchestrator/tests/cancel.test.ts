import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { bindPlan, reviewPlan } from '../plans/binding.ts'
import { commandContext } from '../bus/broker.ts'
import { ensureIntegration } from '../workspace/integration.ts'
import { projectAt, projectFrom } from '../plans/project.ts'
import { retire } from '../review/retire.ts'
import { testCheckout } from './test-fixture.ts'
import { trialBus, trialController } from './trial-bus.ts'
import { stopAgents } from '../execution/cancel.ts'
import { object, type ParentBus } from '../bus/rpc.ts'

function fixture() {
  const runId = randomUUID()
  const requestId = randomUUID()
  const attempt = { requestId, runId, task: 'T1', packageId: 'WP1', agent: 'worker' as const, check: '', state: 'running' as const }
  const state: Parameters<typeof stopAgents>[1] = {
    corrections: [], retries: [], paused: true, attempts: [attempt], reviews: [], milestones: [], workspaces: [],
  }
  const status = { runId, toolCallId: 'rpc-spawn-' + requestId, lifecycleStatus: {} }
  const terminal = () => {
    status.lifecycleStatus = { processTerminal: { version: 1, runId, state: 'observed', runnerProcessInstanceId: 'process' } }
  }
  const calls: unknown[] = []
  let reply!: (value: unknown) => void
  const bus: ParentBus = {
    on(_, cb) { reply = cb; return () => {} },
    emit(_, value) {
      const { method, requestId, params } = object(value)
      calls.push([method, object(params).id])
      if (method === 'stop') terminal()
      reply({ version: 1, requestId, success: true, data: method === 'stop' ?
        { runId, state: 'stopping' } : { details: status } })
    },
  }
  return { bus, state, calls, status, runId, terminal }
}

test('stop resolves the exact spawn alias, checks process exit and safely retries', async () => {
  const { bus, state, calls, status, runId } = fixture()
  state.attempts[0].state = 'uncertain'
  delete state.attempts[0].runId
  await stopAgents(bus, state)
  await stopAgents(bus, state)
  assert.deepEqual(calls, [['status', status.toolCallId], ['stop', runId], ['status', runId], ['status', status.toolCallId]])
})

test('paused blocked plans need no stop and ambiguous live identities cannot be cancelled', async () => {
  const { bus, state, calls, status } = fixture()
  state.attempts[0].state = 'blocked'
  await stopAgents(bus, state)
  assert.deepEqual(calls, [])
  state.attempts[0].state = 'running'
  status.runId = randomUUID()
  await assert.rejects(stopAgents(bus, state), /identify/)
  assert.equal(calls.length, 1)
  state.paused = false
  await assert.rejects(stopAgents(bus, state), /Pause/)
})

test('unattached retirement requires the live lease, confirmed revision and exact runner exit', async t => {
  const { temp, cwd } = testCheckout(t)
  const project = projectFrom({ ...projectAt(cwd).paths, directory: join(temp, 'runs') })
  const source = { cwd, path: join(cwd, 'plan.md') }
  const markdown = '# Original\n## WP1 — Search\n- [ ] T1 — Find records\n  - Done when: visible\n'
  writeFileSync(source.path, markdown)
  project.save(source)
  const key = project.location(source)
  const plan = reviewPlan(source)
  await bindPlan(key, source, plan.fingerprint)
  ensureIntegration(key, source)
  const trial = trialBus()
  const controller = trialController(trial.bus, key, source)
  const tree = await controller.provision('WP1', plan.head)
  await controller.start()
  const dirty = join(tree.cwd, 'unfinished')
  writeFileSync(dirty, 'keep')
  const replacement = markdown.replace('Original', 'Replacement')
  writeFileSync(source.path, replacement)
  await assert.rejects(bindPlan(key, source, reviewPlan(source).fingerprint), /reconcile/)
  const requestId = randomUUID()
  const cancel = (owns = () => true) =>
    commandContext.run({ actor: 'operator', target: key, action: 'project.retire', requestId },
      () => retire(key, source, trial.bus, undefined, false, replacement, owns))
  writeFileSync(source.path, markdown)
  await assert.rejects(cancel(), /README changed/)
  writeFileSync(source.path, replacement)
  const file = join(key, 'source.json')
  writeFileSync(file, JSON.stringify({source:{cwd, path:'other'}}))
  await assert.rejects(cancel(), /registration changed/)
  project.save(source)
  trial.ambiguous = true
  await assert.rejects(cancel(), /identify/)
  trial.ambiguous = false
  trial.methods.length = 0
  await assert.rejects(cancel(() => !trial.methods.includes('status')), /Coordinator changed/)
  assert.deepEqual(trial.methods, ['status'])
  assert.deepEqual(project.registered(), [source])
  assert.equal(existsSync(join(key, 'cancelled.json')), false)
  const result = await cancel()
  assert.equal(trial.methods.filter(method => method === 'stop').length, 1)
  assert.ok(result.kept.includes(tree.cwd))
  assert.equal(readFileSync(dirty, 'utf8'), 'keep')
  assert.equal(JSON.parse(readFileSync(join(key, 'cancelled.json'), 'utf8')).requestId, requestId)
  assert.deepEqual(project.registered(), [])
  assert.notEqual(project.location(source), key)
})
