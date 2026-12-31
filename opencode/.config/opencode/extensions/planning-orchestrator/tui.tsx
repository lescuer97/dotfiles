import { Plugin } from "@opencode/plugin/tui"
import { MouseButton } from "@opentui/core"
import { For, Show } from "solid-js"
import { setupView, activate, statusForeground, type View, type Open } from "./view.ts"

function makeEntry(context: Plugin.Context, open: Open) {
  return function Entry(props: { id?: string; root: boolean; text: string; status: string }) {
    return (
      <box
        onMouseUp={(event) => {
          activate(
            props,
            event.button === MouseButton.LEFT && !event.isDragging,
            () => event.stopPropagation(),
            open,
          )
        }}
      >
        <text fg={statusForeground(props.status, context.theme.text)} selectable={false}>
          {props.text}
          {props.id ? " ↗" : ""}
        </text>
      </box>
    )
  }
}

function sidebar(context: Plugin.Context, { sidebarPlan }: View, open: Open) {
  const Entry = makeEntry(context, open)
  const foreground = (status: string) => statusForeground(status, context.theme.text)
  return context.ui.slot({
    append: "sidebar.content",
    render: (input) => (
      <Show when={sidebarPlan(input.sessionID)} keyed>
        {(value) => (
          <box flexDirection="column" gap={1}>
            <box>
              <text fg={foreground(value.status)}>
                <b>{value.title}</b>
              </text>
              <text fg={foreground(value.status)}>{value.progress}</text>
            </box>
            <For each={value.stages}>
              {(stage) => (
                <box flexDirection="column">
                  <Entry {...stage.entry} text={stage.text} status={stage.status} />
                  <text fg={foreground(stage.status)}>{stage.description}</text>
                  <Show when={stage.issue}>
                    <text fg={foreground(stage.status)}>{stage.issue}</text>
                  </Show>
                  <Show when={stage.worktree_path}>
                    <text fg={foreground(stage.status)}>{stage.worktree_path}</text>
                  </Show>
                  <box paddingLeft={2} flexDirection="column">
                    <For each={stage.tasks}>
                      {(task) => <Entry {...task.entry} text={task.text} status={task.status} />}
                    </For>
                  </box>
                </box>
              )}
            </For>
          </box>
        )}
      </Show>
    ),
  })
}
export default Plugin.define({
  id: "planning-orchestrator",
  setup(context) {
    const { view, open } = setupView(context)
    const removeSlot = sidebar(context, view, open)
    return () => {
      view.dispose()
      removeSlot()
    }
  },
})
