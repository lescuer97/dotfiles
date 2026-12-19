import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { git, reviewPlan } from './binding.ts'
import type { Receipt } from './broker.ts'
import type { Context } from './host.ts'
import { Pool } from './pool.ts'
import { open } from './run.ts'
import { testCheckout } from './test-fixture.ts'
import { trialBus } from './trial-bus.ts'

export async function actionFixture(t: TestContext, limit = 2, markdown = `# Existing checks
## WP2 — Export
- [ ] T4 — Save exports
  - Done when: Exports persist
## WP3 — Preferences
- [ ] T5 — Save preferences
  - Done when: Preferences persist`) {
  const { temp, cwd } = testCheckout(t)
  git(cwd, 'switch', '--detach', 'HEAD')
  const source = { cwd, path: 'example.md' }
  writeFileSync(join(cwd, source.path), markdown)
  const directory = join(temp, 'run')
  const input = join(temp, 'input')
  const intentInput = join(temp, 'intent-input')
  const response = join(temp, 'response')
  const gate = join(temp, 'gate')
  const oldPath = process.env.PATH
  process.env.PATH = temp + ':' + oldPath
  t.after(() => { process.env.PATH = oldPath })
  writeFileSync(join(temp, 'pi'), `#!/usr/bin/env node
const fs = require('node:fs')
const input = JSON.parse(fs.readFileSync(0, 'utf8'))
const reply = fs.existsSync(${JSON.stringify(response)}) ? JSON.parse(fs.readFileSync(${JSON.stringify(response)}, 'utf8')) : {}
if (input.classify) {
  fs.writeFileSync(${JSON.stringify(intentInput)}, JSON.stringify(input))
  console.log(JSON.stringify({ ordered: reply.ordered ?? true }))
  process.exit()
}
fs.writeFileSync(${JSON.stringify(input)}, JSON.stringify(input))
function send() {
  const { offered, wait, ordered, afterInspect, ...base } = reply
  const rest = input.observations?.length && afterInspect ? afterInspect : base
  if (offered) {
    const target = input.offered?.find(item => item.kind === offered.kind) ?? {}
    rest.action = { kind: target.kind, packageId: target.packageId, requestId: target.requestId, order: input.speech, ...offered }
  }
  console.log(JSON.stringify(rest))
}
if (reply.wait) {
  const timer = setInterval(() => {
    if (fs.existsSync(${JSON.stringify(gate)})) { clearInterval(timer); send() }
  }, 20)
} else send()
`, { mode: 0o700 })
  const trial = trialBus()
  const control = { trusted: true, owner: true, confirm: false, confirms: 0, choice: '', changed: 0,
    onConfirm: undefined as ((title: string, text: string) => boolean | Promise<boolean>) | undefined }
  const ctx = { cwd, isProjectTrusted: () => control.trusted, sessionManager: { getSessionId: () => 'owner' },
    ui: { notify() {}, select: async () => control.choice, confirm: async (title: string, text: string) => {
      control.confirms++
      return control.onConfirm ? control.onConfirm(title, text) : control.confirm
    } },
  } as unknown as Context
  const attach = () => open({ events: trial.bus }, ctx, source, directory, new Pool(limit),
    reviewPlan(source).fingerprint, () => { control.changed++ }, () => control.owner)
  const run = await attach()
  t.after(() => run.close())
  const receipts: Receipt[] = []
  run.broker.localBus.on('command.receipt', value => receipts.push(value))
  const reply = (value: object) => writeFileSync(response, JSON.stringify(value))
  const evidence = () => JSON.parse(readFileSync(input, 'utf8'))
  const intent = () => JSON.parse(readFileSync(intentInput, 'utf8'))
  const release = () => writeFileSync(gate, '')
  const report = (job: typeof trial.calls[number], body: object) => ({
    runId: job.runId, toolCallId: job.toolCallId, mode: 'single', success: true, state: 'complete',
    results: [{ agent: job.agent, success: true, output: JSON.stringify(body) }],
  })
  const finish = (job: typeof trial.calls[number], body: object) => run.worker.native(job.runId, report(job, body))
  async function startObserved() {
    await run.execution.start()
    trial.observed = true
    return trial.calls[0]
  }
  return { temp, cwd, source, markdown, directory, attach, run, trial, control, receipts, reply, evidence, intent, release, report, finish, startObserved }
}
