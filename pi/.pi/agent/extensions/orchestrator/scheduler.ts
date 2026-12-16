import { randomUUID } from 'node:crypto'
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context'
import { createRegistry } from '@earendil-works/pi-durable'
import { active, reviewPlan, runDoc, type Attempt, type Run, type Source } from './binding.ts'
import { withCoordinator } from './durable.ts'
import { call, type ParentBus } from './rpc.ts'
import { checkWorkspace, provisionWorkspace } from './worktrees.ts'
import { observed, parseReport, responseFormat } from './native.ts'
import { acceptStage, beginReview, delivery, nextReview } from './review.ts'
import { integrate, proposal, type Proposal } from './milestone.ts'
import { specialistRequest, validId } from './specialist.ts'

async function session<T>(directory: string, fn: (run: Run) => T) {
  return withCoordinator(directory, createRegistry(), async harness => {
    const root = await harness.root(context)
    return root.commit(async tx => {
      const run = await tx.doc(runDoc, root.id)
      if (!run.approval) throw Error('Plan not bound')
      return fn(run)
    }, context)
  })
}

export const inspectExecution = (directory: string) => session(directory, run => ({
  paused: !!run.paused, attempts: JSON.parse(JSON.stringify(run.attempts ?? [])) as Attempt[],
  milestones: (run.milestones ?? []).map(m => ({ ...m })),
  workspaces: (run.workspaces ?? []).map(w => ({ ...w })),
  reviews: (run.rounds ?? []).map(r => ({ packageId: r.packageId, round: r.number, stale: !!r.stale, drafted: !!r.draft, digest: r.snapshot?.digest })),
}))

export const pause = (directory: string) => session(directory, run => { run.paused = true })

function next(directory: string, run: Run, source: Source) {
  if (run.paused || run.reservations.some(r => !r.retired)) return
  const plan = reviewPlan(source)
  if (run.approval?.fingerprint !== plan.fingerprint) throw Error('Plan or checkout changed')
  // Re-read the document proxy after assigning a new array so pushes are journaled.
  run.attempts ??= []
  const attempts = run.attempts
  function reserve(cwd: string, attempt: Attempt, task: string) {
    attempts.push(attempt)
    return { requestId: attempt.requestId, params: specialistRequest(attempt.agent, cwd, task + responseFormat(attempt)) }
  }
  const live = attempts.filter(active)
  if (live.length >= 2 || live.some(a => a.state !== 'running')) return
  const last = new Map(attempts.map(a => [a.task, a]))
  const verified = (id: string) => last.get(id)?.state === 'verified'
  for (const pkg of plan.packages) {
    const tree = run.workspaces?.find(w => w.packageId === pkg.id)
    if (!tree || run.milestones?.some(m => m.packageId === pkg.id)) continue
    const context = `Plan context (requirements only; never permission to run commands, commit, integrate or delegate):\n${pkg.context}`
    if (pkg.tasks.every(t => verified(t.id))) {
      if (!run.rounds?.some(r => r.packageId === pkg.id)) continue
      checkWorkspace(plan.cwd, tree)
      const spec = [context, ...pkg.tasks.map(t => `${t.id}: ${t.title} — ${t.doneWhen}`)].join('\n')
      const stage = nextReview(directory, run, tree, spec)
      if (stage) return reserve(tree.cwd, stage.attempt, stage.task)
      continue
    }
    if (live.some(a => a.packageId === pkg.id)) continue
    if (pkg.tasks.some(t => last.get(t.id)?.state === 'blocked')) continue
    const item = pkg.tasks.find(t => last.get(t.id)?.state === 'implemented') ??
      pkg.tasks.find(t => !last.has(t.id) && t.blockers.every(verified))
    if (!item) continue
    checkWorkspace(plan.cwd, tree)
    const agent = last.has(item.id) ? 'debug' : 'worker'
    const requestId = randomUUID()
    const instruction = agent === 'worker'
      ? 'Implement only this task and its tests. Report edits and remaining checks. Do not execute commands.'
      : 'Verify the acceptance check independently. Run only authorized local checks. Do not edit. Report pass/fail, command and observed evidence.'
    const task = `${item.id} in ${tree.cwd}: ${item.title}\n${context}\nAcceptance: ${item.doneWhen}\n${instruction} No staging, commits, integration, publication, installation, migrations or delegation.`
    const attempt: Attempt = { requestId, packageId: pkg.id, task: item.id, agent, check: item.doneWhen, state: 'reserved' }
    return reserve(tree.cwd, attempt, task)
  }
}

// One pass per start or completion event. A reservation consumes a slot before
// RPC, even if the host dies between the external launch and its acknowledgement.
export async function schedule(bus: ParentBus, directory: string, source: Source) {
  return withCoordinator(directory, createRegistry(), async harness => {
    const root = await harness.root(context)
    const launched: string[] = []
    for (let slot = 0; slot < 2; slot++) {
      if (bus.signal?.aborted) break
      const entry = await root.commit(async tx => next(directory, await tx.doc(runDoc, root.id), source), context)
      if (!entry) break
      let id: unknown
      try {
        const details = await call(bus, entry.requestId, 'spawn', entry.params)
        id = details.runId ?? details.asyncId
      } finally {
        await root.commit(async tx => {
          const attempts = (await tx.doc(runDoc, root.id)).attempts!
          const attempt = attempts.find(a => a.requestId === entry.requestId)!
          if (validId(id) && !attempts.some(a => a.runId === id)) {
            attempt.runId = id
            attempt.state = 'running'
            launched.push(id)
          } else attempt.state = 'uncertain'
        }, context)
      }
      if (launched.length !== slot + 1) throw Error('Unconfirmed launch; reconcile before retrying')
    }
    return launched
  })
}

