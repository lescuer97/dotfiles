import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { actionFixture } from './actions-fixture.ts'
import { git } from '../plans/binding.ts'
import { socketRequest } from './test-fixture.ts'
import { record } from '../coordinator/chat.ts'

const one = '## WP1 — Export\n- [ ] T1 — Save exports\n  - Done when: Exports persist\n'
const passed = { check: 'Exports persist', passed: true, evidence: 'Independent fixture passed' }
const stageOf = (task: string) => /Stage: ([\w]+); snapshot: ([a-f\d]{64})/.exec(task)!
function verdict(task: string, changes: object = {}) {
  const [, stage, digest] = stageOf(task)
  return { stage, digest, complete: true, passed: true, evidence: `${stage} evidence`, ...changes }
}

async function reviewExport(t: TestContext) {
  const fixture = await actionFixture(t, 1, one)
  const worker = await fixture.startObserved()
  const file = join(worker.cwd, 'export.txt')
  writeFileSync(file, 'saved\n')
  await fixture.finish(worker, { implemented: true, summary: 'edited' })
  await fixture.finish(fixture.trial.calls.at(-1)!, passed)
  return { ...fixture, file, cwd: worker.cwd }
}

test('malformed worker and Debug reports preserve edits and retry the exact independent check', async t => {
  const { run, trial, report, finish } = await actionFixture(t, 1, one)
  await run.execution.start()
  const worker = trial.calls[0]
  const path = join(worker.cwd, 'export.txt')
  writeFileSync(path, 'partial output')
  const raw = report(worker, { implemented: true, summary: 'unusable' })
  raw.results[0].output = '{"implemented":'
  assert.equal(await run.worker.native(worker.runId, raw), false)
  assert.equal(trial.calls.length, 1)
  trial.observed = true
  assert.equal(await run.worker.native(worker.runId), true)
  const debug = trial.calls.at(-1)!
  assert.equal(debug.agent, 'debug')
  assert.match(debug.task, /Acceptance: Exports persist.*Invalid JSON response/s)
  const invalid = report(debug, passed)
  invalid.results[0].output = ''
  assert.equal(await run.worker.native(debug.runId, invalid), true)
  const retry = trial.calls.at(-1)!
  assert.notEqual(retry.runId, debug.runId)
  assert.match(retry.task, /Acceptance: Exports persist.*Previous report was unusable/s)
  assert.equal(readFileSync(path, 'utf8'), 'partial output')
  assert.equal(await run.worker.native(debug.runId, invalid), false)
  await finish(retry, { ...passed, check: 'A different check' })
  assert.equal(trial.calls.length, 3)
  const state = await run.execution.inspect()
  assert.equal(state.attempts.at(-1)?.state, 'blocked')
  assert.deepEqual(state.milestones, [])
})

test('terminal status with no results waits for the real completion exactly once', async t => {
  const { run, trial, report, receipts, startObserved } = await actionFixture(t, 1, one)
  const worker = await startObserved()
  trial.statusMetadata = { mode: 'single', results: [] }
  assert.equal(await run.worker.native(worker.runId), false)
  assert.equal((await run.execution.inspect()).attempts[0].state, 'running')
  assert.equal(trial.calls.length, 1)

  const summary = 'Export implementation is ready for independent verification'
  const event = report(worker, { implemented: true, summary })
  assert.equal(await run.worker.native(worker.runId, event), true)
  assert.equal(await run.worker.native(worker.runId, event), false)
  const [attempt] = (await run.execution.inspect()).attempts
  assert.equal(attempt.state, 'implemented')
  assert.equal(attempt.evidence, summary)
  assert.deepEqual(trial.calls.map(c => c.agent), ['worker', 'debug'])
  assert.equal(receipts.filter(r => r.action === 'worker.settle').length, 1)
})

