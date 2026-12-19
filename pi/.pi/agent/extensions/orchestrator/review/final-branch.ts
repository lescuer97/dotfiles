import { execFileSync } from 'node:child_process'
import { git, type Milestone } from '../plans/binding.ts'

export const finalBranch = (fingerprint: string) => 'codex/final-' + fingerprint.slice(0, 12)

// A changed milestone is either a package stack or a merge whose second parent
// is that stack. Replay only the reviewed commits, in integration order.
export function replayPackage(cwd: string, m: Milestone, parent: string) {
  const parents = git(cwd, 'show', '-s', '--format=%P', m.tip).split(' ')
  const end = parents[1] ?? m.tip
  const count = m.commitCount
  if (!Number.isSafeInteger(count) || count < 1) throw Error('Invalid package commit count')
  const commits = git(cwd, 'rev-list', '--first-parent', '--reverse', end + '~' + count + '..' + end).split('\n')
  for (const commit of commits) {
    const base = git(cwd, 'rev-parse', commit + '^')
    if (base === parent) {
      parent = commit
      continue
    }
    const tree = git(cwd, 'merge-tree', '--write-tree', '--merge-base=' + base, parent, commit)
    const [name, email, date, message] = git(cwd, 'show', '-s', '--format=%an%x00%ae%x00%aI%x00%B', commit).split('\0')
    parent = execFileSync('git', ['--no-replace-objects', 'commit-tree', tree, '-p', parent], {
      cwd, encoding: 'utf8', input: message + '\n',
      env: { ...process.env, GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
    }).trim()
  }
  if (git(cwd, 'rev-parse', parent + '^{tree}') !== git(cwd, 'rev-parse', m.tip + '^{tree}'))
    throw Error('Final history differs from reviewed ' + m.packageId)
  return parent
}

export function prepareFinalBranch(cwd: string, milestones: Milestone[], fingerprint: string) {
  const branch = finalBranch(fingerprint)
  let parent = milestones[0].target
  const packages = milestones.map(m => {
    if (!m.noChange) parent = replayPackage(cwd, m, parent)
    return { ...m, tip: parent }
  })
  return { branch: milestones.some(m => !m.noChange) ? branch : undefined, packages }
}
