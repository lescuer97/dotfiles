type Fields = Record<string, string | number | boolean>

export function createLogger(extension: "planning-orchestrator" | "editor-interactions") {
  const enabled = (process.env.NODE_DEBUG ?? "")
    .toLowerCase()
    .split(",")
    .some((name) => name.trim() === extension || name.trim() === "*")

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
