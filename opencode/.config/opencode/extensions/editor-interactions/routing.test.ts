import assert from "node:assert/strict"
import test from "node:test"
import { reviewRouting, stageReview } from "./routing.ts"

const text = "src/index.ts:12-19\n  keep this range\n"
const route = { chat: "stage", directory: "/tree" }
const signal = new AbortController().signal
type Client = Parameters<typeof reviewRouting>[0]
type Session = Awaited<ReturnType<Client["session"]["get"]>>

function fixture(chat = "stage") {
  const base = { projectID: "project", location: { directory: "/tree" }, time: {} }
  const metadata = { planningOwner: "owner", planningStage: "stage-id" }
  const sessions: Record<string, Session> = {
    plain: { ...base, id: "plain" },
    owner: { ...base, id: "owner", location: { directory: "/repo" }, agent: "build" },
    stage: { ...base, id: "stage", agent: "plan", metadata },
    child: { ...base, id: "child", agent: "worker", outcome: "succeeded", parentID: "stage", metadata: { ...metadata, planningTask: "task-id" } },
  }
  const task = { status: "ACTIVE", session_id: "child", agent: "worker" }
  const stage = { status: "ACTIVE", session_id: "stage", worktree_path: "/tree", tasks: [task] }
  const plan = { status: "ACTIVE", stages: [stage] }
  const state = {
    current: { ...route, chat } as typeof route | undefined,
    hook: () => {},
    ack: { sessionID: "", id: "message", type: "user", delivery: chat === "plain" ? "queue" : "steer" },
    calls: [] as unknown[],
    review: null as unknown,
    prompts: [] as unknown[],
  }
  const client: Client = {
    session: {
      async get({ sessionID }) { return sessions[sessionID] },
      async prompt(input) {
        state.prompts.push(input)
        return { ...state.ack, sessionID: state.ack.sessionID || input.sessionID }
      },
    },
    rpc: {
      async call(input) {
        state.calls.push(input)
        state.hook()
        return { output: { plan, review: state.review } }
      },
    },
  }
  const routing = reviewRouting(client, () => state.current)
  return { sessions, state, task, stage, plan, review: () => stageReview(client, { ...route, chat }, signal),
    open: () => routing.open(state.current, signal),
    send: (id = "child", abort = signal) => routing.submit(id, text, abort) }
}

test("only stage logs request owner comparisons, independent of active tasks", async () => {
  for (const chat of ["plain", "owner", "child"]) {
    const f = fixture(chat)
    await f.review()
    assert.deepEqual(f.state.calls, [])
  }
  const f = fixture()
  f.stage.tasks = []
  const root = "/tree"
  const base = "a".repeat(64)
  const head = "b".repeat(64)
  f.state.review = { root, base }
  assert.deepEqual(await f.review(), { root, revision: base })
  assert.deepEqual(f.state.calls, [{ rpcID: "planning-orchestrator", method: "stageReview",
    location: { directory: "/repo" }, input: { sessionID: "owner", stageSessionID: "stage" } }])
  f.state.review = { root, base, head }
  assert.deepEqual(await f.review(), { root, revision: `${base}..${head}` })
  for (const review of [null, { root: "/wrong", base }, { root, base: "HEAD" },
    { root, base: `${base};ls` }, { root, base: `${base}\n` }, { root, base, head: `${head}|quit` },
    { root, base, head: head.slice(0, 40) },
    { root, base, head: head.toUpperCase() }, { root, base, head: null }]) {
    f.state.review = review
    assert.equal(await f.review(), null)
  }
  f.state.review = { root, base }
  f.sessions.owner.projectID = "other"
  assert.equal(await f.review(), null)
  f.sessions.owner.projectID = "project"
  f.sessions.stage.fork = {}
  assert.equal(await f.review(), null)
})

for (const chat of ["plain", "stage", "child"]) {
  test(`review from ${chat} sends once to the confirmed destination`, async () => {
    const { state, open, send } = fixture(chat)
    const sessionID = chat === "plain" ? chat : "child"
    assert.equal(await open(), sessionID)
    assert.equal(await send(sessionID), undefined)
    const delivery = chat === "plain" ? "queue" : "steer"
    assert.deepEqual(state.prompts, [{ sessionID, text, resume: true, delivery }])
    assert.deepEqual(state.calls, Array(chat === "plain" ? 0 : 2).fill({
      rpcID: "planning-orchestrator", method: "overview",
      location: { directory: "/repo" }, input: { sessionID: "owner" },
    }))
  })
}

