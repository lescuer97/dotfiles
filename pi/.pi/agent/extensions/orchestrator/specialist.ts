import { randomUUID } from 'node:crypto'
import { active, reviewPlan, runDoc, type Attempt, type Source } from './binding.ts'
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context'
import { createRegistry, defineExtension, defineSignal, defineTask, type TaskId } from '@earendil-works/pi-durable'
import { obj, str } from '@earendil-works/pi-schema'
import { withCoordinator } from './durable.ts'
import { checkWorkspace } from './worktrees.ts'

export const validId = (id: unknown): id is string => typeof id === 'string' && /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(id)

export function specialistRequest(agent: Attempt['agent'], cwd: string, task: string) {
  return { agent, cwd, task, options: { agentScope: 'user', context: 'fresh', maxOutput: { bytes: 12000, lines: 160 } } }
}

const receipt = defineSignal({ name: 'orchestrator.receipt', version: 1, schema: obj({ runId: str() }) })
type Input = { cwd: string; task: string }
type Phase = { phase: 'reserve' } | { phase: 'acknowledge' }

// Only the parent Pi session may call subagent. Persist the wait BEFORE handing
// the request to it. Losing the response must never cause another launch.
function specialistRegistry(onReserved?: () => void) {
  const registry = createRegistry()
  const dispatch = defineTask<Input, Phase, string>({
    name: 'orchestrator.scout', version: 1,
    initial: () => ({ phase: 'reserve' }),
    phases: {
      reserve: async (_, runtime, ctx) => {
        await runtime.commit(() => ({ status: 'sleeping', signals: [receipt.key('launch')], checkpoint: { phase: 'acknowledge' } }), ctx)
        onReserved?.()
      },
      acknowledge: async (_, runtime, ctx) => {
        const answer = await runtime.readSignal(receipt, 'launch', ctx)
        if (answer?.kind !== 'value') throw Error('Missing parent launch receipt')
        await runtime.commit(() => ({ status: 'terminal', outcome: { status: 'completed', result: answer.value.runId } }), ctx)
      },
    },
    abort: (_, runtime, ctx) => runtime.commit(() => ({ status: 'terminal', outcome: { status: 'aborted' } }), ctx),
  })
  registry.install(defineExtension({ name: 'orchestrator', tasks: [dispatch] }))
  return { registry, dispatch }
}

export async function reserveScout(directory: string, source: Source, taskId: string) {
  const requestId = randomUUID()
  let reserved!: () => void
  const ready = new Promise<void>(resolve => { reserved = resolve })
  const { registry, dispatch } = specialistRegistry(reserved)
  return withCoordinator(directory, registry, async harness => {
    if ((await harness.inspect(context)).tasks.length) throw Error('Unresolved dispatch: reconcile before retrying')
    const root = await harness.root(context)
    const { id, workspace, task } = await root.commit(async tx => {
      const run = await tx.doc(runDoc, root.id)
      if (run.paused || run.attempts?.some(active)) {
        throw Error('Coordinator paused or execution in progress')
      }
      const plan = reviewPlan(source)
      if (run.approval?.fingerprint !== plan.fingerprint) throw Error('Unapproved plan or changed checkout')
      const pkg = plan.packages.find(p => p.tasks.some(t => t.id === taskId))
      const item = pkg?.tasks.find(t => t.id === taskId)
      if (!pkg || !item) throw Error('Unknown plan task')
      const tree = run.workspaces?.find(w => w.packageId === pkg.id)
      if (tree) checkWorkspace(plan.cwd, tree)
      // Before provisioning, read-only discovery may inspect the original checkout.
      const cwd = tree?.cwd ?? plan.cwd
      if (run.reservations.some(r => r.task === taskId)) throw Error('Scout already reserved for this task')
      if (run.reservations.some(r => !r.retired)) throw Error('Previous scout has not retired')
      const task = `Read-only exploration in ${cwd} for ${item.id}: ${item.title}\nAcceptance: ${item.doneWhen}\nReport relevant files and checks briefly. No edits, execution or delegation.`
      const id = await tx.createTask(dispatch, { cwd, task }, { ownership: { kind: 'conversation' } })
      run.reservations.push({ task: taskId, id, requestId })
      return { id, workspace: cwd, task }
    }, context)
    harness.resume()
    await Promise.race([ready, harness.closed.then(() => { throw Error('Coordinator closed before reservation') })])
    return { id, requestId, request: specialistRequest('scout', workspace, task) }
  })
}

// Read-only lookup also works when the original plan has since changed.
export async function inspectReservations(directory: string) {
  const { registry } = specialistRegistry()
  return withCoordinator(directory, registry, async harness => {
    const root = await harness.root(context)
    const run = await harness.snapshot(runDoc, root.id, context)
    if (!run) return []
    return Promise.all(run.reservations.map(async ({ task, id, requestId }) => {
      const record = await harness.getTask(id, context)
      const outcome = record?.state.status === 'terminal' ? record.state.outcome : undefined
      return { task, id, requestId, runId: outcome?.status === 'completed' ? outcome.result : null }
    }))
  })
}

// Only the trusted parent can supply observed runner-close evidence.
export async function retireScout(directory: string, proof: { runId: string; status: 'observed' }) {
  const { registry } = specialistRegistry()
  return withCoordinator(directory, registry, async harness => {
    const root = await harness.root(context)
    const run = await harness.snapshot(runDoc, root.id, context)
    const active = run?.reservations.find(r => !r.retired)
    if (!active || proof.status !== 'observed') throw Error('Missing scout retirement proof')
    const record = await harness.getTask(active.id, context)
    if (record?.state.status !== 'terminal' || record.state.outcome.status !== 'completed' || record.state.outcome.result !== proof.runId) {
      throw Error('Unconfirmed scout run')
    }
    await root.commit(async tx => {
      const state = await tx.doc(runDoc, root.id)
      state.reservations.find(r => r.id === active.id)!.retired = true
    }, context)
  })
}

// This acknowledges launch only. A receipt is not evidence that the work passed.
export async function recordLaunch(directory: string, id: TaskId<string>, runId: string) {
  if (!validId(runId)) throw Error('Invalid run ID')
  const { registry } = specialistRegistry()
  return withCoordinator(directory, registry, async harness => {
    const task = await harness.getTask(id, context)
    if (!task) throw Error('Unknown reservation')
    if (task.state.status === 'sleeping') await harness.signal(id, receipt, 'launch', { runId }, context)
    else if (task.state.status !== 'terminal') throw Error('Reconcile interrupted receipt before continuing')
    const { state } = await harness.waitForTask(id, context)
    if (state.outcome.status !== 'completed' || state.outcome.result !== runId) throw Error('Conflicting receipt')
    return runId
  })
}
