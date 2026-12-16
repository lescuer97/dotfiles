import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { bindPlan, reviewPlan } from './binding.ts'
import { dispatchScout, reconcileScout } from './rpc.ts'
import { trialBus } from './trial-bus.ts'
import { inspectReservations, recordLaunch, reserveScout } from './specialist.ts'

const text = '# Example\n## WP1 — Search\n- [ ] T1 — Save a search\n  - Done when: Saved filters persist'

function fixture(t: TestContext) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'plan-test-')))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const dir = join(base, 'state')
  function checkout(name: string) {
    const cwd = join(base, name)
    // Use the current commit without copying files, making commits or touching the source checkout.
    const repo = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trimEnd()
    execFileSync('git', ['clone', '-q', '--shared', '--no-checkout', '--', repo, cwd])
    const path = join(cwd, 'README.md')
    writeFileSync(path, text)
    return { cwd, path }
  }
  const source = checkout('project')
  const { fingerprint } = reviewPlan(source)
  return { dir, source, fingerprint, checkout }
}

test('parent receives a restricted user profile and the approved workspace', async t => {
  const { dir, source, fingerprint } = fixture(t)
  await assert.rejects(reserveScout(dir, source, 'T1'), /Unapproved/)
  await bindPlan(dir, source, fingerprint)
  await assert.rejects(reserveScout(dir, source, 'T99'), /Unknown plan task/)
  const { request } = await reserveScout(dir, source, 'T1')
  assert.match(request.task, /T1: Save a search/)
  assert.match(request.task, /Saved filters persist/)
  assert.deepEqual(request, {
    agent: 'scout', cwd: source.cwd, task: request.task,
    options: { agentScope: 'user', context: 'fresh', maxOutput: { bytes: 12000, lines: 160 } },
  })
})

test('lost launch reply is discoverable; progress survives reopening without redispatch', async t => {
  const { dir, source, fingerprint } = fixture(t)
  await bindPlan(dir, source, fingerprint)
  const { id, requestId } = await reserveScout(dir, source, 'T1')
  assert.deepEqual(await inspectReservations(dir), [{ task: 'T1', id, requestId, runId: null }])
  await assert.rejects(recordLaunch(dir, id, ''), /Invalid run ID/)
  await assert.rejects(reserveScout(dir, source, 'T1'), /Unresolved dispatch/)
  const run = randomUUID()
  assert.equal(await recordLaunch(dir, id, run), run)
  assert.equal(await recordLaunch(dir, id, run), run)
  await assert.rejects(recordLaunch(dir, id, randomUUID()), /Conflicting receipt/)
  assert.deepEqual(await bindPlan(dir, source, fingerprint), [{ task: 'T1', id, requestId }])
  assert.deepEqual(await inspectReservations(dir), [{ task: 'T1', id, requestId, runId: run }])
  await assert.rejects(reserveScout(dir, source, 'T1'), /already reserved/)
})

test('stale preview, changed scope and identical plan in a different checkout fail closed', async t => {
  const { dir, source, fingerprint, checkout } = fixture(t)
  const other = checkout('other')
  await assert.rejects(bindPlan(dir, other, fingerprint), /reconcile/)
  await bindPlan(dir, source, fingerprint)
  await assert.rejects(reserveScout(dir, other, 'T1'), /changed checkout/)
  writeFileSync(source.path, text + ' after restart')
  await assert.rejects(reserveScout(dir, source, 'T1'), /changed checkout/)
  await assert.rejects(bindPlan(dir, source, reviewPlan(source).fingerprint), /reconcile/)
  assert.deepEqual(await inspectReservations(dir), [])
})

for (const lost of [false, true]) {
  test(`RPC launch with ${lost ? 'lost' : 'confirmed'} reply never spawns twice`, async t => {
    const { dir, source, fingerprint } = fixture(t)
    await bindPlan(dir, source, fingerprint)
    const trial = trialBus()
    trial.loseReply = lost
    const launch = dispatchScout(trial.bus, dir, source, 'T1')
    if (lost) await assert.rejects(launch, /lost acknowledgement/)
    else assert.equal(await launch, trial.calls[0].runId)
    assert.equal(trial.calls[0].agent, 'scout')
    assert.equal(await reconcileScout(trial.bus, dir, 'T1'), trial.calls[0].runId)
    assert.deepEqual(trial.methods, lost ? ['spawn', 'status'] : ['spawn'])
    assert.equal(trial.listeners.size, 0)
  })
}
