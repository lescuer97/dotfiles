import type { TUI } from '@earendil-works/pi-tui'
import { board } from '../ui/board.ts'
import { attention } from '../ui/attention.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { sections, scope } from '../ui/sections.ts'

test('sections count plans and review actions separately without changing their identities or source levels', () => {
  const items: Parameters<typeof sections>[0] = [
    { key: 'a', title: 'Alpha', phase: 'running', rows: [
      { id: 'a:README', label: 'Alpha', details: [] },
      { id: 'a:WP1', label: 'WP1', details: [], level: 1 },
    ], reviews: [
      { id: 'a:r1', label: 'Alpha WP1', details: [], action: 'nvim WP1' },
      { id: 'a:r2', label: 'Alpha WP2', details: [], action: 'nvim WP2' },
    ] },
    { key: 'b', title: 'Beta', phase: 'review', rows: [{ id: 'b:README', label: 'Beta', details: [] }], reviews: [] },
  ]
  const rows = sections(items)
  assert.deepEqual(rows.filter(r => !r.level).map(r => r.label), [
    'PLAN REVIEW · 1', 'READY · 0', 'NEEDS REVIEW · 2', 'RUNNING · 1',
    'PAUSED · 0', 'FINAL REVIEW · 0', 'ARCHIVED · 0',
  ])
  assert.deepEqual(rows.filter(r => r.level).map(r => [r.id, r.level]), [
    ['b:README', 1], ['a:r1', 1], ['a:r2', 1], ['a:README', 1], ['a:WP1', 2],
  ])
  assert.deepEqual(rows.filter(r => r.action).map(r => r.action), ['nvim WP1', 'nvim WP2'])
  assert.equal(items[0].rows[1].level, 1)
})

test('draft scope exposes dependencies and checks without execution controls', () => {
  const rows = scope({ cwd: '/', path: 'README.md', head: 'abcd', target: 'HEAD', fingerprint: 'fp', packages: [
    { id: 'WP2', title: 'Save', blockers: ['WP1'], context: 'Persist searches', tasks: [
      { id: 'T2', title: 'Store', doneWhen: 'Survives reload', blockers: ['T1'] },
    ] },
  ] })
  assert.deepEqual(rows.map(r => [r.id, r.level, r.action]), [['WP2', 0, undefined], ['T2', 1, undefined]])
  assert.match(rows[0].details.join(' '), /WP1/)
  assert.match(rows[1].details.join(' '), /T1.*Survives reload/)
})

test('attention groups current blockers, preserves parallel review evidence and drops resolved history', () => {
  const plan = { cwd: '/', path: 'README.md', head: 'abcd', target: 'HEAD', fingerprint: 'fp', packages: [
    { id: 'WP1', title: 'Save', blockers: [], context: '', tasks: [
      { id: 'T1', title: 'Store', doneWhen: 'Survives reload', blockers: [] },
    ] },
  ] }
  const task = { packageId: 'WP1', task: 'T1', agent: 'debug', check: 'Reload', state: 'blocked' } as const
  const state: Parameters<typeof attention>[3] = { corrections: [], retries: [], paused: false, milestones: [], workspaces: [],
    attempts: [
      { ...task, requestId: '1', evidence: 'old task' },
      { ...task, requestId: '2', state: 'verified' },
      { ...task, requestId: '3', round: 1, stage: 'spec', evidence: 'old review' },
      { ...task, requestId: '4', round: 2, stage: 'spec', evidence: 'missing check' },
      { ...task, requestId: '5', round: 2, stage: 'standards', state: 'running' },
    ], reviews: [{ packageId: 'WP1', round: 2, stale: false, drafted: false, digest: 'abc' }] }
  const rows = () => attention('k', 'Plan', plan, state)
  const menu = sections([{ key: 'k', title: 'Plan', phase: 'running', rows: [{ id: 'k:README', label: 'Plan', details: [] }], reviews: [], attention: rows() }])
  assert.ok(menu.some(row => row.label === 'NEEDS ATTENTION · 1'))
  const row = menu.find(row => row.id === 'k:attention-WP1')!
  assert.equal(row.action, 'resolve WP1')
  assert.match(row.details.join(' '), /missing check.*standards/)
  assert.doesNotMatch(row.details.join(' '), /old/)
  state.attempts[4].state = 'blocked'
  state.attempts[4].evidence = 'second issue'
  assert.equal(rows().length, 1)
  assert.match(rows()[0].details.join(' '), /missing check.*second issue/)
  state.attempts[3].state = 'verified'
  state.attempts[4].state = 'uncertain'
  state.paused = true
  assert.match(rows()[0].details.join(' '), /standards · Launch unconfirmed.*Resume.*Request 5/)
  state.attempts[4].stage = 'scope'
  assert.doesNotMatch(rows()[0].details.join(' '), /skip this step/)
  state.reviews[0].round++
  assert.deepEqual(rows(), [])
  state.reviews[0].stale = true
  assert.match(rows()[0].details.join(' '), /snapshot changed/)
  state.milestones.push({ packageId: 'WP1', tip: 'abcd', branch: 'a', target: 'base', commitCount: 1 })
  assert.deepEqual(rows(), [])
})

test('identical WP1 findings stay inside their own plan across reordering and resolution', () => {
  const plans = ['a', 'b'].map(key => ({
    key, title: 'Same title', phase: 'running' as const, reviews: [],
    rows: [{ id: key + ':README', label: 'Same title', details: [] },
      { id: key + ':WP1', label: 'WP1', level: 1, details: [] }],
    attention: [
      { id: key + ':attention-WP1', label: 'WP1', details: [key], action: 'resolve WP1' },
      { id: key + ':setup-WP1', label: 'Setup', details: [key], action: 'setup WP1 ' + key },
    ],
  }))
  const rows = sections(plans)
  assert.deepEqual(rows.filter(r => r.level).map(r => [r.id, r.level]), [
    ['a:README', 1], ['a:attention', 2], ['a:attention-WP1', 3], ['a:setup-WP1', 3], ['a:WP1', 2],
    ['b:README', 1], ['b:attention', 2], ['b:attention-WP1', 3], ['b:setup-WP1', 3], ['b:WP1', 2],
  ])
  const selected: unknown[] = []
  const tui = { terminal: { rows: 35 }, requestRender() {} } as unknown as TUI
  const view = board(tui, rows, 'b:setup-WP1', choice => selected.push(choice), { folded: ['a:attention'] })
  view.render(120)
  rows.splice(0, rows.length, ...sections([...plans].reverse()))
  view.render(120)
  view.handleInput!('\r')
  assert.deepEqual(selected, [{ id: 'b:setup-WP1', action: 'setup WP1 b' }])

  plans[0].attention = []
  const updated = sections(plans.reverse())
  assert.equal(updated.find(r => r.id === 'a:attention')?.label, 'NEEDS ATTENTION · 0')
  assert.deepEqual(updated.filter(r => r.action).map(r => [r.id, r.action]), [
    ['b:attention-WP1', 'resolve WP1'], ['b:setup-WP1', 'setup WP1 b'],
  ])
})
