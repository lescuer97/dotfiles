import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { activityDigest, inspectAgent } from '../execution/inspector.ts'
import type { ParentBus } from '../bus/rpc.ts'

test('targets the exact agent and rejects missing or mismatched identities', async () => {
  const events = new EventEmitter()
  let runId = '00000000-0000-0000-0000-000000000001'
  let prefix = ''
  let header = runId
  const bus: ParentBus = {
    on(channel, fn) { events.on(channel, fn); return () => events.off(channel, fn) },
    emit(_, value) {
      const { requestId, params } = value as { requestId: string; params: { id: string; view?: string } }
      assert.equal(params.id, '00000000-0000-0000-0000-000000000001')
      const data = params.view
        ? { details: { mode: 'single' }, text: prefix + 'Run: ' + header + '\nread file\x1b' }
        : { details: { mode: 'single', runId }, text: 'Running' }
      events.emit('subagents:rpc:v1:reply:' + requestId, { version: 1, requestId, success: true, data })
    },
  }
  assert.deepEqual(await inspectAgent(bus, runId), ['Running', '', 'Recent activity', 'read file?'])
  const digest = await activityDigest(bus, runId)
  assert.match(digest, /^[a-f0-9]{64}$/)
  assert.equal(await activityDigest(bus, runId), digest)
  prefix = 'Transcript target: run ' + runId + '\n'
  assert.equal(await activityDigest(bus, runId), digest)
  assert.deepEqual(await inspectAgent(bus, runId), ['Running', '', 'Recent activity', 'read file?'])
  for (const invalid of ['Transcript target: run other', 'unexpected', 'Transcript target: run ' + runId + '\nextra']) {
    prefix = invalid + '\n'
    await assert.rejects(activityDigest(bus, runId), /source/)
  }
  prefix = 'Transcript target: run ' + runId + '\n'
  header = '00000000-0000-0000-0000-0000000000011'
  await assert.rejects(activityDigest(bus, runId), /source/)
  assert.match((await inspectAgent(bus, runId)).join(' '), /unavailable/)
  runId = 'other'
  await assert.rejects(inspectAgent(bus, '00000000-0000-0000-0000-000000000001'), /did not match/)
  assert.equal(events.eventNames().length, 0)
})
