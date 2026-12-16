import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context'
import { createRegistry, defineDoc, type TaskId } from '@earendil-works/pi-durable'
import { withCoordinator } from './durable.ts'
import { parsePlan } from './plan.ts'

export type Source = { cwd: string; path: string; integrationBranch?: string }
export type Workspace = { packageId: string; cwd: string; branch: string; base: string; gitDir: string }

export type Stage = 'simplify' | 'document' | 'final' | 'standards' | 'spec' | 'security' | 'draft'
export type Round = {
  packageId: string; number: number; paths: string[]; documentApi: boolean
  snapshot?: { dir: string; digest: string }
  draft?: { commits: string[]; description: string }
  stale?: boolean
}

export type Attempt = {
  requestId: string; runId?: string; packageId: string; task: string; agent: 'worker' | 'debug' | 'reviewer' | 'security' | 'scout'
  stage?: Stage; round?: number; digest?: string
  check: string; state: 'reserved' | 'running' | 'uncertain' | 'implemented' | 'verified' | 'blocked'
  evidence?: string
  report?: import('./native.ts').Report
}

export const active = (a: Attempt) => ['reserved', 'running', 'uncertain'].includes(a.state)

export type Milestone = { packageId: string; branch: string; tip: string; target: string }

export type Run = {
  milestones?: Milestone[]
  paused?: boolean
  attempts?: Attempt[]
  rounds?: Round[]
  approval: { cwd: string; path: string; fingerprint: string } | null
  reservations: { task: string; id: TaskId<string>; requestId: string; retired?: boolean }[]
  workspaces?: Workspace[]
}

export const runDoc = defineDoc<Run>({
  kind: 'orchestrator.plan', version: 1, scope: 'conversation', history: 'latest', fork: 'initial',
  initial: () => ({ approval: null, reservations: [] }), checkpointWhen: () => true,
})

export function git(cwd: string, ...args: string[]) {
  return execFileSync('git', ['--no-replace-objects', ...args], { cwd, encoding: 'utf8', stdio: 'pipe' }).trimEnd()
}

export function baseOf({ cwd, target }: ReturnType<typeof reviewPlan>) {
  const ref = target === 'HEAD' ? target : `refs/heads/${target}`
  return git(cwd, 'rev-parse', '--verify', `${ref}^{commit}`)
}

export function integrationBase(plan: ReturnType<typeof reviewPlan>, milestones?: Milestone[]) {
  const target = baseOf(plan)
  const last = milestones?.at(-1)
  if (!last) return target
  if (last.target !== target || git(plan.cwd, 'rev-parse', '--verify', `refs/heads/${last.branch}`) !== last.tip) {
    throw Error('Integration branch changed; reconcile before continuing')
  }
  return last.tip
}

// Read once: the digest and parsed tasks must describe exactly the same bytes.
export function reviewPlan(source: Source) {
  if (process.env.GIT_DIR || process.env.GIT_WORK_TREE || process.env.GIT_COMMON_DIR || process.env.GIT_INDEX_FILE) {
    throw Error('Unset Git checkout overrides before reviewing a plan')
  }
  const cwd = realpathSync(source.cwd)
  const file = realpathSync(resolve(cwd, source.path))
  const path = relative(cwd, file)
  if (isAbsolute(path) || path.startsWith(`..${sep}`)) throw Error('Plan outside checkout')
  const rev = (...args: string[]) => git(cwd, 'rev-parse', ...args)
  if (realpathSync(rev('--show-toplevel')) !== cwd) throw Error('Expected checkout root')
  const gitDir = realpathSync(rev('--absolute-git-dir'))
  const { dev, ino } = statSync(gitDir, { bigint: true })
  const head = rev('--verify', 'HEAD')
  const ref = rev('--abbrev-ref', 'HEAD')
  const target = source.integrationBranch ?? ref
  if (target !== 'HEAD') git(cwd, 'check-ref-format', `refs/heads/${target}`)
  const identity = [cwd, path, gitDir, String(dev), String(ino), ref, head]
  if (target !== ref) identity.push(target)
  const bytes = readFileSync(file)
  const fingerprint = createHash('sha256')
    .update(JSON.stringify(identity)).update(bytes).digest('hex')
  return { cwd, path, fingerprint, head, target, packages: parsePlan(bytes.toString('utf8')) }
}

// The parent supplies the digest shown to the user, never a freshly inferred approval.
export async function bindPlan(directory: string, source: Source, approvedFingerprint: string) {
  return withCoordinator(directory, createRegistry(), async harness => {
    const root = await harness.root(context)
    return root.commit(async tx => {
      const run = await tx.doc(runDoc, root.id)
      const { cwd, path, fingerprint } = reviewPlan(source)
      if (fingerprint !== approvedFingerprint || (run.approval && run.approval.fingerprint !== fingerprint)) {
        throw Error('Plan or checkout changed: reconcile before dispatch')
      }
      run.approval ??= { cwd, path, fingerprint }
      return run.reservations.map(item => ({ ...item }))
    }, context)
  })
}
