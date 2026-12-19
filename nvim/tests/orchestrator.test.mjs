import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const config = fileURLToPath(new URL('../.config', import.meta.url))
const fixture = fileURLToPath(new URL('orchestrator.lua', import.meta.url))

async function run(t, scenario, replies = [], foreignPeer = false) {
  const temp = realpathSync(mkdtempSync('/tmp/pi-vim-'))
  const cwd = join(temp, 'checkout')
  mkdirSync(join(cwd, 'dir'), { recursive: true })
  writeFileSync(join(cwd, 'dir/a b.txt'), 'aé猫z\nsecond\n')
  writeFileSync(join(temp, 'outside.txt'), 'secret')
  const path = foreignPeer ? '\0pi-vim-' + randomUUID() : join(temp, 'bus.sock')
  if (scenario === 'stale') writeFileSync(path, 'not a socket')
  const requests = []
  const closedBytes = []
  const server = createServer(socket => {
    if (foreignPeer) socket.once('close', () => closedBytes.push(socket.bytesRead))
    let frame = ''
    socket.setEncoding('utf8').on('data', chunk => {
      frame += chunk
      if (!frame.includes('\n')) return
      const { action, requestId, orchestratorId, ...body } = JSON.parse(frame)
      const identity = { action, requestId, orchestratorId }
      const response = replies[requests.length]
      requests.push({ ...identity, ...body })
      if (scenario === 'disappears') server.close()
      if (response === 'timeout') return
      if (response === 'split') {
        const reply = JSON.stringify({ ...identity, online: true })
        socket.write(reply.slice(0, 5))
        setTimeout(() => socket.end(reply.slice(5) + '\n'), 30)
      } else if (typeof response === 'object') socket.end(JSON.stringify({ ...identity, ...response }) + '\n')
      else socket.end(response)
    })
  })
  t.after(() => {
    if (server.listening) server.close()
    rmSync(temp, { recursive: true, force: true })
  })
  if (replies.length) await once(server.listen(path), 'listening')
  const env = {
    ...process.env, XDG_CONFIG_HOME: config, XDG_STATE_HOME: join(temp, 'state'),
    XDG_CACHE_HOME: join(temp, 'cache'), NVIM_LOG_FILE: '/dev/null',
    PI_ORCHESTRATOR_ID: 'A', PI_ORCHESTRATOR_SOCKET: foreignPeer ? '@' + path.slice(1) : path,
    TEST_SCENARIO: scenario, TEST_SCRIPT: fixture,
  }
  delete env.PI_WORK_PACKAGE_ID
  if (scenario === 'package') env.PI_WORK_PACKAGE_ID = 'WP2'
  if (scenario === 'ordinary') {
    delete env.PI_ORCHESTRATOR_ID
    delete env.PI_ORCHESTRATOR_SOCKET
  }
  const lua = 'lua local ok,err=pcall(dofile,vim.env.TEST_SCRIPT); if not ok then print(err); vim.cmd("cquit") end'
  // Keep the kernel peer lookup real and simulate a different editor effective UID.
  const mismatch = `lua local ffi = require("ffi")
    package.loaded.ffi = setmetatable({ C = setmetatable({
      geteuid = function() return (ffi.C.geteuid() + 1) % 4294967296 end,
    }, { __index = function(_, key) return ffi.C[key] end }) }, { __index = ffi })`
  const setup = foreignPeer ? ['--cmd', mismatch] : []
  await promisify(execFile)('nvim', ['--headless', '-i', 'NONE', '-n', ...setup, '-c', lua, '+qa!'], { cwd, env, timeout: 15000 })
  if (foreignPeer) await t.waitFor(() => assert.deepEqual(closedBytes, [0]))
  assert.equal(new Set(requests.map(r => r.requestId)).size, requests.length)
  return requests.map(({ requestId, ...request }) => {
    assert.match(requestId, /^[a-zA-Z0-9_-]{1,128}$/)
    return request
  })
}

