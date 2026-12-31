import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import test from "node:test"
import { setImmediate } from "node:timers/promises"
import { Planning } from "./rpc.ts"
import { fourStageOverview } from "./tui.fixture.ts"
import { setupView, activate, present, statusForeground } from "./view.ts"

const { overview } = Planning.methods

test("plan, stage and task colors follow their own status without changing header text", () => {
  if (process.env.PLANNING_TUI_CHILD) return
  const plan = fourStageOverview.plan
  assert.ok(plan)
  const feedback = {
    info: { base: {} },
    warning: { base: {} },
    success: { base: {} },
    error: { base: {} },
  }
  const text = { base: {}, muted: {}, feedback } as Parameters<typeof statusForeground>[1]
  for (const [status, expected] of [
    ["DRAFT", text.muted],
    ["ACTIVE", feedback.info.base],
    ["PAUSED", feedback.warning.base],
    ["COMPLETED", feedback.success.base],
    ["CANCELLED", feedback.error.base],
    ["UNKNOWN", text.base],
  ] as const) {
    const header = present({ ...plan, status })
    assert.equal(header.title, "Release checklist")
    assert.equal(header.progress, `${status} · 2/4 stages`)
    assert.equal(statusForeground(header.status, text), expected)
  }

  const review = plan.stages[2]
  const tasks = [...review.tasks, { ...review.tasks[0], status: "DONE" }]
  for (const [status, expected] of [
    ["ACTIVE", feedback.info.base],
    ["NEEDS_INTERVENTION", feedback.warning.base],
    ["NEEDS_MANUAL_INTERVENTION", feedback.error.base],
    ["NOT_STARTED", text.muted],
    ["DONE", feedback.success.base],
    ["MERGED", feedback.success.base],
  ] as const) {
    const paused = present({ ...plan, status: "PAUSED", stages: [{ ...review, status, tasks }] })
    const [stage] = paused.stages
    assert.equal(statusForeground(paused.status, text), feedback.warning.base)
    assert.equal(statusForeground(stage.status, text), expected)
    assert.equal(statusForeground(stage.tasks[0].status, text), feedback.info.base)
    assert.equal(statusForeground(stage.tasks[1].status, text), text.muted)
    assert.equal(statusForeground(stage.tasks[2].status, text), feedback.success.base)
  }
})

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