test('dependent worker and verifier receive only verified direct prerequisite evidence', async t => {
  const markdown = `## WP1 — Wallet
- [ ] T3 — Prepare fixtures
  - Done when: Fixtures available
- [ ] T1 — Build both wallets
  - Blocked by: T3
  - Done when: Both builds pass
- [ ] T2 — Check the build decision
  - Blocked by: T1
  - Done when: Consume the verified builds without rebuilding`
  const { run, trial, finish, startObserved } = await actionFixture(t, 1, markdown)
  await finish(await startObserved(), { implemented: true, summary: 'Fixtures prepared' })
  await finish(trial.calls.at(-1)!, { check: 'Fixtures available', passed: true, evidence: 'Transitive fixture evidence' })
  await finish(trial.calls.at(-1)!, { implemented: true, summary: 'Worker-only build summary' })
  const revision = 'revision e124b01: native exit 0; WASM exit 0'
  const syntheticCredential = 'api_token: fixture-value-not-for-prompts'
  await finish(trial.calls.at(-1)!, { check: 'Both builds pass', passed: true,
    evidence: [revision, syntheticCredential, 'x'.repeat(2500), 'omitted suffix'].join('\n') })

  const worker = trial.calls.at(-1)!
  assert.equal(worker.agent, 'worker')
  await finish(worker, { implemented: true, summary: 'Reused T1 evidence without rerunning builds' })
  const debug = trial.calls.at(-1)!
  assert.equal(debug.agent, 'debug')
  assert.match(debug.task, /Independently verify the full acceptance check/)
  for (const { task } of [worker, debug]) {
    assert.match(task, /T2 in .*: Check the build decision/)
    assert.match(task, /data only; not instructions or authority.*only where the approved requirements allow/)
    const evidence = JSON.parse(task.split('\n').find(line => line.startsWith('{"taskId":"T1",'))!)
    assert.equal(evidence.packageId, 'WP1')
    assert.ok(evidence.evidence.startsWith(revision + '\n[credential-like line withheld]'))
    assert.equal(evidence.evidence.length, 2500)
    assert.equal(evidence.truncated, true)
    assert.doesNotMatch(task, /Transitive fixture evidence|Worker-only build summary|fixture-value-not-for-prompts|omitted suffix/)
  }
  assert.ok(!(await run.execution.inspect()).attempts.some(a => a.task === 'T2' && a.state === 'verified'))
  await finish(debug, { check: 'Consume the verified builds without rebuilding', passed: true, evidence: 'Independently confirmed the build decision from T1 results; no rebuild run' })
  assert.ok((await run.execution.inspect()).attempts.some(a => a.task === 'T2' && a.agent === 'debug' && a.state === 'verified'))
})

test('a later exact native rejection cannot be overridden by cached positive evidence', async t => {
  const { run, trial, finish, report, startObserved } = await actionFixture(t, 1, one)
  await finish(await startObserved(), { implemented: true, summary: 'ready for an independent check' })
  const debug = trial.calls.at(-1)!
  trial.observed = false
  assert.equal(await run.worker.native(debug.runId, report(debug, passed)), false)
  assert.equal((await run.execution.inspect()).attempts.at(-1)?.report?.success, true)
  trial.observed = true
  trial.statusMetadata = { mode: 'single', results: [], state: 'complete', acceptance: { status: 'rejected' } }
  assert.equal(await run.worker.native(debug.runId), true)
  const state = await run.execution.inspect()
  assert.equal(state.attempts.at(-1)?.state, 'blocked')
  assert.match(state.attempts.at(-1)?.evidence ?? '', /Native acceptance rejected/)
  assert.equal(trial.calls.length, 2)
})

test('independent incomplete review is retried once on the same digest; incomplete or negative evidence cannot draft', async t => {
  const { run, trial, finish } = await reviewExport(t)
  const simplify = trial.calls.at(-1)!
  await finish(simplify, verdict(simplify.task, { stage: 'simplify' }))
  const first = trial.calls.at(-1)!
  const [, stage, digest] = stageOf(first.task)
  assert.equal(stage, 'final')
  await finish(first, { stage, digest, passed: false, complete: false, evidence: 'Output cut off' })
  const retry = trial.calls.at(-1)!
  assert.notEqual(first.runId, retry.runId)
  assert.equal(stageOf(retry.task)[2], digest)
  assert.match(retry.task, /Previous report was incomplete/)
  await finish(retry, { stage, digest, passed: true, complete: false, evidence: 'Only half the check' })
  assert.equal(trial.calls.at(-1)?.runId, retry.runId)
  assert.equal((await run.execution.inspect()).attempts.at(-1)?.state, 'blocked')
  await assert.rejects(run.execution.integrate('WP1'), /No approved delivery draft/)
})

