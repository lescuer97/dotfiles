import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createBroker } from './broker.ts'
import { perform, messageRun, type Run } from './panel.ts'
import { temporaryDirectory } from './test-fixture.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import type { Component, TUI, TuiMouseEvent } from '@earendil-works/pi-tui'
import { dashboard } from './dashboard.ts'
import type { Context } from './host.ts'

for (const mode of ['enter', 'click']) test(mode + ' submits once across page transitions', async () => {
  let shell!: Component
  const tui = { terminal: { rows: 20 }, requestRender() {} } as unknown as TUI
  const host = { ui: {
    custom(factory: Parameters<Context['ui']['custom']>[0]) {
      return new Promise(resolve => { shell = factory(tui, {}, {}, resolve) })
    },
  }} as unknown as Context
  const { ctx, open } = dashboard(host)
  const submissions: number[] = []
  const callbacks: (() => void)[] = []
  const result = open(async () => {
    for (const id of [1, 2]) {
      await ctx.ui.custom<void>((_, _theme, _keys, done) => {
        callbacks.push(done)
        function submit() { submissions.push(id); done() }
        return {
          render: () => ['page ' + id], invalidate() {},
          handleInput(data) { if (data === '\r') submit() },
          handleMouse() { submit(); return { handled: true } },
        }
      }, {})
    }
    return true
  })
  const press = (y = 1) => mode === 'enter' ? shell.handleInput!('\r')
    : shell.handleMouse!({ type: 'click', button: 'left', x: 2, y } as TuiMouseEvent)
  shell.render(80)
  await setImmediate()
  shell.render(80)
  press()
  press()
  shell.render(80)
  await setImmediate()
  press()
  assert.equal(shell.render(80)[0], 'page 2')
  callbacks[0]()
  press()
  assert.deepEqual(submissions, [1])
  if (mode === 'enter') shell.handleInput!('x')
  press(2)
  shell.render(80)
  assert.equal(await result, true)
  assert.deepEqual(submissions, [1, 2])
})

for (const fail of [false, true]) test('general chat keeps later arrivals on ' + (fail ? 'failure' : 'success'), async t => {
  const cwd = temporaryDirectory(t)
  const previous = process.env.PATH
  process.env.PATH = cwd + ':' + previous
  t.after(() => { process.env.PATH = previous })
  writeFileSync(join(cwd, 'pi'), '#!/bin/sh\ncat >> input\n' + (fail ? 'exit 1' : 'echo answer'), { mode: 0o700 })
  writeFileSync(join(cwd, 'a'), 'x')
  const { broker, draft } = createBroker('A', async () => cwd)
  t.after(() => broker.stop())
  await broker.start()
  draft.text = 'Review'
  let shell!: Component
  const tui = { terminal: { rows: 24 }, requestRender() {} } as unknown as TUI
  const { ctx, open } = dashboard({ ui: {
    custom(factory: Parameters<Context['ui']['custom']>[0]) {
      return new Promise(resolve => { shell = factory(tui, {}, {}, resolve) })
    },
  }} as unknown as Context)
  let resume!: () => void
  const pending = new Promise<void>(resolve => { resume = resolve })
  let calls = 0
  const run = { draft, chat: { send: (text: string) => messageRun(run, text) }, directory: cwd, plan: { cwd, packages: [] }, execution: {
    async inspect() { calls++; await pending; return { attempts: [] } },
  }} as unknown as Run
  const result = open(async () => { await perform(ctx, run, 'chat'); return true })
  shell.render(80)
  await setImmediate()
  assert.match(shell.render(80).join(''), /Review/)
  shell.handleInput!('!')
  assert.equal(calls, 0)
  shell.handleInput!('\r')
  shell.handleInput!('\r')
  shell.render(80)
  await setImmediate()
  assert.equal(calls, 1)
  await broker.call('orchestrator.comment', {
    orchestratorId: 'A', file: { name: 'a', path: 'a' }, comment: 'Later',
    selection: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 2, text: 'x' },
  })
  const later = draft.text
  assert.match(later, /^## General.*Later$/s)
  resume()
  if (fail) await assert.rejects(result, /Pi chat failed/)
  else {
    await t.waitFor(() => assert.match(shell.render(80).join(''), /answer/))
    shell.handleInput!('\x1b')
    shell.render(80)
    assert.equal(await result, true)
  }
  assert.equal(JSON.parse(readFileSync(join(cwd, 'input'), 'utf8')).message, 'Review!')
  assert.equal(draft.text, fail ? 'Review!\n\n' + later : later)
})

