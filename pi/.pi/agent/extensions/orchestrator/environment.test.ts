import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { temporaryDirectory, testCheckout } from './test-fixture.ts'
import { git } from './binding.ts'
import { setup } from './environment.ts'

test('trusted environment provisioning, isolation, recovery and invalidation', async t => {
  const { temp, cwd: project } = testCheckout(t)
  const old = process.env.PI_CODING_AGENT_DIR
  process.env.PI_CODING_AGENT_DIR = join(temp, 'pi')
  t.after(() => {
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = old
  })
  mkdirSync(join(project, '.pi'))
  const path = join(project, '.pi/environment.toml')
  const tree = (name: string) => {
    const dir = join(temp, name)
    git(project, 'worktree', 'add', '--detach', '--no-checkout', dir, 'HEAD')
    writeFileSync(join(dir, '.gitignore'), '.env.local\n')
    return dir
  }
  const cwd = tree('first')
  const yes = async () => true
  const no = async () => false
  writeFileSync(path, `[environment]
copy = [".env.local"]
[variables]
PORT = "\${PI_PORT}"
[setup]
commands = ['echo "$PORT $PI_WORKTREE_ID" >> result']
[worker]
commands = ['echo worker >> result']`)
  writeFileSync(join(project, '.env.local'), 'local')
  await assert.rejects(setup(project, cwd, 'worker', no), /declined/)
  await setup(project, cwd, 'worker', yes)
  await setup(project, cwd, 'worker', no)
  assert.equal(readFileSync(join(cwd, '.env.local'), 'utf8'), 'local')
  const result = (dir: string) => readFileSync(join(dir, 'result'), 'utf8')
  assert.match(result(cwd), /^\d+ [a-f0-9]+\nworker\n$/)
  writeFileSync(path, readFileSync(path, 'utf8') + '\n[scheduler]\nslots = 3')
  await setup(project, cwd, 'worker', no)
  const second = tree('second')
  await setup(project, second, 'orchestrator', no)
  assert.notEqual(result(cwd).split(' ')[0], result(second).split(' ')[0])
  for (const root of [project, cwd]) mkdirSync(join(root, 'apps'))
  writeFileSync(join(project, 'apps/.env.local'), 'nested')
  writeFileSync(path, `[environment]
copy = [".env.local", "apps/.env.local"]
watch = ["apps/package.json"]
[worker]
commands = ['echo "$PI_PORT" >> result']`)
  await assert.rejects(setup(project, cwd, 'worker', yes, true), /active/)
  await assert.rejects(setup(project, cwd, 'worker', no), /declined/)
  await setup(project, cwd, 'worker', yes)
  assert.equal(readFileSync(join(cwd, 'apps/.env.local'),'utf8'), 'nested')
  const once = result(cwd)
  assert.equal(once.trim().split('\n').at(-1), once.split(' ')[0])
  await setup(project, cwd, 'worker', no)
  assert.equal(result(cwd), once)
  writeFileSync(join(cwd, 'apps/package.json'), '{}')
  await setup(project, cwd, 'worker', no)
  assert.equal(result(cwd), once + once.split(' ')[0] + '\n')
  writeFileSync(join(cwd, 'apps/.env.local'), 'local edits')
  await assert.rejects(setup(project, cwd, 'worker', yes), /changed/)
  writeFileSync(path, '')
  await setup(project, cwd, 'worker', yes)
  const third = tree('third')
  writeFileSync(path, '[setup]\ncommands=["exit 1"]')
  await assert.rejects(setup(project, third, 'worker', yes), /failed/)
  await assert.rejects(setup(project, third, 'worker', no), /Incomplete/)
  // The destination can appear while approval is pending. Never overwrite it.
  writeFileSync(path, '[environment]\ncopy=[".env.local"]')
  const dest = join(third, '.env.local')
  await assert.rejects(setup(project, third, 'worker', async title => {
    if (title.startsWith('Trust')) writeFileSync(dest, 'local')
    return true
  }), /failed at copying/)
  await assert.rejects(setup(project, third, 'worker', no), /Retry declined/)
  await setup(project, third, 'worker', yes)
  writeFileSync(path, '[environment]\nwatch=["input"]\n[setup]\ncommands=["mkdir input"]')
  await assert.rejects(setup(project, third, 'worker', yes), /failed at recording/)
  rmSync(join(third,'input'), { recursive: true })
  writeFileSync(path, '[environment]\nwatch=["input"]')
  await assert.rejects(setup(project, third, 'worker', no), /Retry declined/)
  await setup(project, third, 'worker', yes)
  writeFileSync(path, '[environment]\ncopy=["linked"]')
  symlinkSync(path, join(project, 'linked'))
  await assert.rejects(setup(project, third, 'worker', yes), /regular file/)
})

test('environment editor validates and saves on submit', async t => {
  const project = temporaryDirectory(t)
  const { configure, slotLimit } = await import('./environment.ts')
  const edit = (value?: string) => configure(project, { editor: async () => value })
  assert.equal(slotLimit(project), 8)
  await assert.rejects(edit('[scheduler]\nslots=0'), /positive integer/)
  await edit()
  assert.equal(slotLimit(project), 8)
  await edit('[scheduler]\nslots=3')
  assert.equal(slotLimit(project), 3)
  const folder = join(project, 'extensions', 'subagent')
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, 'config.json'), JSON.stringify({ maxActiveAsyncRunsPerSession: 2, globalConcurrencyLimit: 4 }))
  assert.equal(slotLimit(project, project), 2)
  writeFileSync(join(folder, 'config.json'), JSON.stringify({ maxActiveAsyncRunsPerSession: 0, globalConcurrencyLimit: 5 }))
  assert.equal(slotLimit(project, project), 3)
  await edit('[scheduler]\nslots=2')
  assert.equal(slotLimit(project), 2)
  const linked = join(project, 'linked')
  mkdirSync(linked)
  symlinkSync(join(project, '.pi'), join(linked, '.pi'))
  await assert.rejects(configure(linked, { editor: async () => undefined }), /linked/)
})
