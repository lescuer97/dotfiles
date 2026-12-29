import { debuglog } from "node:util"

const debug = debuglog("editor-interactions")
export function report(event: string, level = "debug") {
  if (debug.enabled) process.stderr.write(JSON.stringify({ time: new Date().toISOString(), level, event }) + "\n")
}
