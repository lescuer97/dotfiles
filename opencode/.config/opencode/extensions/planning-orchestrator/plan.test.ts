import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type TestContext, test } from "node:test"
import {
  currentPlan,
  type Draft,
  DraftSchema,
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

test("new tasks initialize required stored fields", () => {
  const plan = newPlan(draft(), "session", "main")
  const { agent, attempts, commits } = plan.stages[0].tasks[0]
  assert.deepEqual([agent, attempts, commits], ["worker", 0, []])
  for (const field of ["agent", "attempts", "commits"]) {
    const incomplete = structuredClone(plan)
    Reflect.deleteProperty(incomplete.stages[0].tasks[0], field)
    assert.throws(() => PlanSchema.parse(incomplete))
  }
})

test("task roles persist across edits and freeze when started", () => {
  const input = draft()
  const task = input.stages[0].tasks[0]
  const plan = newPlan(input, "session", "main")
  const saved = plan.stages[0].tasks[0]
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

test("derives stage barriers and schedules only ready work", () => {
  const plan = newPlan(draft(), "session", "main")
  const [a, b] = plan.stages
  assert.equal(plan.revision, 1)
  assert.equal(plan.status, "DRAFT")
  for (const stage of plan.stages) {
    assert.equal(stage.status, "NOT_STARTED")
    assert.equal(stage.tasks[0].status, "NOT_STARTED")
  }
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
  first.tasks[0].commits = ["abc123"]
  assert.deepEqual(PlanSchema.parse(plan), plan)
  first.tasks[0].handoff = "  "
  assert.throws(() => PlanSchema.parse(plan))
  first.tasks[0].handoff = "# Keep me"
  const invalid = structuredClone(input)
  Object.assign(invalid.stages[0].tasks[0], { handoff: "not draft material" })
  assert.throws(() => DraftSchema.parse(invalid))
  input.stages[1].tasks[0].instructions = "changed"
  const revised = revisePlan(plan, input)
  assert.equal(revised.id, plan.id)
  assert.equal(revised.stages[1].id, plan.stages[1].id)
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
  return { root, store: new PlanStore(root) }
}

test("plan diagnostics are opt-in and distinguish publication from rejection", async (t) => {
  const sentinel = "sensitive-plan-58a7df"
  const script = `
    import assert from "node:assert/strict"
    import { newPlan, revisePlan, PlanStore } from "./plan.ts"
    const input = JSON.parse(process.argv[1])
    const store = new PlanStore(process.env.PLAN_TEST_ROOT)
    const plan = newPlan(input, input.title, input.title)
    await store.update(async () => ({ plan, result: null }))
    const revised = revisePlan(plan, input)
    await assert.rejects(store.update(async () => {
      throw new Error(input.title)
    }), { message: input.title })
    await assert.rejects(store.update(async () => ({
      plan: { ...revised, title: " " }, result: null
    })))
    await store.update(async () => ({
      plan: { ...revised, status: "CANCELLED", revision: 2 }, result: null
    }))
    const collision = newPlan(input, input.title, input.title)
    collision.created_at = plan.created_at
    await assert.rejects(store.update(async () => ({
      plan: collision, result: null
    })), /retry next second/)
  `
  for (const section of ["", "planning-orchestrator"]) {
    const { root } = await repo(t)
    const input = JSON.stringify({ ...draft(), title: sentinel })
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", script, input], {
      cwd: import.meta.dirname,
      encoding: "utf8",
      env: { ...process.env, NODE_DEBUG: section, PLAN_TEST_ROOT: root },
    })
    assert.equal(child.status, 0, child.stderr)
    assert.equal(child.stdout, "")
    if (!section) {
      assert.equal(child.stderr, "")
      continue
    }
    assert.ok(!child.stderr.includes(sentinel))
    assert.ok(!child.stderr.includes(root))
    const records = child.stderr
      .trimEnd()
      .split("\n")
      .map((line) => {
        const { time, extension, level, event, ...fields } = JSON.parse(line)
        assert.equal(extension, "planning-orchestrator")
        assert.equal(new Date(time).toISOString(), time)
        assert.equal(level, "debug")
        assert.equal(typeof event, "string")
        return { event, fields }
      })
    const fieldsFor = (name: string) =>
      records.filter(({ event }) => event === name).map(({ fields }) => fields)
    const initial = { status: "DRAFT", revision: 1 }
    const counts = { ...initial, stages: 2, tasks: 2 }
    assert.deepEqual(fieldsFor("plan.create.ok")[0], counts)
    assert.deepEqual(fieldsFor("plan.revise.ok"), [counts])
    assert.deepEqual(fieldsFor("plan.read.ok")[0], initial)
    assert.ok(fieldsFor("plan.discover.ok").some(({ entries }) => entries === 1))
    assert.deepEqual(fieldsFor("plan.update.published"), [
      { from: "NONE", to: "DRAFT", revision: 1 },
      { from: "DRAFT", to: "CANCELLED", revision: 2 },
    ])
    assert.deepEqual(fieldsFor("plan.update.failed"), [
      { phase: "callback" },
      { phase: "validate" },
      { phase: "publish" },
    ])
  }
})

test("per-plan writes preserve history and serialize edits at the original path", async (t) => {
  const { root, store } = await repo(t)
  const dir = join(root, ".opencode-plans")
  const exclude = join(root, ".git/info/exclude")
  await writeFile(exclude, "# existing")
  const create = (at: number) =>
    store.update(async (entry) => {
      assert.equal(entry, null)
      const plan = { ...newPlan(draft(), "session", "main"), created_at: at, modified_at: at }
      return { plan, result: plan }
    })
  const a = await create(100)
  await store.update(async (entry) => {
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
    writer.update(async (entry) => {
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
      store.update(async (entry) => {
        assert.ok(entry)
        return { plan: Object.assign(entry.plan, change), result: null }
      }),
    )
    assert.equal(await readFile(second, "utf8"), before)
  }
  await assert.rejects(
    store.update(async (entry) => {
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

test("discovery is inert", async (t) => {
  const { root, store } = await repo(t)
  const before = await readdir(root)
  const exclude = join(root, ".git/info/exclude")
  const rules = await readFile(exclude, "utf8")
  assert.deepEqual(await store.discover(), [])
  assert.deepEqual(await readdir(root), before)
  assert.equal(await readFile(exclude, "utf8"), rules)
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
