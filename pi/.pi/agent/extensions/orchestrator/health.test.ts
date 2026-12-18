import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createBroker, services } from './broker.ts'
import { monitor, repeated } from './health.ts'
import { choices } from './scheduler.ts'
import { type Attempt, type Run, type reviewPlan } from './binding.ts'
import { CapacityFull } from './rpc.ts'
import { Pool } from './pool.ts'

test('only consecutive matching failures on the owning bus count and recovery clears the finding', async t => {
  const { broker } = createBroker('test', async () => '')
  let changes = 0
  const tracker = monitor(broker, () => changes++)
  const api = services(broker, () => true)('workspace', {
    install(message?: string) { if (message) throw Error(message) },
    full() { throw new CapacityFull() },
  })
  await broker.start()
  t.after(() => broker.stop())
  for (const msg of ['first', 'first', 'secret', 'secret']) await assert.rejects(api.install(msg))
  assert.deepEqual(tracker.findings(), [])
  await assert.rejects(api.install('secret'))
  await assert.rejects(api.install('secret'))
  for (let i = 0; i < 3; i++) await assert.rejects(api.full())
  assert.equal(changes, 1)
  assert.match(tracker.findings()[0].label, /workspace.install/)
  assert.doesNotMatch(JSON.stringify(tracker.findings()), /secret/)
  await api.install()
  assert.deepEqual(tracker.findings(), [])
  tracker.close()
  assert.equal(broker.localBus.listenerCount('command.receipt'), 0)
})

test('scheduler and worker findings use independent clocks and clear on progress, pause or retirement', async () => {
  const { broker } = createBroker('test', async () => '')
  let time = 0
  const tracker = monitor(broker, () => {}, () => time)
  const runners = [{ id: 'one', label: 'WP1' }, { id: 'two', label: 'WP2' }]
  async function check(at: number, eligible?: string) {
    time = at
    await tracker.sample({ eligible, runners }, async id => id === 'two' ? String(time) : 'same')
    return tracker.findings().map(f => f.action)
  }
  assert.deepEqual(await check(0, 'T1'), [])
  assert.deepEqual(await check(59999, 'T1'), [])
  assert.deepEqual(await check(60000, 'T2'), [])
  assert.deepEqual(await check(120000, 'T2'), ['resume'])
  assert.deepEqual(await check(120001), [])
  assert.deepEqual(await check(299999), [])
  assert.deepEqual(await check(300000), ['activity one'])
  await tracker.sample({ runners }, async () => 'new')
  assert.deepEqual(tracker.findings(), [])
  await check(310000)
  assert.deepEqual(await check(610000), ['activity one'])
  runners.shift()
  assert.deepEqual(await check(620000), [])
  tracker.close()
})

test('automatic correction matches the same blocked check twice and resets on human intervention', () => {
  const a = { packageId: 'WP1', task: 'T1', check: 'saved', state: 'blocked', agent: 'debug', evidence: 'missing' } as Attempt
  const prior = { packageId: 'WP1', task: 'T1', human: false, retired: [a], rounds: [], instruction: 'fix' }
  assert.equal(repeated(a, [prior]), false)
  assert.equal(repeated(a, [prior, prior]), true)
  assert.equal(repeated({ ...a, evidence: 'different' }, [prior, prior]), false)
  assert.equal(repeated(a, [prior, { ...prior, human: true }]), false)
  const packageFix = { ...prior, task: 'WP1' }
  assert.equal(repeated(a, [packageFix, packageFix], 'WP1'), true)
})

test('scheduler checks exclude blocked, unready, paused, unapproved and occupied work', async () => {
  const tree = { packageId: 'WP1', cwd: '/tree' }
  const run = { attempts: [], workspaces: [tree], milestones: [], rounds: [] } as unknown as Run
  const pkg = { id: 'WP1', tasks: [{ id: 'T1', blockers: [] }], blockers: [] as string[] }
  const plan = { packages: [pkg] } as unknown as ReturnType<typeof reviewPlan>
  const count = () => [...choices(run, plan)].length
  assert.equal(count(), 1)
  assert.equal([...choices(run, plan, () => false)].length, 0)
  run.paused = true
  assert.equal(count(), 0)
  run.paused = false
  pkg.blockers.push('WP0')
  assert.equal(count(), 0)
  pkg.blockers.pop()
  run.workspaces[0].pendingSetup = 'token'
  assert.equal(count(), 0)
  delete run.workspaces[0].pendingSetup
  run.attempts.push({ packageId: 'WP1', task: 'T1', state: 'running' } as Attempt)
  assert.equal(count(), 0)
  const pool = new Pool(1)
  pool.register('other', { count: async () => 1, launch: async () => undefined })
  assert.equal(await pool.hasSlot(), false)
  pool.forget('other')
  assert.equal(await pool.hasSlot(), true)
})

