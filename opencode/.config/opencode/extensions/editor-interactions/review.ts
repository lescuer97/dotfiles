import { Buffer } from "node:buffer"
import { isAbsolute } from "node:path"
import { debuglog } from "node:util"
import type { reviewRouting } from "./routing"

export const title = "Review changes"
const reviewRootOption = "@opencode-review-root"
const reviewQueueOption = "@opencode-queue"

const debug = debuglog("editor-interactions")
function report(event: string, level = "debug") {
  if (debug.enabled) process.stderr.write(JSON.stringify({ time: new Date().toISOString(), level, event }) + "\n")
}

type Run = (file: string, args: string[], cwd?: string) => Promise<string>

async function findReviewWindow(run: Run, session: string, root: string, marker: string) {
  report("review.lookup")
  const option = `#{${reviewRootOption}}`
  const windows = (await run("tmux", [
    "list-windows", "-t", session, "-F",
    `#{window_id} #{==:${option},${marker}} #{==:${option},} #{==:#{window_name},${title}} #{window_panes}`,
  ])).split("\n").map((line) => line.split(" ")).filter(([window]) => /^@\d+$/.test(window))

  const marked = windows.find(([, matches]) => matches === "1")
  if (marked) return `${session}:${marked[0]}`

  // The legacy pane listing uses newline delimiters; only match unambiguous paths.
  if (root.includes("\n")) return
  for (const [window, , unmarked, named, count] of windows) {
    if (unmarked !== "1" || named !== "1" || count !== "2") continue
    const target = `${session}:${window}`
    const panes = await run("tmux", [
      "list-panes", "-t", target, "-F", "#{pane_dead} #{pane_current_command} #{pane_current_path}",
    ])
    const nvim = `0 nvim ${root}\n`
    const lazygit = `0 lazygit ${root}\n`
    if (panes === nvim + lazygit || panes === lazygit + nvim) return target
  }
}

export function createReview(options: {
  run: Run
  currentDirectory: () => string | undefined
  currentSessionID: () => string | undefined
  check: (directory: string) => Promise<string | void>
  refresh: () => void
  showError: (message: string) => void
  disposed: () => boolean
  open: ReturnType<typeof reviewRouting>["open"]
  socket: () => string | undefined
}) {
  const { run, currentDirectory, currentSessionID, check, refresh, showError, disposed, open } = options
  let opening = false
  async function reviewChanges() {
    if (opening || disposed()) return report("review.skipped")
    opening = true
    let phase = "check"
    let failure = "Could not check the current worktree or tmux session."
    try {
      const directory = currentDirectory()
      const chat = currentSessionID()
      function stale() {
        if (disposed()) {
          report("review.disposed")
          return true
        }
        const moved = directory !== currentDirectory()
        if (!moved && chat === currentSessionID()) return false
        report(moved ? "review.location-changed" : "review.chat-changed")
        showError(moved ? "The active location changed. Try again." : "The active chat changed. Try again.")
        return true
      }
      const session = directory && await check(directory)
      if (stale()) return
      const root = session && directory &&
        (await run("git", ["rev-parse", "--show-toplevel"], directory)).replace(/\n$/, "")
      if (!session || !root || !isAbsolute(root)) {
        report("review.unavailable", "error")
        return showError("Review needs a live tmux session and a local worktree with changes.")
      }

      const marker = Buffer.from(root).toString("base64url")
      failure = "Could not look up review windows in the current tmux session."
      phase = "lookup"
      let reviewTarget = await findReviewWindow(run, session, root, marker)
      phase = "executables"
      failure = "Make sure nvim and lazygit are installed and on PATH."
      if (!reviewTarget) await run("which", ["nvim", "lazygit"])

      if (stale()) return

      if (!reviewTarget) {
        // tmux uses the invoking client's cwd for new panes. Keep the path out of tmux's format parser.
        failure = "Could not open the Neovim review window."
        phase = "create"
        const window = (await run("tmux", [
          "new-window", "-dP", "-t", `${session}:`, "-n", title,
          "-F", "#{window_id}", "env", "nvim",
        ], root)).trim()
        if (!/^@\d+$/.test(window)) {
          report("review.create-failed", "error")
          return showError(failure)
        }
        report("review.created")
        reviewTarget = `${session}:${window}`

        failure = "Could not finish setting up the detached review window."
        phase = "split"
        await run("tmux", ["split-window", "-hd", "-t", reviewTarget, "env", "lazygit"], root)
        report("review.split")
        if (stale()) return
      } else report("review.reused")

      failure = "Could not link or focus the review window."
      phase = "route"
      const destination = await open(chat && directory && options.socket() ? { chat, directory } : undefined,
        AbortSignal.timeout(4000))
      if (stale()) return
      const socket = options.socket()
      if (chat && (!destination || !socket)) showError("Queue disconnected. Verify the chat or active task and reopen Review changes.")
      phase = "link-focus"
      await run("tmux", [
        "set-option", "-w", "-t", reviewTarget, reviewRootOption, marker,
        ";", "set-option", "-w", "-t", reviewTarget, reviewQueueOption, destination && socket ? `${destination} ${socket}` : "",
        ";", "select-window", "-t", reviewTarget,
      ])
      report(destination && socket ? "review.linked" : "review.cleared")
      report("review.focused")
    } catch {
      report(`review.${phase}-failed`, "error")
      showError(failure)
    } finally {
      opening = false
      void refresh()
    }
  }
  return { reviewChanges, opening: () => opening }
}
