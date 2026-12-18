import { sidebarBus } from './broker.ts'
import { createHash } from 'node:crypto'
import { retire } from './retire.ts'
import { githubAccess, type GitHubAccess } from './github-access.ts'
import { accepted, publish } from './pull-requests.ts'
import { finalBranch } from './final-branch.ts'
import { dashboard } from './dashboard.ts'
import { truncateToWidth } from '@earendil-works/pi-tui'
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { reviewPlan, type Source } from './binding.ts'
import type { Row } from './board.ts'
import { finishLocal } from './cleanup.ts'
import { approve, approved, revoke } from './approval.ts'
import { finalRows } from './delivery.ts'
import { background } from './refresh.ts'
import { importPlan } from './import-plan.ts'
import { createPlan } from './create.ts'
import { connect } from './driver.ts'
import { editDraft, editPlan } from './edit.ts'
import { configure, slotLimit } from './environment.ts'
import { clean, type Context, type Host } from './host.ts'
import { chatSkills } from './chat-skills.ts'
import { ask } from './chat.ts'
import { conversationPane, perform, show, type Preferences, type Run } from './panel.ts'
import { Pool } from './pool.ts'
import { projectAt } from './project.ts'
import { object } from './rpc.ts'
import { open } from './run.ts'

function conversation(ctx: Context) {
  return ctx.sessionManager
    .getBranch()
    .flatMap((entry) => {
      const { role, content } = object(object(entry).message)
      if (role !== 'user' && role !== 'assistant') return []
      const text = Array.isArray(content)
        ? content
            .map((item) => object(item).text)
            .filter(Boolean)
            .join('\n')
        : content
      return typeof text === 'string' && text ? [role + ' · ' + clean(text)] : []
    })
    .join('\n\n')
}

