import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { test } from "node:test"

test("selectors isolate diagnostics and serialization failures do not leak or interrupt logging", () => {
  const script = `
    process.env.NODE_DEBUG = process.argv[1]
    const { planningLogger, editorLogger } = await import("../shared/log.ts")
    console.error = () => { throw Error("console intercepted") }
    for (const logger of [planningLogger, editorLogger]) {
      let accessed = false
      const fields = { get secret() { accessed = true; return "sentinel" } }
      fields.self = fields
      logger.error("sentinel", fields)
      if (accessed !== logger.enabled) throw Error("unexpected field access")
      logger.debug("ready", { count: 1 })
    }
  `
  const planner = "planning-orchestrator"
  const editor = "editor-interactions"
  for (const [selector, ...expected] of [
    ["editor-interactions-extra,planning-orchestrator*"],
    ["other, Planning-Orchestrator ", planner],
    [" * ", planner, editor],
  ]) {
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", script, selector], {
      cwd: import.meta.dirname,
      encoding: "utf8",
      env: {},
    })
    assert.equal(child.status, 0, child.stderr)
    assert.equal(child.stdout, "")
    assert.doesNotMatch(child.stderr, /sentinel/)
    const records = child.stderr.trim().split("\n").filter(Boolean)
    assert.deepEqual(
      records.map((line) => JSON.parse(line, (key, value) => (key === "time" ? undefined : value))),
      expected.flatMap((extension) => [
        { extension, level: "error", event: "log.serialization.failed" },
        { extension, level: "debug", event: "ready", count: 1 },
      ]),
    )
  }
})
