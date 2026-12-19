import assert from 'node:assert/strict'
import { test } from 'node:test'
import { visibleWidth, type TUI, type TuiMouseEvent } from '@earendil-works/pi-tui'
import { board, type Row } from '../ui/board.ts'

function fixture() {
  const rows: Row[] = [
    { id: 'plan', label: 'Résumé 🌱', details: ['\x1b[2Jtext', ...Array.from({ length: 30 }, (_, i) => 'line ' + i)] },
    { id: 'task', level: 1, label: 'Verify', details: ['pending'] },
    { id: 'pause', label: 'Pause', details: [], action: 'pause' },
  ]
  const results: unknown[] = []
  const tui = { terminal: { rows: 14 }, requestRender() {} } as unknown as TUI
  const view = board(tui, rows, 'plan', result => results.push(result))
  const render = (width = 95) => {
    const lines = view.render(width)
    for (const line of lines) assert.equal(visibleWidth(line), width)
    return lines.join('\n')
  }
  return { rows, results, render, input: view.handleInput!, click: (x: number, y: number) =>
    view.handleMouse!({ type: 'click', button: 'left', x, y } as TuiMouseEvent) }
}

test('board fits resized terminals, sanitizes labels and scrolls the reader', () => {
  const { render, input } = fixture()
  for (const width of [1, 23, 67, 68, 120]) assert.doesNotMatch(render(width), /\x1b\[2J/)
  input('\t')
  assert.match(render(40), /line 0/)
  input('\x1b[6~')
  assert.match(render(40), /line 10/)
})

test('board preserves selected identity on refresh and dispatches clicked actions', () => {
  const { render, click, rows, results } = fixture()
  render()
  click(5, 2)
  assert.match(render(), /pending/)
  rows[1].details = ['complete']
  rows.unshift({ id: 'new', label: 'Create', details: [] })
  assert.match(render(), /complete/)
  click(5, 4)
  assert.deepEqual(results, [{ id: 'pause', action: 'pause' }])
})

test('folded descendants are skipped and escape never executes the selected action', () => {
  const { render, input, results } = fixture()
  render()
  input('\x1b[D')
  assert.doesNotMatch(render(), /Verify/)
  input('j')
  render()
  input('\x1b')
  assert.deepEqual(results, [{ id: 'pause' }])
})

test('board saves and restores folded rows and width', () => {
  const prefs = {}
  const tui = { terminal: { rows: 14 }, requestRender() {} } as unknown as TUI
  const create = () => board(tui, fixture().rows, 'plan', () => {}, prefs)
  const view = create()
  view.render(96)
  view.handleInput!('+')
  view.handleInput!('\x1b[D')
  assert.deepEqual(prefs, { width: 39, folded: ['plan'] })
  assert.doesNotMatch(create().render(96).join(''), /Verify/)
})

test('returning to a long plan restores the viewport around the selected row', () => {
  const prefs = {}
  const tui = { terminal: { rows: 11 }, requestRender() {} } as unknown as TUI
  const rows = Array.from({length: 40}, (_, i) => ({ id: String(i), label: 'Task ' + i, details: [] }))
  const view = board(tui, rows, '22', () => {}, prefs)
  view.render(95)
  view.handleInput!('k')
  view.handleInput!('k')
  const before = view.render(95)
  assert.deepEqual(board(tui, rows, '20', () => {}, prefs).render(95), before)
})

test('large previews read on demand, clamp at the end and refresh on replacement', () => {
  const { rows, render, input } = fixture()
  let reads = 0
  rows[0].details = new Proxy(Array.from({ length: 25 }, (_, i) => 'entry ' + i), {
    get(target, key, receiver) {
      if (/^\d+$/.test(String(key))) reads++
      return Reflect.get(target, key, receiver)
    },
  })
  input('\t')
  assert.match(render(), /entry 9/)
  render()
  assert.equal(reads, 11)
  input('\x1b[6~')
  assert.match(render(), /entry 19/)
  input('\x1b[6~')
  assert.match(render(), /entry 24/)
  assert.match(render(), /16\/16/)
  rows[0].details = ['updated']
  assert.match(render(), /updated/)
})
