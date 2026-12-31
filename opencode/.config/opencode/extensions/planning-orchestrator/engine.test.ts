import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import plugin, { PlanStore } from "./index.ts"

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

function verifyDiagnostics() {
  const child = spawnSync(process.execPath, [import.meta.filename], {
    encoding: "utf8",
    env: {
      ...process.env,
      NODE_TEST_CONTEXT: undefined,
      NODE_DEBUG: "planning-orchestrator",
      PLANNING_ENGINE_CHILD: "1",
    },
  })
  assert.equal(child.status, 0, child.stdout)
  checkEvents(child.stderr)
}

test("owner dispatch, reload, review and integration", async (t) => {
  if (!process.env.PLANNING_ENGINE_CHILD) return verifyDiagnostics()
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
  git(directory, "config", "user.name", "Test")
  git(directory, "config", "user.email", "test@example.com")
  git(directory, "config", "commit.gpgsign", "false")
  git(directory, "commit", "-qm", "base", "--allow-empty")
  const verified_head = git(directory, "rev-parse", "HEAD")
  const sessions = new Map<string, Record<string, unknown>>()
  const main = {
    id: "main",
    agent: "build",
    model: { providerID: "test", id: "build", variant: "medium" },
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
  const late = Promise.withResolvers<string>()
  const lateDelivered = Promise.withResolvers<void>()
  const runner: Runner = { tools: new Map(), sessionID: main.id }
  const permissions = new Map<string, string[]>()
  type Overview = (input: { sessionID: string }) => Promise<{ plan: unknown }>
  let overview!: Overview
  type StageReview = (input: { sessionID: string; stageSessionID: string }) => Promise<unknown>
  let stageReview!: StageReview
  const updates: unknown[] = []
  const skills = [{ id: "other", name: "handoff-prompt", content: "unrelated" }]
  const denial = Object.assign(new Error("Permission denied"), { feedback: "Inspect only" })
  let denied = true
  let lookups = 0
  const requested: string[] = []
  const model = { providerID: "test", id: "audit", variant: "high" }
  const locations: string[] = []
  let registry = "cold"
  let onDispatch: (() => Promise<void>) | undefined
  const ctx = {
    agent: {
      async list({ location }: { location: { directory: string } }) {
        locations.push(location.directory)
        if (registry === "cold") {
          registry = "ready"
          return { location, data: [] }
        }
        const data = [
          { id: "worker", mode: "all" },
          { id: "security", mode: "subagent", model },
        ]
        if (registry === "missing") data.pop()
        if (registry === "primary") data[1].mode = "primary"
        data.push({ id: "explore", mode: "subagent" })
        return { location: registry === "wrong" ? { directory } : location, data }
      },
    },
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
            resources: [resources[0]],
            source: { type: "tool", messageID: "message", id: "call" },
          })
          requested.push(resources[0])
          if (denied) throw denial
        }
        permissions.set(action, resources)
        runner.cancel?.abort()
        if (action === "subagent") return onDispatch?.()
      },
    },
    event: {
      async *subscribe({ signal }: { signal: AbortSignal }) {
        const sessionID = await event.promise
        if (signal.aborted) return
        yield { type: "session.execution.succeeded", data: { sessionID } }
        delivered.resolve()
        yield { type: "session.execution.succeeded", data: { sessionID: await late.promise } }
        lateDelivered.resolve()
      },
    },
    rpc: {
      register(_: unknown, handlers: { overview: Overview; stageReview: StageReview }) {
        overview = handlers.overview
        stageReview = handlers.stageReview
        return {
          events: {
            emit(name: string, data: unknown) {
              updates.push({ name, data })
            },
          },
        }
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
  async function saveAt(seconds: number, input: unknown) {
    const now = Date.now
    try {
      Date.now = () => seconds * 1000
      return await call(runner, "plan_save", { draft: input })
    } finally {
      Date.now = now
    }
  }
  assert.equal((await saveAt(1700000000, draft)).plan.revision, 1)
  await assert.rejects(call(runner, "plan_save", { draft }), /revision/)
  const initial = await call(runner, "plan_control", { action: "start" })
  assert.equal(initial.plan.revision, 2)
  await assert.rejects(call(runner, "plan_save", { draft, revision: 1 }), /revision/)
  sessions.set("foreign", { ...main, id: "foreign" })
  const foreign = { ...runner, sessionID: "foreign" }
  await assert.rejects(call(foreign, "plan_read"), /another session/)
  await assert.rejects(
    call(foreign, "plan_save", { draft, revision: initial.plan.revision }, "build"),
    /Plan belongs to another session/,
  )
  assert.deepEqual((await call(runner, "plan_read")).plan, initial.plan)
  sessions.delete("foreign")
  assert.equal(Object.keys(initial)[0], "scheduling")
  assert.deepEqual(initial.scheduling.newly_eligible, [
    { stage: "WP1", task: "T1", agent: "worker", purpose: "verify" },
  ])
  const stage = { stage: "WP1" }
  const prepare = { prepare_handoff: true }
  const handoff = "# Verify HANDOFF_SENTINEL\n\n- Read the code  \n- Report findings\n"
  const start = { ...stage, task: "T1", handoff }
  const before = await call(runner, "plan_read")
  assert.deepEqual(before.next, [{ ...stage, task: "T1", agent: "worker" }])
  for (const role of ["explore", "security"]) {
    await assert.rejects(call(runner, "plan_read", {}, role), /Main agent/)
  }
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
    { ...start, agent: "security" },
    { ...start, model },
    { ...start, task: " " },
  ]) {
    await assert.rejects(call(runner, "task_start", bad))
  }
  await assert.rejects(call(runner, "task_start", { ...start, task: "T2" }), /Expected T1/)
  assert.deepEqual(await call(runner, "plan_read"), before)
  const tasks = draft.stages[0].tasks
  const independent = {
    ...draft.stages[0],
    name: "WP2",
    tasks: [{ ...tasks[0], name: "T3", agent: "security" }],
  }
  const expanded = await call(runner, "plan_save", {
    draft: { ...draft, stages: [...draft.stages, independent] },
    revision: before.plan.revision,
  })
  assert.deepEqual(expanded.scheduling.newly_eligible, [
    { stage: "WP2", task: "T3", agent: "security", purpose: "verify" },
  ])
  assert.equal(expanded.scheduling.next.length, 2)
  tasks.push({ ...tasks[0], name: "T2" })
  const saved = await call(runner, "plan_save", { draft, revision: expanded.plan.revision })
  assert.deepEqual(saved.scheduling.newly_eligible, [])
  await assert.rejects(call(runner, "task_start", start), /prepare_handoff/)
  assert.deepEqual((await call(runner, "plan_read", prepare)).plan, saved.plan)
  runner.cancel = new AbortController()
  await assert.rejects(call(runner, "task_start", start), { name: "AbortError" })
  delete runner.cancel
  onDispatch = () => Promise.reject(denial)
  await assert.rejects(call(runner, "task_start", start), (error) => error === denial)
  assert.deepEqual(permissions.get("subagent"), ["worker"])
  const store = new PlanStore(directory)
  const reassign = (agent: "security" | "worker") =>
    store.update(async (entry) => {
      assert.ok(entry)
      entry.plan.stages[0].tasks[0].agent = agent
      return { plan: entry.plan, result: undefined }
    })
  onDispatch = () => reassign("security")
  await assert.rejects(call(runner, "task_start", start), /Plan changed/)
  await reassign("worker")
  const plans = join(directory, ".opencode-plans")
  const original = join(plans, (await store.discover())[0].basename)
  const moved = join(plans, `renamed-${saved.plan.created_at}.json`)
  onDispatch = () => rename(original, moved)
  await assert.rejects(call(runner, "task_start", start), /Plan changed/)
  await rename(moved, original)
  onDispatch = undefined
  assert.equal(locations.length, 0)
  assert.equal(sessions.size, 1)
  assert.equal(prompts.length, 0)
  await assert.rejects(lstat(data), { code: "ENOENT" })
  const started = await call(runner, "task_start", { ...start, stage: before.plan.stages[0].id })
  const worktree = join(data, "opencode", ".worktrees", `root-stage-${started.plan.stages[0].id}`)
  assert.equal(started.plan.stages[0].worktree_path, worktree)
  assert.ok(!Object.hasOwn(started, "stageStatus"))
  assert.deepEqual(locations, [worktree, worktree])
  assert.deepEqual(
    new Set(permissions.get("task_start")),
    new Set([
      directory,
      join(directory, ".opencode-plans"),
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
  const dependent = { ...independent, blocked_by: ["WP1"] }
  const revised = { ...draft, stages: [...draft.stages, dependent] }
  const dormant = await call(runner, "plan_save", {
    draft: { ...draft, stages: [...draft.stages, independent] },
    revision: started.plan.revision,
  })
  assert.deepEqual(dormant.scheduling.next, [])
  const resumed = await call(runner, "plan_control", { action: "resume" })
  assert.deepEqual(resumed.scheduling.newly_eligible, expanded.scheduling.newly_eligible)
  const blocked = await call(runner, "plan_save", {
    draft: revised,
    revision: resumed.plan.revision,
  })
  assert.deepEqual(blocked.scheduling.next, [])
  await assert.rejects(
    call(runner, "task_start", { stage: "WP2", task: "T3", handoff }),
    /No ready/,
  )
  const worker = sessions.get(started.plan.stages[0].tasks[0].session_id)
  const parent = sessions.get(started.plan.stages[0].session_id)
  assert.ok(worker)
  assert.ok(parent)
  const request = { sessionID: main.id, stageSessionID: started.plan.stages[0].session_id }
  const live = { review: { root: worktree, base: verified_head } }
  assert.deepEqual(await stageReview(request), live)
  assert.deepEqual(await stageReview({ ...request, stageSessionID: String(worker.id) }), {
    review: null,
  })
  for (const mismatch of [{ projectID: "other" }, { location: main.location }, { metadata: {} }]) {
    sessions.set(request.stageSessionID, { ...parent, ...mismatch })
    assert.deepEqual(await stageReview(request), { review: null })
  }
  sessions.set(request.stageSessionID, parent)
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
  const active = (await call(runner, "plan_read")).plan.stages[0].tasks[0]
  assert.equal(active.status, "ACTIVE")
  assert.equal(active.handoff, handoff)
  const review = { prepare_review: "WP1" }
  const unchanged = { ...finish, no_changes: true }
  await assert.rejects(call(runner, "task_finish", unchanged), /prepare_review/)
  await assert.rejects(call(runner, "plan_read", { ...prepare, ...review }), /only one/)
  await assert.rejects(call(runner, "plan_read", review, "custom"), /build/)
  const count = lookups
  denied = true
  await assert.rejects(call(runner, "plan_read", review), (error) => error === denial)
  assert.equal(lookups, count)
  denied = false
  skills.push({ id: "simplify-diff", name: "incremental-commits", content: "diff body" })
  await assert.rejects(call(runner, "plan_read", review), /incremental-commits.*missing/)
  skills.push({ id: "incremental-commits", name: "guide", content: "commit body" })
  const bodies = await call(runner, "plan_read", { prepare_review: started.plan.stages[0].id })
  assert.deepEqual(requested.slice(-2), ["simplify-diff", "incremental-commits"])
  assert.equal(bodies.simplify_diff, "diff body")
  assert.equal(bodies.incremental_commits, "commit body")
  worker.time = { idle: 6 }
  await assert.rejects(call(runner, "task_finish", unchanged), /prepare_review/)
  await call(runner, "plan_read", review)
  await call(runner, "plan_control", { action: "resume" })
  await assert.rejects(call(runner, "task_finish", unchanged), /prepare_review/)
  await call(runner, "plan_read", review)
  await assert.rejects(call(runner, "task_finish", finish), /no_changes/)
  const unlocked = await call(runner, "task_finish", unchanged)
  assert.deepEqual(unlocked.scheduling.newly_eligible, [
    { ...stage, task: "T2", agent: "worker", purpose: "verify" },
  ])
  assert.deepEqual((await call(runner, "plan_read")).next, [
    { ...stage, task: "T2", agent: "worker" },
  ])
  const second = { ...start, task: "T2" }
  await assert.rejects(call(runner, "task_start", second), /prepare_handoff/)
  await call(runner, "plan_read", prepare)
  const paused = await call(runner, "plan_control", { action: "pause" })
  assert.deepEqual(paused.scheduling.next, [])
  await assert.rejects(call(runner, "task_start", second), /No ready|resume/)
  await assert.rejects(call(runner, "plan_read", prepare), /resume/)
  await assert.rejects(call(runner, "stage_merge", { ...stage, verified_head }), /resume/)
  const restarted = await call(runner, "plan_control", { action: "resume" })
  assert.deepEqual(restarted.scheduling.newly_eligible, unlocked.scheduling.newly_eligible)
  await assert.rejects(call(runner, "task_start", second), /prepare_handoff/)
  await call(runner, "plan_read", prepare)
  const next = await call(runner, "task_start", second)
  assert.doesNotMatch(prompts[5], /untrusted prior result/)
  const child = sessions.get(next.plan.stages[0].tasks[1].session_id)
  assert.ok(child)
  Object.assign(child, { outcome: "succeeded", time: { idle: 6 } })
  await writeFile(join(worktree, "example"), "verified\n")
  assert.deepEqual(await stageReview(request), live)
  await call(runner, "plan_read", review)
  git(worktree, "add", "example")
  git(worktree, "commit", "-qm", "example")
  const head = git(worktree, "rev-parse", "HEAD")
  const done = await call(runner, "task_finish", { ...finish, verified_head: head })
  assert.deepEqual(done.scheduling.newly_ready_for_review, ["WP1"])
  assert.deepEqual(await stageReview(request), live)
  assert.deepEqual((await call(runner, "plan_read")).ready_for_review, ["WP1"])
  const merge = { ...stage, verified_head: head }
  await assert.rejects(call(runner, "stage_merge", merge), /prepare_review/)
  const full = await call(runner, "plan_read", review)
  assert.equal(full.verified_head, head)
  assert.equal(full.simplify_diff, "diff body")
  assert.equal(full.incremental_commits, undefined)
  await assert.rejects(call(runner, "stage_merge", { ...stage, verified_head }), /prepare_review/)
  await call(runner, "stage_intervention", { ...stage, manual: false, issue: "inspect" })
  const restored = await call(runner, "stage_resume", stage)
  assert.deepEqual(restored.scheduling.newly_ready_for_review, ["WP1"])
  await assert.rejects(call(runner, "stage_merge", merge), /prepare_review/)
  await call(runner, "plan_read", review)
  const merged = await call(runner, "stage_merge", merge)
  assert.deepEqual(merged.scheduling.newly_eligible, expanded.scheduling.newly_eligible)
  assert.ok(permissions.get("stage_merge")?.includes(worktree))
  await call(runner, "plan_read", prepare)
  const audit = { stage: "WP2", task: "T3", handoff }
  const countBefore = sessions.size
  for (registry of ["wrong", "primary", "missing"]) {
    const failed = await call(runner, "task_start", audit)
    assert.equal(failed.detail.dispatched, false)
    assert.match(failed.detail.issue, /agent location|Not a subagent|Missing subagent/)
    assert.equal(sessions.size, countBefore)
    await call(runner, "stage_resume", { stage: "WP2" })
    await call(runner, "plan_read", prepare)
  }
  registry = "ready"
  const last = await call(runner, "task_start", audit)
  const finalWorker = sessions.get(last.plan.stages[1].tasks[0].session_id)
  assert.ok(finalWorker)
  assert.deepEqual(permissions.get("subagent"), ["security"])
  assert.equal(finalWorker.agent, "security")
  assert.deepEqual(finalWorker.model, model)
  assert.equal(finalWorker.parentID, last.plan.stages[1].session_id)
  assert.equal(locations.at(-1), last.plan.stages[1].worktree_path)
  assert.deepEqual(finalWorker.location, { directory: locations.at(-1), workspaceID: undefined })
  assert.doesNotMatch(JSON.stringify(finalWorker.permissions), /allow|ask/)
  assert.match(prompts[6], /Read-only: make no changes/)
  finalWorker.agent = "worker"
  await assert.rejects(steer(runner, { stage: "WP2" }), /identity/)
  finalWorker.agent = "security"
  Object.assign(finalWorker, { outcome: "succeeded", time: { idle: 7 } })
  const finalReview = { prepare_review: "WP2" }
  await call(runner, "plan_read", finalReview)
  await assert.rejects(
    call(runner, "task_finish", { ...finish, stage: "WP2", verified_head: head }),
    /no_changes/,
  )
  await call(runner, "task_finish", { ...unchanged, stage: "WP2", verified_head: head })
  await call(runner, "plan_read", finalReview)
  const result = await call(runner, "stage_merge", { stage: "WP2", verified_head: head })
  assert.equal(result.scheduling.completed, true)
  const completed = result.plan
  assert.equal(completed.status, "COMPLETED")
  assert.deepEqual(await call(runner, "plan_read"), { plan: null })
  const history = await readFile(original)
  assert.deepEqual((await overview({ sessionID: main.id })).plan, completed)
  assert.deepEqual(await stageReview(request), { review: { ...live.review, head } })
  const ambiguous = JSON.parse(history.toString())
  ambiguous.stages[1].session_id = request.stageSessionID
  await writeFile(original, JSON.stringify(ambiguous))
  assert.deepEqual(await stageReview(request), { review: null })
  await writeFile(original, history)
  assert.equal(notices.length, 1)
  assert.doesNotMatch(JSON.stringify([prompts, notices, completed]), /diff body|commit body/)
  assert.equal(prompts.length, 7)
  const mixed = {
    ...independent,
    tasks: [
      { ...tasks[0], agent: "explore" },
      { ...independent.tasks[0], blocked_by: ["T1"] },
    ],
  }
  const { plan: nextPlan } = await saveAt(1700000001, { ...draft, title: "Mixed", stages: [mixed] })
  assert.notEqual(nextPlan.id, completed.id)
  assert.ok(nextPlan.created_at > completed.created_at)
  assert.equal(nextPlan.status, "DRAFT")
  assert.deepEqual(await overview({ sessionID: main.id }), { plan: nextPlan })
  assert.deepEqual(await stageReview(request), { review: { ...live.review, head } })
  sessions.set("foreign", { ...main, id: "foreign" })
  assert.deepEqual(await stageReview({ ...request, sessionID: "foreign" }), { review: null })
  assert.deepEqual(await overview({ sessionID: foreign.sessionID }), { plan: null })
  await call(runner, "plan_control", { action: "start" })
  await call(runner, "plan_read", prepare)
  const search = (await call(runner, "task_start", { ...audit, task: "T1" })).plan.stages[0]
  const explorer = sessions.get(search.tasks[0].session_id)
  finalWorker.time = { idle: 10 }
  late.resolve(last.plan.stages[1].tasks[0].session_id)
  await lateDelivered.promise
  assert.equal(notices.length, 1)
  assert.deepEqual(await readFile(original), history)
  assert.ok(explorer)
  assert.deepEqual(permissions.get("subagent"), ["explore"])
  assert.equal(explorer.agent, "explore")
  assert.deepEqual(explorer.model, main.model)
  assert.equal(explorer.parentID, search.session_id)
  assert.deepEqual(explorer.location, { directory: search.worktree_path, workspaceID: undefined })
  Object.assign(explorer, { outcome: "succeeded", time: { idle: 8 } })
  await call(runner, "plan_read", finalReview)
  await call(runner, "task_finish", { ...unchanged, stage: "WP2", verified_head: head })
  const pending = await call(runner, "plan_read", prepare)
  assert.deepEqual(pending.next, [{ stage: "WP2", task: "T3", agent: "security" }])
  const unexpected = (await call(runner, "task_start", audit)).plan.stages[0]
  const auditor = sessions.get(unexpected.tasks[1].session_id)
  assert.ok(auditor)
  assert.notEqual(auditor.id, explorer.id)
  assert.equal(auditor.agent, "security")
  assert.deepEqual(auditor.model, model)
  assert.equal(auditor.parentID, explorer.parentID)
  assert.deepEqual(auditor.location, explorer.location)
  Object.assign(auditor, { outcome: "succeeded", time: { idle: 9 } })
  await call(runner, "plan_read", finalReview)
  git(unexpected.worktree_path, "commit", "--allow-empty", "-qm", "unexpected")
  await assert.rejects(
    call(runner, "task_finish", {
      ...finish,
      stage: "WP2",
      verified_head: git(unexpected.worktree_path, "rev-parse", "HEAD"),
    }),
    /Read-only task/,
  )
  updates.length = 0
  const cancelled = await call(runner, "plan_control", { action: "cancel" })
  assert.equal(cancelled.plan.id, nextPlan.id)
  assert.equal(cancelled.plan.status, "CANCELLED")
  assert.deepEqual(updates, [{ name: "updated", data: { sessionID: main.id } }])
  await dispose?.()
  const unload = await plugin.setup(ctx)
  assert.deepEqual(await overview({ sessionID: main.id }), { plan: cancelled.plan })
  assert.deepEqual(await overview({ sessionID: foreign.sessionID }), { plan: null })
  assert.deepEqual(await overview({ sessionID: "missing" }), { plan: null })
  assert.deepEqual(await call(runner, "plan_read"), { plan: null })
  await unload?.()
})

function checkEvents(stderr: string) {
  assert.doesNotMatch(
    stderr,
    /HANDOFF_SENTINEL|untrusted prior result|planning-engine-|WP[12]|Missing subagent|Permission denied/,
  )
  const events = stderr
    .trimEnd()
    .split("\n")
    .map((line) => {
      const record = JSON.parse(line)
      assert.equal(record.level, "debug")
      assert.equal(new Date(record.time).toISOString(), record.time)
      return record
    })
  const outcomes = []
  let pending
  for (const [i, record] of events.entries()) {
    if (record.event === "operation.attempt") {
      assert.equal(pending, undefined)
      pending = record.operation
    } else if (record.event.startsWith("operation.")) {
      assert.equal(record.operation, pending)
      pending = undefined
      outcomes.push(record)
      if (record.event === "operation.failed") continue
      assert.equal(events[i - 1].event, "plan.update.published")
      assert.equal(events[i - 1].revision, record.revision)
      assert.equal(events[i + 1].event, "schedule")
      assert.equal(events[i + 1].revision, record.revision)
    }
  }
  assert.equal(pending, undefined)
  const applied = outcomes.filter((e) => e.event === "operation.applied")
  const pause = applied.findIndex((e) => e.operation === "plan_control" && e.action === "pause")
  assert.ok(pause >= 0)
  assert.equal(applied[pause].status, "PAUSED")
  assert.equal(applied[pause + 1].operation, "plan_control")
  assert.equal(applied[pause + 1].action, "resume")
  assert.equal(applied[pause + 1].status, "ACTIVE")
  const intervention = applied.findIndex((e) => e.operation === "stage_intervention")
  assert.ok(intervention >= 0)
  assert.equal(applied[intervention].stageStatus, "NEEDS_INTERVENTION")
  assert.equal(applied[intervention + 1].operation, "stage_resume")
  assert.equal(applied[intervention + 1].stageStatus, "DONE")
  assert.equal(events.filter((e) => e.event === "worker.notified").length, 1)
  const starts = outcomes.filter((e) => e.operation === "task_start")
  assert.equal(starts.filter((e) => e.event === "operation.applied").length, 5)
  assert.equal(starts.filter((e) => e.event === "operation.blocked").length, 3)
  assert.ok(starts.some((e) => e.event === "operation.failed"))
  assert.ok(outcomes.some((e) => e.operation === "task_finish" && e.stageStatus === "DONE"))
  assert.ok(outcomes.some((e) => e.operation === "stage_merge" && e.status === "COMPLETED"))
  assert.ok(events.some((e) => e.event === "schedule" && e.unlocked === 1))
}
