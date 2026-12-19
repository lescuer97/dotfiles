import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { temporaryDirectory } from './test-fixture.ts'
import { join } from 'node:path'
import { git, reviewPlan } from '../plans/binding.ts'
import { ensureIntegration, integration } from '../workspace/integration.ts'
import { accepted } from '../review/pull-requests.ts'
import { planItem } from '../ui/lifecycle.ts'
import { finishLocal, pendingFinish } from '../review/cleanup.ts'
import { finalRows } from '../ui/delivery.ts'
import type { Context } from '../host.ts'

for (const mode of ['accept', 'reject'] as const) for (const interrupted of [false, true])
test(mode + (interrupted ? ' resumes after ref lock failure and preserves ignored files' : ' removes owned temporary worktrees and branches'), async t => {
  const temp = temporaryDirectory(t)
  const cwd = join(temp, 'project')
  const directory = join(temp, 'run')
  git(temp, 'init', '-b', 'master', cwd)
  git(cwd, 'config', 'user.name', 'Fixture')
  git(cwd, 'config', 'user.email', 'test@example.invalid')
  writeFileSync(join(cwd, 'existing'), 'original')
  git(cwd, 'add', 'existing')
  git(cwd, 'commit', '-m', 'Initial')
  const base = git(cwd, 'rev-parse', 'HEAD')
  writeFileSync(join(cwd, 'existing'), 'local edit')
  const source = { cwd, path: 'scratch-plan.md' }
  writeFileSync(join(cwd, source.path), '## WP1 — Save searches\n- [ ] T1 — Save\n  - Done when: Saved\n')
  writeFileSync(join(cwd, '.git/info/exclude'), '.local-secret\n')
  const main = ensureIntegration(directory, source)
  const branch = integration(directory, reviewPlan(source))!.prefix + '/wp1-save'
  writeFileSync(join(main, 'reviewed'), 'new file')
  git(main, 'add', 'reviewed')
  git(main, 'commit', '-m', 'Reviewed package')
  const tip = git(main, 'rev-parse', 'HEAD')
  const milestone = 'orchestrator/abc123abc123/WP1'
  git(cwd, 'branch', milestone, tip)
  const worker = join(directory, 'worktrees', 'wp1')
  git(cwd, 'worktree', 'add', '-b', branch, worker, tip)
  const gitDir = realpathSync(git(worker, 'rev-parse', '--absolute-git-dir'))
  git(worker, 'read-tree', base)
  git(worker, 'update-ref', 'HEAD', base, tip)
  const state = {
    corrections: [], retries: [], paused: true, attempts: [], reviews: [],
    milestones: [{ packageId: 'WP1', branch: milestone, tip, target: base, commitCount: 1 }],
    workspaces: [{ packageId: 'WP1', base, branch, cwd: worker, gitDir }],
  }
  const secret = join(worker, '.local-secret')
  mkdirSync(join(worker, "empty-output"))
  const ui = { notify() {}, confirm: async () => { assert.equal(mode, 'reject'); return true } } as unknown as Context['ui']
  const cleanup = () => finishLocal(source, directory, state, ui, mode)
  if (interrupted) {
    writeFileSync(secret, 'preserve')
    const lock = join(cwd, '.git/refs/heads', milestone + '.lock')
    writeFileSync(lock, '')
    await assert.rejects(cleanup(), /update-ref/)
    assert.equal(existsSync(main), false)
    assert.equal(git(cwd, 'rev-parse', milestone), tip)
    assert.equal(git(cwd, 'branch', '--list', 'codex/*'), '')
    assert.deepEqual(finalRows(reviewPlan(source), tip, directory).map(r => r.action), [mode])
    const item = planItem(directory,source,'Test','Test',{plan:reviewPlan(source),started:false,directory,state})
    assert.deepEqual(item.rows.flatMap(r=>r.action ?? []),['delivery'])
    await assert.rejects(finishLocal(source, directory, state, ui, mode === 'accept' ? 'reject' : 'accept'), /original delivery/)
    rmSync(lock)
    ui.confirm = async () => { throw Error('Already confirmed') }
    assert.deepEqual(await cleanup(), {kept:[worker]})
    assert.deepEqual(await cleanup(), {kept:[worker]})
    assert.equal(git(cwd, 'branch', '--list', milestone), '')
    assert.equal(accepted(directory)?.packages[0].tip, mode === 'accept' ? tip : undefined)
    assert.equal(git(cwd, 'rev-parse', 'master'), base)
    assert.equal(readFileSync(secret,'utf8'), 'preserve')
    return
  }
  if (mode === 'reject') {
    ui.confirm = async () => { writeFileSync(secret, 'preserve'); return true }
    await assert.rejects(cleanup(), /ignored path/)
    assert.ok(existsSync(secret))
    rmSync(secret)
    ui.confirm = async () => false
    assert.equal(await cleanup(), false)
    assert.ok(existsSync(worker))
    assert.equal(git(cwd, 'rev-parse', 'HEAD'), base)
    ui.confirm = async () => true
  }
  if (mode === 'accept') {
    const name = 'codex/final-' + reviewPlan(source).fingerprint.slice(0, 12)
    git(cwd, 'branch', name, base)
    await assert.rejects(cleanup(), /already exists/)
    assert.equal(git(cwd, 'rev-parse', name), base)
    git(cwd, 'branch', '-d', name)
    writeFileSync(join(cwd, 'reviewed'), 'conflicting')
    git(cwd, 'add', 'reviewed')
  }
  assert.deepEqual(await cleanup(), {kept: []})
  assert.equal(accepted(directory)?.packages[0].tip, mode === 'accept' ? tip : undefined)
  writeFileSync(join(directory, 'archived.json'), '{}')
  const archived = (access?: import('../review/github-access.ts').GitHubAccess) =>
    planItem(directory, source, 'Test', 'Test', undefined, undefined, access)
  assert.deepEqual(archived().rows.map(row => row.label), ['Test', 'Use README as new plan'])
  const item = archived({repo:'team/project', url:'https://github.com/team/project', base:'master'})
  assert.deepEqual(item.rows.filter(row => row.action?.startsWith('pr ')).map(row => row.action), mode === 'accept' ? ['pr WP1', 'pr Final'] : [])
  assert.equal(readFileSync(join(cwd, 'existing'), 'utf8'), 'local edit')
  assert.equal(existsSync(worker), false)
  assert.equal(existsSync(main), false)
  assert.ok(existsSync(join(cwd, source.path)))
  assert.equal(git(cwd, 'branch', '--list', 'orchestrator/*'), '')
  assert.equal(git(cwd, 'rev-parse', 'master'), base)
  if (mode === 'accept') {
    assert.equal(git(cwd, 'show', ':reviewed'), 'conflicting')
    assert.equal(git(cwd, 'rev-parse', 'codex/final-' + reviewPlan(source).fingerprint.slice(0, 12)), tip)
  } else assert.equal(git(cwd, 'branch', '--list', 'codex/*'), '')
})

