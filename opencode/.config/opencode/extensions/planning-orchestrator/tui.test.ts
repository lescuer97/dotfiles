import assert from "node:assert/strict"
import test from "node:test"
import { Planning } from "./rpc.ts"

const { overview } = Planning.methods

test("overview strips server-only fields while preserving navigation targets", () => {
  const task = {
    name: "Test",
    agent: "security",
    purpose: "Verify",
    status: "ACTIVE",
    session_id: "child",
  }
  const stage = {
    name: "Build",
    description: "Implement",
    status: "ACTIVE",
    session_id: "root",
    worktree_path: "/work",
    tasks: [task],
  }
  const plan = { title: "Plan", status: "ACTIVE", stages: [stage] }
  assert.deepEqual(
    overview.output.parse({
      plan: { ...plan, id: "p", stages: [{ ...stage, id: "s", tasks: [{ ...task, id: "t" }] }] },
    }),
    { plan },
  )
  assert.deepEqual(overview.output.parse({ plan: null }), { plan: null })
})

test("overview and update envelopes only accept the specified fields", () => {
  const extra = { sessionID: "main", path: "/work" }
  assert.throws(() => overview.input.parse(extra))
  assert.throws(() => Planning.events.updated.schema.parse(extra))
  assert.throws(() => overview.output.parse({ plan: null, path: "/work" }))
})
