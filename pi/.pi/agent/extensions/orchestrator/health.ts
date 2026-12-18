import type { ServiceBroker } from 'moleculer'
import type { Receipt } from './broker.ts'
import type { Attempt, Run } from './binding.ts'

export type Finding = { id: string; label: string; details: string[]; action?: string }

// Corrections retire the previous attempt. Count only uninterrupted automatic
// retries of this same check, including across coordinator restarts.
export function repeated(a: Attempt, corrections: Run['corrections']) {
  if (a.state !== 'blocked' || !a.evidence) return false
  const prior = corrections.filter(c => c.packageId === a.packageId && c.task === (a.stage ? a.packageId : a.task)).slice(-2)
  return prior.length === 2 && prior.every(c => !c.human && c.retired.some(b =>
    b.state === 'blocked' && b.agent === a.agent && b.stage === a.stage && b.check === a.check &&
    b.category === a.category && b.evidence === a.evidence))
}

type Sample = { eligible?: string; runners: { id: string; label: string }[] }

export function monitor(broker: ServiceBroker, changed: () => void, now = Date.now) {
  const failures = new Map<string, { key: string; count: number }>()
  const quiet = new Map<string, { digest?: string; since: number }>()
  const findings = new Map<string, Finding>()
  let waiting: { key: string; since: number } | undefined
  function report(id: string, finding?: Omit<Finding, 'id'>) {
    if (finding) {
      if (findings.get(id)?.label === finding.label) return
      findings.set(id, { id, ...finding })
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
        const digest = await activity(id).catch(() => undefined)
        if (closed) return
        const prior = quiet.get(id)
        // Missing observations cannot prove either progress or a stopped worker.
        const since = prior && (digest === undefined || prior.digest === digest) ? prior.since : time
        quiet.set(id, { since, digest: digest ?? prior?.digest })
        report('quiet-' + id, time - since >= 300000 ? {
          label: (digest ? 'No worker activity' : 'Worker activity unavailable') + ' · ' + label,
          action: 'activity ' + id,
          details: ['No confirmed transcript change for five minutes. A tool may still be running. Inspect before intervening.'],
        } : undefined)
      }))
    },
  }
}
