import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { git, type Milestone } from '../plans/binding.ts'
import { replayPackage, finalBranch } from './final-branch.ts'
import { githubCommands, githubAccess, publishingDestination, type GitHubAccess } from './github-access.ts'

export type Delivery = { packages: Milestone[]; branch?: string }
export function accepted(directory: string): Delivery | undefined {
  const file = join(directory, 'accepted.json')
  if (existsSync(file)) return JSON.parse(readFileSync(file, 'utf8'))
}

export function publishingRows(directory: string, delivery: Delivery, access: GitHubAccess) {
  const { branch } = delivery
  const packages = delivery.packages.filter(m => !m.noChange)
  if (!packages.length) return []
  // The first publishable milestone pins the remote ID across later plan revisions.
  const id = /^orchestrator\/([a-f0-9]{12})\/WP\d+$/.exec(packages[0].branch ?? '')?.[1]
  if (!id || packages.some(m => !/^WP\d+$/.test(m.packageId))) throw Error('Invalid package history')
  const target = finalBranch(id)
  const rows = packages.map(m => ({ name: m.packageId, head: target + '-' + m.packageId.toLowerCase(), base: target }))
  if (branch) rows.push({ name: 'Final', head: target, base: access.base })
  return rows.map(({ name, head, base }) => ({
    id: directory + ':pr-' + name, action: 'pr ' + name, label: name + ' · Publish draft PR', tone: 'warn' as const,
    level: 1, head, base, name,
    details: [access.repo, head + ' → ' + base, '', 'Immediate · Publish reviewed commits and create a draft PR, or show the existing PR.',
      'Merge each package on GitHub in approval order. Pi never merges PRs.',
      ...packages.map(m => m.packageId)],
  }))
}

type Pull = { html_url: string; state: string; merged_at: string | null; merge_commit_sha: string | null;
  head: { repo: {full_name: string} | null; sha: string; ref: string }; base: { ref: string } }