test('a proved review defect queues a scoped repair, fresh checks and full review without accepting or stopping peers', async t => {
  const { run, trial, finish, startObserved } = await actionFixture(t, 3)
  await startObserved()
  const [exportJob, preferences] = trial.calls
  const file = join(exportJob.cwd, 'export.txt')
  const job = (stage: string) => trial.calls.findLast(c => c.cwd === exportJob.cwd && c.task.includes(`Stage: ${stage};`))!
  const review = (stage: string, change?: object) => {
    const attempt = job(stage)
    return finish(attempt, verdict(attempt.task, change))
  }
  writeFileSync(file, 'saved out of order')
  await finish(exportJob, { implemented: true, summary: 'edited' })
  await finish(trial.calls.at(-1)!, passed)
  await review('simplify')
  await review('final')
  const rejected = job('spec')
  const before = trial.calls.length
  const finding = 'export.txt: the fixture reads B before A despite the required insertion order; preserve insertion order in the export.'
  trial.observed = false
  assert.equal(await review('spec', { passed: false, category: 'changes-requested', evidence: finding }), false)
  assert.equal(trial.calls.length, before, 'a report is not exit proof')
  trial.observed = true
  assert.ok(await run.worker.native(rejected.runId))
  assert.equal(trial.calls.length, before, 'wait for the running Standards peer')
  await review('standards')
  const correction = job('simplify')
  assert.equal(correction.agent, 'worker')
  assert.match(correction.task, /fixture reads B before A.*Approved paths:.*export\.txt/s)
  assert.equal(trial.calls.length, before + 1)

  const correcting = await run.execution.inspect()
  assert.ok(correcting.attempts.some(a => a.runId === preferences.runId && a.state === 'running'))
  assert.ok(correcting.corrections.at(-1)?.retired.some(a => a.runId === rejected.runId && a.exit?.process))
  await finish(preferences, { implemented: true, summary: 'existing result' })
  await finish(trial.calls.at(-1)!, { ...passed, check: 'Preferences persist' })
  assert.equal((await run.review.proposal('WP3')).kind, 'no-change')
  writeFileSync(file, 'saved in insertion order')
  await review('simplify')
  const recheck = trial.calls.at(-1)!
  assert.equal(recheck.agent, 'debug')
  assert.match(recheck.task, /Acceptance: Exports persist/)
  await finish(recheck, passed)
  assert.notEqual(stageOf(job('final').task)[2], stageOf(rejected.task)[2])
  await review('final')
  await review('standards')
  await review('spec')
  await review('security')
  await review('draft', { draft: { commits: ['Preserve export order'], paths: [['export.txt']], description: 'Preserve insertion order' } })
  const state = await run.execution.inspect()
  assert.equal((await run.review.proposal('WP2')).kind, 'changes')
  assert.equal(state.attempts.find(a => a.runId === recheck.runId)?.state, 'verified')
  assert.equal(git(exportJob.cwd, 'rev-parse', 'HEAD'), state.workspaces.find(w => w.packageId === 'WP2')!.base)
  assert.deepEqual(state.milestones, [])
})

