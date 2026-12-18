import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { temporaryDirectory } from './test-fixture.ts'

test('one review window targets its own pane and keeps editor context out of Lazygit', async t => {
  const bin = temporaryDirectory(t)
  const previous = process.env
  process.env = { ...previous, PATH: bin, TMUX: 'fixture', PI_WORK_PACKAGE_ID: 'WP9' }
  t.after(() => { process.env = previous })
  const executable = (name: string, script = 'exit 1') =>
    writeFileSync(join(bin, name), '#!/bin/sh\n' + script, { mode: 0o700 })
  const tools = (stage: string) => import('./tmux.ts?' + stage) as Promise<typeof import('./tmux.ts')>
  const output = join(bin, 'args')
  executable('tmux', `printf '%s\\n' "$@" >> "${output}"
if [ "$1" = split-window ] && [ "$FAIL_SPLIT" = yes ]; then exit 1; fi
echo '%37'`)
  executable('nvim')
  assert.equal((await tools('missing-lazygit')).canOpenNeovim, false)
  executable('lazygit')
  const { openNeovim, canOpenNeovim } = await tools('both')
  assert.ok(canOpenNeovim)
  const cwd = '/workspace with spaces; $HOME'
  const run = { orchestratorId: 'A', socketPath: '/private/socket A' }
  await openNeovim(cwd, run, 'WP2')
  const args = () => readFileSync(output, 'utf8').trimEnd().split('\n')
  const commands = args()
  const split = commands.indexOf('split-window')
  assert.ok(commands.includes('PI_ORCHESTRATOR_SOCKET=' + run.socketPath))
  assert.ok(commands.includes('PI_WORK_PACKAGE_ID=WP2'))
  assert.deepEqual(commands.slice(split, split + 7), ['split-window', '-h', '-d', '-t', '%37', '-c', cwd])
  assert.ok(!commands.slice(split).some(arg => arg.startsWith('PI_') && arg.includes('=')))
  process.env.FAIL_SPLIT = 'yes'
  await assert.rejects(openNeovim(cwd, run), /split-window/)
  assert.deepEqual(args().slice(-3), ['kill-pane', '-t', '%37'])
  delete process.env.TMUX
  assert.equal((await tools('outside')).canOpenNeovim, false)
})
