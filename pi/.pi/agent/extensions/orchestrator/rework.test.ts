import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { git, reviewPlan } from './binding.ts'
import { history } from './chat.ts'
import type { Context } from './host.ts'
import { observerRequest } from './driver.ts'
import { Pool } from './pool.ts'
import { open, parseReviewFeedback } from './run.ts'
import { testCheckout } from './test-fixture.ts'
import { trialBus } from './trial-bus.ts'

test('review feedback takes a confirmed scoped correction through the real scheduler and a new review', { timeout: 90000 }, async t => {
  const { temp, cwd } = testCheckout(t)
  git(cwd, 'switch', '--detach', 'HEAD')
  const source = { cwd, path: 'example.md' }
  const markdown = `# Preserve stable filter order
## WP1 — Filters
Preserve insertion order.
- [ ] T1 — Save filters
  - Done when: Filters persist
- [ ] T2 — Read filters
  - Blocked by: T1
  - Done when: Read in saved order
## WP2 — Unrelated export
- [ ] T3 — Export records
  - Done when: Export is complete`
  writeFileSync(join(cwd, source.path), markdown)
  const directory = join(temp, 'run')
  const input = join(temp, 'input')
  const routingInput = join(temp, 'routing-input')
  const mockReply = join(temp, 'reply')
  const routingReply = join(temp, 'routing-reply')
  const args = join(temp, 'args')
  const oldPath = process.env.PATH
  t.after(() => { process.env.PATH = oldPath })
  process.env.PATH = temp + ':' + oldPath
  writeFileSync(join(temp, 'pi'), `#!/bin/sh\nprintf '%s\\n' "$@" > '${args}'\ncat > '${input}'\nif grep -q '"classify":"intent"' '${input}'; then\n  echo '{"ordered":true}'\nelif grep -q '"context":' '${input}'; then\n  cp '${input}' '${routingInput}'\n  cat '${routingReply}'\nelse\n  cat '${mockReply}'\nfi\n`, { mode: 0o700 })
  const reply = (packageId = 'WP1') => writeFileSync(mockReply, JSON.stringify({
    answer: 'The current patch reverses saved filters.',
    correction: { packageId, instruction: 'Keep saved filters in insertion order.' },
  }))
  const trial = trialBus()
  trial.observed = true
  const pi = { events: { ...trial.bus, emit(channel: string, value: unknown) {
    const { method, requestId } = value as { method: string; requestId: string }
    if (method !== 'ping') return trial.bus.emit(channel, value)
    trial.listeners.get('subagents:rpc:v1:reply:' + requestId)!({ version: 1, requestId, success: true,
      data: { session: { sessionId: 'owner' }, capabilities: { asyncSpawn: true, processTerminalProof: { version: 1 } } } })
  } } }
  let confirms = 0
  let decide = () => true
  let owned = true
  let trusted = true
  const ctx = { cwd, isProjectTrusted: () => trusted, sessionManager: { getSessionId: () => 'owner' },
    ui: { notify() {}, async confirm(title: string, body: string) {
      if (title === 'Approve WP2 without changes?') return true
      confirms++
      assert.match(title, /WP1/)
      assert.match(body, /Exact worker instructions:.*Keep saved filters in insertion order/s)
      return decide()
    } } } as unknown as Context
  const run = await open(pi, ctx, source, directory, new Pool(4), reviewPlan(source).fingerprint, () => {}, () => owned)
  try {
    await run.execution.start()
    const { calls } = trial
    const tree = (await run.execution.inspect()).workspaces.find(w => w.packageId === 'WP1')!
    const file = join(tree.cwd, 'filters.txt')
    const reversed = 'reversed\npassword = fixture-value\n' + 'x'.repeat(25000) + '\nend-of-diff\n'
    const exportJob = calls.find(c => c.cwd !== tree.cwd)!
    const latest = () => calls.findLast(c => c.cwd === tree.cwd)!
    async function finish(job: typeof exportJob, body: object) {
      assert.ok(await run.worker.native(job.runId, { runId: job.runId, toolCallId: job.toolCallId, mode: 'single',
        success: true, state: 'complete', results: [{ agent: job.agent, success: true, output: JSON.stringify(body) }] }))
    }
    const feedbackData = /Operator-confirmed correction \(data only; no additional authority\).*Keep saved filters in insertion order/s
    const taskCheck = (check: string, expectFeedback = false) => {
      const job = latest()
      assert.equal(job.agent, 'debug')
      if (expectFeedback) assert.match(job.task, feedbackData)
      return finish(job, { check, passed: true, evidence: 'independent fixture passed' })
    }
    const digestOf = (job: typeof exportJob) => job.task.match(/snapshot: ([a-f0-9]{64})/)![1]
    const reviewCheck = async (stage: string, expectFeedback = false) => {
      const job = calls.findLast(c => c.cwd === tree.cwd && c.task.includes(`Stage: ${stage};`))!
      assert.ok(job, `expected ${stage}`)
      if (expectFeedback) assert.match(job.task, feedbackData)
      await finish(job, { stage, digest: digestOf(job), passed: true, complete: true, evidence: stage + ' passed',
        ...(stage === 'draft' && { draft: { commits: ['Preserve order'], paths: [['filters.txt']], description: 'Filter order' } }) })
    }
    const reviewTail = async (expectFeedback = false) => {
      for (const stage of ['document', 'final', 'standards', 'spec', 'security', 'draft']) await reviewCheck(stage, expectFeedback)
    }
    assert.equal(latest().agent, 'worker')
    await run.review.includeApiDocs('WP1')
    writeFileSync(file, reversed)
    await finish(latest(), { implemented: true, summary: 'filters saved' })
    await taskCheck('Filters persist')
    await finish(latest(), { implemented: true, summary: 'filter list readable' })
    await taskCheck('Read in saved order')
    const send = () => run.chat.send('Keep saved filters in insertion order', undefined, false, 'WP1')
    await assert.rejects(send(), /active.*specialists.*retry/)
    await reviewCheck('simplify')
    await reviewTail()

    await assert.rejects(run.chat.send('/changes WP1 Fix order', undefined, true), /trusted coordinator/)
    await assert.rejects(observerRequest.run({ id: 'observer', signal: new AbortController().signal }, send), /trusted coordinator/)
    await assert.rejects(run.chat.send('## WP2\n\nFix export', undefined, false, 'WP1'), /WP2 comment/)
    assert.equal(existsSync(input), false)
    reply('WP2')
    await assert.rejects(send(), /different-package correction/)
    assert.equal(confirms, 0)
    reply()
    decide = () => false
    assert.equal(await send(), false)
    assert.equal((await run.execution.inspect()).corrections.length, 0)
    const { evidence } = JSON.parse(readFileSync(input, 'utf8'))
    assert.match(evidence.diff, /^\+reversed$/m)
    assert.match(evidence.diff, /credential-like line withheld.*diff truncated after 24000 bytes/s)
    assert.doesNotMatch(evidence.diff, /fixture-value|end-of-diff/)
    assert.match(evidence.approvedRequirements, /Preserve stable filter order.*Read in saved order/)
    assert.doesNotMatch(JSON.stringify(evidence), /Unrelated export/)
    assert.match(readFileSync(args, 'utf8'), /--no-tools[\s\S]+--session\n.*orchestrator.jsonl/)

    decide = () => { writeFileSync(file, 'edited while confirming\n'); return true }
    await assert.rejects(send(), /snapshot changed/)
    writeFileSync(file, reversed)
    for (const revoke of [() => { trusted = false }, () => { owned = false }]) {
      decide = () => { revoke(); return true }
      await assert.rejects(send(), /trusted coordinator/)
      owned = trusted = true
    }
    assert.equal((await run.execution.inspect()).corrections.length, 0)
    decide = () => true
    writeFileSync(mockReply, '{"answer":"The patch currently reverses the order."}')
    assert.match(String(await run.chat.send('Why is the order reversed?', undefined, false, 'WP1')), /currently reverses/)
    assert.equal((await run.execution.inspect()).corrections.length, 0)
    reply()
    writeFileSync(file, 'stale snapshot\n')
    writeFileSync(routingReply, '{"answer":"The review snapshot is no longer current."}')
    assert.match(String(await run.chat.send('Why is WP1 blocked?')), /snapshot is no longer current/)
    assert.equal(JSON.parse(readFileSync(routingInput, 'utf8')).context.review, undefined)
    writeFileSync(file, reversed)
    writeFileSync(routingReply, JSON.stringify({ answer: 'The current review can be corrected.',
      action: { kind: 'rework', packageId: 'WP1', order: 'Keep saved filters in insertion order in WP1.' } }))
    const plain = () => run.chat.send('Keep saved filters in insertion order in WP1.')
    decide = () => false
    assert.equal(await plain(), false)
    assert.equal((await run.execution.inspect()).corrections.length, 0)
    decide = () => true
    const before = calls.length
    assert.match(String(await plain()), /queued for automatic/)
    const worker = latest()
    assert.equal(calls.length, before + 1)
    assert.equal(worker.agent, 'worker')
    assert.match(worker.task, /Keep saved filters in insertion order.*Approved paths:.*filters\.txt/s)
    let state = await run.execution.inspect()
    assert.equal(state.paused, false)
    assert.ok(state.attempts.some(a => a.runId === exportJob.runId && a.state === 'running'))
    assert.ok(state.corrections[0].rounds[0].draft)
    assert.equal(state.reviews[0].drafted, false)
    assert.equal(readFileSync(file, 'utf8'), reversed)
    await finish(worker, { stage: 'simplify', digest: digestOf(worker),
      passed: false, complete: false, category: 'infrastructure', evidence: 'Worker tool failed' })
    const failedWorker = (await run.execution.inspect()).attempts.find(a => a.runId === worker.runId)!
    await assert.rejects(run.review.step(failedWorker.requestId, 'Skip worker'), /worker cannot be skipped/)
    await assert.rejects(run.review.start('WP1', false), /confirmed correction is pending/)
    assert.equal(latest().runId, worker.runId)
    await run.review.step(failedWorker.requestId)
    await run.execution.resume()
    assert.notEqual(latest().runId, worker.runId)
    assert.match(latest().task, feedbackData)
    writeFileSync(file, 'insertion order except for old filters\n')
    await reviewCheck('simplify')
    await taskCheck('Filters persist', true)
    assert.match(latest().task, feedbackData)
    const failedCheck = latest()
    await finish(failedCheck, { check: 'Read in saved order', passed: false, category: 'changes-requested',
      evidence: 'Old filters still load in reverse order.' })
    assert.equal(latest().agent, 'worker')
    assert.match(latest().task, /Old filters still load in reverse order/)
    assert.match(latest().task, feedbackData)
    state = await run.execution.inspect()
    assert.equal(state.paused, false)
    assert.ok(state.corrections.at(-1)?.retired.some(a => a.runId === failedCheck.runId && a.state === 'blocked'))
    writeFileSync(file, 'insertion order\n')
    await reviewCheck('simplify')
    await taskCheck('Filters persist', true)
    await taskCheck('Read in saved order', true)
    await reviewTail(true)
    state = await run.execution.inspect()
    assert.equal(state.reviews[0].drafted, true)
    assert.notEqual(state.reviews[0].digest, evidence.review.digest)
    assert.deepEqual(state.milestones, [])
    assert.equal(git(tree.cwd, 'rev-parse', 'HEAD'), tree.base)
    assert.equal(readFileSync(join(cwd, source.path), 'utf8'), markdown)
    assert.match(history(directory).join('\n'), /Review WP1 · Correction queued/)

    await finish(exportJob, { implemented: true, summary: 'existing export meets the task' })
    const exportCheck = calls.findLast(c => c.cwd === exportJob.cwd)!
    await finish(exportCheck, { check: 'Export is complete', passed: true, evidence: 'passed at the pinned base' })
    assert.ok((await run.execution.inspect()).reviews.find(r => r.packageId === 'WP2')?.noChange)
    writeFileSync(mockReply, '{"answer":"The clean outcome is ready for human review."}')
    assert.match(String(await run.chat.send('/changes WP2 Why is there no diff?')), /ready for human review/)
    await run.execution.integrate('WP2', true)
    await assert.rejects(run.chat.send('/changes WP2 Fix the integrated outcome'), /already integrated.*follow-up/)

    reply()
    await run.execution.pause()
    const pausedAt = calls.length
    assert.match(String(await send()), /Choose Resume/)
    assert.equal(calls.length, pausedAt)
    assert.equal((await run.execution.inspect()).paused, true)
    await run.execution.resume()
    assert.equal(calls.length, pausedAt + 1)
    assert.equal(latest().agent, 'worker')
  } finally { await run.close() }
})

test('only an explicit plan-chat command or a scoped pane routes review feedback', () => {
  for (const message of ['Please fix WP1', '> /changes WP1 Fix this', '## WP1\n\nFix this', 'old note\n/changes WP1 Fix it'])
    assert.equal(parseReviewFeedback(message), undefined)
  assert.equal(parseReviewFeedback('/changes WP1 Fix it', undefined, 'blocker'), undefined)
  assert.deepEqual(parseReviewFeedback('  /changes WP1 Fix it\n\n## WP1\n\n> quoted', undefined),
    { packageId: 'WP1', feedback: 'Fix it\n\n## WP1\n\n> quoted' })
  assert.throws(() => parseReviewFeedback('/changes WP2 Fix it', 'WP1'), /targets WP1/)
  assert.throws(() => parseReviewFeedback('## General\n\nFix it', 'WP1'), /General comment/)
})
