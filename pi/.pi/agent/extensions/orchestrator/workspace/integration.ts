import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { git, reviewPlan, type Source } from '../plans/binding.ts'

type Plan = ReturnType<typeof reviewPlan>
const marker = (directory: string) => join(directory, 'integration.json')
const name = (directory: string) => 'orchestrator/' + createHash('sha256').update(realpathSync(directory)).digest('hex').slice(0, 16)

export function ownsCheckout(project: string, cwd: string, gitDir: string, branch: string) {
  if (!existsSync(cwd) || realpathSync(cwd) !== cwd) return false
  const [root, admin, common] = git(cwd, 'rev-parse', '--show-toplevel', '--absolute-git-dir', '--path-format=absolute', '--git-common-dir').split('\n')
  return root === cwd && realpathSync(admin) === gitDir &&
    common === git(project, 'rev-parse', '--path-format=absolute', '--git-common-dir') &&
    git(cwd, 'symbolic-ref', '-q', 'HEAD') === 'refs/heads/' + branch
}

export function integration(directory: string, plan: Pick<Plan, "cwd" | "path" | "head">, expectedTip?: string) {
  const root = realpathSync(directory)
  const cwd = join(root, 'worktrees', 'main')
  if (!existsSync(marker(root))) {
    if (existsSync(cwd)) throw Error('Missing integration receipt')
    return
  }
  const receipt = JSON.parse(readFileSync(marker(root), 'utf8'))
  const prefix = name(root)
  const branch = prefix + '/main'
  if (receipt.project !== plan.cwd || receipt.path !== plan.path || receipt.head !== plan.head ||
      !ownsCheckout(plan.cwd, cwd, receipt.gitDir, branch) ||
      (expectedTip && git(cwd, 'rev-parse', 'HEAD') !== expectedTip)) {
    throw Error('Integration workspace changed; reconcile before continuing')
  }
  return { cwd, prefix, branch }
}

// Only called following explicit authorization. Never adopt a leftover checkout.
export function ensureIntegration(directory: string, source: Source): string {
  const plan = reviewPlan(source)
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const existing = integration(directory, plan)
  if (existing) return existing.cwd
  const parent = join(realpathSync(directory), 'worktrees')
  mkdirSync(parent, { recursive: true, mode: 0o700 })
  if (realpathSync(parent) !== parent) throw Error('Unexpected worktree root')
  const cwd = join(parent, 'main')
  git(plan.cwd, 'worktree', 'add', '-b', name(directory) + '/main', cwd, plan.head)
  const gitDir = realpathSync(git(cwd, 'rev-parse', '--absolute-git-dir'))
  writeFileSync(marker(directory), JSON.stringify({ project: plan.cwd, path: plan.path, head: plan.head, gitDir }),
    { flag: 'wx', mode: 0o600 })
  return integration(directory, plan, plan.head)!.cwd
}

export function advanceIntegration(cwd: string, base: string, tip: string) {
  if (!/^refs\/heads\/orchestrator\/[a-f0-9]{16}\/main$/.test(git(cwd, 'symbolic-ref', 'HEAD')))
    throw Error('Only the managed integration branch can advance')
  if (git(cwd, 'rev-parse', 'HEAD') !== base || git(cwd, 'status', '--porcelain', '--untracked-files=normal')) {
    throw Error('Integration checkout moved or has local edits')
  }
  git(cwd, '-c', 'core.hooksPath=/dev/null', 'merge', '--ff-only', '--no-overwrite-ignore', tip)
  if (git(cwd, 'rev-parse', 'HEAD') !== tip) throw Error('Integration did not advance to reviewed tip')
}