function coordinator(pi: Host, host: Context) {
  const shell = dashboard(host)
  const { ctx } = shell
  const project = projectAt(ctx.cwd)
  let slots = 1
  try {
    slots = slotLimit(project.root, project.home)
  } catch (e) {
    ctx.ui.notify(clean(String(e)), 'error')
  }
  const pool = new Pool(slots)
  const runs = new Map<string, Run>()
  const attaching = new Map<string, Promise<Run>>()
  const errors = new Map<string, string>()
  const draftAt = (key: string) => project.discover().find(s => project.location(s) === key)
  let invalidRegistration = false
  function registrations() {
    invalidRegistration = false
    return project.registered(() => { invalidRegistration = true })
  }
  function dispatchAllowed() {
    const previous = registrations()
    if (invalidRegistration || errors.size) throw Error('Restore or reconcile interrupted plans before dispatch')
    return previous
  }
  const settings = join(project.directory, 'sidebar.json')
  const prefs: Preferences = existsSync(settings) ? JSON.parse(readFileSync(settings, 'utf8')) : {}
  let refresh: (() => void) | undefined
  let closed = false
  let mutating = false
  let observerDone: Promise<void> | undefined
  const observerChats = new Map<string, Promise<void>>()
  let conversationKey: string | undefined
  // Advisory chat writes only its own conversation. Esc and independent
  // controls need not wait for the model. Serialize same-plan submissions.
  ctx.ui.waitForChat = async input => {
    mutating = false
    try {
      const text = await input
      if (conversationKey && text?.trim()) await observerChats.get(conversationKey)
      return text
    } finally {
      mutating = true
      await observerDone
    }
  }
  let generation = 0
  function forget(key: string) {
    pool.forget(key)
    runs.delete(key)
    errors.delete(key)
    status()
  }
  const sidebar = sidebarBus({
    menu, remote, action: dispatch,
    snapshot: () => reader.snapshot(runs),
    version: () => driver.owner ? reader.version().then(v => generation + ':' + v) : driver.request('', 'version'),
    changed() { generation++; refresh?.() },
  }, {
    restore, attach, transition, askDraft, revoke,
    chatSkills: () => chatSkills(pi).map(({ name, description }) => ({ name, description })),
    configure: () => configure(project.root, ctx.ui),
    create: (brief: string) => createPlan(project.root, brief, ctx.ui),
    import: () => importPlan(project.root, ctx.ui),
    editDraft: (key: string, source: Source, propose: boolean) => editDraft(key, source, ctx.ui, propose),
    reconcile: (key: string, source: Source) => editPlan(key, source, ctx.ui, 'reconcile'),
    async retire(key: string, source: Source, deleting: boolean, markdown: string) {
      const result = await retire(key, source, pi.events, runs.get(key), deleting, markdown,
        () => !closed && driver.owner && ctx.isProjectTrusted() && project.location(source) === key)
      forget(key)
      return result
    },
    async publish(key: string, name: string): Promise<string | undefined> {
      const run = runs.get(key)
      const source = run?.source ?? draftAt(key)
      if (!source) throw Error('Plan unavailable')
      const delivery = run ? { packages: (await run.execution.inspect()).milestones } : accepted(key)
      if (!delivery || (!run && !existsSync(join(key, 'archived.json')))) throw Error('Delivery unavailable')
      const title = readFileSync(source.path, 'utf8').split('\n')[0].replace(/^# +/, '') || basename(source.path)
      const displayed = access.get(source.cwd)
      return publish(source.cwd, key, delivery, name, title, async cwd => {
        const latest = await sidebar.github.probe(cwd, true)
        if (!displayed || JSON.stringify(latest) !== JSON.stringify(displayed)) throw Error('GitHub destination changed. Refresh first.')
        return latest
      })
    },
    async finish(key: string, mode: 'accept' | 'reject') {
      const current = runs.get(key)
      if (!current) throw Error('Plan unavailable')
      const outcome = await finishLocal(current.source, key, await current.execution.inspect(), ctx.ui, mode)
      if (outcome) {
        renameSync(join(key, 'source.json'), join(key, 'archived.json'))
        await current.close()
        forget(key)
      }
      return outcome
    },
  }, () => !closed && ctx.isProjectTrusted(), project.directory, githubAccess)
  const { commands, changed } = sidebar
  ctx.ui.chatSkills = commands.chatSkills
  const status = () =>
    ctx.ui.setStatus(
      'orchestrator',
      (driver.owner ? runs.size + (runs.size === 1 ? ' coordinator' : ' coordinators') : 'Observer') + ' · Ctrl+Shift+O',
    )
  async function remote(path: string, action: string, text?: string): Promise<string> {
    if (action === 'version') return generation + ':' + await reader.version()
    if (action === 'snapshot') return JSON.stringify(await localRows())
    const run = runs.get(path)
    if (mutating) throw Error('Coordinator busy')
    if (action === 'chat' && text) {
      const reply = run ? run.chat.send(text, undefined, true).then(answer => answer || '') : commands.askDraft(path, text)
      observerChats.set(path, reply.then(() => {}, () => {}))
      try { return await reply }
      finally { observerChats.delete(path); changed() }
    }
    let finish!: () => void
    observerDone = new Promise(resolve => { finish = resolve })
    try {
      if (!run) throw Error('Plan unavailable')
      if (action === 'pause') {
        await run.execution.pause()
        return 'Paused'
      }
      if (action.startsWith('steer ') && text) return await run.worker.steer(action.slice(6), text)
      throw Error('Use the coordinator window for this action')
    } finally {
      observerDone = undefined
      finish()
      changed()
    }
  }
  const driver = connect(project.directory, sidebar.remote)
  async function attach(source: Source, fingerprint = reviewPlan(source).fingerprint) {
    const key = project.location(source)
    if (!driver.owner) throw Error('Coordinator unavailable')
    const existing = runs.get(key)
    if (existing) return existing
    if (attaching.has(key)) throw Error('Coordinator already opening')
    const opening = open(pi, ctx, source, key, pool, fingerprint, changed, () => !closed && driver.owner)
    attaching.set(key, opening)
    try {
      const run = await opening
      if (closed) {
        await run.close()
        throw Error('Session closed')
      }
      runs.set(key, run)
      errors.delete(key)
      status()
      return run
    } finally {
      attaching.delete(key)
    }
  }
  async function restore(): Promise<void> {
    if (driver.owner)
      for (const source of registrations()) {
        try {
          await commands.attach(source)
        } catch (e) {
          errors.set(project.location(source), String(e))
        }
      }
    status()
  }
  async function transition(source: Source, event: 'approve' | 'launch', expected: string): Promise<void> {
    const approvalOnly = event === 'approve'
    const key = project.location(source)
    if (existsSync(join(key, 'archived.json')))
      throw Error('This plan is archived. Use a new README for another run.')
    const previous = approvalOnly ? registrations() : dispatchAllowed()
    if (previous.some(r => project.location(r) === key)) throw Error('Already registered. Refresh plans.')
    const plan = reviewPlan(source)
    if (plan.fingerprint !== expected) throw Error('Plan or checkout changed. Review again.')
    if (approvalOnly) {
      approve(key, source, plan.fingerprint)
      prefs.selected = key + ':README'
      prefs.folded = prefs.folded?.filter((id) => id !== 'section:ready')
      return
    }
    if (!approved(key, source)) throw Error('Approval changed. Review again.')
    if (runs.has(key)) throw Error('Already attached')
    const run = await commands.attach(source, plan.fingerprint)
    try {
      project.save(source)
      revoke(key)
    } catch (e) {
      await run.close()
      runs.delete(key)
      throw e
    }
    prefs.selected = key + ':README'
    prefs.folded = prefs.folded?.filter((id) => id !== 'section:running')
    await run.execution.start()
  }

  const access = new Map<string, GitHubAccess>()
  const checking = new Set<string>()
  const checkouts = new Set([project.root])
  function checkGitHub(cwd: string, fresh = false) {
    if (checking.has(cwd)) return
    checking.add(cwd)
    void sidebar.github.probe(cwd, fresh).then(next => {
      if (closed || JSON.stringify(access.get(cwd)) === JSON.stringify(next)) return
      if (next) access.set(cwd, next)
      else access.delete(cwd)
      changed()
    }).catch(error => {
      if (!closed) ctx.ui.notify(clean(String(error)), 'error')
    }).finally(() => checking.delete(cwd))
  }
  const reader = background(project, pool)
  let version: string | undefined
  async function localRows(): Promise<{ rows: Row[]; version: string }> {
    const before = generation
    const result = await reader.scan(runs, errors, access, sidebar.snapshot, sidebar.findings())
    for (const cwd of result.checkouts) checkouts.add(cwd)
    return { rows: result.rows, version: before + ':' + result.version }
  }
  async function menu() {
    const rows: Row[] = [
      {
        id: 'refresh',
        label: 'Refresh · ' + basename(project.root),
        action: 'refresh',
        details: [
          project.root,
          driver.owner
            ? 'Coordinator · ' + pool.limit + ' specialist slots'
            : 'Observer · select a plan to inspect or message it',
          'Navigate with arrows. Press Enter to open. Use fullscreen Pi for mouse input.',
        ],
      },
    ]
    function action(id: string, label: string, hint: string, level = 0) {
      rows.push({ id, action: id, label, details: [hint], level })
    }
    if (driver.owner) {
      rows.push({
        id: 'section:new', label: 'NEW PLAN', tone: 'accent',
        details: ['Create or import a draft. Review and approve it before starting.'],
      })
      action('new', '+ New orchestration', 'Start from a brief, answer planning questions and review the README.', 1)
      action('promote', '+ From this conversation', 'Review the current conversation before sending it to the planner.', 1)
      action('import', '+ Import existing README', 'Copy a plan from this project into .scratch for review.', 1)
      version = undefined
      const local = await localRows()
      version = local.version
      rows.push(...local.rows)
      action('configure', 'Project environment', join(project.root, '.pi/environment.toml'))
      action('visibility', prefs.hidden ? 'Enable auto-open' : 'Disable auto-open',
        'Show this sidebar on startup when the project has active plans.')
    } else {
      action('takeover', 'Take over if disconnected', 'Only available after the coordinator releases its lock.')
      try {
        const observed: Awaited<ReturnType<typeof localRows>> = JSON.parse(await driver.request('', 'snapshot'))
        version = observed.version
        for (const row of observed.rows) {
          if (row.action && !['pause', 'chat'].includes(row.action) && !row.action.startsWith('steer ')) {
            row.action = undefined
            row.details.unshift('Action available in coordinator window')
          }
          rows.push(row)
        }
      } catch (e) {
        version = undefined
        rows[1].details.unshift(String(e))
      }
    }
    return rows
  }
  function askDraft(key: string, text: string) {
    const source = draftAt(key)
    if (!source || existsSync(join(key, 'archived.json'))) throw Error('Draft unavailable')
    return ask(key, source.cwd, reviewPlan(source), text, undefined, undefined, chatSkills(pi))
  }
  async function dispatch(action: string, key: string): Promise<void | boolean> {
    if (action === 'takeover') return !driver.owner
    if (action === 'refresh' || action === 'probe') {
      if (driver.owner) for (const cwd of checkouts) checkGitHub(cwd, action === 'refresh')
      return
    }
    if (mutating || observerDone || (observerChats.has(key) && action !== 'pause' && !action.startsWith('steer '))) {
      ctx.ui.notify('Wait for the other window')
      return
    }
    conversationKey = action.startsWith('steer ') ? undefined : key
    mutating = true
    try {
      if (!driver.owner) {
        if (action === 'pause') await driver.request(key, action)
        else await conversationPane(ctx, key, action, text => driver.request(key, action, text))
        return
      }
      if (action === 'visibility') {
        prefs.hidden = !prefs.hidden
        return
      }
      if (action === 'configure') {
        await commands.configure()
        return
      }
      if (action === 'new' || action === 'promote' || action === 'import') {
        const path =
          action === 'import'
            ? await commands.import()
            : await commands.create(action === 'new' ? '' : conversation(ctx))
        if (path) {
          prefs.selected = project.location({ cwd: project.root, path }) + ':README'
          prefs.folded = prefs.folded?.filter((id) => id !== 'section:review')
        }
        return
      }
      if (action.startsWith('pr ')) {
        const result = await commands.publish(key, action.slice(3))
        if (result) await ctx.ui.select(clean(result), ['Back to plans'])
        return
      }
      const [operation, revision] = action.split(' ')
      const registered = ['editDraft', 'proposeDraft', 'reattach', 'revoke', 'reconcile', 'delete', 'replace'].includes(operation)
        ? registrations().find((r) => project.location(r) === key)
        : undefined
      if (operation === 'delete' || operation === 'replace') {
        const run = runs.get(key)
        const source = run?.source ?? registered ?? draftAt(key)
        if (!source || project.location(source) !== key) throw Error('Plan changed. Refresh first.')
        const markdown = readFileSync(source.path, 'utf8')
        if (createHash('sha256').update(markdown).digest('hex') !== revision) throw Error('README changed. Review again.')
        const deleting = operation === 'delete'
        if (deleting || !existsSync(join(key, 'archived.json'))) {
          const started = !!run || !!registered || existsSync(join(key, 'session.sqlite'))
          const title = !deleting ? 'Cancel old run and use this README?' : started ? 'Cancel and delete this plan?' : 'Delete this draft?'
          const effect = deleting ? 'Remove the plan and move its README to a hidden recovery file.' :
            'Keep this README and return it to Plan Review without previous approvals.'
          if (!await ctx.ui.confirm(title, clean([source.path, effect,
            ...(started ? ['Stop agents and remove clean worktrees. Unfinished edits and published work are preserved.'] : []),
          ].join('\n')))) return
          if (closed || project.location(source) !== key) throw Error('Coordinator changed. Refresh first.')
        }
        const result = await commands.retire(key, source, deleting, markdown)
        prefs.selected = result.backup ? 'section:review' : project.location(source) + ':README'
        prefs.folded = prefs.folded?.filter(id => id !== 'section:review')
        ctx.ui.notify(clean([result.backup ? 'Plan removed. Recovery file ' + result.backup : 'README ready for fresh review.',
          ...result.kept.map(path => 'Preserved ' + path)].join('\n')))
        return
      }
      if (action === 'editDraft' || action === 'proposeDraft') {
        const source = draftAt(key)
        if (!source || registered) throw Error('Draft changed. Refresh the sidebar.')
        await commands.editDraft(key, source, action === 'proposeDraft')
        prefs.selected = key + ':README'
        return
      }
      if (action === 'reattach' || (action === 'reconcile' && !runs.has(key))) {
        if (!registered) throw Error('Missing registration. Restore the original checkout and run first.')
        if (action === 'reconcile') await commands.reconcile(key, registered)
        await commands.attach(registered)
        return
      }
      if (action === 'revoke') {
        if (registered) throw Error('This plan has started.')
        await commands.revoke(key)
        prefs.selected = key + ':README'
        prefs.folded = prefs.folded?.filter((id) => id !== 'section:review')
        return
      }
      if (operation === 'launch' || operation === 'approve') {
        const source = draftAt(key)
        if (source) await commands.transition(source, operation, revision)
        return
      }
      const current = runs.get(key)
      if (!current && action === 'chat') return await conversationPane(ctx, key, action, text => commands.askDraft(key, text))
      if (!current) throw Error('Plan unavailable')
      if (/^(start|resume|review|milestone)/.test(action)) dispatchAllowed()
      if (action === 'delivery') {
        const { plan, source, execution } = current
        const state = await execution.inspect()
        const tip = state.milestones.at(-1)?.tip
        if (!tip || !plan.packages.every(p => state.milestones.some(m => m.packageId === p.id)))
          throw Error('Approve all packages first')
        const noChange = state.milestones.every(m => m.noChange)
        const choice = await show(ctx, finalRows(plan, tip, key, noChange), {})
        if (!choice) return
        if (reviewPlan(source).fingerprint !== plan.fingerprint) throw Error('Plan changed. Review delivery again.')
        if (choice === 'changes') {
          const packages = plan.packages.map(p => p.id + ' · ' + p.title)
          const selected = packages.length === 1 ? packages[0] : await ctx.ui.select('Follow up which package?', packages)
          if (!selected) return
          await perform(ctx, current, 'followup ' + selected.split(' ')[0])
          if (current.plan.fingerprint !== plan.fingerprint) {
            prefs.selected = key + ':README'
            prefs.folded = prefs.folded?.filter(id => id !== 'section:paused')
            ctx.ui.notify('Follow-up ready. Choose Resume to start it.')
          }
          return
        }
        if (choice !== 'accept' && choice !== 'reject') return
        const finished = await commands.finish(key, choice)
        if (!finished) return
        const outcome = choice === 'accept' ? noChange ? 'Accepted without changes' : 'Created ' + finalBranch(plan.fingerprint) : 'Rejected'
        ctx.ui.notify(clean([outcome + '. Plan archived. Original checkout unchanged.',
          ...finished.kept.map(path => 'Preserved worktree with ignored files · ' + path)].join('\n')))
        prefs.selected = key + ':README'
        prefs.folded = prefs.folded?.filter(id => id !== 'section:archived')
        return
      }
      await perform(ctx, current, action)
    } catch (e) {
      await ctx.ui.select(clean(String(e)), ['Back to plans'])
    } finally {
      mutating = false
      changed()
    }
  }
  async function panel(initial: Row[]) {
    function probe(action: 'probe' | 'refresh') {
      void sidebar.action(action, '').catch(error => {
        if (!closed) ctx.ui.notify(clean(String(error)), 'error')
      })
    }
    let timer: ReturnType<typeof setInterval> | undefined
    for (let rows = initial; !closed; rows = await sidebar.menu()) {
      const action = await show(ctx, rows, prefs, fn => {
        refresh = fn
        clearInterval(timer)
        if (!fn) return
        let polling = false
        timer = setInterval(async () => {
          if (polling) return
          polling = true
          try {
            const next = await sidebar.version()
            if (refresh === fn && !closed && version !== next) fn(true)
          } catch { /* Retry after an atomic save or transient filesystem error. */ }
          finally { polling = false }
        }, 1000)
        probe('probe')
      }, sidebar.menu, () => probe('refresh'))
      if (!action) break
      if (await sidebar.action(action, prefs.selected!.split(':')[0])) return true
    }
    if (driver.owner && !closed) writeFileSync(settings, JSON.stringify(prefs), { mode: 0o600 })
    return false
  }
  return {
    async restore() { await sidebar.ready; await commands.restore() },
    async panel() {
      return shell.open(async () => panel(await sidebar.menu()))
    },
    automatic: () => !prefs.hidden && (invalidRegistration || runs.size > 0 || errors.size > 0),
    async close() {
      closed = true
      try {
        // An attachment still binding its socket must close before we release the lease.
        await Promise.allSettled([
          ...[...runs.values()].map(run => run.close()),
          ...[...attaching.values()].map(opening => opening.then(run => run.close())),
        ])
      } finally {
        driver.close()
        await reader.close()
        await sidebar.close()
        ctx.ui.setStatus('orchestrator')
      }
    },
  }
}

export default function orchestrator(pi: Host) {
  if (process.env.PI_SUBAGENT_CHILD === '1') return
  let app: ReturnType<typeof coordinator> | undefined
  let busy = false
  async function browse(ctx: Context, restoreOnly = false) {
    if (!ctx.hasUI || busy) return
    if (!ctx.isProjectTrusted()) return ctx.ui.notify('Check project trust before opening plans', 'error')
    busy = true
    try {
      for (;;) {
        if (!app) {
          app = coordinator(pi, ctx)
          try {
            await app.restore()
          } catch (e) {
            await app.close()
            app = undefined
            throw e
          }
        }
        if (restoreOnly || !await app.panel()) return
        await app.close()
        app = undefined
      }
    } catch (e) {
      ctx.ui.notify(clean(String(e)), 'error')
    } finally {
      busy = false
    }
  }
  pi.registerShortcut('alt+o', { description: 'Open plans', handler: browse })
  pi.registerShortcut('ctrl+shift+o', { description: 'Orchestration sidebar', handler: browse })
  pi.registerCommand('orchestrations', { description: 'Open project orchestration sidebar', handler: (_, ctx) => browse(ctx) })
  pi.on('session_start', async (_, ctx) => {
    if (!ctx.hasUI || !ctx.isProjectTrusted()) return
    try {
      const project = projectAt(ctx.cwd)
      const label = '  ▸ Open plans   Alt+O  ·  Ctrl+Shift+O'
      ctx.ui.setWidget?.('orchestrator-launcher', () => ({
        invalidate() {},
        render: (width) => ['\x1b[38;5;81m' + truncateToWidth(label, width) + '\x1b[0m'],
        handleMouse(event) {
          if (event.type !== 'click' || event.button !== 'left' || event.x >= label.length) return
          void browse(ctx)
          return { handled: true }
        },
      }))
      if (!project.registered(() => {}).length) return
    } catch {
      return
    }
    await browse(ctx, true)
    if (app?.automatic())
      setTimeout(() => {
        if (app) void browse(ctx)
      }, 100)
  })
  pi.on('session_shutdown', async (_, ctx) => {
    ctx.ui.setWidget?.('orchestrator-launcher', undefined)
    const old = app
    app = undefined
    await old?.close()
  })
}
