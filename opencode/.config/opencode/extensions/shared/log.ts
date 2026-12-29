import { debuglog } from "node:util"

type Fields = Record<string, string | number | boolean>

export function createLogger(extension: "planning-orchestrator" | "editor-interactions") {
  const selector = debuglog(extension)

  function write(level: "debug" | "error", event: string, fields?: Fields) {
    if (!selector.enabled) return
    const time = new Date().toISOString()
    let line
    try {
      line = JSON.stringify({ ...fields, time, extension, level, event })
    } catch {
      line = `{"time":"${time}","extension":"${extension}","level":"${level}","event":"log.serialization.failed"}`
    }
    console.error(line)
  }

  return {
    get enabled() {
      return selector.enabled
    },
    debug: (event: string, fields?: Fields) => write("debug", event, fields),
    error: (event: string, fields?: Fields) => write("error", event, fields),
  }
}
