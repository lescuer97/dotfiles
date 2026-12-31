import assert from "node:assert/strict"
import test from "node:test"
import { startLazygitDiff } from "./lazygit.ts"

const sha = "a".repeat(40)
const identity = "$7:@8 %9 0 lazygit"
const menu = "│╭─Diffing────────────────╮│\n││Enter ref to diff       ││"
const prompt = (text: string) =>
  `│╭─Enter ref:──────────╮│\n││${text.slice(-20).padEnd(21)}││\n│╰─────────────────────╯│`

function fixture(revision = sha) {
  const keys: string[][] = []
  const screens = [
    "╭─[2]─Files - Worktrees─╮",
    "╭─[0]─Unstaged changes─╮",
    menu,
    prompt(""),
    prompt(revision),
    `╭─[0]─Diff──╮\n│Showing output for: git diff --stat -p │\n│${revision.slice(0, 30)}▐\n│${revision.slice(30)} -- │`,
  ]
  const state = { identity, stale: false, stop: -1 }
  async function run(file: string, args: string[], cwd?: string) {
    assert.equal(file, "tmux")
    if (args[0] === "split-window") {
      assert.equal(cwd, "/repo")
      assert.deepEqual(args.slice(1, 9), ["-hdP", "-F", "#{pane_id}", "-t", "$7:@8", "env", "lazygit", "--override-config-file"])
      assert.equal(args.at(-1), "status")
      return "%9\n"
    }
    assert.equal(args[args.indexOf("-t") + 1], "%9")
    if (args[0] === "capture-pane") {
      if (keys.length === state.stop) state.stale = true
      return `${screens[keys.length]}\n${state.identity}\n`
    }
    assert.equal(args[0], "send-keys")
    keys.push(args.slice(3))
    return ""
  }
  return { keys, screens, state, start: () => startLazygitDiff(run, "$7:@8", "/repo", revision, () => state.stale) }
}

test("focuses main before diffing and checks scrolling input and wrapped output", async () => {
  for (const size of [40, 64]) {
    const ref = "b".repeat(size)
    for (const revision of [ref, `${ref}..${"c".repeat(size)}`]) {
      const f = fixture(revision)
      await f.start()
      assert.deepEqual(f.keys, [["0"], ["W"], ["Enter"], ["-l", revision], ["Enter"]])
    }
  }
})

test("wrong pane, window or process receives no input", async () => {
  for (const identity of ["$7:@8 %1 0 lazygit", "$7:@1 %9 0 lazygit", "$7:@8 %9 0 zsh"]) {
    const f = fixture()
    f.state.identity = identity
    await assert.rejects(f.start(), /Unexpected comparison pane/)
    assert.deepEqual(f.keys, [])
  }
})

test("stale capture prevents the next input", async () => {
  for (let stop = 0; stop < 6; stop++) {
    const f = fixture()
    f.state.stop = stop
    await assert.rejects(f.start(), /Stale/)
    assert.equal(f.keys.length, stop)
  }
})

test("unexpected menu, prompt, echoed ref or result time out without further input", async () => {
  await Promise.all([
    menu.replace("Diffing", "Other"),
    prompt("").replace("╯", " "),
    prompt("b".repeat(40)),
    "╭─[0]─Diff──╮\n│No changed files│",
  ].map(async (screen, i) => {
    const f = fixture()
    f.screens[i + 2] = screen
    await assert.rejects(f.start(), /did not show/)
    assert.equal(f.keys.length, i + 2)
  }))
})
