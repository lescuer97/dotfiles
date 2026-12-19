import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { testCheckout } from './test-fixture.ts'
import { git } from '../plans/binding.ts'
import { projectAt } from '../plans/project.ts'

test('linked worktrees share registrations but have independent drafts and recover the original root', t => {
  const { temp, cwd: main } = testCheckout(t)
  const home = process.env.PI_CODING_AGENT_DIR
  t.after(() => {
    if (home === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = home
  })
  process.env.PI_CODING_AGENT_DIR = temp
  const linked = join(temp, 'linked')
  git(main, 'worktree', 'add', '--detach', '--no-checkout', linked, 'HEAD')
  const path = '.scratch/example/README.md'
  for (const root of [main, linked]) {
    mkdirSync(join(root, '.scratch/example'), { recursive: true })
    writeFileSync(join(root, path), 'Plan')
  }
  symlinkSync(join(main, '.scratch/example'), join(linked, '.scratch/escape'))
  const project = projectAt(linked)
  assert.equal(project.directory, projectAt(main).directory)
  assert.equal(project.discover().length, 2)
  const source = { cwd: linked, path }
  const location = project.location(source)
  assert.equal(project.location({ cwd: main, path }), join(project.directory, createHash('sha256').update(path).digest('hex')))
  assert.notEqual(location, project.location({ cwd: main, path }))
  assert.throws(() => project.save({ cwd: linked, path: '.scratch/escape/README.md' }))
  assert.throws(() => project.save({ cwd: linked, path: join(main, path) }))
  project.save(source)
  const generated = join(location, 'worktrees', 'main')
  git(main, 'worktree', 'add', '--detach', '--no-checkout', generated, 'HEAD')
  assert.equal(projectAt(generated).root, linked)
  assert.deepEqual(projectAt(main).registered(), [{ cwd: linked, path: join(linked, path) }])
  project.save({ cwd: main, path })
  rmSync(join(linked, path))
  assert.throws(() => project.registered(), /ENOENT/)
  const invalid: string[] = []
  const remaining = project.registered((run, error) => {
    invalid.push(run)
    assert.match(String(error), /ENOENT/)
  })
  assert.deepEqual(invalid, [location])
  assert.deepEqual(remaining, [{ cwd: main, path: join(main, path) }])
})
