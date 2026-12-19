import { dirname, isAbsolute, relative, resolve } from 'node:path'
import type { Attempt } from '../plans/binding.ts'

export const validId = (id: unknown): id is string => typeof id === 'string' && /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(id)

export function specialistRequest(agent: Attempt['agent'], cwd: string, task: string, planPath: string) {
  const readme = resolve(cwd, planPath)
  const rel = relative(cwd, readme)
  if (!rel || isAbsolute(planPath) || rel === '..' || rel.startsWith('../')) throw Error('Expected checkout-relative plan path')
  const checkScratch = agent === 'worker' || agent === 'debug'
  task = [
    'Plan location within this worktree: ' + JSON.stringify(rel) + ' (the README itself may be absent).',
    'For outputs explicitly relative to the plan README or beside it, use ' + JSON.stringify(dirname(readme)) +
      ' as the base for implementation, checks and review. Use the worktree root for repository-relative paths.',
    `Keep ${checkScratch ? 'durable deliverables' : 'outputs'} inside this assigned worktree. Never write to the original checkout or follow links outside the worktree. Report ambiguous locations as blocked.`,
    ...(checkScratch ? [
      'For authorized checks only, you may create a fresh, private temporary directory outside the worktree for ephemeral build, test or generated outputs. Set up the check to automatically remove only that scratch directory and its contents when the check exits, even on failure. This does not grant installation rights, expand any other authority, or override host restrictions.',
    ] : []),
    'Never stage, commit, create or change refs, integrate, publish, or accept your own work. The human alone can accept the exact reviewed snapshot.',
    'Inspect current files, prior edits and the exact acceptance check first. Distinguish setup failures from code defects. On a repeated failure, change the diagnostic approach or report the concrete blocker and smallest next action. Follow live coordinator guidance within scope. Return only the requested report.',
    ...(agent === 'debug' ? [
      'Reproduce the acceptance scenario independently. Give expected and observed behavior, the command and exit status, and which check distinguishes a code defect from a missing prerequisite.',
    ] : agent === 'reviewer' ? [
      'Trace the changed behavior through callers and tests. Tie each actionable finding to a requirement, location, concrete failure and smallest correction. Separate coverage gaps from defects.',
    ] : agent === 'worker' ? [
      'Only the coordinator may remove or relocate a proven run-owned file outside the fresh scratch directory. Except for automatic cleanup of that scratch directory, never delete or move files yourself. On retry, look for misplaced previous outputs. Correct the requested location by copying confirmed task-owned content only to a missing destination. Preserve originals, report leftovers and never overwrite a relocation destination. Targeted in-place edits to in-scope code are allowed. Preserve unrelated edits.',
    ] : []),
    task,
  ].join('\n')
  // Pi strips its acceptance-report fence from normal output. The orchestrator
  // owns the verdict and dispatches a separate verifier for every implementation.
  return {
    agent, cwd, task, agentScope: 'user', context: 'fresh', maxOutput: { bytes: 12000, lines: 160 },
    acceptance: { level: 'none', reason: 'Orchestrator JSON report with independent verification and package review' },
  }
}