for (const scenario of ['empty', 'initialized', 'changed pin'] as const) {
  test(`delivery with pinned submodules: ${scenario}`, async t => {
    const temp = temporaryDirectory(t)
    const cwd = join(temp, 'project')
    const module = join(temp, 'submodule')
    const directory = join(temp, 'run')
    const path = 'vendor/library'
    for (const repo of [cwd, module]) {
      git(temp, 'init', '-b', 'master', repo)
      git(repo, 'config', 'user.name', 'Fixture')
      git(repo, 'config', 'user.email', 'test@example.invalid')
      writeFileSync(join(repo, 'code'), 'original')
      git(repo, 'add', 'code')
      git(repo, 'commit', '-m', 'Initial')
    }
    writeFileSync(join(module, '.gitignore'), 'target/\n')
    git(module, 'add', '.gitignore')
    git(module, 'commit', '-m', 'Ignore build outputs')
    const pin = git(module, 'rev-parse', 'HEAD')
    git(cwd, '-c', 'protocol.file.allow=always', 'submodule', 'add', '--', module, path)
    git(cwd, 'commit', '-am', 'Pin library')
    const base = git(cwd, 'rev-parse', 'HEAD')
    writeFileSync(join(module, 'code'), 'later')
    git(module, 'commit', '-am', 'Later library revision')
    const later = git(module, 'rev-parse', 'HEAD')
    const source = { cwd, path: 'scratch-plan.md' }
    writeFileSync(join(cwd, source.path), '## WP1 — Save searches\n- [ ] T1 — Save\n  - Done when: Saved\n')
    const main = ensureIntegration(directory, source)
    const { branch: mainBranch, prefix } = integration(directory, reviewPlan(source))!
    const branch = prefix + '/wp1-save'
    const worker = join(directory, 'worktrees', 'wp1')
    const milestone = 'orchestrator/abc123abc123/WP1'
    const noChange = scenario === 'empty'
    if (!noChange) {
      writeFileSync(join(main, 'reviewed'), 'new file')
      git(main, 'add', 'reviewed')
      if (scenario === 'changed pin') git(main, 'update-index', '--cacheinfo', '160000,' + later + ',' + path)
      git(main, 'commit', '-m', 'Reviewed package')
      git(cwd, 'branch', milestone, git(main, 'rev-parse', 'HEAD'))
    }
    const tip = git(main, 'rev-parse', 'HEAD')
    git(cwd, 'worktree', 'add', '-b', branch, worker, tip)
    const gitDir = realpathSync(git(worker, 'rev-parse', '--absolute-git-dir'))
    const state = {
      corrections: [], retries: [], paused: true, attempts: [], reviews: [],
      milestones: [{ packageId: 'WP1', tip, target: base, commitCount: noChange ? 0 : 1,
        ...(noChange ? { noChange: { base, checks: [{ task: 'T1', requestId: 'fixture', check: 'Saved', evidence: 'Confirmed' }] } } :
          { branch: milestone }) }],
      workspaces: [{ packageId: 'WP1', base, branch, cwd: worker, gitDir }],
    }
    let confirmed = false
    const ui = { confirm: async (_: string, detail: string) => {
      assert.match(detail, /pinned submodules/)
      return confirmed
    } } as unknown as Context['ui']
    const cleanup = () => finishLocal(source, directory, state, ui, noChange ? 'reject' : 'accept')
    const mainModule = join(main, path)
    const workerModule = join(worker, path)
    assert.deepEqual(readdirSync(mainModule), [])
    assert.deepEqual(readdirSync(workerModule), [])
    if (scenario === 'changed pin') {
      await assert.rejects(cleanup(), /pins differ from the original base/)
      assert.equal(pendingFinish(directory), undefined)
      assert.equal(git(cwd, 'rev-parse', milestone), tip)
      return
    }
    if (noChange) {
      rmSync(mainModule, { recursive: true })
      symlinkSync(module, mainModule)
      await assert.rejects(cleanup(), /Unreviewed submodule state/)
      rmSync(mainModule)
      mkdirSync(mainModule)
      writeFileSync(join(mainModule, 'foreign'), 'not a submodule')
      await assert.rejects(cleanup(), /Unreviewed submodule state/)
      rmSync(join(mainModule, 'foreign'))
      writeFileSync(join(mainModule, '.git'), 'gitdir: ' + join(module, '.git') + '\n')
      await assert.rejects(cleanup(), /Unreviewed submodule state/)
      rmSync(join(mainModule, '.git'))
      assert.equal(await cleanup(), false)
      confirmed = true
    } else {
      for (const checkout of [main, worker])
        git(checkout, '-c', 'protocol.file.allow=always', 'submodule', 'update', '--init', '--', path)
      git(workerModule, 'checkout', '--detach', later)
      await assert.rejects(cleanup(), /Unreviewed submodule state/)
      git(workerModule, 'checkout', '--detach', pin)
      git(workerModule, 'update-index', '--assume-unchanged', 'code')
      writeFileSync(join(workerModule, 'code'), 'dirty submodule')
      await assert.rejects(cleanup(), /Unreviewed change: code/)
      writeFileSync(join(workerModule, 'code'), 'original')
      git(workerModule, 'update-index', '--no-assume-unchanged', 'code')
      git(worker, 'update-index', '--assume-unchanged', 'code')
      writeFileSync(join(worker, 'code'), 'dirty ordinary file')
      await assert.rejects(cleanup(), /Unreviewed change: code/)
      writeFileSync(join(worker, 'code'), 'original')
      for (const sub of [mainModule, workerModule]) {
        mkdirSync(join(sub, 'target'))
        writeFileSync(join(sub, 'target', 'build-output'), 'preserve')
      }
      const extra = join(workerModule, 'unexpected')
      writeFileSync(extra, 'unignored')
      await assert.rejects(cleanup(), /Extra or ignored path: unexpected/)
      rmSync(extra)
    }
    assert.equal(pendingFinish(directory), undefined)
    assert.deepEqual(await cleanup(), { kept: [main, worker] })
    assert.deepEqual(await cleanup(), { kept: [main, worker] })
    assert.equal(git(cwd, 'rev-parse', mainBranch), tip)
    assert.equal(git(cwd, 'rev-parse', branch), tip)
    assert.equal(git(cwd, 'rev-parse', 'master'), base)
    if (noChange) {
      assert.deepEqual(readdirSync(mainModule), [])
      assert.deepEqual(readdirSync(workerModule), [])
    } else {
      assert.equal(accepted(directory)?.packages[0].tip, tip)
      for (const sub of [mainModule, workerModule]) {
        assert.equal(git(sub, 'rev-parse', 'HEAD'), pin)
        assert.equal(readFileSync(join(sub, 'code'), 'utf8'), 'original')
        assert.equal(readFileSync(join(sub, 'target', 'build-output'), 'utf8'), 'preserve')
      }
    }
  })
}
