import { test } from 'node:test'
import { bindPlan, git, reviewPlan } from './binding.ts'
import { executionController } from './scheduler.ts'
import { ensureIntegration } from './integration.ts'
import { trialBus } from './trial-bus.ts'
import assert from 'node:assert/strict'
import { existsSync, linkSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { testCheckout } from './test-fixture.ts'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { proveDuplicate, proveOwned } from './ownership.ts'

function transcript(folder:string, parent:string, cwd:string, mode:string, path:string, content:string, start:string, end:string) {
  const pair = (name:string, args:object, text:string) => [
    {id:name, timestamp:start, message:{role:'assistant',content:[{type:'toolCall', id:name, name, arguments:args}]}},
    {parentId:name,timestamp:name === 'ls' ? start : end,message:{role:'toolResult',toolName:name,toolCallId:name,isError:name==='ls',content:[{text}]}}
  ]
  const events = [
    {type:'session',cwd,parentSession:parent + '.jsonl'},
    ...pair('ls',{path:mode},'Path not found: ' + join(cwd, mode)),
    ...pair('write',{path,content},'Successfully wrote to ' + path)
  ]
  const session = join(folder,'session.jsonl')
  return { events, session, pair }
}

test('worker evidence only authorizes exact untracked copies with unchanged identity', t => {
  const { temp, cwd } = testCheckout(t)
  const prev = process.env.PI_CODING_AGENT_DIR
  t.after(() => {
    if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = prev
  })
  process.env.PI_CODING_AGENT_DIR = temp
  git(cwd, 'switch', '-c', 'test-ownership')
  const w = { cwd, packageId: 'WP1', gitDir: join(cwd, '.git'), branch: 'test-ownership', base: git(cwd, 'rev-parse', 'HEAD') }
  const runId = randomUUID(), parentSessionId = randomUUID()
  const directory = join(temp, 'sessions', 'project')
  const parent = join(directory, 'date_' + parentSessionId)
  const folder = join(parent, runId, 'run-0')
  mkdirSync(folder, { recursive: true })
  mkdirSync(join(directory, 'subagent-artifacts'))
  writeFileSync(join(directory, 'subagent-artifacts', runId + '_worker_meta.json'), JSON.stringify({runId, parentSessionId, agent:'worker', exitCode:0}))
  for (const mode of ['move', 'remove']) {
    const path = mode + '/file.csv', expected = 'results/' + mode + '.csv', content = 'test'
    const file = join(cwd, path), copy = join(cwd, expected)
    const start = new Date(Date.now() - 50).toISOString()
    mkdirSync(join(cwd, mode))
    writeFileSync(file, content)
    const end = new Date().toISOString()
    const { events, session, pair } = transcript(folder, parent, cwd, mode, path, content, start, end)
    const nested = [...events.slice(0, 3), ...pair('codemode', {code:'await tools.write(...)'}, 'Script completed')]
    writeFileSync(session, nested.map(e => JSON.stringify(e)).join('\n'))
    assert.equal(proveOwned(w,path,[runId]), undefined, 'nested write without direct tool evidence')
    writeFileSync(session, events.map(e => JSON.stringify(e)).join('\n'))
    const owned = proveOwned(w,path,[runId])
    assert.ok(owned)
    const second = randomUUID()
    const other = join(parent, second, 'run-0')
    mkdirSync(other, { recursive: true })
    writeFileSync(join(directory, 'subagent-artifacts', second + '_worker_meta.json'), JSON.stringify({runId:second, parentSessionId, agent:'worker', exitCode:0}))
    writeFileSync(join(other, 'session.jsonl'), readFileSync(session))
    assert.equal(proveOwned(w,path,[runId, second]), undefined, 'ambiguous creator')
    assert.throws(() => owned.move('../outside'))
    if (mode === 'move') {
      symlinkSync(temp,join(cwd,'escape'))
      assert.throws(() => owned.move('escape/bad'))
      owned.move(expected)
      assert.equal(readFileSync(copy,'utf8'),content)
    } else {
      linkSync(file,copy)
      assert.equal(proveDuplicate(w,path,expected,[runId]),undefined)
      rmSync(copy)
      writeFileSync(copy,content)
      assert.throws(() => owned.move(expected))
      assert.equal(proveDuplicate(w,path,expected,[runId]),undefined)
      Object.assign(events[4], {timestamp:new Date().toISOString()})
      writeFileSync(session,events.map(e => JSON.stringify(e)).join('\n'))
      const p = proveDuplicate(w,path,expected,[runId])
      assert.ok(p)
      writeFileSync(copy,'different')
      assert.throws(p.remove)
      assert.ok(existsSync(file))
      writeFileSync(copy,content)
      proveDuplicate(w,path,expected,[runId])!.remove()
    }
    assert.equal(existsSync(file),false)
  }
})

for (const interrupt of [false, true]) test('record repair before verification, interrupted=' + interrupt, async t => {
  const { temp, cwd } = testCheckout(t)
  const old = process.env.PI_CODING_AGENT_DIR
  t.after(() => {
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = old
  })
  process.env.PI_CODING_AGENT_DIR = temp
  git(cwd, 'switch', '--detach', 'HEAD')
  const source = { cwd, path: 'example/README.md' }
  mkdirSync(join(cwd, 'example'), { recursive: true })
  writeFileSync(join(cwd, source.path), 'Paths relative to this README\n## WP1 — Export\n- [ ] T1 — Export CSV\n  - Done when: `output/data.csv` exists\n')
  const directory = join(temp, 'state')
  const plan = reviewPlan(source)
  await bindPlan(directory, source, plan.fingerprint)
  ensureIntegration(directory, source)
  const trial = trialBus()
  const controller = executionController(trial.bus, directory, source, undefined, undefined, {
    correctAutomatic: (id): Promise<void> => controller.correctAutomatic(id),
    async repair(id, description, evidence): Promise<string> {
      const result = await controller.repair(id, description, evidence, true)
      if (interrupt) throw Error('interrupted after repair')
      return result
    },
  })
  const tree = await controller.provision('WP1', plan.head)
  const [runId] = await controller.start()
  const parentSessionId = randomUUID()
  const sessions = join(temp, 'sessions', 'project')
  const parent = join(sessions, 'date_' + parentSessionId)
  const folder = join(parent, runId, 'run-0')
  mkdirSync(folder, { recursive: true })
  mkdirSync(join(sessions, 'subagent-artifacts'))
  writeFileSync(join(sessions, 'subagent-artifacts', runId + '_worker_meta.json'), JSON.stringify({runId, parentSessionId, agent:'worker', exitCode:0}))
  const path = 'output/data.csv', content = 'abc', expected = join(tree.cwd, 'example', path)
  const start = new Date(Date.now() - 50).toISOString()
  mkdirSync(join(tree.cwd, 'output'))
  writeFileSync(join(tree.cwd, path), content)
  const end = new Date(Date.now() + 50).toISOString()
  const {events, session} = transcript(folder, parent, tree.cwd, 'output', path, content, start, end)
  writeFileSync(session, events.map(e => JSON.stringify(e)).join('\n'))
  if (interrupt) {
    mkdirSync(join(tree.cwd, 'example', 'output'), {recursive:true})
    writeFileSync(expected, content)
  }
  const done = { terminal:'observed' as const, success:true, runId, summary:'done' }
  const [debug] = await controller.completed(done)
  const outcome = controller.completed({...done, runId:debug, success:false, summary:'misplaced output/data.csv should be example/output/data.csv'})
  if (interrupt) {
    await assert.rejects(outcome, /interrupted after repair/)
    const reopened = executionController(trial.bus, directory, source)
    assert.deepEqual(await reopened.resume(), [])
    const receipt = (await reopened.inspect()).attempts.at(-1)?.repair
    assert.equal(receipt?.status, 'applied')
    assert.match(receipt.description, /Remove duplicate output\/data.csv/)
  } else {
    assert.equal((await outcome).length, 1)
    assert.equal(trial.calls.at(-1)?.agent, 'debug')
    const state = await controller.inspect()
    assert.equal(state.corrections[0].retired.at(-1)?.repair?.status, 'applied')
    assert.match(state.corrections[0].instruction, /Move output\/data.csv/)
  }
  assert.equal(existsSync(join(tree.cwd, path)), false)
  assert.equal(readFileSync(expected, 'utf8'), content)
})
