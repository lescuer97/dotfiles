import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { ensureIntegration } from './integration.ts'
import { bindPlan, git, integrationBase, reviewPlan, type Source } from './binding.ts'
import { executionController } from './scheduler.ts'
import { call, object, type ParentBus } from './rpc.ts'
import { checkWorkspace } from './worktrees.ts'
import { reviewPaths } from './review.ts'

// Only the subset of Pi used here. No host runtime imports or command-line subprocess agent.
type Context = {
  cwd: string; hasUI: boolean; isProjectTrusted(): boolean
  sessionManager: { getSessionId(): string }
  ui: { confirm(title: string, message: string): Promise<boolean>; notify(message: string, kind?: 'info' | 'error'): void }
}
type Handler = (args: string, ctx: Context) => Promise<void>
type Host = {
  events: ParentBus
  registerCommand(name: string, command: { description: string; handler: Handler }): void
  on(event: 'session_shutdown', handler: () => Promise<void>): void
}
const hash = (s: string) => createHash('sha256').update(s).digest('hex')
const clean = (s: string) => s.replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '?')
const usage = '/execution inspect [WP1] | provision WP1 | milestone WP1 | start | pause | resume | review WP1 [docs] | draft WP1 | close'

async function open(pi: Host, ctx: Context, source: Source, fingerprint: string) {
  const plan = reviewPlan(source)
  const home = process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent')
  const project = join(home, 'orchestrator', hash(plan.cwd))
  const directory = join(project, hash(plan.path))
  mkdirSync(project, { recursive: true, mode: 0o700 })
  const lease = new DatabaseSync(join(project, 'driver.sqlite'))
  try {
    lease.exec('BEGIN IMMEDIATE')
    await bindPlan(directory, source, fingerprint)
  } catch (error) {
    lease.close()
    throw error
  }
  const stop = new AbortController()
  const bus: ParentBus = { signal: stop.signal, on: (name, fn) => pi.events.on(name, fn), emit: (name, data) => pi.events.emit(name, data) }
  const controller = executionController(bus, directory, source)
  // Reattaching only authorizes inspection, never a new wave of agents.
  try {
    if ((await controller.inspect()).attempts.length) await controller.pause()
  } catch (error) { lease.close(); throw error }
  const notify = (text: string, kind: 'info' | 'error' = 'info') => {
    if (!stop.signal.aborted) ctx.ui.notify(clean(text), kind)
  }
  const inspect = async (pkg?: string) => {
    const state = await controller.inspect()
    const lines = [state.paused ? 'Paused (running agents may finish)' : plan.path]
    for (const p of plan.packages.filter(p => !pkg || p.id === pkg)) {
      const tree = state.workspaces.find(w => w.packageId === p.id)
      lines.push(`${p.id} — ${p.title} · ${tree?.branch ?? 'not provisioned'}`)
      const milestone = state.milestones.find(m => m.packageId === p.id)
      if (milestone) lines.push(`  Integrated: ${milestone.branch} at ${milestone.tip}`)
      if (tree && pkg) lines.push(tree.cwd)
      for (const t of p.tasks) {
        const a = state.attempts.findLast(a => a.task === t.id)
        lines.push(`  ${t.id} ${t.title} · ${a ? `${a.agent}: ${a.state}` : 'pending'}`)
      }
      for (const a of state.attempts.filter(a => a.packageId === p.id)) {
        if (a.stage) lines.push(`  Round ${a.round} · ${a.stage}: ${a.state}`)
        if (pkg || a.state === 'blocked') lines.push(`  ${a.runId ?? a.requestId} ${a.evidence ?? ''}`)
      }
      const review = state.reviews.findLast(r => r.packageId === p.id)
      if (review?.stale) lines.push('  Snapshot changed; review again')
      else if (!milestone && review?.drafted) {
        lines.push(`  /execution draft ${p.id} · /execution milestone ${p.id} (local commit approval)`)
      }
    }
    notify(lines.join('\n'))
  }
  function receive(value: unknown, completion: boolean) {
    const { runId } = object(value)
    if (typeof runId !== 'string' || stop.signal.aborted) return
    void controller.native(runId, completion ? value : undefined).then(async changed => {
      if (changed) await inspect()
    }).catch(error => notify(String(error), 'error'))
  }
  const off = [pi.events.on('subagent:async-complete', e => receive(e, true)), pi.events.on('subagent:process-terminal', e => receive(e, false))]
  async function close() {
    if (stop.signal.aborted) return
    stop.abort()
    off.forEach(unsubscribe => unsubscribe())
    try { await controller.inspect() } finally { lease.close() }
  }
  async function command(args: string) {
    const [action = 'inspect', id, flag, extra] = args.trim() ? args.trim().split(/\s+/) : []
    if (extra || (flag && (action !== 'review' || flag !== 'docs')) || (id && !plan.packages.some(p => p.id === id))) throw Error(usage)
    if (action === 'inspect') return inspect(id)
    if (action === 'pause' && !id) { await controller.pause(); return inspect() }
    if (action === 'draft' && id) {
      const { draft, groups } = await controller.proposal(id)
      return notify(`Draft only · ${draft.branch}\n${groups.map(g => g.title).join('\n')}\n\n${draft.description}`)
    }
    if (reviewPlan(source).fingerprint !== fingerprint) throw Error('Checkout or plan changed; reconcile first')
    if (action === 'milestone' && id) {
      const p = await controller.proposal(id)
      const merge = p.head === p.base ? '' : `\nAlso create a local merge commit with ${p.base}.`
      if (!await ctx.ui.confirm(`Commit and integrate ${id} locally?`, clean(
        `${p.title}\nCreate ${p.branch} from reviewed tree ${p.tree} on ${p.head}.${merge}\nSnapshot ${p.digest}\n${p.paths.join('\n')}\nUses Git plumbing without commit hooks. Original checkout and worktree stay untouched. No push.`))) return
      const tip = await controller.integrate(p)
      notify(`Integrated ${id} at ${tip} on ${p.branch}. Use /execution resume for the next wave.`)
      const status = await controller.inspect()
      const ready = plan.packages.filter(pkg => pkg.blockers.includes(id) && !status.workspaces.some(w => w.packageId === pkg.id) &&
        pkg.blockers.every(dep => status.milestones.some(m => m.packageId === dep)))
      if (ready.length && await ctx.ui.confirm('Provision newly eligible worktrees?', `${ready.map(pkg => pkg.id).join(', ')} from ${tip}. No agent launch.`)) {
        for (const pkg of ready) {
          stop.signal.throwIfAborted()
          await controller.provision(pkg.id, tip)
        }
      }
      return inspect()
    }
    if (action === 'provision' && id) {
      const base = integrationBase(plan, (await controller.inspect()).milestones)
      if (await ctx.ui.confirm(`Create or reuse ${id}?`, clean(`Local Git branch and worktree from ${base}. No agent launch.`))) {
        stop.signal.throwIfAborted()
        ensureIntegration(directory, source)
        await controller.provision(id, base)
        await inspect(id)
      }
      return
    }
    if (!((action === 'review' && id) || (['start', 'resume'].includes(action) && !id))) throw Error(usage)
    const ping = await call(bus, randomUUID(), 'ping', {})
    const caps = object(ping.capabilities)
    if (object(ping.session).sessionId !== ctx.sessionManager.getSessionId() || caps.asyncSpawn !== true || object(caps.processTerminalProof).version !== 1) {
      throw Error('Active pi-subagents session with runner proof required')
    }
    const state = await controller.inspect()
    if (action === 'review' && id) {
      const tree = state.workspaces.find(w => w.packageId === id)
      if (!tree) throw Error('Provision package first')
      checkWorkspace(plan.cwd, tree)
      const { all } = reviewPaths(tree)
      if (!await ctx.ui.confirm(`Review ${id}?`, clean(`Approve these files for snapshots, simplification${flag ? ', API docs' : ''}, checks, independent reviews, security and drafting. Uses configured providers. Other ready work may continue.\n${all.join('\n')}`))) return
      await controller.review(id, all, flag === 'docs')
    } else {
      if (!state.workspaces.length) throw Error('Use /execution provision WP1 first')
      if (action === 'start' && (state.paused || state.attempts.length)) throw Error('Existing run: use /execution resume')
      if (!await ctx.ui.confirm(`${action} execution?`, clean(`Allow agents to edit and run local checks in provisioned worktrees using configured providers. Two slots; no publishing.\n${state.workspaces.map(w => w.cwd).join('\n')}`))) return
      if (action === 'resume') await controller.resume()
      else await controller.start()
    }
    await inspect()
  }
  return { close, command, inspect }
}