test('normal configuration has no orchestrator mappings or commands', async t => {
  await run(t, 'ordinary')
})
const ping = { action: 'orchestrator.ping', orchestratorId: 'A' }
const online = { online: true }
test('ping handles a split reply, malformed JSON, timeout and missing socket', async t => {
  assert.deepEqual(await run(t, 'status', ['split', 'invalid\n', 'timeout']), [ping, ping, ping])
  await run(t, 'missing')
})
const base = { action: 'orchestrator.comment', orchestratorId: 'A', file: { name: 'a b.txt', path: 'dir/a b.txt' } }
for (const scenario of ['package', 'forward']) {
  test(scenario === 'package' ? 'reverse mapping sends one scoped comment' : 'forward command omits package ID', async t => {
    const scope = scenario === 'package' ? { packageId: 'WP2' } : {}
    assert.deepEqual(await run(t, scenario, [online, { accepted: true }]), [ping, {
      ...base, ...scope, comment: 'Please fix',
      selection: { text: 'é猫', startLine: 1, startColumn: 2, endLine: 1, endColumn: 7 },
    }])
  })
}
test('general linewise command preserves the note after rejection and lost acknowledgement', async t => {
  const message = { ...base, comment: 'Please fix',
    selection: { text: 'aé猫z\nsecond', startLine: 1, startColumn: 1, endLine: 2, endColumn: 7 } }
  assert.deepEqual(await run(t, 'general', [online, { error: 'rejected' }, online, '']), [ping, message, ping, { ...message, comment: 'Updated' }])
})
test('cancel, unnamed, outside and block selections send nothing', async t => {
  assert.deepEqual(await run(t, 'cancel', ['{"accepted":true}\n']), [])
})

test('missing socket keeps an editable note', async t => {
  assert.deepEqual(await run(t, 'offline'), [])
})

test('a different abstract peer UID receives no ping or selection and the note stays editable',
  { skip: process.platform !== 'linux' }, async t => {
    assert.deepEqual(await run(t, 'offline', [online], true), [])
  })

for (const [label, response] of Object.entries({
  legacy: '{"online":true}\n', stale: { ...online, requestId: 'old' },
  foreign: { ...online, orchestratorId: 'B' }, wrongAction: { ...online, action: 'worker.stop' },
  wrongType: { online: 'true' }, conflicting: { ...online, error: 'offline' }, closed: '',
})) {
  test('no selected code leaves Neovim after a failed handshake — ' + label, async t => {
    assert.deepEqual(await run(t, 'offline', [response]), [ping])
  })
}

for (const [label, response] of Object.entries({
  wrongTarget: { accepted: true, orchestratorId: 'B' }, stale: { accepted: true, requestId: 'old' },
  wrongAction: { accepted: true, action: ping.action }, wrongType: { accepted: 1 },
  conflicting: { accepted: true, error: 'rejected' }, ping: online, missingId: '{"accepted":true}\n',
  broken: '{\n', truncated: '{"accepted":true}', oversized: 'x'.repeat(65537) + '\n',
  multiple: '{"accepted":true}\n{}\n', silent: 'timeout',
})) {
  test('uncertain comment stays editable without automatic replay — ' + label, async t => {
    const requests = await run(t, 'uncertain', [online, response])
    assert.equal(requests.length, 2)
    assert.deepEqual(requests[0], ping)
    assert.equal(requests[1].comment, 'Please fix')
  })
}

test('an existing path with no listener leaves the note editable', async t => {
  assert.deepEqual(await run(t, 'stale'), [])
})

test('losing the socket after ping reports that no comment was sent', async t => {
  assert.deepEqual(await run(t, 'disappears', [online]), [ping])
})

test('an oversized note is kept locally and can be shortened', async t => {
  assert.deepEqual(await run(t, 'oversized', [online]), [ping])
})
