import { debuglog } from "node:util"

export const debug = debuglog("planning-orchestrator")

export function log(event: string, fields: Record<string, string | number>) {
  if (!debug.enabled) return
  const time = new Date().toISOString()
  let line
  try {
    line = JSON.stringify({ time, level: "debug", event, ...fields })
  } catch {
    line = `{"time":"${time}","level":"debug","event":"log.serialization.failed"}`
  }
  console.error(line)
}
