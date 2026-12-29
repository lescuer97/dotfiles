import { Buffer } from "node:buffer"
import { mkdtempSync, rmdirSync, unlinkSync } from "node:fs"
import { createServer, type Socket } from "node:net"
import { tmpdir } from "node:os"
import { isAbsolute, join } from "node:path"
import { createLogger } from "../shared/log.ts"

const logger = createLogger("editor-interactions")
const maxLine = 16 * 1024
type Rejection = "unlinked" | "api"

export function startQueue(
  submit: (sessionID: string, text: string, signal: AbortSignal) => Promise<Rejection | undefined>,
) {
  let directory: string
  const temp = tmpdir()
  if (!isAbsolute(temp) || /[\x00-\x1f\x7f]/.test(temp)) return
  try {
    // mkdtemp creates the directory with owner-only permissions.
    directory = mkdtempSync(join(temp, "ocq-"))
  } catch {
    return
  }
  const path = join(directory, "s")
  const sockets = new Set<Socket>()
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    sockets.add(socket)
    const request = new AbortController()
    const timer = setTimeout(() => {
      logger.error("queue.timeout")
      socket.destroy()
    }, 6000)
    socket.on("error", () => {
      logger.error("queue.socket-failed")
      socket.destroy()
    })
    socket.once("close", () => {
      request.abort()
      clearTimeout(timer)
      sockets.delete(socket)
    })

    function reply(error?: Rejection | "invalid") {
      if (socket.destroyed) return
      if (error === "invalid") logger.error("queue.invalid")
      else if (error === "unlinked") logger.debug("queue.unlinked")
      else if (error) logger.error("queue.api-failed")
      else logger.debug("queue.accepted")
      socket.end(JSON.stringify(error ? { ok: false, error } : { ok: true }) + "\n")
    }

    let received = false
    let size = 0
    const chunks: Buffer[] = []
    socket.on("end", () => {
      if (!received) reply("invalid")
    })
    socket.on("data", (chunk: Buffer) => {
      if (received) return
      size += chunk.length
      if (size > maxLine) {
        received = true
        return reply("invalid")
      }
      const newline = chunk.indexOf(10)
      if (newline < 0) {
        chunks.push(chunk)
        return
      }
      received = true
      if (newline !== chunk.length - 1) return reply("invalid")
      chunks.push(chunk.subarray(0, newline))
      let input
      try {
        input = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)))
      } catch {
        return reply("invalid")
      } finally {
        chunks.length = 0
      }
      const { sessionID, text } = input ?? {}
      if (typeof sessionID !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(sessionID)
        || typeof text !== "string" || !text.trim() || /[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(text)) {
        return reply("invalid")
      }
      logger.debug("queue.submit")
      void submit(sessionID, text, request.signal).then(reply, () => reply("api"))
    })
  })

  let stopped = false
  function dispose() {
    if (stopped) return
    stopped = true
    logger.debug("queue.disposed")
    for (const socket of sockets) socket.destroy()
    server.close(() => {
      try { unlinkSync(path) } catch { /* The listener normally unlinks its socket. */ }
      try { rmdirSync(directory) } catch { /* Temporary directory is already gone or unavailable. */ }
    })
  }

  server.maxConnections = 8
  server.on("error", () => {
    logger.error("queue.listen-failed")
    dispose()
  })
  try {
    // Leave room for the terminator in macOS's sockaddr_un.
    if (Buffer.byteLength(path) > 103) {
      dispose()
      return
    }
    server.listen(path)
  } catch {
    dispose()
    return
  }

  return {
    get path() { return !stopped && server.listening ? path : "" },
    dispose,
  }
}
