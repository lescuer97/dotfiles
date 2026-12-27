import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import {
  constants,
  link,
  lstat,
  mkdir,
  open,
  readdir,
  rename,
  rmdir,
  unlink,
} from "node:fs/promises"
import { dirname, resolve } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { isDeepStrictEqual, promisify } from "node:util"
import { z } from "zod"

const id = z.uuidv4()
const text = z.string()
const authored = text.regex(/\S/, "Must contain non-whitespace text")
const optional = text.optional()
const stageName = text.regex(/^WP[1-9]\d*$/)
const taskName = text.regex(/^T[1-9]\d*$/)
const agent = z.enum(["worker", "security", "explore"])
const taskDraft = z.strictObject({
  name: taskName,
  agent: agent.optional(),
  purpose: authored,
  instructions: authored,
  done_when: authored,
  checks: z.array(authored),
  blocked_by: z.array(taskName),
})
const stageDraft = z.strictObject({
  name: stageName,
  description: authored,
  scope: authored,
  contracts: authored,
  review: authored,
  blocked_by: z.array(stageName),
  tasks: z.array(taskDraft).min(1),
})
const draft = z.strictObject({
  title: authored,
  description: authored.optional(),
  stages: z.array(stageDraft).min(1),
})
export type Draft = z.infer<typeof draft>

export const StatusSchema = z.enum(["DONE", "ACTIVE", "NOT_STARTED"])
export const TaskSchema = taskDraft.extend({
  agent: agent.default("worker"),
  id,
  status: StatusSchema,
  blocked_by: z.array(id),
  attempts: z.int().nonnegative().default(0),
  commits: z.array(text).default([]),
  session_id: optional,
  base_commit: optional,
  result: optional,
  handoff: authored.optional(),
})
export type Task = z.infer<typeof TaskSchema>

export const StageSchema = stageDraft.extend({
  id,
  blocked_by: z.array(id),
  tasks: z.array(TaskSchema).min(1),
  status: z.enum([
    "NOT_STARTED",
    "ACTIVE",
    "NEEDS_INTERVENTION",
    "NEEDS_MANUAL_INTERVENTION",
    "DONE",
    "MERGED",
  ]),
  worktree_path: text.trim().min(1).optional(),
  branch: optional,
  session_id: optional,
  base_commit: optional,
  merge_commit: optional,
  issue: optional,
})
export type Stage = z.infer<typeof StageSchema>

const plan = draft.extend({
  id,
  stages: z.array(StageSchema).min(1),
  created_at: z.int(),
  modified_at: z.int(),
  revision: z.int().nonnegative(),
  session_id: text,
  target_branch: text,
  status: z.enum(["DRAFT", "ACTIVE", "PAUSED", "COMPLETED", "CANCELLED"]),
})
export type Plan = z.infer<typeof plan>

export const PlanFilenameSchema = text.refine((name) => {
  const match = /^([a-z0-9]+(?:-[a-z0-9]+)*)-(0|[1-9]\d*)\.json$/.exec(name)
  return match !== null && match[1].length <= 48 && Number.isSafeInteger(Number(match[2]))
}, "Invalid plan filename")

export function planFilename(title: string, createdAt: number): string {
  const stem = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 48)
    .replace(/-$/, "")
  return PlanFilenameSchema.parse(`${stem || "plan"}-${createdAt}.json`)
}

function acyclic(edges: Map<string, Set<string>>) {
  const incoming = new Map<string, number>()
  for (const deps of edges.values()) {
    for (const dep of deps) {
      if (!edges.has(dep)) return false
      incoming.set(dep, (incoming.get(dep) ?? 0) + 1)
    }
  }
  const queue = [...edges.keys()].filter((name) => !incoming.has(name))
  for (const name of queue) {
    for (const dep of edges.get(name) ?? []) {
      const count = (incoming.get(dep) ?? 0) - 1
      incoming.set(dep, count)
      if (count === 0) queue.push(dep)
    }
  }
  return queue.length === edges.size
}

function key(node: { name: string; id?: string }) {
  return node.id ?? node.name
}

function validGraph(value: Draft | Plan) {
  const names = new Set<string>()
  const stages = new Map<string, Set<string>>()
  const tasks = new Map<string, Set<string>>()
  const owners = new Map<string, string>()
  for (const stage of value.stages) {
    for (const node of [stage, ...stage.tasks]) {
      if (names.has(node.name) || new Set(node.blocked_by).size !== node.blocked_by.length)
        return false
      names.add(node.name)
      if ("id" in value && value.id === key(node)) return false
      if (stages.has(key(node)) || tasks.has(key(node))) return false
      const deps = new Set(node.blocked_by)
      if ("tasks" in node) stages.set(key(node), deps)
      else {
        tasks.set(key(node), deps)
        owners.set(key(node), key(stage))
      }
    }
  }
  return validDependencies(stages, tasks, owners, "id" in value)
}

