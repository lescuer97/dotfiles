import assert from 'node:assert/strict'
import { test } from 'node:test'
import { probeGitHub } from '../review/github-access.ts'

const url = 'git@github.com:team/demo.git'
const repo = 'Team/Demo'
function probe(push = url, fields = {}, remotes = 'upstream\norigin') {
  return probeGitHub(async (program, ...args) => {
    if (program === 'git') {
      if (args.length === 1) return remotes
      assert.equal(args.at(-1), 'origin')
      return args.includes('--push') ? push : 'https://github.com/team/demo.git'
    }
    assert.equal(program, 'gh')
    assert.deepEqual(args.slice(0, 4), ['api', '--hostname', 'github.com', 'graphql'])
    assert.ok(args.includes('owner=team') && args.includes('name=demo'))
    return JSON.stringify({ data: { repository: {
      nameWithOwner: repo, viewerPermission: 'WRITE', main: { name: 'main' }, ...fields,
    } } })
  })
}

test('GitHub access prefers origin and master, falling back to main', async () => {
  assert.deepEqual(await probe(url, { master: { name: 'master' } }), { repo, url, base: 'master' })
  assert.deepEqual(await probe(), { repo, url, base: 'main' })
})

test('hide publishing for ambiguous remotes, different repositories or unavailable write access', async () => {
  for (const push of [url + '\n' + url, 'https://token@github.com/team/demo', 'git@github.com:team/fork', 'git@github.com.evil:team/demo'])
    assert.equal(await probe(push), undefined)
  for (const fields of [{ viewerPermission: 'READ' }, { isArchived: true }, { isDisabled: true }, { main: null }, { nameWithOwner: 'team/other' }])
    assert.equal(await probe(url, fields), undefined)
  assert.equal(await probe(url, {}, 'fork\nupstream'), undefined)
})