test('Request changes shares the live Neovim draft and restores all text on decline', async t => {
  const cwd = temporaryDirectory(t)
  writeFileSync(join(cwd, 'a'), 'x')
  const { broker, draft } = createBroker('A', async () => cwd)
  t.after(() => broker.stop())
  await broker.start()
  const comment = (text: string) => broker.call('orchestrator.comment', {
    orchestratorId: 'A', packageId: 'WP1', file: { name: 'a', path: 'a' }, comment: text,
    selection: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 2, text: 'x' },
  })
  await comment('Review from Neovim')
  const original = draft.text
  let shell!: Component
  const tui = { terminal: { rows: 24 }, requestRender() {} } as unknown as TUI
  const { ctx, open } = dashboard({ ui: {
    custom(factory: Parameters<Context['ui']['custom']>[0]) {
      return new Promise(resolve => { shell = factory(tui, {}, {}, resolve) })
    },
  }} as unknown as Context)
  let sent: unknown[] | undefined
  const run = { draft, directory: cwd, chat: { async send(...args: unknown[]) {
    sent = args
    await comment('Arrived while confirming')
    return false
  } } } as unknown as Run
  const done = open(async () => { await perform(ctx, run, 'changes WP1'); return true })
  const render = () => shell.render(90).join('')
  render()
  await setImmediate()
  assert.match(render(), /Request changes · WP1/)
  assert.match(render(), /Review from Neovim/)
  shell.handleInput!('\r')
  render()
  assert.equal(await done, true)
  assert.deepEqual(sent, [original, undefined, false, 'WP1'])
  assert.match(draft.text, /Review from Neovim\n\n## WP1.*Arrived while confirming/s)
})

test('background setup leaves chat mounted and editable until the operator opens its finding', async t => {
  const { testCheckout } = await import('./test-fixture.ts')
  const { git } = await import('./binding.ts')
  const { mkdirSync } = await import('node:fs')
  const { setup, SetupRequired } = await import('./environment.ts')
  const { temp, cwd } = testCheckout(t)
  const tree = join(temp, 'worker')
  git(cwd, 'worktree', 'add', '--detach', '--no-checkout', tree, 'HEAD')
  mkdirSync(join(cwd, '.pi'))
  writeFileSync(join(cwd, '.pi/environment.toml'), '[worker]\ncommands=["exit 1"]')
  const old = process.env.PI_CODING_AGENT_DIR
  process.env.PI_CODING_AGENT_DIR = join(temp, 'agent')
  t.after(() => {
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = old
  })
  let shell!: Component
  const tui = { terminal: { rows: 24 }, requestRender() {} } as unknown as TUI
  const { ctx, open } = dashboard({ ui: {
    custom(factory: Parameters<Context['ui']['custom']>[0]) {
      return new Promise(resolve => { shell = factory(tui, {}, {}, resolve) })
    },
  }} as unknown as Context)
  const sent: string[] = []
  const decisions: string[] = []
  let token = ''
  const run = { directory: temp, plan: { cwd }, draft: { text: 'Keep', onAppend: () => () => {} },
    chat: { send(text: string) { sent.push(text) } },
    execution: { inspect: () => ({ workspaces: [{ cwd: tree, packageId: 'WP1', pendingSetup: token }] }) },
    workspace: { decline(id: string) { decisions.push(id) } },
  } as unknown as Run
  const done = open(async () => {
    await perform(ctx, run, 'chat')
    await perform(ctx, run, 'setup WP1 ' + token)
    return true
  })
  const paint = () => shell.render(118).join('')
  paint()
  await setImmediate()
  assert.match(paint(), /Keep/)
  await assert.rejects(setup(cwd, tree, 'worker', ctx.ui.confirm, false, 'background'), e => {
    assert.ok(e instanceof SetupRequired)
    token = e.token
    return true
  })
  shell.handleInput!('!')
  shell.handleInput!('\r')
  paint()
  await setImmediate()
  assert.deepEqual(sent, ['Keep!'])
  paint()
  shell.handleInput!('\x1b')
  paint()
  await setImmediate()
  assert.match(paint(), /Decline setup/)
  shell.handleInput!('x')
  shell.handleInput!('\r')
  paint()
  await done
  assert.deepEqual(decisions, ['WP1'])
})
