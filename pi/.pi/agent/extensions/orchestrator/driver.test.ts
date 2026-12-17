import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { connect } from './driver.ts'

test('observer requests go only to the current driver, once and in order', async t => {
  const project = mkdtempSync(join(tmpdir(), 'pi-driver-'))
  const seen: string[] = []
  const driver = connect(project, async (path, action, message) => {
    seen.push(action)
    if (action === 'bad') throw Error('invalid action')
    return path + message
  })
  const observer = connect(project, async () => assert.fail())
  t.after(() => { observer.close(); driver.close() })
  assert.equal(driver.owner, true)
  assert.equal(observer.owner, false)
  assert.deepEqual(await Promise.all(['a', 'b'].map(x => observer.request('plan', x, x))), ['plana', 'planb'])
  await assert.rejects(observer.request('plan', 'bad'), /invalid action/)
  assert.deepEqual(seen, ['a', 'b', 'bad'])
  const queued = observer.request('plan', 'late')
  driver.close()
  const replacement = connect(project, async () => assert.fail())
  t.after(() => { replacement.close(); rmSync(project, { recursive: true, force: true }) })
  assert.equal(replacement.owner, true)
  await assert.rejects(queued, /disconnected/)
  await assert.rejects(observer.request('plan', 'late'), /disconnected/)
  observer.close()
  await assert.rejects(observer.request('plan', 'late'), /disconnected/)
})
