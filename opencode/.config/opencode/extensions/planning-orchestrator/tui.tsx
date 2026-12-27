import { Plugin } from "@opencode/plugin/tui"
import { MouseButton } from "@opentui/core"
import { createEffect, createRoot, createSignal, For, Show } from "solid-js"
import { Planning } from "./rpc.ts"

function watchPlugins(
  context: Plugin.Context,
  current: () => string | undefined,
  available: () => boolean,
  invalidate: () => void,
) {
  return context.data.on("plugin.updated", (event) => {
    const sessionID = current()
    if (!sessionID || available()) return
    const location =
      context.data.session.get(sessionID)?.location ??
      context.location ??
      context.data.location.default()
    if (!event.location || event.location.directory === location.directory) invalidate()
  })
}

function currentSession(context: Plugin.Context) {
  const route = context.ui.router.current()
  return route.type === "session" ? route.sessionID : undefined
}

function watchPlan(context: Plugin.Context) {
  const current = () => currentSession(context)
  const rpc = context.client.rpc(Planning)
  type Plan = NonNullable<Awaited<ReturnType<typeof rpc.overview>>["plan"]>
  const [plan, setPlan] = createSignal<Plan | null>(null)
  let request = 0
  let available = false

  const [revision, invalidate] = createSignal(0)
  const unsubscribe = rpc.events.on("updated", ({ data }) => {
    if (data.sessionID === current()) invalidate((n) => n + 1)
  })
  const unsubscribePlugins = watchPlugins(
    context,
    current,
    () => available,
    () => invalidate((n) => n + 1),
  )
  const dispose = createRoot((stop) => {
    let previous: string | undefined
    let lastRevision = -1
    createEffect(() => {
      const sessionID = current()
      const session = sessionID ? context.data.session.get(sessionID) : undefined
      const location = session?.location ?? context.location ?? context.data.location.default()
      const key = JSON.stringify([sessionID, !!session, location.directory])
      const update = revision()
      if (previous === key && lastRevision === update) return
      if (previous !== key) {
        available = false
        setPlan(null)
      }
      previous = key
      lastRevision = update
      const version = ++request
      if (!sessionID) return
      async function refresh(sessionID: string) {
        if (version !== request) return
        const result = await rpc.overview({ sessionID }, { location }).catch(() => null)
        if (version !== request || sessionID !== current()) return
        available = result !== null
        setPlan(result?.plan ?? null)
      }
      queueMicrotask(() => {
        void refresh(sessionID)
      })
    })
    return stop
  })

  return {
    plan,
    current,
    dispose() {
      request++
      dispose()
      unsubscribe()
      unsubscribePlugins()
    },
  }
}

type View = ReturnType<typeof watchPlan>
type Plan = NonNullable<ReturnType<View["plan"]>>

function progress(value: Plan) {
  const done = value.stages.filter(
    (stage) => stage.status === "DONE" || stage.status === "MERGED",
  ).length
  return `${value.status} · ${done}/${value.stages.length} stages`
}

function registerCommand(context: Plugin.Context, { plan }: View, open: Open) {
  const { ui } = context
  async function choose() {
    const value = plan()
    if (!value) return
    const options = value.stages.flatMap((stage) => [
      {
        title: stage.name,
        description: [stage.description, stage.issue, stage.worktree_path]
          .filter(Boolean)
          .join(" · "),
        footer: stage.status,
        value: { id: stage.session_id, root: true },
        disabled: !stage.session_id,
      },
      ...stage.tasks.map((task) => ({
        title: `${stage.name} › ${task.name} · ${task.agent}`,
        description: task.purpose,
        footer: task.status,
        value: { id: task.session_id, root: false },
        disabled: !task.session_id,
      })),
    ])
    const target = await ui.dialog.select({
      title: `${value.title} · ${progress(value)}`,
      options,
    })
    if (target?.id) open(target.id, target.root)
  }

  context.keymap.layer(() => ({
    mode: "global",
    commands: plan()
      ? [
          {
            id: "planning-orchestrator.sessions",
            title: "Open plan stage or task",
            palette: true,
            run: choose,
          },
        ]
      : [],
  }))
}
type Open = (sessionID: string, root: boolean) => void
function makeEntry(context: Plugin.Context, open: Open) {
  return function Entry(props: { id?: string; root: boolean; text: string }) {
    return (
      <box
        onMouseUp={(event) => {
          if (!props.id || event.button !== MouseButton.LEFT || event.isDragging) return
          event.stopPropagation()
          open(props.id, props.root)
        }}
      >
        <text fg={context.theme.text.base} selectable={false}>
          {props.text}
          {props.id ? " ↗" : ""}
        </text>
      </box>
    )
  }
}

function sidebar(context: Plugin.Context, { plan, current }: View, open: Open) {
  const Entry = makeEntry(context, open)
  return context.ui.slot({
    append: "sidebar.content",
    render: (input) => (
      <Show when={input.sessionID === current() && plan()} keyed>
        {(value) => (
          <box flexDirection="column" gap={1}>
            <box>
              <text>
                <b>{value.title}</b>
              </text>
              <text>{progress(value)}</text>
            </box>
            <For each={value.stages}>
              {(stage) => (
                <box flexDirection="column">
                  <Entry root id={stage.session_id} text={`${stage.status} · ${stage.name}`} />
                  <text>{stage.description}</text>
                  <Show when={stage.issue}>
                    <text>{stage.issue}</text>
                  </Show>
                  <Show when={stage.worktree_path}>
                    <text>{stage.worktree_path}</text>
                  </Show>
                  <box paddingLeft={2} flexDirection="column">
                    <For each={stage.tasks}>
                      {(task) => (
                        <Entry
                          root={false}
                          id={task.session_id}
                          text={`${task.status} · ${task.name} (${task.agent}): ${task.purpose}`}
                        />
                      )}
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
    const { ui } = context
    const view = watchPlan(context)
    function open(sessionID: string, root: boolean) {
      if (root && ui.tabs.focus(sessionID)) return
      ui.router.navigate({ type: "session", sessionID })
    }

    registerCommand(context, view, open)
    const removeSlot = sidebar(context, view, open)
    return () => {
      view.dispose()
      removeSlot()
    }
  },
})
