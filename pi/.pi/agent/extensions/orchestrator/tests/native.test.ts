import assert from 'node:assert/strict'
import { test } from 'node:test'
import { randomUUID } from 'node:crypto'
import type { Attempt } from '../plans/binding.ts'
import { observed, orphanReport, parseReport, responseFormat } from '../execution/native.ts'
import { call, Unconfirmed } from '../bus/rpc.ts'
import orchestrator from '../index.ts'

const runId = randomUUID()
const requestId = randomUUID()
const toolCallId = `rpc-spawn-${requestId}`
const attempt: Attempt = { runId, requestId, packageId: 'WP1', task: 'T1', check: 'Saved', agent: 'debug', state: 'running' }
const report = { check: 'Saved', passed: true, evidence: 'save.test passed' }
const child = { agent: 'debug', success: true, output: JSON.stringify(report) }
const event = { runId, toolCallId, mode: 'single', success: true, state: 'complete', results: [child] }

test('native report must match the request, specialist, check and complete result', () => {
  assert.deepEqual(parseReport(attempt, event)?.verification, report)
  assert.equal(parseReport(attempt, { ...event, toolCallId: 'wrong' }), undefined)
  for (const change of [{ agent: 'worker' }, { outputPartial: true }, { output: 'passed' },
    { output: JSON.stringify({ ...report, check: 'Unrelated' }) }, { output: JSON.stringify({ ...report, passed: 'true' }) }]) {
    assert.equal(parseReport(attempt, { ...event, results: [{ ...child, ...change }] })?.success, false)
  }
})

test('a successful result cannot replace observed process proof for the correct runner', () => {
  const proof = { version: 1, runId, state: 'observed', runnerProcessInstanceId: randomUUID() }
  const status = (change: object) => ({ runId, toolCallId, lifecycleStatus: { processTerminal: { ...proof, ...change } } })
  assert.ok(observed(status({}), attempt))
  assert.ok(!observed(event, attempt))
  for (const patch of [{ state: 'pending' }, { state: 'unknown' }, { runId: randomUUID() }, { childIndex: 0 }]) {
    assert.ok(!observed(status(patch), attempt))
  }
})

test('snapshot identity is checked before accepting review evidence', () => {
  const review = { ...attempt, agent: 'security' as const, stage: 'security' as const, digest: 'current' }
  const result = (digest: string) => parseReport(review, { ...event, results: [{ ...child, agent: 'security', output: JSON.stringify({ ...report, complete: true, stage: 'security', digest }) }] })
  assert.equal(result('stale')?.success, false)
  assert.equal(result('current')?.review?.passed, true)
})

test('RPC preserves specialist restrictions and removes reply listeners on shutdown', async () => {
  const controller = new AbortController()
  let removed = false
  const options = { context: 'fresh', agentScope: 'user', maxOutput: { bytes: 12000, lines: 160 } }
  const pending = call({
    signal: controller.signal,
    on: () => () => { removed = true },
    emit: (_, message) => {
      assert.deepEqual((message as { params: unknown }).params, { agent: 'worker', ...options })
      controller.abort()
    },
  }, requestId, 'spawn', { agent: 'worker', ...options })
  await assert.rejects(pending, error => error instanceof Unconfirmed && /session closed/.test(error.message))
  assert.ok(removed)
})

test('loading registers commands only; untrusted projects cannot launch', async () => {
  const commands = new Map<string, Parameters<Parameters<typeof orchestrator>[0]['registerCommand']>[1]>()
  let shutdown!: (event: unknown, ctx: import('../host.ts').Context) => Promise<void>
  orchestrator({
    events: { on: () => assert.fail(), emit: () => assert.fail() },
    registerShortcut: (key) => assert.ok(['alt+o', 'ctrl+shift+o'].includes(key)),
    registerCommand: (name, command) => commands.set(name, command),
    on: (_, fn) => {
      shutdown = fn
    },
  })
  assert.deepEqual([...commands.keys()], ['orchestrations'])
  const messages: string[] = []
  const ctx: import('../host.ts').Context = {
    hasUI: true,
    cwd: process.cwd(),
    isProjectTrusted: () => false,
    ui: {
      select: async () => undefined,
      input: async () => undefined,
      editor: async () => undefined,
      setStatus: () => {},
      custom: async () => assert.fail(),
      confirm: async () => assert.fail(),
      notify: (s) => messages.push(s),
    },
    sessionManager: { getSessionId: () => 'trial', getBranch: () => [] },
  }
  await commands.get('orchestrations')!.handler('', ctx)
  assert.match(messages[0], /trust/)
  await shutdown({}, ctx)
})

