import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Source, Workspace } from './binding.ts'
import { trialBus } from './trial-bus.ts'
import { executionController } from './scheduler.ts'

export async function exerciseReview(directory: string, source: Source, tree: Workspace) {
  const { bus, calls } = trialBus()
  const launchFor = (id: string) => calls.find(call => call.runId === id)!
  const c = executionController(bus, directory, source)
  const path = join(tree.cwd, 'preferences.txt')
  const git = (...args: string[]) => execFileSync('git', args, { cwd: tree.cwd, encoding: 'utf8' })
  const review = () => c.review('WP3', ['preferences.txt'], true)
  const event = { terminal: 'observed' as const, success: true, summary: 'finished' }
  const finish = async (runId: string, stage: string, passed = true) => {
    const launch = launchFor(runId)
    assert.ok(launch.task.includes(`Stage: ${stage};`))
    const digest = launch.task.match(/snapshot: ([a-f0-9]{64})/)![1]
    const draft = stage === 'draft' ? { commits: ['Save notification preferences'], paths: [['preferences.txt']], description: 'Remember the notification settings chosen by each user.' } : undefined
    return c.completed({ ...event, runId, review: { digest, passed, complete: true, evidence: `checked ${stage}`, draft } })
  }
  const [worker] = await c.start()
  writeFileSync(path, 'new preferences')
  const [check] = await c.completed({ ...event, runId: worker })
  await assert.rejects(review(), /not idle/)
  await c.completed({ ...event, runId: check, verification: { check: 'Preferences persist', passed: true, evidence: 'fixture' } })
  await assert.rejects(c.review('WP3', [], true), /scope/)
  const [simplify] = await review()
  writeFileSync(path, 'simplified')
  const [doc] = await finish(simplify, 'simplify')
  writeFileSync(path, 'documented preferences')
  const [final] = await finish(doc, 'document')
  const [standards, spec] = await finish(final, 'final')
  for (const id of [standards, spec]) {
    const launch = launchFor(id)
    assert.equal(launch.agent, 'reviewer')
    const dir = launch.task.match(/patch and commits in (.*) \(changes.patch/)![1]
    assert.match(readFileSync(join(dir, 'changes.patch'), 'utf8'), /documented preferences/)
  }
  assert.deepEqual(await finish(standards, 'standards'), [])
  const [security] = await finish(spec, 'spec')
  assert.equal(launchFor(security).agent, 'security')
  await assert.rejects(c.proposal('WP3'), /Wait for package specialists to exit/)
  const [draft] = await finish(security, 'security')
  await finish(draft, 'draft')
  const proposal = await c.proposal('WP3')
  assert.deepEqual(proposal.groups.map(group => group.title), ['Save notification preferences'])
  assert.match(proposal.draft.description, /checked security/)
  assert.equal(git('status', '--porcelain'), '?? preferences.txt\n')
  assert.equal(git('rev-parse', 'HEAD').trim(), tree.base)
  // A binary replacement with a text-like filename still needs independent review.
  writeFileSync(path, Buffer.from([1, 0, 2]))
  await assert.rejects(c.proposal('WP3'))
  const [second] = await c.review('WP3', ['preferences.txt'], false)
  const binaryTask = launchFor(second).task
  assert.match(binaryTask, /Hashes prove identity only/)
  const binaryDir = binaryTask.match(/patch and commits in (.*) \(changes.patch/)![1]
  const { files } = JSON.parse(readFileSync(join(binaryDir, 'snapshot.json'), 'utf8'))
  assert.equal(files.length, 1)
  assert.equal(files[0].path, 'preferences.txt')
  assert.equal(files[0].binary, true)
  assert.equal(files[0].after.size, 3)
  assert.match(files[0].after.sha256, /^[a-f0-9]{64}$/)
  const [recheck] = await finish(second, 'simplify')
  const [standards2, spec2] = await finish(recheck, 'final')
  const count = calls.length
  await c.completed({ ...event, runId: spec2 }) // successful process, missing review evidence
  await finish(standards2, 'standards')
  assert.equal(calls.length, count, 'missing spec review must block security')
  await assert.rejects(c.proposal('WP3'), /No approved/)
  const failed = (await c.inspect()).attempts.find(a => a.runId === spec2)!
  await c.reviewStep(failed.requestId)
  assert.ok((await c.inspect()).paused)
  await assert.rejects(c.reviewStep(failed.requestId))
  const [again] = await c.resume()
  const [security2] = await finish(again, 'spec')
  await finish(security2, 'security', false)
  const step = (await c.inspect()).attempts.find(a => a.runId === security2)!
  await assert.rejects(c.reviewStep(step.requestId, ' '))
  await c.reviewStep(step.requestId, 'Manual inspection')
  const [draft2] = await c.resume()
  await finish(draft2, 'draft')
  assert.match((await c.proposal('WP3')).draft.description, /security: SKIPPED by operator: Manual inspection/)
  const [third] = await review()
  await finish(third, 'simplify', false)
  await assert.rejects(review(), /Three review rounds/)
  await assert.rejects(c.proposal('WP3'), /No approved/)
}
