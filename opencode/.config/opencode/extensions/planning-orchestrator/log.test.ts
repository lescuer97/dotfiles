import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { test } from "node:test"

test("selectors isolate diagnostics and serialization failures do not leak or interrupt logging", () => {
  const script = `
    import { createLogger } from "../shared/log.ts"
    for (const extension of ["planning-orchestrator", "editor-interactions"]) {
      const logger = createLogger(extension)
      if (logger.enabled !== (process.env.NODE_DEBUG === extension)) throw Error("selector")
      const fields = { secret: "sentinel" }
      let accessed = false
      if (!logger.enabled) {
        Object.defineProperty(fields, "probe", {
          enumerable: true,
          get() { accessed = true }
        })
      }
      fields.self = fields
      logger.error("sentinel", fields)
      if (accessed) throw Error("disabled fields accessed")
      logger.debug("ready", { count: 1 })
    }
  `
  for (const extension of ["", "planning-orchestrator", "editor-interactions"]) {
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: import.meta.dirname,
      encoding: "utf8",
      env: { ...process.env, NODE_DEBUG: extension },
    })
    assert.equal(child.status, 0, child.stderr)
    assert.equal(child.stdout, "")
    if (!extension) {
      assert.equal(child.stderr, "")
      continue
    }
    assert.doesNotMatch(child.stderr, /sentinel/)
    const records = child.stderr
      .trimEnd()
      .split("\n")
      .map((line) => {
        const { time, ...record } = JSON.parse(line)
        assert.equal(new Date(time).toISOString(), time)
        return record
      })
    assert.deepEqual(records, [
      { extension, level: "error", event: "log.serialization.failed" },
      { extension, level: "debug", event: "ready", count: 1 },
    ])
  }
})
