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
