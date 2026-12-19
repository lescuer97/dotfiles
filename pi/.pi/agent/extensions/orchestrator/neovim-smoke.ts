import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import type { Component, TUI } from '@earendil-works/pi-tui'
import { reviewPlan } from './binding.ts'
import type { Context } from './host.ts'
import { Pool } from './pool.ts'
import type { Run } from './panel.ts'
import { testCheckout } from './test-fixture.ts'

const reviewModule = resolve('../../../../../nvim/.config/nvim/lua/custom/orchestrator.lua')

test('Neovim on simulated Darwin uses an ordinary pipe for a pathname starting with @', async t => {
  const { cwd } = testCheckout(t)
  const server = createServer(socket => {
    let frame = ''
    socket.setEncoding('utf8').on('data', chunk => {
      frame += chunk
      if (frame.endsWith('\n')) socket.end(JSON.stringify({ ...JSON.parse(frame), online: true }) + '\n')
    })
  })
  await once(server.listen(join(cwd, '@editor.sock')), 'listening')
  t.after(() => new Promise<void>((done, reject) => server.close(error => error ? reject(error) : done())))
  const lua = `vim.uv.os_uname = function() return { sysname = "Darwin" } end
    vim.uv.pipe_connect2 = nil
    local status, tried_ffi
    local load = require
    require = function(name)
      if name == "ffi" then tried_ffi = true end
      return load(name)
    end
    vim.notify = function(message) status = message end
    dofile(vim.env.PI_SMOKE_MODULE).setup("test-id", "@editor.sock")
    vim.cmd.OrchestratorStatus()
    if not vim.wait(2000, function() return status == "Orchestrator online" end) or tried_ffi then vim.cmd.cquit() end`
  const { stderr } = await promisify(execFile)('nvim',
    ['--headless', '-u', 'NONE', '-i', 'NONE', '-n', '-c', 'lua ' + lua, '+qa!'], {
      cwd, env: { ...process.env, NVIM_LOG_FILE: '/dev/null', PI_SMOKE_MODULE: reviewModule }, timeout: 5000,
    })
  assert.equal(stderr, '')
})

