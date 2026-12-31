type Fields = Record<string, string | number | boolean>

const selectors = (process.env.NODE_DEBUG ?? "")
  .toLowerCase()
  .split(",")
  .map((name) => name.trim())

function createLogger(extension: "planning-orchestrator" | "editor-interactions") {
  const enabled = selectors.includes(extension) || selectors.includes("*")

  function write(level: "debug" | "error", event: string, fields?: Fields) {
    if (!enabled) return
    const time = new Date().toISOString()
    let line
    try {
      line = JSON.stringify({ ...fields, time, extension, level, event })
    } catch {
      line = `{"time":"${time}","extension":"${extension}","level":"${level}","event":"log.serialization.failed"}`
    }
    process.stderr.write(line + "\n")
  }

  return {
    enabled,
    debug: (event: string, fields?: Fields) => write("debug", event, fields),
    error: (event: string, fields?: Fields) => write("error", event, fields),
  }
}

export const planningLogger = createLogger("planning-orchestrator")
export const editorLogger = createLogger("editor-interactions")
