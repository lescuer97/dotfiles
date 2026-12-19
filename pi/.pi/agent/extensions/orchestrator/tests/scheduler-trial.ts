import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Source, Workspace } from '../plans/binding.ts'
import { trialBus, trialController } from './trial-bus.ts'
import { settle } from '../execution/settlement.ts'

// Real worktrees and SQLite, simulated parent RPC and observed close events.
export async function exerciseScheduler(directory: string, source: Source, trees: Workspace[]) {
  const trial = trialBus()
  const { bus, calls, listeners } = trial
  const finish = (runId: string, check?: string, passed = true) => settle(directory, {
    runId, terminal: 'observed', success: true, summary: 'done',
    verification: check ? { check, passed, evidence: passed ? 'fixture passed' : 'fixture failed' } : undefined,
  })
  const controller = trialController(bus, directory, source)
  trial.full = true
  assert.deepEqual(await controller.start(), [])
  assert.deepEqual((await controller.inspect()).attempts, [])
  trial.full = false
  await controller.pause()
  const [first, second] = await controller.resume()
  assert.deepEqual(calls.map(c => [c.agent, c.cwd]), [['worker', trees[0].cwd], ['worker', trees[1].cwd]])
  assert.deepEqual(await controller.start(), [])
  const event = { runId: first, terminal: 'observed' as const, success: true, summary: 'implemented' }
  const [[verify], duplicate] = await Promise.all([controller.completed(event), controller.completed(event)])
  assert.deepEqual(duplicate, [])
  assert.match(calls[0].task, /authorized to install required project dependencies/)
  assert.doesNotMatch(calls[0].task, /publication, installation/)
  assert.equal(calls[2].agent, 'debug')
  assert.match(calls[2].task, /publication, installation/)
  assert.doesNotMatch(calls[2].task, /authorized to install/)
  assert.match(calls[2].task, /Filters persist/)
  const { toolCallId } = calls[1]
  assert.equal(await controller.native(second, { runId: second, toolCallId, mode: 'single', success: true, state: 'complete',
    results: [{ agent: 'worker', success: true, output: JSON.stringify({ implemented: true, summary: 'ready' }) }] }), false)
  assert.equal(calls.length, 3, 'pending exit proof holds the writer slot')
  trial.observed = true
  const reopened = trialController(bus, directory, source)
  assert.deepEqual(await reopened.start(), [])
  assert.ok(await reopened.native(second), 'uses the persisted report on runner exit')
  const verifySecond = (await reopened.inspect()).attempts.at(-1)!.runId!
  await finish(verifySecond, 'It disappears', false)
  await finish(verify, 'Filters persist')
  await reopened.pause()
  assert.deepEqual(await controller.start(), [])
  trial.loseReply = true
  await assert.rejects(reopened.resume(), /lost acknowledgement/)
  assert.match((await controller.inspect()).attempts.at(-1)!.evidence!, /lost acknowledgement/)
  assert.match(calls[4].task, /^T2 /m)
  assert.equal(calls[4].cwd, trees[0].cwd)
  writeFileSync(join(calls[4].cwd, 'partial.txt'), 'preserve')
  assert.deepEqual(await controller.start(), [])
  trial.loseReply = false
  trial.ambiguous = true
  await assert.rejects(reopened.resume(), /manual reconciliation/)
  assert.equal((await reopened.inspect()).paused, true)
  trial.ambiguous = false
  const recovered = trialController(bus, directory, source)
  const [third] = await recovered.resume()
  assert.equal((await recovered.inspect()).attempts.find(a => a.task === 'T2')?.runId, calls[4].runId)
  assert.equal(calls.filter(c => /^T2 /m.test(c.task)).length, 1)
  assert.equal(calls.length, 6)
  assert.equal(calls[5].cwd, trees[2].cwd)
  assert.equal(readFileSync(join(trees[0].cwd, 'partial.txt'), 'utf8'), 'preserve')
  await finish(third)
  const [verifyThird] = await recovered.start()
  await finish(verifyThird)
  const { attempts } = await recovered.inspect()
  assert.deepEqual(attempts.map(a => a.state), ['implemented', 'implemented', 'verified', 'blocked', 'running', 'implemented', 'blocked'])
  assert.equal(attempts[3].evidence, 'fixture failed')
  assert.match(attempts[6].evidence!, /Missing/)
  assert.deepEqual(await controller.start(), [])
  assert.equal(listeners.size, 0)
}
