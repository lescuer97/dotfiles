import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath } from "node:url"

const config = fileURLToPath(new URL("./lazygit.yml", import.meta.url))
function prompt(screen: string) {
  const match = /^(.*?)(╭─Enter ref:─+╮).*\n(.*)\n(.*)$/m.exec(screen)
  if (!match) return
  const [, prefix, title, input, bottom] = match
  const field = input.slice(prefix.length, prefix.length + title.length)
  if (field.startsWith("│") && field.endsWith("│") &&
      bottom.startsWith(`╰${"─".repeat(title.length - 2)}╯`, prefix.length)) return field.slice(1, -1)
}

export async function startLazygitDiff(
  run: (file: string, args: string[], cwd?: string) => Promise<string>,
  target: string,
  root: string,
  revision: string,
  stale: () => boolean,
): Promise<void> {
  function check() {
    if (stale()) throw new Error("Stale comparison")
  }
  check()
  const pane = (await run("tmux", [
    "split-window", "-hdP", "-F", "#{pane_id}", "-t", target,
    "env", "lazygit", "--override-config-file", config, "status",
  ], root)).trim()
  if (!/^%\d+$/.test(pane)) throw new Error("Invalid comparison pane")

  async function step(state: string, matches: (screen: string) => boolean, ...keys: string[]) {
    const deadline = Date.now() + 2000
    for (;;) {
      check()
      const output = (await run("tmux", [
        "capture-pane", "-p", "-t", pane, ";", "display-message", "-p", "-t", pane,
        "#{session_id}:#{window_id} #{pane_id} #{pane_dead} #{pane_current_command}",
      ])).trimEnd()
      check()
      const end = output.lastIndexOf("\n")
      if (output.slice(end + 1) !== `${target} ${pane} 0 lazygit`) throw new Error("Unexpected comparison pane")
      if (matches(output.slice(0, end))) {
        if (keys.length) await run("tmux", ["send-keys", "-t", pane, ...keys])
        return
      }
      if (Date.now() >= deadline) throw new Error(`Lazygit did not show ${state}`)
      await delay(40)
    }
  }

  // In Files, the first menu item can instead compare just the selected file.
  await step("Files", screen => /╭─\[2\]─Files/.test(screen) && !/Confirm:|Close\/Cancel:/.test(screen), "0")
  await step("main panel", screen => /^╭─\[0\]─/.test(screen) && !screen.includes("╭─[2]─Files"), "W")
  await step("diff menu", screen => /╭─Diffing─+╮.*\n.*│Enter ref to diff +│/.test(screen), "Enter")
  await step("empty ref prompt", screen => prompt(screen)?.trim() === "", "-l", revision)
  await step("comparison ref", screen => {
    // The single-line input scrolls horizontally, leaving one cell for the cursor.
    const field = prompt(screen)
    return !!field && field.length > 12 && field.trim() === revision.slice(1 - field.length)
  }, "Enter")
  await step("comparison output", screen => {
    const lines = screen.split("\n")
    const command = lines.slice(1, 10).map(line => line.slice(1, -1)).join("").replaceAll(" ", "")
    return /^╭─\[0\]─Diff─/.test(screen) && command.startsWith(`Showingoutputfor:gitdiff--stat-p${revision}--`)
  })
}