function validDependencies(
  stages: Map<string, Set<string>>,
  tasks: Map<string, Set<string>>,
  owners: Map<string, string>,
  persisted: boolean,
) {
  for (const [task, deps] of tasks) {
    const owner = owners.get(task)
    if (!owner) return false
    const blockers = stages.get(owner)
    if (!blockers) return false
    for (const dep of deps) {
      const other = owners.get(dep)
      if (!other) return false
      if (other === owner) continue
      if (persisted && !blockers.has(other)) return false
      blockers.add(other)
    }
  }
  return acyclic(tasks) && acyclic(stages)
}

const graphError = "Duplicate name, ID or blocker, invalid dependency or cycle"
export const DraftSchema = draft.refine(validGraph, graphError)
export const PlanSchema = plan.refine(validGraph, graphError)
export const FileSchema = z
  .strictObject({
    schema_version: z.literal(1),
    active_plan_id: id.nullable(),
    plans: z.array(PlanSchema),
  })
  .refine((file) => {
    const ids = file.plans.flatMap((p) => [
      p.id,
      ...p.stages.flatMap((s) => [s.id, ...s.tasks.map((t) => t.id)]),
    ])
    return new Set(ids).size === ids.length
  }, "Duplicate ID")
  .refine((file) => {
    const unfinished = file.plans.filter(
      (p) => p.status !== "COMPLETED" && p.status !== "CANCELLED",
    )
    return unfinished.length <= 1 && file.active_plan_id === (unfinished[0]?.id ?? null)
  }, "Only one unfinished plan is allowed; active_plan_id must identify it or be null when none remain")
export type PlanFile = z.infer<typeof FileSchema>

function lookup(ids: Map<string, string>, name: string) {
  const id = ids.get(name)
  if (!id) throw new Error(`Unknown plan item: ${name}`)
  return id
}

function buildStages(input: Draft, previous: Stage[]): Stage[] {
  const oldStages = new Map(previous.map((s) => [s.name, s]))
  const oldTasks = new Map(previous.flatMap((s) => s.tasks).map((t) => [t.name, t]))
  const ids = new Map<string, string>()
  const owners = new Map<string, string>()
  for (const stage of input.stages) {
    ids.set(stage.name, oldStages.get(stage.name)?.id ?? randomUUID())
    for (const task of stage.tasks) {
      ids.set(task.name, oldTasks.get(task.name)?.id ?? randomUUID())
      owners.set(task.name, stage.name)
    }
  }
  return input.stages.map((stage) => {
    const blockers = new Set(stage.blocked_by)
    const tasks = stage.tasks.map((task) => {
      for (const name of task.blocked_by) {
        const owner = owners.get(name)
        if (!owner) throw new Error(`Unknown task: ${name}`)
        if (owner !== stage.name) blockers.add(owner)
      }
      return TaskSchema.parse({
        status: "NOT_STARTED",
        ...oldTasks.get(task.name),
        ...task,
        id: lookup(ids, task.name),
        blocked_by: task.blocked_by.map((name) => lookup(ids, name)),
      })
    })
    return StageSchema.parse({
      status: "NOT_STARTED",
      ...oldStages.get(stage.name),
      ...stage,
      id: lookup(ids, stage.name),
      tasks,
      blocked_by: [...blockers].map((name) => lookup(ids, name)),
    })
  })
}

export function newPlan(input: Draft, sessionID: string, branch: string): Plan {
  const now = Math.floor(Date.now() / 1000)
  return PlanSchema.parse({
    ...input,
    stages: buildStages(input, []),
    id: randomUUID(),
    status: "DRAFT",
    created_at: now,
    modified_at: now,
    revision: 1,
    session_id: sessionID,
    target_branch: branch,
  })
}

export function revisePlan(plan: Plan, input: Draft): Plan {
  const stages = buildStages(input, plan.stages)
  for (const old of plan.stages) {
    const next = stages.find((s) => s.id === old.id)
    checkStageRevision(old, next)
    for (const task of old.tasks) {
      if (task.status === "NOT_STARTED" && !task.attempts && !task.commits.length) continue
      if (
        !isDeepStrictEqual(
          task,
          next?.tasks.find((t) => t.id === task.id),
        )
      ) {
        throw new Error(`Cannot change started task ${task.name}`)
      }
    }
  }
  return PlanSchema.parse({ ...plan, title: input.title, description: input.description, stages })
}

