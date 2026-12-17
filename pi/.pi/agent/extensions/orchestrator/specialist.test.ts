import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { testCheckout } from './test-fixture.ts'
import { join } from 'node:path'
import { test } from 'node:test'
import { bindPlan, reviewPlan } from './binding.ts'
import { executionController } from './scheduler.ts'
import { trialBus } from './trial-bus.ts'
import { specialistRequest } from './specialist.ts'

const text = '# Example\n## WP1 — Search\n- [ ] T1 — Save a search\n  - Done when: Saved filters persist'

test('stale preview, changed scope and identical plan in a different checkout fail closed', async t => {
  const { temp, cwd } = testCheckout(t)
  const dir = join(temp, 'state')
  const source = { cwd, path: join(cwd, 'README.md') }
  const other = { cwd: testCheckout(t).cwd, path: 'README.md' }
  writeFileSync(source.path, text)
  writeFileSync(join(other.cwd, other.path), text)
  const { fingerprint } = reviewPlan(source)
  await assert.rejects(bindPlan(dir, other, fingerprint), /reconcile/)
  await bindPlan(dir, source, fingerprint)
  const trial = trialBus()
  await assert.rejects(executionController(trial.bus, dir, other).start(), /Plan or checkout changed/)
  writeFileSync(source.path, text + ' after restart')
  await assert.rejects(executionController(trial.bus, dir, source).start(), /Plan or checkout changed/)
  await assert.rejects(bindPlan(dir, source, reviewPlan(source).fingerprint), /reconcile/)
  assert.deepEqual(trial.calls, [])
})

test('draft Scout uses the restricted profile and independent acceptance contract', () => {
  const request = specialistRequest('scout', '/worktrees/wp1', 'Draft commits', 'plan.md')
  assert.equal(request.agentScope, 'user')
  assert.equal(request.context, 'fresh')
  assert.equal(request.acceptance.level, 'none')
  assert.deepEqual(request.maxOutput, { bytes: 12000, lines: 160 })
})
