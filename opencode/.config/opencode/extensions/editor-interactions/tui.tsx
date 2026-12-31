import { execFile } from "node:child_process"
import { hostname } from "node:os"
import { promisify } from "node:util"
import { Plugin } from "@opencode/plugin/tui"
import { MouseButton } from "@opentui/core"
import { createComputed, createSignal, Show } from "solid-js"
import { reviewRouting, stageReview } from "./routing"
import { startQueue } from "./queue"
import { activate, type Visibility } from "./availability"
import { createReview, title } from "./review"

const exec = promisify(execFile)

function run(file: string, args: string[], cwd?: string) {
  return exec(file, args, { cwd, encoding: "utf8", timeout: 5000 }).then(({ stdout }) => stdout)
}

export default Plugin.define({
  id: "editor-interactions",
  setup(context) {
    let disposed = false
    let opening = () => false
    const actions = activate({
      // The signal must share the renderer's Solid runtime.
      visibility: createSignal<Visibility>(),
      currentSessionID,
      stageReview: (chat, directory) => stageReview(context.client, { chat, directory }, AbortSignal.timeout(4000)),
      tmux: process.env.TMUX,
      pane: process.env.TMUX_PANE,
      location: () => context.location,
      info: () => context.client.server.info({ signal: AbortSignal.timeout(3000) }),
      hostname,
      probe: (pid) => process.kill(pid, 0),
      run,
      opening: () => opening(),
      review: diff => review.reviewChanges(diff),
    })
    if (!actions) return
    const { origin, currentDirectory, check, refresh, available } = actions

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

    function showError(message: string) {
      if (!disposed) context.ui.toast.show({ title, message, variant: "error" })
    }

    const review = createReview({
      run, currentDirectory, currentSessionID, check, refresh, showError,
      disposed: () => disposed, open: routing.open, socket: () => queue?.path,
    })
    opening = review.opening

    createComputed(actions.invalidate)
    context.keymap.layer(() => ({ mode: "global", commands: actions.commands() }))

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
              void review.reviewChanges()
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

    return () => {
      disposed = true
      actions.dispose()
      queue?.dispose()
      removeSlot()
    }
  },
})
