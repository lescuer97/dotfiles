import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import test from "node:test"
import { createReview } from "./review.ts"

function fixture() {
  const calls: string[][] = []
  const errors: string[] = []
  const routes: unknown[] = []
  const state = {
    chat: "passive" as string | undefined, directory: "/private tree/sub", disposed: false,
    destination: "active" as string | undefined, socket: "/secret/socket",
    windows: "", fail: "", clean: false, during: (_step: string) => {},
    stage: undefined as { root: string; revision: string } | undefined,
  }
  const review = createReview({
    currentSessionID: () => state.chat,
    currentDirectory: () => state.directory,
    disposed: () => state.disposed,
    socket: () => state.socket,
    check: async () => state.fail === "check" ? undefined : { session: "$7", review: state.stage, clean: state.clean },
    startDiff: async (_, target, root, revision) => {
      calls.push(["comparison", root, target, revision])
      if (state.fail === "comparison") throw new Error("private")
    },
    refresh: () => {},
    showError: message => errors.push(message),
    open: async route => {
      routes.push(route)
      state.during("route")
      return route && state.destination
    },
    run: async (file, args, cwd) => {
      calls.push([file, cwd ?? "", ...args])
      const step = file === "tmux" ? args[0] : file
      state.during(step)
      if (step === state.fail) throw new Error("sensitive user text")
      switch (step) {
        case "git": return "/private tree\n"
        case "list-windows": return state.windows
        case "list-panes": return "0 lazygit /private tree\n0 nvim /private tree\n"
        case "new-window": return "@8\n"
        default: return ""
      }
    },
  })
  return { ...review, state, calls, errors, routes }
}

function focus(window: string, link: string, mode?: string) {
  const target = `$7:${window}`
  return ["tmux", "",
    ...(mode ? ["set-option", "-w", "-t", target, "@opencode-review-mode", mode, ";"] : []),
    "set-option", "-w", "-t", target, "@opencode-review-root",
    Buffer.from("/private tree").toString("base64url"),
    ";", "set-option", "-w", "-t", target, "@opencode-queue", link,
    ";", "select-window", "-t", target]
}

test("overlapping clicks create one detached pair and link the resolved worker", async () => {
  const f = fixture()
  await Promise.all([f.reviewChanges(), f.reviewChanges()])
  assert.deepEqual(f.routes, [{ chat: "passive", directory: f.state.directory }])
  assert.deepEqual(f.calls.slice(2), [
    ["which", "", "nvim", "lazygit"],
    ["tmux", "/private tree", "new-window", "-dP", "-t", "$7:", "-n", "Review changes", "-F", "#{window_id}", "env", "nvim"],
    ["tmux", "/private tree", "split-window", "-hd", "-t", "$7:@8", "env", "lazygit"],
    focus("@8", "active /secret/socket"),
  ])
  assert.equal(f.opening(), false)
  assert.deepEqual(f.errors, [])
})

test("stage pairs open a fresh comparison with a queue link", async () => {
  const f = fixture()
  const revision = "a".repeat(40) + ".." + "b".repeat(40)
  f.state.stage = { root: "/private tree", revision }
  f.state.windows = "@3 1 0 0 2"
  await f.reviewChanges()
  assert.deepEqual(f.calls[1].slice(-2), ["env", "nvim"])
  assert.deepEqual(f.calls[2], ["comparison", "/private tree", "$7:@8", revision])
  assert.deepEqual(f.calls[3], focus("@8", "active /secret/socket", "wp:pair"))
  assert.deepEqual(f.errors, [])
})

test("nvimdiff opens fresh windows with a revision only for stages", async () => {
  const f = fixture()
  f.state.windows = "@3 1 0 0 2"
  const revision = "a".repeat(40) + ".." + "b".repeat(40)
  for (const stage of [true, false]) {
    f.state.stage = stage ? { root: "/private tree", revision } : undefined
    f.state.destination = stage ? undefined : "active"
    f.state.clean = !stage
    f.calls.length = 0
    await f.reviewChanges(true)
    assert.deepEqual(f.calls, [
      ...stage ? [] : [["git", f.state.directory, "rev-parse", "--show-toplevel"]],
      ["which", "", "nvim"],
      ["tmux", "/private tree", "new-window", "-dP", "-t", "$7:", "-n", stage ? "WP Diffview" : "Diffview",
        "-F", "#{window_id}", "env", "nvim", "-c", stage ? `DiffviewOpen ${revision}` : "DiffviewOpen"],
      focus("@8", stage ? "" : "active /secret/socket", stage ? "wp:diff" : "diff"),
    ])
  }
  assert.deepEqual(f.errors, [])
  f.calls.length = 0
  await f.reviewChanges()
  assert.deepEqual(f.calls, [])
})