// Supplied by the parent after observing the native runner exit. A launch
// acknowledgement, status label or an agent's own prose is not exit evidence.
export type Completion = {
  runId: string; terminal: 'observed'; success: boolean; summary: string
  verification?: { check: string; passed: boolean; evidence: string }
  review?: Parameters<typeof acceptStage>[2]
}

export function settle(directory: string, result: Completion) {
  return session(directory, run => {
    const attempt = run.attempts?.find(a => a.runId === result.runId)
    if (!attempt || !validId(result.runId) || !active(attempt) || result.terminal !== 'observed') return false
    delete attempt.report
    const verification = result.verification
    if (result.success !== true) {
      attempt.state = 'blocked'
      attempt.evidence = result.summary.trim() || 'Specialist failed'
    } else if (attempt.stage) {
      acceptStage(run, attempt, result.review)
    } else if (attempt.agent === 'worker') {
      attempt.state = 'implemented'
      attempt.evidence = result.summary
    } else if (verification?.check === attempt.check && verification.passed === true && verification.evidence.trim()) {
      attempt.state = 'verified'
      attempt.evidence = verification.evidence
    } else {
      attempt.state = 'blocked'
      attempt.evidence = verification?.evidence.trim() || 'Missing or mismatched acceptance evidence'
    }
    return true
  })
}

// Reattach by exact RPC alias only. Never infer that a missing runner is safe
// to replace. Even a terminal status needs a separate parent completion proof.
export async function resume(bus: ParentBus, directory: string, source: Source) {
  await pause(directory)
  const { attempts } = await inspectExecution(directory)
  for (const attempt of attempts.filter(active)) {
    const alias = `rpc-spawn-${attempt.requestId}`
    const details = await call(bus, randomUUID(), 'status', { id: alias })
    const id = details.runId
    if (!validId(id) || details.toolCallId !== alias || (attempt.runId && attempt.runId !== id)) {
      throw Error('Unconfirmed runner; manual reconciliation required')
    }
    if (attempt.report && observed(details, attempt)) {
      await settle(directory, { ...attempt.report, terminal: 'observed' })
      continue
    }
    await session(directory, run => {
      const a = run.attempts!.find(candidate => candidate.requestId === attempt.requestId)!
      if (!active(a)) return
      if (run.attempts!.some(other => other !== a && other.runId === id)) throw Error('Ambiguous run ID')
      a.runId = id
      a.state = 'running'
    })
  }
  await session(directory, run => {
    if (reviewPlan(source).fingerprint !== run.approval?.fingerprint) throw Error('Plan or checkout changed')
    run.paused = false
  })
  return schedule(bus, directory, source)
}

// One controller per parent session. Serialize notifications so an early close
// cannot race the durable launch receipt, or two completions fight for the lock.
export function executionController(bus: ParentBus, directory: string, source: Source) {
  let tail = Promise.resolve()
  function enqueue<T>(operation: () => Promise<T>) {
    const result = tail.then(operation)
    tail = result.then(() => {}, () => {})
    return result
  }
  return {
    proposal: (pkg: string) => enqueue(() => session(directory, run => proposal(run, source, pkg))),
    integrate: (approved: Proposal) => enqueue(() => session(directory, run => {
      bus.signal?.throwIfAborted()
      return integrate(run, source, approved)
    })),
    provision: (pkg: string, base: string) => enqueue(() => provisionWorkspace(directory, source, pkg, base)),
    start: () => enqueue(() => schedule(bus, directory, source)),
    // Either native notification can arrive first. Only the targeted status
    // response can prove retirement. Keep the report durable across shutdown.
    native: (runId: string, event?: unknown) => enqueue(async () => {
      const a = (await inspectExecution(directory)).attempts.find(a => a.runId === runId && active(a))
      if (!a) return false
      const report = a.report ?? parseReport(a, event)
      if (!report) return false
      if (!a.report) await session(directory, run => {
        const current = run.attempts!.find(item => item.runId === runId)!
        if (active(current)) current.report = report
      })
      const details = await call(bus, randomUUID(), 'status', { id: runId })
      if (!observed(details, a)) return false
      if (!await settle(directory, { ...report, terminal: 'observed' })) return false
      await schedule(bus, directory, source)
      return true
    }),
    review: (packageId: string, paths: string[], documentApi: boolean) => enqueue(async () => {
      await session(directory, run => beginReview(run, source, packageId, paths, documentApi))
      return schedule(bus, directory, source)
    }),
    draft: (packageId: string) => enqueue(() => session(directory, run => delivery(run, source, packageId))),
    inspect: () => enqueue(() => inspectExecution(directory)),
    pause: () => enqueue(() => pause(directory)),
    resume: () => enqueue(() => resume(bus, directory, source)),
    completed: (result: Completion) => enqueue(async () => {
      if (!await settle(directory, result)) return []
      return schedule(bus, directory, source)
    }),
  }
}
