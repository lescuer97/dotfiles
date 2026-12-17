import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { TUI } from '@earendil-works/pi-tui'
import { inline } from './inline.ts'

for (const multi of [true, false]) test('inline ' + (multi ? 'editor' : 'input') + ' keeps height and handles submit and cancel', () => {
  const terminal = { rows: 24 }
  const tui = { terminal, requestRender() {} } as unknown as TUI
  const replies: (string | undefined)[] = []
  const open = () => inline(tui, 'Title', 'Start', multi, v => replies.push(v))
  const view = open()
  assert.equal(view.render(80).length, 22)
  if (multi) view.handleInput!('\n')
  view.handleInput!('x')
  terminal.rows = 13
  assert.equal(view.render(50).length, 11)
  view.handleInput!('\r')
  open().handleInput!('\x1b')
  assert.deepEqual(replies, [multi ? 'Start\nx' : 'Startx', undefined])
})
