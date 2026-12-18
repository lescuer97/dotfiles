import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { temporaryDirectory } from './test-fixture.ts'

test('checkout tools require tmux and their own executable, with context scoped to the new editor', async t => {
  const bin = temporaryDirectory(t)
  const previous = process.env
  process.env = { ...previous, PATH: bin, TMUX: 'fixture', PI_WORK_PACKAGE_ID: 'WP9' }
  t.after(() => { process.env = previous })
  const executable = (name: string, script = 'exit 1') =>
    writeFileSync(join(bin, name), '#!/bin/sh\n' + script, { mode: 0o700 })
  const tools = (stage: string) => import('./tmux.ts?' + stage) as Promise<typeof import('./tmux.ts')>
  executable('lazygit')
  assert.equal((await tools('missing-tmux')).checkoutTools.size, 0)
  const output = join(bin, 'args')
  executable('tmux', `printf '%s\\n' "$@" > "${output}"`)
  assert.deepEqual([...(await tools('missing-nvim')).checkoutTools.keys()], ['lazygit'])
  executable('nvim')
  const { openNeovim, openLazygit } = await tools('both')
  const args = () => readFileSync(output, 'utf8').trimEnd().split('\n')
  const run = { orchestratorId: 'A', socketPath: '/private/socket A' }
  const cwd = '/workspace with spaces'
  const file = cwd + '/x ; $HOME.txt'
  const base = (title: string) => ['new-window', '-n', title, '-c', cwd, '/usr/bin/env']
  const context = ['-u', 'PI_WORK_PACKAGE_ID', 'PI_ORCHESTRATOR_ID=A', 'PI_ORCHESTRATOR_SOCKET=/private/socket A']
  await openNeovim(cwd, run, 'WP2', file)
  assert.deepEqual(args(), [...base('WP2 · nvim'), ...context, 'PI_WORK_PACKAGE_ID=WP2', join(bin, 'nvim'), '-R', '--', file])
  await openNeovim(cwd, run)
  assert.deepEqual(args(), [...base('General · nvim'), ...context, join(bin, 'nvim'), '-R'])
  assert.equal(process.env.PI_WORK_PACKAGE_ID, 'WP9')
  await openLazygit(cwd)
  assert.deepEqual(args(), [...base('lazygit'), join(bin, 'lazygit')])
  delete process.env.TMUX
  assert.equal((await tools('outside')).checkoutTools.size, 0)
})
