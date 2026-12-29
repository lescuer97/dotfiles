import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { once } from "node:events"
import { existsSync, statSync } from "node:fs"
import { createConnection } from "node:net"
import { tmpdir } from "node:os"
import { dirname } from "node:path"
import test, { type TestContext } from "node:test"
import { setImmediate } from "node:timers/promises"
import { startQueue } from "./queue.ts"

function fixture(t: TestContext, submit: Parameters<typeof startQueue>[0]) {
  const queue = startQueue(submit)
  assert.ok(queue)
  const path = queue.path
  t.after(async () => {
    queue.dispose()
    await setImmediate()
    assert.equal(queue.path, "")
    assert.equal(existsSync(path), false)
    assert.equal(existsSync(dirname(path)), false)
  })
  assert.ok(path)
  assert.equal(statSync(dirname(path)).mode & 0o077, 0)
  return { path, dispose: queue.dispose }
}

function line(text: string, sessionID = "chat_1-A") {
  return Buffer.from(JSON.stringify({ sessionID, text }) + "\n")
}

async function exchange(path: string, ...parts: Buffer[]) {
  const socket = createConnection(path)
  try {
    await once(socket, "connect")
    for (const part of parts) {
      socket.write(part)
      await setImmediate()
    }
    socket.end()
    let response = ""
    for await (const chunk of socket) response += chunk
    return response
  } finally {
    socket.destroy()
  }
}

test("one submission and acknowledgment per complete line, including split UTF-8 at the byte limit", async t => {
  const calls: string[][] = []
  const { path } = fixture(t, async (id, text) => { calls.push([id, text]) })
  const text = "é" + "x".repeat(16384 - line("é").length)
  const data = line(text)
  assert.equal(data.length, 16384)
  const split = data.indexOf("é") + 1
  assert.equal(await exchange(path, line("a\nb")), '{"ok":true}\n')
  assert.equal(await exchange(path, data.subarray(0, split), data.subarray(split, -1), data.subarray(-1)), '{"ok":true}\n')
  assert.deepEqual(calls, [["chat_1-A", "a\nb"], ["chat_1-A", text]])
})

test("invalid or incomplete input never reaches submit", async t => {
  let calls = 0
  const { path } = fixture(t, async () => { calls++ })
  const invalid = line("sentinel")
  invalid[invalid.indexOf("sentinel")] = 0xff
  const oversized = line("é" + "x".repeat(16385 - line("é").length))
  for (const data of [
    invalid, Buffer.from("{\n"), line("x", ""), line("x", "bad/id"), line("x", "a".repeat(129)),
    line(" \t\n"), line("a\0b"), line("unfinished").subarray(0, -1), oversized,
  ]) {
    assert.equal(await exchange(path, data), '{"ok":false,"error":"invalid"}\n')
  }
  assert.equal(calls, 0)
})

test("disposing aborts a pending submission and removes the listener", { timeout: 3000 }, async t => {
  const started = Promise.withResolvers<AbortSignal>()
  const queue = fixture(t, async (_, __, signal) => {
    started.resolve(signal)
    await once(signal, "abort")
  })
  const response = exchange(queue.path, line("pending"))
  const signal = await started.promise
  assert.equal(signal.aborted, false)
  const aborted = once(signal, "abort")
  queue.dispose()
  await aborted
  assert.equal(await response, "")
})

test("routing failures and rejected payloads expose only safe opt-in events", () => {
  const script = `
    import { startQueue } from "./queue.ts"
    import { reviewRouting } from "./routing.ts"
    import { createConnection } from "node:net"
    const secret = "sentinel"
    const route = { chat: secret, directory: "/" + secret }
    const routing = reviewRouting({ session: {
      async get() { return { id: secret, projectID: secret, location: route, time: {} } },
      async prompt({ text }) {
        if (text === secret) throw Error(secret)
        return { sessionID: secret, type: "user", delivery: "queue", id: secret }
      }
    } }, () => route)
    const queue = startQueue(routing.submit)
    async function send(text) {
      const socket = createConnection(queue.path)
      socket.end(JSON.stringify({ sessionID: secret, text }) + "\\n")
      for await (const chunk of socket) process.stdout.write(chunk)
    }
    try {
      await send(secret + "\\0")
      await send(secret)
      await routing.open(route, new AbortController().signal)
      await send(secret)
      await send(secret + "2")
    } finally { queue.dispose() }
  `
  for (const section of ["", "editor-interactions"]) {
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: import.meta.dirname, encoding: "utf8", env: { NODE_DEBUG: section, TMPDIR: tmpdir() },
    })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout, '{"ok":false,"error":"invalid"}\n{"ok":false,"error":"unlinked"}\n{"ok":false,"error":"api"}\n{"ok":true}\n')
    if (!section) {
      assert.equal(result.stderr, "")
      continue
    }
    const events = result.stderr.trim().split("\n").map(line => {
      const { time, level, event } = JSON.parse(line)
      assert.equal(line, JSON.stringify({ time: new Date(time).toISOString(), extension: "editor-interactions", level, event }))
      assert.equal(level, ["queue.invalid", "queue.prompt-failed", "queue.api-failed"].includes(event) ? "error" : "debug")
      return event
    })
    assert.deepEqual(events, [
      "queue.invalid", "queue.submit", "queue.unlinked", "queue.submit", "queue.prompt.queue",
      "queue.prompt-failed", "queue.api-failed", "queue.submit", "queue.prompt.queue", "queue.accepted", "queue.disposed",
    ])
  }
})
