import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { temporaryDirectory } from './test-fixture.ts'
import { record } from './chat.ts'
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

test('controls and snapshots pass slow chat while each plan keeps conversation order', async t => {
  const project = mkdtempSync(join(tmpdir(), 'pi-driver-'))
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const seen: string[] = []
  const owner = connect(project, async (_, action, message) => {
    seen.push(message ?? action)
    if (message === 'first') await gate
    return message ?? action
  })
  const a = connect(project, async () => assert.fail())
  const b = connect(project, async () => assert.fail())
  t.after(() => { a.close(); b.close(); owner.close(); rmSync(project, { recursive: true, force: true }) })
  const first = a.request('plan', 'chat', 'first')
  const second = b.request('plan', 'chat', 'second')
  assert.deepEqual(await Promise.all([
    b.request('plan', 'pause'), b.request('plan', 'steer active'), b.request('', 'snapshot'),
    b.request('other', 'chat', 'independent'),
  ]), ['pause', 'steer active', 'snapshot', 'independent'])
  assert.deepEqual(seen.filter(x => ['first', 'second'].includes(x)), ['first'])
  release()
  assert.deepEqual(await Promise.all([first, second]), ['first', 'second'])
  assert.equal(seen.length, 6)
})

test('queued expiry differs from accepted chat expiry and late replies retain the request identity', async t => {
  const project = mkdtempSync(join(tmpdir(), 'pi-driver-'))
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  let release!: () => void
  const owner = connect(project, async (_, action, message) => {
    if (action !== 'chat') return action
    record(project, 'You', message!)
    await new Promise<void>(resolve => { release = resolve })
    record(project, 'Orchestrator', 'reply')
    return 'reply'
  })
  const client = connect(project, async () => assert.fail())
  t.after(() => { client.close(); owner.close(); rmSync(project, { recursive: true, force: true }) })
  const transcript = () => readFileSync(join(project, 'conversation.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  const first = client.request('plan', 'chat', 'first')
  await client.request('', 'version')
  const queued = client.request('plan', 'chat', 'waiting')
  now += 150_000
  await assert.rejects(queued, /expired in queue/)
  release()
  assert.equal(await first, 'reply')
  const late = client.request('plan', 'chat', 'late')
  await client.request('', 'version')
  now += 196_000
  const id = transcript()[2].requestId
  assert.ok(id)
  await assert.rejects(late, new RegExp(id + ' unconfirmed'))
  release()
  await client.request('', 'version')
  assert.deepEqual(transcript().map(r => r.text), ['first', 'reply', 'late', 'reply'])
  assert.equal(transcript()[3].requestId, id)
})

test('takeover aborts accepted chat and never repeats it on the new driver', async t => {
  const project = mkdtempSync(join(tmpdir(), 'pi-driver-'))
  let release!: () => void
  const owner = connect(project, async (_, action) => {
    if (action !== 'chat') return action
    record(project, 'You', 'one')
    await new Promise<void>(resolve => { release = resolve })
    record(project, 'Orchestrator', 'stale')
    return 'stale'
  })
  const client = connect(project, async () => assert.fail())
  const pending = client.request('plan', 'chat', 'one')
  await client.request('', 'version')
  owner.close()
  const replacement = connect(project, async () => assert.fail())
  t.after(() => { client.close(); replacement.close(); rmSync(project, { recursive: true, force: true }) })
  release()
  await assert.rejects(pending, /disconnected/)
  assert.equal(readFileSync(join(project, 'conversation.jsonl'), 'utf8').trim().split('\n').length, 1)
})

test('only the next owner migrates an older observer mailbox', async t => {
  const project = temporaryDirectory(t)
  const lease = new DatabaseSync(join(project, 'driver.sqlite'))
  const db = new DatabaseSync(join(project, 'observer.sqlite'))
  try {
    lease.exec('BEGIN IMMEDIATE')
    db.exec('CREATE TABLE requests (id TEXT PRIMARY KEY, generation TEXT, expires INTEGER, path TEXT, action TEXT, message TEXT, result TEXT, error TEXT)')
    assert.throws(() => connect(project, async () => ''), /Reload the coordinator window first/)
    assert.equal(db.prepare('PRAGMA table_info(requests)').all().some(c => c.name === 'accepted'), false)
  } finally {
    db.close()
    lease.close()
  }
  const owner = connect(project, async () => 'ready')
  const observer = connect(project, async () => assert.fail())
  try { assert.equal(await observer.request('', 'version'), 'ready') }
  finally { observer.close(); owner.close() }
})
