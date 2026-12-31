import type { Plugin } from "@opencode/plugin/tui"
import { createLogger } from "../shared/log.ts"
import { createEffect, createRoot, createSignal } from "solid-js"
import { Planning } from "./rpc.ts"

const log = createLogger("planning-orchestrator").debug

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

type Plan = NonNullable<ReturnType<typeof Planning.methods.overview.output.parse>["plan"]>

export function statusForeground(status: string, text: Plugin.Context["theme"]["text"]) {
  switch (status) {
    case "DRAFT":
    case "NOT_STARTED":
      return text.muted
    case "ACTIVE":
      return text.feedback.info.base
    case "PAUSED":
    case "NEEDS_INTERVENTION":
      return text.feedback.warning.base
    case "COMPLETED":
    case "DONE":
    case "MERGED":
      return text.feedback.success.base
    case "CANCELLED":
    case "NEEDS_MANUAL_INTERVENTION":
      return text.feedback.error.base
    default:
      return text.base
  }
}

export function present(value: Plan) {
  const done = value.stages.filter(
    (stage) => stage.status === "DONE" || stage.status === "MERGED",
  ).length
  log("tui.progress", { done, stages: value.stages.length })
  return {
    ...value,
    progress: `${value.status} · ${done}/${value.stages.length} stages`,
    stages: value.stages.map((stage) => ({
      ...stage,
      entry: { id: stage.session_id, root: true },
      text: `${stage.status} · ${stage.name}`,
      tasks: stage.tasks.map((task) => ({
        ...task,
        entry: { id: task.session_id, root: false },
        text: `${task.status} · ${task.name} (${task.agent}): ${task.purpose}`,
      })),
    })),
  }
}

function subscribe(
  context: Plugin.Context,
  current: () => string | undefined,
  available: () => boolean,
) {
  const rpc = context.client.rpc(Planning)
  const [revision, invalidate] = createSignal(0)
  const unsubscribe = rpc.events.on("updated", ({ data }) => {
    if (data.sessionID === current()) invalidate((n) => n + 1)
  })
  const unsubscribePlugins = watchPlugins(context, current, available, () =>
    invalidate((n) => n + 1),
  )
  return {
    rpc,
    revision,
    cleanup: () => {
      unsubscribe()
      unsubscribePlugins()
    },
  }
}

function watchPlan(context: Plugin.Context) {
  const current = () => currentSession(context)
  const [plan, setPlan] = createSignal<ReturnType<typeof present> | null>(null)
  let request = 0
  let available = false

  const { rpc, revision, cleanup } = subscribe(context, current, () => available)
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
        if (version !== request || sessionID !== current()) {
          log("tui.refresh", { outcome: "stale" })
          return
        }
        available = result !== null
        const outcome = result?.plan ? "found" : "empty"
        log("tui.refresh", { outcome: available ? outcome : "failed" })
        setPlan(result?.plan ? present(result.plan) : null)
      }
      queueMicrotask(() => {
        void refresh(sessionID)
      })
    })
    return stop
  })

  return {
    plan,
    sidebarPlan: (id: string) => (id === current() ? plan() : null),
    dispose() {
      request++
      dispose()
      cleanup()
      log("tui.sidebar.disposed", {})
    },
  }
}

export type View = ReturnType<typeof watchPlan>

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
        value: stage.entry,
        disabled: !stage.session_id,
      },
      ...stage.tasks.map((task) => ({
        title: `${stage.name} › ${task.name} · ${task.agent}`,
        description: task.purpose,
        footer: task.status,
        value: task.entry,
        disabled: !task.session_id,
      })),
    ])
    log("tui.command", { options: options.length })
    const target = await ui.dialog.select({
      title: `${value.title} · ${value.progress}`,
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
export type Open = (sessionID: string, root: boolean) => void
export function activate(
  entry: { id?: string; root: boolean },
  click: boolean,
  stop: () => void,
  open: Open,
) {
  if (!entry.id || !click) return
  stop()
  log("tui.entry", { kind: entry.root ? "stage" : "task" })
  open(entry.id, entry.root)
}
export function setupView(context: Plugin.Context) {
  const { ui } = context
  const view = watchPlan(context)
  function open(sessionID: string, root: boolean) {
    const focused = root && ui.tabs.focus(sessionID)
    log("tui.navigation", { action: focused ? "focus" : "navigate" })
    if (focused) return
    ui.router.navigate({ type: "session", sessionID })
  }

  registerCommand(context, view, open)
  return { view, open }
}
