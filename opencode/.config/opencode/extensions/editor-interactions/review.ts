import { Buffer } from "node:buffer"
import { isAbsolute } from "node:path"
import { editorLogger as logger } from "../shared/log.ts"
import type { reviewRouting } from "./routing"
import { startLazygitDiff } from "./lazygit.ts"

export const title = "Review changes"
const reviewRootOption = "@opencode-review-root"
const reviewModeOption = "@opencode-review-mode"
const reviewQueueOption = "@opencode-queue"

type Run = (file: string, args: string[], cwd?: string) => Promise<string>

async function findReviewWindow(run: Run, session: string, root: string, marker: string) {
  logger.debug("review.lookup")
  const option = `#{${reviewRootOption}}`
  const windows = (await run("tmux", [
    "list-windows", "-t", session, "-F",
    `#{window_id} #{==:${option},${marker}} #{==:${option},} #{==:#{window_name},${title}} #{window_panes} #{${reviewModeOption}}`,
  ])).split("\n").map((line) => line.split(" ")).filter(([window, , , , , mode]) => /^@\d+$/.test(window) && !mode)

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
  check: (directory: string) => Promise<{ session: string; clean?: boolean; review?: { root: string; revision: string } } | void>
  startDiff?: typeof startLazygitDiff
  refresh: () => void
  showError: (message: string) => void
  disposed: () => boolean
  open: ReturnType<typeof reviewRouting>["open"]
  socket: () => string | undefined
}) {
  const { run, currentDirectory, currentSessionID, check, refresh, showError, disposed, open } = options
  const startDiff = options.startDiff ?? startLazygitDiff
  let opening = false
  async function reviewChanges(diff = false) {
    if (opening || disposed()) return logger.debug("review.skipped")
    opening = true
    let phase = "check"
    let detached: string | undefined
    let cancelled = false
    let failure = "Could not check the current worktree or tmux session."
    try {
      const directory = currentDirectory()
      const chat = currentSessionID()
      function stale() {
        if (disposed()) {
          cancelled = true
          logger.debug("review.disposed")
          return true
        }
        const moved = directory !== currentDirectory()
        if (!moved && chat === currentSessionID()) return false
        cancelled = true
        logger.debug(moved ? "review.location-changed" : "review.chat-changed")
        showError(moved ? "The active location changed. Try again." : "The active chat changed. Try again.")
        return true
      }
      const result = directory ? await check(directory) : undefined
      if (stale()) return
      const session = result?.session
      const stage = result?.review
      if (!diff && result?.clean) return showError("No local changes to review.")
      const root = stage?.root ?? (session && directory &&
        (await run("git", ["rev-parse", "--show-toplevel"], directory)).replace(/\n$/, ""))
      if (!session || !root || !isAbsolute(root)) {
        logger.error("review.unavailable")
        return showError("Review needs a live tmux session and a valid local Git worktree or stage comparison.")
      }

      const marker = Buffer.from(root).toString("base64url")
      failure = "Could not look up review windows in the current tmux session."
      phase = "lookup"
      const [mode, name] = diff
        ? stage ? ["wp:diff", "WP Diffview"] : ["diff", "Diffview"]
        : stage ? ["wp:pair", "WP review"] : [undefined, title]
      let reviewTarget = mode ? undefined : await findReviewWindow(run, session, root, marker)
      phase = "executables"
      failure = diff ? "Make sure nvim is installed and on PATH." : "Make sure nvim and lazygit are installed and on PATH."
      if (!reviewTarget) await run("which", diff ? ["nvim"] : ["nvim", "lazygit"])

      if (stale()) return

      if (!reviewTarget) {
        // tmux uses the invoking client's cwd for new panes. Keep the path out of tmux's format parser.
        failure = "Could not open the Neovim review window."
        phase = "create"
        const window = (await run("tmux", [
          "new-window", "-dP", "-t", `${session}:`, "-n", name,
          "-F", "#{window_id}", "env", "nvim",
          ...(diff ? ["-c", stage ? `DiffviewOpen ${stage.revision}` : "DiffviewOpen"] : []),
        ], root)).trim()
        if (!/^@\d+$/.test(window)) {
          logger.error("review.create-failed")
          return showError(failure)
        }
        logger.debug("review.created")
        reviewTarget = `${session}:${window}`

        failure = "Could not finish setting up the detached review window."
        phase = "split"
        if (mode) detached = reviewTarget
        if (stage && !diff) {
          failure = "Could not start Lazygit comparison. Check Lazygit and its configuration, or try /nvimdiff."
          await startDiff(run, reviewTarget, root, stage.revision, stale)
        } else if (!diff) {
          await run("tmux", ["split-window", "-hd", "-t", reviewTarget, "env", "lazygit"], root)
          logger.debug("review.split")
        }
        if (stale()) return
      } else logger.debug("review.reused")

      failure = "Could not link or focus the review window."
      phase = "route"
      const destination = await open(chat && directory && options.socket() ? { chat, directory } : undefined,
        AbortSignal.timeout(4000))
      if (stale()) return
      const socket = options.socket()
      if (!stage && chat && (!destination || !socket)) showError("Queue disconnected. Verify the chat or active task and reopen Review changes.")
      phase = "link-focus"
      // Once focus is attempted a timeout cannot tell us whether the window is still detached.
      detached = undefined
      await run("tmux", [
        ...(mode ? ["set-option", "-w", "-t", reviewTarget, reviewModeOption, mode, ";"] : []),
        "set-option", "-w", "-t", reviewTarget, reviewRootOption, marker,
        ";", "set-option", "-w", "-t", reviewTarget, reviewQueueOption, destination && socket ? `${destination} ${socket}` : "",
        ";", "select-window", "-t", reviewTarget,
      ])
      logger.debug(destination && socket ? "review.linked" : "review.cleared")
      logger.debug("review.focused")
    } catch {
      if (cancelled) return
      logger.error(`review.${phase}-failed`)
      showError(failure)
    } finally {
      if (detached) await run("tmux", ["kill-window", "-t", detached]).catch(() => logger.error("review.cleanup-failed"))
      opening = false
      void refresh()
    }
  }
  return { reviewChanges, opening: () => opening }
}