export function readyStages(plan: Plan): Stage[] {
  if (plan.status !== "ACTIVE") return []
  const merged = new Set(plan.stages.filter((s) => s.status === "MERGED").map((s) => s.id))
  return plan.stages.filter(
    (s) => s.status === "NOT_STARTED" && s.blocked_by.every((id) => merged.has(id)),
  )
}

export function nextTask(plan: Plan, stage: Stage): Task | undefined {
  if (
    plan.status !== "ACTIVE" ||
    (stage.status !== "ACTIVE" && !readyStages(plan).includes(stage)) ||
    stage.tasks.some((t) => t.status === "ACTIVE")
  )
    return
  const done = new Set(
    plan.stages
      .filter((s) => s.id === stage.id || s.status === "MERGED")
      .flatMap((s) => s.tasks.filter((t) => t.status === "DONE").map((t) => t.id)),
  )
  const task = stage.tasks.find(
    (t) => t.status === "NOT_STARTED" && t.blocked_by.every((id) => done.has(id)),
  )
  return task?.session_id ? undefined : task
}

const git = promisify(execFile)
const filename = ".planning-orchestrator.json"
const rules = [`/${filename}`, `/${filename}.*.tmp`]
const directory = ".opencode-plans"

export type PlanEntry = { basename: string; plan: Plan }

function unfinished({ plan }: PlanEntry) {
  return plan.status !== "COMPLETED" && plan.status !== "CANCELLED"
}

export function currentPlan(entries: readonly PlanEntry[]): PlanEntry | null {
  return entries.find(unfinished) ?? null
}

export function sessionPlan(entries: readonly PlanEntry[], sessionID: string): PlanEntry | null {
  let latest: PlanEntry | null = null
  for (const entry of entries) {
    if (entry.plan.session_id !== sessionID) continue
    if (unfinished(entry)) return entry
    if (
      !latest ||
      entry.plan.created_at > latest.plan.created_at ||
      (entry.plan.created_at === latest.plan.created_at && entry.basename > latest.basename)
    )
      latest = entry
  }
  return latest
}

async function readPlan(path: string, basename: string): Promise<Plan> {
  if (!PlanFilenameSchema.safeParse(basename).success)
    throw new Error(`Invalid plan filename: ${path}`)
  if (!(await lstat(path)).isFile()) throw new Error(`Expected regular plan file: ${path}`)
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    if (!(await handle.stat()).isFile()) throw new Error(`Expected regular plan file: ${path}`)
    const data = await handle.readFile("utf8")
    let value: unknown
    try {
      value = JSON.parse(data)
    } catch {
      throw new Error(`Invalid JSON: ${path}`)
    }
    const parsed = PlanSchema.safeParse(value)
    if (!parsed.success) throw new Error(`Invalid plan schema: ${path}`)
    if (!basename.endsWith(`-${parsed.data.created_at}.json`))
      throw new Error(`Plan timestamp mismatch: ${path}`)
    return parsed.data
  } finally {
    await handle.close()
  }
}

export class PlanStore {
  private root: string
  private path: string

  constructor(root: string) {
    this.root = resolve(root)
    this.path = resolve(root, filename)
  }

  private async git(...args: string[]) {
    return (await git("git", args, { cwd: this.root })).stdout.trimEnd()
  }

  async discover(): Promise<PlanEntry[]> {
    const dir = resolve(this.root, directory)
    const tracked = await this.git("ls-files", "--cached", "-z", "--", directory)
    if (tracked) throw new Error(`Tracked plan state: ${tracked.split("\0")[0]}`)
    const info = await lstat(dir).catch((error) => {
      if (error.code !== "ENOENT") throw error
    })
    if (!info) return []
    if (!info.isDirectory()) throw new Error(`Expected plan directory: ${dir}`)

    const entries: PlanEntry[] = []
    for (const basename of await readdir(dir)) {
      if (!basename.endsWith(".json")) continue
      const path = resolve(dir, basename)
      const plan = await readPlan(path, basename)
      entries.push({ basename, plan })
    }
    this.validateEntries(entries)
    return entries
  }

  private validateEntries(entries: PlanEntry[]) {
    const owners = new Map<string, string>()
    let current: string | undefined
    for (const entry of entries) {
      const path = resolve(this.root, directory, entry.basename)
      const plan = entry.plan
      for (const node of [plan, ...plan.stages.flatMap((stage) => [stage, ...stage.tasks])]) {
        const key = node.id.toLowerCase()
        const owner = owners.get(key)
        if (owner) throw new Error(`Duplicate ID: ${owner} and ${path}`)
        owners.set(key, path)
      }
      if (unfinished(entry)) {
        if (current) throw new Error(`Multiple unfinished plans: ${current} and ${path}`)
        current = path
      }
    }
  }

