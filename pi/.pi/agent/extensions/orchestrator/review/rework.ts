import { createHash } from 'node:crypto'
import { active, reviewPlan, type Attempt, type Round, type Run, type Source } from '../plans/binding.ts'
import { noChangeEvidence, recheckFields, validate } from './review.ts'
import { checkWorkspace } from '../workspace/worktrees.ts'

function bounded(text: string, limit: number) {
  return text.length <= limit ? text : text.slice(0, limit) + '\n[truncated]'
}

// Excerpts are model input, not a way to inspect sensitive files. Withhold
// recognizable credentials in text too; arbitrary project secrets aren't detectable.
export function reviewText(text: string) {
  return text
    .replace(/-----BEGIN [^-]+PRIVATE KEY-----[\s\S]*?(?:-----END [^-]+PRIVATE KEY-----|$)/g, '[private key withheld]')
    .replace(/\b(?:gh[pousr]_[\w]+|github_pat_[\w]+|sk-[\w-]{16,}|AKIA[A-Z0-9]{16})\b/g, '[token withheld]')
    .replace(/^.*\b(?:authorization|password|passwd|secret|[\w-]*(?:api[_-]?key|token))["']?\s*[:=].*$/gim, '[credential-like line withheld]')
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '?')
}

export function reworkTarget(run: Run, source: Source, packageId: string, includeDiff = false) {
  const plan = reviewPlan(source)
  const pkg = plan.packages.find(p => p.id === packageId)
  const tree = run.workspaces.find(w => w.packageId === packageId)
  const round = run.rounds.findLast(r => r.packageId === packageId)
  if (!pkg || !tree || run.approval?.fingerprint !== plan.fingerprint) throw Error('Approved plan or checkout changed; reconcile first.')
  if (run.milestones.some(m => m.packageId === packageId)) throw Error(`${packageId} is already integrated. Use a follow-up.`)
  const attempts = run.attempts.filter(a => a.packageId === packageId)
  if (attempts.some(active)) throw Error(`${packageId} still has active or unconfirmed specialists. Wait for exit (or reconcile), then retry with your draft.`)
  if (tree.pendingSetup || !round || (!round.snapshot && !round.noChange) || round.stale ||
      !pkg.tasks.every(t => attempts.findLast(a => !a.stage && a.task === t.id)?.state === 'verified') ||
      (!round.noChange && !attempts.some(a => a.stage && a.round === round.number)) ||
      attempts.some(a => a.state === 'blocked' || a.repair?.status === 'pending'))
    throw Error(`${packageId} needs a current, idle review snapshot. Resolve blockers or rerun review before retrying.`)
  const head = checkWorkspace(plan.cwd, tree)
  // Match the exact review and evidence, not just its ordinal or patch bytes.
  const corrections = run.corrections.filter(c => c.packageId === packageId)
  const retries = run.retries.filter(r => r.retired.some(a => a.packageId === packageId))
  const token = createHash('sha256').update(JSON.stringify([
    plan.fingerprint, tree, head, round, attempts, corrections.length, retries.length,
  ])).digest('hex')
  if (round.paths.some(path => /(?:^|[/._-])(?:credentials?|secrets?|private[_-]?keys?|\.?env|\.?npmrc)(?:$|[/._-])|\.(?:pem|key|p12|pfx)$/i.test(path)))
    throw Error('Review diff has a sensitive path. Inspect locally; no feedback sent.')
  let diff: string
  try {
    if (round.noChange) {
      if (JSON.stringify(noChangeEvidence(run, plan, packageId)) !== JSON.stringify(round.noChange))
        throw Error('Changed evidence')
      diff = ''
    } else diff = validate(tree, round, includeDiff ? 24000 : 0)
  }
  catch { throw Error(`${packageId} review snapshot changed. Run a fresh review before retrying.`) }
  const evidence = () => {
    const prerequisites = run.milestones.filter(m => pkg.blockers.includes(m.packageId))
      .map(m => ({ packageId: m.packageId, tip: m.tip, verifiedWithoutDiff: !!m.noChange }))
    const summarize = (a: Attempt) => ({
      task: a.task, stage: a.stage, request: a.requestId, state: a.state, agent: a.agent,
      category: a.category, evidence: bounded(reviewText(a.evidence ?? ''), 800),
    })
    const context = {
      packageId,
      approvedRequirements: bounded(JSON.stringify({ context: reviewText(pkg.context), tasks: pkg.tasks.map(t =>
        ({ ...t, title: reviewText(t.title), doneWhen: reviewText(t.doneWhen) })), dependencies: pkg.blockers, prerequisites }), 16000),
      workspace: { branch: tree.branch, base: tree.base, head, planFingerprint: plan.fingerprint },
      review: { round: round.number, digest: round.snapshot?.digest, noChange: !!round.noChange, docs: round.documentApi, drafted: !!round.draft },
      history: bounded(JSON.stringify({
        attempts: attempts.slice(-30).map(summarize), omittedAttempts: Math.max(0, attempts.length - 30),
        retries: retries.slice(-6).map(r => r.retired.slice(-3).map(summarize)), retryCount: retries.length,
        corrections: corrections.slice(-4).map(c => ({ instruction: bounded(reviewText(c.instruction), 800),
          retired: c.retired.slice(-3).map(summarize) })), correctionCount: corrections.length,
      }), 16000),
      diff: reviewText(diff),
    }
    return { token, cwd: tree.cwd, context }
  }
  return { round, token, evidence }
}

export function recordCorrection(run: Run, receipt: Omit<Run['corrections'][number], 'retired' | 'rounds'>,
  target: (a: Attempt) => boolean, replacement?: Omit<Round, 'packageId' | 'number' | 'correction'>) {
  const { packageId } = receipt
  // Detach durable proxies before replacing the live collections.
  const retired: Attempt[] = JSON.parse(JSON.stringify(run.attempts.filter(target)))
  const rounds: Round[] = JSON.parse(JSON.stringify(run.rounds.filter(r => r.packageId === packageId)))
  if (replacement) {
    run.rounds = run.rounds.filter(r => r.packageId !== packageId)
    run.rounds.push({ ...replacement, packageId, number: 1, correction: receipt.instruction })
  }
  run.attempts = run.attempts.filter(a => !target(a))
  run.corrections.push({ ...receipt, retired, rounds })
}

export function queueRework(run: Run, round: Round, instruction: string) {
  const { packageId, documentApi } = round
  recordCorrection(run, { packageId, task: packageId, human: true, instruction },
    a => a.packageId === packageId && !!a.stage,
    { paths: [...round.paths], snapshot: { ...round.snapshot! }, documentApi, ...recheckFields(instruction) })
}
