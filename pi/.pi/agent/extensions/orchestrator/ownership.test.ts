import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, linkSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { testCheckout } from './test-fixture.ts'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { git } from './binding.ts'
import { proveDuplicate, proveOwned } from './ownership.ts'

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
    const nested = [...events.slice(0, 3), ...pair('codemode', {code:'await tools.write(...)'}, 'Script completed')]
    writeFileSync(session, nested.map(e => JSON.stringify(e)).join('\n'))
    assert.equal(proveOwned(w,path,[runId]), undefined, 'nested write without direct tool evidence')
    writeFileSync(session, events.map(e => JSON.stringify(e)).join('\n'))
    const owned = proveOwned(w,path,[runId])
    assert.ok(owned)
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