export async function publish(cwd: string, directory: string, delivery: Delivery, name: string, title: string,
  checkAccess = githubAccess) {
  const remote = await checkAccess(cwd, true)
  if (!remote) throw Error('GitHub access unavailable. Check gh authentication and the project remote.')
  const { repo, url } = remote
  const rows = publishingRows(directory, delivery, remote)
  const index = rows.findIndex(row => row.name === name)
  if (index < 0) throw Error('Review the package first')
  const { head, base } = rows[index]
  const { branch } = delivery
  const packages = delivery.packages.filter(m => !m.noChange)
  const final = index === packages.length
  const binding = join(directory, 'github.json')
  const identity = JSON.stringify({ repo, base: remote.base })
  if (existsSync(binding) && readFileSync(binding, 'utf8') !== identity) throw Error('GitHub destination changed')
  const run = githubCommands(cwd, 60000)
  const api = async (path: string, ...args: string[]) => JSON.parse(await run('gh', 'api', '--hostname', 'github.com',
    'repos/' + repo + '/pulls' + path, ...args))
  const lookup = async (row: typeof rows[number]) => {
    const pulls: Pull[] = await api('?state=all&head=' + encodeURIComponent(repo.split('/')[0] + ':' + row.head))
    return pulls.find(p => p.head.repo?.full_name === repo && p.head.ref === row.head && p.base.ref === row.base)
  }
  const existing = await lookup(rows[index])
  if (existing) return (existing.merged_at ? 'Merged' : existing.state) + ' · ' + existing.html_url
  const links: string[] = []
  let expected = packages[0].target
  for (const row of rows.slice(0, index)) {
    const pr = await lookup(row)
    if (!pr?.merged_at || !pr.merge_commit_sha) throw Error('Merge ' + row.name + ' first on GitHub. ' + (pr?.html_url ?? ''))
    links.push('- ' + row.name + ' · ' + pr.html_url)
    expected = pr.merge_commit_sha
  }
  const ref = (s: string) => 'refs/heads/' + s
  const refs = async () => new Map((await run('git', 'ls-remote', '--heads', url, ref(head), ref(base), ref(remote.base)))
    .split('\n').map(line => { const [oid, key] = line.split('\t'); return [key, oid] as const }))
  const before = await refs()
  const aggregate = before.get(ref(final ? head : base))
  if (aggregate !== expected && (aggregate || index)) throw Error('Remote final branch differs from approved PR history')
  const root = packages[0].target
  const destination = before.get(ref(remote.base))
  if (!destination) throw Error('Missing GitHub target')
  if (destination !== root) {
    await run('git', 'fetch', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', url, destination)
    if (git(cwd, 'merge-base', root, destination) !== root) throw Error('Plan base is outside the GitHub target history')
  }
  if (index) {
    await run('git', 'fetch', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', url, expected)
    if (git(cwd, 'merge-base', root, expected) !== root) throw Error('Remote final branch history changed')
    const tree = (commit: string) => git(cwd, 'rev-parse', commit + '^{tree}')
    if (tree(expected) !== tree(packages[index - 1].tip)) throw Error('Merged files differ from the approved package')
  }
  if (branch && git(cwd, 'rev-parse', ref(branch)) !== packages.at(-1)!.tip) throw Error('Local final branch moved')
  const tip = final ? expected : replayPackage(cwd, packages[index], expected)
  if (!final && before.has(ref(head)) && before.get(ref(head)) !== tip) throw Error('Package branch already exists with different commits')
  const summary = final ? title : name + ' · ' + title
  const body = final ? 'Reviewed packages in order\n\n' + links.join('\n')
    : git(cwd, 'log', '--reverse', '--format=- %s', expected + '..' + tip)
  const create: string[] = []
  if (!final && !aggregate) create.push(root + ':' + ref(base))
  if (!final && !before.has(ref(head))) create.push(tip + ':' + ref(head))
  const after = await refs()
  for (const key of [head, base, remote.base])
    if (after.get(ref(key)) !== before.get(ref(key))) throw Error('Remote changed during preparation. Review again.')
  if (!existsSync(binding)) writeFileSync(binding, identity, { flag: 'wx', mode: 0o600 })
  if (create.length) {
    // Empty leases are create-only: even a concurrent branch creation must fail.
    const leases = create.map(spec => '--force-with-lease=' + spec.split(':')[1] + ':')
    await run('git', 'push', '--atomic', '--no-follow-tags', '--recurse-submodules=no', ...leases, url, ...create)
  }
  const pushed = create.length ? await refs() : after
  if (pushed.get(ref(head)) !== tip || pushed.get(ref(base)) !== (final ? before.get(ref(base)) : expected))
    throw Error('Remote changed before PR creation')
  const pr: Pull = await api('', '-f', 'head=' + head, '-f', 'base=' + base, '-f', 'title=' + summary,
    '-f', 'body=' + body, '-F', 'draft=true')
  return pr.html_url
}

// Local milestones and GitHub merges may have different commit IDs (squash/rebase).
// Verify the merged prefix against the reviewed trees and the live final ref.
export type MergeEvidence = {
  kind: 'local' | 'waiting' | 'verified'
  merged: Set<string>
  destination?: string
  tip?: string
}

export async function verifyMerges(cwd: string, directory: string, packages: Milestone[], check = githubAccess): Promise<MergeEvidence> {
  const merged = new Set(packages.filter(m => m.noChange).map(m => m.packageId))
  const total = packages.length
  packages = packages.filter(m => !m.noChange)
  if (!packages.length) return { kind: 'local', merged }
  const binding = join(directory, 'github.json')
  const run = githubCommands(cwd, 30000)
  if (!existsSync(binding)) {
    const destination = await publishingDestination(run)
    return destination ? { kind: 'waiting', destination: destination.repo, merged }
      : { kind: 'local', merged: new Set([...merged, ...packages.map(m => m.packageId)]) }
  }
  const access = await check(cwd, true)
  if (!access || readFileSync(binding, 'utf8') !== JSON.stringify({ repo: access.repo, base: access.base }))
    throw Error('Cannot verify GitHub destination')
  const rows = publishingRows(directory, { packages }, access)
  const ref = 'refs/heads/' + rows[0].base
  const finalTip = async () => (await run('git', 'ls-remote', '--heads', access.url, ref)).split('\t')[0]
  const tip = await finalTip()
  if (!tip) throw Error('Missing remote final branch')
  await run('git', 'fetch', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', access.url, tip)
  let previous = packages[0].target
  for (const [i, row] of rows.entries()) {
    const pulls: Pull[] = JSON.parse(await run('gh', 'api', '--hostname', 'github.com',
      'repos/' + access.repo + '/pulls?state=closed&head=' + encodeURIComponent(access.repo.split('/')[0] + ':' + row.head)))
    const sha = pulls.find(p => p.merged_at && p.head.repo?.full_name === access.repo &&
      p.head.ref === row.head && p.base.ref === row.base)?.merge_commit_sha
    if (!sha) break
    if (!/^[a-f0-9]{40}$/.test(sha) || git(cwd, 'merge-base', previous, sha) !== previous ||
        git(cwd, 'merge-base', sha, tip) !== sha ||
        git(cwd, 'rev-parse', sha + '^{tree}') !== git(cwd, 'rev-parse', packages[i].tip + '^{tree}'))
      throw Error('Unverified GitHub merge for ' + row.name)
    merged.add(row.name)
    previous = sha
    if (previous === tip) break
  }
  if (previous !== tip) throw Error('Remote final branch differs from approved PR history')
  // The PR and tree checks may span several network round trips.
  if (await finalTip() !== tip) throw Error('Remote final branch moved during verification')
  return { kind: merged.size === total ? 'verified' : 'waiting', destination: access.repo, tip, merged }
}
