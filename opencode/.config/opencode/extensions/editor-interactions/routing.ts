import { isAbsolute } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { createLogger } from "../shared/log.ts"

const logger = createLogger("editor-interactions")

type Route = { chat: string; directory: string }
type Session = {
  id: string
  projectID: string
  location: { directory: string; workspaceID?: string }
  agent?: string
  parentID?: string
  metadata?: Record<string, unknown>
  fork?: unknown
  outcome?: "succeeded" | "failed" | "interrupted"
  time: { archived?: number; busy?: number; idle?: number }
}
type Options = { signal: AbortSignal }
type Client = {
  session: {
    get(input: { sessionID: string }, options: Options): Promise<Session>
    prompt(input: { sessionID: string; text: string; resume: true; delivery: "queue" | "steer" }, options: Options):
      Promise<{ sessionID: string; type: string; delivery?: string; id: string }>
  }
  rpc: {
    call(input: { rpcID: string; method: string; location: { directory: string }; input: { sessionID: string } },
      options: Options): Promise<{ output?: unknown }>
  }
}

function valid(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(value)
}

function planning(session: Session) {
  return ["planningOwner", "planningStage", "planningTask"].some(key => Object.hasOwn(session.metadata ?? {}, key))
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

function rows(value: unknown) {
  if (!Array.isArray(value) || !value.every(record)) throw new Error("Invalid planning overview")
  return value
}

async function resolve(client: Client, { chat, directory }: Route, signal: AbortSignal) {
  async function get(sessionID: string) {
    const info = await client.session.get({ sessionID }, { signal })
    if (info.id !== sessionID || !info.projectID || info.time.archived !== undefined ||
      info.location.workspaceID || !isAbsolute(info.location.directory)) throw new Error("Invalid session")
    return info
  }

  const source = await get(chat)
  if (source.location.directory !== directory) return
  if (!planning(source)) return { destination: chat, project: source.projectID }

  const { planningOwner: ownerID, planningStage: stageID, planningTask } = source.metadata!
  if (!valid(ownerID) || !valid(stageID) || ownerID === chat) return
  const direct = Object.hasOwn(source.metadata!, "planningTask")
  if (direct && !valid(planningTask)) return
  const owner = await get(ownerID)
  if (owner.fork || owner.parentID !== undefined || planning(owner) || owner.projectID !== source.projectID ||
    ["plan", "worker", "security", "explore"].includes(owner.agent ?? "")) return
  const ownerDirectory = owner.location.directory
  const { output } = await client.rpc.call({
    rpcID: "planning-orchestrator", method: "overview",
    location: { directory: ownerDirectory }, input: { sessionID: ownerID },
  }, { signal })
  if (!record(output) || !record(output.plan) || output.plan.status !== "ACTIVE") return

  // Overview exposes session IDs, not internal stage/task UUIDs.
  const stages = rows(output.plan.stages)
  const parent = direct ? source.parentID : chat
  if (!valid(parent) || parent === ownerID) return
  const matches = stages.filter(s => s.session_id === parent || s.worktree_path === directory)
  const stage = matches[0]
  if (matches.length !== 1 || stage.status !== "ACTIVE" || stage.session_id !== parent ||
    stage.worktree_path !== directory) return
  const active = rows(stage.tasks).filter(task => task.status === "ACTIVE")
  if (active.length !== 1) return
  const { session_id: destination, agent } = active[0]
  if (!valid(destination) || destination === parent || destination === ownerID || (direct && destination !== chat) ||
    typeof agent !== "string" || !["worker", "security", "explore"].includes(agent)) return
  const tasks = stages.flatMap(s => rows(s.tasks))
  if (stages.some(s => s.session_id === destination) || tasks.some(t => t.session_id === parent) ||
    tasks.filter(t => t.session_id === destination).length !== 1) return

  const log = direct ? await get(parent) : source
  const worker = direct ? source : await get(destination)
  // Restarting an unsuccessful idle worker requires task_steer's retry accounting.
  const busy = worker.time.busy !== undefined && worker.time.busy > (worker.time.idle ?? 0)
  if (worker.outcome !== "succeeded" && !busy) return
  const taskID = worker.metadata?.planningTask
  if (log.parentID !== undefined || log.agent !== "plan" || Object.hasOwn(log.metadata ?? {}, "planningTask") ||
    worker.parentID !== parent || worker.agent !== agent || !valid(taskID) || taskID === stageID) return
  for (const member of [log, worker]) {
    if (member.fork || member.projectID !== owner.projectID || member.location.directory !== directory ||
      member.metadata?.planningOwner !== ownerID || member.metadata.planningStage !== stageID) return
  }
  return { destination, project: owner.projectID, ownerID, ownerDirectory, parent, stageID, taskID, agent }
}

export function reviewRouting(client: Client, current: () => Route | undefined) {
  type Target = NonNullable<Awaited<ReturnType<typeof resolve>>>
  let link: { route: Route; target: Target } | undefined
  function unchanged(route: Route) {
    const now = current()
    return now?.chat === route.chat && now.directory === route.directory
  }
  return {
    async open(route: Route | undefined, signal: AbortSignal) {
      link = undefined
      if (!route || signal.aborted || !unchanged(route)) return
      const target = await resolve(client, route, signal).catch(() => undefined)
      if (!target || signal.aborted || !unchanged(route)) return
      link = { route, target }
      return target.destination
    },
    async submit(sessionID: string, text: string, signal: AbortSignal): Promise<"unlinked" | "api" | undefined> {
      const captured = link
      if (!captured || captured.target.destination !== sessionID || signal.aborted || !unchanged(captured.route))
        return "unlinked"
      try {
        const target = await resolve(client, captured.route, signal)
        if (!target || !isDeepStrictEqual(target, captured.target) ||
          captured !== link || signal.aborted || !unchanged(captured.route)) return "unlinked"
        const delivery = target.taskID ? "steer" : "queue"
        logger.debug(`queue.prompt.${delivery}`)
        const item = await client.session.prompt({ sessionID, text, resume: true, delivery }, { signal })
        if (item.sessionID !== sessionID || item.type !== "user" || item.delivery !== delivery || !item.id) {
          logger.error("queue.prompt.invalid-response")
          return "api"
        }
      } catch {
        logger.error(signal.aborted ? "queue.cancelled" : "queue.prompt-failed")
        return "api"
      }
    },
  }
}
