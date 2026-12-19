import { parentPort, workerData } from 'node:worker_threads'
import { readFileSync, statSync } from 'node:fs'
import { basename } from 'node:path'
import { planItem } from './lifecycle.ts'
import { projectFrom } from '../plans/project.ts'
import { inspectExecution } from '../execution/scheduler.ts'
import { sections } from './sections.ts'
import type { Request, Result, Scan } from './refresh.ts'

const project = projectFrom(workerData)

// Registered plans can belong to another linked checkout. Keep watching
// them across a transient disappearance without running Git on every tick.
const watched = new Map<string, string>()
function version(sources = project.discover()) {
  const paths = new Set([...sources.map(s => s.path), ...watched.values()])
  return JSON.stringify([...paths].map(path => {
    const file = statSync(path, { throwIfNoEntry: false })
    return [path, file?.ino, file?.mtimeMs, file?.size]
  }))
}

function scan({ runs, errors, access, findings }: Scan): Result {
  const items: Parameters<typeof sections>[0] = []
  const drafts = project.discover()
  const sources = new Map(drafts.map(source => [project.location(source), source]))
  const registered = project.registered((key, error) => errors.set(key, String(error)))
  for (const source of registered) {
    const key = project.location(source)
    sources.set(key, source)
    watched.set(key, source.path)
  }
  for (const key of watched.keys()) if (!sources.has(key) && !errors.has(key)) watched.delete(key)
  const stamp = version(drafts)
  const checkouts = new Set([project.root])
  for (const [key, source] of sources) {
    let markdown: string
    try { markdown = readFileSync(source.path, 'utf8') }
    catch (error) { errors.set(key, String(error)); continue }
    const title = (markdown.split('\n')[0].replace(/^# +/, '') || basename(source.path)) +
      (source.cwd === project.root ? '' : ' · ' + basename(source.cwd))
    checkouts.add(source.cwd)
    const preview = runs.get(key)
    items.push(planItem(key, source, title, markdown, preview, errors.get(key), access.get(source.cwd)))
    errors.delete(key)
  }
  for (const [key, error] of errors) {
    items.push({
      key, title: 'Missing plan', phase: 'paused', reviews: [],
      rows: [{ id: key + ':error', tone: 'warn', label: '! Missing plan',
        details: [error, 'Restore its README or checkout and refresh.'] }],
    })
  }
  return { rows: sections(items, findings), checkouts: [...checkouts], version: stamp }
}

async function handle(request: Request) {
  if (request.type === 'version') return version()
  if (request.type === 'inspect') {
    const snapshot: Scan['runs'] = new Map()
    for (const [key, run] of request.runs)
      snapshot.set(key, { ...run, state: await inspectExecution(key) })
    return snapshot
  }
  return scan(request.data)
}

parentPort!.on('message', (request: Request) => {
  void handle(request).then(value => parentPort!.postMessage({ value }))
    .catch(error => parentPort!.postMessage({ error: String(error) }))
})