test("ordinary review excludes WP and diff windows even with matching encoded roots or legacy panes", async () => {
  const f = fixture()
  f.state.windows = "@1 1 0 0 2 wp:pair\n@2 1 0 0 1 wp:diff\n@3 0 1 1 2 wp:pair\n@4 1 0 0 1 diff\n"
  await f.reviewChanges()
  assert.match(f.calls[1].at(-1)!, /#\{@opencode-review-mode\}$/)
  assert.equal(f.calls.some(c => c.includes("list-panes")), false)
  assert.deepEqual(f.calls.at(-1), focus("@8", "active /secret/socket"))
})

test("invalid diff and failed Lazygit setup never focus or queue", async () => {
  const f = fixture()
  f.state.fail = "check"
  await f.reviewChanges(true)
  assert.deepEqual(f.calls, [])
  f.state.stage = { root: "/private tree", revision: "a".repeat(40) }
  f.state.fail = "comparison"
  await f.reviewChanges()
  assert.match(f.errors[1], /Lazygit.*\/nvimdiff/)
  assert.deepEqual(f.calls.at(-1), ["tmux", "", "kill-window", "-t", "$7:@8"])
  assert.deepEqual(f.routes, [])
})

test("marked and legacy matches reuse the current session window for ordinary chats", async () => {
  for (const marked of [true, false]) {
    const f = fixture()
    f.state.windows = marked ? "@3 1 0 0 2\n" : "@3 0 1 1 2\n"
    f.state.chat = f.state.destination = "ordinary"
    await f.reviewChanges()
    assert.deepEqual(f.calls.map(c => c[2]), ["rev-parse", "list-windows", ...marked ? [] : ["list-panes"], "set-option"])
    assert.deepEqual(f.calls[1].slice(3, 5), ["-t", "$7"])
    assert.deepEqual(f.calls.at(-1), focus("@3", "ordinary /secret/socket"))
  }
})

test("review-only fallback clears stale links and warns only in chat", async () => {
  for (const missing of ["chat", "socket", "destination"]) {
    const f = fixture()
    f.state.windows = "@3 1 0 0 2"
    if (missing === "chat") f.state.chat = undefined
    if (missing === "socket") f.state.socket = ""
    if (missing === "destination") f.state.destination = undefined
    await f.reviewChanges()
    assert.deepEqual(f.calls.at(-1), focus("@3", ""))
    assert.equal(f.errors.length, missing === "chat" ? 0 : 1)
  }
})

test("missing executables surface an actionable error before creation", async () => {
  const f = fixture()
  f.state.fail = "which"
  await f.reviewChanges()
  assert.match(f.errors[0], /nvim and lazygit/)
  assert.deepEqual(f.calls.at(-1), ["which", "", "nvim", "lazygit"])
  assert.deepEqual(f.routes, [])
})

test("stale checks, split or routing never link or focus", async () => {
  for (const step of ["which", "split-window", "route"]) {
    for (const change of ["chat", "directory", "disposed"] as const) {
      const f = fixture()
      f.state.during = current => {
        if (current !== step) return
        if (change === "disposed") f.state.disposed = true
        else f.state[change] = "different"
      }
      await f.reviewChanges()
      assert.equal(f.routes.length, step === "route" ? 1 : 0)
      assert.equal(f.calls.some(c => c.includes("select-window") || c.includes("set-option")), false)
      assert.equal(f.errors.length, change === "disposed" ? 0 : 1)
    }
  }
})

test("review diagnostics are opt-in JSON with only safe event categories", () => {
  const script = `
    import { createReview } from "./review.ts"
    const f = (${fixture.toString()})()
    await f.reviewChanges()
    f.state.windows = "@3 1 0 0 2"
    f.state.destination = undefined
    await f.reviewChanges()
    f.state.fail = "list-windows"
    await f.reviewChanges()
  `
  for (const section of ["", "editor-interactions"]) {
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: import.meta.dirname, encoding: "utf8", env: { NODE_DEBUG: section },
    })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout, "")
    if (!section) {
      assert.equal(result.stderr, "")
      continue
    }
    const events = result.stderr.trim().split("\n").map(line => {
      const entry = JSON.parse(line)
      assert.deepEqual(entry, {
        time: new Date(entry.time).toISOString(),
        extension: "editor-interactions",
        level: entry.event === "review.lookup-failed" ? "error" : "debug",
        event: entry.event,
      })
      return entry.event
    })
    assert.deepEqual(events, [
      "review.lookup", "review.created", "review.split", "review.linked", "review.focused",
      "review.lookup", "review.reused", "review.cleared", "review.focused",
      "review.lookup", "review.lookup-failed",
    ])
  }
})
