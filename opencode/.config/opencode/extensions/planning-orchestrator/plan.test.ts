import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type TestContext, test } from "node:test"
import {
  currentPlan,
  type Draft,
  DraftSchema,
  FileSchema,
  newPlan,
  nextTask,
  planFilename,
  PlanFilenameSchema,
  PlanSchema,
  PlanStore,
  readyStages,
  revisePlan,
  sessionPlan,
} from "./plan.ts"

function draft(): Draft {
  return {
    title: "Test",
    stages: [1, 2].map((n) => ({
      name: `WP${n}`,
      description: "stage",
      scope: "scope",
      contracts: "contracts",
      review: "manual",
      blocked_by: [],
      tasks: [
        {
          name: `T${n}`,
          purpose: "test",
          instructions: "run",
          done_when: "green",
          checks: [],
          blocked_by: n === 2 ? ["T1"] : [],
        },
      ],
    })),
  }
}

test("plan filenames normalize the original title and append Unix seconds", () => {
  const at = 1798329600
  const name = planFilename("../Fix  Blank/Search Names!", at)
  assert.equal(name, "fix-blank-search-names-1798329600.json")
  assert.equal(planFilename("!!!", at), "plan-1798329600.json")
  assert.equal(planFilename("a".repeat(60), at), `${"a".repeat(48)}-${at}.json`)
  const prefix = "b".repeat(47)
  assert.equal(planFilename(`${prefix} more`, at), `${prefix}-${at}.json`)
  assert.throws(() => planFilename("test", at + 0.5))
})

test("discovered plan filenames require a bare basename but no current title", () => {
  const name = "original-title-1798329600.json"
  assert.equal(PlanFilenameSchema.parse(name), name)
  for (const prefix of ["../", "dir/", "dir\\", "a".repeat(49)]) {
    assert.throws(() => PlanFilenameSchema.parse(prefix + name))
  }
})

test("task roles default only on persistence and freeze when started", () => {
  const input = draft()
  const task = input.stages[0].tasks[0]
  const plan = newPlan(input, "session", "main")
  const saved = plan.stages[0].tasks[0]
  Reflect.deleteProperty(saved, "agent")
  assert.equal(PlanSchema.parse(plan).stages[0].tasks[0].agent, "worker")
  for (const agent of ["build", "plan", "general", "custom"]) {
    Object.assign(task, { agent })
    Object.assign(saved, { agent })
    assert.throws(() => DraftSchema.parse(input))
    assert.throws(() => PlanSchema.parse(plan))
  }
  saved.agent = "worker"
  task.agent = "explore"
  const revised = revisePlan(plan, DraftSchema.parse(input))
  revised.stages[0].tasks[0].status = "ACTIVE"
  const preserved = revisePlan(revised, DraftSchema.parse(draft()))
  assert.equal(preserved.stages[0].tasks[0].agent, "explore")
  task.agent = "security"
  assert.throws(() => revisePlan(revised, input), /T1/)
})

test("authored fields reject blank text but allow manual checks", () => {
  const input = draft()
  DraftSchema.parse(input)
  assert.throws(() => DraftSchema.parse({ ...input, title: " \t\n" }))
  input.stages[0].tasks[0].checks.push(" ")
  assert.throws(() => DraftSchema.parse(input))
})

test("active pointer identifies the sole unfinished plan, never history", () => {
  const current = newPlan(draft(), "session", "main")
  const other = newPlan(draft(), "other", "main")
  const file = { schema_version: 1, active_plan_id: current.id, plans: [current, other] }
  assert.throws(() => FileSchema.parse(file))
  other.status = "CANCELLED"
  for (const status of ["DRAFT", "ACTIVE", "PAUSED"] as const) {
    current.status = status
    FileSchema.parse(file)
    assert.throws(() => FileSchema.parse({ ...file, active_plan_id: null }))
    assert.throws(() => FileSchema.parse({ ...file, active_plan_id: other.id }))
  }
  current.status = "COMPLETED"
  assert.throws(() => FileSchema.parse(file))
  FileSchema.parse({ ...file, active_plan_id: null })
})

