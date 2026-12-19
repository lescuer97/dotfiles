import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { installedInput, sensitivePath } from '../coordinator/actions.ts'
import { active, currentException, git, retire, reviewPlan, taskCorrections, type Attempt, type Run, type Source, type Workspace } from '../plans/binding.ts'
import { finishResolution, verifyDependencies } from './dependencies.ts'
import { seal, session, snapshot, usedRunId } from './execution-state.ts'
import { observed, orphanReport, parseReport, terminalFailure } from './native.ts'
import { acceptStage, reconcileExpansion, reviewPaths, validate } from '../review/review.ts'
import { call, object, type ParentBus } from '../bus/rpc.ts'
import { validId } from './specialist.ts'
import { checkWorkspace, pinnedClean } from '../workspace/worktrees.ts'

// Supplied by the parent after observing the native runner exit. A launch
// acknowledgement, status label or an agent's own prose is not exit evidence.
export type Completion = {
  runId: string; terminal: 'observed'; success: boolean; summary: string
  reportIssue?: boolean
  correctable?: boolean
  requestScope?: boolean
  category?: Attempt['category']
  need?: Attempt['need']
  artifacts?: { path: string; sha256: string }[]
  verification?: { check: string; passed: boolean; evidence: string }
  review?: Parameters<typeof acceptStage>[2]
}

export const stopped = (runId: string): Completion => ({
  runId, terminal: 'observed', success: false, category: 'infrastructure',
  summary: 'Operator stopped this specialist. Inspect partial work before retrying.',
})

function progress(tree: Workspace) {
  const paths = reviewPaths(tree).all
  let bytes = 1024 * 1024
  return createHash('sha256').update(JSON.stringify([paths.length, paths.slice(0, 40).map(path => {
    if (sensitivePath.test(path)) return null
    const file = join(tree.cwd, path)
    const stat = lstatSync(file, { throwIfNoEntry: false })
    if (!stat?.isFile() || stat.size > Math.min(bytes, 262144) || realpathSync(file) !== file) return [path, stat?.size]
    bytes -= stat.size
    return [path, git(tree.cwd, 'hash-object', '--no-filters', '--', path)]
  })])).digest('hex')
}

function archiveChecks(run: Run, packageId: string, receipt?: Run['corrections'][number]) {
  const verified = (a: Attempt) => a.packageId === packageId && !a.stage && a.state === 'verified'
  const retired = JSON.parse(JSON.stringify(run.attempts.filter(verified))) as Attempt[]
  if (receipt) receipt.retired.push(...retired)
  else for (const a of retired) run.retries.push({ task: a.task, retired: [a] })
  if (retired.length) run.attempts = run.attempts.filter(a => !verified(a))
  return retired
}

function repeatChecks(run: Run, packageId: string, evidence: string, receipt?: Run['corrections'][number]) {
  for (const { task, check } of archiveChecks(run, packageId, receipt)) {
    if (!run.attempts.some(a => a.task === task && ['implemented', 'needs-check'].includes(a.state)))
      run.attempts.push({ packageId, task, check, requestId: randomUUID(), agent: 'worker', state: 'implemented', evidence })
  }
}

function dropRound(run: Run, packageId: string) {
  const stages = run.attempts.filter(a => a.packageId === packageId && a.stage)
  if (stages.length) retire(run, ...stages)
  run.rounds = run.rounds.filter(r => r.packageId !== packageId)
}

function block(attempt: Attempt, evidence: string, deferred = false) {
  attempt.state = 'blocked'
  attempt.evidence = evidence
  if (deferred) attempt.recovery = { status: 'deferred', detail: evidence }
}

function currentProof(source: Source, attempt: Attempt, tree?: Workspace) {
  try {
    const plan = reviewPlan(source)
    return plan.fingerprint === attempt.exit?.fingerprint && !!tree && checkWorkspace(plan.cwd, tree) === tree.base &&
      (!!attempt.stage || attempt.agent === 'dependency-resolver' ||
        plan.packages.find(p => p.id === attempt.packageId)?.tasks.find(t => t.id === attempt.task)?.doneWhen === attempt.check)
  } catch { return false }
}

function setupOutcome(run: Run, attempt: Attempt, result: Completion, setupOnly: boolean, tree?: Workspace) {
  const recovery = attempt.recoveryOf
  if (recovery?.mode !== 'setup') return { unchanged: true, resolved: true }
  let unchanged = !setupOnly
  try {
    if (tree && checkWorkspace(run.approval!.cwd, tree)) {
      if (setupOnly) unchanged = seal(tree) === recovery.seal
      if (unchanged && result.success && recovery.input) return { unchanged, resolved: installedInput(tree, recovery.input) }
    }
  } catch { /* A missing dependency or mismatched checkout stays blocked. */ }
  return { unchanged, resolved: false }
}

