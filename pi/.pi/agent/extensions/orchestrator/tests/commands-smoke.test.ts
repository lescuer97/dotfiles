import assert from 'node:assert/strict'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import type { TUI } from '@earendil-works/pi-tui'
import { inline } from '../ui/inline.ts'
import { reviewPlan } from '../plans/binding.ts'
import type { Context } from '../host.ts'
import { Pool } from '../execution/pool.ts'
import { open } from '../coordinator/run.ts'
import { perform } from '../ui/panel.ts'
import { socketRequest, testCheckout } from './test-fixture.ts'

test('socket commands append general and package corrections only to the draft', async t => {
  const { temp, cwd } = testCheckout(t)
  const directory = join(temp, 'state')
  const source = { cwd, path: 'plan.md' }
  writeFileSync(join(cwd, source.path), '# Demo\n## WP2 — Search\n- [ ] T1 — Find records\n  - Done when: A record appears\n')
  const pi = { events: { on: () => () => {}, emit: () => assert.fail('Unexpected agent request') } }
  let trusted = true
  const ctx = { cwd, isProjectTrusted: () => trusted } as Context
  const run = await open(pi, ctx, source, directory, new Pool(), reviewPlan(source).fingerprint, () => {})
  try {
    const trace = t.mock.method(run.broker, 'call')
    const main = await run.workspace.integration()
    const wp = await run.workspace.provision('WP2', run.plan.head)
    await assert.rejects(run.worker.steer('missing', 'check'), /no longer running/)
    await perform(ctx, run, 'pause')
    assert.equal((await run.execution.inspect()).paused, true)
    // Nested calls can return before the outer mock records its invocation.
    assert.deepEqual(trace.mock.calls.map(c => c.arguments[0]).sort(), [
      'plan.inspect', 'plan.pause', 'worker.steer', 'workspace.integration', 'workspace.provision',
    ])
    trace.mock.restore()
    writeFileSync(join(main, 'plan.lua'), 'one\n')
    writeFileSync(join(wp.cwd, 'search.lua'), 'two\n')

    const identity = (action: string, requestId: string) => ({ action, requestId, orchestratorId: run.orchestratorId })
    const send = (params: { action: string }, requestId = 'invalid') =>
      socketRequest(run.socketPath, JSON.stringify({ ...identity(params.action, requestId), ...params }) + '\n')
    const ping = await send({ action: 'orchestrator.ping' }, 'ping')
    assert.deepEqual(ping, { ...identity('orchestrator.ping', 'ping'), online: true })
    t.diagnostic('ping ' + JSON.stringify(ping))
    const correction = (name: string, text: string, comment: string) => ({
      action: 'orchestrator.comment', file: { name, path: name },
      selection: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 4, text }, comment,
    })
    const general = correction('plan.lua', 'one', 'Explain this')
    const targeted = { ...correction('search.lua', 'two', 'Check this'), packageId: 'WP2' }
    for (const [label, params] of Object.entries({ General: general, WP2: targeted })) {
      const reply = await send(params, label)
      assert.deepEqual(reply, { ...identity(params.action, label), accepted: true })
      t.diagnostic(label + ' ' + JSON.stringify(reply))
    }
    const draft = run.draft.text
    assert.deepEqual(draft.match(/^## .+$/gm), ['## General', '## WP2'])
    assert.match(draft, /plan\.lua.*> one.*Explain this.*## WP2.*search\.lua.*> two.*Check this/s)
    for (const invalid of [
      { ...general, packageId: 'WP99' },
      { ...general, packageId: 'WP2' },
      { ...targeted, action: 'orchestrator.submit' },
      { action: 'plan.pause', args: [] },
      { action: 'workspace.install', args: [wp.cwd, 'worker'] },
      { action: 'worker.stop', args: ['foreign'] },
    ]) {
      assert.match((await send(invalid)).error, /\S/)
      assert.equal(run.draft.text, draft)
    }
    assert.equal(existsSync(join(directory, 'conversation.jsonl')), false)
    trusted = false
    await assert.rejects(run.execution.pause(), /unavailable/)
    await assert.rejects(run.editor.open(), /unavailable/)
    t.diagnostic('Two ordered draft blocks, no transcript')
  } finally {
    await run.close()
  }
  await assert.rejects(run.execution.inspect(), /unavailable/)
})

test('internal calls and socket requests share one owner draft and reject foreign targets', async t => {
  const { temp, cwd } = testCheckout(t)
  const pool = new Pool()
  const pi = { events: { on: () => () => {}, emit: () => assert.fail('Unexpected agent request') } }
  async function attach(id: string) {
    const source = { cwd, path: id + '.md' }
    writeFileSync(join(cwd, source.path), '# Demo\n## WP1 — Search\n- [ ] T1 — Find records\n  - Done when: A record appears\n')
    return open(pi, { cwd, isProjectTrusted: () => true } as Context, source, join(temp, id), pool, reviewPlan(source).fingerprint, () => {})
  }
  const a = await attach('A')
  let b: typeof a | undefined
  try {
    b = await attach('B')
    for (const run of [a, b]) {
      const main = await run.workspace.integration()
      const tree = await run.workspace.provision('WP1', run.plan.head)
      for (const root of [main, tree.cwd]) writeFileSync(join(root, 'test.lua'), 'abc')
    }
    const ping = 'orchestrator.ping'
    const comment = 'orchestrator.comment'
    const target = { orchestratorId: a.orchestratorId }
    const socket = (action: string, params: object, requestId: string) =>
      socketRequest(a.socketPath, JSON.stringify({ action, requestId, ...params }) + '\n')
    assert.deepEqual(await a.broker.call(ping, target), { online: true })
    assert.deepEqual(await socket(ping, target, 'ping'), { ...target, action: ping, requestId: 'ping', online: true })
    const general = { ...target, file: { name: 'test.lua', path: 'test.lua' },
      selection: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 4, text: 'abc' }, comment: 'First' }
    const wp = { ...general, packageId: 'WP1', comment: 'Second' }
    assert.deepEqual(await a.broker.call(comment, general), { accepted: true })
    const tui = { terminal: { rows: 80 }, requestRender() {} } as unknown as TUI
    const editor = inline(tui, 'Chat', a.draft.text, true, value => assert.equal(value, undefined), a.draft)
    editor.handleInput!('!')
    assert.deepEqual(await socket(comment, wp, 'wp'), { ...target, action: comment, requestId: 'wp', accepted: true })
    assert.match(editor.render(100).join(''), /Second/)
    editor.handleInput!('?')
    await a.broker.call(comment, { ...wp, comment: 'Third' })
    editor.handleInput!('\x1b')
    const before = a.draft.text
    assert.deepEqual(before.match(/^## .+$/gm), ['## General', '## WP1', '## WP1'])
    assert.match(before, /First!\?.*Second.*Third/s)
    for (const [action, params] of [
      [ping, { orchestratorId: b.orchestratorId }],
      [comment, { ...wp, file: { name: 'test.lua', path: '../test.lua' } }],
    ] as const) {
      await assert.rejects(a.broker.call(action, params))
      assert.deepEqual(await socket(action, params, 'reject'), {
        action, orchestratorId: params.orchestratorId, requestId: 'reject', error: 'Request rejected',
      })
    }
    assert.equal(a.draft.text, before)
    assert.equal(b.draft.text, '')
    for (const run of [a, b]) assert.equal(existsSync(join(run.directory, 'conversation.jsonl')), false)
  } finally {
    await Promise.all([a.close(), b?.close()])
  }
})
