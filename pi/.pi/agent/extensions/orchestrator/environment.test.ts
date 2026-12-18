import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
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

test('background setup releases the reservation and waits for a current operator decision', async t => {
  const { bindPlan, reviewPlan } = await import('./binding.ts')
  const { ensureIntegration } = await import('./integration.ts')
  const { executionController } = await import('./scheduler.ts')
  const { trialBus } = await import('./trial-bus.ts')
  const { attention } = await import('./attention.ts')
  const { setupPreview } = await import('./environment.ts')
  const { temp, cwd } = testCheckout(t)
  const old = process.env.PI_CODING_AGENT_DIR
  process.env.PI_CODING_AGENT_DIR = join(temp, 'pi')
  t.after(() => {
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = old
  })
  const directory = join(temp, 'state')
  const source = { cwd, path: 'example.md' }
  git(cwd, 'switch', '--detach', 'HEAD')
  writeFileSync(join(cwd, source.path), '# Example\n## WP1 — Check\n- [ ] T1 — Check\n  - Done when: Checked\n')
  const plan = reviewPlan(source)
  await bindPlan(directory, source, plan.fingerprint)
  ensureIntegration(directory, source)
  const trial = trialBus()
  const noPrompt = async () => assert.fail('Unexpected prompt')
  const connect = () => executionController(trial.bus, directory, source, undefined, undefined, undefined,
    dir => setup(cwd, dir, 'worker', noPrompt, false, 'background'))
  const controller = connect()
  const tree = await controller.provision('WP1', plan.head)
  const [worker] = await controller.start()
  const path = join(cwd, '.pi/environment.toml')
  mkdirSync(join(cwd, '.pi'), { recursive: true })
  const recipe = '[worker]\ncommands=["echo approved >> receipt"]'
  writeFileSync(path, recipe)
  assert.deepEqual(await controller.completed({ runId: worker, terminal:'observed', success:true, summary:'done' }), [])
  const restored = connect()
  const state = await restored.inspect()
  assert.equal(state.paused, false)
  assert.equal(state.attempts.length, 1)
  assert.equal(state.attempts[0].state, 'implemented')
  const token = state.workspaces[0].pendingSetup!
  assert.ok(token)
  assert.match(setupPreview(cwd, tree.cwd, token)!, /echo approved/)
  assert.deepEqual(attention(directory, 'Example', plan, state).map(r => r.action), ['setup WP1 ' + token])
  const receipt = join(tree.cwd, 'receipt')
  const approve = () => restored.approveSetup('WP1', token,
    dir => setup(cwd, dir, 'worker', noPrompt, false, { token }))
  writeFileSync(path, recipe + '\n# changed')
  assert.equal(setupPreview(cwd, tree.cwd, token), undefined)
  await assert.rejects(approve(), /changed/)
  assert.equal(existsSync(receipt), false)
  writeFileSync(path, recipe)
  await restored.pause()
  await approve()
  await assert.rejects(approve(), /changed/)
  assert.equal(trial.calls.length, 1)
  assert.equal((await restored.inspect()).workspaces[0].pendingSetup, undefined)
  await restored.resume()
  assert.equal(trial.calls[1].agent, 'debug')
  assert.equal(readFileSync(receipt, 'utf8'), 'approved\n')
})