function acceptVerification(run: Run, attempt: Attempt, verification: Completion['verification'], proven: boolean, tree?: Workspace) {
  if (verification?.check !== attempt.check || verification.passed !== true || !verification.evidence.trim()) {
    block(attempt, verification?.evidence.trim() || 'Missing or mismatched acceptance evidence')
    return true
  }
  if (proven) {
    try {
      if (!tree || attempt.verificationSeal !== seal(tree)) throw Error('Checkout changed')
    } catch {
      block(attempt, 'Repository files changed during independent verification. Reverify the current checkout.', true)
      return false
    }
  }
  if (currentException(run, attempt.packageId, attempt.task, attempt.check)) {
    block(attempt, 'A verification exception excluded evidence. Reverify the entire original check before acceptance.')
    return false
  }
  attempt.state = 'verified'
  attempt.evidence = verification.evidence
  if (attempt.cleanBase) {
    try {
      if (!tree || tree.base !== attempt.cleanBase || !run.approval || !pinnedClean(run.approval.cwd, tree)) delete attempt.cleanBase
    } catch { delete attempt.cleanBase }
  }
  return true
}

function recordBlock(attempt: Attempt, result: Completion, provenTree?: Workspace) {
  if (provenTree) try { attempt.progress = progress(provenTree) } catch { /* No progress proof. */ }
  attempt.category = result.category
  if (!attempt.stage && result.category === 'permission' && (result.need === 'dependencies' || result.need === 'network'))
    attempt.need = result.need
  if (attempt.stage === 'simplify' && result.category === 'changes-requested' && result.requestScope) attempt.requestScope = true
  attempt.correctable = result.correctable === true && result.category === 'changes-requested' &&
    ['debug', 'reviewer', 'security'].includes(attempt.agent)
}

function retryIncomplete(run: Run, attempt: Attempt, round: Run['rounds'][number] | undefined, tree?: Workspace) {
  const { packageId, task, check, stage, followUp } = attempt
  const matchingRound = round && round.number === attempt.round && round.snapshot?.digest === attempt.digest ? round : undefined
  if (stage === 'simplify' || stage === 'document') {
    if (attempt.agent !== 'worker' || !matchingRound || matchingRound.stale || !tree) return false
    const paths = reviewPaths(tree).all
    if (!paths.every(p => matchingRound.paths.includes(p))) {
      matchingRound.stale = true
      return false
    }
    if (paths.length) {
      matchingRound.paths = paths
      delete matchingRound.recheckTasks
      attempt.state = 'skipped'
      attempt.evidence = 'Unconfirmed worker pass; all original checks and independent reviews must run again. ' + attempt.evidence
    } else dropRound(run, packageId)
    repeatChecks(run, packageId, 'Repeat the full check after edits with no usable worker report.')
    return true
  }
  if (['permission', 'ambiguity'].includes(attempt.category ?? '') || !stage && attempt.agent !== 'debug') return false
  if (stage) {
    if (!matchingRound) return false
    try { validate(tree!, matchingRound) }
    catch { matchingRound.stale = true; return false }
  }
  if (run.retries.some(r => r.retired.some(a => a.packageId === packageId && a.task === task &&
      a.digest === attempt.digest && a.check === check && a.reportIssue && a.exit?.fingerprint === attempt.exit?.fingerprint))) return false
  const recoveryOf = attempt.recoveryOf && JSON.parse(JSON.stringify(attempt.recoveryOf))
  retire(run, attempt)
  if (stage && matchingRound) matchingRound.retryAxis = stage
  else run.attempts.push({ packageId, task, check, agent: 'worker', state: 'needs-check', requestId: randomUUID(),
    evidence: 'Repeat independent verification; the previous report was incomplete.',
    ...(recoveryOf && { recoveryOf }), ...(followUp && { followUp }) })
  return true
}

