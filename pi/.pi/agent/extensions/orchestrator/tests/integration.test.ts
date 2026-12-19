import assert from 'node:assert/strict'
import { rmSync, writeFileSync } from 'node:fs'
import { testCheckout } from './test-fixture.ts'
import { join } from 'node:path'
import { test } from 'node:test'
import { bindPlan, git, reviewPlan } from '../plans/binding.ts'
import { advanceIntegration, ensureIntegration, integration } from '../workspace/integration.ts'
import { provisionWorkspace } from '../workspace/worktrees.ts'

test('separate plan checkouts bind identical package names and preserve edits', async t => {
  const { temp, cwd } = testCheckout(t)
  const tip = git(cwd, 'rev-parse', 'HEAD')
  git(cwd, 'switch', '--detach', 'HEAD~1')
  const base = git(cwd, 'rev-parse', 'HEAD')
  const branches = new Set<string>()
  for (const id of ['first', 'second']) {
    const source = { cwd, path: id + '.md' }
    const contents = '## WP1 — Save searches\n- [ ] T1 — Save\n  - Done when: Saved\n'
    writeFileSync(join(cwd, source.path), contents)
    const directory = join(temp, id)
    await bindPlan(directory, source, reviewPlan(source).fingerprint)
    await assert.rejects(provisionWorkspace(directory, source, 'WP1', base), /Missing integration receipt/)
    const main = ensureIntegration(directory, source)
    const tree = await provisionWorkspace(directory, source, 'WP1', base)
    branches.add(tree.branch)
    assert.notEqual(tree.cwd, main)
    const scratch = join(main, 'untracked.txt')
    writeFileSync(scratch, 'keep')
    assert.throws(() => advanceIntegration(main, base, tip), /local edits/)
    rmSync(scratch)
    advanceIntegration(main, base, tip)
    assert.throws(() => integration(directory, reviewPlan(source), base), /changed/)
    writeFileSync(join(cwd, source.path), contents.replace('Saved', 'Saved twice'))
    assert.equal(ensureIntegration(directory, source), main)
    assert.equal(git(main, 'rev-parse', 'HEAD'), tip)
    assert.equal(git(cwd, 'rev-parse', 'HEAD'), base)
    assert.equal(git(tree.cwd, 'rev-parse', 'HEAD'), base)
  }
  assert.equal(branches.size, 2)
})
