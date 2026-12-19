import assert from 'node:assert/strict'
import { existsSync, readFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { testCheckout, temporaryDirectory } from './test-fixture.ts'
import { Server } from 'node:net'
import { join } from 'node:path'
import { test } from 'node:test'
import type { TUI, TuiMouseEvent } from '@earendil-works/pi-tui'
import { git } from '../plans/binding.ts'
import type { Host, Context } from '../host.ts'
import { connect } from '../bus/driver.ts'
import orchestrator from '../index.ts'
import { projectAt } from '../plans/project.ts'
import { object } from '../bus/rpc.ts'
import { inspectExecution } from '../execution/scheduler.ts'

test('sidebar discovers, cancels, provisions and restores a plan without launching a specialist', async (t) => {
  const { temp, cwd } = testCheckout(t)
  const previous = process.env.PI_CODING_AGENT_DIR
  process.env.PI_CODING_AGENT_DIR = join(temp, 'agent')
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = previous
  })
  const folder = join(cwd, '.scratch', 'demo')
  mkdirSync(folder, { recursive: true })
  const path = join(folder, 'README.md')
  writeFileSync(path, '# Demo plan\n## WP1 — Search\n- [ ] T1 — Find records\n  - Done when: A record appears\n')
  const project = projectAt(cwd)
  const trees = () => git(cwd, 'worktree', 'list', '--porcelain').match(/^worktree /gm)?.length
  const prompts: string[] = []
  const failures: string[] = []
  const screens: string[] = []
  const pending: string[] = []
  const requests: unknown[] = []
  let launcher: import('@earendil-works/pi-tui').Component | undefined
  let confirmNext = false
  let launch = ''
  let chatOpen: ((close: () => void) => void) | undefined
  let mounts = 0
  const ctx: Context = {
    cwd,
    hasUI: true,
    isProjectTrusted: () => true,
    sessionManager: { getSessionId: () => 'test', getBranch: () => [] },
    ui: {
      setWidget(_, factory) {
        launcher = factory?.()
      },
      async confirm(title) {
        prompts.push(title)
        return false
      },
      notify(message, kind) {
        if (kind === 'error') failures.push(message)
      },
      async select(title) {
        failures.push(title)
        return undefined
      },
      async input() {
        return undefined
      },
      async editor() {
        return undefined
      },
      setStatus() {},
      async custom(factory) {
        mounts++
        return new Promise((resolve, reject) => {
          const tui = { terminal: { rows: 35 }, requestRender() {
            queueMicrotask(() => {
              try {
                const lines = view.render(115)
                const screen = lines.join('\n')
                if (/Opening plans…|Working…/.test(screen)) {
                  pending.push(screen)
                  view.handleInput!('\r') // repeated Enter must not submit the next prompt
                  return
                }
                screens.push(screen)
                if (screen.includes('DECISION')) {
                  if (!screen.includes('› Confirm')) {
                    failures.push(screen)
                    view.handleInput!('\x1b')
                    return
                  }
                  prompts.push(screen)
                  launch = confirmNext ? '› Confirm' : '› Cancel'
                  confirmNext = false
                }
                if (chatOpen && screen.includes('keep draft')) return chatOpen(() => view.handleInput!('\x1b'))
                if (!launch) return view.handleInput!('\x1b')
                const label = launch
                launch = ''
                const y = lines.findIndex((line, i) => i > 0 && line.includes(label))
                assert.ok(y > 0)
                view.handleMouse!({ type: 'click', button: 'left', x: 8, y } as TuiMouseEvent)
              } catch (e) { reject(e) }
            })
          } } as unknown as TUI
          const view = factory(tui, {}, {}, resolve)
        })
      },
    },
  }
  function session() {
    const listeners = new Map<string, (value: unknown) => void>()
    const hooks = new Map<string, (event: unknown, ctx: Context) => Promise<void>>()
    let shortcut!: (ctx: Context) => Promise<void>
    const host: Host = {
      events: {
        on(key, fn) {
          listeners.set(key, fn)
          return () => listeners.delete(key)
        },
        emit(_, value) {
          const { requestId, method } = object(value)
          requests.push(method)
          if (method === 'spawn') {
            listeners.get('subagents:rpc:v1:reply:' + requestId)!({
              version: 1, requestId, success: false,
              error: { code: 'execution_failed', message: 'Active async run capacity exhausted: 8/8 used.' },
            })
            return
          }
          assert.equal(method, 'ping')
          listeners.get('subagents:rpc:v1:reply:' + requestId)!({
            version: 1,
            requestId,
            success: true,
            data: {
              session: { sessionId: 'test' },
              capabilities: { asyncSpawn: true, processTerminalProof: { version: 1 } },
            },
          })
        },
      },
      registerCommand() {},
      registerShortcut(key, options) {
        if (key === 'ctrl+shift+o') shortcut = options.handler
      },
      on(key, fn) {
        hooks.set(key, fn)
      },
    }
    orchestrator(host)
    return {
      start: () => hooks.get('session_start')!({}, ctx),
      open: () => shortcut(ctx),
      close: () => hooks.get('session_shutdown')!({}, ctx),
    }
  }
  const first = session()
  try {
    await first.start()
    assert.equal(screens.length, 0)
    assert.match(launcher!.render(80)[0], /Open plans.*Alt\+O/)
    launch = 'Approve plan'
    await first.open()
    assert.deepEqual(failures, [])
    assert.match(screens[0], /Demo plan/)
    assert.match(pending[0], /Opening plans…/)
    assert.match(pending[1], /Approve plan[\s\S]*Working…/)
    assert.equal(trees(), 1)
    assert.deepEqual(project.registered(), [])
    assert.equal(prompts.length, 0)
    assert.equal(mounts, 1)
    assert.equal(trees(), 1)
    assert.deepEqual(requests, [])
    assert.deepEqual(project.registered(), [])
    assert.match(screens.at(-1)!, /READY · 1/)
    assert.doesNotMatch(screens.at(-1)!, /Approve plan/)
  } finally {
    await first.close()
  }
  const listen = t.mock.method(Server.prototype, 'listen')
  const ready = session()
  try {
    await ready.start()
    // A transient registration failure should block dispatch only while it exists.
    const orphan = join(project.directory, 'f'.repeat(64))
    mkdirSync(orphan)
    writeFileSync(join(orphan, 'source.json'), '{}')
    launch = 'Start & run'
    await ready.open()
    assert.match(failures.pop()!, /Restore or reconcile interrupted plans/)
    assert.equal(trees(), 1)
    rmSync(orphan, {recursive:true})
    launch = 'Start & run'
    await ready.open()
    assert.deepEqual(failures, [])
    assert.equal(prompts.length, 0)
    assert.equal(trees(), 3)
    assert.equal(project.registered().length, 1)
    assert.match(screens.at(-1)!, /Find records/)
    assert.equal(listen.mock.callCount(), 1)
    const observer = session()
    try {
      await observer.start()
      assert.equal(listen.mock.callCount(), 1)
    } finally {
      await observer.close()
    }
  } finally {
    await ready.close()
  }
  assert.equal(existsSync(String(listen.mock.calls[0].arguments[0])), false)
  const restored = session()
  try {
    await restored.start()
    await restored.open()
    assert.deepEqual(failures, [])
    assert.doesNotMatch(screens.at(-1)!, /View diff|Open Lazygit/)
    assert.equal(trees(), 3)
    assert.deepEqual(requests, ['ping','spawn'])
    const state = await inspectExecution(project.location({ cwd, path }))
    assert.deepEqual(
      state.workspaces.map((w) => w.packageId),
      ['WP1'],
    )
    assert.deepEqual(state.attempts, [])
    const previous = project.location({ cwd, path })
    const client = connect(project.directory, async () => { throw Error('Unexpected takeover') })
    const composing = new Promise<() => void>(resolve => { chatOpen = resolve })
    launch = 'Chat with orchestrator'
    const opened = restored.open()
    try {
      const exit = await Promise.race([composing, opened.then(() => { throw Error('Chat did not open') })])
      try {
        const oldPath = process.env.PATH
        const release = join(temp, 'reply')
        const pending = join(temp, 'model-started')
        writeFileSync(join(temp, 'pi'), `#!/bin/sh
cat >/dev/null
touch "${pending}"
while [ ! -f "${release}" ]; do sleep 0.05; done
echo '{"answer":"reply"}'
`, { mode: 0o700 })
        process.env.PATH = temp + ':' + oldPath
        const question = client.request(previous, 'chat', 'Are we ready?')
        try {
          await t.waitFor(() => assert.ok(existsSync(pending)), { timeout: 5000 })
          assert.equal(await client.request(previous, 'pause'), 'Paused')
          await assert.rejects(client.request(previous, 'steer retired', 'check'), /no longer running/)
          await assert.rejects(client.request(previous, 'stop retired'), /coordinator window/)
        } finally {
          process.env.PATH = oldPath
          writeFileSync(release, '')
          assert.equal(await question, 'reply')
        }
      } finally {
        chatOpen = undefined
        exit()
        await opened
      }
    } finally {
      client.close()
    }
    const replacement = '# Replacement\n## WP1 — Offline\n- [ ] T1 — Read books\n  - Done when: Offline reading works\n'
    writeFileSync(path, replacement)
    writeFileSync(join(state.workspaces[0].cwd, 'unfinished'), 'keep')
    await restored.open()
    assert.match(screens.at(-1)!, /Changed · Replacement/)
    await restored.close()
    const changed = session()
    await changed.start()
    launch = 'Cancel old'
    await changed.open()
    assert.deepEqual(failures, [])
    assert.equal(project.location({ cwd, path }), previous)
    assert.equal(project.registered().length, 1)
    assert.equal(trees(), 3)
    assert.match(prompts[0], /Cancel old run and use this README/)
    confirmNext = true
    launch = 'Cancel old'
    await changed.open()
    assert.notEqual(project.location({ cwd, path }), previous)
    assert.deepEqual(project.registered(), [])
    assert.match(screens.at(-1)!, /Read books/)
    assert.match(screens.at(-1)!, /Approve plan/)
    assert.equal(readFileSync(path, 'utf8'), replacement)
    assert.equal(trees(), 2)
    assert.equal(readFileSync(join(state.workspaces[0].cwd, 'unfinished'), 'utf8'), 'keep')
    launch = 'Delete plan'
    await changed.open()
    assert.equal(readFileSync(path, 'utf8'), replacement)
    assert.match(prompts[2], /Delete this draft/)
    confirmNext = true
    launch = 'Delete plan'
    await changed.open()
    assert.equal(existsSync(path), false)
    assert.equal(project.discover().length, 0)
    await changed.close()
    assert.equal(prompts.length, 4)
  } finally {
    await restored.close()
  }
})

