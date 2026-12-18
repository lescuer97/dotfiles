import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import type { Component, TUI, TuiMouseEvent } from '@earendil-works/pi-tui'
import { reviewPlan } from './binding.ts'
import type { Context } from './host.ts'
import { ensureIntegration } from './integration.ts'
import { Pool } from './pool.ts'
import { open } from './run.ts'
import { testCheckout } from './test-fixture.ts'

// Explicit smoke only. Use a private tmux server, the repository config and a stub Pi.
test('review five selections in three Neovim windows and submit one edited chat', async t => {
  const { temp, cwd } = testCheckout(t)
  const server = join(temp, 'tmux')
  const tmux = (...args: string[]) => execFileSync('tmux', ['-S', server, ...args],
    { encoding: 'utf8', timeout: 5000 }).trim()
  const previous = process.env
  process.env = {
    ...previous, XDG_CONFIG_HOME: resolve('../../../../../nvim/.config'),
    XDG_CACHE_HOME: join(temp, 'cache'), XDG_STATE_HOME: join(temp, 'state'),
    NVIM_LOG_FILE: '/dev/null', PI_WORK_PACKAGE_ID: 'WP99', PATH: temp + ':' + previous.PATH,
  }
  delete process.env.TMUX
  delete process.env.TMUX_PANE
  const input = join(temp, 'submitted')
  writeFileSync(join(temp, 'pi'), '#!/bin/sh\ncat >> "' + input + '"\necho answered', { mode: 0o700 })
  tmux('-f', '/dev/null', 'new-session', '-d', '-x', '140', '-y', '42', '-s', 'review', '/bin/sleep', '90')
  const runs: Awaited<ReturnType<typeof open>>[] = []
  try {
    process.env.TMUX = server + ',' + tmux('display-message', '-p', '#{pid}') + ',0'
    const { perform, rowsFor } = await import('./panel.ts')
    const pool = new Pool()
    const ctx = { cwd, ui: {} } as Context
    for (const id of ['A', 'B']) {
      const source = { cwd, path: id + '.md' }
      writeFileSync(join(cwd, source.path), '# Review\n' + [1, 2].map(n =>
        '## WP' + n + ' — Sample\n- [ ] T' + n + ' — Check\n  - Done when: Checked\n').join(''))
      const pi = { events: { on: () => () => {}, emit: () => assert.fail('Unexpected agent request') } }
      const run = await open(pi, ctx, source, join(temp, id), pool, reviewPlan(source).fingerprint, () => {})
      runs.push(run)
      const main = ensureIntegration(run.directory, source)
      writeFileSync(join(main, 'note.txt'), 'General excerpt')
      const wp = await run.controller.provision('WP1', run.plan.head)
      writeFileSync(join(wp.cwd, 'note.txt'), 'WP1 excerpt')
    }
    const [run, other] = runs
    const wp2 = await run.controller.provision('WP2', run.plan.head)
    const file = join(wp2.cwd, 'two words.txt')
    writeFileSync(file, 'WP2 excerpt')
    const rows = rowsFor({ ...run, state: await run.controller.inspect() })
    for (const action of ['nvim', 'nvim WP1', 'nvim WP2']) assert.ok(rows.some(row => row.action === action), action)
    await assert.rejects(perform(ctx, run, 'nvim WP9'), /Unknown package/)
    const tui = { terminal: { rows: 140 }, requestRender() {} } as unknown as TUI
    const custom = (show: (view: Component) => void): Context['ui']['custom'] => factory =>
      new Promise(resolve => show(factory(tui, {}, {}, resolve)))
    async function fromDiff(change?: () => void) {
      let selected = false
      ctx.ui.custom = custom(view => {
        if (selected) return view.handleInput!('\x1b')
        const y = view.render(140).findIndex(line => line.includes('two words.txt'))
        assert.ok(y > 0)
        view.handleMouse!({ type: 'click', button: 'left', x: 8, y } as TuiMouseEvent)
      })
      ctx.ui.select = async (_, options) => {
        assert.deepEqual(options, ['Open Neovim', 'Pause & open in editor', 'Comment on lines'])
        selected = true
        change?.()
        return 'Open Neovim'
      }
      await perform(ctx, run, 'diff WP2')
      assert.ok(selected)
    }
    await assert.rejects(fromDiff(() => unlinkSync(file)), /File or checkout changed/)
    writeFileSync(file, 'WP2 excerpt')
    await assert.rejects(fromDiff(() => { unlinkSync(file); symlinkSync(join(cwd, 'A.md'), file) }), /File or checkout changed/)
    unlinkSync(file)
    writeFileSync(file, 'WP2 excerpt')
    assert.equal(tmux('list-windows', '-F', '#{window_id}').split('\n').length, 1)
    const screen = (pane: string) => tmux('capture-pane', '-p', '-t', pane)
    const visible = (pane: string, pattern: RegExp) => t.waitFor(() => assert.match(screen(pane), pattern))
    const keys = (pane: string, ...args: string[]) => tmux('send-keys', '-t', pane, ...args)
    const panes: Record<string, string> = {}
    for (const scope of ['General', 'WP1', 'WP2']) {
      if (scope === 'WP2') await fromDiff()
      else await perform(ctx, run, scope === 'General' ? 'nvim' : 'nvim WP1')
      const pane = tmux('display-message', '-p', '#{pane_id}')
      panes[scope] = pane
      if (scope !== 'WP2') keys(pane, ':edit note.txt', 'Enter')
      keys(pane, ':set readonly?', 'Enter')
      await visible(pane, /\breadonly\b/)
      keys(pane, ':OrchestratorStatus', 'Enter')
      await visible(pane, /Orchestrator online/)
      assert.match(screen(pane), new RegExp(scope + ' excerpt'))
    }
    t.diagnostic('General, WP1 and WP2 online with independent checkouts')
    let editor!: Component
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
    await visible(panes.WP1, /No acknowledgement/)
    keys(panes.WP1, ' edited')
    await visible(panes.WP1, /Unsent edited/)
  } finally {
    await Promise.allSettled(runs.map(run => run.close()))
    tmux('kill-server')
    process.env = previous
  }
})
