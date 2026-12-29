import { Buffer } from "node:buffer"
import { execFile } from "node:child_process"
import { hostname } from "node:os"
import { isAbsolute } from "node:path"
import { promisify } from "node:util"
import { Plugin } from "@opencode/plugin/tui"
import { MouseButton } from "@opentui/core"
import { createSignal, Show } from "solid-js"
import { reviewRouting } from "./routing"
import { startQueue } from "./queue"

const exec = promisify(execFile)
const title = "Review changes"
const reviewRootOption = "@opencode-review-root"
const reviewQueueOption = "@opencode-queue"

function run(file: string, args: string[], cwd?: string) {
  return exec(file, args, { cwd, encoding: "utf8", timeout: 5000 }).then(({ stdout }) => stdout)
}

async function findReviewWindow(session: string, root: string, marker: string) {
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

export default Plugin.define({
  id: "editor-interactions",
  setup(context) {
    const tmux = process.env.TMUX
    if (!tmux) return

    const sessionIndex = /,\d+,(\d+)$/.exec(tmux)?.[1]
    const pane = process.env.TMUX_PANE
    const origin = pane && /^%\d+$/.test(pane) ? pane : undefined
    const target = origin ?? (sessionIndex ? `$${sessionIndex}:` : undefined)
    const [changedDirectory, setChangedDirectory] = createSignal<string>()
    let localServer: boolean | undefined
    let refreshing = false
    let opening = false
    let disposed = false

    function currentSessionID() {
      const route = context.ui.router.current()
      return route.type === "session" && /^[a-zA-Z0-9_-]+$/.test(route.sessionID)
        ? route.sessionID
        : undefined
    }

    const routing = reviewRouting(context.client, () => {
      if (disposed) return
      const chat = currentSessionID()
      const directory = currentDirectory()
      if (chat && directory) return { chat, directory }
    })
    const queue = origin ? startQueue(routing.submit) : undefined

    function currentDirectory() {
      const location = context.location
      if (location && !location.workspaceID && isAbsolute(location.directory)) return location.directory
    }

    function available() {
      const directory = currentDirectory()
      return directory !== undefined && directory === changedDirectory()
    }

    async function check(directory: string) {
      if (localServer === undefined) {
        // A remote server may report a directory that also exists on this machine.
        const info = await context.client.server.info({ signal: AbortSignal.timeout(3000) })
        localServer = info.hostname === hostname() && Number.isSafeInteger(info.pid) && info.pid > 0
        if (localServer) {
          try {
            process.kill(info.pid, 0)
          } catch {
            localServer = false
          }
        }
      }
      if (!localServer || disposed) return

      const session = (await run("tmux", [
        "display-message", "-p", ...(target ? ["-t", target] : []), "#{session_id}",
      ])).trim()
      if (!/^\$\d+$/.test(session)) return

      const status = await run("git", ["--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=normal"], directory)
      if (status) return session
    }

    async function refresh() {
      if (refreshing || opening || disposed) return
      refreshing = true
      const directory = currentDirectory()
      const dirty = directory && await check(directory).catch(() => undefined)
      refreshing = false
      if (!disposed && directory === currentDirectory()) setChangedDirectory(dirty ? directory : undefined)
    }

    function showError(message: string) {
      if (!disposed) context.ui.toast.show({ title, message, variant: "error" })
    }

    async function reviewChanges() {
      if (opening || disposed) return
      opening = true
      let failure = "Could not check the current worktree or tmux session."
      try {
        const directory = currentDirectory()
        const chat = currentSessionID()
        const session = directory && await check(directory)
        const root = session && directory &&
          (await run("git", ["rev-parse", "--show-toplevel"], directory)).replace(/\n$/, "")
        if (!session || !root || !isAbsolute(root)) {
          return showError("Review needs a live tmux session and a local worktree with changes.")
        }

        const marker = Buffer.from(root).toString("base64url")
        failure = "Could not look up review windows in the current tmux session."
        let reviewTarget = await findReviewWindow(session, root, marker)
        failure = "Make sure nvim and lazygit are installed and on PATH."
        if (!reviewTarget) await run("which", ["nvim", "lazygit"])

        if (disposed) return
        if (directory !== currentDirectory()) return showError("The active location changed. Try again.")
        if (chat !== currentSessionID()) return showError("The active chat changed. Try again.")

        if (!reviewTarget) {
          // tmux uses the invoking client's cwd for new panes. Keep the path out of tmux's format parser.
          failure = "Could not open the Neovim review window."
          const window = (await run("tmux", [
            "new-window", "-dP", "-t", `${session}:`, "-n", title,
            "-F", "#{window_id}", "env", "nvim",
          ], root)).trim()
          if (!/^@\d+$/.test(window)) return showError(failure)
          reviewTarget = `${session}:${window}`

          failure = "Could not finish setting up the detached review window."
          await run("tmux", ["split-window", "-hd", "-t", reviewTarget, "env", "lazygit"], root)
          if (disposed) return
          if (chat !== currentSessionID()) return showError("The active chat changed. Try again.")
        }

        failure = "Could not link or focus the review window."
        const destination = await routing.open(chat && directory && queue?.path ? { chat, directory } : undefined,
          AbortSignal.timeout(4000))
        if (disposed) return
        if (chat !== currentSessionID() || directory !== currentDirectory()) return showError("Chat or location changed. Try again.")
        if (chat && !destination) showError("Queue disconnected. Verify the chat or active task and reopen Review changes.")
        await run("tmux", [
          "set-option", "-w", "-t", reviewTarget, reviewRootOption, marker,
          ";", "set-option", "-w", "-t", reviewTarget, reviewQueueOption, destination && queue?.path ? `${destination} ${queue.path}` : "",
          ";", "select-window", "-t", reviewTarget,
        ])
      } catch {
        showError(failure)
      } finally {
        opening = false
        void refresh()
      }
    }

    context.keymap.layer(() => ({
      mode: "global",
      commands: available() ? [{
        id: "editor-interactions.neovim",
        title: "Neovim",
        palette: true,
        slash: { name: "neovim" },
        run: reviewChanges,
      }] : [],
    }))

    function EditorInteractions() {
      const [hovered, setHovered] = createSignal(false)
      const state = () => hovered() ? "hovered" : "base"

      return (
        <box flexDirection="column" gap={1}>
          <text selectable={false} fg={context.theme.text.base}><b>Editor Interactions</b></text>
          <box
            alignSelf="flex-start"
            paddingX={1}
            backgroundColor={context.theme.background.action.primary[state()]}
            onMouseOver={() => setHovered(true)}
            onMouseOut={() => setHovered(false)}
            onMouseUp={(event) => {
              if (event.button !== MouseButton.LEFT || event.isDragging) return
              event.stopPropagation()
              void reviewChanges()
            }}
          >
            <text selectable={false} fg={context.theme.text.action.primary[state()]}>
              <b>Open in Neovim ↗</b>
            </text>
          </box>
        </box>
      )
    }

    const removeSlot = context.ui.slot({
      append: "sidebar.content",
      render: () => (
        <Show when={available()}>
          <EditorInteractions />
        </Show>
      ),
    })

    void refresh()
    const timer = setInterval(() => void refresh(), 2000)
    return () => {
      disposed = true
      queue?.dispose()
      clearInterval(timer)
      removeSlot()
    }
  },
})
