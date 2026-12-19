import { pendingFinish } from '../review/cleanup.ts'
import { finalBranch } from '../review/final-branch.ts'
import type { Row } from './board.ts'
import { deliveryRows } from './changes.ts'
import type { reviewPlan } from '../plans/binding.ts'

export function finalRows(plan: ReturnType<typeof reviewPlan>, tip: string, directory?: string, noChange = false): Row[] {
  const pending = directory && pendingFinish(directory)
  if (pending) return [{ id: pending.mode, action: pending.mode, label: 'Resume ' + pending.mode,
    details: ['Finish the previously authorized cleanup.', ...pending.kept] }]
  const diff = deliveryRows(plan.cwd, plan.head, tip)
  const choice = (id: string, label: string, tone: Row['tone'], description: string): Row =>
    ({ id, action: id, label, tone, details: [description, '', ...diff[0].details] })
  const cleanup = 'Remove clean temporary checkouts and branches, except those with ignored files or pinned submodules.'
  return [
    choice('changes', 'Request changes', 'accent', 'Add a follow-up package and keep the reviewed worktrees. Resume after approving the revision.'),
    choice('accept', 'Accept', 'good', noChange ? 'Archive the verified outcomes without creating a branch or PR. ' + cleanup
      : 'Create ' + finalBranch(plan.fingerprint) + ' with a linear commit history. Original branch unchanged. ' + cleanup + ' No push.'),
    choice('reject', 'Reject', 'warn', 'After confirmation · Do not deliver reviewed commits. ' + cleanup + ' Keep the original checkout and plan history.'),
    ...diff,
  ]
}
