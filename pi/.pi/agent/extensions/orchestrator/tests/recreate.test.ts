import assert from 'node:assert/strict'
import { existsSync, readFileSync, renameSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { actionFixture } from './actions-fixture.ts'
import { git } from '../plans/binding.ts'

const one = '## WP1 — Export\n- [ ] T1 — Save exports\n  - Done when: Exports persist\n'

test('confirmed recreation copies supported edits, retains the original checkout and independently rechecks', async t => {
  const { run, trial, finish, control, receipts } = await actionFixture(t, 1, one)
  await run.execution.start()
  trial.observed = true
  const [old] = (await run.execution.inspect()).workspaces
  const bytes = Buffer.from([0, 3, 5, 255])
  writeFileSync(join(old.cwd, 'README.md'), 'modified tracked text\n')
  writeFileSync(join(old.cwd, 'export.bin'), bytes, { mode: 0o755 })
  unlinkSync(join(old.cwd, 'terminal/.bashrc'))
  writeFileSync(join(old.cwd, '.gitignore'), 'worktree-cache\n')
  writeFileSync(join(old.cwd, 'worktree-cache'), 'not transferred')
  await finish(trial.calls[0], { implemented: true, summary: 'ready for independent check' })
  await assert.rejects(run.workspace.recreate('WP1'), /idle/)
  await run.execution.pause()
  await finish(trial.calls.at(-1)!, { check: 'Exports persist', passed: true, evidence: 'verified on the original checkout' })
  const originalStatus = git(old.cwd, 'status', '--porcelain')
  const originalIndex = readFileSync(join(old.gitDir, 'index'))
  assert.match(await run.workspace.recreate('WP1'), /declined/)
  assert.deepEqual((await run.execution.inspect()).workspaces[0], old)
  control.onConfirm = (_title, details) => {
    assert.match(details, /Pinned base:.*export\.bin/s)
    return true
  }
  assert.match(await run.workspace.recreate('WP1'), /Choose Resume for fresh checks/)
  const state = await run.execution.inspect()
  const [next] = state.workspaces
  assert.notEqual(next.cwd, old.cwd)
  assert.notEqual(next.branch, old.branch)
  assert.equal(git(next.cwd, 'rev-parse', 'HEAD'), old.base)
  assert.equal(git(old.cwd, 'rev-parse', 'HEAD'), old.base)
  assert.deepEqual(readFileSync(join(old.gitDir, 'index')), originalIndex)
  assert.equal(git(old.cwd, 'status', '--porcelain'), originalStatus)
  assert.deepEqual(readFileSync(join(next.cwd, 'export.bin')), bytes)
  assert.equal(statSync(join(next.cwd, 'export.bin')).mode & 0o111, 0o111)
  assert.equal(readFileSync(join(next.cwd, 'README.md'), 'utf8'), 'modified tracked text\n')
  assert.equal(existsSync(join(next.cwd, 'terminal/.bashrc')), false)
  assert.equal(existsSync(join(next.cwd, 'worktree-cache')), false)
  assert.equal(readFileSync(join(old.cwd, 'worktree-cache'), 'utf8'), 'not transferred')
  assert.deepEqual(state.corrections.at(-1)?.previousWorkspace, old)
  assert.ok(state.corrections.at(-1)?.retired.some(a => a.state === 'verified'))
  assert.deepEqual(state.milestones, [])
  assert.deepEqual(state.reviews, [])
  assert.equal(trial.calls.length, 2)
  assert.ok(receipts.some(r => r.action === 'workspace.install' && r.parentId === receipts.findLast(r => r.action === 'workspace.recreate')?.requestId))
  await run.execution.resume()
  const debug = trial.calls.at(-1)!
  assert.equal(debug.cwd, next.cwd)
  assert.equal(debug.agent, 'debug')
  await finish(debug, { check: 'Exports persist', passed: true, evidence: 'verified the copied work independently' })
  assert.match(trial.calls.at(-1)!.task, /Stage: simplify;/)
  assert.deepEqual((await run.execution.inspect()).milestones, [])
})

test('chat can recreate a missing worktree when the pinned branch and admin still match, never a foreign replacement', async t => {
  const { temp, run, trial, finish, control, reply, receipts } = await actionFixture(t, 1, one)
  await run.execution.start()
  trial.observed = true
  const [old] = (await run.execution.inspect()).workspaces
  await finish(trial.calls[0], { implemented: false, category: 'ambiguity', summary: 'Operator needs a new checkout' })
  const offline = join(temp, 'offline-backup')
  writeFileSync(join(old.cwd, 'local-only'), 'recover separately')
  renameSync(old.cwd, offline)
  symlinkSync(offline, old.cwd)
  await assert.rejects(run.workspace.recreate('WP1'), /Foreign|ownership/)
  assert.equal(control.confirms, 0)
  unlinkSync(old.cwd)
  reply({ answer: 'Explicit recreation.', offered: { kind: 'recreate_worktree' } })
  control.onConfirm = (_title, details) => {
    assert.match(details, /directory is missing.*no missing local files can be recovered/s)
    return true
  }
  assert.match(String(await run.chat.send('Can you recreate the missing WP1 worktree?')), /Recreated at/)
  const { workspaces: [next], corrections, milestones } = await run.execution.inspect()
  assert.notEqual(next.cwd, old.cwd)
  assert.equal(git(next.cwd, 'rev-parse', 'HEAD'), old.base)
  assert.equal(git(next.cwd, 'rev-parse', 'refs/heads/' + old.branch), old.base)
  assert.ok(existsSync(old.gitDir))
  assert.equal(existsSync(old.cwd), false)
  assert.equal(readFileSync(join(offline, 'local-only'), 'utf8'), 'recover separately')
  assert.equal(existsSync(join(next.cwd, 'local-only')), false)
  assert.equal(trial.calls.at(-1)?.cwd, next.cwd)
  assert.equal(trial.calls.at(-1)?.agent, 'worker')
  assert.deepEqual(corrections.at(-1)?.previousWorkspace, old)
  assert.deepEqual(milestones, [])
  assert.ok(receipts.some(r => r.action === 'workspace.recreate'))
})

test('recreation rejects staged paths and file changes during confirmation without creating a checkout', async t => {
  const { run, trial, finish, control } = await actionFixture(t, 1, one)
  await run.execution.start()
  trial.observed = true
  const [old] = (await run.execution.inspect()).workspaces
  await finish(trial.calls[0], { implemented: false, category: 'ambiguity', summary: 'Investigate the checkout' })
  const path = join(old.cwd, 'export.txt')
  writeFileSync(path, 'original')
  git(old.cwd, 'add', '--', 'export.txt')
  const branches = git(old.cwd, 'branch', '--list')
  await assert.rejects(run.workspace.recreate('WP1'), /Staged/)
  git(old.cwd, 'reset', '--', 'export.txt')
  control.onConfirm = () => {
    writeFileSync(path, 'new user edit')
    return true
  }
  await assert.rejects(run.workspace.recreate('WP1'), /changed; review and confirm again/)
  assert.equal(git(old.cwd, 'branch', '--list'), branches)
  assert.equal(readFileSync(path, 'utf8'), 'new user edit')
  assert.deepEqual((await run.execution.inspect()).workspaces[0], old)
})
