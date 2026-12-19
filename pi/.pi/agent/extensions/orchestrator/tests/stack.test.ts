import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { testCheckout } from './test-fixture.ts'
import { join } from 'node:path'
import { test } from 'node:test'
import { git } from '../plans/binding.ts'
import { commitStack } from '../review/stack.ts'

test('stack uses reviewed blobs only, with exact group scope and no ref or checkout side effects', t => {
  const { cwd } = testCheckout(t)
  const run = (...args: string[]) => git(cwd, ...args)
  run('config', 'user.name', 'Pi Test')
  run('config', 'user.email', 'pi@example.invalid')
  const head = run('rev-parse', 'HEAD')
  run('read-tree', head)
  const deleted = run('ls-files', '-z').split('\0')[0]
  run('update-index', '--force-remove', '--', deleted)
  const added = 'file with spaces.txt'
  writeFileSync(join(cwd, added), 'reviewed')
  run('add', '--', added)
  const tree = run('write-tree')
  writeFileSync(join(cwd, added), 'unreviewed')
  run('add', '--', added)
  const index = readFileSync(join(cwd, '.git/index'))
  const refs = run('show-ref')
  const a = { title: 'Add file', paths: [added] }
  const b = { title: 'Delete obsolete file', paths: [deleted] }
  for (const invalid of [[], [a], [a,a], [a,b,a], [a,{...b,paths:['wrong']}], [a,{...b,title:''}]]) {
    assert.throws(() => commitStack(cwd, head, tree, invalid), /exactly once/)
  }
  const [first, last] = commitStack(cwd, head, tree, [a,b])
  assert.equal(run('rev-parse', first + '^'), head)
  assert.equal(run('rev-parse', last + '^'), first)
  assert.equal(run('show', first + ':' + added), 'reviewed')
  assert.equal(run('diff', '--name-only', head, first), added)
  assert.equal(run('diff', '--name-only', first, last), deleted)
  assert.equal(run('rev-parse', last + '^{tree}'), tree)
  assert.equal(run('show-ref'), refs)
  assert.deepEqual(readFileSync(join(cwd, '.git/index')), index)
  assert.equal(readFileSync(join(cwd, added), 'utf8'), 'unreviewed')
})
