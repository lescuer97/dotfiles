import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { mergeGate } from '../review/merge-gate.ts'
import { Pool } from '../execution/pool.ts'
import type { MergeEvidence } from '../review/pull-requests.ts'

test('first grant verifies merges outside the pool and discards stale results on pause or slot loss', async () => {
  const pool = new Pool(1)
  const tree = { packageId: 'WP2', base: 'a', branch: 'wp2', cwd: '/wp2', gitDir: 'admin' }
  const checks: ((result: MergeEvidence) => void)[] = []
  const updates: string[] = []
  const verified: MergeEvidence = { kind: 'verified', merged: new Set(['WP1']) }
  let occupied = 1, launches = 0
  const gate = mergeGate(() => new Promise(resolve => checks.push(resolve)),
    async () => pool.enqueue(() => member.dispatch()),
    result => updates.push(result.state === 'refreshed' ? result.state : result.reason))
  const member = pool.register('plan', {
    count: async () => occupied + launches,
    invalidate: gate.clear,
    async launch() {
      if (!gate.eligible(tree, [], ['WP1'], 'plan')) return
      launches++
      return 'worker'
    },
  })
  const grant = () => pool.enqueue(() => member.dispatch(true))
  await grant()
  assert.equal(checks.length, 0)
  occupied = 0
  await grant()
  await grant()
  assert.equal(checks.length, 1)
  checks[0]({ kind: 'waiting', merged: new Set() })
  await setImmediate()
  assert.match(updates[0], /WP2.*WP1.*Check merges/)
  assert.equal(launches, 0)

  await grant()
  member.pause()
  checks[1](verified)
  await setImmediate()
  await grant()
  occupied = 1
  checks[2](verified)
  await setImmediate()
  occupied = 0
  await grant()
  assert.equal(launches, 0)
  checks[3](verified)
  await setImmediate()
  assert.equal(launches, 1)
  assert.equal(updates.at(-1), 'refreshed')
})

test('a failed dispatch after permit consumption is reported once as a launch failure', async () => {
  const tree = { packageId: 'WP2', base: 'a', branch: 'wp2', cwd: '/wp2', gitDir: 'admin' }
  const updates: unknown[] = []
  const gate = mergeGate(async () => ({ kind: 'verified', merged: new Set(['WP1']) }),
    async () => {
      assert.equal(gate.eligible(tree, [], ['WP1'], 'plan'), true)
      throw Error('spawn unconfirmed')
    }, result => updates.push(result))
  assert.equal(gate.eligible(tree, [], ['WP1'], 'plan'), false)
  await setImmediate()
  assert.deepEqual(updates, [{ state: 'failed', cwd: '/wp2', reason: 'WP2 · Error: spawn unconfirmed' }])
})
