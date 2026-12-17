import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { stopAgents } from './cancel.ts'
import { object, type ParentBus } from './rpc.ts'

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
