import type { Milestone, Workspace } from '../plans/binding.ts'
import type { MergeEvidence } from './pull-requests.ts'

// A grant starts verification and yields the slot. The result is a one-use
// permit for the next pool turn, never a cache of remote branch state.
export function mergeGate(
  verify: (milestones: Milestone[]) => Promise<MergeEvidence>,
  wake: () => Promise<unknown>,
  update: (result: { state: 'refreshed' } | { state: 'waiting' | 'failed'; cwd: string; reason: string }) => void,
) {
  const pending = new Map<string, { key: string; verified: boolean }>()
  return {
    waiting: (cwd: string) => pending.has(cwd),
    clear: () => pending.clear(),
    eligible(tree: Workspace, milestones: Milestone[], blockers: string[], fingerprint: string) {
      const { cwd, packageId } = tree
      const key = JSON.stringify([fingerprint, tree.base, milestones])
      const prior = pending.get(cwd)
      if (prior?.key === key) {
        if (prior.verified) pending.delete(cwd)
        return prior.verified
      }
      const permit = { key, verified: false }
      pending.set(cwd, permit)
      const current = () => pending.get(cwd) === permit
      void verify(milestones).then(async ({ merged }) => {
        if (!current()) return
        const missing = blockers.filter(id => !merged.has(id))
        if (missing.length) throw Error('Waiting for ' + missing.join(', ') + ' on the final branch')
        permit.verified = true
        await wake()
        update({ state: 'refreshed' })
      }).catch(error => {
        // Consuming a permit removes it before the spawn RPC can fail.
        const reason = packageId + ' · ' + String(error)
        if (permit.verified) update({ state: 'failed', cwd, reason })
        else if (current()) update({ state: 'waiting', cwd, reason: reason + '. Check merges & resume.' })
      }).finally(() => {
        if (current()) pending.delete(cwd)
      })
      return false
    },
  }
}
