import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { test } from "node:test"

test("selectors isolate diagnostics and serialization failures do not leak or interrupt logging", () => {
  const script = `
    import { createLogger } from "../shared/log.ts"
    console.error = () => { throw Error("console intercepted") }
    if (process.argv[1]) process.env.NODE_DEBUG = process.argv[1]
    for (const extension of ["planning-orchestrator", "editor-interactions"]) {
      const logger = createLogger(extension)
      if (logger.enabled !== process.argv.slice(2).includes(extension)) throw Error("selector")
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
  const planner = "planning-orchestrator"
  const editor = "editor-interactions"
  for (const [selector, ...expected] of [
    [""],
    ["other,editor-interactions-extra,planning-orchestrator*"],
    [" Planning-Orchestrator ", planner],
    ["other, EDITOR-INTERACTIONS ", editor],
    [" * ", planner, editor],
  ]) {
    const args = ["--input-type=module", "-e", script, selector, ...expected]
    const child = spawnSync(process.execPath, args, {
      cwd: import.meta.dirname,
      encoding: "utf8",
      env: {},
    })
    assert.equal(child.status, 0, child.stderr)
    assert.equal(child.stdout, "")
    if (!expected.length) {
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
    assert.deepEqual(
      records,
      expected.flatMap((extension) => [
        { extension, level: "error", event: "log.serialization.failed" },
        { extension, level: "debug", event: "ready", count: 1 },
      ]),
    )
  }
})