test('agent updates share one pending sidebar refresh and discard stale rows', async () => {
  const { show } = await import('../ui/panel.ts')
  let refresh: ((poll?: boolean) => void) | undefined
  let close!: () => void
  let renders = 0
  const tui = { terminal: { rows: 20 }, requestRender() { renders++ } } as unknown as TUI
  const ctx = { ui: {
    custom<T>(factory: (tui: TUI, theme: unknown, keys: unknown, done: (value: T) => void) => import("@earendil-works/pi-tui").Component) {
      return new Promise<T>(resolve => {
        const view = factory(tui, {}, {}, resolve)
        close = () => view.handleInput!('\x1b')
      })
    },
  } } as unknown as Context
  const rows = [{ id: 'one', label: 'initial', details: [] }]
  let loads = 0
  const page = show(ctx, rows, {}, fn => { refresh = fn }, async () => {
    const label = String(++loads)
    return [{ id: 'one', label, details: [] }]
  })
  for (let i = 0; i < 10; i++) refresh!()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(loads, 2)
  assert.equal(renders, 1)
  assert.equal(rows[0].label, '2')
  // An unchanged polling signal during a slow scan must not starve it.
  for (let i = 0; i < 10; i++) refresh!(true)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(loads, 3)
  assert.equal(rows[0].label, '3')
  close()
  await page
  assert.equal(refresh, undefined)
})