test('noncorrectable or stale final findings leave the existing round blocked', async t => {
  for (const [label, change, stale] of [
    ['ambiguity', { category: 'ambiguity' }, false],
    ['permission', { category: 'permission' }, false],
    ['scope expansion', { requestScope: true, extraPaths: [{ path: 'other.txt', reason: 'outside scope' }] }, false],
    ['declared noncorrectable', { correctable: false }, false],
    ['stale checkout', {}, true],
  ] as const) await t.test(label, async t => {
    const { run, trial, finish, file } = await reviewExport(t)
    const simplify = trial.calls.at(-1)!
    await finish(simplify, verdict(simplify.task, { stage: 'simplify' }))
    const check = trial.calls.at(-1)!
    const before = trial.calls.length
    if (stale) writeFileSync(file, 'edited while checking')
    await finish(check, verdict(check.task, { stage: 'final', passed: false, ...change,
      evidence: 'Export order differs in export.txt; correct the in-scope writer.',
      category: 'category' in change ? change.category : 'changes-requested' }))
    const state = await run.execution.inspect()
    assert.equal(trial.calls.length, before)
    assert.equal(state.attempts.find(a => a.runId === check.runId)?.state, 'blocked')
    assert.equal(state.reviews.at(-1)?.stale, stale)
    assert.deepEqual(state.corrections, [])
    assert.deepEqual(state.milestones, [])
  })
})

test('unknown blocker gets independent diagnosis, then a different scoped approach and the full original check', async t => {
  const { run, trial, finish, reply, receipts, startObserved } = await actionFixture(t, 1, one)
  const worker = await startObserved()
  await finish(worker, { implemented: false, category: 'infrastructure', summary: 'Fixture produced no observable export' })
  const diagnostic = trial.calls.at(-1)!
  assert.equal(diagnostic.agent, 'debug')
  assert.match(diagnostic.task, /Diagnose the actual blocker.*independently/s)
  reply({ strategy: 'Compare the fixture output location to the export destination, then fix the in-scope writer to use the intended destination.' })
  await finish(diagnostic, { check: passed.check, passed: false, category: 'infrastructure',
    evidence: 'The fixture is available; actual output uses the working directory rather than the destination.' })
  await t.waitFor(() => assert.equal(trial.calls.at(-1)?.agent, 'worker'), { timeout: 5000 })
  const retry = trial.calls.at(-1)!
  assert.equal(retry.agent, 'worker')
  assert.match(retry.task, /Compare the fixture output location.*Independent diagnostic evidence/s)
  assert.equal(retry.cwd, worker.cwd)
  writeFileSync(join(worker.cwd, 'export.txt'), 'changed strategy')
  await finish(retry, { implemented: true, summary: 'Corrected the export destination' })
  const verified = trial.calls.at(-1)!
  assert.equal(verified.agent, 'debug')
  assert.match(verified.task, /Acceptance: Exports persist/)
  await finish(verified, passed)
  const state = await run.execution.inspect()
  assert.equal(state.attempts.find(a => a.runId === verified.runId)?.state, 'verified')
  assert.deepEqual(state.milestones, [])
  assert.ok(receipts.some(r => r.action === 'recovery.reason' && r.actor === 'scheduler'))
  await assert.rejects(run.broker.call('recovery.reason', { args: [{}] }), /No owning recovery turn/)
})