test("derives stage barriers and schedules only ready work", () => {
  const plan = newPlan(draft(), "session", "main")
  const [a, b] = plan.stages
  assert.deepEqual(b.blocked_by, [a.id])
  assert.deepEqual(b.tasks[0].blocked_by, [a.tasks[0].id])
  assert.deepEqual(readyStages(plan), [])
  plan.status = "ACTIVE"
  assert.deepEqual(readyStages(plan), [a])
  assert.equal(nextTask(plan, a), a.tasks[0])
  assert.equal(nextTask(plan, b), undefined)
  plan.status = "PAUSED"
  assert.equal(nextTask(plan, a), undefined)
  plan.status = "ACTIVE"
  a.status = "ACTIVE"
  assert.equal(nextTask(plan, a), a.tasks[0])
  a.tasks[0].status = "ACTIVE"
  assert.equal(nextTask(plan, a), undefined)
  a.tasks[0].status = "DONE"
  a.status = "DONE"
  assert.deepEqual(readyStages(plan), [])
  a.status = "MERGED"
  assert.deepEqual(readyStages(plan), [b])
  assert.equal(nextTask(plan, b), b.tasks[0])
  b.status = "ACTIVE"
  assert.equal(nextTask(plan, b), b.tasks[0])
})

test("validates a deep dependency chain without growing the call stack", () => {
  const stage = draft().stages[0]
  const [task] = stage.tasks
  const length = 12000
  stage.tasks = Array.from({ length }, (_, i) => ({
    ...task,
    name: `T${i + 1}`,
    blocked_by: i + 1 < length ? [`T${i + 2}`] : [],
  }))
  const input = { title: "Chain", stages: [stage] }
  assert.ok(DraftSchema.safeParse(input).success)
  stage.tasks[length - 1].blocked_by.push("T1")
  assert.equal(DraftSchema.safeParse(input).success, false)
})

test("rejects duplicate names, missing refs, cycles and missing persisted barriers", () => {
  const input = draft()
  input.stages[0].blocked_by.push("WP2")
  assert.throws(() => DraftSchema.parse(input))
  input.stages[0].blocked_by = []
  input.stages[1].tasks[0].name = "T1"
  assert.throws(() => DraftSchema.parse(input))
  input.stages[1].tasks[0].name = "T2"
  input.stages[1].tasks[0].blocked_by = ["T3"]
  assert.throws(() => DraftSchema.parse(input))
  const plan = newPlan(draft(), "session", "main")
  plan.stages[1].blocked_by = []
  assert.throws(() => PlanSchema.parse(plan))
  plan.stages[1].blocked_by = [plan.stages[0].id]
  plan.stages[0].blocked_by = [plan.stages[1].id]
  assert.throws(() => PlanSchema.parse(plan))
})

test("revision preserves execution state and protects started work", () => {
  const input = draft()
  const plan = newPlan(input, "session", "main")
  const first = plan.stages[0]
  first.status = "ACTIVE"
  first.tasks[0].status = "ACTIVE"
  first.tasks[0].attempts = 1
  assert.deepEqual(PlanSchema.parse(plan), plan)
  first.tasks[0].handoff = "  "
  assert.throws(() => PlanSchema.parse(plan))
  first.tasks[0].handoff = "# Keep me"
  const invalid = structuredClone(input)
  Object.assign(invalid.stages[0].tasks[0], { handoff: "not draft material" })
  assert.throws(() => DraftSchema.parse(invalid))
  input.stages[1].tasks[0].instructions = "changed"
  const revised = revisePlan(plan, input)
  assert.deepEqual(revised.stages[0], first)
  assert.equal(revised.stages[1].tasks[0].id, plan.stages[1].tasks[0].id)
  assert.equal(revised.stages[1].tasks[0].instructions, "changed")
  input.stages[0].tasks[0].checks.push("test")
  assert.throws(() => revisePlan(plan, input), /T1/)
  first.status = "MERGED"
  assert.throws(() => revisePlan(plan, input), /WP1/)
})

function git(root: string, ...args: string[]) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8" })
}

async function repo(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "plan-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  git(root, "init", "-q")
  return { root, store: new PlanStore(root), path: join(root, ".planning-orchestrator.json") }
}

