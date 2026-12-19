import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'
import { active, git, integrationBase, reviewPlan, type Run, type Source } from '../plans/binding.ts'
import { advanceIntegration, integration } from '../workspace/integration.ts'
import { commitStack } from './stack.ts'
import { commitGroups, delivery, noChangeEvidence } from './review.ts'
import { checkoutClean } from '../workspace/worktrees.ts'

// Changed milestones pin the reviewed tree on a separate local branch; clean
// receipts pin the existing tip without changing refs or either checkout.
export function proposal(run: Run, source: Source, packageId: string) {
  if (run.milestones.some(m => m.packageId === packageId)) throw Error('Package already integrated')
  if (run.attempts.some(a => active(a) && a.packageId === packageId)) throw Error('Wait for package specialists to exit')
  const plan = reviewPlan(source)
  const latest = run.rounds.findLast(r => r.packageId === packageId)
  const owned = run.workspaces.find(w => w.packageId === packageId)
  if (owned?.pendingSetup) throw Error('Package setup still needs approval')
  const approvalId = createHash('sha256').update(JSON.stringify([
    plan.fingerprint, owned, latest, run.attempts.filter(a => a.packageId === packageId),
    run.corrections.filter(c => c.packageId === packageId),
    run.retries.filter(r => r.retired.some(a => a.packageId === packageId)),
  ])).digest('hex')
  if (latest?.noChange) {
    const receipt = noChangeEvidence(run, plan, packageId)
    if (latest.stale || JSON.stringify(receipt) !== JSON.stringify(latest.noChange))
      throw Error('Stale no-change evidence; review again')
    const base = integrationBase(plan, run.milestones)
    const workspace = owned!
    const main = integration(dirname(dirname(workspace.cwd)), plan, base)
    if (!main || !checkoutClean(main.cwd) || git(plan.cwd, 'merge-base', receipt.base, base) !== receipt.base)
      throw Error('Integration checkout dirty or no longer contains the verified base')
    const description = ['Verified without repository changes at ' + receipt.base, '',
      ...receipt.checks.map(c => `${c.task} · ${c.check}\n${c.evidence}`),
      '', 'Local setup and ignored files are not transferred.'].join('\n')
    return { kind: 'no-change' as const, packageId, base, target: plan.head, fingerprint: plan.fingerprint, round: latest.number, receipt, approvalId,
      groups: [], draft: { description, skipped: [] } }
  }
  const draft = delivery(run, plan, packageId)
  const pkg = plan.packages.find(p => p.id === packageId)!
  const workspace = owned!
  const round = run.rounds.findLast(r => r.packageId === packageId)!
  const { tree, head, merge_base } = JSON.parse(readFileSync(join(round.snapshot!.dir, 'snapshot.json'), 'utf8'))
  const base = integrationBase(plan, run.milestones)
  if (head !== workspace.base || merge_base !== head || git(plan.cwd, 'merge-base', head, base) !== head) {
    throw Error('Unexpected package history; reconcile manually')
  }
  const changed = git(plan.cwd, 'diff', '--no-renames', '--no-ext-diff', '--name-only', '-z', head, tree, '--').split('\0').filter(Boolean).sort()
  if (JSON.stringify(changed) !== JSON.stringify(round.paths)) throw Error('Snapshot differs from approved paths')
  const main = integration(dirname(dirname(workspace.cwd)), plan, base)
  if (!main) throw Error('Missing integration receipt')
  const groups = commitGroups(round.draft!, changed)
  return { kind: 'changes' as const, packageId, draft, groups, approvalId, integration: main.cwd, cwd: plan.cwd, branch: `orchestrator/${plan.fingerprint.slice(0, 12)}/${packageId}`,
    title: `${packageId}: ${pkg.title}`, paths: [...round.paths], digest: round.snapshot!.digest,
    tree: String(tree), head: workspace.base, base, target: plan.head }
}

export type Proposal = ReturnType<typeof proposal>
export const missingRequiredReview = (proposal: Proposal) =>
  proposal.draft.skipped.some(e => /^(?:final|standards|spec|security):/.test(e))

export function integrate(run: Run, source: Source, approved: Proposal, authorize?: () => void) {
  if (!authorize) throw Error('Human snapshot approval required')
  const current = proposal(run, source, approved.packageId)
  if (JSON.stringify(current) !== JSON.stringify(approved)) throw Error('Milestone changed; approve again')
  authorize()
  if (current.kind === 'no-change') {
    const { packageId, base, target, receipt } = current
    run.milestones.push({ packageId, tip: base, target, commitCount: 0, noChange: receipt })
    return base
  }
  if (missingRequiredReview(current))
    throw Error('Required independent review was skipped. Run a complete review before acceptance.')
  const { cwd, packageId, branch, title, tree, head, base, target } = current
  const commits = commitStack(cwd, head, tree, current.groups)
  const commit = commits.at(-1)!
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
  if (git(cwd, 'branch', '--list', branch)) throw Error('Milestone branch already exists')
  advanceIntegration(current.integration, base, tip)
  git(cwd, 'update-ref', '--no-deref', `refs/heads/${branch}`, tip, '')
  run.milestones.push({ packageId, branch, tip, target, commitCount: commits.length })
  return tip
}
