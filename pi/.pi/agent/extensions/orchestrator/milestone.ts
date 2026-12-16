import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { active, baseOf, git, integrationBase, reviewPlan, type Run, type Source } from './binding.ts'
import { delivery } from './review.ts'

// A milestone is a new local branch pointing at the reviewed tree, never a
// commit in the user's checkout or a checkout/reset of a specialist worktree.
export function proposal(run: Run, source: Source, packageId: string) {
  if (run.milestones?.some(m => m.packageId === packageId)) throw Error('Package already integrated')
  if (run.attempts?.some(active) || run.reservations.some(r => !r.retired)) throw Error('Wait for all specialists to exit')
  delivery(run, source, packageId)
  const plan = reviewPlan(source)
  if (plan.fingerprint !== run.approval?.fingerprint) throw Error('Plan changed')
  const pkg = plan.packages.find(p => p.id === packageId)!
  const workspace = run.workspaces!.find(w => w.packageId === packageId)!
  const round = run.rounds!.findLast(r => r.packageId === packageId)!
  const { tree, head, merge_base } = JSON.parse(readFileSync(join(round.snapshot!.dir, 'snapshot.json'), 'utf8'))
  const base = integrationBase(plan, run.milestones)
  if (head !== workspace.base || merge_base !== head || git(plan.cwd, 'merge-base', head, base) !== head) {
    throw Error('Unexpected package history; reconcile manually')
  }
  const changed = git(plan.cwd, 'diff', '--no-renames', '--no-ext-diff', '--name-only', '-z', head, tree, '--').split('\0').filter(Boolean).sort()
  if (JSON.stringify(changed) !== JSON.stringify(round.paths)) throw Error('Snapshot differs from approved paths')
  return { packageId, cwd: plan.cwd, branch: `orchestrator/${plan.fingerprint.slice(0, 12)}/${packageId}`,
    title: `${packageId}: ${pkg.title}`, paths: [...round.paths], digest: round.snapshot!.digest,
    tree: String(tree), head: workspace.base, base, target: run.milestones?.[0].target ?? base }
}

export type Proposal = ReturnType<typeof proposal>

export function integrate(run: Run, source: Source, approved: Proposal) {
  const current = proposal(run, source, approved.packageId)
  if (JSON.stringify(current) !== JSON.stringify(approved)) throw Error('Milestone changed; approve again')
  const { cwd, packageId, branch, title, tree, head, base, target } = current
  const commit = git(cwd, 'commit-tree', tree, '-p', head, '-m', title)
  let tip = commit
  if (head !== base) {
    // merge-tree fails on conflicts without touching any checkout or index.
    const merged = git(cwd, 'merge-tree', '--write-tree', base, commit)
    tip = git(cwd, 'commit-tree', merged, '-p', base, '-p', commit, '-m', `Integrate ${title}`)
  }
  const plan = reviewPlan(source)
  if (plan.fingerprint !== run.approval?.fingerprint || integrationBase(plan, run.milestones) !== base) throw Error('Integration target moved')
  // Create only. A crash before the durable receipt requires reconciliation,
  // never adoption or overwriting of an existing branch.
  git(cwd, 'update-ref', '--no-deref', `refs/heads/${branch}`, tip, '')
  run.milestones ??= []
  run.milestones.push({ packageId, branch, tip, target })
  return tip
}
