import type { Attempt } from './binding.ts'
import { object } from './rpc.ts'
import type { Completion } from './scheduler.ts'

export type Report = Omit<Completion, 'terminal'>

export function responseFormat(a: Attempt) {
  const schema = a.stage
    ? { stage: a.stage, digest: a.digest, passed: false, complete: false, evidence: 'checks, findings and gaps',
        ...(a.stage === 'draft' ? { draft: { commits: ['title'], description: 'Markdown' } } : {}) }
    : a.agent === 'debug' ? { check: a.check, passed: false, evidence: 'command and observed result' }
    : { implemented: false, summary: 'edits and remaining checks' }
  return `\nReply with ONLY one JSON object, no fences. Use actual booleans; report true only for confirmed success and complete coverage. Preserve identifiers exactly. Shape: ${JSON.stringify(schema)}`
}

const text = (value: unknown): value is string => typeof value === 'string' && !!value.trim() && value.length <= 12000

// Status and identity come from the parent runtime, never the child's JSON.
export function parseReport(a: Attempt, event: unknown): Report | undefined {
  const e = object(event)
  if (!a.runId || e.runId !== a.runId || e.toolCallId !== `rpc-spawn-${a.requestId}`) return
  const failure = (summary: string): Report => ({ runId: a.runId!, success: false, summary })
  if (e.mode !== 'single' || !Array.isArray(e.results) || e.results.length !== 1) return failure('Expected one specialist result')
  const child = object(e.results[0])
  if (child.agent !== a.agent || child.success !== true || e.success !== true || e.state !== 'complete' ||
      child.outputPartial || child.error || child.skipped || child.interrupted || child.stopped || child.timedOut) return failure('Specialist failed or returned partial output')
  if (!text(child.output)) return failure('Missing or oversized response')
  let body: Record<string, unknown>
  try { body = object(JSON.parse(child.output)) } catch { return failure('Invalid JSON response') }
  const report: Report = { runId: a.runId, success: true, summary: 'Completed' }
  if (!a.stage && a.agent === 'worker') {
    if (body.implemented !== true || !text(body.summary)) return failure('Implementation not confirmed')
    report.summary = body.summary
    return report
  }
  if (!text(body.evidence) || typeof body.passed !== 'boolean') return failure('Missing evidence or verdict')
  if (a.stage) {
    if (body.stage !== a.stage || !a.digest || body.digest !== a.digest || typeof body.complete !== 'boolean') return failure('Mismatched or incomplete review')
    report.review = { digest: a.digest, complete: body.complete, passed: body.passed, evidence: body.evidence }
    if (a.stage === 'draft') {
      const draft = object(body.draft)
      if (!text(draft.description) || !Array.isArray(draft.commits) || !draft.commits.length || !draft.commits.every(text)) return failure('Invalid draft')
      report.review.draft = { commits: draft.commits, description: draft.description }
    }
  } else {
    if (body.check !== a.check) return failure('Wrong acceptance check')
    report.verification = { check: a.check, passed: body.passed, evidence: body.evidence }
  }
  return report
}

export function observed(details: Record<string, unknown>, a: Attempt) {
  const proof = object(object(details.lifecycleStatus).processTerminal)
  return !!a.runId && details.runId === a.runId && details.toolCallId === `rpc-spawn-${a.requestId}` &&
    proof.version === 1 && proof.runId === a.runId && proof.state === 'observed' && proof.childIndex === undefined && text(proof.runnerProcessInstanceId)
}