test("sidebar refresh, commands and navigation", async () => {
  // Solid's server build skips effects. Exercise the client build in an isolated process.
  if (!process.env.PLANNING_TUI_CHILD) {
    for (const debug of ["", "planning-orchestrator"]) {
      const child = spawnSync(process.execPath, ["--conditions=browser", import.meta.filename], {
        encoding: "utf8",
        env: {
          ...process.env,
          NODE_TEST_CONTEXT: undefined,
          NODE_DEBUG: debug,
          PLANNING_TUI_CHILD: "1",
        },
      })
      assert.equal(child.status, 0, child.stdout + child.stderr)
      if (!debug) {
        assert.equal(child.stderr, "")
        continue
      }
      assert.doesNotMatch(
        child.stderr,
        /fixture|approval|Release|review-root|audit-child|boundaries|SECRET/,
      )
      const events = child.stderr
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
      assert.deepEqual(
        events.filter((e) => e.event === "tui.refresh").map((e) => e.outcome),
        ["failed", "found", "stale", "empty", "stale"],
      )
      assert.equal(
        events.filter((e) => e.event === "tui.progress" && e.done === 2 && e.stages === 4).length,
        1,
      )
      for (const name of ["command", "entry", "navigation", "sidebar.disposed"])
        assert.ok(events.some((e) => e.event === `tui.${name}`))
    }
    return
  }
  type Layer = () => { commands: { run: () => Promise<void> }[] }
  type Option = {
    disabled: boolean
    description: string
    title: string
    value: { id?: string; root: boolean }
  }
  let layer!: Layer
  let update!: (event: { data: { sessionID: string } }) => void
  let plugin!: (event: { location: { directory: string } }) => void
  const removed: string[] = []
  const calls: string[] = []
  const pending: ReturnType<typeof Promise.withResolvers<typeof fourStageOverview>>[] = []
  let choice = 2
  const location = { directory: "/fixture" }
  const { view, open } = setupView({
    location,
    data: {
      session: { get: () => ({ location }) },
      on: (_: string, fn: typeof plugin) => {
        plugin = fn
        return () => removed.push("plugin")
      },
    },
    client: {
      rpc: () => ({
        overview: () => {
          const next = Promise.withResolvers<typeof fourStageOverview>()
          pending.push(next)
          return next.promise
        },
        events: {
          on: (_: string, fn: typeof update) => {
            update = fn
            return () => removed.push("rpc")
          },
        },
      }),
    },
    keymap: {
      layer: (fn: Layer) => {
        layer = fn
      },
    },
    ui: {
      router: {
        current: () => ({ type: "session", sessionID: "main" }),
        navigate: ({ sessionID }: { sessionID: string }) => calls.push(`navigate:${sessionID}`),
      },
      tabs: {
        focus: (id: string) => {
          calls.push(`focus:${id}`)
          return choice === 2
        },
      },
      dialog: {
        select: ({ title, options }: { title: string; options: Option[] }) => {
          assert.equal(title, "Release checklist · ACTIVE · 2/4 stages")
          assert.deepEqual(
            options.map((o) => o.disabled),
            [true, true, false, false, true, true],
          )
          assert.equal(
            options[2].description,
            "Check permissions · Awaiting approval · /fixture/review",
          )
          assert.equal(options[3].title, "Review › Audit · security")
          return options[choice].value
        },
      },
    },
  } as unknown as Parameters<typeof setupView>[0])
  await setImmediate()
  pending[0].reject(new Error("SECRET"))
  await setImmediate()
  plugin({ location: { directory: "elsewhere" } })
  update({ data: { sessionID: "other" } })
  await setImmediate()
  assert.equal(pending.length, 1)
  plugin({ location })
  await setImmediate()
  const refresh = async () => {
    update({ data: { sessionID: "main" } })
    await setImmediate()
  }
  await refresh()
  pending[2].resolve(fourStageOverview)
  await setImmediate()
  pending[1].resolve({ plan: null })
  await setImmediate()
  assert.equal(view.sidebarPlan("other"), null)
  const value = view.sidebarPlan("main")
  assert.ok(value)
  assert.equal(value.progress, "ACTIVE · 2/4 stages")
  assert.deepEqual(
    value.stages.map((s) => s.text),
    ["MERGED · Design", "DONE · Build", "ACTIVE · Review", "NOT_STARTED · Ship"],
  )
  const stage = value.stages[2]
  assert.equal(stage.description, "Check permissions")
  assert.equal(stage.issue, "Awaiting approval")
  assert.deepEqual(
    stage.tasks.map((t) => t.text),
    [
      "ACTIVE · Audit (security): Verify boundaries",
      "NOT_STARTED · Fix (worker): Resolve findings",
    ],
  )
  for (choice of [2, 3, 4]) await layer().commands[0].run()
  assert.deepEqual(calls, ["focus:review-root", "navigate:audit-child"])
  const stop = () => calls.push("stop")
  activate(stage.entry, false, stop, open)
  activate(stage.entry, true, stop, open)
  for (const task of stage.tasks) activate(task.entry, true, stop, open)
  assert.deepEqual(calls.slice(2), [
    "stop",
    "focus:review-root",
    "navigate:review-root",
    "stop",
    "navigate:audit-child",
  ])
  await refresh()
  pending[3].resolve({ plan: null })
  await setImmediate()
  assert.equal(view.sidebarPlan("main"), null)
  assert.deepEqual(layer().commands, [])
  await refresh()
  view.dispose()
  pending[4].resolve(fourStageOverview)
  await setImmediate()
  assert.equal(view.plan(), null)
  assert.deepEqual(removed, ["rpc", "plugin"])
})
