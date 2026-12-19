import { once } from 'node:events'
import { Worker } from 'node:worker_threads'
import type { Row } from './board.ts'
import type { GitHubAccess } from '../review/github-access.ts'
import { serialQueue, type Pool } from '../execution/pool.ts'
import type { Run, RunPreview } from './panel.ts'
import type { projectAt } from '../plans/project.ts'

type Project = ReturnType<typeof projectAt>
export type Scan = {
  findings?: Run['findings']
  runs: Map<string, RunPreview>
  errors: Map<string, string>
  access: Map<string, GitHubAccess>
}
export type Result = { rows: Row[]; checkouts: string[]; version: string }
export type Request = { type: 'version' } | { type: 'inspect'; runs: Map<string, Omit<RunPreview, 'state'>> } | { type: 'scan'; data: Scan }

// One request at a time per worker so replies always reach the right caller.
export function background(project: Project, pool: Pool) {
  let worker: Worker | undefined
  let closed = false
  const enqueue = serialQueue()
  let signal: AbortSignal
  async function request<T>(message: Request): Promise<T> {
    if (closed) throw Error('Sidebar closed')
    if (!worker) {
      worker = new Worker(new URL('./refresh-worker.ts', import.meta.url), {
        workerData: project.paths, execArgv: [],
      })
      const exit = new AbortController()
      signal = exit.signal
      worker.once('exit', () => {
        worker = undefined
        exit.abort(Error('Sidebar worker exited'))
      })
    }
    worker.postMessage(message)
    const [reply] = await once(worker, 'message', { signal })
    if (reply.error) throw Error(reply.error)
    return reply.value
  }
  return {
    version: () => enqueue(() => request<string>({ type: 'version' })),
    snapshot: (runs: Map<string, Run>) => enqueue(async () => {
      if (!runs.size) return new Map<string, RunPreview>()
      // Wait for earlier worker requests before taking the scheduler queue. Never
      // hold it for Git discovery or call plan.inspect from inside the queue.
      return pool.enqueue(() => {
        const batch = new Map<string, Omit<RunPreview, 'state'>>()
        for (const [key, run] of runs) {
          if (key !== run.directory || project.location(run.source) !== key)
            throw Error('Plan membership changed. Refresh the sidebar.')
          batch.set(key, { directory: key, plan: run.plan, started: run.started, findings: run.findings, capacity: pool.capacity(key) })
        }
        return request<Scan['runs']>({ type: 'inspect', runs: batch })
      })
    }),
    async scan(runs: Map<string, Run>, errors: Scan['errors'], access: Scan['access'], snapshot: () => Promise<Scan['runs']>, findings?: Scan['findings']) {
      for (;;) {
        const members = new Map(runs)
        const previews = await snapshot()
        const result = await enqueue(() => request<Result>({ type: 'scan', data: { runs: previews, errors, access, findings } }))
        if (members.size === runs.size && [...members].every(([key, run]) => runs.get(key) === run)) return result
      }
    },
    async close() {
      closed = true
      await enqueue(async () => worker?.terminate())
    },
  }
}
