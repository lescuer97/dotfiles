import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { lstat, mkdir, mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import plugin from "./index.ts"

function git(directory: string, ...args: string[]) {
  return execFileSync("git", args, { cwd: directory, encoding: "utf8" }).trim()
}

type Tool = { name: string; execute(args: unknown, call: unknown): Promise<{ content: string }> }
type Runner = { tools: Map<string, Tool>; sessionID: string; cancel?: AbortController }

async function call(runner: Runner, name: string, args = {}, agent = "build") {
  const tool = runner.tools.get(name)
  assert.ok(tool)
  const result = await tool.execute(args, {
    sessionID: runner.sessionID,
    messageID: "message",
    id: "call",
    agent,
    signal: (runner.cancel ?? new AbortController()).signal,
  })
  return JSON.parse(result.content)
}

function steer(runner: Runner, stage: { stage: string }) {
  return call(runner, "task_steer", { ...stage, message: "again" })
}

test("owner dispatch, reload, review and integration", async (t) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "planning-engine-")))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const home = process.env.HOME
  const xdg = process.env.XDG_DATA_HOME
  const data = join(dir, "data")
  process.env.HOME = dir
  process.env.XDG_DATA_HOME = data
  t.after(() => {
    if (home === undefined) delete process.env.HOME
    else process.env.HOME = home
    if (xdg === undefined) delete process.env.XDG_DATA_HOME
    else process.env.XDG_DATA_HOME = xdg
  })
  const directory = join(dir, "root")
  await mkdir(directory)
  git(directory, "init", "-qb", "main")
  git(
    directory,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-qm",
    "base",
    "--allow-empty",
  )
  const verified_head = git(directory, "rev-parse", "HEAD")
  const sessions = new Map<string, Record<string, unknown>>()
  const main = {
    id: "main",
    agent: "build",
    projectID: "repo",
    time: {},
    metadata: { origin: "local" },
    location: { directory, workspaceID: undefined as string | undefined },
    permissions: [
      { action: "*", resource: "*", effect: "allow" },
      { action: "edit", resource: "restricted/*", effect: "deny" },
      { action: "shell", resource: "*", effect: "ask" },
    ],
  }
  sessions.set(main.id, main)
  const prompts: string[] = []
  const notices: string[] = []
  const event = Promise.withResolvers<string>()
  const delivered = Promise.withResolvers<void>()
  const runner: Runner = { tools: new Map(), sessionID: main.id }
  const permissions = new Map<string, string[]>()
  type Overview = (input: { sessionID: string }) => Promise<{ plan: unknown }>
  let overview!: Overview
  const skills = [{ id: "other", name: "handoff-prompt", content: "unrelated" }]
  const denial = Object.assign(new Error("Permission denied"), { feedback: "Inspect only" })
  let denied = true
  let lookups = 0
  const ctx = {
    skill: {
      async list() {
        lookups++
        return { data: skills }
      },
    },
    location: { directory, project: { id: "repo" } },
    session: {
      hook() {},
      get({ sessionID }: { sessionID: string }) {
        return sessions.get(sessionID)
      },
      create(input: { location: { directory: string } }) {
        const info = {
          projectID: main.projectID,
          time: {},
          ...input,
          id: String(sessions.size),
          location: { ...input.location, workspaceID: undefined },
        }
        sessions.set(info.id, info)
        return info
      },
      async context() {
        return []
      },
      prompt({ text }: { text: string }) {
        prompts.push(text)
      },
      synthetic({ text }: { text: string }) {
        notices.push(text)
      },
    },
    permission: {
      assert(input: { action: string; resources: string[] }) {
        const { action, resources } = input
        if (action === "skill") {
          assert.deepEqual(input, {
            sessionID: main.id,
            agent: "build",
            action,
            resources: ["handoff-prompt"],
            source: { type: "tool", messageID: "message", id: "call" },
          })
          if (denied) throw denial
        }
        permissions.set(action, resources)
        runner.cancel?.abort()
      },
    },
    event: {
      async *subscribe({ signal }: { signal: AbortSignal }) {
        const sessionID = await event.promise
        if (signal.aborted) return
        yield { type: "session.execution.succeeded", data: { sessionID } }
        delivered.resolve()
      },
    },
    rpc: {
      register(_: unknown, handlers: { overview: Overview }) {
        overview = handlers.overview
        return { events: { emit() {} } }
      },
    },
    tool: {
      transform(fn: (editor: object) => void) {
        fn({
          add(tool: Tool) {
            runner.tools.set(tool.name, tool)
          },
        })
      },
    },
  } as unknown as Parameters<typeof plugin.setup>[0]
  const cleanup = await plugin.setup(ctx)
  const draft = {
    title: "Verify",
    stages: [
      {
        name: "WP1",
        description: "Inspect",
        scope: "repo",
        contracts: "none",
        review: "check",
        blocked_by: [],
        tasks: [
          {
            name: "T1",
            purpose: "verify",
            instructions: "inspect only",
            done_when: "checked",
            checks: ["inspect"],
            blocked_by: [],
          },
        ],
      },
    ],
  }
  await assert.rejects(call(runner, "plan_save", { draft }, "plan"), /Main agent/)
  await assert.rejects(call(runner, "plan_save", { draft }, "custom"), /build/)
  main.location.workspaceID = "remote"
  await assert.rejects(call(runner, "plan_save", { draft }), /local main/)
  main.location.workspaceID = undefined
  sessions.set(main.id, { ...main, metadata: { planningStage: "other" } })
  await assert.rejects(call(runner, "plan_save", { draft }), /local main/)
  sessions.set(main.id, main)
  assert.equal((await call(runner, "plan_save", { draft })).plan.revision, 1)
  await assert.rejects(call(runner, "plan_save", { draft }), /revision/)
  await call(runner, "plan_control", { action: "start" })
  const stage = { stage: "WP1" }
  const prepare = { prepare_handoff: true }
  const handoff = "# Verify\n\n- Read the code  \n- Report findings\n"
  const start = { ...stage, task: "T1", handoff }
  const before = await call(runner, "plan_read")
  assert.deepEqual(before.next, [{ ...stage, task: "T1" }])
  await assert.rejects(call(runner, "plan_read", prepare, "custom"), /build/)
  await assert.rejects(call(runner, "plan_read", prepare), (error) => error === denial)
  assert.equal(lookups, 0)
  denied = false
  await assert.rejects(call(runner, "plan_read", prepare), /missing/)
  const skill = { id: "handoff-prompt", name: "Guide", content: " " }
  skills.push(skill)
  await assert.rejects(call(runner, "plan_read", prepare), /blank/)
  await assert.rejects(call(runner, "task_start", start), /prepare_handoff/)
  assert.deepEqual(await call(runner, "plan_read"), before)
  skill.content = "registered guidance"
  const prepared = await call(runner, "plan_read", prepare)
  assert.deepEqual(Object.keys(prepared).slice(0, 3), ["guidance", "handoff_prompt", "next"])
  assert.deepEqual(prepared.next, before.next)
  assert.equal(prepared.handoff_prompt, skill.content)
  assert.match(prepared.guidance, /task_start.handoff/)
  for (const bad of [
    { ...stage, handoff },
    { ...stage, task: "T1" },
    { ...start, handoff: " " },
    { ...start, task: " " },
  ]) {
    await assert.rejects(call(runner, "task_start", bad))
  }
  await assert.rejects(call(runner, "task_start", { ...start, task: "T2" }), /Expected T1/)
  assert.deepEqual(await call(runner, "plan_read"), before)
  const tasks = draft.stages[0].tasks
  tasks.push({ ...tasks[0], name: "T2" })
  const saved = await call(runner, "plan_save", { draft, revision: before.plan.revision })
  await assert.rejects(call(runner, "task_start", start), /prepare_handoff/)
  assert.deepEqual((await call(runner, "plan_read")).plan, saved.plan)
  await call(runner, "plan_read", prepare)
  runner.cancel = new AbortController()
  await assert.rejects(call(runner, "task_start", start), { name: "AbortError" })
  delete runner.cancel
  assert.equal(sessions.size, 1)
  assert.equal(prompts.length, 0)
  await assert.rejects(lstat(data), { code: "ENOENT" })
  const started = await call(runner, "task_start", { ...start, stage: before.plan.stages[0].id })
  const worktree = join(data, "opencode", ".worktrees", `root-stage-${started.plan.stages[0].id}`)
  assert.equal(started.plan.stages[0].worktree_path, worktree)
  assert.deepEqual(
    new Set(permissions.get("task_start")),
    new Set([
      directory,
      join(directory, ".planning-orchestrator.json"),
      join(directory, ".git"),
      join(directory, ".git", "info", "exclude"),
      worktree,
    ]),
  )
  assert.match(prompts[0], /Do not delegate or commit/)
  assert.equal(prompts[0].split(handoff).length, 2)
  assert.ok(prompts[0].includes(worktree))
  assert.doesNotMatch(prompts[0], /registered guidance|inspect only|Prior results/)
  await assert.rejects(call(runner, "task_start", start), /No ready/)
  await assert.rejects(call(runner, "plan_read", prepare), /No ready/)
  const finish = { ...stage, verified_head, result: "untrusted prior result" }
  await assert.rejects(call(runner, "task_finish", finish), /idle/)
  await cleanup?.()
  const dispose = await plugin.setup(ctx)
  assert.equal((await call(runner, "plan_read")).resume_required, true)
  await assert.rejects(call(runner, "task_finish", finish), /resume/)
  await call(runner, "plan_control", { action: "resume" })
  const worker = sessions.get(started.plan.stages[0].tasks[0].session_id)
  const parent = sessions.get(started.plan.stages[0].session_id)
  assert.ok(worker && parent)
  assert.deepEqual(parent.permissions, [
    ...main.permissions,
    { action: "*", resource: "*", effect: "deny" },
  ])
  assert.deepEqual(worker.permissions, [
    { action: "edit", resource: "restricted/*", effect: "deny" },
    { action: "shell", resource: "*", effect: "ask" },
  ])
  const location = worker.location
  worker.location = { directory: started.plan.stages[0].worktree_path, workspaceID: "remote" }
  await assert.rejects(steer(runner, stage), /identity/)
  worker.location = location
  worker.parentID = "unrelated"
  await assert.rejects(steer(runner, stage), /identity/)
  worker.parentID = started.plan.stages[0].session_id
  for (const idle of [1, 2, 3]) {
    Object.assign(worker, { outcome: "failed", time: { idle } })
    const retry = await steer(runner, stage)
    assert.equal(retry.plan.stages[0].status, idle === 3 ? "NEEDS_MANUAL_INTERVENTION" : "ACTIVE")
  }
  assert.equal(prompts.length, 3)
  await call(runner, "stage_resume", stage)
  await steer(runner, stage)
  assert.equal(prompts.length, 4)
  worker.time = { idle: 4 }
  assert.equal((await steer(runner, stage)).plan.stages[0].status, "NEEDS_MANUAL_INTERVENTION")
  await call(runner, "stage_resume", stage)
  await steer(runner, stage)
  Object.assign(worker, { outcome: "succeeded", time: { idle: 5 } })
  event.resolve(started.plan.stages[0].tasks[0].session_id)
  await delivered.promise
  assert.equal(notices.length, 1)
  assert.match(notices[0], /simplify-diff/)
  assert.equal((await call(runner, "plan_read")).plan.stages[0].tasks[0].status, "ACTIVE")
  assert.equal((await call(runner, "plan_read")).plan.stages[0].tasks[0].handoff, handoff)
  await assert.rejects(call(runner, "task_finish", finish), /no_changes/)
  await call(runner, "task_finish", { ...finish, no_changes: true })
  assert.deepEqual((await call(runner, "plan_read")).next, [{ ...stage, task: "T2" }])
  const second = { ...start, task: "T2" }
  await assert.rejects(call(runner, "task_start", second), /prepare_handoff/)
  await call(runner, "plan_read", prepare)
  await call(runner, "plan_control", { action: "pause" })
  await assert.rejects(call(runner, "plan_read", prepare), /resume/)
  await assert.rejects(call(runner, "stage_merge", { ...stage, verified_head }), /resume/)
  await call(runner, "plan_control", { action: "resume" })
  await assert.rejects(call(runner, "task_start", second), /prepare_handoff/)
  await call(runner, "plan_read", prepare)
  const next = await call(runner, "task_start", second)
  assert.doesNotMatch(prompts[5], /untrusted prior result/)
  const child = sessions.get(next.plan.stages[0].tasks[1].session_id)
  assert.ok(child)
  Object.assign(child, { outcome: "succeeded", time: { idle: 6 } })
  await call(runner, "task_finish", { ...finish, no_changes: true })
  const completed = (await call(runner, "stage_merge", { ...stage, verified_head })).plan
  assert.equal(completed.status, "COMPLETED")
  assert.equal((await call(runner, "plan_read")).plan, null)
  assert.deepEqual((await overview({ sessionID: main.id })).plan, completed)
  assert.ok(permissions.get("stage_merge")?.includes(worktree))
  assert.equal(prompts.length, 6)
  await dispose?.()
})
