import type { Attempt } from '../plans/binding.ts'
import { object } from '../bus/rpc.ts'
import type { Completion } from './settlement.ts'

export type Report = Omit<Completion, 'terminal'>

export function responseFormat(a: Attempt) {
  const schema = a.stage
    ? { stage: a.stage, digest: a.digest, passed: true, complete: true, evidence: 'checks, findings and gaps',
        ...(a.stage === 'scope' ? { extraPaths: [{ path: 'src/dependency.ts', reason: 'dependency and necessary change' }] } : {}),
        ...(a.stage === 'draft' ? { draft: { commits: ['title'], paths: [['approved/path']], description: 'Markdown' } } : {}) }
    : a.agent === 'dependency-resolver' ? { check: a.check, passed: true, evidence: 'sources and verification', artifacts: [{ path: 'relative/path', sha256: '64 lowercase hex digits' }] }
    : a.agent === 'debug' ? { check: a.check, passed: true, evidence: 'command and observed result' }
    : { implemented: true, summary: 'outcome, any edits, observed results and remaining checks' }
  const blocked = a.stage
    ? { stage: a.stage, digest: a.digest, passed: false, complete: false, evidence: 'specific blockers, failed checks or missing coverage' }
    : a.agent !== 'worker' ? { check: a.check, passed: false, evidence: 'failed command or reason verification was impossible' }
    : { implemented: false, summary: 'blocker, partial edits and remaining work' }
  return [
    '',
    'Reply with ONLY one JSON object. No fences, surrounding text or separate acceptance report.',
    'Preserve identifiers exactly. Replace example descriptions with actual evidence. Never claim unobserved results.',
    'Omit category on success. On failure set category to permission (authority missing), ambiguity (decision required), infrastructure (tool or environment failure), or changes-requested (observed code defect).',
    !a.stage ? 'For a permission blocker, include "need":"dependencies" for missing installs (including registry access), or "need":"network" for required remote inputs. Identify the missing resource and failed operation. Never request credentials or bypass restrictions. Omit need for other blockers.' : '',
    !a.stage && a.agent === 'worker'
      ? 'If code for another task conflicts with this one, report implemented:false and category changes-requested with task IDs, affected symbols, observed behavior and the required behavior. An independent verifier will investigate. Use ambiguity if the requirements themselves are incompatible.'
      : 'Cite the failing check or specific finding and needed correction. For stages set complete true only if coverage is complete even when the verdict is negative.',
    'Confirmed success only: ' + JSON.stringify(schema),
    'Failure, blockers or incomplete work: ' + JSON.stringify({ ...blocked, category: 'infrastructure' }),
  ].join('\n')
}

const text = (value: unknown): value is string => typeof value === 'string' && !!value.trim() && value.length <= 12000
const interrupted = (value: Record<string, unknown>) =>
  ['skipped', 'stopped', 'rejected', 'interrupted', 'timedOut', 'cancelled'].some(key => value[key] === true)
const rejection = (value: Record<string, unknown>) => {
  const status = object(value.acceptance).status
  return status === 'rejected' || status === 'review-required' ? status : undefined
}