test('all specialists have a single JSON payload with explicit success and failure evidence', () => {
  const cases: Attempt[] = [{ ...attempt, agent: 'worker' }, attempt]
  const stages = { scope: 'reviewer', simplify: 'worker', document: 'worker', final: 'debug', standards: 'reviewer', spec: 'reviewer', security: 'security', draft: 'scout' } as const
  for (const stage of Object.keys(stages) as (keyof typeof stages)[]) {
    cases.push({ ...attempt, agent: stages[stage], stage, digest: 'reviewed' })
  }
  for (const a of cases) {
    const prompt = responseFormat(a)
    const [success, failure] = prompt.split('\n').slice(-2).map(line => JSON.parse(line.slice(line.indexOf('{'))))
    const result = (body: object) => parseReport(a, { ...event, results: [{ ...child, agent: a.agent, output: JSON.stringify(body) }] })
    assert.equal(result(success)?.success, true)
    assert.equal(result(failure)?.success, false)
    assert.equal(result(failure)?.summary, failure.evidence ?? failure.summary)
  }
})

test('native rejection and partial or multiple payloads cannot certify work', () => {
  assert.equal(parseReport(attempt, { ...event, results: [] })?.summary, 'Expected one specialist result')
  for (const patch of [{ acceptance: { status: 'rejected' } }, { truncated: true }, { output: child.output + '\n{}' }]) {
    assert.equal(parseReport(attempt, { ...event, results: [{ ...child, ...patch }] })?.success, false)
  }
})

test('a successfully exited runtime without a report is incomplete, not passed or rejected', () => {
  const status = { state: 'complete', success: true, runId, toolCallId, agent: 'debug' }
  const empty = { ...status, mode: 'single', results: [] }
  const missing = orphanReport(attempt, status)
  assert.equal(missing.reportIssue, true)
  assert.equal(missing.success, false)
  assert.deepEqual(orphanReport(attempt, empty), missing)
  assert.equal(orphanReport(attempt, event).success, true)
  assert.equal(orphanReport(attempt, { ...event, results: [child, child] }).summary, 'Expected one specialist result')
  for (const change of [{ acceptance: { status: 'rejected' } }, { agent: 'worker' }, { skipped: true }, { state: 'stopped' }, { success: false }])
    assert.equal(orphanReport(attempt, { ...empty, ...change }).reportIssue, undefined)
})

test('only explicit, complete negative assessments authorize corrections', () => {
  const assess = (a: Attempt, body: object) => parseReport(a, { ...event, results: [{ ...child, agent: a.agent, output: JSON.stringify(body) }] })
  const negative = { ...report, passed: false, evidence: 'save.test fails because the second save overwrites the first', correctable: true }
  for (const category of ['permission', 'infrastructure', 'ambiguity', undefined]) {
    const result = assess(attempt, { ...negative, category })
    assert.equal(result?.success, false)
    assert.equal(result?.category, category)
    if (!category) assert.match(result!.summary, /Missing failure category/)
    assert.ok(!result?.correctable)
  }
  const changes = { ...negative, category: 'changes-requested' }
  assert.ok(assess(attempt, changes)?.correctable)
  assert.ok(!assess(attempt, { ...changes, check: 'wrong' })?.correctable)
  assert.equal(assess(attempt, { ...changes, passed: true })?.success, false)
  assert.ok(!assess({ ...attempt, agent: 'worker' }, { ...changes, implemented: false, summary: 'failed' })?.correctable)
  const stages = { final: 'debug', standards: 'reviewer', spec: 'reviewer', security: 'security' } as const
  for (const stage of Object.keys(stages) as (keyof typeof stages)[]) {
    const a = { ...attempt, stage, agent: stages[stage], digest: 'current' }
    const finding = { ...changes, stage, digest: a.digest, complete: true }
    const success = { stage, digest: a.digest, complete: true, passed: true, evidence: 'Checked the patch', category: null }
    assert.equal(assess(a, success)?.review?.passed, true)
    assert.equal(assess(a, { ...success, category: 'unknown' })?.success, false)
    assert.equal(assess(a, { ...finding, category: null })?.success, false)
    assert.ok(assess(a, finding)?.correctable)
    for (const patch of [{ digest: 'stale' }, { complete: false }, { evidence: '' }, { category: 'unknown' }]) {
      assert.ok(!assess(a, { ...finding, ...patch })?.correctable)
    }
  }
})

