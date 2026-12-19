import { writeFileSync } from 'node:fs'
import { createBroker } from '../bus/broker.ts'
import { temporaryDirectory } from './test-fixture.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { TUI } from '@earendil-works/pi-tui'
import { inline } from '../ui/inline.ts'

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

test('live chat preserves the caret, manual edits and pending comments across Escape', async t => {
  const cwd = temporaryDirectory(t)
  writeFileSync(cwd + '/a', 'x')
  const { broker, draft } = createBroker('A', async () => cwd)
  t.after(() => broker.stop())
  await broker.start()
  const append = (comment: string) => broker.call('orchestrator.comment', {
    orchestratorId: 'A', file: { name: 'a', path: 'a' }, comment,
    selection: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 2, text: 'x' },
  })
  let renders = 0
  const tui = { terminal: { rows: 60 }, requestRender() { renders++ } } as unknown as TUI
  const replies: (string | undefined)[] = []
  const open = () => inline(tui, 'Chat', draft.text, true, value => replies.push(value), draft)
  await append('AB')
  const view = open()
  view.render(80)
  view.handleInput!('\x1b[D')
  view.handleInput!('1')
  const before = renders
  await append('second')
  assert.ok(renders > before)
  view.handleInput!('2')
  assert.match(view.render(80).join('\n'), /second/)
  view.handleInput!('\x1b')
  assert.deepEqual(replies, [undefined])
  assert.equal(broker.localBus.listenerCount('draft.append'), 0)
  assert.match(draft.text, /A12B\n\n## General.*second$/s)
  const saved = draft.text
  open().handleInput!('\r')
  assert.deepEqual(replies, [undefined, saved])
  assert.equal(draft.text, '')
  assert.equal(broker.localBus.listenerCount('draft.append'), 0)
})

test('plan chat keeps the sidebar and transcript beside a working composer', async () => {
  const { editChat } = await import('../ui/dashboard.ts')
  const draft = { text: '', onAppend: () => () => {} }
  const tui = { terminal: { rows: 20 }, requestRender() {} } as unknown as TUI
  const ctx = { ui: { custom(factory: Parameters<import('../host.ts').Context['ui']['custom']>[0]) {
    return new Promise(resolve => {
      const view = factory(tui, {}, {}, resolve)
      const frame = view.render(108)
      assert.ok(frame.some(line => line.includes('Search plan') && line.includes('Review WP1')))
      assert.ok(view.render(45).join('').includes('Review WP1'))
      view.handleInput!('x')
      view.handleInput!('\r')
    })
  } } } as unknown as import('../host.ts').Context
  const sent = await editChat(ctx, draft, ['Review WP1'], {
    rows: [{ id: 'plan', label: 'Search plan', details: [] }], prefs: { selected: 'plan' },
  })
  assert.equal(sent, 'x')
})

test('plan chat completes Pi skills, dismisses the picker first and recalls operator turns', async () => {
  const { setTimeout: delay } = await import('node:timers/promises')
  const tui = { terminal: { rows: 24 }, requestRender() {} } as unknown as TUI
  const replies: (string | undefined)[] = []
  const draft = { text: '', onAppend: () => () => {} }
  const open = () => inline(tui, 'Chat', '', true, value => replies.push(value), draft,
    ['You · Last question', 'Orchestrator · **Review** the plan.'], [{ name: 'skill:code-review', description: 'Find defects' }])
  const view = open()
  assert.doesNotMatch(view.render(80).join(''), /\*\*Review/)
  view.handleInput!('/')
  await delay(50)
  assert.match(view.render(80).join(''), /skill:code-review/)
  view.handleInput!('\x1b')
  assert.deepEqual(replies, [])
  for (const char of 'review') view.handleInput!(char)
  await delay(50)
  view.handleInput!('\t')
  assert.equal(draft.text, '/skill:code-review ')
  view.handleInput!('x')
  view.handleInput!('\r')
  assert.deepEqual(replies, ['/skill:code-review x'])
  const next = open()
  next.handleInput!('\x1b[A')
  assert.equal(draft.text, 'Last question')
})
