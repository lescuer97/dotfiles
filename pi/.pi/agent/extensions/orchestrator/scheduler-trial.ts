import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Source, Workspace } from './binding.ts'
import { trialBus } from './trial-bus.ts'
import { executionController, inspectExecution, pause, resume, schedule, settle } from './scheduler.ts'

// Real worktrees and SQLite, simulated parent RPC and observed close events.
export async function exerciseScheduler(directory: string, source: Source, trees: Workspace[]) {
  const trial = trialBus()
  const { bus, calls, listeners } = trial
  const tick = () => schedule(bus, directory, source)
  const finish = (runId: string, check?: string, passed = true) => settle(directory, {
    runId, terminal: 'observed', success: true, summary: 'done',
    verification: check ? { check, passed, evidence: passed ? 'fixture passed' : 'fixture failed' } : undefined,
  })
  const controller = executionController(bus, directory, source)
  const [first, second] = await controller.start()
  assert.deepEqual(calls.map(c => [c.agent, c.cwd]), [['worker', trees[0].cwd], ['worker', trees[1].cwd]])
  assert.deepEqual(await tick(), [])
  const event = { runId: first, terminal: 'observed' as const, success: true, summary: 'implemented' }
  const [[verify], duplicate] = await Promise.all([controller.completed(event), controller.completed(event)])
  assert.deepEqual(duplicate, [])
  assert.equal(calls[2].agent, 'debug')
  assert.match(calls[2].task, /Filters persist/)
  const { toolCallId } = calls[1]
  assert.equal(await controller.native(second, { runId: second, toolCallId, mode: 'single', success: true, state: 'complete',
    results: [{ agent: 'worker', success: true, output: JSON.stringify({ implemented: true, summary: 'ready' }) }] }), false)
  assert.equal(calls.length, 3, 'pending exit proof holds the writer slot')
  trial.observed = true
  const reopened = executionController(bus, directory, source)
  assert.ok(await reopened.native(second), 'uses the persisted report on runner exit')
  const verifySecond = (await reopened.inspect()).attempts.at(-1)!.runId!
  await finish(verifySecond, 'It disappears', false)
  await finish(verify, 'Filters persist')
  await pause(directory)
  assert.deepEqual(await tick(), [])
  trial.loseReply = true
  await assert.rejects(resume(bus, directory, source), /lost acknowledgement/)
  assert.match(calls[4].task, /^T2 /)
  assert.equal(calls[4].cwd, trees[0].cwd)
  writeFileSync(join(calls[4].cwd, 'partial.txt'), 'preserve')
  assert.deepEqual(await tick(), [])
  trial.loseReply = false
  trial.ambiguous = true
  await assert.rejects(resume(bus, directory, source), /manual reconciliation/)
  assert.equal((await inspectExecution(directory)).paused, true)
  trial.ambiguous = false
  const [third] = await resume(bus, directory, source)
  assert.equal(calls.length, 6)
  assert.equal(calls[5].cwd, trees[2].cwd)
  assert.equal(readFileSync(join(trees[0].cwd, 'partial.txt'), 'utf8'), 'preserve')
  await finish(third)
  const [verifyThird] = await tick()
  await finish(verifyThird)
  const { attempts } = await inspectExecution(directory)
  assert.deepEqual(attempts.map(a => a.state), ['implemented', 'implemented', 'verified', 'blocked', 'running', 'implemented', 'blocked'])
  assert.equal(attempts[3].evidence, 'fixture failed')
  assert.match(attempts[6].evidence!, /Missing/)
  assert.deepEqual(await tick(), [])
  assert.equal(listeners.size, 0)
}
