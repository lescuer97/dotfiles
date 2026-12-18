import { existsSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context'
import { createRegistry } from '@earendil-works/pi-durable'
import { integrationBase, git, mergePrerequisites, reviewPlan, runDoc, type Source, type Workspace } from './binding.ts'
import { integration, ownsCheckout } from './integration.ts'
import { withCoordinator } from './durable.ts'

export class PendingMerges extends Error {}

export function checkWorkspace(project: string, workspace: Workspace) {
  const { cwd, branch, gitDir, base } = workspace
  if (!ownsCheckout(project, cwd, gitDir, branch)) {
    throw Error(`Workspace ownership changed for ${workspace.packageId}; reconcile manually`)
  }
  const tip = git(cwd, 'rev-parse', 'HEAD')
  if (tip !== base && git(cwd, 'merge-base', base, tip) !== base) throw Error(`Unexpected history for ${branch}`)
  return tip
}

export function checkoutClean(cwd: string) {
  try {
    // A clean status is not proof if the index hides tracked paths from Git.
    return !git(cwd, 'status', '--porcelain', '--untracked-files=normal', '--ignore-submodules=none') &&
      !/(?:^|\0)[a-zS] /.test(git(cwd, 'ls-files', '-v', '-z'))
  } catch { return false }
}

export function pinnedClean(project: string, tree: Workspace) {
  return checkWorkspace(project, tree) === tree.base && checkoutClean(tree.cwd)
}

// Only call after authorizing local worktree creation. Pin the target commit seen
// by the caller; never merge, switch, reset, prune or adopt an unrecorded tree.
export async function provisionWorkspace(directory: string, source: Source, packageId: string, expectedBase: string, verifiedMerges?: ReadonlySet<string>): Promise<Workspace> {
  return withCoordinator(directory, createRegistry(), async harness => {
    const root = await harness.root(context)
    const plan = reviewPlan(source)
    const run = await harness.snapshot(runDoc, root.id, context)
    if (run?.approval?.fingerprint !== plan.fingerprint) throw Error('Unapproved plan or changed checkout')
    const pkg = plan.packages.find(p => p.id === packageId)
    if (!pkg) throw Error('Unknown work package')
    const base = integrationBase(plan, run.milestones)
    if (base !== expectedBase || git(plan.cwd, 'merge-base', plan.head, base) !== plan.head) {
      throw Error('Integration base changed or diverged; reconcile before provisioning')
    }
    const main = integration(directory, plan, base)
    if (!main) throw Error('Missing integration receipt')
    const existing = run.workspaces.find(w => w.packageId === packageId)
    let advance = false
    for (const id of pkg.blockers) {
      const milestone = run.milestones.find(m => m.packageId === id)
      if (!milestone) throw Error(`Waiting for ${id}`)
      if (git(plan.cwd, 'merge-base', milestone.tip, base) !== milestone.tip) throw Error(`Missing milestone ${id}`)
      if (existing && git(plan.cwd, 'merge-base', milestone.tip, existing.base) !== milestone.tip) advance = true
    }
    if (pkg.blockers.length) {
      // Never fetch while holding the durable writer. Missing proof keeps the package waiting.
      const pending = mergePrerequisites(plan, run.milestones, pkg.blockers).filter(id => !verifiedMerges?.has(id))
      if (pending.length) throw new PendingMerges('Waiting for final branch merges: ' + pending.join(', '))
    }
    if (existing) {
      const head = checkWorkspace(plan.cwd, existing)
      if (git(plan.cwd, 'merge-base', existing.base, base) !== existing.base) {
        throw Error('Integration history no longer contains the original workspace base')
      }
      if (!advance) return { ...existing }
      if (run.attempts.some(a => a.packageId === packageId) || run.rounds.some(r => r.packageId === packageId) ||
          run.milestones.some(m => m.packageId === packageId) || head !== existing.base)
        throw Error('Cannot update a package with outstanding attempts, reviews or local commits')
      // Specialists leave uncommitted edits. Fast-forward the base without stashing,
      // overwriting ignored files or creating a package merge commit.
      try {
        git(existing.cwd, 'merge', '--ff-only', '--no-autostash', '--no-overwrite-ignore', base)
      } catch {
        throw Error('Cannot advance ' + packageId + ' to reviewed prerequisites. Inspect overlapping edits in ' + existing.cwd + ' before resuming.')
      }
      await root.commit(async tx => {
        const state = await tx.doc(runDoc, root.id)
        state.workspaces.find(w => w.packageId === packageId)!.base = base
      }, context)
      return { ...existing, base }
    }
    const slug = pkg.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 60).replace(/^-|-$/g, '')
    const name = `${packageId.toLowerCase()}-${slug || 'change'}`
    const branch = `${main.prefix}/${name}`
    const parent = join(realpathSync(directory), 'worktrees')
    const cwd = join(parent, name)
    if (realpathSync(parent) !== parent || existsSync(cwd) || git(plan.cwd, 'branch', '--list', branch)) {
      throw Error(`Workspace or branch collision for ${packageId}; reconcile manually`)
    }
    // If a crash separates Git from the document commit, the collision check
    // above blocks a retry rather than claiming potentially unrelated edits.
    git(plan.cwd, 'worktree', 'add', '-b', branch, cwd, base)
    const gitDir = realpathSync(git(cwd, 'rev-parse', '--absolute-git-dir'))
    const workspace = { packageId, cwd, branch, base, gitDir }
    checkWorkspace(plan.cwd, workspace)
    await root.commit(async tx => {
      const state = await tx.doc(runDoc, root.id)
      state.workspaces.push(workspace)
    }, context)
    return workspace
  })
}