  async read(): Promise<PlanFile> {
    if (await this.git("ls-files", "--cached", "--", filename))
      throw new Error(`${filename} is tracked`)
    const handle = await open(this.path, constants.O_RDONLY | constants.O_NOFOLLOW).catch(
      (error) => {
        if (error.code !== "ENOENT") throw error
      },
    )
    if (!handle) return { schema_version: 1, active_plan_id: null, plans: [] }
    try {
      return FileSchema.parse(JSON.parse(await handle.readFile("utf8")))
    } finally {
      await handle.close()
    }
  }

  private async exclude(path: string, rules: string[], final: string, temp: string) {
    await mkdir(dirname(path), { recursive: true })
    const handle = await open(
      path,
      constants.O_RDWR | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW,
    )
    try {
      const content = await handle.readFile("utf8")
      const lines = content.split(/\r?\n/)
      const missing = rules.filter((rule) => !lines.includes(rule))
      if (missing.length) {
        await handle.writeFile(
          `${content && !content.endsWith("\n") ? "\n" : ""}${missing.join("\n")}\n`,
        )
      }
    } finally {
      await handle.close()
    }
    await this.git("check-ignore", "-q", "--", final)
    await this.git("check-ignore", "-q", "--", temp)
  }

  private async locked<T>(fn: (exclude: string) => Promise<T>): Promise<T> {
    const exclude = resolve(this.root, await this.git("rev-parse", "--git-path", "info/exclude"))
    const lock = resolve(dirname(exclude), "..", "planning-orchestrator.lock")
    const deadline = Date.now() + 15000
    while (true) {
      try {
        await mkdir(lock)
        break
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
        if (Date.now() >= deadline) {
          throw new Error(
            `Timed out waiting for ${lock}. If no writer is running, remove the stale lock directory.`,
            { cause: error },
          )
        }
        await delay(25)
      }
    }
    try {
      return await fn(exclude)
    } finally {
      await rmdir(lock)
    }
  }

  async updatePlan<T>(
    fn: (entry: PlanEntry | null) => Promise<{ plan: Plan; result: T }>,
  ): Promise<T> {
    return this.locked(async (exclude) => {
      const entries = await this.discover()
      const current = currentPlan(entries)
      const update = await fn(structuredClone(current))
      const plan = PlanSchema.parse(update.plan)
      if (current && (plan.id !== current.plan.id || plan.created_at !== current.plan.created_at))
        throw new Error("Cannot change plan ID or creation time")
      const basename = current?.basename ?? planFilename(plan.title, plan.created_at)
      this.validateEntries([...entries.filter((entry) => entry !== current), { basename, plan }])

      const dir = resolve(this.root, directory)
      await mkdir(dir, { recursive: true, mode: 0o700 })
      if (!(await lstat(dir)).isDirectory()) throw new Error(`Expected plan directory: ${dir}`)
      const final = resolve(dir, basename)
      const temp = resolve(dir, `${randomUUID()}.tmp`)
      await this.exclude(exclude, [`/${directory}/`], final, temp)
      const handle = await open(temp, "wx", 0o600)
      try {
        try {
          await handle.writeFile(`${JSON.stringify(plan, null, 2)}\n`)
        } finally {
          await handle.close()
        }
        if (current) await rename(temp, final)
        else {
          // A hard link publishes the complete file without replacing a colliding plan.
          await link(temp, final).catch((error) => {
            if (error.code !== "EEXIST") throw error
            throw new Error(`Plan ${basename} already exists; retry next second`)
          })
        }
      } finally {
        await unlink(temp).catch((error) => {
          if (error.code !== "ENOENT") throw error
        })
      }
      return update.result
    })
  }

  async update<T>(fn: (file: PlanFile) => T | Promise<T>): Promise<T> {
    return this.locked(async (exclude) => {
      const file = await this.read()
      const result = await fn(file)
      const validated = FileSchema.parse(file)
      const tempName = `${filename}.${randomUUID()}.tmp`
      await this.exclude(exclude, rules, filename, tempName)
      const data = `${JSON.stringify(validated, null, 2)}\n`
      const temp = resolve(this.root, tempName)
      const handle = await open(temp, "wx", 0o600)
      try {
        try {
          await handle.writeFile(data)
        } finally {
          await handle.close()
        }
        await rename(temp, this.path)
      } catch (error) {
        await unlink(temp)
        throw error
      }
      return result
    })
  }
}

function checkStageRevision(old: Stage, next: Stage | undefined) {
  if (old.status !== "NOT_STARTED") {
    const frozen = old.status === "DONE" || old.status === "MERGED"
    if (!next || !isDeepStrictEqual(old, frozen ? next : { ...next, tasks: old.tasks })) {
      throw new Error(`Cannot change started stage ${old.name}`)
    }
  }
}