export function settle(directory: string, result: Completion, requestId?: string, verify = verifyDependencies,
  proof?: Record<string, unknown>, operatorStopped = false, source?: Source) {
  return session(directory, async run => {
    const attempt = run.attempts.find(a => a.runId === result.runId && (requestId === undefined || a.requestId === requestId))
    if (!attempt || !validId(result.runId) || !active(attempt) || result.terminal !== 'observed') return false
    operatorStopped ||= attempt.operatorStopped === true
    if (proof && !observed(proof, attempt)) return false
    if (proof) {
      const report = terminalFailure(attempt, proof) ?? attempt.report
      if (report) result = { ...report, terminal: 'observed' }
      attempt.exit = { fingerprint: run.approval!.fingerprint,
        process: String(object(object(proof.lifecycleStatus).processTerminal).runnerProcessInstanceId) }
    }
    if (operatorStopped) {
      attempt.operatorStopped = true
      result = stopped(result.runId)
    }
    delete attempt.report
    const { packageId, stage, agent } = attempt
    const tree = run.workspaces.find(w => w.packageId === packageId)
    if (proof && source && !currentProof(source, attempt, tree)) {
      block(attempt, 'Approved plan, check or worktree history changed. Preserve the checkout and reconcile manually.', true)
      return true
    }
    if (agent === 'dependency-resolver') {
      await finishResolution(run, attempt, result, verify)
      return true
    }
    const inScope = reconcileExpansion(run, attempt)
    const round = run.rounds.findLast(r => r.packageId === packageId)
    if (!inScope) {
      block(attempt, (round?.recheckTasks
        ? 'Rework changed reviewed scope or removed the entire diff. Inspect the checkout and use Propose changes if scope must change. '
        : 'Changes outside reviewed scope or invalid dependency. ') + result.summary)
      return true
    }
    const setupOnly = attempt.recoveryOf?.mode === 'setup' && agent === 'worker'
    const { unchanged, resolved } = setupOutcome(run, attempt, result, setupOnly, tree)
    if (!unchanged) {
      block(attempt, 'Setup changed repository files or checkout identity. Inspect the worktree before retrying.')
    } else if (result.success !== true) {
      // A worker can request investigation, never authorize another writer.
      const investigate = agent === 'worker' && !stage && !setupOnly &&
        (result.category === 'changes-requested' && result.summary.trim() || proof && result.reportIssue)
      attempt.state = investigate ? 'needs-check' : 'blocked'
      attempt.evidence = result.summary.trim() || 'Specialist failed'
      if (result.reportIssue) attempt.reportIssue = true
    } else if (!resolved) {
      block(attempt, 'Setup did not produce the actual locked dependency in this worktree. No check was accepted.')
    } else if (stage) {
      acceptStage(run, attempt, result.review)
      if (stage === 'simplify' && attempt.state === 'verified' && round?.recheckTasks) {
        const receipt = run.corrections.findLast(c => c.packageId === packageId && c.task === packageId)
        repeatChecks(run, packageId, 'Repeat independent verification after package rework.', receipt)
        delete round.recheckTasks
        if (!round.paths.length) dropRound(run, packageId)
      }
    } else if (agent === 'worker') {
      attempt.state = 'implemented'
      attempt.evidence = result.summary
    } else if (!acceptVerification(run, attempt, result.verification, !!proof, tree)) return true

    if (attempt.state === 'blocked') {
      recordBlock(attempt, result, proof ? tree : undefined)
      if (proof && attempt.reportIssue && !setupOnly && !operatorStopped && retryIncomplete(run, attempt, round, tree)) return true
    }
    if (attempt.recoveryOf) {
      if (attempt.state === 'blocked') attempt.recovery = { status: 'failed',
        detail: `${attempt.evidence} Inspect this result before approving any new authority or retry.` }
      else if (attempt.state === 'verified') attempt.recovery = { status: 'verified', detail: attempt.evidence ?? 'Original acceptance check verified.' }
      else if (setupOnly) attempt.recovery = { status: 'queued', detail: 'Locked local input verified. Independent verification of the full original check is pending.' }
    } else if (attempt.state === 'blocked' && (operatorStopped || run.paused)) {
      attempt.recovery = { status: 'deferred', awaitingResume: !operatorStopped, detail: operatorStopped
        ? 'Explicitly stopped. Inspect partial edits and choose a retry or reverify.'
        : 'Plan paused. Choose Resume to reconcile before any automatic recovery.' }
    }
    // A corrective edit may change code shared with any earlier task. Retire
    // old verdicts but keep implementations so only independent checks repeat.
    if (!stage && agent === 'worker') {
      const fix = taskCorrections(run, packageId, attempt.task).at(-1)
      if (fix) archiveChecks(run, packageId, fix)
    }
    return true
  })
}