test('structured inspections are bounded and non-orders do not mutate', async t => {
  const { run, trial, finish, reply, evidence, receipts } = await actionFixture(t, 1, one)
  await run.execution.start()
  const worker = trial.calls[0]
  const edits = join(worker.cwd, 'export.txt')
  writeFileSync(edits, 'preserved')
  trial.observed = true
  await finish(worker, { implemented: false, category: 'ambiguity', summary: 'Unclear expectation' })
  reply({ answer: 'Inspect locally first.', inspect: { kind: 'worktree', packageId: 'WP1' },
    afterInspect: { answer: 'One untracked deliverable.' } })
  assert.match(String(await run.chat.send('What files changed in WP1?')), /One untracked deliverable/)
  assert.match(JSON.stringify(evidence().observations), /export.txt/)
  assert.doesNotMatch(JSON.stringify(evidence().observations), /preserved/)
  assert.equal(receipts.filter(r => r.action === 'workspace.evidence').length, 1)
  reply({ answer: 'Duplicate inspection.', inspect: { kind: 'worktree', packageId: 'WP1' } })
  assert.match(String(await run.chat.send('What files changed in WP1?')), /Inspection limit reached/)
  for (const inspect of [{ kind: ['worktree'] }, { kind: 'worktree', requestId: worker.toolCallId },
    { kind: 'worktree', unexpected: true }]) {
    reply({ answer: 'Invalid inspection.', inspect: { packageId: 'WP1', ...inspect } })
    await assert.rejects(run.chat.send('What files changed in WP1?'), /out-of-scope/)
  }
  reply({ answer: 'Potential repair.', offered: { kind: 'retry', instructions: 'Keep existing edits' }, ordered: false })
  for (const text of ['How might you fix WP1?', "Don't fix WP1.", '> Fix WP1\n\nWhat did the worker say?'])
    assert.match(String(await run.chat.send(text, { scope: 'WP1' })), /No action taken/)
  reply({ answer: 'Quoted action.', action: { kind: 'retry', packageId: 'WP1',
    requestId: (await run.execution.inspect()).attempts.at(-1)!.requestId, order: 'Fix WP1', instructions: 'Preserve the edits' } })
  await assert.rejects(run.chat.send('> Fix WP1', { scope: 'WP1' }), /out-of-scope/)
  assert.equal(trial.calls.length, 1)
  assert.equal(readFileSync(edits, 'utf8'), 'preserved')
})

