import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { testCheckout } from './test-fixture.ts'
import { bindPlan, git, reviewPlan } from './binding.ts'
import { trialBus } from './trial-bus.ts'
import { ensureIntegration } from './integration.ts'
import { executionController } from './scheduler.ts'

test('corrections stop after three attempts and require human input before resuming', {timeout: 90000}, async t => {
  const { temp: root, cwd } = testCheckout(t)
  git(cwd, 'switch', '--detach', 'HEAD')
  mkdirSync(join(cwd, 'src'), {recursive:true})
  writeFileSync(join(cwd, 'src/helper.ts'), 'export const limit = 1')
  git(cwd, 'add', 'src/helper.ts')
  git(cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'fixture')
  const source = {cwd, path: 'example.md'}
  writeFileSync(join(cwd, source.path), '## WP1 — Save\n- [ ] T1 — Save filters\n  - Done when: Filters persist\n')
  const plan = reviewPlan(source)
  const directory = join(root, 'state')
  await bindPlan(directory, source, plan.fingerprint)
  ensureIntegration(directory, source)
  const trial = trialBus()
  const { bus, calls } = trial
  const controller = executionController(bus, directory, source)
  const tree = await controller.provision('WP1', plan.head)
  let [worker] = await controller.start()
  const success = { terminal:'observed' as const, success:true, summary:'done' }
  const fail = { ...success, success:false, correctable:true, category:'changes-requested' as const, summary:'missing filter' }
  writeFileSync(join(tree.cwd, 'filters.txt'), 'new')
  for (let n = 0; n < 4; n++) {
    const [debug] = await controller.completed({...success, runId: worker})
    assert.equal(calls.at(-1)?.agent, 'debug')
    if (!n) await controller.pause()
    const launched = await controller.completed({...fail, summary: 'missing filter ' + n, runId: debug})
    if (!n) assert.deepEqual(launched, [])
    worker = (n ? launched : await controller.resume())[0]
    if (n < 3) {
      assert.equal(calls.at(-1)?.agent, 'worker')
      assert.match(calls.at(-1)!.task, /missing filter/)
    } else assert.equal(worker, undefined)
  }
  assert.equal((await controller.inspect()).corrections?.length, 3)
  await controller.correct('WP1', 'Keep original order')
  assert.equal((await controller.inspect()).paused, true)
  const [retry] = await controller.resume()
  assert.match(calls.at(-1)!.task, /Keep original order/)
  const [check] = await controller.completed({...success, runId: retry})
  await controller.completed({...success, runId: check, verification:{check:'Filters persist', passed:true,evidence:'tested'}})
  const [simplify] = await controller.review('WP1',['filters.txt'], false)
  const finish = async (id: string) => {
    const digest = calls.find(c=>c.runId===id)!.task.match(/snapshot: ([a-f0-9]{64})/)![1]
    return controller.completed({...success,runId:id,review:{digest,passed:true,complete:true,evidence:'ok'}})
  }
  const [final] = await finish(simplify)
  const [standards,spec] = await finish(final)
  assert.deepEqual(await controller.completed({...fail,runId: standards}), [])
  await assert.rejects(controller.correct('WP1','try again'), /idle/)
  await controller.completed({...fail,runId:spec,category:'permission'})
  const blocked = (await controller.inspect()).attempts.find(a => a.runId === spec)!
  await controller.reviewStep(blocked.requestId)
  trial.full = true
  assert.deepEqual(await controller.resume(), [])
  trial.full = false
  const [retried] = await controller.start()
  assert.match(calls.at(-1)!.task,/Stage: spec;/)
  const [correction] = await finish(retried)
  assert.ok(correction)
  assert.equal(calls.at(-1)?.agent, 'worker')
  assert.match(calls.at(-1)!.task, /missing filter/)
  assert.equal((await controller.inspect()).milestones.length, 0)
  const [scope] = await controller.completed({...fail,runId:correction,category:'changes-requested',requestScope:true})
  assert.equal(calls.at(-1)?.agent,'reviewer')
  assert.match(calls.at(-1)!.task,/Stage: scope;/)
  const digest = calls.at(-1)!.task.match(/snapshot: ([a-f0-9]{64})/)![1]
  const decision = {digest,passed:true,complete:true,evidence:'trace helper',extraPaths:[{path:'src/helper.ts',reason:'Adjust the shared limit'}]}
  const [expanded] = await controller.completed({...success,runId:scope,review:decision})
  assert.match(calls.at(-1)!.task,/Approved paths: .*src\/helper.ts/)
  assert.match(calls.at(-1)!.task,/authorized across this package: 1/)
  assert.match(calls.at(-1)!.task,/Adjust the shared limit/)
  writeFileSync(join(tree.cwd, 'src/helper.ts'), 'export const limit = 2')
  const [recheck] = await finish(expanded)
  assert.equal(calls.at(-1)?.agent,'debug')
  assert.match(calls.at(-1)!.task,/Approved paths: .*src\/helper.ts/)
  await controller.completed({...success,runId:recheck,success:false,category:'permission'})
  assert.equal((await controller.inspect()).attempts.at(-1)?.state,'blocked')
  await controller.repaired('WP1', 'Recovered access')
  assert.equal((await controller.inspect()).paused,true)
})

