import { dirname, join } from 'node:path'
import { active, reviewPlan, type Source } from '../plans/binding.ts'
import { proveDuplicate, proveOwned } from './ownership.ts'
import { reviewPaths } from '../review/review.ts'
import { checkWorkspace } from './worktrees.ts'
import type { inspectExecution } from '../execution/scheduler.ts'

type State = Awaited<ReturnType<typeof inspectExecution>>

// A finding identifies a problem, never a path to delete. Derive both names
// independently from the approved README and actual untracked paths.
export function misplaced(source: Source, fingerprint: string, state: State, id: string) {
  const plan = reviewPlan(source)
  if (
    plan.fingerprint !== fingerprint ||
    dirname(plan.path) === '.' ||
    state.milestones.some((m) => m.packageId === id)
  )
    return
  const pkg = plan.packages.find((p) => p.id === id)
  const tree = state.workspaces.find((w) => w.packageId === id)
  const round = state.reviews.findLast((r) => r.packageId === id)
  if (
    !pkg ||
    !tree ||
    round?.stale ||
    round?.drafted ||
    !/relative to (?:this |the )?(?:plan )?README\b/i.test(pkg.context)
  )
    return
  const attempts = state.attempts.filter((a) => a.packageId === id)
  if (attempts.some(active)) return
  const findings = attempts
    .filter((a) => a.state === 'blocked' && (a.stage ? a.round === round?.round : a.agent === 'debug'))
    .map((a) => a.evidence ?? '')
    .join('\n')
  if (!/duplicate|misplaced|wrong (?:directory|location)|outside the required/i.test(findings)) return
  checkWorkspace(plan.cwd, tree)
  const { added } = reviewPaths(tree)
  const runs = [
    ...attempts,
    ...state.retries.flatMap((r) => r.retired),
    ...state.corrections.flatMap((c) => c.retired),
  ]
    .filter((a) => a.packageId === id && a.agent === 'worker' && a.runId)
    .map((a) => a.runId!)
  for (const original of added) {
    if (
      !/^[\w-]+\/[\w./-]+$/.test(original) ||
      !findings.includes(original) ||
      !pkg.tasks.some((t) => t.doneWhen.includes('`' + original + '`'))
    )
      continue
    const expected = join(dirname(plan.path), original)
    if (added.includes(expected) && findings.includes(expected)) {
      const proof = proveDuplicate(tree, original, expected, runs)
      if (proof)
        return {
          description: 'Remove duplicate ' + original + ' and retain ' + expected,
          evidence: proof.evidence,
          apply: proof.remove,
        }
    } else if (!round && !added.includes(expected)) {
      const proof = proveOwned(tree, original, runs)
      if (proof)
        return {
          description: 'Move ' + original + ' to ' + expected,
          evidence: proof.evidence,
          apply: () => proof.move(expected),
        }
    }
  }
}

// The queue owner persists intent and outcome in separate durable commits.
// No filesystem mutation takes place inside a replayable transaction.
export function repair(source: Source, fingerprint: string, state: State, id: string, description: string, evidence: string) {
  const fix = misplaced(source, fingerprint, state, id)
  if (!fix || fix.evidence !== evidence || fix.description !== description)
    throw Error('Evidence changed. Inspect again.')
  fix.apply()
  return description + ' · ' + evidence
}