test("per-plan writes preserve history and serialize edits at the original path", async (t) => {
  const { root, store } = await repo(t)
  const dir = join(root, ".opencode-plans")
  const exclude = join(root, ".git/info/exclude")
  await writeFile(exclude, "# existing")
  const create = (at: number) =>
    store.updatePlan(async (entry) => {
      assert.equal(entry, null)
      const plan = { ...newPlan(draft(), "session", "main"), created_at: at, modified_at: at }
      return { plan, result: plan }
    })
  const a = await create(100)
  await store.updatePlan(async (entry) => {
    assert.ok(entry)
    assert.equal(entry.plan.id, a.id)
    entry.plan.status = "CANCELLED"
    return { plan: entry.plan, result: null }
  })
  const first = join(dir, "test-100.json")
  const history = await readFile(first)
  await assert.rejects(create(100), /retry next second/)
  assert.deepEqual(await readFile(first), history)
  const b = await create(101)
  const second = join(dir, "test-101.json")
  const edit = (writer: PlanStore, title?: string) =>
    writer.updatePlan(async (entry) => {
      assert.ok(entry)
      assert.equal(entry.basename, "test-101.json")
      assert.equal(entry.plan.id, b.id)
      if (title) entry.plan.title = title
      entry.plan.revision++
      return { plan: entry.plan, result: entry.plan.revision }
    })
  assert.equal(await edit(store, "Changed"), 2)
  const revisions = await Promise.all([edit(store), edit(new PlanStore(root))])
  assert.deepEqual(
    revisions.sort((a, b) => a - b),
    [3, 4],
  )
  const before = await readFile(second, "utf8")
  assert.deepEqual(JSON.parse(before), { ...b, title: "Changed", revision: 4 })
  for (const change of [{ title: " " }, { id: a.id }, { created_at: 102 }]) {
    await assert.rejects(
      store.updatePlan(async (entry) => {
        assert.ok(entry)
        return { plan: Object.assign(entry.plan, change), result: null }
      }),
    )
  }
  await assert.rejects(
    store.updatePlan(async (entry) => {
      assert.ok(entry)
      entry.plan.stages[1].tasks[0].id = a.id
      return { plan: entry.plan, result: null }
    }),
    /Duplicate ID/,
  )
  assert.equal(await readFile(second, "utf8"), before)
  assert.equal(await edit(store), 5)
  assert.deepEqual(await readFile(first), history)
  assert.deepEqual((await readdir(dir)).sort(), ["test-100.json", "test-101.json"])
  assert.equal((await stat(dir)).mode & 0o777, 0o700)
  for (const file of [first, second]) assert.equal((await stat(file)).mode & 0o777, 0o600)
  assert.equal(await readFile(exclude, "utf8"), "# existing\n/.opencode-plans/\n")
  await writeFile(join(dir, "crash.tmp"), "partial")
  assert.equal(git(root, "status", "--porcelain", "-uall"), "")
})

test("discovery is inert and ignores legacy state", async (t) => {
  const { root, store, path } = await repo(t)
  await writeFile(path, "broken")
  const before = await readdir(root)
  const exclude = join(root, ".git/info/exclude")
  const rules = await readFile(exclude, "utf8")
  assert.deepEqual(await store.discover(), [])
  assert.deepEqual(await readdir(root), before)
  assert.equal(await readFile(exclude, "utf8"), rules)
  assert.equal(await readFile(path, "utf8"), "broken")
})

test("discovery selects unfinished work and session history by seconds then basename", async (t) => {
  const { root, store } = await repo(t)
  const dir = join(root, ".opencode-plans")
  await mkdir(dir)
  await writeFile(join(dir, "a-10.json.crash.tmp"), "broken")
  await writeFile(join(dir, "notes"), "broken")
  async function seed(
    name: string,
    session: string,
    status: "COMPLETED" | "CANCELLED" | "PAUSED",
    at: number,
  ) {
    const plan = { ...newPlan(draft(), session, "main"), status, created_at: at }
    await writeFile(join(dir, planFilename(name, at)), JSON.stringify(plan))
    return plan
  }
  const winner = await seed("z", "history", "CANCELLED", 10)
  await seed("a", "history", "COMPLETED", 10)
  await seed("zz", "history", "COMPLETED", 9)
  await seed("later", "owner", "COMPLETED", 11)
  assert.equal(currentPlan(await store.discover()), null)
  const paused = await seed("original", "owner", "PAUSED", 8)
  const entries = await store.discover()
  assert.deepEqual(currentPlan(entries), { basename: "original-8.json", plan: paused })
  assert.deepEqual(sessionPlan(entries, "owner"), currentPlan(entries))
  assert.equal(sessionPlan(entries, "unrelated"), null)
  for (const order of [entries, [...entries].reverse()])
    assert.deepEqual(sessionPlan(order, "history"), { basename: "z-10.json", plan: winner })
})

