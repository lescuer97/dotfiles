import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const config = fileURLToPath(new URL('../.config', import.meta.url))
const fixture = fileURLToPath(new URL('orchestrator.lua', import.meta.url))

async function run(t, scenario, replies = []) {
  const temp = realpathSync(mkdtempSync('/tmp/pi-vim-'))
  const cwd = join(temp, 'checkout')
  mkdirSync(join(cwd, 'dir'), { recursive: true })
  writeFileSync(join(cwd, 'dir/a b.txt'), 'aé猫z\nsecond\n')
  writeFileSync(join(temp, 'outside.txt'), 'secret')
  const path = join(temp, 'bus.sock')
  const requests = []
  const server = createServer(socket => {
    let frame = ''
    socket.setEncoding('utf8').on('data', chunk => {
      frame += chunk
      if (!frame.includes('\n')) return
      const response = replies[requests.length]
      requests.push(JSON.parse(frame))
      if (response === 'timeout') return
      if (response === 'split') {
        socket.write('{"on')
        setTimeout(() => socket.end('line":true}\n'), 30)
      } else socket.end(response)
    })
  })
  t.after(() => {
    server.close()
    rmSync(temp, { recursive: true, force: true })
  })
  if (replies.length) await once(server.listen(path), 'listening')
  const env = {
    ...process.env, XDG_CONFIG_HOME: config, XDG_STATE_HOME: join(temp, 'state'),
    XDG_CACHE_HOME: join(temp, 'cache'), NVIM_LOG_FILE: '/dev/null',
    PI_ORCHESTRATOR_ID: 'A', PI_ORCHESTRATOR_SOCKET: path,
    TEST_SCENARIO: scenario, TEST_SCRIPT: fixture,
  }
  delete env.PI_WORK_PACKAGE_ID
  if (scenario === 'package') env.PI_WORK_PACKAGE_ID = 'WP2'
  if (scenario === 'ordinary') {
    delete env.PI_ORCHESTRATOR_ID
    delete env.PI_ORCHESTRATOR_SOCKET
  }
  const lua = 'lua local ok,err=pcall(dofile,vim.env.TEST_SCRIPT); if not ok then print(err); vim.cmd("cquit") end'
  await promisify(execFile)('nvim', ['--headless', '-i', 'NONE', '-n', '-c', lua, '+qa!'], { cwd, env, timeout: 15000 })
  return requests
}

test('normal configuration has no orchestrator mappings or commands', async t => {
  await run(t, 'ordinary')
})
test('ping handles a split reply, malformed JSON, timeout and missing socket', async t => {
  const ping = { action: 'orchestrator.ping', orchestratorId: 'A' }
  assert.deepEqual(await run(t, 'status', ['split', 'invalid\n', 'timeout']), [ping, ping, ping])
  await run(t, 'missing')
})
const base = { action: 'orchestrator.comment', orchestratorId: 'A', file: { name: 'a b.txt', path: 'dir/a b.txt' } }
for (const scenario of ['package', 'forward']) {
  test(scenario === 'package' ? 'reverse mapping sends one scoped comment' : 'forward command omits package ID', async t => {
    const scope = scenario === 'package' ? { packageId: 'WP2' } : {}
    assert.deepEqual(await run(t, scenario, ['{"accepted":true}\n']), [{
      ...base, ...scope, comment: 'Please fix',
      selection: { text: 'é猫', startLine: 1, startColumn: 2, endLine: 1, endColumn: 7 },
    }])
  })
}
test('general linewise command preserves the note after rejection and lost acknowledgement', async t => {
  const message = { ...base, comment: 'Please fix',
    selection: { text: 'aé猫z\nsecond', startLine: 1, startColumn: 1, endLine: 2, endColumn: 7 } }
  assert.deepEqual(await run(t, 'general', ['{"error":"rejected"}\n', '']), [message, { ...message, comment: 'Updated' }])
})
test('cancel, unnamed, outside and block selections send nothing', async t => {
  assert.deepEqual(await run(t, 'cancel', ['{"accepted":true}\n']), [])
})
