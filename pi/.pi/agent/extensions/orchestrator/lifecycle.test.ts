import { test } from 'node:test'
import assert from 'node:assert/strict'
import { phaseFor } from './lifecycle.ts'
import { parsePlan } from './plan.ts'

test('queued plans, paused runs and final review have distinct states', () => {
  const plan={cwd:'/',path:'README.md',target:'HEAD',head:'head',fingerprint:'version',
    packages:parsePlan('## WP1 — Example\n- [ ] T1 — Task\n  - Done when: ready')}
  const state:Parameters<typeof phaseFor>[1]={attempts:[],reviews:[],workspaces:[],milestones:[],corrections: [], retries: [], paused:false}
  assert.equal(phaseFor(plan,state,false),'ready')
  assert.equal(phaseFor(plan,state,true),'running')
  state.paused=true
  assert.equal(phaseFor(plan,state,true),'paused')
  state.milestones.push({packageId:'WP1',branch:'done',tip:'tip',target:'head',commitCount:1})
  assert.equal(phaseFor(plan,state,false),'final')
})

test('two pending reviews share a single plan chat and expose package actions directly', async t => {
  const { testCheckout } = await import('./test-fixture.ts')
  const { writeFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  const { reviewPlan } = await import('./binding.ts')
  const { planItem } = await import('./lifecycle.ts')
  const { sections } = await import('./sections.ts')
  const { cwd, temp } = testCheckout(t)
  const directory = join(temp, 'run')
  const source = { cwd, path: 'example.md' }
  const markdown = [1, 2].map(n => '## WP' + n + ' — Package\n- [ ] T' + n + ' — Example\n  - Done when: ready\n').join('')
  writeFileSync(join(cwd, source.path), markdown)
  const plan = reviewPlan(source)
  const state: Parameters<typeof phaseFor>[1] = {
    paused: false, milestones: [], retries: [], corrections: [], attempts: [],
    workspaces: plan.packages.map(({ id }) => ({ packageId: id, branch: id, cwd, base: plan.head, gitDir: cwd })),
    reviews: [{ packageId: 'WP1', round: 1, drafted: true, stale: false, digest: 'WP1' },
      { packageId: 'WP2', round: 1, drafted: false, noChange: true, stale: false, digest: undefined }],
  }
  const item = planItem(directory, source, 'Example', markdown, { directory, plan, started: true, state })
  const { reviews } = item
  assert.equal(reviews.filter(r => r.action === 'chat').length, 1)
  for (const action of ['changes WP1', 'draft WP1', 'milestone WP1', 'changes WP2', 'draft WP2', 'milestone WP2 clean'])
    assert.ok(reviews.some(r => r.action === action && r.level === 2))
  const sidebar = sections([item])
  const queue = sidebar.slice(sidebar.findIndex(r => r.id === 'section:queue') + 1,
    sidebar.findIndex(r => r.id === 'section:running'))
  assert.ok(queue.some(r => r.id === directory + ':inbox-changes WP1' &&
    r.action === 'changes WP1' && r.label === 'Request changes' && r.level === 3))
})

test('a started plan with zero attempts offers a manual retry only after exhaustion', async t => {
  const { testCheckout } = await import('./test-fixture.ts')
  const { writeFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  const { reviewPlan } = await import('./binding.ts')
  const { planItem } = await import('./lifecycle.ts')
  const { cwd, temp } = testCheckout(t)
  const directory = join(temp, 'run')
  const source = { cwd, path: 'example.md' }
  const markdown = '## WP1 — Example\n- [ ] T1 — Task\n  - Done when: ready'
  writeFileSync(join(cwd, source.path), markdown)
  const plan = reviewPlan(source)
  const state: Parameters<typeof phaseFor>[1] = {
    paused: false, milestones: [], retries: [], corrections: [], attempts: [], reviews: [],
    workspaces: [{ packageId: 'WP1', branch: 'WP1', cwd, base: plan.head, gitDir: cwd }],
  }
  const rows = (capacity?: 'waiting' | 'exhausted') =>
    planItem(directory, source, 'Example', markdown, { directory, plan, started: true, state, capacity }).rows
  assert.ok(rows('waiting').some(r => r.label === 'Waiting for capacity'))
  assert.ok(!rows('waiting').some(r => r.action === 'resume'))
  assert.equal(rows('exhausted').find(r => r.action === 'resume')?.label, 'Retry dispatch')
  assert.ok(!rows().some(r => r.label === 'Waiting for capacity'))
  state.attempts.push({ requestId: 'r', packageId: 'WP1', task: 'T1', agent: 'worker', state: 'uncertain', check: 'ready' })
  assert.equal(rows().find(r => r.action === 'resume')?.label, 'Resume')
  state.paused = true
  assert.equal(rows('exhausted').find(r => r.action === 'resume')?.label, 'Resume')
})