test("discovery rejects unsafe or invalid paths without echoing content", async (t) => {
  for (const kind of [
    "directory link",
    "file link",
    "nonregular",
    "tracked",
    "filename",
    "JSON",
    "schema",
    "timestamp",
  ]) {
    await t.test(kind, async (t) => {
      const { root, store } = await repo(t)
      const dir = join(root, ".opencode-plans")
      const path = join(dir, kind === "filename" ? "Bad-1.json" : "a-1.json")
      const plan = {
        ...newPlan(draft(), "private-value", "main"),
        created_at: kind === "timestamp" ? 2 : 1,
      }
      if (kind === "directory link") await symlink(root, dir)
      else {
        await mkdir(dir)
        if (kind === "file link") await symlink("missing", path)
        else if (kind === "nonregular") await mkdir(path)
        else {
          if (kind === "schema") Object.assign(plan, { "private-value": true })
          await writeFile(path, kind === "JSON" ? "private-value" : JSON.stringify(plan))
          if (kind === "tracked") git(root, "add", "-f", "--", path)
        }
      }
      await assert.rejects(store.discover(), (error: Error) => {
        const expected = kind === "directory link" ? dir : path.slice(root.length + 1)
        assert.ok(error.message.includes(expected))
        assert.doesNotMatch(error.message, /private-value/)
        return true
      })
    })
  }
})

test("discovery names both conflicting files", async (t) => {
  for (const kind of ["plan", "stage", "task", "unfinished"]) {
    await t.test(kind, async (t) => {
      const { root, store } = await repo(t)
      const dir = join(root, ".opencode-plans")
      await mkdir(dir)
      const a = newPlan(draft(), "one", "main")
      const b = newPlan(draft(), "two", "main")
      a.created_at = b.created_at = 1
      b.status = kind === "unfinished" ? "ACTIVE" : "COMPLETED"
      if (kind === "plan") b.id = a.id
      if (kind === "stage") b.stages[1].id = a.stages[0].tasks[0].id
      if (kind === "task") b.stages[1].tasks[0].id = a.id
      await writeFile(join(dir, "a-1.json"), JSON.stringify(a))
      await writeFile(join(dir, "b-1.json"), JSON.stringify(b))
      await assert.rejects(store.discover(), (error: Error) => {
        assert.match(error.message, kind === "unfinished" ? /unfinished/ : /Duplicate ID/)
        assert.match(error.message, /a-1\.json/)
        assert.match(error.message, /b-1\.json/)
        return true
      })
    })
  }
})

test("read is inert; updates serialize across stores, validate and exclude once", async (t) => {
  const { root, store, path } = await repo(t)
  assert.deepEqual((await store.read()).plans, [])
  await assert.rejects(stat(path), { code: "ENOENT" })
  await store.update((file) => {
    const plan = newPlan(draft(), "session", "main")
    file.plans.push(plan)
    file.active_plan_id = plan.id
  })
  const revisions = await Promise.all(
    [store, new PlanStore(root)].map((s) => s.update(async (file) => ++file.plans[0].revision)),
  )
  assert.deepEqual(
    revisions.sort((a, b) => a - b),
    [2, 3],
  )
  assert.equal((await stat(path)).mode & 0o777, 0o600)
  assert.equal(git(root, "status", "--porcelain"), "")
  const exclude = await readFile(join(root, ".git/info/exclude"), "utf8")
  assert.equal(
    exclude.split("\n").filter((line) => line === "/.planning-orchestrator.json").length,
    1,
  )
  assert.equal(
    exclude.split("\n").filter((line) => line === "/.planning-orchestrator.json.*.tmp").length,
    1,
  )
  git(root, "check-ignore", "-q", "--", ".planning-orchestrator.json.crash.tmp")
  const before = await readFile(path, "utf8")
  await assert.rejects(store.update((file) => file.plans.push(file.plans[0])))
  assert.equal(await readFile(path, "utf8"), before)
  assert.equal((await store.read()).plans[0].revision, 3)
})

test("refuses symlink and tracked state", async (t) => {
  const { store, path, root } = await repo(t)
  await symlink("missing", path)
  await assert.rejects(
    store.update(() => {}),
    { code: "ELOOP" },
  )
  await rm(path)
  await writeFile(path, "{}")
  git(root, "add", "-f", "--", ".planning-orchestrator.json")
  await assert.rejects(
    store.update(() => {}),
    /tracked/,
  )
})