export default function orchestrator(pi: Host) {
  if (process.env.PI_SUBAGENT_CHILD === '1') return
  let current: Awaited<ReturnType<typeof open>> | undefined
  let busy = false
  let closed = false
  function guard(handler: Handler): Handler {
    return async (args, ctx) => {
      if (closed || !ctx.hasUI) return
      if (busy || !ctx.isProjectTrusted()) return ctx.ui.notify('Wait for the current command or check project trust.', 'error')
      busy = true
      try { await handler(args.trim(), ctx) }
      catch (error) { ctx.ui.notify(clean(String(error)), 'error') }
      finally { busy = false }
    }
  }
  pi.registerCommand('execute', { description: 'Preview and bind a plan: /execute <README.md> [integration-branch]', handler: guard(async (args, ctx) => {
    if (current) throw Error('Use /execution or close the current run first')
    const [path, integrationBranch, extra] = args.split(/\s+/)
    if (!path || extra) throw Error('Usage: /execute <README.md> [integration-branch]')
    const source = { cwd: git(ctx.cwd, 'rev-parse', '--show-toplevel'), path: resolve(ctx.cwd, path), integrationBranch }
    const plan = reviewPlan(source)
    const lines = [plan.cwd, plan.path, `${plan.target} at ${plan.head}`, ...plan.packages.flatMap(p => [
      `${p.id} ${p.title}${p.blockers.length ? ` after ${p.blockers.join(', ')}` : ''}`,
      ...p.tasks.map(t => `  ${t.id} ${t.title} · ${t.doneWhen}`),
    ])]
    if (!await ctx.ui.confirm('Bind this plan? Shared notes and package descriptions go to specialists as context only. No agents or worktrees yet.', clean(lines.join('\n'))) || closed) return
    current = await open(pi, ctx, source, plan.fingerprint)
    if (closed) return current.close()
    ctx.ui.notify(usage, 'info')
    await current.inspect()
  }) })
  pi.registerCommand('execution', { description: usage, handler: guard(async (args, ctx) => {
    if (!current) throw Error('First use /execute <README.md>')
    if (args === 'close') {
      await current.close()
      current = undefined
      ctx.ui.notify('Detached; existing agents are not stopped.', 'info')
    } else await current.command(args)
  }) })
  pi.on('session_shutdown', async () => { closed = true; await current?.close(); current = undefined })
}
