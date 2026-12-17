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