test("ordinary forks self-deliver regardless of outcome, but not after archival", async () => {
  const f = fixture("plain")
  f.sessions.plain.fork = { sessionID: "original" }
  f.sessions.plain.outcome = "failed"
  assert.equal(await f.open(), "plain")
  assert.equal(await f.send("plain"), undefined)
  f.sessions.plain.time = { archived: 1 }
  assert.equal(await f.send("plain"), "api")
  assert.deepEqual(f.state.prompts, [{ sessionID: "plain", text, resume: true, delivery: "queue" }])
  assert.deepEqual(f.state.calls, [])
})

test("busy workers accept observations; idle retries require task_steer", async () => {
  for (const chat of ["stage", "child"]) {
    for (const outcome of ["failed", "interrupted", undefined] as const) {
      const f = fixture(chat)
      const worker = f.sessions.child
      worker.outcome = undefined
      worker.time = { busy: 2, idle: 1 }
      assert.equal(await f.open(), "child")
      assert.equal(await f.send(), undefined)
      worker.outcome = outcome
      worker.time.idle = 2
      assert.equal(await f.send(), "unlinked")
      assert.equal(await f.open(), undefined)
      assert.deepEqual(f.state.prompts, [{ sessionID: "child", text, resume: true, delivery: "steer" }])
    }
  }
})

test("no passive fallback for invalid, inactive or ambiguous membership", async () => {
  const mutations: Array<(f: ReturnType<typeof fixture>) => void> = [
    f => f.plan.status = "PAUSED",
    f => f.stage.status = "DONE",
    f => f.task.status = "DONE",
    f => f.stage.tasks.push({ ...f.task, session_id: "other" }),
    f => f.plan.stages.push(f.stage),
    f => f.stage.session_id = "other",
    f => f.stage.worktree_path = "/other",
    f => f.sessions.child.parentID = "other",
    f => f.sessions.child.metadata!.planningStage = "other",
    f => f.sessions.child.metadata!.planningOwner = "other",
    f => f.sessions.child.projectID = "other",
    f => f.sessions.child.location = { directory: "/other" },
    f => f.sessions.child.agent = "security",
    f => f.sessions.child.time = { archived: 123 },
    f => f.sessions.stage.fork = {},
    f => f.sessions.owner.fork = {},
    f => f.sessions.child.fork = {},
    f => f.sessions.stage.metadata = { planningStage: "stage-id" },
    f => delete f.sessions.owner,
    f => f.state.hook = () => { throw new Error() },
  ]
  for (const mutate of mutations) {
    const f = fixture()
    mutate(f)
    assert.equal(await f.open(), undefined, String(mutate))
    assert.equal(await f.send("stage"), "unlinked")
    assert.deepEqual(f.state.prompts, [])
  }
})

test("old links and direct chats cannot follow task transitions", async () => {
  for (const chat of ["stage", "child"]) {
    const f = fixture(chat)
    assert.equal(await f.open(), "child")
    f.task.session_id = "next"
    f.sessions.next = { ...f.sessions.child, id: "next", metadata: { ...f.sessions.child.metadata, planningTask: "next-id" } }
    assert.equal(await f.send(), "unlinked")
    assert.equal(await f.send("next"), "unlinked")
    assert.equal(await f.open(), chat === "child" ? undefined : "next")
    assert.deepEqual(f.state.prompts, [])
  }
})

test("recheck route, disposal and abort after asynchronous lookups", async () => {
  for (const current of [undefined, { ...route, chat: "child" }, { ...route, directory: "/else" }, route]) {
    const f = fixture()
    const controller = new AbortController()
    await f.open()
    f.state.hook = () => {
      f.state.current = current
      if (current === route) controller.abort()
    }
    assert.equal(await f.send("child", controller.signal), "unlinked")
    assert.deepEqual(f.state.prompts, [])
  }
})

test("RPC errors fail closed and bad acknowledgements never retry", async () => {
  const f = fixture()
  await f.open()
  f.state.hook = () => { throw new Error() }
  assert.equal(await f.send(), "api")
  assert.deepEqual(f.state.prompts, [])
  for (const bad of [{ sessionID: "stage" }, { id: "" }, { type: "assistant" }, { delivery: "queue" }]) {
    const g = fixture()
    await g.open()
    Object.assign(g.state.ack, bad)
    assert.equal(await g.send(), "api")
    assert.equal(g.state.prompts.length, 1)
  }
  const plain = fixture("plain")
  await plain.open()
  plain.state.ack.delivery = "steer"
  assert.equal(await plain.send("plain"), "api")
  assert.equal(plain.state.prompts.length, 1)
})
