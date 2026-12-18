import { CapacityFull } from './rpc.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Pool } from './pool.ts'

function plan(pool: Pool, key: string, initial = 0) {
  let live = initial
  const stop = new AbortController()
  const member = pool.register(key, {
    count: async () => live,
    launch: async () => key + ++live,
    signal: stop.signal,
  })
  return {
    active: () => live,
    detach: () => stop.abort(),
    pause: member.pause,
    start: () => pool.enqueue(() => member.dispatch(true)),
    finish: () => pool.enqueue(() => { live--; return member.dispatch() }),
  }
}

test('reallocate slots to waiting plans on completion, including while paused', async () => {
  const pool = new Pool()
  const a = plan(pool, 'a')
  const b = plan(pool, 'b')
  await Promise.all([a.start(), b.start()])
  assert.deepEqual([a.active(), b.active()], [8, 0])
  await Promise.all([a.finish(), a.finish()])
  assert.deepEqual([a.active(), b.active()], [6, 2])
  a.pause()
  await a.finish()
  assert.deepEqual([a.active(), b.active()], [5, 3])
})

test('paused and detached uncertain attempts consume capacity until reconciled', async () => {
  const pool = new Pool(2)
  const a = plan(pool, 'a', 1)
  a.detach()
  const b = plan(pool, 'b')
  assert.deepEqual(await b.start(), ['b1'])
  const recovered = plan(pool, 'a', 1)
  await recovered.finish()
  assert.deepEqual([recovered.active(), b.active()], [0, 2])
})

test('single slot rotates across three queued plans', async () => {
  const pool = new Pool(1)
  const plans = ['a', 'b', 'c'].map(key => plan(pool, key))
  await Promise.all(plans.map(p => p.start()))
  for (const p of plans) {
    assert.equal(p.active(), 1)
    await p.finish()
  }
  assert.equal(plans[0].active(), 1)
})

test('no automatic retry after uncertain launch', async () => {
  const pool = new Pool(1)
  let calls = 0
  const member = pool.register('a', {
    count: async () => calls,
    launch: async () => { calls++; throw Error('uncertain') },
  })
  await assert.rejects(pool.enqueue(() => member.dispatch(true)), /uncertain/)
  assert.deepEqual(await plan(pool, 'b').start(), [])
  assert.equal(calls, 1)
})

test('confirmed capacity rejection backs off three times and resumes only on manual retry', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const pool = new Pool(1)
  let calls = 0
  let full = true
  const member = pool.register('plan', {
    count: async () => 0,
    launch: async () => {
      calls++
      if (full) throw new CapacityFull()
      return 'runner'
    },
  })
  const dispatch = () => pool.enqueue(() => member.dispatch(true))
  const tick = async (ms: number) => {
    t.mock.timers.tick(ms)
    await pool.enqueue(async () => {})
  }
  await dispatch()
  for (const delay of [2000, 5000, 15000]) {
    const before = calls
    assert.equal(pool.capacity('plan'), 'waiting')
    await tick(delay - 1)
    await dispatch()
    assert.equal(calls, before)
    await tick(1)
    assert.equal(calls, before + 1)
  }
  assert.equal(pool.capacity('plan'), 'exhausted')
  await tick(60000)
  await dispatch()
  assert.equal(calls, 4)
  member.pause()
  full = false
  assert.deepEqual(await dispatch(), ['runner'])
  assert.equal(pool.capacity('plan'), undefined)
})

test('timer and slot notification race, pause and detach cannot duplicate a launch', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const mode of ['race', 'pause', 'abort', 'forget']) {
    const pool = new Pool(1)
    const stop = new AbortController()
    let active = 0, calls = 0
    const member = pool.register('plan', {
      signal: stop.signal,
      count: async () => active,
      launch: async () => {
        if (!calls++) throw new CapacityFull()
        active++
        return 'runner'
      },
    })
    await pool.enqueue(() => member.dispatch(true))
    if (mode === 'pause') member.pause()
    if (mode === 'abort') stop.abort()
    if (mode === 'forget') pool.forget('plan')
    t.mock.timers.tick(2000)
    await pool.enqueue(() => member.dispatch())
    assert.equal(calls, mode === 'race' ? 2 : 1)
    assert.equal(pool.capacity('plan'), undefined)
  }
})

test('a released slot dispatches through the receiving plan and rechecks its trust', async t => {
  const { createBroker, services } = await import('./broker.ts')
  const { trialBus } = await import('./trial-bus.ts')
  const { executionController } = await import('./scheduler.ts')
  const { ensureIntegration } = await import('./integration.ts')
  const { bindPlan, reviewPlan } = await import('./binding.ts')
  const { testCheckout } = await import('./test-fixture.ts')
  const { join } = await import('node:path')
  const { writeFileSync } = await import('node:fs')
  const { temp, cwd } = testCheckout(t)
  const directory = join(temp, 'run')
  const source = { cwd, path: 'example.md' }
  writeFileSync(join(cwd, source.path), '## WP1 — Example\n- [ ] T1 — Task\n  - Done when: ready')
  const approved = reviewPlan(source)
  await bindPlan(directory, source, approved.fingerprint)
  ensureIntegration(directory, source)
  const pool = new Pool(1)
  const a = plan(pool, 'A')
  await a.start()
  const trial = trialBus()
  let trusted = true
  const { broker } = createBroker('B', async () => cwd)
  const register = services(broker, () => trusted, directory)
  const receipts: string[] = []
  const failures: string[] = []
  broker.localBus.on('command.receipt', r => receipts.push(r.action + ' ' + r.outcome))
  const controller = executionController(trial.bus, directory, source, pool, undefined, undefined, undefined, {
    dispatch: (): Promise<string | undefined> => scheduler.dispatch(),
    failed: error => failures.push(String(error)),
  })
  const scheduler = register('scheduler', { dispatch: controller.grant })
  await broker.start()
  t.after(() => broker.stop())
  await controller.provision('WP1', approved.head)
  await controller.start()
  assert.deepEqual(receipts, [])
  const c = plan(pool, 'C')
  await c.start()
  trusted = false
  await a.finish()
  assert.deepEqual(receipts, ['scheduler.dispatch rejected'])
  assert.equal(c.active(), 1)
  assert.match(failures[0], /unavailable/)
  assert.equal(trial.calls.length, 0)
  assert.deepEqual((await controller.inspect()).attempts, [])
  trusted = true
  await assert.rejects(scheduler.dispatch(), /No current scheduler grant/)
  await controller.start()
  await c.finish()
  assert.equal(trial.calls.length, 1)
  assert.equal(receipts.at(-1), 'scheduler.dispatch completed')
})

test('deferred merge checks stop showing capacity waits without resetting the retry budget', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const pool = new Pool(1)
  let deferred = false
  const states: (string | undefined)[] = []
  const member = pool.register('plan', {
    count: async () => 0,
    launch: async () => {
      if (deferred) return undefined
      throw new CapacityFull()
    },
    changed: () => states.push(pool.capacity('plan')),
  })
  await pool.enqueue(() => member.dispatch(true))
  for (const delay of [2000, 5000, 15000]) {
    assert.equal(states.at(-1), 'waiting')
    deferred = true
    t.mock.timers.tick(delay)
    await pool.enqueue(async () => {})
    assert.equal(states.at(-1), undefined)
    deferred = false
    await pool.enqueue(() => member.dispatch())
  }
  assert.equal(pool.capacity('plan'), 'exhausted')
})
