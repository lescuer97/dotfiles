import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { temporaryDirectory } from './test-fixture.ts'

test('one review window targets its own pane and keeps editor context out of Lazygit', async t => {
  const bin = temporaryDirectory(t)
  const overrides = { PATH: bin, TMUX: 'fixture', TMUX_PANE: '%1', PI_WORK_PACKAGE_ID: 'WP9' }
  const previous = Object.entries(overrides).map(([key]) => [key, process.env[key]] as const)
  Object.assign(process.env, overrides)
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  const executable = (name: string, script = 'exit 1') =>
    writeFileSync(join(bin, name), '#!/bin/sh\n' + script, { mode: 0o700 })
  const tools = (stage: string) => import('./tmux.ts?' + stage) as Promise<typeof import('./tmux.ts')>
  const output = join(bin, 'args')
  const listing = join(bin, 'listing')
  writeFileSync(listing, '')
  executable('tmux', `printf '%s\\n' "$@" >> "${output}"
case "$1" in
  list-panes) /bin/cat "${listing}" ;;
  new-window) echo '%37:137' ;;
  split-window) if [ -f "${bin}/fail-split" ]; then exit 1; fi; echo '%38:138' ;;
  display-message) /bin/cat "${bin}/$4" ;;
esac`)
  executable('nvim')
  assert.equal((await tools('missing-lazygit')).canOpenNeovim, false)
  executable('lazygit')
  const { openNeovim, canOpenNeovim } = await tools('both')
  assert.ok(canOpenNeovim)
  const cwd = '/workspace with spaces; $HOME #{pane_id}'
  const run = { orchestratorId: 'A', socketPath: '/private/socket A;' }
  await openNeovim(cwd, run, 'WP2')
  const args = () => readFileSync(output, 'utf8').trimEnd().split('\n')
  const commands = args()
  const split = commands.indexOf('split-window')
  assert.ok(commands.includes('PI_ORCHESTRATOR_SOCKET=/private/socket A\\;'))
  assert.ok(commands.includes('PI_WORK_PACKAGE_ID=WP2'))
  assert.deepEqual(commands.slice(split, split + 7),
    ['split-window', '-h', '-d', '-t', '%37', '-c', '/workspace with spaces; $HOME ##{pane_id}'])
  const mark = commands.indexOf('set-option')
  assert.ok(!commands.slice(split, mark).some(arg => arg.startsWith('PI_') && arg.includes('=')))
  for (const key of ['PI_ORCHESTRATOR_ID', 'PI_ORCHESTRATOR_SOCKET', 'PI_WORK_PACKAGE_ID',
    'GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE']) {
    const arg = commands.indexOf(key, split)
    assert.ok(arg > split && arg < mark)
    assert.equal(commands[arg - 1], '-u')
  }
  const review = commands.at(-1)!
  assert.match(review, /^%37:137:%38:138:[\da-f]{64}$/)
  writeFileSync(join(bin, '%37'), cwd + '\n')
  writeFileSync(join(bin, '%38'), cwd + '\n')
  const editor = '$0 @3 %37:137 0 nvim ' + review
  const status = '$0 @3 %38:138 0 lazygit '
  const list = (...lines: string[]) => writeFileSync(listing, lines.join('\n') + '\n')
  const check = async (target: string, callback: () => Promise<void>) => {
    writeFileSync(output, '')
    await callback()
    const invoked = args()
    assert.equal(invoked.includes('new-window'), target === 'new')
    assert.ok(!invoked.includes('kill-pane'))
    assert.deepEqual(invoked.slice(0, 4), ['list-panes', '-s', '-t', '%1'])
    if (target === 'reuse') assert.deepEqual(invoked.slice(-7),
      ['select-window', '-t', '$0:@3', ';', 'select-pane', '-t', '%37'])
  }
  list(editor, status)
  const reopen = () => openNeovim(cwd, run, 'WP2')
  await check('reuse', reopen)
  await check('new', () => openNeovim(cwd, { ...run, socketPath: '/private/another socket' }, 'WP2'))
  await check('new', () => openNeovim(cwd, { ...run, socketPath: '\0pi-orch-fixture' }, 'WP2'))
  assert.ok(args().includes('PI_ORCHESTRATOR_SOCKET=@pi-orch-fixture'))
  await check('new', () => openNeovim(cwd, { ...run, orchestratorId: 'B' }, 'WP2'))
  await check('new', () => openNeovim(cwd, run))
  await check('new', () => openNeovim(cwd, run, 'WP3'))
  for (const invalid of ['', status.replace('@3', '@4'), status.replace('$0', '$1'),
    status.replace(' 0 ', ' 1 '), status.replace('138', '139'), status.replace('lazygit', 'bash')]) {
    list(editor, invalid)
    await check('new', reopen)
  }
  list(editor.replace('%37:137 0', '%37:140 0'), status)
  await check('new', reopen)
  list(editor, status)
  writeFileSync(join(bin, '%38'), '/other checkout\n')
  await check('new', reopen)
  writeFileSync(join(bin, 'fail-split'), '')
  await assert.rejects(openNeovim(cwd, run), /split-window/)
  assert.deepEqual(args().slice(-3), ['kill-pane', '-t', '%37'])
  delete process.env.TMUX
  assert.equal((await tools('outside')).canOpenNeovim, false)
})
