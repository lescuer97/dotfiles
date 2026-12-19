import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { active, type Attempt } from '../plans/binding.ts'
import { observed } from './native.ts'
import { call, type ParentBus } from '../bus/rpc.ts'
import type { inspectExecution } from './scheduler.ts'
import { validId } from './specialist.ts'

type State = Awaited<ReturnType<typeof inspectExecution>>

export async function stopRunner(bus: ParentBus, attempt: Attempt, attempts: Attempt[], check?: () => void) {
  const alias = 'rpc-spawn-' + attempt.requestId
  const lookup = (id: string) => call(bus, randomUUID(), 'status', { id })
  const status = await lookup(alias)
  const id = status.runId
  if (status.toolCallId !== alias || !validId(id) || (attempt.runId && attempt.runId !== id) ||
      attempts.some(other => other !== attempt && (other.runId === id || other.requestId === attempt.requestId)))
    throw Error('Cannot identify the runner for ' + attempt.task + '. Reconcile before cancelling.')
  const runner = { ...attempt, runId: id }
  if (observed(status, runner)) return
  // A stop receipt only means the request was accepted. A runner can also
  // exit between lookup and stop, in which case the RPC rejects the request.
  check?.()
  try {
    const receipt = await call(bus, randomUUID(), 'stop', { id })
    if (receipt.runId !== id || receipt.state !== 'stopping') throw Error('Unexpected stop receipt')
  } catch (error) {
    if (observed(await lookup(id), runner)) return
    throw error
  }
  for (let i = 0; i < 12; i++) {
    if (i) await delay(250, undefined, { signal: bus.signal })
    if (observed(await lookup(id), runner)) return
  }
  throw Error('Waiting for ' + attempt.task + ' to exit. Retry cancellation after shutdown.')
}

export async function stopAgents(bus: ParentBus, state: State, check?: () => void): Promise<void> {
  if (!state.paused) throw Error('Pause the coordinator before cancelling')
  const results = await Promise.allSettled(state.attempts.filter(active).map(a => stopRunner(bus, a, state.attempts, check)))
  for (const result of results) if (result.status === 'rejected') throw result.reason
}
