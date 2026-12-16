import { existsSync, mkdirSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context'
import { createRegistry } from '@earendil-works/pi-durable'
import { integrationBase, git, reviewPlan, runDoc, type Source, type Workspace } from './binding.ts'
import { withCoordinator } from './durable.ts'

export function checkWorkspace(project: string, workspace: Workspace) {
  const { cwd, branch, gitDir, base } = workspace
  if (!existsSync(cwd) || realpathSync(cwd) !== cwd ||
      realpathSync(git(cwd, 'rev-parse', '--show-toplevel')) !== cwd ||
      realpathSync(git(cwd, 'rev-parse', '--absolute-git-dir')) !== gitDir ||
      git(cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir') !==
        git(project, 'rev-parse', '--path-format=absolute', '--git-common-dir') ||
      git(cwd, 'symbolic-ref', '-q', 'HEAD') !== `refs/heads/${branch}`) {
    throw Error(`Workspace ownership changed for ${workspace.packageId}; reconcile manually`)
  }
  const tip = git(cwd, 'rev-parse', 'HEAD')
  if (git(cwd, 'merge-base', base, tip) !== base) throw Error(`Unexpected history for ${branch}`)
  return tip
}

// Only call after authorizing local worktree creation. Pin the target commit seen
// by the caller; never merge, switch, reset, prune or adopt an unrecorded tree.
export async function provisionWorkspace(directory: string, source: Source, packageId: string, expectedBase: string) {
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
    const find = (id: string) => run.workspaces?.find(w => w.packageId === id)
    const existing = find(packageId)
    for (const id of pkg.blockers) {
      const milestone = run.milestones?.find(m => m.packageId === id)
      if (milestone) {
        if (git(plan.cwd, 'merge-base', milestone.tip, existing?.base ?? base) !== milestone.tip) throw Error(`Missing milestone ${id}`)
        continue
      }
      const dependency = find(id)
      if (!dependency) throw Error(`Waiting for ${id}`)
      const tip = checkWorkspace(plan.cwd, dependency)
      if (tip === dependency.base || git(dependency.cwd, 'status', '--porcelain', '--untracked-files=all') ||
          git(plan.cwd, 'merge-base', tip, existing?.base ?? base) !== tip) {
        throw Error(`${id} is not cleanly integrated into the package base`)
      }
    }
    if (existing) {
      checkWorkspace(plan.cwd, existing)
      if (git(plan.cwd, 'merge-base', existing.base, base) !== existing.base) {
        throw Error('Integration history no longer contains the original workspace base')
      }
      return { ...existing }
    }
    const slug = pkg.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 60).replace(/^-|-$/g, '')
    const name = `${packageId.toLowerCase()}-${slug || 'change'}`
    const branch = `feat/${name}`
    const parent = join(realpathSync(directory), 'worktrees')
    mkdirSync(parent, { recursive: true, mode: 0o700 })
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
      state.workspaces ??= []
      state.workspaces.push(workspace)
    }, context)
    return workspace
  })
}
