import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { bindPlan, reviewPlan } from './binding.ts'
import { provisionWorkspace } from './worktrees.ts'
import { reserveScout } from './specialist.ts'
import { exerciseScheduler } from './scheduler-trial.ts'
import { executionController } from './scheduler.ts'
import { trialBus } from './trial-bus.ts'
import { exerciseReview } from './review-trial.ts'

function git(cwd: string, ...args: string[]) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))
  return execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: 'pipe' }).trimEnd()
}

async function fixture(t: TestContext, independent = false, markdown?: string) {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'isolated-packages-')))
  t.after(() => rmSync(temp, { recursive: true, force: true }))
  const cwd = join(temp, 'project')
  const directory = join(temp, 'state')
  const repo = git(process.cwd(), 'rev-parse', '--show-toplevel')
  git(temp, 'clone', '-q', '--shared', '--no-checkout', '--', repo, cwd)
  // Reuse two existing local commits to simulate integration without commits or merges.
  const tip = git(cwd, 'rev-parse', 'HEAD')
  const base = git(cwd, 'rev-parse', 'HEAD~1')
  git(cwd, 'switch', '--detach', base)
  git(cwd, 'branch', 'integration-test', base)
  const source = { cwd, path: 'example-plan.md', integrationBranch: 'integration-test' }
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
  const open = (id: string, expected = base) => provisionWorkspace(directory, source, id, expected)
  return { cwd, base, tip, open, directory, source }
}

test('reviewed milestones fan out and merge without advancing the source', { timeout: 180000 }, async t => {
  const { directory, source, cwd, base, open } = await fixture(t, false, `# Expenses
Pure functions only.
## WP1 — Validation
- [ ] T1 — Validate
  - Done when: Valid
## WP2 — Expenses
Own expenses.js.
- [ ] T2 — Record
  - Blocked by: T1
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
    const [runId] = await c.completed({ ...event, runId: worker })
    await c.completed({ ...event, runId, verification: { check, passed: true, evidence: 'checked' } })
  }
  async function approve(pkg: string, file: string) {
    const pending = await c.review(pkg, [file], false)
    while (pending.length) {
      const runId = pending.shift()!
      const { task } = trial.calls.find(call => call.runId === runId)!
      assert.match(task, /Never publish/)
      const digest = task.match(/snapshot: ([a-f0-9]{64})/)![1]
      const draft = { commits: ['Change'], description: 'fixture' }
      pending.push(...await c.completed({ ...event, runId, review: { digest, passed: true, complete: true, evidence: 'checked', draft } }))
    }
    const p = await c.proposal(pkg)
    if (pkg === 'WP1') await assert.rejects(c.integrate({ ...p, tree: 'changed' }), /approve again/)
    return c.integrate(p)
  }
  await open('WP1')
  await implement((await c.start())[0], 'validation.js', 'Valid')
  await assert.rejects(c.proposal('WP1'), /No approved/)
  const first = await approve('WP1', 'validation.js')
  await assert.rejects(c.proposal('WP1'), /already integrated/)
  await open('WP2', first)
  await open('WP3', first)
  const [a, b] = await c.resume()
  await implement(a, 'expenses.js', 'Recorded')
  await implement(b, 'csv.js', 'Imported')
  const second = await approve('WP2', 'expenses.js')
  await assert.rejects(open('WP4', second), /not cleanly integrated/)
  const merged = await approve('WP3', 'csv.js')
  const final = await open('WP4', merged)
  for (const file of ['validation.js', 'expenses.js', 'csv.js']) assert.equal(readFileSync(join(final.cwd, file), 'utf8'), 'fixture')
  assert.equal(git(cwd, 'rev-parse', 'HEAD'), base)
  assert.equal(git(cwd, 'rev-parse', 'integration-test'), base)
  assert.equal(git(cwd, 'status', '--porcelain'), '?? example-plan.md')
})

test('review pipeline gates security and invalidates drafts after edits', { timeout: 90000 }, async t => {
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
  assert.equal(a.branch, 'feat/wp1-save-searches')
  writeFileSync(join(a.cwd, 'example.txt'), 'first task')
  writeFileSync(join(b.cwd, 'example.txt'), 'other package')
  const again = await open('WP1')
  assert.deepEqual(again, a)
  assert.equal(readFileSync(join(again.cwd, 'example.txt'), 'utf8'), 'first task')
  assert.equal(git(cwd, 'status', '--porcelain'), before)
  git(b.cwd, 'switch', '-c', 'unexpected')
  await assert.rejects(open('WP3'), /ownership changed/)
  await assert.rejects(reserveScout(directory, source, 'T4'), /ownership changed/)
  const { request } = await reserveScout(directory, source, 'T2')
  assert.equal(request.cwd, a.cwd)
  assert.ok(request.task.includes(a.cwd))
})

test('existing branches are never adopted or reset', async t => {
  const { cwd, open } = await fixture(t)
  git(cwd, 'branch', 'feat/wp1-save-searches')
  await assert.rejects(open('WP1'), /collision/)
  assert.equal(git(cwd, 'worktree', 'list', '--porcelain').match(/^worktree /gm)?.length, 1)
})

test('a dependent package needs the clean prerequisite tip in the approved target', async t => {
  const { cwd, base, tip, open } = await fixture(t)
  await assert.rejects(open('WP2'), /Waiting for WP1/)
  const a = await open('WP1')
  await assert.rejects(open('WP2'), /not cleanly integrated/)
  git(a.cwd, 'switch', '--detach', tip)
  git(cwd, 'update-ref', `refs/heads/${a.branch}`, tip, base)
  git(a.cwd, 'switch', a.branch)
  await assert.rejects(open('WP2'), /not cleanly integrated/)
  git(cwd, 'update-ref', 'refs/heads/integration-test', tip, base)
  await assert.rejects(open('WP2'), /base changed/)
  const b = await open('WP2', tip)
  assert.equal(git(b.cwd, 'rev-parse', 'HEAD'), tip)
  writeFileSync(join(a.cwd, 'unintegrated.txt'), 'more work')
  await assert.rejects(open('WP2', tip), /not cleanly integrated/)
})
