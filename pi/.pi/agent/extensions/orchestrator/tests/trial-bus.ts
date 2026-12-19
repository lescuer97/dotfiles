import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { ParentBus } from '../bus/rpc.ts'
import type { Source } from '../plans/binding.ts'
import type { DispatchOptions } from '../execution/dispatch.ts'
import { Pool } from '../execution/pool.ts'
import { executionController } from '../execution/scheduler.ts'
import { settle, type Completion } from '../execution/settlement.ts'

// Manual review trials inject verdicts; live tests use native reports and exit proofs.
export function trialController(bus: ParentBus, directory: string, source: Source,
  { pool = new Pool(2), ...options }: DispatchOptions & { pool?: Pool } = {}) {
  const controller = executionController(bus, directory, source, {
    ...options, pool,
    recover: options.recover ?? ((id): Promise<void> => controller.correctAutomatic(id)),
  })
  return {
    ...controller,
    async completed(result: Completion) {
      const changed = await pool.enqueue(() => settle(directory, result))
      return changed ? controller.wake() : []
    },
  }
}

type Launch = { agent: string; cwd: string; task: string }
type Job = Launch & { runId: string; toolCallId: string }
type Request = { method: 'spawn'; params: Launch } | { method: 'status' | 'stop'; params: { id: string } } |
  { method: 'ping'; params: object } | { method: 'steer'; params: { id: string; message: string } }

export function nativeReport({ runId, toolCallId, agent }: Pick<Job, 'runId' | 'toolCallId' | 'agent'>, body: object) {
  return { runId, toolCallId, mode: 'single', success: true, state: 'complete',
    results: [{ agent, success: true, output: JSON.stringify(body) }] }
}

export function trialBus() {
  const listeners = new Map<string, (value: unknown) => void>()
  const calls: Job[] = []
  const methods: string[] = []
  const steering: { id: string; message: string }[] = []
  const bus: ParentBus = {
    on(channel, fn) { listeners.set(channel, fn); return () => listeners.delete(channel) },
    emit(channel, value) {
      assert.equal(channel, 'subagents:rpc:v1:request')
      const { method, requestId, params } = value as Request & { requestId: string }
      methods.push(method)
      const reply = (data: object) => listeners.get(`subagents:rpc:v1:reply:${requestId}`)!({ version: 1, requestId, success: true, data })
      if (method === 'ping') return reply({ session: { sessionId: 'owner' },
        capabilities: { asyncSpawn: true, processTerminalProof: { version: 1 } } })
      if (method === 'steer') {
        steering.push(params)
        return reply({ details: { steering: { sourceRunId: params.id, state: 'delivered',
          deliveryStatus: 'delivered', targets: [{ state: 'delivered' }] } } })
      }
      if (method === 'spawn' && trial.full) {
        listeners.get(`subagents:rpc:v1:reply:${requestId}`)!({ version: 1, requestId, success: false,
          error: { code: 'execution_failed', message: 'Active async run capacity exhausted: 2/2 used.' } })
        return
      }
      const job = method === 'spawn'
        ? { ...params, runId: randomUUID(), toolCallId: `rpc-spawn-${requestId}` }
        : calls.find(c => c.runId === params.id || c.toolCallId === params.id)
      assert.ok(job)
      if (method === 'spawn') {
        calls.push(job)
        if (trial.loseReply) throw Error('lost acknowledgement')
      }
      const { runId, toolCallId } = job
      if (method === 'stop') {
        trial.observed = true
        listeners.get(`subagents:rpc:v1:reply:${requestId}`)!({ version: 1, requestId, success: true, data: { runId, state: 'stopping' } })
        return
      }
      const processTerminal = { runId, version: 1, runnerProcessInstanceId: 'native', state: trial.observed ? 'observed' : 'pending' }
      const details = { ...trial.statusMetadata, runId,
        toolCallId: trial.ambiguous ? 'unrelated' : toolCallId, lifecycleStatus: { processTerminal } }
      listeners.get(`subagents:rpc:v1:reply:${requestId}`)!({ version: 1, requestId, success: true, data: { details } })
    },
  }
  const trial = { bus, calls, methods, listeners, steering, full: false, loseReply: false,
    observed: false, ambiguous: false, statusMetadata: {} as Record<string, unknown> }
  return trial
}