test('blocker and specialist prompts never consume general chat, and blank chat sends nothing', async t => {
  const { perform } = await import('../ui/panel.ts')
  const draft = { text: 'General note', onAppend: () => () => {} }
  let inspections = 0
  const run = { draft, directory: temporaryDirectory(t), worker: { activity: async () => [] }, execution: { inspect() {
    inspections++
    return { attempts: [{ runId: 'worker', state: 'running', agent: 'worker' }] }
  } } } as unknown as import('../ui/panel.ts').Run
  const ctx = { ui: {
    custom(factory: Parameters<Context['ui']['custom']>[0]) {
      return new Promise(resolve => {
        const tui = { terminal: { rows: 20 }, requestRender() {} } as unknown as TUI
        const view = factory(tui, {}, {}, resolve)
        const rows = view.render(100)
        const y = rows.findIndex(line => line.includes('Send guidance'))
        if (y >= 0) {
          view.handleMouse!({ type: 'click', button: 'left', x: 2, y } as TuiMouseEvent)
          return
        }
        assert.doesNotMatch(rows.join(''), /General note/)
        view.handleInput!(' ')
        view.handleInput!('\r')
      })
    },
  }} as unknown as Context
  await perform(ctx, run, 'chat request')
  await perform(ctx, run, 'steer worker')
  assert.equal(draft.text, 'General note')
  draft.text = ''
  await perform(ctx, run, 'chat')
  assert.equal(inspections, 1) // Only the activity lookup before the guidance prompt.
  assert.equal(draft.text, '')
})

test('a finding conversation keeps its package scope and does not consume the plan draft', async t => {
  const { conversationPane } = await import('../ui/panel.ts')
  const draft = { text: 'General note', onAppend: () => () => {} }
  const run = { draft, directory: temporaryDirectory(t), execution: {
    inspect: async () => ({ attempts: [] }),
  } } as unknown as import('../ui/panel.ts').Run
  const sent: string[] = []
  const ctx = { ui: {
    custom(factory: Parameters<Context['ui']['custom']>[0]) {
      return new Promise(resolve => {
        const tui = { terminal: { rows: 20 }, requestRender() {} } as unknown as TUI
        const view = factory(tui, {}, {}, resolve)
        const screen = view.render(115).join('')
        if (!sent.length) {
          assert.match(screen, /Ask orchestrator · WP3/)
          view.handleInput!('x')
          view.handleInput!('\r')
        } else {
          assert.match(screen, /Ask orchestrator · WP3/)
          assert.doesNotMatch(screen, /General note/)
          view.handleInput!('\x1b')
        }
      })
    },
  }} as unknown as Context
  await conversationPane(ctx, run.directory, 'chat WP3', async text => {
    sent.push(text)
    return 'Resolved'
  }, run)
  assert.deepEqual(sent, ['x'])
  assert.equal(draft.text, 'General note')
})
