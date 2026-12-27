import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import plugin from "./index.ts"

test("owner dispatch, reload, review and integration", async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "planning-engine-")))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const directory = join(dir, "root")
  await mkdir(directory)
  const git = (...args: string[]) => execFileSync("git", args, { cwd: directory, encoding: "utf8" }).trim()
  git("init", "-qb", "main")
  git("-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false",
    "commit", "-qm", "base", "--allow-empty")
  const verified_head = git("rev-parse", "HEAD")
  const sessions = new Map<string, Record<string, unknown>>()
  const main = { id: "main", agent: "build", projectID: "repo", time: {},
    metadata: { origin: "local" }, location: { directory, workspaceID: undefined as string | undefined },
    permissions: [
      { action: "*", resource: "*", effect: "allow" },
      { action: "edit", resource: "restricted/*", effect: "deny" },
      { action: "shell", resource: "*", effect: "ask" },
    ] }
  sessions.set(main.id, main)
  const prompts: string[] = []
  const notices: string[] = []
  const event = Promise.withResolvers<string>()
  const delivered = Promise.withResolvers<void>()
  type Tool = { name: string, execute(args: unknown, call: unknown): Promise<{ content: string }> }
  const tools = new Map<string, Tool>()
  const permissions = new Map<string, string[]>()
  let cancel: AbortController | undefined
  type Overview = (input: { sessionID: string }) => Promise<{ plan: unknown }>
  let overview!: Overview
  const ctx = {
    location: { directory, project: { id: "repo" } },
    session: {
      hook() {},
      get: ({ sessionID }: { sessionID: string }) => sessions.get(sessionID),
      create(input: { location: { directory: string } }) {
        const info = { projectID: main.projectID, time: {}, ...input, id: String(sessions.size),
          location: { ...input.location, workspaceID: undefined } }
        sessions.set(info.id, info)
        return info
      },
      async context() { return [] },
      prompt({ text }: { text: string }) { prompts.push(text) },
      synthetic({ text }: { text: string }) { notices.push(text) },
    },
    permission: { assert({ action, resources }: { action: string, resources: string[] }) {
      permissions.set(action, resources)
      cancel?.abort()
    } },
    event: { async *subscribe({ signal }: { signal: AbortSignal }) {
      const sessionID = await event.promise
      if (signal.aborted) return
      yield { type: "session.execution.succeeded", data: { sessionID } }
      delivered.resolve()
    } },
    rpc: { register(_: unknown, handlers: { overview: Overview }) {
      overview = handlers.overview
      return { events: { emit() {} } }
    } },
    tool: { transform(fn: (editor: object) => void) { fn({ add(tool: Tool) { tools.set(tool.name, tool) } }) } },
  } as unknown as Parameters<typeof plugin.setup>[0]
  const call = async (name: string, args = {}, agent = "build") => JSON.parse((await tools.get(name)!.execute(args,
    { sessionID: main.id, agent, signal: (cancel ?? new AbortController()).signal })).content)
  const cleanup = await plugin.setup(ctx)
  const draft = { title: "Verify", stages: [{ name: "WP1", description: "Inspect", scope: "repo",
    contracts: "none", review: "check", blocked_by: [], tasks: [{ name: "T1", purpose: "verify",
      instructions: "inspect only", done_when: "checked", checks: ["inspect"], blocked_by: [] }] }] }
  await assert.rejects(call("plan_save", { draft }, "plan"), /Main agent/)
  await assert.rejects(call("plan_save", { draft }, "custom"), /build/)
  main.location.workspaceID = "remote"
  await assert.rejects(call("plan_save", { draft }), /local main/)
  main.location.workspaceID = undefined
  sessions.set(main.id, { ...main, metadata: { planningStage: "other" } })
  await assert.rejects(call("plan_save", { draft }), /local main/)
  sessions.set(main.id, main)
  assert.equal((await call("plan_save", { draft })).plan.revision, 1)
  await assert.rejects(call("plan_save", { draft }), /revision/)
  await call("plan_control", { action: "start" })
  const stage = { stage: "WP1" }
  cancel = new AbortController()
  await assert.rejects(call("task_start", stage), { name: "AbortError" })
  cancel = undefined
  assert.equal(sessions.size, 1)
  assert.equal(prompts.length, 0)
  const started = await call("task_start", stage)
  const sibling = join(dir, `root-stage-${started.plan.stages[0].id}`)
  assert.deepEqual(new Set(permissions.get("task_start")), new Set([
    directory, join(directory, ".planning-orchestrator.json"), join(directory, ".git"),
    join(directory, ".git", "info", "exclude"), sibling,
  ]))
  assert.match(prompts[0], /Do not delegate or commit/)
  await assert.rejects(call("task_start", stage), /No ready/)
  const finish = { ...stage, verified_head, result: "checked" }
  await assert.rejects(call("task_finish", finish), /idle/)
  await cleanup?.()
  const dispose = await plugin.setup(ctx)
  assert.equal((await call("plan_read")).resume_required, true)
  await assert.rejects(call("task_finish", finish), /resume/)
  await call("plan_control", { action: "resume" })
  const worker = sessions.get(started.plan.stages[0].tasks[0].session_id)!
  const parent = sessions.get(started.plan.stages[0].session_id)!
  assert.deepEqual(parent.permissions, [...main.permissions, { action: "*", resource: "*", effect: "deny" }])
  assert.deepEqual(worker.permissions, [
    { action: "edit", resource: "restricted/*", effect: "deny" },
    { action: "shell", resource: "*", effect: "ask" },
  ])
  const steer = () => call("task_steer", { ...stage, message: "again" })
  const location = worker.location
  worker.location = { directory: started.plan.stages[0].worktree_path, workspaceID: "remote" }
  await assert.rejects(steer(), /identity/)
  worker.location = location
  worker.parentID = "unrelated"
  await assert.rejects(call("task_steer", { ...stage, message: "again" }), /identity/)
  worker.parentID = started.plan.stages[0].session_id
  for (const idle of [1, 2, 3]) {
    Object.assign(worker, { outcome: "failed", time: { idle } })
    const retry = await steer()
    assert.equal(retry.plan.stages[0].status, idle === 3 ? "NEEDS_MANUAL_INTERVENTION" : "ACTIVE")
  }
  assert.equal(prompts.length, 3)
  await call("stage_resume", stage)
  await steer()
  assert.equal(prompts.length, 4)
  worker.time = { idle: 4 }
  assert.equal((await steer()).plan.stages[0].status, "NEEDS_MANUAL_INTERVENTION")
  await call("stage_resume", stage)
  await steer()
  Object.assign(worker, { outcome: "succeeded", time: { idle: 5 } })
  event.resolve(started.plan.stages[0].tasks[0].session_id)
  await delivered.promise
  assert.equal(notices.length, 1)
  assert.match(notices[0], /simplify-diff/)
  assert.equal((await call("plan_read")).plan.stages[0].tasks[0].status, "ACTIVE")
  await assert.rejects(call("task_finish", finish), /no_changes/)
  await call("task_finish", { ...finish, no_changes: true })
  await call("plan_control", { action: "pause" })
  await assert.rejects(call("stage_merge", { ...stage, verified_head }), /resume/)
  await call("plan_control", { action: "resume" })
  const completed = (await call("stage_merge", { ...stage, verified_head })).plan
  assert.equal(completed.status, "COMPLETED")
  assert.equal((await call("plan_read")).plan, null)
  assert.deepEqual((await overview({ sessionID: main.id })).plan, completed)
  assert.ok(permissions.get("stage_merge")?.includes(sibling))
  assert.equal(prompts.length, 5)
  await dispose?.()
})
