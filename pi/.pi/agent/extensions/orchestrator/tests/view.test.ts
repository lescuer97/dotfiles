import { test } from 'node:test'
import assert from 'node:assert/strict'
import { planRows } from '../ui/view.ts'

test('only eligible package actions are available and live agents can be addressed', () => {
  const plan = { cwd: '/', path: 'README.md', head: 'abcd', target: 'HEAD', fingerprint: 'fp', packages: [
    { id: 'WP1', title: 'Search', context: '', blockers: [], tasks: [{ id: 'T1', title: 'Find', doneWhen: 'Found', blockers: [] }] },
    { id: 'WP2', title: 'Save', context: '', blockers: ['WP1'], tasks: [{ id: 'T2', title: 'Save', doneWhen: 'Saved', blockers: ['T1'] }] },
  ] }
  const state: Parameters<typeof planRows>[1] = { corrections: [], retries: [], paused: false, attempts: [], reviews: [], milestones: [], workspaces: [] }
  const actions = () => planRows(plan, state).map(r => r.action).filter(Boolean)
  assert.deepEqual(actions(), [])
  state.workspaces.push({ packageId: 'WP1', branch: 'a', base: 'base', cwd: '/', gitDir: '.git' })
  state.attempts.push({ requestId: 'r', runId: 'agent', packageId: 'WP1', task: 'T1', agent: 'worker', state: 'running', check: 'Found' })
  assert.ok(actions().includes('steer agent'))
  assert.ok(!actions().includes('retry T1'))
  state.attempts[0].state = 'blocked'
  assert.equal(planRows(plan, state).find(r => r.id === 'r')?.action, 'activity agent')
  assert.ok(actions().includes('retry T1'))
  assert.ok(actions().includes('reverify T1'))
  state.attempts[0].state = 'verified'
  assert.ok(!actions().includes('reverify T1'))
  assert.ok(!actions().includes('steer agent'))
  assert.ok(actions().includes('review WP1'))
  assert.ok(actions().includes('review WP1 docs'))
  state.reviews.push({ packageId: 'WP1', round: 1, drafted: true, stale: true, digest: 'abc' })
  assert.ok(!actions().includes('milestone WP1'))
  state.reviews[0].stale = false
  assert.ok(actions().includes('milestone WP1'))
  state.milestones.push({ packageId: 'WP1', branch: 'a', tip: 'abcd', target: 'base', commitCount: 1 })
  const rows = planRows(plan, state)
  assert.equal(rows[rows.findIndex(r => r.id === 'WP1') + 1]?.action, 'followup WP1')
  assert.ok(!actions().includes('milestone WP1'))
})