test('transcript outages and unchanged transcripts require separate five-minute windows', async () => {
  const { broker } = createBroker('test', async () => '')
  let time = 0
  const tracker = monitor(broker, () => {}, () => time)
  async function check(at: number, error?: string) {
    time = at
    await tracker.sample({ runners: [{ id: 'one', label: 'WP1' }] }, async () => {
      if (error) throw Error(error)
      return 'same'
    })
    return tracker.findings()[0]
  }
  await check(0)
  assert.equal(await check(299999, 'timeout'), undefined)
  assert.equal(await check(300000, 'timeout'), undefined)
  const outage = await check(599999, 'timeout')
  assert.match(outage.label, /unavailable/)
  assert.equal(outage.details[1], 'timeout')
  assert.equal((await check(600000, 'bad\x1bheader')).details[1], 'bad?header')
  assert.equal(await check(600001), undefined)
  assert.match((await check(900001)).label, /No worker activity/)
  tracker.close()
})

test('missing activity is visible and a late reply cannot refresh a closed run', async () => {
  const { broker } = createBroker('test', async () => '')
  let time = 0
  const tracker = monitor(broker, () => {}, () => time)
  const sample = { runners: [{ id: 'one', label: 'WP1' }] }
  const offline = async () => { throw Error('unavailable') }
  await tracker.sample(sample, offline)
  time += 300000
  await tracker.sample(sample, offline)
  assert.match(tracker.findings()[0].label, /unavailable/)
  await tracker.sample(sample, async () => 'ok')
  assert.deepEqual(tracker.findings(), [])
  time += 300000
  const pending = tracker.sample(sample, async () => 'ok')
  tracker.close()
  await pending
  assert.deepEqual(tracker.findings(), [])
})

test('a lost dispatch surfaces once and identical worker failures stop before a third automatic fix', async t => {
  const { testCheckout } = await import('./test-fixture.ts')
  const { trialBus } = await import('./trial-bus.ts')
  const { executionController } = await import('./scheduler.ts')
  const { ensureIntegration } = await import('./integration.ts')
  const { bindPlan, reviewPlan } = await import('./binding.ts')
  const { attention } = await import('./attention.ts')
  const { join } = await import('node:path')
  const { writeFileSync } = await import('node:fs')
  const { temp, cwd } = testCheckout(t)
  const directory = join(temp, 'run')
  const source = { cwd, path: 'example.md' }
  writeFileSync(join(cwd, source.path), '## WP1 — Example\n- [ ] T1 — Task\n  - Done when: ready')
  const plan = reviewPlan(source)
  await bindPlan(directory, source, plan.fingerprint)
  ensureIntegration(directory, source)
  const pool = new Pool(1)
  const trial = trialBus()
  const { broker } = createBroker('test', async () => cwd)
  const register = services(broker, () => true, directory)
  let time = 0
  const tracker = monitor(broker, () => {}, () => time)
  let drop = true
  const controller = executionController(trial.bus, directory, source, pool, undefined, undefined, undefined, {
    dispatch: async (): Promise<string | undefined> => drop ? undefined : scheduler.dispatch(),
  })
  const scheduler = register('scheduler', { dispatch: controller.grant })
  const health = register('health', {
    check: async () => tracker.sample(await controller.health(plan, () => false), async () => 'active'),
  })
  await broker.start()
  t.after(() => { tracker.close(); return broker.stop() })
  await controller.provision('WP1', plan.head)
  await controller.start()
  await health.check()
  time += 60000
  await health.check()
  assert.equal(tracker.findings()[0].action, 'resume')
  assert.equal(trial.calls.length, 0)
  drop = false
  let [worker] = await controller.resume()
  await health.check()
  assert.deepEqual(tracker.findings(), [])
  for (let i = 0; i < 3; i++) {
    const [debug] = await controller.completed({ runId: worker, terminal: 'observed', success: true, summary: 'done' })
    const launched = await controller.completed({ runId: debug, terminal: 'observed', success: false,
      category: 'changes-requested', correctable: true, summary: 'same failure' })
    worker = launched[0]
  }
  assert.equal(worker, undefined)
  const state = await controller.inspect()
  assert.equal(state.corrections.length, 2)
  assert.match(attention(directory, 'Example', plan, state)[0].label, /Repeated failure/)
  await controller.correct('WP1', 'Try another approach')
  assert.ok((await controller.resume())[0])
})

test('a failed grant stays observable until explicit pause or detach', async () => {
  const pool = new Pool(1)
  const member = pool.register('one', {
    count: async () => 0,
    launch: async () => { throw Error('failed grant') },
  })
  assert.equal(member.enabled(), false)
  await assert.rejects(member.dispatch(true), /failed grant/)
  assert.equal(member.enabled(), true)
  member.pause()
  assert.equal(member.enabled(), false)
  await assert.rejects(member.dispatch(true), /failed grant/)
  pool.forget('one')
  assert.equal(member.enabled(), false)
})
