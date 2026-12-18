import type { Attempt } from './binding.ts'
import { object } from './rpc.ts'
import type { Completion } from './scheduler.ts'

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

// Status and identity come from the parent runtime, never the child's JSON.
export function parseReport(a: Attempt, event: unknown): Report | undefined {
  const e = object(event)
  if (!a.runId || e.runId !== a.runId || e.toolCallId !== `rpc-spawn-${a.requestId}`) return
  const failure = (summary: string): Report => ({ runId: a.runId!, success: false, summary })
  if (e.mode !== 'single' || !Array.isArray(e.results) || e.results.length !== 1) return failure('Expected one specialist result')
  const child = object(e.results[0])
  if (child.agent !== a.agent) return failure('Wrong specialist')
  for (const ledger of [object(e.acceptance), object(child.acceptance)]) {
    if (ledger.status === 'rejected' || ledger.status === 'review-required') {
      return failure('Native acceptance ' + ledger.status + (text(child.error) ? ': ' + child.error : ''))
    }
  }
  if (child.success !== true || e.success !== true || e.state !== 'complete' ||
      child.outputPartial || child.truncated || child.error || child.skipped || child.interrupted || child.stopped || child.timedOut) return failure(text(child.error) ? child.error : 'Specialist failed or returned partial output')
  if (typeof child.output !== 'string' || !child.output.trim()) return failure('Missing JSON report. Inspect existing edits before retrying or reverifying.')
  if (!text(child.output)) return failure('JSON report exceeded the response limit')
  let body: Record<string, unknown>
  try { body = object(JSON.parse(child.output)) } catch { return failure('Invalid JSON response') }
  const category = body.category ?? undefined
  if (category !== undefined && category !== 'permission' && category !== 'ambiguity' &&
      category !== 'infrastructure' && category !== 'changes-requested') return failure('Invalid failure category')
  if (category && (body.implemented === true || body.passed === true)) return failure('Conflicting verdict and failure category')
  const blocked = (summary: string, assessed = false): Report => {
    const result = failure(summary)
    if (!category) return failure('Missing failure category. ' + summary)
    result.category = category
    if (!a.stage && category === 'permission' && (body.need === 'dependencies' || body.need === 'network'))
      result.need = body.need
    if (assessed && category === 'changes-requested') result.correctable = true
    return result
  }
  const report: Report = { runId: a.runId, success: true, summary: 'Completed' }
  if (!a.stage && a.agent === 'worker') {
    if (body.implemented === false && text(body.summary)) return blocked(body.summary)
    if (body.implemented !== true || !text(body.summary)) return failure('Implementation not confirmed')
    report.summary = body.summary
    return report
  }
  if (!text(body.evidence) || typeof body.passed !== 'boolean') return failure('Missing evidence or verdict')
  if (a.stage) {
    if (body.stage !== a.stage || !a.digest || body.digest !== a.digest || typeof body.complete !== 'boolean') return failure('Mismatched or incomplete review')
    if (!body.passed || !body.complete) {
      const assessment = (a.stage === 'final' && a.agent === 'debug') ||
        (['standards', 'spec'].includes(a.stage) && a.agent === 'reviewer') ||
        (a.stage === 'security' && a.agent === 'security')
      const result = blocked(body.evidence, assessment && body.complete && !body.passed)
      if (a.stage === 'simplify' && a.agent === 'worker' && !body.passed && !body.complete &&
          category === 'changes-requested' && body.requestScope === true) result.requestScope = true
      return result
    }
    report.summary = body.evidence
    report.review = { digest: a.digest, complete: body.complete, passed: body.passed, evidence: body.evidence }
    if (a.stage === 'scope') {
      if (a.agent !== 'reviewer' || !Array.isArray(body.extraPaths) || !body.extraPaths.every(e => text(object(e).path) && text(object(e).reason)))
        return failure('Expected a reviewed list of additional paths')
      report.review.extraPaths = body.extraPaths
    }
    if (a.stage === 'draft') {
      const draft = object(body.draft)
      if (!text(draft.description) || !Array.isArray(draft.commits) || !draft.commits.length || !draft.commits.every(text)) return failure('Invalid draft')
      const paths = draft.paths
      if (!Array.isArray(paths) ||
          paths.length !== draft.commits.length || !paths.every(group => Array.isArray(group) && group.length && group.every(text))) {
        return failure('Expected one non-empty path group per commit')
      }
      report.review.draft = { commits: draft.commits, description: draft.description, paths }
    }
  } else {
    if (body.check !== a.check) return failure('Wrong acceptance check')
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