// Status and identity come from the parent runtime, never the child's JSON.
export function parseReport(a: Attempt, event: unknown): Report | undefined {
  const e = object(event)
  if (!a.runId || e.runId !== a.runId || e.toolCallId !== `rpc-spawn-${a.requestId}`) return
  const failure = (summary: string): Report => ({ runId: a.runId!, success: false, summary })
  const invalid = (summary: string): Report => ({ ...failure(summary), reportIssue: true })
  if (e.mode !== 'single' || !Array.isArray(e.results) || e.results.length !== 1) return failure('Expected one specialist result')
  const child = object(e.results[0])
  if (child.agent !== a.agent) return failure('Wrong specialist')
  const rejected = rejection(e) ?? rejection(child)
  if (rejected) return failure('Native acceptance ' + rejected + (text(child.error) ? ': ' + child.error : ''))
  if (child.success !== true || e.success !== true || e.state !== 'complete' ||
      child.error || e.error || interrupted(e) || interrupted(child)) return failure(text(child.error) ? child.error : 'Specialist failed')
  if (child.outputPartial || child.truncated || e.outputPartial || e.truncated) return invalid('Specialist report was truncated')
  if (typeof child.output !== 'string' || !child.output.trim()) return invalid('Missing JSON report')
  if (!text(child.output)) return invalid('JSON report exceeded the response limit')
  let body: Record<string, unknown>
  try { body = object(JSON.parse(child.output)) } catch { return invalid('Invalid JSON response') }
  if (interrupted(body)) return failure('Specialist did not complete the required work')
  if (body.truncated === true || body.outputPartial === true) return invalid('Specialist report was truncated')
  if (a.stage && ((body.stage !== undefined && body.stage !== a.stage) || (body.digest !== undefined && body.digest !== a.digest)))
    return failure('Mismatched review identity')
  if (!a.stage && a.agent !== 'worker' && body.check !== undefined && body.check !== a.check)
    return failure('Wrong acceptance check')
  const category = body.category ?? undefined
  if (category !== undefined && category !== 'permission' && category !== 'ambiguity' &&
      category !== 'infrastructure' && category !== 'changes-requested') return invalid('Invalid failure category')
  if (category && (body.implemented === true || body.passed === true)) return invalid('Conflicting verdict and failure category')
  const blocked = (summary: string, assessed = false): Report => {
    const result = failure(summary)
    if (!category) return invalid('Missing failure category. ' + summary)
    result.category = category
    if (!a.stage && category === 'permission' && (body.need === 'dependencies' || body.need === 'network'))
      result.need = body.need
    if (assessed && category === 'changes-requested') result.correctable = true
    return result
  }
  const report: Report = { runId: a.runId, success: true, summary: 'Completed' }
  if (!a.stage && a.agent === 'worker') {
    if (body.implemented === false && text(body.summary)) return blocked(body.summary)
    if (body.implemented !== true || !text(body.summary)) return invalid('Implementation not confirmed')
    report.summary = body.summary
    return report
  }
  if (!text(body.evidence) || typeof body.passed !== 'boolean') return invalid('Missing evidence or verdict')
  if (a.stage) {
    if (body.stage !== a.stage || !a.digest || body.digest !== a.digest) return invalid('Missing review identity')
    if (typeof body.complete !== 'boolean') return invalid('Missing review coverage')
    if (!body.passed || !body.complete) {
      const assessment = (a.stage === 'final' && a.agent === 'debug') ||
        (['standards', 'spec'].includes(a.stage) && a.agent === 'reviewer') ||
        (a.stage === 'security' && a.agent === 'security')
      const result = blocked(body.evidence, assessment && body.complete && !body.passed &&
        body.correctable !== false && body.requestScope !== true &&
        (body.extraPaths === undefined || Array.isArray(body.extraPaths) && !body.extraPaths.length))
      if (a.stage === 'simplify' && a.agent === 'worker' && !body.passed && !body.complete &&
          category === 'changes-requested' && body.requestScope === true) result.requestScope = true
      if (!body.complete && !result.requestScope && (!category || category === 'changes-requested'))
        result.reportIssue = true
      return result
    }
    report.summary = body.evidence
    report.review = { digest: a.digest, complete: body.complete, passed: body.passed, evidence: body.evidence }
    if (a.stage === 'scope') {
      if (a.agent !== 'reviewer' || !Array.isArray(body.extraPaths) || !body.extraPaths.every(e => text(object(e).path) && text(object(e).reason)))
        return invalid('Expected a reviewed list of additional paths')
      report.review.extraPaths = body.extraPaths
    }
    if (a.stage === 'draft') {
      const draft = object(body.draft)
      if (!text(draft.description) || !Array.isArray(draft.commits) || !draft.commits.length || !draft.commits.every(text)) return invalid('Invalid draft')
      const paths = draft.paths
      if (!Array.isArray(paths) ||
          paths.length !== draft.commits.length || !paths.every(group => Array.isArray(group) && group.length && group.every(text))) {
        return invalid('Expected one non-empty path group per commit')
      }
      report.review.draft = { commits: draft.commits, description: draft.description, paths }
    }
  } else {
    if (body.check === undefined) return invalid('Missing acceptance check identity')
    if (body.check !== a.check) return failure('Wrong acceptance check')
    if (body.complete === false && !category) return invalid('Incomplete acceptance evidence')
    if (!body.passed) return blocked(body.evidence, a.agent === 'debug')
    if (a.agent === 'dependency-resolver') {
      if (!Array.isArray(body.artifacts) || !body.artifacts.length || body.artifacts.length > 32 ||
          !body.artifacts.every(f => text(f?.path) && text(f.sha256) && /^[a-f0-9]{64}$/.test(f.sha256)))
        return failure('Missing or invalid dependency checksums')
      report.artifacts = body.artifacts
    }
    report.summary = body.evidence
    report.verification = { check: a.check, passed: body.passed, evidence: body.evidence }
  }
  return report
}

export function observed(details: Record<string, unknown>, a: Attempt) {
  const proof = object(object(details.lifecycleStatus).processTerminal)
  return !!a.runId && details.runId === a.runId && details.toolCallId === `rpc-spawn-${a.requestId}` &&
    proof.version === 1 && proof.runId === a.runId && proof.state === 'observed' && proof.childIndex === undefined && text(proof.runnerProcessInstanceId)
}

export function orphanReport(a: Attempt, status: Record<string, unknown>): Report {
  const parsed = parseStatusReport(a, status)
  if (parsed) return parsed
  const complete = status.state === 'complete' && status.success !== false &&
    (status.agent === undefined || status.agent === a.agent) &&
    !rejection(status) && !status.error && !interrupted(status)
  return { runId: a.runId!, success: false,
    summary: complete ? 'Observed completed runner, but its JSON report was missing' : 'Runner exited without an attributable specialist report.',
    ...(complete && { reportIssue: true }) }
}

// Targeted status can include an empty results array before the completion envelope arrives.
export function parseStatusReport(a: Attempt, status: Record<string, unknown>): Report | undefined {
  if (Array.isArray(status.results) && status.results.length > 0) return parseReport(a, status)
}

// Reports can arrive before the terminal status. A cached positive report
// cannot override an explicit rejection or failure from the exact runner.
export function terminalFailure(a: Attempt, status: Record<string, unknown>): Report | undefined {
  const child = Array.isArray(status.results) && status.results.length === 1 ? object(status.results[0]) : {}
  const rejected = rejection(status) ?? rejection(child)
  if (rejected || status.success === false || child.success === false || status.error || child.error ||
      interrupted(status) || interrupted(child) || ['failed', 'stopped', 'cancelled', 'rejected', 'skipped'].includes(String(status.state)) ||
      (typeof status.agent === 'string' && status.agent !== a.agent) ||
      (typeof child.agent === 'string' && child.agent !== a.agent))
    return { runId: a.runId!, success: false,
      summary: rejected ? 'Native acceptance ' + rejected : 'Exact runner status did not confirm successful completion.' }
}
