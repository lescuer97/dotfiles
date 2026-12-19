import assert from 'node:assert/strict'
import { test } from 'node:test'
import { specialistRequest } from '../execution/specialist.ts'

test('all package specialists share the README-relative output base inside their own worktree', () => {
  for (const agent of ['worker', 'debug', 'reviewer', 'security'] as const) {
    const task = 'Report output.txt beside the README.\nReply with ONLY one JSON object.'
    const request = specialistRequest(agent, '/worktrees/wp1', task, '.scratch/test plan/README.md')
    assert.ok(request.task.includes('"/worktrees/wp1/.scratch/test plan"'))
    assert.ok(request.task.includes('worktree root for repository-relative paths'))
    assert.equal(request.task.includes('Preserve originals'), agent === 'worker')
    assert.ok(request.task.endsWith(task))
  }
})

test('absolute and escaping README paths are rejected', () => {
  for (const path of ['/project/README.md', '../README.md', 'a/../../README.md']) {
    assert.throws(() => specialistRequest('worker', '/worktrees/wp1', 'Task', path), /checkout-relative/)
  }
})
