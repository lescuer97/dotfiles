import { pendingFinish } from './cleanup.ts'
import { finalBranch } from './final-branch.ts'
import type { Row } from './board.ts'
import { deliveryRows } from './changes.ts'
import type { reviewPlan } from './binding.ts'

export function finalRows(plan: ReturnType<typeof reviewPlan>, tip: string, directory?: string, noChange = false): Row[] {
  const pending = directory && pendingFinish(directory)
  if (pending) return [{ id: pending.mode, action: pending.mode, label: 'Resume ' + pending.mode,
    details: ['Finish the previously authorized cleanup.', ...pending.kept] }]
  const diff = deliveryRows(plan.cwd, plan.head, tip)
  const summary = diff[0].details
  return [
    { id: 'changes', action: 'changes', label: 'Request changes', tone: 'accent',
      details: ['Add a follow-up package and keep the reviewed worktrees. Resume after approving the revision.', '', ...summary] },
    { id: 'accept', action: 'accept', label: 'Accept', tone: 'good',
      details: [noChange ? 'Archive the verified outcomes without creating a branch or PR. Remove clean worktrees and temporary branches. Keep worktrees containing ignored files.'
        : 'Create ' + finalBranch(plan.fingerprint) + ' with a linear commit history. Original branch unchanged. Remove clean worktrees and temporary branches. Keep worktrees containing ignored files. No push.', '', ...summary] },
    { id: 'reject', action: 'reject', label: 'Reject', tone: 'warn',
      details: ['After confirmation · Discard reviewed commits and remove clean worktrees. Keep worktrees containing ignored files. Keep the original checkout and plan history.', '', ...summary] },
    ...diff,
  ]
}
