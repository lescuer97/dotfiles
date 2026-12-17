import assert from 'node:assert/strict'
import { testCheckout } from './test-fixture.ts'
import { revise } from './revisions.ts'
import { ensureIntegration } from './integration.ts'
import { readFileSync, writeFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { bindPlan, git, reviewPlan } from './binding.ts'
import { provisionWorkspace } from './worktrees.ts'
import { exerciseScheduler } from './scheduler-trial.ts'
import { executionController } from './scheduler.ts'
import { trialBus } from './trial-bus.ts'
import { exerciseReview } from './review-trial.ts'

async function fixture(t: TestContext, independent = false, markdown?: string) {
  const { temp, cwd } = testCheckout(t)
  const directory = join(temp, 'state')
  git(cwd, 'switch', '--detach', 'HEAD')
  const base = git(cwd, 'rev-parse', 'HEAD')
  const source = { cwd, path: 'example-plan.md' }
  writeFileSync(join(cwd, source.path), markdown ?? `# Search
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
  - Done when: Preferences persist`)
  await bindPlan(directory, source, reviewPlan(source).fingerprint)
  const main = ensureIntegration(directory, source)
  const open = (id: string, expected = base) => provisionWorkspace(directory, source, id, expected)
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
  const c = executionController(trial.bus, directory, source)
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
    if (pkg === 'WP1') await assert.rejects(c.integrate({ ...p, tree: 'changed' }), /approve again/)
    return c.integrate(p)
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
  await assert.rejects(open('WP2', first), /overlapping edits/)
  assert.equal(readFileSync(join(early.cwd, 'schema.js'), 'utf8'), 'overlap')
  assert.equal(git(early.cwd, 'rev-parse', 'HEAD'), base)
  renameSync(join(early.cwd, 'schema.js'), join(directory, 'saved-schema.js'))
  const updated = await open('WP2', first)
  assert.equal(updated.cwd, early.cwd)
  assert.equal(updated.base, first)
  assert.equal(readFileSync(join(updated.cwd, 'expenses.js'), 'utf8'), 'partial')
  assert.equal(readFileSync(join(updated.cwd, 'schema.js'), 'utf8'), 'fixture')
  await open('WP3', first)
  const [a, b] = await c.resume()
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
  const controller = executionController(trial.bus, directory, source)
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
