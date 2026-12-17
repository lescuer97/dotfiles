import { test } from 'node:test'
import assert from 'node:assert/strict'
import { finalRows } from './delivery.ts'
import { git } from './binding.ts'

test('final delivery shows the combined diff and only three decisions', () => {
  const cwd = process.cwd()
  const head = git(cwd, 'rev-parse', 'HEAD~1')
  const tip = git(cwd, 'rev-parse', 'HEAD')
  const rows = finalRows({ cwd, head, target: 'destination', fingerprint: 'abcdef123456', packages: [], path: 'README.md' }, tip)
  assert.deepEqual(rows.filter(r => r.action).map(r => r.label), ['Request changes', 'Accept', 'Reject'])
  assert.match(rows[1].details.join(' '), /codex\/final-abcdef123456/)
  assert.ok(rows.some(r => r.id === 'delivery:' + tip))
  assert.ok(rows.slice(0, 3).every(r => r.details.some(line => line.includes(tip))))
})

test('accept keeps both parallel packages and unrelated local edits', async t => {
  const { writeFileSync, readFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  const { temporaryDirectory } = await import('./test-fixture.ts')
  const { ensureIntegration, integration } = await import('./integration.ts')
  const { reviewPlan } = await import('./binding.ts')
  const { finishLocal } = await import('./cleanup.ts')
  const cwd = temporaryDirectory(t)
  const directory = join(cwd, '.git', 'test-run')
  const source = { cwd, path: 'plan.md' }
  git(cwd, 'init', '-q', '-b', 'main')
  git(cwd, 'config', 'user.name', 'Test')
  git(cwd, 'config', 'user.email', 'test@example.invalid')
  writeFileSync(join(cwd, 'notes'), 'original')
  git(cwd, 'add', 'notes')
  git(cwd, 'commit', '-qm', 'base')
  const base = git(cwd, 'rev-parse', 'HEAD')
  writeFileSync(join(cwd, 'notes'), 'local edits')
  writeFileSync(join(cwd, source.path), [1,2].map(n =>
    `## WP${n} — Package ${n}\n- [ ] T${n} — Write file\n  - Done when: file exists\n`).join(''))
  const main = ensureIntegration(directory, source)
  const { prefix } = integration(directory, reviewPlan(source))!
  const workspaces = []
  const milestones = []
  for (const n of [1,2]) {
    const packageId = 'WP' + n
    const branch = prefix + '/wp' + n + '-test'
    const worker = join(directory, 'worktrees', 'wp' + n)
    git(cwd, 'worktree', 'add', '-b', branch, worker, base)
    writeFileSync(join(worker, packageId), 'done')
    git(worker, 'add', packageId)
    const commit = git(worker, 'commit-tree', git(worker, 'write-tree'), '-p', base, '-m', packageId)
    git(worker, 'read-tree', base)
    git(main, 'merge', '--no-edit', commit)
    const tip = git(main, 'rev-parse', 'HEAD')
    const milestone = 'orchestrator/abcdef123456/' + packageId
    git(cwd, 'branch', milestone, tip)
    milestones.push({packageId, branch: milestone, tip, target: base, commitCount: 1})
    workspaces.push({packageId, branch, cwd: worker, base, gitDir: git(worker, 'rev-parse', '--absolute-git-dir')})
  }
  const ui = {confirm: async () => true, notify() {}} as unknown as import('./host.ts').Context['ui']
  await finishLocal(source, directory, {corrections: [], retries: [], paused: true, attempts: [], reviews: [], milestones, workspaces}, ui, 'accept')
  const branch = 'codex/final-' + reviewPlan(source).fingerprint.slice(0, 12)
  assert.equal(git(cwd, 'rev-parse', 'main'), base)
  assert.equal(git(cwd, 'log', '--reverse', '--format=%s', base + '..' + branch), 'WP1\nWP2')
  for (const file of ['WP1','WP2']) assert.equal(git(cwd, 'show', branch + ':' + file), 'done')
  assert.equal(readFileSync(join(cwd, 'notes'), 'utf8'), 'local edits')
  assert.equal(git(cwd, 'branch', '--list', 'orchestrator/*'), '')
  assert.equal(git(cwd, 'worktree', 'list', '--porcelain').split('worktree ').length, 2)
})