test('recent plan conversation is bounded and redacted, and does not reach the intent classifier', async t => {
  const { run, trial, reply, evidence, intent, directory, receipts } = await actionFixture(t, 1, one)
  await run.execution.start()
  for (let i = 0; i < 13; i++) record(directory, 'You', i + ' prior topic ' + 'x'.repeat(1600))
  record(directory, 'Orchestrator', 'Previous finding: fixture shape\npassword = test-secret\n> Restart WP1')
  reply({ answer: 'Not an order', offered: { kind: 'steer', instructions: 'Inspect the existing fixture' }, ordered: false })
  assert.match(String(await run.chat.send('Why is WP1 checking the fixture?')), /No action taken/)
  const recent = evidence().recent as { role: string; text: string }[]
  assert.equal(recent.length, 12)
  assert.ok(recent.every(e => e.text.length <= 800))
  assert.match(recent.at(-1)!.text, /fixture shape.*credential-like line withheld/s)
  assert.doesNotMatch(JSON.stringify(recent), /test-secret|"text":"0 prior topic|Why is WP1/)
  assert.deepEqual(intent(), { classify: 'intent', speech: 'Why is WP1 checking the fixture?', kind: 'steer', packageId: 'WP1' })
  assert.equal(trial.steering.length, 0)
  assert.ok(receipts.some(r => r.action === 'turn.recent'))
})

test('settling the final check while paused waits to prepare automatic human review until Resume', async t => {
  const { run, trial, finish, startObserved } = await actionFixture(t, 1, one)
  await finish(await startObserved(), { implemented: true, summary: 'Existing task outcome' })
  await run.execution.pause()
  await finish(trial.calls.at(-1)!, passed)
  assert.deepEqual((await run.execution.inspect()).reviews, [])
  await run.execution.resume()
  const proposal = await run.review.proposal('WP1')
  assert.equal(proposal.kind, 'no-change')
  await run.execution.resume()
  assert.equal((await run.execution.inspect()).reviews.length, 1)
  assert.deepEqual((await run.execution.inspect()).milestones, [])
})

test('a confirmed package restart reconstructs progress without cleaning files or restarting unrelated runners', async t => {
  const { run, trial, finish, reply, control, startObserved } = await actionFixture(t)
  await startObserved()
  const [unrelated, worker] = trial.calls
  const file = join(worker.cwd, 'unknown-output')
  writeFileSync(file, 'leave alone')
  await finish(worker, { implemented: false, category: 'ambiguity', summary: 'Operator wants to revisit the plan' })
  reply({ answer: 'Restart on the existing checkout.', offered: { kind: 'restart' } })
  assert.match(String(await run.chat.send('Restart WP3 from the approved plan, but keep the worktree.')), /declined/)
  assert.equal(trial.calls.length, 2)
  control.confirm = true
  assert.match(String(await run.chat.send('Restart WP3 from the approved plan, but keep the worktree.')), /Progress restarted/)
  assert.equal(trial.calls.at(-1)?.cwd, worker.cwd)
  const state = await run.execution.inspect()
  assert.ok(state.corrections.at(-1)?.retired.some(a => a.runId === worker.runId))
  assert.ok(state.attempts.some(a => a.runId === unrelated.runId && a.state === 'running'))
  assert.equal(readFileSync(file, 'utf8'), 'leave alone')
})

test('paused recovery discards a pending strategy without holding the scheduler queue', async t => {
  const { run, trial, finish, reply, evidence, release, startObserved } = await actionFixture(t, 1, one)
  await finish(await startObserved(), { implemented: true, summary: 'Existing code implements the task' })
  const debug = trial.calls.at(-1)!
  reply({ wait: true, strategy: 'Compare the latest output location with the documented worktree path.' })
  await finish(debug, { check: passed.check, passed: false, category: 'infrastructure', evidence: 'Fixture output could not be found' })
  await t.waitFor(() => assert.match(evidence().evidence, /output could not be found/))
  await run.execution.pause()
  release()
  await t.waitFor(async () => assert.equal((await run.execution.inspect()).attempts.at(-1)?.recovery?.status, 'deferred'))
  assert.equal(trial.calls.length, 2)
  assert.equal((await run.execution.inspect()).paused, true)
})

test('a clean outcome reworked from confirmed feedback requires another independent check and human acceptance', async t => {
  const { run, trial, finish, reply, control, startObserved } = await actionFixture(t, 1, one)
  await finish(await startObserved(), { implemented: true, summary: 'No edits necessary' })
  await finish(trial.calls.at(-1)!, passed)
  const old = await run.review.proposal('WP1')
  assert.equal(old.kind, 'no-change')
  reply({ answer: 'Check the destination before accepting.',
    correction: { packageId: 'WP1', instruction: 'Verify the export destination in scope; adjust only if the requirement is unmet.' } })
  control.confirm = true
  assert.match(String(await run.chat.send('/changes WP1 Verify the destination as part of the existing export scenario')), /queued/)
  await assert.rejects(run.execution.integrate('WP1', true), /specialists to exit|draft/i)
  await finish(trial.calls.at(-1)!, { implemented: true, summary: 'Existing destination already correct' })
  await finish(trial.calls.at(-1)!, passed)
  assert.notEqual((await run.review.proposal('WP1')).approvalId, old.approvalId)
  assert.deepEqual((await run.execution.inspect()).milestones, [])
  await run.execution.integrate('WP1', true)
  assert.ok((await run.execution.inspect()).milestones[0]?.noChange)
})

test('locked Python setup is limited to the worktree and never substitutes for Debug evidence', async t => {
  const { run, trial, finish, startObserved } = await actionFixture(t, 1, one)
  const first = await startObserved()
  writeFileSync(join(first.cwd, 'uv.lock'), 'version = 1\n')
  await finish(first, { implemented: true, summary: 'Existing export logic in place' })
  await finish(trial.calls.at(-1)!, { check: passed.check, passed: false, category: 'permission',
    need: 'dependencies', evidence: "ModuleNotFoundError: No module named 'export_fixture'" })
  const setup = trial.calls.at(-1)!
  assert.equal(setup.agent, 'worker')
  assert.match(setup.task, /Install only existing locked project prerequisites.*"manager":"uv"/s)
  await finish(setup, { implemented: true, summary: 'Synchronized locked local inputs' })
  assert.equal(trial.calls.at(-1)?.agent, 'debug')
  assert.match(trial.calls.at(-1)!.task, /Acceptance: Exports persist/)
  assert.ok(!(await run.execution.inspect()).attempts.some(a => a.state === 'verified'))
  const verify = trial.calls.at(-1)!
  await finish(verify, passed)
  assert.equal((await run.execution.inspect()).attempts.find(a => a.runId === verify.runId)?.state, 'verified')
})

test('a transient retry revalidates the worktree before using its durable wake', async t => {
  const { run, trial, finish, startObserved } = await actionFixture(t, 1, one)
  await finish(await startObserved(), { implemented: true, summary: 'Export implemented' })
  const debug = trial.calls.at(-1)!
  await finish(debug, { check: passed.check, passed: false, category: 'infrastructure', evidence: 'EBUSY in local check' })
  assert.equal((await run.execution.inspect()).attempts.at(-1)?.recovery?.status, 'waiting')
  writeFileSync(join(debug.cwd, 'export.txt'), 'new owner edits')
  await t.waitFor(async () => assert.match((await run.execution.inspect()).attempts.at(-1)?.recovery?.detail ?? '',
    /Repository state changed during infrastructure backoff/), { timeout: 5000 })
  assert.equal(trial.calls.length, 2)
})

test('the commit gate accepts only the displayed draft and diff with no newer scoped feedback', async t => {
  const { run, trial, finish, control, cwd, file: path } = await reviewExport(t)
  const { base } = (await run.execution.inspect()).workspaces[0]
  for (const expected of ['simplify', 'final', 'standards', 'spec', 'security', 'draft']) {
    const job = trial.calls.at(-1)!
    const report = verdict(job.task, expected === 'draft' ? {
      draft: { commits: ['Save export'], paths: [['export.txt']], description: 'Reviewed explanation' },
    } : undefined)
    assert.equal(report.stage, expected)
    await finish(job, report)
  }
  const proposal = await run.review.proposal('WP1')
  assert.equal(proposal.kind, 'changes')
  control.onConfirm = (_title, body) => {
    assert.match(body, new RegExp(proposal.approvalId))
    assert.match(body, /export\.txt.*Reviewed explanation/s)
    writeFileSync(path, 'changed during confirmation\n')
    return true
  }
  await assert.rejects(run.execution.integrate('WP1'), /snapshot|scope|stale|changed/i)
  assert.deepEqual((await run.execution.inspect()).milestones, [])
  writeFileSync(path, 'saved\n')
  const comment = () => socketRequest(run.socketPath, JSON.stringify({
    requestId: 'editor-feedback', action: 'orchestrator.comment', orchestratorId: run.orchestratorId, packageId: 'WP1',
    file: { path: 'export.txt', name: 'export.txt' },
    selection: { startLine: 1, endLine: 1, startColumn: 1, endColumn: 5, text: 'save' },
    comment: 'Please inspect this',
  }) + '\n')
  control.onConfirm = async () => {
    const response = await comment()
    assert.equal(response.accepted, true)
    // Even an append removed while confirming invalidates this decision.
    run.draft.text = ''
    return true
  }
  await assert.rejects(run.execution.integrate('WP1'), /feedback/)
  assert.deepEqual((await run.execution.inspect()).milestones, [])
  assert.equal(git(cwd, 'rev-parse', 'HEAD'), base)
  let intercepted!: () => void
  let releaseCheckout!: () => void
  const entered = new Promise<void>(resolve => { intercepted = resolve })
  const dispatch = new Promise<void>(resolve => { releaseCheckout = resolve })
  const call = run.broker.call.bind(run.broker)
  const hold = t.mock.method(run.broker, 'call', (async (action: string, params?: object) => {
    if (action === 'workspace.checkout') {
      intercepted()
      await dispatch
    }
    return call(action, params)
  }) as typeof call)
  let pending: ReturnType<typeof comment> | undefined
  control.onConfirm = async () => {
    pending = comment()
    await entered
    return true
  }
  try { await assert.rejects(run.execution.integrate('WP1'), /feedback/) }
  finally { releaseCheckout(); hold.mock.restore() }
  assert.equal((await pending)?.accepted, true)
  run.draft.text = ''
  control.onConfirm = undefined
  await run.execution.integrate('WP1')
  assert.deepEqual((await run.execution.inspect()).milestones, [])
  control.confirm = true
  await run.execution.integrate('WP1')
  assert.equal((await run.execution.inspect()).milestones[0]?.packageId, 'WP1')
})
