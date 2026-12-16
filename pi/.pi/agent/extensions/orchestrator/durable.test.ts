import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context'
import { createRegistry, defineExtension, defineTask, type TaskId } from '@earendil-works/pi-durable'
import { withCoordinator } from './durable.ts'

const registry = createRegistry()
const probe = defineTask<null, { phase: 'first' } | { phase: 'second' }, string>({
  name: 'orchestrator.probe', version: 1,
  initial: () => ({ phase: 'first' }),
  phases: {
    first: async (_, runtime, ctx) => {
      assert.equal(process.argv[2], 'interrupt', 'completed phase replayed after recovery')
      console.log('first')
      await runtime.commit(() => ({ status: 'running', checkpoint: { phase: 'second' } }), ctx)
    },
    second: async (_, runtime, ctx) => {
      if (process.argv[2] === 'interrupt') process.exit(77) // no harness.close()
      await runtime.commit(() => ({ status: 'terminal', outcome: { status: 'completed', result: 'finished' } }), ctx)
    },
  },
  abort: (_, runtime, ctx) => runtime.commit(() => ({ status: 'terminal', outcome: { status: 'aborted' } }), ctx),
})
registry.install(defineExtension({ name: 'probe', tasks: [probe] }))

function child(mode: string, dir: string) {
  return spawnSync(process.execPath, [fileURLToPath(import.meta.url), mode, dir], {
    encoding: 'utf8', timeout: 15000, env: { ...process.env, NODE_TEST_CONTEXT: undefined },
  })
}

if (process.argv[2] === 'interrupt') {
  await withCoordinator(process.argv[3], registry, async harness => {
    const root = await harness.root(context)
    const id = await root.commit(tx => tx.createTask(probe, null, { ownership: { kind: 'conversation' } }), context)
    console.log(JSON.stringify(id))
    await harness.waitForTask(id, context)
  })
} else if (process.argv[2] === 'compete') {
  await assert.rejects(withCoordinator(process.argv[3], registry, async () => {}), /Coordinator already running/)
} else {
  test('resume the second phase after process loss and exclude competing coordinators', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'pi-durable-test-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const interrupted = child('interrupt', dir)
    assert.equal(interrupted.status, 77, interrupted.stderr)
    const [rawId, marker] = interrupted.stdout.trim().split('\n')
    assert.equal(marker, 'first')
    const id: TaskId<string> = JSON.parse(rawId)
    await withCoordinator(dir, registry, async harness => {
      const competing = child('compete', dir)
      assert.equal(competing.status, 0, competing.stderr)
      const task = await harness.getTask(id, context)
      assert.deepEqual(task?.state.checkpoint, { phase: 'second' })
      harness.resume()
      const result = await harness.waitForTask(id, context)
      assert.deepEqual(result.state.outcome, { status: 'completed', result: 'finished' })
    })
  })
}
