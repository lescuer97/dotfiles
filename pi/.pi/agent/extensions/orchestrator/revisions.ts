import { randomUUID } from 'node:crypto'
import { renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context'
import { createRegistry } from '@earendil-works/pi-durable'
import { active, readPlanFile, runDoc, type Run, type Source } from './binding.ts'
import { withCoordinator } from './durable.ts'
import { parsePlan } from './plan.ts'

function impact(run: Run, before: string, after: string) {
  const old = parsePlan(before)
  const next = parsePlan(after)
  const packages = new Set<string>()
  const tasks = new Set<string>()
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
  for (const id of new Set([...old, ...next].map(p => p.id))) {
    const a = old.find(p => p.id === id)
    const b = next.find(p => p.id === id)
    if (same(a, b)) continue
    if (run.milestones.some(m => m.packageId === id)) {
      throw Error(id + ' already integrated. Add a linked follow-up package instead.')
    }
    if (run.workspaces.some(w => w.packageId === id) && (!b || a?.blockers.some(dep => !b.blockers.includes(dep)))) {
      throw Error('Cannot remove prerequisites or delete provisioned ' + id)
    }
    packages.add(id)
    for (const t of [...(a?.tasks ?? []), ...(b?.tasks ?? [])]) {
      if (!same(a?.blockers, b?.blockers) || a?.context !== b?.context || !same(a?.tasks.find(x => x.id === t.id), b?.tasks.find(x => x.id === t.id))) tasks.add(t.id)
    }
  }
  let size
  do {
    size = tasks.size
    for (const p of next) for (const t of p.tasks) {
      if (t.blockers.some(dep => tasks.has(dep))) {
        packages.add(p.id)
        tasks.add(t.id)
      }
    }
  } while (size !== tasks.size)
  if (run.attempts.some(active)) throw Error('Pause and wait for specialists to finish before revising')
  return { packages, tasks }
}

export async function revise(directory: string, source: Source, markdown: string): Promise<void> {
  const disk = readPlanFile(source)
  await withCoordinator(directory, createRegistry(), async harness => {
    const root = await harness.root(context)
    const run = await harness.snapshot(runDoc, root.id, context)
    const prior = run?.revisions.at(-1)
    if (!run || !prior || run.approval?.fingerprint !== prior.fingerprint || disk.digest(prior.markdown) !== prior.fingerprint) {
      throw Error('No matching revision for this checkout. Restore the original checkout and approved plan first.')
    }
    if (disk.markdown !== markdown && disk.markdown !== prior.markdown) throw Error('Reconcile external edits first')
    if (markdown === prior.markdown) return
    const { packages, tasks } = impact(run, prior.markdown, markdown)
    const fingerprint = disk.digest(markdown)
    // Keep filesystem effects outside Durable transactions. A crash here leaves
    // an external edit, which cannot dispatch until explicitly reconciled.
    if (readPlanFile(source).fingerprint !== disk.fingerprint) throw Error('Plan changed during revision')
    if (disk.markdown !== markdown) {
      const temp = disk.file + '.' + randomUUID()
      writeFileSync(temp, markdown, { flag: 'wx', mode: statSync(disk.file).mode & 0o777 })
      try { renameSync(temp, disk.file) } catch (error) { unlinkSync(temp); throw error }
    }
    await root.commit(async tx => {
      const state = await tx.doc(runDoc, root.id)
      if (readPlanFile(source).fingerprint !== fingerprint) throw Error('Plan changed before approval')
      const retired = run.attempts.filter(a => a.stage ? packages.has(a.packageId) : tasks.has(a.task))
      const rounds = run.rounds.filter(r => packages.has(r.packageId))
      state.attempts = run.attempts.filter(a => !retired.includes(a))
      for (const tree of state.workspaces) if (packages.has(tree.packageId)) delete tree.pendingSetup
      state.rounds = run.rounds.filter(r => !rounds.includes(r))
      // Preserve audit receipts without applying old guidance to new requirements.
      const corrections = run.corrections.filter(c => tasks.has(c.task) || packages.has(c.task))
      const retries = run.retries.filter(r => tasks.has(r.task) || r.retired.some(a => a.stage && packages.has(a.packageId)))
      state.corrections = run.corrections.filter(c => !corrections.includes(c))
      state.retries = run.retries.filter(r => !retries.includes(r))
      state.revisions.push({ markdown, fingerprint, retired, rounds, corrections, retries })
      state.approval!.fingerprint = fingerprint
      state.paused = true
    }, context)
  })
}
