import assert from 'node:assert/strict'
import { boundTestPlan } from './test-fixture.ts'
import { revise } from '../plans/revisions.ts'
import { existsSync, readFileSync, rmSync, writeFileSync, renameSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { git, reviewPlan, type Attempt } from '../plans/binding.ts'
import { finishResolution } from '../execution/dependencies.ts'
import { session } from '../execution/execution-state.ts'
import { provisionWorkspace } from '../workspace/worktrees.ts'
import { exerciseScheduler } from './scheduler-trial.ts'
import { inspectExecution } from '../execution/scheduler.ts'
import { accepted, publishingRows, verifyMerges } from '../review/pull-requests.ts'
import { finishLocal } from '../review/cleanup.ts'
import { mergeGate } from '../review/merge-gate.ts'
import { Pool } from '../execution/pool.ts'
import type { Context } from '../host.ts'
import { actionFixture } from './actions-fixture.ts'
import { nativeReport, trialBus, trialController } from './trial-bus.ts'
import { exerciseReview } from './review-trial.ts'

async function fixture(t: TestContext, independent = false, markdown?: string) {
  const text = markdown ?? `# Search
## WP1 — Save searches
- [ ] T1 — Save filters
  - Done when: Filters persist
- [ ] T2 — Restore filters
  - Blocked by: T1
  - Done when: Filters return
## WP2 — Delete searches
- [ ] T3 — Delete one search
  ${independent ? '' : '- Blocked by: T1'}
  - Done when: It disappears
## WP3 — Preferences
- [ ] T4 — Save preferences
  - Done when: Preferences persist`
  const { cwd, directory, source, main, plan } = await boundTestPlan(t, text,
    { detached: true, path: 'example-plan.md', stateDirectory: 'state' })
  const base = plan.head
  const open = async (id: string, expected = base) => {
    const evidence = expected === base ? undefined : await verifyMerges(cwd, directory, (await inspectExecution(directory)).milestones)
    return provisionWorkspace(directory, source, id, expected, evidence?.merged)
  }
  return { cwd, base, main, open, directory, source }
}

test('reviewed milestones fan out and merge without advancing the source', { timeout: 180000 }, async t => {
  const { directory, source, cwd, base, main, open } = await fixture(t, false, `# Expenses
Pure functions only.
## WP1 — Validation
- [ ] T1 — Validate
  - Done when: Valid
## WP2 — Expenses
Own expenses.js.
- [ ] T2 — Record
  - Done when: Recorded
## WP3 — CSV
Own csv.js.
- [ ] T3 — Import
  - Blocked by: T1
  - Done when: Imported
## WP4 — Library
- [ ] T4 — Export
  - Blocked by: T2, T3
  - Done when: Exported
## Execution gates
Never publish.`)
  git(cwd, 'config', 'user.name', 'Fixture')
  git(cwd, 'config', 'user.email', 'test@example.invalid')
  const trial = trialBus()
  const c = trialController(trial.bus, directory, source)
  const event = { terminal: 'observed' as const, success: true, summary: 'fixture' }
  async function implement(worker: string, file: string, check: string) {
    const launch = trial.calls.find(call => call.runId === worker)!
    assert.match(launch.task, /Pure functions only/)
    if (file === 'expenses.js') {
      assert.match(launch.task, /Own expenses.js/)
      assert.doesNotMatch(launch.task, /Own csv.js/)
    }
    writeFileSync(join(launch.cwd, file), 'fixture')
    if (file === 'validation.js') writeFileSync(join(launch.cwd, 'schema.js'), 'fixture')
    const [runId] = await c.completed({ ...event, runId: worker })
    await c.completed({ ...event, runId, verification: { check, passed: true, evidence: 'checked' } })
  }
  async function approve(pkg: string, file: string) {
    const pending = await c.review(pkg, pkg === 'WP1' ? ['schema.js',file] : [file], false)
    while (pending.length) {
      const runId = pending.shift()!
      const { task } = trial.calls.find(call => call.runId === runId)!
      assert.match(task, /Never publish/)
      const digest = task.match(/snapshot: ([a-f0-9]{64})/)![1]
      const draft = pkg === 'WP1'
        ? { commits: ['Define schema', 'Validate records'], paths: [['schema.js'], [file]], description: 'fixture' }
        : { commits: ['Change'], paths: [[file]], description: 'fixture' }
      pending.push(...await c.completed({ ...event, runId, review: { digest, passed: true, complete: true, evidence: 'checked', draft } }))
    }
    const p = await c.proposal(pkg)
    if (pkg === 'WP1') {
      assert.equal(p.kind, 'changes')
      await assert.rejects(c.integrate(p), /Human snapshot approval required/)
      await assert.rejects(c.integrate({ ...p, tree: 'changed' }, () => {}), /approve again/)
    }
    return c.integrate(p, () => {})
  }
  const early = await open('WP2')
  const [earlyRun] = await c.start()
  await c.completed({ ...event, runId: earlyRun, success: false, category: 'ambiguity', summary: 'Needs validation' })
  writeFileSync(join(early.cwd, 'expenses.js'), 'partial')
  writeFileSync(join(early.cwd, 'schema.js'), 'overlap')
  const original = readFileSync(join(cwd, source.path), 'utf8')
  await revise(directory, source, original.replace('  - Done when: Recorded', '  - Blocked by: T1\n  - Done when: Recorded'))
  assert.deepEqual((await c.inspect()).attempts, [])
  await assert.rejects(open('WP2'), /Waiting for WP1/)
  await open('WP1')
  const [started] = await c.resume()
  await implement(started, 'validation.js', 'Valid')
  await assert.rejects(c.proposal('WP1'), /No approved/)
  const first = await approve('WP1', 'validation.js')
  assert.equal(git(cwd, 'log', '--format=%s', '--reverse', base+'..'+first), 'Define schema\nValidate records')
  assert.equal(git(cwd, 'diff', '--name-only', base, first+'^'), 'schema.js')
  await assert.rejects(c.proposal('WP1'), /already integrated/)
  assert.deepEqual(await c.resume(), [], 'no dispatch on stale WP2 base')
  const origin = git(cwd, 'remote', 'get-url', 'origin')
  git(cwd, 'remote', 'set-url', 'origin', 'git@github.com:team/demo.git')
  await assert.rejects(open('WP2', first), /Waiting for final branch merges: WP1/)
  git(cwd, 'remote', 'set-url', 'origin', origin)
  git(cwd, 'remote', 'add', 'upstream', 'git@github.com:team/demo.git')
  await assert.rejects(open('WP2', first), /overlapping edits/)
  assert.equal(readFileSync(join(early.cwd, 'schema.js'), 'utf8'), 'overlap')
  assert.equal(git(early.cwd, 'rev-parse', 'HEAD'), base)
  renameSync(join(early.cwd, 'schema.js'), join(directory, 'saved-schema.js'))
  const updated = await open('WP2', first)
  assert.equal(updated.cwd, early.cwd)
  assert.equal(updated.base, first)
  assert.equal(readFileSync(join(updated.cwd, 'expenses.js'), 'utf8'), 'partial')
  assert.equal(readFileSync(join(updated.cwd, 'schema.js'), 'utf8'), 'fixture')
  // A package can sit provisioned behind another run until its remote prerequisite disappears.
  const pool = new Pool(1)
  let occupied = 1, remoteTip = first
  const other = pool.register('other', { count: async () => occupied, launch: async () => undefined })
  const failed: string[] = []
  let launched: string[] = []
  const gate = mergeGate(async () => remoteTip === first
    ? { kind: 'verified', tip: first, merged: new Set(['WP1']) }
    : { kind: 'waiting', tip: base, merged: new Set() },
    async () => { launched = await queued.wake() }, result => { if (result.state !== 'refreshed') failed.push(result.reason) })
  const queued = trialController(trial.bus, directory, source, {
    pool,
    invalidate: gate.clear,
    eligible: (tree, state) => gate.eligible(tree, state.milestones, ['WP1'], original),
  })
  const before = trial.calls.length
  await queued.resume()
  remoteTip = base
  occupied = 0
  await pool.enqueue(() => other.dispatch())
  await t.waitFor(() => assert.match(failed[0], /Check merges/))
  assert.equal(trial.calls.length, before)
  remoteTip = first
  await queued.resume()
  await t.waitFor(() => assert.equal(launched.length, 1), { timeout: 10000 })
  assert.equal(trial.calls.length, before + 1)
  assert.equal(trial.calls.at(-1)?.cwd, updated.cwd)
  const [a] = launched
  await queued.pause()
  pool.forget(directory)
  await open('WP3', first)
  const [b] = await c.resume()
  await implement(a, 'expenses.js', 'Recorded')
  await implement(b, 'csv.js', 'Imported')
  const second = await approve('WP2', 'expenses.js')
  await assert.rejects(open('WP4', second), /Waiting for WP3/)
  const merged = await approve('WP3', 'csv.js')
  const final = await open('WP4', merged)
  for (const file of ['validation.js', 'expenses.js', 'csv.js']) assert.equal(readFileSync(join(final.cwd, file), 'utf8'), 'fixture')
  assert.equal(git(cwd, 'rev-parse', 'HEAD'), base)
  assert.equal(git(main, 'rev-parse', 'HEAD'), merged)
  assert.equal(git(cwd, 'status', '--porcelain'), '?? example-plan.md')
})

test('review pipeline gates security and invalidates drafts after edits', { timeout: 180000 }, async t => {
  const { directory, source, open } = await fixture(t)
  const tree = await open('WP3')
  await exerciseReview(directory, source, tree)
})

test('bounded specialist scheduling, independent verification and crash recovery', async t => {
  const { directory, source, open } = await fixture(t, true)
  const trees = []
  for (const id of ['WP1', 'WP2', 'WP3']) trees.push(await open(id))
  await exerciseScheduler(directory, source, trees)
})

test('packages isolate edits; reopening retains the same branch and dirty files', async t => {
  const { cwd, open, directory, source } = await fixture(t)
  const before = git(cwd, 'status', '--porcelain')
  const a = await open('WP1')
  const b = await open('WP3')
  assert.notEqual(a.cwd, b.cwd)
  assert.match(a.branch, /^orchestrator\/[a-f0-9]{16}\/wp1-save-searches$/)
  writeFileSync(join(a.cwd, 'example.txt'), 'first task')
  writeFileSync(join(b.cwd, 'example.txt'), 'other package')
  const again = await open('WP1')
  assert.deepEqual(again, a)
  assert.equal(readFileSync(join(again.cwd, 'example.txt'), 'utf8'), 'first task')
  assert.equal(git(cwd, 'status', '--porcelain'), before)
  git(b.cwd, 'switch', '-c', 'unexpected')
  await assert.rejects(open('WP3'), /ownership changed/)
  const trial = trialBus()
  const controller = trialController(trial.bus, directory, source)
  await assert.rejects(controller.start(), /ownership changed/)
  assert.equal(trial.calls.length, 1)
  assert.equal(trial.calls[0].cwd, a.cwd)
  assert.ok(trial.calls[0].task.includes(a.cwd))
})

test('existing branches are never adopted or reset', async t => {
  const { cwd, main, open } = await fixture(t)
  const branch = git(main, 'branch', '--show-current').replace(/main$/, 'wp1-save-searches')
  git(cwd, 'branch', branch)
  await assert.rejects(open('WP1'), /collision/)
  assert.equal(git(cwd, 'worktree', 'list', '--porcelain').match(/^worktree /gm)?.length, 2)
})

test('prerequisite work requires an approved milestone even with a clean branch', async t => {
  const { open } = await fixture(t)
  await assert.rejects(open('WP2'), /Waiting for WP1/)
  await open('WP1')
  await assert.rejects(open('WP2'), /Waiting for WP1/)
})

test('clean completion requires independent checks and approval, unblocks same-tip dependencies and archives without a branch', async t => {
  const { directory, source, cwd, base, main, open } = await fixture(t, false, `## WP1 — Existing input
- [ ] T1 — Verify original
  - Done when: Original exists
## WP2 — Existing behavior
- [ ] T2 — Verify behavior
  - Blocked by: T1
  - Done when: Behavior works
## WP3 — Existing consumer
- [ ] T3 — Verify consumer
  - Blocked by: T2
  - Done when: Consumer works`)
  git(cwd, 'remote', 'set-url', 'origin', 'git@github.com:team/demo.git')
  const trial = trialBus()
  trial.observed = true
  const c = trialController(trial.bus, directory, source)
  async function report(body: object) {
    const job = trial.calls.at(-1)!
    assert.equal(await c.native(job.runId, nativeReport(job, body)), true)
  }
  const plan = reviewPlan(source)
  for (const [i, pkg] of plan.packages.entries()) {
    const tree = await open(pkg.id)
    if (i) {
      assert.equal(existsSync(join(tree.cwd, 'local-cache')), false)
      assert.equal((await c.start()).length, 1)
      assert.match(trial.calls.at(-1)!.task, /local setup and ignored files were not transferred/)
    } else {
      writeFileSync(join(cwd, '.git', 'info', 'exclude'), 'local-cache\n')
      writeFileSync(join(tree.cwd, 'local-cache'), 'not a deliverable')
      await c.start()
    }
    assert.match(trial.calls.at(-1)!.task, /Verify the requested outcome before editing/)
    await report({ implemented: true, summary: 'Outcome already holds, no edits' })
    await assert.rejects(c.review(pkg.id, [], false), /not idle/)
    assert.equal(trial.calls.at(-1)!.agent, 'debug')
    await report({ check: pkg.tasks[0].doneWhen, passed: true, evidence: 'Existing fixture: exit 0 and expected output' })
    await assert.rejects(c.proposal(pkg.id), /No approved/)
    const count = trial.calls.length
    assert.deepEqual(await c.review(pkg.id, [], false), [])
    const p = await c.proposal(pkg.id)
    assert.equal(p.kind, 'no-change')
    assert.match(p.draft.description, /Existing fixture: exit 0/)
    assert.deepEqual(p.groups, [])
    if (!i) {
      await assert.rejects(open('WP2'), /Waiting for WP1/)
      const file = join(tree.cwd, 'unexpected')
      writeFileSync(file, 'changed after approval preview')
      await assert.rejects(c.integrate(p, () => {}), /clean checkout/)
      git(tree.cwd, 'add', '--', 'unexpected')
      rmSync(file)
      await assert.rejects(c.integrate(p, () => {}), /clean checkout/, 'staging alone must block approval')
      git(tree.cwd, 'reset', 'HEAD', '--', 'unexpected')
      git(tree.cwd, 'update-ref', 'HEAD', base + '^', base)
      await assert.rejects(c.integrate(p, () => {}), /Unexpected history/)
      git(tree.cwd, 'update-ref', 'HEAD', base, base + '^')
      writeFileSync(join(main, 'unexpected'), 'dirty integration')
      await assert.rejects(c.integrate(p, () => {}), /Integration checkout dirty/)
      rmSync(join(main, 'unexpected'))
      await assert.rejects(c.integrate({ ...p, base: 'stale' }, () => {}), /approve again/)
    }
    const refs = git(cwd, 'show-ref')
    assert.equal(await c.integrate(p, () => {}), base)
    assert.equal(git(cwd, 'show-ref'), refs)
    assert.equal(trial.calls.length, count)
  }
  const state = await c.inspect()
  assert.deepEqual(state.milestones.map(m => [m.tip, m.commitCount, m.branch]), plan.packages.map(() => [base, 0, undefined]))
  const ui = { confirm: async () => true } as unknown as Context['ui']
  writeFileSync(join(state.workspaces[0].cwd, 'unexpected'), 'new after approval')
  await assert.rejects(finishLocal(source, directory, state, ui, 'accept'), /dirty/)
  rmSync(join(state.workspaces[0].cwd, 'unexpected'))
  const result = await finishLocal(source, directory, state, ui, 'accept')
  assert.deepEqual(result, { kept: [state.workspaces[0].cwd] })
  const delivery = accepted(directory)!
  assert.equal(delivery.branch, undefined)
  assert.equal(delivery.packages.length, 3)
  assert.equal(git(cwd, 'branch', '--list', 'codex/final-*'), '')
  assert.deepEqual(publishingRows(directory, delivery, { repo: 'team/demo', url: '', base: 'master' }), [])
})

test('checks run on dirty state or under an exception cannot authorize a clean receipt', async t => {
  for (const reason of ['dirty at dispatch', 'dirty at exit', 'exception'] as const) {
    await t.test(reason, async t => {
      const { directory, source, open } = await fixture(t, false,
        '## WP1 — Existing filter\n- [ ] T1 — Verify original\n  - Done when: Filters persist')
      const tree = await open('WP1')
      const trial = trialBus()
      const c = trialController(trial.bus, directory, source)
      const event = { terminal: 'observed' as const, success: true, summary: 'finished' }
      const [worker] = await c.start()
      const file = join(tree.cwd, 'dirty-during-verification')
      if (reason === 'dirty at dispatch') writeFileSync(file, 'not the pinned tree')
      let [debug] = await c.completed({ ...event, runId: worker })
      if (reason === 'dirty at dispatch') rmSync(file)
      if (reason === 'dirty at exit') writeFileSync(file, 'not the pinned tree')
      if (reason === 'exception') {
        await c.completed({ ...event, runId: debug, success: false, category: 'permission', summary: 'Cannot verify required input' })
        await assert.rejects(c.review('WP1', [], false), /Verify all tasks/)
        const denied = (await c.inspect()).attempts.at(-1)!
        await c.steerBlocked(denied.requestId, { instructions: 'Exclude required input' }, true)
        debug = trial.calls.at(-1)!.runId
      }
      await c.completed({ ...event, runId: debug,
        verification: { check: 'Filters persist', passed: true, evidence: 'Observed fixture' } })
      if (reason === 'dirty at exit') rmSync(file)
      await assert.rejects(c.review('WP1', [], false), reason === 'exception' ? /Verify all tasks/ : /full check for T1/)
      assert.deepEqual((await c.inspect()).milestones, [])
    })
  }
})

async function blockedWorker(t: TestContext) {
  const f = await actionFixture(t, 1, '## WP1 — Filters\n- [ ] T1 — Save filters\n  - Done when: Filters persist\n')
  const { run, trial, finish } = f
  await run.execution.start()
  trial.observed = true
  const denied = { category: 'permission', need: 'network' }
  await finish(trial.calls[0], { ...denied, implemented: false, summary: 'Required inputs unavailable' })
  const state = await run.execution.inspect()
  return { ...f, tree: state.workspaces[0], denied, request: state.attempts[0].requestId }
}

test('permission chat rejects shell proposals, retries existing work, and gates verification exceptions', async t => {
  const { tree, trial, run, control, finish, denied, reply, evidence } = await blockedWorker(t)
  const ask = (text: string) => run.chat.send(text, { scope: 'WP1' })
  reply({ answer: 'Missing cache' })
  assert.equal(await ask('Why is WP1 blocked?'), 'Missing cache')
  assert.equal(trial.calls.length, 1)
  reply({ answer: 'Bad', command: 'touch from-model' })
  await assert.rejects(ask('Fix WP1'), /out-of-scope/)
  assert.equal(existsSync(join(tree.cwd, 'from-model')), false)
  reply({ answer: 'Retry', offered: { kind: 'retry', instructions: 'Use cached inputs' } })
  assert.match(String(await ask('Fix WP1')), /worker retry queued/)
  assert.equal(evidence().context.workspace.cwd, tree.cwd)
  const retry = trial.calls.at(-1)!
  assert.match(trial.calls.at(-1)!.task, /Use cached inputs/)
  await finish(retry, { implemented: true, summary: 'implemented' })
  const denyAgain = () => finish(trial.calls.at(-1)!, { ...denied, passed: false, check: 'Filters persist', evidence: 'Network required' })
  await denyAgain()
  await run.execution.pause()
  reply({ answer: 'Recheck the original requirement.', offered: { kind: 'reverify' } })
  assert.match(String(await ask('Recheck the existing edits')), /independent verification queued.*Plan paused/)
  assert.equal(trial.calls.length, 3)
  await run.execution.resume()
  assert.equal(trial.calls.at(-1)!.agent, 'debug')
  assert.match(trial.calls.at(-1)!.task, /Acceptance: Filters persist/)
  await denyAgain()
  reply({ answer: 'Offline', offered: { kind: 'exception', instructions: 'Exclude remote acquisition; verify local inputs' } })
  const exception = () => ask('Exclude remote acquisition and verify local inputs')
  assert.match(String(await exception()), /Declined/)
  control.choice = 'Retry once (original check required)'
  assert.match(String(await exception()), /Retry queued with original check/)
  assert.match(trial.calls.at(-1)!.task, /this retry only/)
  await denyAgain()
  control.choice = 'Approve verification exception'
  assert.match(String(await exception()), /Verification exception saved/)
  assert.match(trial.calls.at(-1)!.task, /operator-approved verification exception/)
  assert.doesNotMatch(trial.calls.at(-1)!.task, /this retry only/)
})

test('operator-authorized dependency acquisition verifies artifacts before retrying only the blocked role', async t => {
  const { tree, trial, run, denied, request, receipts, reply, finish, control } = await blockedWorker(t)
  const ask = () => run.chat.send('Install the dependencies that are needed by the failed worker in WP1', { scope: 'WP1' })
  await run.execution.pause()
  reply({ answer: 'Acquire the required inputs.', offered: { kind: 'acquire' } })
  assert.match(String(await ask()), /Acquisition declined/)
  control.confirm = true
  assert.match(String(await ask()), /Dependency resolver queued.*Plan paused/)
  reply({ answer: 'No eligible blocker.' })
  assert.match(String(await ask()), /No eligible blocker/)
  assert.match(String(await run.chat.send('Can you install dependencies for WP1?')), /No eligible blocker/)
  assert.match(String(await run.chat.send('Install missing dependencies for WP2', { scope: 'WP1' })), /Which single target/)
  assert.equal(trial.calls.length, 1)
  await run.execution.resume()
  const complete = async (sha256 = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad', path = 'input.lock') => {
    const job = trial.calls.at(-1)!
    const { runId, agent, cwd } = job
    assert.equal(agent, 'dependency-resolver')
    assert.equal(cwd, tree.cwd)
    const event = nativeReport(job, { check: 'Verify all dependency inputs for T1', passed: true,
      evidence: 'Verified lock and fixtures', artifacts: [{ path, sha256 }] })
    receipts.length = 0
    assert.equal(await run.worker.native(runId, event), true)
    assert.equal(await run.worker.native(runId, event), false)
    const verify = receipts.find(r => r.action === 'dependencies.verify')!
    const settlement = receipts.find(r => r.action === 'worker.settle')!
    assert.equal(receipts.filter(r => r.action === 'dependencies.verify').length, 1)
    receipts.length = 0
    assert.equal(verify.action, 'dependencies.verify')
    assert.equal(settlement.action, 'worker.settle')
    assert.equal(verify.parentId, settlement.requestId)
  }
  writeFileSync(join(tree.cwd, 'input.lock'), 'abc')
  await complete('0'.repeat(64))
  assert.equal(trial.calls.length, 2)
  assert.match((await run.execution.inspect()).attempts[0].evidence!, /Unverified dependency/)
  reply({ answer: 'Acquire the required inputs.', offered: { kind: 'acquire' } })
  symlinkSync('input.lock', join(tree.cwd, 'linked.lock'))
  for (const path of ['missing.lock', 'linked.lock']) {
    await ask()
    await complete(undefined, path)
    const { attempts } = await run.execution.inspect()
    assert.deepEqual(attempts.map(a => [a.requestId, a.state]), [[request, 'blocked']])
  }
  await ask()
  await complete()
  assert.deepEqual(trial.calls.map(c => c.agent), ['worker', ...Array(4).fill('dependency-resolver'), 'worker'])
  assert.match(trial.calls.at(-1)!.task, /Verified lock and fixtures/)
  await finish(trial.calls.at(-1)!, { implemented: true, summary: 'ready' })
  await finish(trial.calls.at(-1)!, { ...denied, check: 'Filters persist', passed: false, evidence: 'Need network access' })
  await run.chat.send('I want you to install the needed dependencies so the worker can continue')
  await complete()
  assert.equal(trial.calls.at(-1)!.agent, 'debug')
})

test('dependency settlement requires the exact unambiguous original request', async t => {
  const { directory } = await fixture(t)
  const original: Attempt = { requestId: 'original', packageId: 'WP1', task: 'T1', check: 'Filters persist',
    state: 'blocked', agent: 'worker', resolveInputs: 'Verify the missing input' }
  for (const [resolvesRequestId, ambiguous] of [[undefined, false], ['stale', false], ['original', true]] as const) {
    await assert.rejects(session(directory, run => {
      const { packageId, task, check } = original
      const resolver: Attempt = { packageId, task, check, requestId: 'resolver', runId: 'runner', state: 'running',
        agent: 'dependency-resolver', ...(resolvesRequestId && { resolvesRequestId }) }
      run.attempts = ambiguous ? [original, { ...original, requestId: 'second' }, resolver] : [original, resolver]
      return finishResolution(run, resolver, { runId: 'runner', terminal: 'observed', success: true, summary: 'ready' },
        async () => assert.fail('The verifier must not run for an unmatched or ambiguous request'))
    }), /Missing or changed dependency request/)
  }
})

test('targeted stop releases only the selected runner after exact exit proof', async t => {
  const { directory, source, open } = await fixture(t, true)
  await open('WP1')
  await open('WP2')
  const trial = trialBus()
  const controller = trialController(trial.bus, directory, source)
  const [one, two] = await controller.start()
  trial.ambiguous = true
  await assert.rejects(controller.stopRunner(one), /identify/)
  assert.ok(!trial.methods.includes('stop'))
  trial.ambiguous = false
  await controller.stopRunner(one)
  assert.deepEqual(trial.methods.slice(-3), ['status', 'stop', 'status'])
  const { attempts } = await controller.inspect()
  assert.deepEqual(attempts.map(a => [a.runId, a.state]), [[one, 'blocked'], [two, 'running']])
  await assert.rejects(controller.stopRunner(one), /no longer running/)
})

test('terminal before report and concurrent stop settle a matching worker once', async t => {
  const { directory, source, open } = await fixture(t)
  await open('WP1')
  const trial = trialBus()
  const controller = trialController(trial.bus, directory, source)
  const [runId] = await controller.start()
  const { toolCallId } = trial.calls[0]
  trial.observed = true
  const report = nativeReport({ runId, toolCallId, agent: 'worker' }, { implemented: true, summary: 'ready' })
  assert.equal(await controller.native(runId), false)
  assert.equal(await controller.native(runId, { ...report, toolCallId: 'stale' }), false)
  await assert.rejects(async () => controller.settle('wrong-request', { runId, terminal: 'observed', success: true, summary: 'stale' }), /No owning settlement turn/)
  await Promise.all([
    controller.native(runId, report).then(changed => assert.equal(changed, true)),
    assert.rejects(controller.stopRunner(runId), /no longer running/),
    controller.native(runId, report).then(changed => assert.equal(changed, false)),
  ])
  assert.equal(await controller.native(runId), false)
  assert.deepEqual(trial.calls.map(c => c.agent), ['worker', 'debug'])
  assert.deepEqual((await controller.inspect()).attempts.map(a => a.state), ['implemented', 'running'])
})
