import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { test } from "node:test"
import { setImmediate } from "node:timers/promises"
import { createSignal } from "solid-js"
import { activate } from "./availability.ts"

function fixture() {
  return {
    directorySignal: createSignal<string>(),
    tmux: "/private-socket,123,4",
    location: () => ({ directory: "/private-path" }),
    info: async () => ({ hostname: "private-host", pid: 123 }),
    hostname: () => "private-host",
    probe: (_pid: number) => {},
    run: async (file: string) => file === "tmux" ? "$4\n" : "?? private-file\0",
    opening: () => false,
    review: async () => {},
  }
}

function visible(actions: NonNullable<ReturnType<typeof activate>>, expected: boolean) {
  assert.equal(actions.available(), expected)
  assert.deepEqual(actions.commands().map(c => [c.id, c.slash.name]), expected ? [["editor-interactions.neovim", "neovim"]] : [])
}

test("outside tmux skips registration and server checks", t => {
  const info = t.mock.fn(fixture().info)
  assert.equal(activate({ ...fixture(), tmux: undefined, info }), undefined)
  assert.equal(info.mock.callCount(), 0)
})

const fail = () => { throw new Error("private-error") }
const hidden: Record<string, Partial<Parameters<typeof activate>[0]>> = {
  clean: { run: async file => file === "tmux" ? "$4" : "" },
  workspace: { location: () => ({ directory: "/repo", workspaceID: "remote" }) },
  relative: { location: () => ({ directory: "repo" }) },
  remote: { hostname: () => "other" },
  invalidPid: { info: async () => ({ hostname: "private-host", pid: 0 }) },
  dead: { probe: fail },
  invalidSession: { run: async () => "4" },
  serverFailure: { info: fail },
  tmuxFailure: { run: fail },
  gitFailure: { run: async file => file === "tmux" ? "$4" : fail() },
}

for (const [name, overrides] of Object.entries(hidden)) {
  test(`${name} hides both actions`, async t => {
    const actions = activate({ ...fixture(), ...overrides })!
    t.after(actions.dispose)
    await setImmediate()
    visible(actions, false)
  })
}

test("polls a local live worktree every two seconds and hides on failure", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] })
  const probe = t.mock.fn(fixture().probe)
  const run = t.mock.fn(fixture().run)
  const options = fixture()
  const actions = activate({ ...options, pane: "%2", run, probe })!
  t.after(actions.dispose)
  await setImmediate()
  visible(actions, true)
  assert.equal(options.directorySignal[0](), "/private-path")
  assert.deepEqual(probe.mock.calls[0].arguments, [123])
  assert.deepEqual(run.mock.calls[0].arguments, ["tmux", ["display-message", "-p", "-t", "%2", "#{session_id}"]])
  assert.deepEqual(run.mock.calls[1].arguments, ["git", ["--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=normal"], "/private-path"])
  run.mock.mockImplementation(fail)
  t.mock.timers.tick(1999)
  assert.equal(run.mock.callCount(), 2)
  t.mock.timers.tick(1)
  await setImmediate()
  visible(actions, false)
  assert.equal(options.directorySignal[0](), undefined)
})

test("overlapping polls skip pending checks, location changes and disposal discard results", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] })
  const interval = t.mock.method(globalThis, "clearInterval")
  let directory = "/a"
  let status = Promise.withResolvers<string>()
  const run = t.mock.fn(async (file: string) => file === "tmux" ? "$4" : status.promise)
  const actions = activate({ ...fixture(), location: () => ({ directory }), run })!
  await setImmediate()
  t.mock.timers.tick(4000)
  await setImmediate()
  assert.equal(run.mock.callCount(), 2)
  directory = "/b"
  status.resolve("dirty")
  await setImmediate()
  visible(actions, false)
  directory = "/a"
  visible(actions, false)
  await actions.refresh()
  visible(actions, true)
  directory = "/b"
  visible(actions, false)
  status = Promise.withResolvers<string>()
  t.mock.timers.tick(2000)
  await setImmediate()
  assert.equal(run.mock.callCount(), 6)
  actions.dispose()
  assert.equal(interval.mock.callCount(), 1)
  status.resolve("dirty")
  await setImmediate()
  t.mock.timers.tick(6000)
  visible(actions, false)
  assert.equal(run.mock.callCount(), 6)
})

test("extension diagnostics are independently selected, deduplicated and payload-free", () => {
  const script = `
    import assert from "node:assert/strict"
    import { newPlan } from "../planning-orchestrator/plan.ts"
    assert.throws(() => newPlan({ title: "private-title", stages: [] }, "private-id", "private-branch"))
    import { createSignal } from "solid-js"
    import { activate } from "./availability.ts"
    const options = (${fixture.toString()})()
    const actions = activate({ ...options, run: file => options.run(file) })
    await new Promise(resolve => setImmediate(resolve))
    await actions.refresh()
    options.run = ${fail.toString()}
    await actions.refresh()
    await actions.refresh()
    actions.dispose()
  `
  const editor = "editor-interactions"
  const planner = "planning-orchestrator"
  for (const section of ["", editor, planner, [editor, planner].join(",")]) {
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: import.meta.dirname,
      encoding: "utf8", env: { NODE_DEBUG: section },
    })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout, "")
    assert.doesNotMatch(result.stderr, /private-/)
    const records = result.stderr === "" ? [] : result.stderr.trimEnd().split("\n").map(line => {
      const { time, ...record } = JSON.parse(line)
      assert.equal(time, new Date(time).toISOString())
      return record
    })
    assert.deepEqual(records, [
      ...(section.includes(planner) ? [
        { extension: planner, level: "debug", event: "plan.create.failed", phase: "build" },
      ] : []),
      ...(section.includes(editor) ? [
        ["activation", "active"], ["check", "dirty"], ["refresh", "applied"], ["availability", "visible"],
        ["check", "tmux-failed"], ["availability", "hidden"], ["refresh", "stopped"],
      ].map(([event, state]) => ({ extension: editor, level: "debug", event, state })) : []),
    ])
  }
})