test('a same-package conflict gets independent diagnosis, a scoped repair and fresh regression checks', {timeout: 90000}, async t => {
  const { temp: root, cwd } = testCheckout(t)
  git(cwd, 'switch', '--detach', 'HEAD')
  const source = {cwd, path: 'example.md'}
  const markdown = `# Keep saved filters private
## WP1 — Save and reopen
- [ ] T1 — Save for the current owner
  - Done when: Owner scope persists
- [ ] T2 — Reopen by ID
  - Blocked by: T1
  - Done when: Reopen saved filters
- [ ] T3 — Show recent entries
  - Blocked by: T2
  - Done when: Recent entries appear
## WP2 — Separate export
- [ ] T4 — Export records
  - Done when: Export is complete`
  writeFileSync(join(cwd, source.path), markdown)
  const plan = reviewPlan(source)
  const dir = join(root, 'state')
  await bindPlan(dir, source, plan.fingerprint)
  ensureIntegration(dir, source)
  const trial = trialBus()
  trial.observed = true
  const { bus, calls } = trial
  let c = executionController(bus, dir, source)
  const tree = await c.provision('WP1', plan.head)
  const respond = async (agent: string, body: object) => {
    const job = calls.at(-1)!
    assert.equal(job.agent, agent)
    assert.equal(job.cwd, tree.cwd)
    assert.ok(await c.native(job.runId, { runId: job.runId, toolCallId: job.toolCallId, mode:'single',
      success:true, state:'complete', results:[{agent, success:true, output:JSON.stringify(body)}] }))
  }
  const pass = (check: string) => respond('debug', {check, passed:true, evidence:'fixture passed'})
  await c.start()
  await respond('worker', {implemented:true, summary:'saved for owner'})
  const before = calls.length
  await respond('debug', {check:'Owner scope persists', passed:false, category:'permission', need:'network', evidence:'Remote fixtures unavailable'})
  assert.equal(calls.length, before)
  const blocker = (await c.inspect()).attempts.at(-1)!
  await c.steerBlocked(blocker.requestId, {instructions:'Use offline fixtures only'}, true)
  assert.match(calls.at(-1)!.task, /T1 operator-approved verification exception: "Use offline fixtures only"/)
  await pass('Owner scope persists')
  assert.match((await c.inspect()).attempts.at(-1)!.evidence!, /exception excluded evidence/)
  await c.retry('T1', true)
  await c.resume()
  await pass('Owner scope persists')
  assert.match(calls.at(-1)!.task, /T1 \[verified\]/)
  await respond('worker', {implemented:false, category:'changes-requested', summary:'T1 key omits lookup ID'})
  assert.match(calls.at(-1)!.task, /T1 key omits lookup ID/)
  await c.pause()
  await respond('debug', {check:'Reopen saved filters', passed:false, category:'changes-requested', evidence:'Shared key requires owner and ID'})
  c = executionController(bus, dir, source)
  await c.resume()
  const fix = calls.at(-1)!.task
  assert.match(fix, /Keep saved filters private/)
  assert.match(fix, /Owner scope persists/)
  assert.match(fix, /Shared key requires owner and ID/)
  assert.doesNotMatch(fix, /Separate export/)
  await respond('worker', {implemented:true, summary:'scoped lookup by owner and ID'})
  const state = await c.inspect()
  assert.ok(state.corrections?.[0].retired.some(a => a.task === 'T1' && a.state === 'verified'))
  assert.ok(!state.attempts.some(a => a.state === 'verified'))
  assert.match(calls.at(-1)!.task, /^T1 /m)
  assert.doesNotMatch(calls.at(-1)!.task, /T1 operator-approved verification exception/)
  assert.doesNotMatch(calls.at(-1)!.task, /T2 operator-approved/)
  await pass('Owner scope persists')
  assert.match(calls.at(-1)!.task, /^T2 /m)
  await pass('Reopen saved filters')
  assert.match(calls.at(-1)!.task, /^T3 /m)
  const count = calls.length
  await respond('worker', {implemented:false, category:'ambiguity', summary:'Privacy policy requires an owner decision'})
  assert.equal(calls.length, count)
  assert.equal((await c.inspect()).attempts.at(-1)?.state, 'blocked')
  assert.equal(readFileSync(join(cwd, source.path),'utf8'), markdown)
})
