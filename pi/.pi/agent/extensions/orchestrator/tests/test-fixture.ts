import assert from 'node:assert/strict'
import { once } from 'node:events'
import { connect } from 'node:net'
import { setImmediate } from 'node:timers/promises'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { TestContext } from 'node:test'
import { bindPlan, git, reviewPlan } from '../plans/binding.ts'
import { ensureIntegration } from '../workspace/integration.ts'

export const examplePlan = '## WP1 — Example\n- [ ] T1 — Task\n  - Done when: ready'

export function temporaryDirectory(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pi-test-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

export function testCheckout(t: TestContext) {
  const temp = temporaryDirectory(t)
  const cwd = join(temp, 'project')
  git(temp, 'clone', '-q', '--shared', '--no-checkout', '--', git(process.cwd(), 'rev-parse', '--show-toplevel'), cwd)
  return { temp, cwd }
}

export function testPlan(t: TestContext, markdown = examplePlan, {
  detached = false, path = 'example.md', stateDirectory = 'run',
} = {}) {
  const { temp, cwd } = testCheckout(t)
  if (detached) git(cwd, 'switch', '--detach', 'HEAD')
  const file = join(cwd, path)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, markdown)
  return { temp, cwd, directory: join(temp, stateDirectory), source: { cwd, path } }
}

export async function boundTestPlan(t: TestContext, markdown?: string, options?: Parameters<typeof testPlan>[2]) {
  const checkout = testPlan(t, markdown, options)
  const { directory, source } = checkout
  const plan = reviewPlan(source)
  await bindPlan(directory, source, plan.fingerprint)
  return { ...checkout, plan, main: ensureIntegration(directory, source) }
}

export function overrideEnv(t: TestContext, overrides: Record<string, string | undefined>) {
  const previous = Object.keys(overrides).map(key => [key, process.env[key]] as const)
  const apply = (entries: (readonly [string, string | undefined])[]) => {
    for (const [key, value] of entries) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
  t.after(() => apply(previous))
  apply(Object.entries(overrides))
}

export async function probeSocket(path: string) {
  const client = connect(path)
  try {
    await once(client, 'connect', { signal: AbortSignal.timeout(2000) })
  } finally {
    client.destroy()
  }
}

export function assertSocketUnavailable(path: string) {
  return assert.rejects(probeSocket(path), { code: path.startsWith('\0') ? 'ECONNREFUSED' : 'ENOENT' })
}

export async function socketRequest(path: string, frame: string | Buffer, tail?: Buffer) {
  const client = connect(path)
  client.setTimeout(3000, () => client.destroy(Error('No command reply')))
  client.write(frame)
  if (tail) {
    await setImmediate()
    client.end(tail)
  }
  let reply = ''
  for await (const chunk of client.setEncoding('utf8')) reply += chunk
  assert.match(reply, /^[^\n]+\n$/)
  return JSON.parse(reply)
}
