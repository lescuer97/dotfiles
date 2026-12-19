import { activityError } from '../execution/inspector.ts'
import { isDeepStrictEqual } from 'node:util'
import type { ServiceBroker } from 'moleculer'
import type { Receipt } from '../bus/broker.ts'
import type { Attempt, Run } from '../plans/binding.ts'

export type Finding = { id: string; label: string; details: string[]; action?: string }

// Corrections retire the previous attempt. Count only uninterrupted automatic
// retries of this same check, including across coordinator restarts.
export function repeated(a: Attempt, corrections: Run['corrections'], task = a.stage ? a.packageId : a.task) {
  if (a.state !== 'blocked' || !a.evidence) return false
  const count = a.progress ? 1 : 2
  const normalize = (text?: string) => text?.toLowerCase().replace(/\s+/g, ' ')
    .replace(/\b[0-9a-f]{8}-[0-9a-f-]{27}\b/g, '<id>')
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|seconds?|milliseconds?)\b/g, '<duration>').trim()
  const prior = corrections.filter(c => c.packageId === a.packageId && c.task === task).slice(-count)
  return prior.length === count && prior.every(c => !c.human && c.retired.some(b =>
    b.state === 'blocked' && b.agent === a.agent && b.stage === a.stage && b.check === a.check &&
    b.progress === a.progress && b.category === a.category && normalize(b.evidence) === normalize(a.evidence)))
}

type Sample = { eligible?: string; runners: { id: string; label: string }[] }

export function monitor(broker: ServiceBroker, changed: () => void, now = Date.now) {
  const failures = new Map<string, { key: string; count: number }>()
  const quiet = new Map<string, { digest?: string; since: number }>()
  const findings = new Map<string, Finding>()
  let waiting: { key: string; since: number } | undefined
  function report(id: string, finding?: Omit<Finding, 'id'>) {
    if (finding) {
      const next = { id, ...finding }
      if (isDeepStrictEqual(findings.get(id), next)) return
      findings.set(id, next)
    } else if (!findings.delete(id)) return
    changed()
  }
  function receipt({ action, outcome, failureKey }: Receipt) {
    if (action === 'health.activity' || action.startsWith('orchestrator.')) return
    if (action === 'plan.pause' && outcome === 'completed') {
      waiting = undefined
      report('dispatch')
    }
    const id = 'failure-' + action
    const prior = failures.get(action)
    if (!failureKey || outcome !== 'failed') {
      failures.delete(action)
      report(id)
      return
    }
    const count = prior?.key === failureKey ? prior.count + 1 : 1
    failures.set(action, { key: failureKey, count })
    report(id, count >= 3 ? { label: 'Repeated failure · ' + action,
      details: ['The same command failed three times in a row. Inspect the plan before retrying.'] } : undefined)
  }
  broker.localBus.on('command.receipt', receipt)
  let closed = false
  return {
    findings: () => [...findings.values()],
    close() {
      closed = true
      broker.localBus.off('command.receipt', receipt)
    },
    async sample({ eligible, runners }: Sample, activity: (id: string) => Promise<string>) {
      if (closed) return
      const time = now()
      if (waiting?.key !== eligible) waiting = eligible ? { key: eligible, since: time } : undefined
      report('dispatch', waiting && time - waiting.since >= 60000 ? {
        label: 'Scheduler stalled · ' + waiting.key, action: 'resume',
        details: ['Work remained eligible with a free slot for a minute. Select to reconcile and resume.'],
      } : undefined)
      for (const id of quiet.keys()) if (!runners.some(r => r.id === id)) {
        quiet.delete(id)
        report('quiet-' + id)
      }
      await Promise.all(runners.map(async ({ id, label }) => {
        let digest: string | undefined
        let reason: string | undefined
        try { digest = await activity(id) }
        catch (error) { reason = activityError(error) }
        if (closed) return
        const prior = quiet.get(id)
        // Start a fresh observation window on loss or recovery of transcript access.
        const since = prior && prior.digest === digest ? prior.since : time
        quiet.set(id, { since, digest })
        report('quiet-' + id, time - since >= 300000 ? {
          label: (digest ? 'No worker activity' : 'Worker activity unavailable') + ' · ' + label,
          action: 'activity ' + id,
          details: reason
            ? ['Transcript checks have failed for five minutes. The worker may still be running.', reason]
            : ['Transcript unchanged for five minutes. A tool may still be running. Inspect before intervening.'],
        } : undefined)
      }))
    },
  }
}