// Explicit smoke only. Load the repository's review module without the user's plugins.
test('review five selections in three Neovim windows and submit one edited chat', async t => {
  const { temp, cwd } = testCheckout(t)
  const server = join(temp, 'tmux')
  const tmux = (...args: string[]) => execFileSync('tmux', ['-S', server, ...args],
    { encoding: 'utf8', timeout: 5000 }).trim()
  const overrides = {
    XDG_CONFIG_HOME: join(temp, 'config'), XDG_DATA_HOME: join(temp, 'data'),
    XDG_CACHE_HOME: join(temp, 'cache'), XDG_STATE_HOME: join(temp, 'state'),
    NVIM_LOG_FILE: '/dev/null', PI_WORK_PACKAGE_ID: 'WP99', PATH: temp + ':' + process.env.PATH,
    PI_SMOKE_MODULE: reviewModule,
    VIMINIT: 'set noloadplugins noshowmode shadafile=NONE noswapfile | lua vim.g.mapleader = " "; ' +
      'dofile(vim.env.PI_SMOKE_MODULE).setup(vim.env.PI_ORCHESTRATOR_ID, vim.env.PI_ORCHESTRATOR_SOCKET, ' +
      'vim.env.PI_WORK_PACKAGE_ID)',
    LG_CONFIG_FILE: join(temp, 'lazygit.yml'),
  }
  const previous = [...Object.keys(overrides), 'TMUX', 'TMUX_PANE'].map(key => [key, process.env[key]] as const)
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  Object.assign(process.env, overrides)
  writeFileSync(overrides.LG_CONFIG_FILE, 'git:\n  autoFetch: false\ndisableStartupPopups: true\n')
  delete process.env.TMUX
  delete process.env.TMUX_PANE
  const input = join(temp, 'submitted')
  writeFileSync(join(temp, 'pi'), `#!/bin/sh\ncat >> "${input}"\nprintf '%s\\n' '{"answer":"answered"}'\n`, { mode: 0o700 })
  tmux('-f', '/dev/null', 'new-session', '-d', '-x', '220', '-y', '42', '-s', 'review', '/bin/sleep', '90')
  const runs: Run[] = []
  try {
    process.env.TMUX = server + ',' + tmux('display-message', '-p', '#{pid}') + ',0'
    process.env.TMUX_PANE = tmux('display-message', '-p', '#{pane_id}')
    const { open } = await import('./run.ts')
    const { perform, rowsFor } = await import('./panel.ts')
    const pool = new Pool()
    const ctx = { cwd, ui: {}, isProjectTrusted: () => true } as Context
    for (const id of ['A', 'B']) {
      const source = { cwd, path: id + '.md' }
      writeFileSync(join(cwd, source.path), '# Review\n' + [1, 2].map(n =>
        '## WP' + n + ' — Sample\n- [ ] T' + n + ' — Check\n  - Done when: Checked\n').join(''))
      const pi = { events: { on: () => () => {}, emit: () => assert.fail('Unexpected agent request') } }
      const run = await open(pi, ctx, source, join(temp, id), pool, reviewPlan(source).fingerprint, () => {})
      runs.push(run)
      const main = await run.workspace.integration()
      writeFileSync(join(main, 'note.txt'), 'General excerpt')
      const wp = await run.workspace.provision('WP1', run.plan.head)
      writeFileSync(join(wp.cwd, 'note.txt'), 'WP1 excerpt')
    }
    const [run, other] = runs
    const wp2 = await run.workspace.provision('WP2', run.plan.head)
    const file = join(wp2.cwd, 'two words.txt')
    writeFileSync(file, 'WP2 excerpt')
    const rows = rowsFor({ ...run, state: await run.execution.inspect() })
    for (const action of ['nvim', 'nvim WP1', 'nvim WP2']) assert.ok(rows.some(row => row.action === action), action)
    await assert.rejects(perform(ctx, run, 'nvim WP9'), /Unknown package/)
    const tui = { terminal: { rows: 140 }, requestRender() {} } as unknown as TUI
    const custom = (show: (view: Component) => void): Context['ui']['custom'] => factory =>
      new Promise(resolve => show(factory(tui, {}, {}, resolve)))
    assert.ok(!rows.some(row => /^(diff|lazygit)\b/.test(row.action ?? '')))
    assert.equal(tmux('list-windows', '-F', '#{window_id}').split('\n').length, 1)
    const screen = (pane: string) => tmux('capture-pane', '-p', '-t', pane)
    const visible = (pane: string, pattern: RegExp) => t.waitFor(() => assert.match(screen(pane), pattern))
    const keys = (pane: string, ...args: string[]) => tmux('send-keys', '-t', pane, ...args)
    const panes: Record<string, string> = {}
    let generalStatusPane = ''
    for (const scope of ['General', 'WP1', 'WP2']) {
      const id = scope === 'General' ? undefined : scope
      const cwd = await run.workspace.checkout(id)
      await perform(ctx, run, id ? 'nvim ' + id : 'nvim')
      const [left, right] = tmux('list-panes', '-F', '#{pane_id}').split('\n')
      const pane = tmux('display-message', '-p', '#{pane_id}')
      assert.equal(pane, left)
      assert.ok(right)
      if (!id) generalStatusPane = right
      const info = (target: string, format: string) => tmux('display-message', '-p', '-t', target, format)
      assert.equal(info(left, '#{pane_current_path}'), cwd)
      assert.equal(info(right, '#{pane_current_path}'), cwd)
      assert.ok(Number(info(right, '#{pane_left}')) > Number(info(left, '#{pane_left}')))
      await visible(right, scope === 'WP2' ? /two words.txt/ : /note.txt/)
      panes[scope] = pane
      keys(pane, scope === 'WP2' ? ':edit two\\ words.txt' : ':edit note.txt', 'Enter')
      keys(pane, ':set readonly?', 'Enter')
      await visible(pane, /\breadonly\b/)
      keys(pane, ':OrchestratorStatus', 'Enter')
      await visible(pane, /Orchestrator online/)
      assert.match(screen(pane), new RegExp(scope + ' excerpt'))
    }
    t.diagnostic('Neovim focused left and Lazygit displaying changes right in General, WP1 and WP2')
    const windows = tmux('list-windows', '-F', '#{window_id}')
    tmux('select-pane', '-t', generalStatusPane)
    assert.equal(tmux('display-message', '-p', '-t', panes.General, '#{window_active}'), '0')
    await perform(ctx, run, 'nvim')
    assert.equal(tmux('display-message', '-p', '#{pane_id}'), panes.General)
    assert.equal(tmux('list-windows', '-F', '#{window_id}'), windows)
    assert.match(screen(panes.General), /General excerpt/)
    t.diagnostic('Repeated open switched back to the existing General window and focused Neovim')
    let editor!: Component
    ctx.ui.chatSkills = async () => [{ name: 'skill:code-review', description: 'Review changes' }]
    ctx.ui.custom = custom(view => {
      if (!existsSync(input)) editor = view
      else {
        assert.match(view.render(140).join(''), /answered/)
        view.handleInput!('\x1b')
      }
    })
    async function comment(scope: string, text: string) {
      const pane = panes[scope]
      keys(pane, 'ggV', 'Space', 'oc')
      await visible(pane, /Enter send/)
      keys(pane, text, 'Enter')
      await t.waitFor(() => assert.ok(run.draft.text.includes(text), screen(pane)))
      await t.waitFor(() => assert.doesNotMatch(screen(pane), /Enter send/))
    }
    await comment('General', 'First')
    await comment('WP1', 'Second')
    await comment('WP2', 'Third')
    await comment('General', 'Fourth')
    const submission = perform(ctx, run, 'chat')
    await t.waitFor(() => assert.ok(editor))
    editor.render(140)
    editor.handleInput!('!')
    const keep = run.draft.text
    await comment('WP2', 'Fifth')
    assert.deepEqual(run.draft.text.match(/^## .+$/gm), ['## General', '## WP1', '## WP2', '## General', '## WP2'])
    assert.match(run.draft.text, /note.txt:1:1–1:16\n> General excerpt\n\nFirst/)
    assert.match(run.draft.text, /note.txt:1:1–1:12\n> WP1 excerpt\n\nSecond/)
    assert.match(run.draft.text, /Fourth!\n\n## WP2\n\ntwo words.txt:1:1–1:12\n> WP2 excerpt\n\nFifth$/)
    assert.equal(other.draft.text, '')
    assert.equal(existsSync(input), false)
    // The caret should still be before the fifth block. Delete it forwards.
    const extra = run.draft.text.length - keep.length
    for (let i = 0; i < extra; i++) editor.handleInput!('\x04')
    assert.equal(run.draft.text, keep)
    editor.handleInput!('\r')
    await submission
    assert.equal(JSON.parse(readFileSync(input, 'utf8')).message, keep)
    assert.equal(run.draft.text, '')
    t.diagnostic('Five comments, one removed, four sent together on Enter')
    await run.close()
    keys(panes.WP1, ':OrchestratorStatus', 'Enter')
    await visible(panes.WP1, /Orchestrator offline/)
    keys(panes.WP1, 'ggV', 'Space', 'oc')
    await visible(panes.WP1, /Enter send/)
    keys(panes.WP1, 'Unsent', 'Enter')
    await visible(panes.WP1, /Comment not sent/)
    keys(panes.WP1, ' edited')
    await visible(panes.WP1, /Unsent edited/)
  } finally {
    await Promise.allSettled(runs.map(run => run.close()))
    tmux('kill-server')
  }
})
