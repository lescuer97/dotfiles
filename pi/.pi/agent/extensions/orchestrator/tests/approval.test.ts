import assert from 'node:assert/strict'
import { readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { testCheckout } from './test-fixture.ts'
import { join } from 'node:path'
import { test } from 'node:test'
import { approve, approved, revoke } from '../plans/approval.ts'
import { git, reviewPlan } from '../plans/binding.ts'

test('draft approval is private, separate from execution and bound to reviewed bytes and HEAD', t => {
  const { temp, cwd } = testCheckout(t)
  const directory = join(temp, 'state')
  const source = { cwd, path: join(cwd, 'example.md') }
  const markdown = '# Plan\n## WP1 — Task\n- [ ] T1 — Implement\n  - Done when: Tests pass\n'
  writeFileSync(source.path, markdown)
  const { fingerprint } = reviewPlan(source)
  const trees = git(cwd, 'worktree', 'list', '--porcelain')
  assert.equal(approved(directory, source), false)
  approve(directory, source, fingerprint)
  assert.equal(approved(directory, source), true)
  assert.deepEqual(readdirSync(directory), ['approval.json'])
  assert.equal(statSync(join(directory, 'approval.json')).mode & 0o777, 0o600)
  assert.equal(git(cwd, 'worktree', 'list', '--porcelain'), trees)
  writeFileSync(source.path, markdown + '\n')
  assert.throws(() => approve(directory, source, fingerprint), /changed/)
  assert.equal(approved(directory, source), false)
  writeFileSync(source.path, markdown)
  assert.equal(approved(directory, source), false)
  approve(directory, source, fingerprint)
  git(cwd, 'update-ref', 'HEAD', 'HEAD~1')
  assert.equal(approved(directory, source), false)
  assert.deepEqual(readdirSync(directory), [])
  revoke(directory)
  for (const marker of ['session.sqlite', 'source.json', 'archived.json']) {
    writeFileSync(join(directory, marker), '')
    assert.throws(() => approve(directory, source, reviewPlan(source).fingerprint), /unstarted/)
    rmSync(join(directory, marker))
  }
})
