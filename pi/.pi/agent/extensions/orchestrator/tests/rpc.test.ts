import assert from 'node:assert/strict'
import { test } from 'node:test'
import { call, Unconfirmed, type ParentBus } from '../bus/rpc.ts'

const key = { version: 1, requestId: 'current' }
const success = { ...key, success: true, data: { details: { runId: 'runner' } } }

function fixture(...frames: unknown[]) {
  let reply: ((value: unknown) => void) | undefined
  let sends = 0
  const bus: ParentBus = {
    on(channel, fn) {
      assert.equal(channel, 'subagents:rpc:v1:reply:current')
      reply = fn
      return () => { reply = undefined }
    },
    emit() {
      sends++
      for (const frame of frames) reply?.(frame)
    },
  }
  return { bus, check() { assert.equal(sends, 1); assert.equal(reply, undefined) } }
}

test('irrelevant replies cannot settle the current call and late duplicates cannot change it', async () => {
  const { bus, check } = fixture(null, [], 'bad', { ...success, requestId: 'old', success: false },
    { ...success, version: 2, success: false }, success, { ...key, success: false })
  assert.deepEqual(await call(bus, key.requestId, 'spawn', {}), success.data.details)
  check()
})

test('a malformed matching reply is unconfirmed and never a capacity retry or success', async () => {
  const error = { code: 'execution_failed', message: 'Active async run capacity exhausted: 1/1 used.' }
  for (const patch of [{ success: 'false', error }, { success: false, error: null },
    { success: true, error }, { success: false, data: success.data, error },
    { success: true, data: [] }, { success: true, data: { details: 'bad' } },
    { success: true, data: { details: [] } }, { ...success, method: 'stop' }]) {
    const { bus, check } = fixture({ ...key, ...patch }, success)
    await assert.rejects(call(bus, key.requestId, 'spawn', {}), Unconfirmed)
    check()
  }
})

test('an absent worker bus times out once and releases the reply listener', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { bus, check } = fixture()
  const pending = call(bus, key.requestId, 'steer', {})
  t.mock.timers.tick(15001)
  await assert.rejects(pending, Unconfirmed)
  check()
})
