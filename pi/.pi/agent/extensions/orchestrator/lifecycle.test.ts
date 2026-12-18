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
  const { cwd, temp } = testCheckout(t)
  const directory = join(temp, 'run')
  const source = { cwd, path: 'example.md' }
  const markdown = [1, 2].map(n => '## WP' + n + ' — Package\n- [ ] T' + n + ' — Example\n  - Done when: ready\n').join('')
  writeFileSync(join(cwd, source.path), markdown)
  const plan = reviewPlan(source)
  const state: Parameters<typeof phaseFor>[1] = {
    paused: false, milestones: [], retries: [], corrections: [], attempts: [],
    workspaces: plan.packages.map(({ id }) => ({ packageId: id, branch: id, cwd, base: plan.head, gitDir: cwd })),
    reviews: plan.packages.map(({ id }) => ({ packageId: id, round: 1, drafted: true, stale: false, digest: id })),
  }
  const { reviews } = planItem(directory, source, 'Example', markdown, { directory, plan, started: true, state })
  assert.equal(reviews.filter(r => r.action === 'chat').length, 1)
  for (const id of ['WP1', 'WP2']) for (const mode of ['draft', 'milestone'])
    assert.ok(reviews.some(r => r.action === mode + ' ' + id && r.level === 2))
})
