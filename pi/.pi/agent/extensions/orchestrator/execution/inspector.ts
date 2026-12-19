import { validId } from './specialist.ts'
import { createHash, randomUUID } from 'node:crypto'
import { callData, object, type ParentBus } from '../bus/rpc.ts'

function displayLine(line: string) {
  return line.slice(0, 2048).replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '?')
}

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
  // The target echoes the request. Only the Run header confirms the source.
  if (transcript) {
    if (lines[0] === 'Transcript target: run ' + id) lines.shift()
    if (lines[0] !== 'Run: ' + id) throw Error('Unconfirmed transcript source')
  }
  return lines.map(displayLine)
}

export async function inspectAgent(bus: ParentBus, runId: string): Promise<string[]> {
  if (!validId(runId)) throw Error('Invalid run ID')
  const summary = await status(bus, runId)
  try {
    const transcript = await status(bus, runId, true)
    return [...summary, '', 'Recent activity', ...transcript.slice(1)]
  } catch (error) {
    bus.signal?.throwIfAborted()
    return [...summary, '', 'Transcript unavailable for this run', activityError(error)]
  }
}

export function activityError(error: unknown) {
  return error instanceof Error && error.message ? displayLine(error.message).slice(0, 240) : 'Transcript request failed'
}

// Ignore elapsed time in status summaries. Keep only a digest of the verified transcript.
export async function activityDigest(bus: ParentBus, id: string) {
  if (!validId(id)) throw Error('Invalid run ID')
  const lines = await status(bus, id, true)
  return createHash('sha256').update(lines.join('\n')).digest('hex')
}
