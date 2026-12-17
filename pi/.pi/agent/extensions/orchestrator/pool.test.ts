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
