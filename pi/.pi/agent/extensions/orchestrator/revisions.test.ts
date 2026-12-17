import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { testCheckout } from './test-fixture.ts'
import { join } from 'node:path'
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context'
import { createRegistry } from '@earendil-works/pi-durable'
import { bindPlan, reviewPlan, runDoc } from './binding.ts'
import { withCoordinator } from './durable.ts'
import { editPlan } from './edit.ts'
import { usedRunId } from './scheduler.ts'
import { revise } from './revisions.ts'

test('plan revision protects external edits and keeps unrelated evidence', async t => {
  const { temp, cwd } = testCheckout(t)
  const directory = join(temp, 'run')
  const path = join(cwd, 'plan.md')
  const source = { cwd, path }
  const plan = '## WP1 — Test\n- [ ] T1 — First\n  - Done when: visible\n- [ ] T2 — Second\n  - Done when: saved'
  writeFileSync(path, plan)
  await bindPlan(directory, source, reviewPlan(source).fingerprint)
  await withCoordinator(directory, createRegistry(), async harness => {
    const root = await harness.root(context)
    await root.commit(async tx => {
      const state = await tx.doc(runDoc, root.id)
      state.attempts = ['T1', 'T2'].map(task => ({ task, requestId: task, packageId: 'WP1', agent: 'debug', check: 'ok', state: 'verified' }))
      state.corrections = [{packageId:'WP1',task:'T1',human:false,instruction:'stale',rounds:[],
        retired:[{...state.attempts[0],runId:'old-correction'}]}]
      state.retries = state.attempts.map(a => ({ task:a.task,retired:[{...a,runId:'retry-'+a.task}] }))
    }, context)
  })
  const changed = plan.replace('visible', 'hidden')
  await revise(directory, source, changed)
  assert.equal(readFileSync(path, 'utf8'), changed)
  await withCoordinator(directory, createRegistry(), async harness => {
    const root = await harness.root(context)
    const run = await harness.snapshot(runDoc, root.id, context)
    assert.equal(run?.attempts?.[0].task, 'T2')
    assert.equal(run?.revisions?.at(-1)?.retired[0].task, 'T1')
    assert.equal(run?.paused, true)
    assert.deepEqual(run?.corrections, [])
    assert.deepEqual(run?.retries?.map(r => r.task), ['T2'])
    assert.ok(usedRunId(run!, 'old-correction'))
    assert.ok(usedRunId(run!, 'retry-T1'))
  })
  await assert.rejects(editPlan(directory, source, {
    input: async () => undefined,
    editor: async () => { writeFileSync(path, plan + '\n'); return plan },
  }, 'edit'), /changed during editing/)
  await assert.rejects(revise(directory, source, plan), /Reconcile external edits first/)
  await revise(directory, source, plan + '\n')
  await bindPlan(directory, source, reviewPlan(source).fingerprint)
  const answers = ['Fix labels', 'Labels are readable']
  await editPlan(directory, source, {
    input: async () => answers.shift(), editor: async (_, text) => text,
  }, 'followup', 'WP1')
  const linked = reviewPlan(source).packages[1]
  assert.equal(linked.id, 'WP2')
  assert.equal(linked.tasks[0].id, 'T3')
  assert.deepEqual(linked.tasks[0].blockers, ['T1', 'T2'])
  await withCoordinator(directory, createRegistry(), async harness => {
    const root = await harness.root(context)
    await root.commit(async tx => {
      const state = await tx.doc(runDoc, root.id)
      state.rounds = [{ packageId: 'WP1', number: 1, paths: ['src.ts'], documentApi: false,
        draft: { commits: ['original'], paths: [['src.ts']], description: 'original' } }]
    }, context)
  })
  const comments = ['src.ts · 22 Fix heading', 'src.ts · 34 Add labels']
  await editPlan(directory, source, {
    input: async () => undefined, editor: async (_, text) => text,
  }, 'feedback', 'WP1', comments)
  const task = reviewPlan(source).packages[0].tasks.at(-1)!
  assert.equal(task.id, 'T4')
  assert.deepEqual(task.blockers, ['T1', 'T2'])
  assert.ok(comments.every(note => task.title.includes(note)))
  await withCoordinator(directory, createRegistry(), async harness => {
    const root = await harness.root(context)
    const run = await harness.snapshot(runDoc, root.id, context)
    assert.equal(run?.rounds?.length, 0)
    assert.equal(run?.revisions?.at(-1)?.rounds[0].draft?.description, 'original')
  })
})

test('draft edits save on submit, protect concurrent changes and start no run', async t => {
  const { editDraft } = await import('./edit.ts')
  const { existsSync } = await import('node:fs')
  const { temp, cwd } = testCheckout(t)
  const directory = join(temp, 'state')
  const path = join(cwd, 'README.md')
  const original = '## WP1 — Example\n- [ ] T1 — First\n  - Done when: visible\n'
  writeFileSync(path, original)
  const ui = { input: async () => '', editor: async (): Promise<string | undefined> => undefined }
  const edit = () => editDraft(directory, {cwd, path}, ui, false)
  await edit()
  assert.equal(readFileSync(path, 'utf8'), original)
  ui.editor = async () => original.replace('First', 'Second')
  await edit()
  assert.match(readFileSync(path, 'utf8'), /Second/)
  ui.editor = async () => { writeFileSync(path, 'external'); return original }
  await assert.rejects(edit(), /Draft changed/)
  assert.equal(readFileSync(path, 'utf8'), 'external')
  assert.equal(existsSync(directory), false)
})
