import { validId } from './specialist.ts'
import { createHash, randomUUID } from 'node:crypto'
import { callData, object, type ParentBus } from './rpc.ts'

// Pi 0.90 puts progress and transcript in data.text, outside data.details.
// Keep the usual RPC timeout and cancellation and inspect only this reply.
async function status(bus: ParentBus, id: string, transcript = false) {
  const data = await callData(bus, randomUUID(), 'status', transcript ? { id, view: 'transcript', lines: 60 } : { id })
  const details = object(data.details)
  const text = typeof data.text === 'string' ? data.text : ''
  if (details.mode !== 'single' || (details.runId !== id && (!transcript || details.runId !== undefined))) {
    throw Error('Agent status did not match the selected run')
  }
  const lines = text.split(/\r?\n/, 160)
  // Transcript replies may omit details.runId. The native formatter
  // provides the exact source run in the first header instead.
  if (transcript && lines[0] !== 'Run: ' + id) throw Error('Unconfirmed transcript source')
  return lines.map(line => line.slice(0, 2048).replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '?'))
}

export async function inspectAgent(bus: ParentBus, runId: string): Promise<string[]> {
  if (!validId(runId)) throw Error('Invalid run ID')
  const summary = await status(bus, runId)
  try {
    const transcript = await status(bus, runId, true)
    return [...summary, '', 'Recent activity', ...transcript.slice(1)]
  } catch {
    bus.signal?.throwIfAborted()
    return [...summary, '', 'Transcript unavailable for this run']
  }
}

// Ignore elapsed time in status summaries. Keep only a digest of the verified transcript.
export async function activityDigest(bus: ParentBus, id: string) {
  if (!validId(id)) throw Error('Invalid run ID')
  const lines = await status(bus, id, true)
  return createHash('sha256').update(lines.join('\n')).digest('hex')
}