test('draft titles map in order to an exact partition of approved files', async () => {
  const { commitGroups } = await import('../review/review.ts')
  const files = ['a', 'b', 'c']
  const draft = { commits: ['First', 'Second'], description: 'Ship changes', paths: [['b'], ['a', 'c']] }
  const a = { ...attempt, agent: 'scout' as const, stage: 'draft' as const, digest: 'reviewed' }
  const parse = (draft: unknown) => {
    const output = JSON.stringify({ ...report, stage: a.stage, digest: a.digest, complete: true, draft })
    return parseReport(a, { ...event, results: [{ ...child, agent: a.agent, output }] })?.review?.draft
  }
  const parsed = parse(draft)
  assert.deepEqual(parsed, draft)
  assert.deepEqual(commitGroups(parsed!, files), [{ title: 'First', paths: ['b'] }, { title: 'Second', paths: ['a', 'c'] }])
  assert.equal(parse({ commits:['All'], description:'Ship changes' }), undefined)
  for (const paths of [[files], [[], files], [['a'], ['b']], [['a'], files], [files, ['d']]]) {
    assert.throws(() => commitGroups({ ...draft, paths }, files))
  }
  assert.throws(() => commitGroups({ ...draft, commits: ['First', 'Second\nthird'] }, files))
})

test('only an explicit failed simplify report requests independent scope review', () => {
  const a = { ...attempt, agent:'worker' as const, stage:'simplify' as const, digest:'snapshot' }
  const parse = (category: string, digest = a.digest) => parseReport(a, {...event,results:[{...child,agent:a.agent,
    output: JSON.stringify({stage:a.stage,digest,category,passed:false,complete:false,requestScope:true,evidence:'dependency needed'})}]})
  assert.equal(parse('changes-requested')?.requestScope,true)
  assert.equal(parse('ambiguity')?.requestScope,undefined)
  assert.equal(parse('changes-requested','wrong')?.requestScope,undefined)
})

test('scope decisions must come from the reviewer with the matching snapshot and explicit paths', () => {
  const a = { ...attempt, agent:'reviewer' as const, stage:'scope' as const, digest:'snapshot' }
  const parse = (extraPaths: unknown, digest = a.digest) => parseReport(a, {...event,results:[{...child,agent:a.agent,
    output: JSON.stringify({stage:a.stage,digest,passed:true,complete:true,extraPaths,evidence:'trace'})}]})
  const paths = [{path:'src/helper.ts',reason:'The implementation calls this helper.'}]
  assert.deepEqual(parse(paths)?.review?.extraPaths, paths)
  assert.equal(parse(['src/helper.ts'])?.success,false)
  assert.equal(parse([{path:'src/helper.ts',reason:' '}])?.success,false)
  assert.equal(parse(undefined)?.success,false)
  assert.equal(parse([1])?.success,false)
  assert.equal(parse([], 'wrong')?.success,false)
})

test('only recognized permission needs can request project recovery', () => {
  const denied = (need: string, category = 'permission') => parseReport(attempt, { ...event, results: [
    { ...child, output: JSON.stringify({ ...report, passed: false, category, need }) },
  ] })
  assert.equal(denied('network')?.need, 'network')
  assert.equal(denied('dependencies')?.need, 'dependencies')
  assert.equal(denied('network', 'changes-requested')?.need, undefined)
  assert.equal(denied('run arbitrary shell')?.need, undefined)
})
