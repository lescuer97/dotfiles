import assert from 'node:assert/strict'
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { test } from 'node:test'
import { formatComment } from '../bus/comment.ts'
import { temporaryDirectory } from './test-fixture.ts'

const request = {
  orchestratorId: 'A',
  file: { path: 'init.lua', name: 'init.lua' },
  selection: { startLine: 1, startColumn: 2, endLine: 1, endColumn: 7, text: 'é猫' },
  comment: 'Explain this choice',
}

test('comments quote unsaved excerpts and keep terminal controls out of the draft', t => {
  const cwd = temporaryDirectory(t)
  writeFileSync(join(cwd, 'init.lua'), 'saved')
  assert.equal(formatComment(request, cwd), '## General\n\ninit.lua:1:2–1:7\n> é猫\n\nExplain this choice')
  const selection = { ...request.selection, endLine: 2, endColumn: 2, text: 'é\x1b\nx' }
  assert.equal(formatComment({ ...request, selection, packageId: 'WP2', comment: 'fix\u202e' }, cwd),
    '## WP2\n\ninit.lua:1:2–2:2\n> é?\n> x\n\nfix?')
})

test('malformed comments and inverted or non-integer positions are rejected', t => {
  const cwd = temporaryDirectory(t)
  writeFileSync(join(cwd, 'init.lua'), '')
  for (const comment of ['   ', null, 2]) {
    assert.throws(() => formatComment({ ...request, comment }, cwd), /nonblank/)
  }
  for (const patch of [{ text: 1 }, { text: '' }, { startLine: 2 }, { endColumn: 1 }, { startColumn: 0 },
    { endLine: 1.5 }, { endColumn: '7' }]) {
    const selection = { ...request.selection, ...patch }
    assert.throws(() => formatComment({ ...request, selection }, cwd), /selection/)
  }
})

test('comments require a canonical checkout-relative regular file and matching basename', t => {
  const root = temporaryDirectory(t)
  const cwd = join(root, 'checkout')
  mkdirSync(join(cwd, '.git'), { recursive: true })
  for (const path of ['init.lua', '.env', '../outside', '.git/config']) writeFileSync(join(cwd, path), '')
  symlinkSync(join(root, 'outside'), join(cwd, 'link'))
  for (const path of ['.env', '.git/config', 'link', '../outside', './init.lua', 'x/../init.lua',
    join(cwd, 'init.lua'), 'missing']) {
    assert.throws(() => formatComment({ ...request, file: { path, name: basename(path) } }, cwd), /file/)
  }
  assert.throws(() => formatComment({ ...request, file: { path: 'init.lua', name: 'other' } }, cwd), /file/)
})
