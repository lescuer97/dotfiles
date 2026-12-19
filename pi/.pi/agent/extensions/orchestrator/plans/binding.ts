import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context'
import { createRegistry, defineDoc } from '@earendil-works/pi-durable'
import { withCoordinator } from './durable.ts'
import { parsePlan } from './plan.ts'

export type Source = { cwd: string; path: string }
export type Workspace = { packageId: string; cwd: string; branch: string; base: string; gitDir: string; pendingSetup?: string }

export type Stage = 'scope' | 'simplify' | 'document' | 'final' | 'standards' | 'spec' | 'security' | 'draft'
export const canSkip = (stage?: Stage, reworking = false) => !!stage && stage !== 'scope' &&
  stage !== 'draft' && !(stage === 'simplify' && reworking)
export type Expansion = { path: string; reason: string }
export type NoChange = { base: string; checks: { task: string; requestId: string; check: string; evidence: string }[] }
export type Round = {
  packageId: string; number: number; paths: string[]; documentApi: boolean
  snapshot?: { dir: string; digest: string }
  draft?: { commits: string[]; paths: string[][]; description: string }
  stale?: boolean
  issue?: string
  correction?: string
  confirmedCorrection?: string
  recheckTasks?: boolean
  retryAxis?: Stage
  scopeReview?: boolean
  extraPaths?: string[]
  noChange?: NoChange
}

export type Attempt = {
  requestId: string; runId?: string; packageId: string; task: string; agent: 'dependency-resolver' | 'worker' | 'debug' | 'reviewer' | 'security' | 'scout'
  stage?: Stage; round?: number; digest?: string
  check: string; state: 'reserved' | 'running' | 'uncertain' | 'needs-check' | 'implemented' | 'verified' | 'blocked' | 'skipped'
  need?: 'dependencies' | 'network'
  repair?: { description: string; evidence: string; status: 'pending' | 'applied' | 'unconfirmed' }
  resolveInputs?: string
  resolvesRequestId?: string
  steering?: string
  verificationException?: string
  restoresFullCheck?: boolean
  correctable?: boolean
  requestScope?: boolean
  category?: "permission" | "ambiguity" | "infrastructure" | "changes-requested"
  evidence?: string
  cleanBase?: string
  verificationSeal?: string
  progress?: string
  report?: import('../execution/native.ts').Report
  reportIssue?: boolean
  followUp?: boolean
  exit?: { fingerprint: string; process: string }
  operatorStopped?: boolean
  recovery?: { status: 'queued' | 'deferred' | 'verified' | 'failed' | 'waiting' | 'reasoning'; detail: string; mode?: import('../coordinator/actions.ts').RecoveryMode;
    awaitingResume?: boolean; input?: import('../coordinator/actions.ts').LockedInput; retryAt?: number; seal?: string }
  recoveryOf?: { requestId: string; mode: import('../coordinator/actions.ts').RecoveryMode; seal?: string; input?: import('../coordinator/actions.ts').LockedInput }
}

export const permissionBlock = (a: Attempt) => !a.stage && a.state === 'blocked' && a.category === 'permission'
export const active = (a: Attempt) => ['reserved', 'running', 'uncertain'].includes(a.state)

export type Milestone = {
  packageId: string; tip: string; target: string; commitCount: number; branch?: string; noChange?: NoChange
}

type History = {
  corrections: { packageId: string; task: string; human: boolean; instruction: string; retired: Attempt[]; rounds: Round[]; restart?: boolean;
    chat?: boolean; previousWorkspace?: Workspace }[]
  retries: { task: string; retired: Attempt[] }[]
}

export function taskCorrections(run: Run, packageId: string, task: string) {
  const history = run.corrections.filter(c => c.packageId === packageId)
  return history.slice(history.findLastIndex(c => c.restart) + 1).filter(c => c.task === task)
}

export type Run = History & {
  revisions: (History & { markdown: string; fingerprint: string; retired: Attempt[]; rounds: Round[] })[]
  expansions: Record<string, Expansion[]>
  milestones: Milestone[]
  paused: boolean
  attempts: Attempt[]
  rounds: Round[]
  approval: { cwd: string; path: string; fingerprint: string } | null
  workspaces: Workspace[]
  documentApi?: Record<string, boolean>
}

export function currentException(run: Run, packageId: string, task: string, check: string) {
  const matches = (a: Attempt) => a.packageId === packageId && a.check === check &&
    (a.verificationException || a.restoresFullCheck)
  const receipt = run.retries.findLast(r => r.task === task && r.retired.some(matches))
  return receipt?.retired.findLast(matches)?.verificationException
}

// Detach durable proxies before replacing attempts. The last receipt supplies retry guidance.
export function retire(run: Run, ...attempts: Attempt[]) {
  const retired: Attempt[] = JSON.parse(JSON.stringify(attempts))
  run.retries.push({ task: retired[0].task, retired })
  run.attempts = run.attempts.filter(a => !retired.some(r => r.requestId === a.requestId))
}

