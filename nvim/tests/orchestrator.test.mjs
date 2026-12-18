import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const config = fileURLToPath(new URL('../.config', import.meta.url))
const fixture = fileURLToPath(new URL('orchestrator.lua', import.meta.url))

async function run(t, scenario, replies = []) {
  const temp = realpathSync(mkdtempSync('/tmp/pi-vim-'))
  const cwd = temp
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
