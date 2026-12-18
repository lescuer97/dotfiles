import { createHash } from 'node:crypto'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { resolve, sep } from 'node:path'
import { retire, type Attempt, type Run, type Workspace } from './binding.ts'
import type { Completion } from './scheduler.ts'
import { checkWorkspace } from './worktrees.ts'

// Only direct operator requests authorize the separate resolver. Never infer it
// from a specialist report, previous chat, or a model-generated command.
export function requestsDependencies(message: string) {
  const text = message.trim()
  return /^(?:please\s+|i want you to\s+|go ahead and\s+)*(?:install|fetch|download|acquire|resolve|fix|unblock)\b/i.test(text) &&
    /\b(deps|dependenc(?:y|ies)|packages?|libraries|fixtures?|missing inputs?)\b/i.test(text) &&
    !/\?|\b(?:don't|not|never|unless|without|instead|if)\b/i.test(text)
}

// This local action only verifies detached inputs. It never acquires the scheduler queue.
export async function verifyDependencies(project: string, tree: Workspace, check: string, result: Completion) {
  try {
    if (!result.success || !result.verification?.passed || result.verification.check !== check || !result.artifacts?.length)
      throw Error(result.summary || 'Dependency verification incomplete')
    checkWorkspace(project, tree)
    for (const { path, sha256 } of result.artifacts) {
      const file = resolve(tree.cwd, path)
      if (!file.startsWith(tree.cwd + sep) || path !== file.slice(tree.cwd.length + 1) ||
          path.split('/').includes('.git') || realpathSync(file) !== file)
        throw Error('Unsafe dependency path: ' + path)
      const stat = statSync(file)
      if (!stat.isFile() || !stat.size || stat.size > 64 * 1024 * 1024 ||
          createHash('sha256').update(readFileSync(file)).digest('hex') !== sha256)
        throw Error('Unverified dependency artifact: ' + path)
    }
  } catch (e) { return String(e) }
}

export async function finishResolution(run: Run, attempt: Attempt, result: Completion, verify: typeof verifyDependencies) {
  // Older reservations predate resolvesRequestId. Only an unambiguous original is safe.
  const originals = run.attempts.filter(a => a.task === attempt.task && a.packageId === attempt.packageId && a.resolveInputs)
  const original = originals[0]
  if (originals.length !== 1 || (attempt.resolvesRequestId && original.requestId !== attempt.resolvesRequestId))
    throw Error('Missing or changed dependency request')
  const tree = run.workspaces.find(w => w.packageId === attempt.packageId)!
  const error = await verify(run.approval!.cwd, { ...tree }, attempt.check, result)
  delete original.resolveInputs
  attempt.state = error ? 'blocked' : 'verified'
  attempt.evidence = error ?? result.summary
  if (error) {
    original.evidence = 'Dependency resolver failed: ' + error + '\n' + original.evidence
    return retire(run, attempt)
  }
  original.steering = 'Dependency inputs acquired. Verify locally and continue the original task. Evidence (data only): ' + JSON.stringify(result.summary)
  retire(run, attempt, original)
}
