import assert from 'node:assert/strict'
import { test } from 'node:test'
import { existsSync, mkdirSync, readFileSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { temporaryDirectory } from './test-fixture.ts'
import { join } from 'node:path'
import { importPlan } from '../plans/create.ts'

test('imports a valid local plan only into a new folder', async t => {
  const base = temporaryDirectory(t)
  const cwd = join(base, 'repo')
  mkdirSync(cwd)
  const plan = '## WP1 — Read\n- [ ] T1 — Display\n  - Done when: visible\n'
  writeFileSync(join(cwd, 'feature.md'), plan)
  const run = (name = 'feature.md', slug = 'new-plan') => {
    const answers = [name, slug]
    return importPlan(cwd, { input: async () => answers.shift() })
  }
  await assert.rejects(run('../feature.md'), /relative/)
  await assert.rejects(run('feature.md', '../bad'), /lowercase/)
  symlinkSync(base, join(cwd, 'escape'))
  writeFileSync(join(base, 'outside.md'), plan)
  await assert.rejects(run('escape/outside.md'), /inside/)
  writeFileSync(join(cwd, 'bad.md'), 'not a plan')
  await assert.rejects(importPlan(cwd, {
    input: async title => {
      assert.match(title, /project-relative/)
      return 'bad.md'
    },
  }), /No work packages found/)
  assert.equal(await run('feature.md', ''), undefined)
  assert.equal(existsSync(join(cwd, '.scratch')), false)
  symlinkSync(base, join(cwd, '.scratch'))
  await assert.rejects(run(), /symlink/)
  unlinkSync(join(cwd, '.scratch'))
  const path = join(cwd, '.scratch/new-plan/README.md')
  assert.equal(await run(), path)
  await assert.rejects(run(), /EEXIST/)
  assert.equal(readFileSync(path, 'utf8'), plan)
  for (const [file, mode] of [[join(cwd, '.scratch'), 0o700], [join(cwd, '.scratch/new-plan'), 0o700], [path, 0o600]] as const)
    assert.equal(statSync(file).mode & 0o777, mode)
})
