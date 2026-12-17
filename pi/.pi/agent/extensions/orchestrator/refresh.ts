import { once } from 'node:events'
import { Worker } from 'node:worker_threads'
import type { Row } from './board.ts'
import type { GitHubAccess } from './github-access.ts'
import { serialQueue, type Pool } from './pool.ts'
import type { Run, RunPreview } from './panel.ts'
import type { projectAt } from './project.ts'

type Project = ReturnType<typeof projectAt>
export type Scan = {
  runs: Map<string, Omit<RunPreview, 'state'>>
  errors: Map<string, string>
  access: Map<string, GitHubAccess>
}
export type Result = { rows: Row[]; checkouts: string[]; version: string }
export type Request = { type: 'version' } | { type: 'inspect'; keys: string[] } | { type: 'scan'; data: Scan }

// Reuse one thread per coordinator. Serialize requests so only one snapshot can own
// the worker's temporary execution state, and shutdown never strands a pending caller.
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
    scan: (runs: Map<string, Run>, errors: Scan['errors'], access: Scan['access']) => enqueue(async () => {
      const previews = new Map([...runs].map(([key, { plan, started, directory }]) =>
        [key, { plan, started, directory }] as const))
      // Only durable reads share the scheduler queue. Git and file scanning never hold it.
      if (previews.size) await pool.enqueue(() => request<void>({ type: 'inspect', keys: [...previews.keys()] }))
      return request<Result>({ type: 'scan', data: { runs: previews, errors, access } })
    }),
    async close() {
      closed = true
      await enqueue(async () => worker?.terminate())
    },
  }
}
