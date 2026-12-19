import { createHash } from 'node:crypto'
import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { git, withRun, type Attempt, type CommitRun, type Run, type Workspace } from '../plans/binding.ts'
import { reviewPaths } from '../review/review.ts'

export function withExecution<T>(directory: string, fn: (commit: CommitRun) => Promise<T>) {
  return withRun(directory, commit => fn(job => commit(run => {
    if (!run.approval) throw Error('Plan not bound')
    return job(run)
  })))
}

export const session = <T>(directory: string, fn: (run: Run) => T | Promise<T>) => withExecution(directory, commit => commit(fn))

// Durable returns proxies. Detach the public state before leaving the transaction.
export function snapshot({ paused, attempts, milestones, workspaces, corrections, retries, rounds, documentApi }: Run) {
  const state = { paused, attempts, milestones, workspaces, corrections, retries, ...(documentApi && { documentApi }),
    reviews: rounds.map(r => ({ packageId: r.packageId, round: r.number, stale: !!r.stale, drafted: !!r.draft, digest: r.snapshot?.digest,
      ...(r.issue && { issue: r.issue }),
      ...(r.recheckTasks && { reworking: true as const }),
      ...(r.confirmedCorrection && { hasConfirmedCorrection: true as const }),
      ...(r.noChange && { noChange: true as const }) })),
  }
  return JSON.parse(JSON.stringify(state)) as typeof state
}

export function seal(tree: Workspace) {
  return createHash('sha256').update(JSON.stringify([
    git(tree.cwd, 'rev-parse', 'HEAD'), git(tree.cwd, 'diff', '--cached', '--raw', '--no-abbrev'),
    reviewPaths(tree).all.map(path => {
      const stat = lstatSync(join(tree.cwd, path), { bigint: true, throwIfNoEntry: false })
      return [path, stat && [stat.ino, stat.size, stat.mode, stat.mtimeNs, stat.ctimeNs].map(String)]
    }),
  ])).digest('hex')
}

export function usedRunId(run: Run, id: string, exceptRequest?: string) {
  const match = (a: Attempt) => a.runId === id
  const archived = (history: Pick<Run, 'retries' | 'corrections'>) =>
    history.retries.some(r => r.retired.some(match)) || history.corrections.some(c => c.retired.some(match))
  return run.attempts.some(a => a.requestId !== exceptRequest && match(a)) || archived(run) ||
    run.revisions.some(r => r.retired.some(match) || archived(r))
}