export const runDoc = defineDoc<Run>({
  kind: 'orchestrator.plan', version: 2, scope: 'conversation', history: 'latest', fork: 'initial',
  initial: () => ({
    approval: null, paused: false, workspaces: [], milestones: [], attempts: [], rounds: [],
    corrections: [], retries: [], revisions: [], expansions: {},
  }),
  checkpointWhen: () => true,
})

export type CommitRun = <T>(job: (run: Run) => T | Promise<T>) => Promise<T>

// Keep the coordinator lock across snapshots, commits and any work between them.
export function withRun<T>(directory: string, job: (
  commit: CommitRun, readSnapshot: () => Promise<Readonly<Run> | undefined>,
) => Promise<T>) {
  return withCoordinator(directory, createRegistry(), async harness => {
    const root = await harness.root(context)
    const commit: CommitRun = change => root.commit(async tx => change(await tx.doc(runDoc, root.id)), context)
    return job(commit, () => harness.snapshot(runDoc, root.id, context))
  })
}

export function git(cwd: string, ...args: string[]) {
  return execFileSync('git', ['--no-replace-objects', ...args], { cwd, encoding: 'utf8', stdio: 'pipe' }).trimEnd()
}

export function integrationBase(plan: ReturnType<typeof reviewPlan>, milestones?: Milestone[]) {
  const target = plan.head
  const index = milestones?.findLastIndex(m => !m.noChange) ?? -1
  const last = index < 0 ? undefined : milestones?.[index]
  const tip = last?.tip ?? target
  if ((last && (!last.branch || last.target !== target || git(plan.cwd, 'rev-parse', '--verify', `refs/heads/${last.branch}`) !== tip)) ||
      milestones?.slice(index + 1).some(m => m.branch || m.commitCount !== 0 || m.target !== target || m.tip !== tip)) {
    throw Error('Integration branch changed; reconcile before continuing')
  }
  return tip
}

// A no-change prerequisite has no PR of its own. Its changed prerequisites
// still need fresh remote proof when admitting downstream work.
export function mergePrerequisites(plan: ReturnType<typeof reviewPlan>, milestones: Milestone[], blockers: string[]) {
  const pending = new Set(blockers)
  const changed: string[] = []
  for (const id of pending) {
    if (milestones.some(m => m.packageId === id && m.noChange)) {
      for (const dep of plan.packages.find(p => p.id === id)!.blockers) pending.add(dep)
    } else changed.push(id)
  }
  return changed
}

// Read once: the digest and parsed tasks must describe exactly the same bytes.
export function readPlanFile(source: Source) {
  if (process.env.GIT_DIR || process.env.GIT_WORK_TREE || process.env.GIT_COMMON_DIR || process.env.GIT_INDEX_FILE) {
    throw Error('Unset Git checkout overrides before reviewing a plan')
  }
  const cwd = realpathSync(source.cwd)
  const file = realpathSync(resolve(cwd, source.path))
  const path = relative(cwd, file)
  if (isAbsolute(path) || path.startsWith(`..${sep}`)) throw Error('Plan outside checkout')
  // Read checkout identity in one Git process per plan.
  const [root, metadata, head, ref, extra] = git(cwd, 'rev-parse', '--show-toplevel',
    '--absolute-git-dir', 'HEAD', '--abbrev-ref', 'HEAD').split('\n')
  if (extra !== undefined || !ref || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(head) ||
      realpathSync(root) !== cwd) throw Error('Expected checkout root with committed HEAD')
  const gitDir = realpathSync(metadata)
  const { dev, ino } = statSync(gitDir, { bigint: true })
  const identity = [cwd, path, gitDir, String(dev), String(ino), ref, head]
  const bytes = readFileSync(file)
  const digest = (content: Buffer | string) => createHash('sha256').update(JSON.stringify(identity)).update(content).digest('hex')
  return { cwd, path, file, head, target: ref, digest, markdown: bytes.toString('utf8'), fingerprint: digest(bytes) }
}

export function reviewPlan(source: Source) {
  const { cwd, path, head, target, markdown, fingerprint } = readPlanFile(source)
  return { cwd, path, fingerprint, head, target, packages: parsePlan(markdown) }
}

// The parent supplies the digest shown to the user, never a freshly inferred approval.
export async function bindPlan(directory: string, source: Source, approvedFingerprint: string) {
  return withRun(directory, commit => commit(run => {
    const { cwd, path, fingerprint, markdown } = readPlanFile(source)
    parsePlan(markdown)
    if (fingerprint !== approvedFingerprint || (run.approval && run.approval.fingerprint !== fingerprint)) {
      throw Error('Plan or checkout changed: reconcile before dispatch')
    }
    if (!run.approval) run.revisions.push({ markdown, fingerprint, retired: [], rounds: [], corrections: [], retries: [] })
    run.approval ??= { cwd, path, fingerprint }
  }))
}