type Settlement = {
  settle(requestId: string, result: Completion, proof?: Record<string, unknown>, operatorStopped?: boolean): Promise<boolean>
  reconcile(): Promise<void>
  status(id: string): Promise<Record<string, unknown>>
}

// Reattach by exact RPC alias only. Never infer that a missing runner is safe
// to replace. Even a terminal status needs a separate parent completion proof.
async function reconcile(directory: string, source: Source, worker: Settlement, settleProven: Settlement['settle']) {
  const { attempts } = await session(directory, run => {
    run.paused = true
    return snapshot(run)
  })
  for (const attempt of attempts.filter(active)) {
    const alias = `rpc-spawn-${attempt.requestId}`
    const details = await worker.status(alias)
    const id = details.runId
    if (!validId(id) || details.toolCallId !== alias || (attempt.runId && attempt.runId !== id)) {
      throw Error('Unconfirmed runner; manual reconciliation required')
    }
    const confirmed = { ...attempt, runId: id }
    const exited = observed(details, confirmed) && (attempt.report || attempt.operatorStopped ||
      ['complete', 'failed', 'stopped', 'cancelled'].includes(String(details.state)))
    if (!exited || !attempt.runId) await session(directory, run => {
      const current = run.attempts.find(a => a.requestId === attempt.requestId)!
      if (!exited && !active(current)) return
      if (usedRunId(run, id, current.requestId)) throw Error('Ambiguous run ID')
      current.runId = id
      if (!exited) current.state = 'running'
    })
    if (exited) {
      const report = attempt.report ?? orphanReport(confirmed, details)
      if (!await settleProven(attempt.requestId, { ...report, terminal: 'observed' }, details))
        throw Error('Runner changed during reconciliation')
    }
  }
  await session(directory, run => {
    if (reviewPlan(source).fingerprint !== run.approval?.fingerprint) throw Error('Plan or checkout changed')
    for (const a of run.attempts) if (a.recovery?.status === 'reasoning') a.recovery = { status: 'deferred',
      detail: 'Recovery reasoning was interrupted. Inspect the diagnosis before retrying.' }
    run.paused = false
  })
}

export function workerSettlement(bus: ParentBus, directory: string, source: Source) {
  // The caller already owns the scheduler queue. These private actions must never re-enter it.
  let dependencies = { verify: verifyDependencies }
  let settling: { requestId: string; result: Completion } | undefined
  async function settleProven(requestId: string, result: Completion, proof?: Record<string, unknown>, operatorStopped?: boolean) {
    settling = { requestId, result }
    try { return await worker.settle(requestId, result, proof, operatorStopped) }
    finally { settling = undefined }
  }
  const settlement: Settlement = {
    settle(requestId, result, proof, operatorStopped) {
      if (settling?.requestId !== requestId || settling.result !== result) throw Error('No owning settlement turn')
      settling = undefined
      return settle(directory, result, requestId, dependencies.verify, proof, operatorStopped, source)
    },
    reconcile: () => reconcile(directory, source, worker, settleProven),
    status: id => call(bus, randomUUID(), 'status', { id }),
  }
  let worker = settlement
  return {
    ...settlement,
    settleProven,
    workerStatus: (id: string) => worker.status(id),
    resume: () => worker.reconcile(),
    connectSettlement(actions: Settlement, verifier: typeof dependencies) {
      worker = actions
      dependencies = verifier
    },
    // Either native notification can arrive first. Only the targeted status
    // response can prove retirement. Keep the report durable across shutdown.
    native: async (runId: string, event?: unknown) => {
      const a = (await session(directory, snapshot)).attempts.find(a => a.runId === runId && active(a))
      if (!a) return false
      const incoming = parseReport(a, event)
      const rejected = incoming && !incoming.success && !incoming.reportIssue && (a.report?.success || a.report?.reportIssue)
      const report = rejected ? incoming : a.report ?? incoming
      if (!report && !a.operatorStopped && event !== undefined) return false
      if (report && (!a.report || rejected)) await session(directory, run => {
        const current = run.attempts.find(item => item.runId === runId)!
        if (active(current)) current.report = report
      })
      const details = await worker.status(runId)
      if (!observed(details, a)) return false
      const completion = terminalFailure(a, details) ?? report ?? (a.operatorStopped ? stopped(runId)
        : Array.isArray(details.results) ? parseReport(a, details) : undefined)
      // A process event can precede the completion envelope; don't infer a
      // verdict from the terminal proof alone. Resume can retire an orphan.
      return !!completion && settleProven(a.requestId, { ...completion, terminal: 'observed' }, details)
    },
  }
}
