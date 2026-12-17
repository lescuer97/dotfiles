import assert from 'node:assert/strict'
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { temporaryDirectory } from './test-fixture.ts'
import { join } from 'node:path'
import { test } from 'node:test'
import { git } from './binding.ts'
import { reviewPaths } from './review.ts'
import { changes, deliveryRows, editFile } from './changes.ts'

test('review enumerates more than 1 MiB of untracked paths without truncation and respects local ignores', t => {
  const cwd = temporaryDirectory(t)
  git(cwd, 'init', '-q')
  const base = git(cwd, 'write-tree')
  const tree = { cwd, base, gitDir: join(cwd, '.git'), packageId: 'WP1', branch: 'test' }
  const dir = join('cache', ...Array(3).fill('x'.repeat(210)))
  mkdirSync(join(cwd, dir), { recursive: true })
  const paths = Array.from({ length: 1700 }, (_, i) => join(dir, `file ${i}`))
  assert.ok(Buffer.byteLength(paths.join('\0')) > 1024 * 1024)
  for (const name of paths) writeFileSync(join(cwd, name), '')
  writeFileSync(join(cwd, 'source.ts'), '')
  assert.deepEqual(reviewPaths(tree).all, [...paths, 'source.ts'].sort())
  writeFileSync(join(cwd, '.git/info/exclude'), '/cache/\n')
  assert.deepEqual(reviewPaths(tree).all, ['source.ts'])
})

test('package review includes new and deleted paths, protects secrets and uses literal pathspecs', async t => {
  const cwd = temporaryDirectory(t)
  git(cwd, 'init', '-q')
  const write = (name: string, data: string) => writeFileSync(join(cwd, name), data)
  write('*.ts', 'before')
  write('delete.ts', 'removed')
  git(cwd, 'add', '--all')
  const base = git(cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit-tree', git(cwd, 'write-tree'), '-m', 'base')
  write('*.ts', 'after')
  rmSync(join(cwd, 'delete.ts'))
  write('new file', 'created')
  write('.env.local', 'secret')
  symlinkSync('/etc/hosts', join(cwd, 'outside'))
  const status = git(cwd, 'status', '--porcelain')
  const rows = changes({ cwd, base, gitDir: join(cwd, '.git'), packageId: 'WP1', branch: 'test' })
  const file = (name: string) => rows.find(row => row.label === name || row.label === '+ ' + name)!
  assert.ok(file('*.ts').details.includes('+after'))
  assert.ok(!file('*.ts').details.includes('-removed'))
  assert.ok(file('delete.ts').details.includes('-removed'))
  assert.ok(file('new file').details.includes('+created'))
  assert.equal(file('new file').action, 'file ' + join(cwd, 'new file'))
  for (const name of ['outside', 'delete.ts', '.env.local']) {
    assert.equal(file(name)?.action, undefined)
    await assert.rejects(editFile(cwd, name), /regular/)
  }
  assert.ok(!JSON.stringify(rows).includes('secret'))
  assert.equal(git(cwd, 'status', '--porcelain'), status)
})

test('delivery is pinned to committed history, has no editor actions and rejects options', () => {
  const cwd = process.cwd()
  const head = git(cwd, 'rev-parse', 'HEAD~1')
  const tip = git(cwd, 'rev-parse', 'HEAD')
  const rows = deliveryRows(cwd, head, tip)
  assert.ok(rows[0].details.join('\n').includes(tip))
  assert.ok(rows.every(row => !row.action))
  assert.throws(() => deliveryRows(cwd, head, '--output=oops'))
})
