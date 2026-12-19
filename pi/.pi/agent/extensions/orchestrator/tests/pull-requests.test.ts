import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync, readFileSync } from 'node:fs'
import { temporaryDirectory } from './test-fixture.ts'
import { join } from 'node:path'
import { git } from '../plans/binding.ts'
import { verifyMerges, publish, publishingRows } from '../review/pull-requests.ts'

test('package drafts go to final in order, then final targets master without advancing it', async t => {
  const cwd = temporaryDirectory(t)
  const path = process.env.PATH
  t.after(() => { process.env.PATH = path })
  const url = join(cwd, 'upstream.git')
  git(cwd, 'init', '-b', 'master')
  git(cwd, 'config', 'user.name', 'Test')
  git(cwd, 'config', 'user.email', 'test@example.invalid')
  git(cwd, 'commit', '--allow-empty', '-m', 'base')
  const target = git(cwd, 'rev-parse', 'HEAD')
  git(cwd, 'clone', '--bare', '.', url)
  const remote = { repo: 'team/demo', url, base: 'master' as const }
  const branch = 'codex/final-abcdef123456'
  git(cwd, 'switch', '-c', branch)
  const [a, b] = ['WP1', 'WP2'].map(packageId => {
    writeFileSync(join(cwd, packageId), 'done')
    git(cwd, 'add', packageId)
    git(cwd, 'commit', '-m', packageId)
    return { packageId, target, commitCount: 1, tip: git(cwd, 'rev-parse', 'HEAD'), branch: 'orchestrator/abcdef123456/' + packageId }
  })
  const clean = (packageId: string, tip: string) => ({ packageId, target, tip, commitCount: 0,
    noChange: { base: tip, checks: [{ task: 'T3', requestId: 'clean', check: 'Existing fixture', evidence: 'Exit 0' }] } })
  const packages = [clean('WP3', target), a, clean('WP4', a.tip), b, clean('WP5', b.tip)]
  git(cwd, 'switch', 'master')
  const delivery = { packages, branch }
  const rows = publishingRows(cwd, delivery, remote)
  assert.deepEqual(rows.map(r => r.base), [branch, branch, 'master'])
  assert.equal(publishingRows(cwd, {packages}, remote).length, 2)
  process.env.PATH = cwd + ':' + path
  const file = join(cwd, 'pulls.json')
  writeFileSync(file, '[]')
  writeFileSync(join(cwd, 'gh'), `#!/usr/bin/env node
const fs = require('node:fs')
const pulls = JSON.parse(fs.readFileSync('pulls.json'))
if (process.argv.includes('draft=true')) {
  const field = key => process.argv.find(s => s.startsWith(key + '=')).slice(key.length + 1)
  const pull = {head:{repo:{full_name:'team/demo'},ref:field('head')},base:{ref:field('base')},state:'open',html_url:'pr/' + pulls.length}
  fs.writeFileSync('pulls.json',JSON.stringify([...pulls,pull]))
  console.log(JSON.stringify(pull))
} else console.log(JSON.stringify(pulls))
`, { mode: 0o755 })
  git(cwd, 'remote', 'add', 'origin', url)
  git(cwd, 'remote', 'add', 'upstream', 'git@github.com:team/demo.git')
  const noPr = ['WP3', 'WP4', 'WP5']
  assert.deepEqual(await verifyMerges(cwd, cwd, packages), { kind: 'local', merged: new Set([...noPr, 'WP1','WP2']) })
  git(cwd, 'remote', 'set-url', 'origin', 'git@github.com:team/demo.git')
  assert.deepEqual(await verifyMerges(cwd, cwd, packages), { kind: 'waiting', destination: remote.repo, merged: new Set(noPr) })
  const open = (name: string) =>
    publish(cwd, cwd, delivery, name, 'Test', async () => remote)
  await assert.rejects(open('WP3'), /Review the package first/)
  await assert.rejects(open('Final'), /Merge WP1/)
  git(url, 'branch', rows[0].head, target)
  await assert.rejects(open('WP1'), /different commits/)
  git(url, 'branch', '-d', rows[0].head)
  assert.equal(await open('WP1'), 'pr/0')
  assert.match((await open('WP1'))!, /open · pr\/0/)
  await assert.rejects(open('WP2'), /Merge WP1/)
  const merge = (i: number) => {
    const pulls = JSON.parse(readFileSync(file, 'utf8'))
    const tip = git(url, 'rev-parse', rows[i].head)
    const previous = git(url, 'rev-parse', branch)
    // Simulate GitHub's merge commit, leaving the reviewed tree unchanged.
    const merged = git(cwd, 'commit-tree', git(cwd,'rev-parse',tip + '^{tree}'), '-p', previous, '-p', tip, '-m', 'Merge')
    git(cwd, 'push', url, merged + ':refs/heads/' + branch)
    Object.assign(pulls[i], {merged_at:'today', merge_commit_sha:merged})
    writeFileSync(file, JSON.stringify(pulls))
  }
  const verified = () => verifyMerges(cwd, cwd, packages, async (_, fresh) => {
    assert.equal(fresh, true)
    return remote
  })
  await assert.rejects(verifyMerges(cwd, cwd, packages, async () => undefined), /Cannot verify/)
  await assert.rejects(verifyMerges(cwd, cwd, packages, async () => ({ ...remote, repo: 'other/repo' })), /Cannot verify/)
  assert.deepEqual([...(await verified()).merged], noPr)
  merge(0)
  const first = git(url, 'rev-parse', branch)
  assert.deepEqual(await verified(), { kind: 'waiting', destination: remote.repo, tip: first, merged: new Set([...noPr, 'WP1']) })
  git(url, 'update-ref', 'refs/heads/' + branch, target, first)
  await assert.rejects(verified(), /Unverified|differs/)
  git(url, 'update-ref', 'refs/heads/' + branch, first, target)
  assert.equal(await open('WP2'), 'pr/1')
  await assert.rejects(open('Final'), /Merge WP2/)
  merge(1)
  assert.deepEqual(await verified(), { kind: 'verified', destination: remote.repo, tip: git(url,'rev-parse',branch), merged: new Set([...noPr, 'WP1','WP2']) })
  await assert.rejects(verifyMerges(cwd, cwd, [{ ...a, tip: target }, b], async () => remote), /Unverified/)
  assert.equal(await open('Final'), 'pr/2')
  assert.equal(git(url, 'rev-parse', 'master'), target)
  assert.equal(git(cwd, 'rev-parse', 'HEAD'), target)
  assert.equal(git(url,'rev-parse',branch+'^{tree}'),git(cwd,'rev-parse',branch+'^{tree}'))
})
