import assert from 'node:assert/strict'
import { test } from 'node:test'
import { randomUUID } from 'node:crypto'
import type { Attempt } from './binding.ts'
import { observed, parseReport } from './native.ts'
import { call } from './rpc.ts'
import orchestrator from './index.ts'

const runId = randomUUID()
const requestId = randomUUID()
const toolCallId = `rpc-spawn-${requestId}`
const attempt: Attempt = { runId, requestId, packageId: 'WP1', task: 'T1', check: 'Saved', agent: 'debug', state: 'running' }
const report = { check: 'Saved', passed: true, evidence: 'save.test passed' }
const child = { agent: 'debug', success: true, output: JSON.stringify(report) }
const event = { runId, toolCallId, mode: 'single', success: true, state: 'complete', results: [child] }

test('native report must match the request, specialist, check and complete result', () => {
  assert.deepEqual(parseReport(attempt, event)?.verification, report)
  assert.equal(parseReport(attempt, { ...event, toolCallId: 'wrong' }), undefined)
  for (const change of [{ agent: 'worker' }, { outputPartial: true }, { output: 'passed' },
    { output: JSON.stringify({ ...report, check: 'Unrelated' }) }, { output: JSON.stringify({ ...report, passed: 'true' }) }]) {
    assert.equal(parseReport(attempt, { ...event, results: [{ ...child, ...change }] })?.success, false)
  }
})

test('a successful result cannot replace observed process proof for the correct runner', () => {
  const proof = { version: 1, runId, state: 'observed', runnerProcessInstanceId: randomUUID() }
  const status = (change: object) => ({ runId, toolCallId, lifecycleStatus: { processTerminal: { ...proof, ...change } } })
  assert.ok(observed(status({}), attempt))
  assert.ok(!observed(event, attempt))
  for (const patch of [{ state: 'pending' }, { state: 'unknown' }, { runId: randomUUID() }, { childIndex: 0 }]) {
    assert.ok(!observed(status(patch), attempt))
  }
})

test('snapshot identity is checked before accepting review evidence', () => {
  const review = { ...attempt, agent: 'security' as const, stage: 'security' as const, digest: 'current' }
  const result = (digest: string) => parseReport(review, { ...event, results: [{ ...child, agent: 'security', output: JSON.stringify({ ...report, complete: true, stage: 'security', digest }) }] })
  assert.equal(result('stale')?.success, false)
  assert.equal(result('current')?.review?.passed, true)
})

test('RPC flattens specialist restrictions and removes reply listeners on shutdown', async () => {
  const controller = new AbortController()
  let removed = false
  const options = { context: 'fresh', agentScope: 'user', maxOutput: { bytes: 12000, lines: 160 } }
  const pending = call({
    signal: controller.signal,
    on: () => () => { removed = true },
    emit: (_, message) => {
      assert.deepEqual((message as { params: unknown }).params, { agent: 'worker', ...options })
      controller.abort()
    },
  }, requestId, 'spawn', { agent: 'worker', options })
  await assert.rejects(pending, /session closed/)
  assert.ok(removed)
})

test('loading registers commands only; untrusted projects cannot launch', async () => {
  const commands = new Map<string, Parameters<Parameters<typeof orchestrator>[0]['registerCommand']>[1]>()
  let shutdown!: () => Promise<void>
  orchestrator({ events: { on: () => assert.fail(), emit: () => assert.fail() },
    registerCommand: (name, command) => commands.set(name, command), on: (_, fn) => { shutdown = fn } })
  assert.deepEqual([...commands.keys()], ['execute', 'execution'])
  const messages: string[] = []
  await commands.get('execute')!.handler('README.md', { hasUI: true, cwd: process.cwd(), isProjectTrusted: () => false,
    ui: { confirm: async () => assert.fail(), notify: s => messages.push(s) }, sessionManager: { getSessionId: () => 'trial' } })
  assert.match(messages[0], /trust/)
  await shutdown()
})
