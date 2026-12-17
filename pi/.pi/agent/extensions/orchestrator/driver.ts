import { randomUUID } from 'node:crypto'
import { mkdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

type Handler = (path: string, action: string, message?: string) => Promise<string>
const timeout = 120_000

// The mailbox only carries transient RPCs, never execution state. An observer
// belongs to one generation and cannot replay commands after a takeover.
export function connect(project: string, handle: Handler) {
  mkdirSync(project, { recursive: true, mode: 0o700 })
  const info = statSync(project)
  if (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o077))) {
    throw Error('Coordinator state directory must be private to the current user')
  }
  const lease = new DatabaseSync(join(project, 'driver.sqlite'))
  let owner = false
  let mailbox: DatabaseSync | undefined
  let generation: string
  try {
    try {
      lease.exec('BEGIN IMMEDIATE')
      owner = true
    } catch (error) {
      if ((error as { errcode?: number }).errcode !== 5) throw error
    }
    mailbox = new DatabaseSync(join(project, 'observer.sqlite'))
    mailbox.exec('PRAGMA busy_timeout=250')
    if (owner) {
      generation = randomUUID()
      mailbox.exec(`BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS driver (generation TEXT PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS requests (
          id TEXT PRIMARY KEY, generation TEXT, expires INTEGER, path TEXT,
          action TEXT, message TEXT, result TEXT, error TEXT
        );
        DELETE FROM requests;
        DELETE FROM driver;`)
      mailbox.prepare('INSERT INTO driver VALUES (?)').run(generation)
      mailbox.exec('COMMIT')
    } else {
      const row = mailbox.prepare('SELECT generation FROM driver').get()
      if (!row) throw Error('Coordinator unavailable')
      generation = String(row.generation)
    }
  } catch (error) {
    mailbox?.close()
    lease.close()
    throw error
  }
  const db = mailbox
  const pending = new Map<string, { resolve(value: string): void; reject(error: Error): void; expires: number }>()
  let closed = false
  let processing = false
  const remove = db.prepare('DELETE FROM requests WHERE id=?')
  const offline = () => Error('Coordinator disconnected. Reconnect before continuing.')
  const lookup = db.prepare('SELECT result,error FROM requests WHERE id=?')
  const next = db.prepare('SELECT * FROM requests WHERE generation=? AND result IS NULL AND error IS NULL ORDER BY rowid LIMIT 1')
  const finish = db.prepare('UPDATE requests SET result=?, error=? WHERE id=?')
  async function poll() {
    if (closed) return
    if (pending.size) {
      const connected = db.prepare('SELECT generation FROM driver').get()?.generation === generation
      for (const [id, request] of pending) {
        const row = lookup.get(id)
        if (!connected || !row) request.reject(offline())
        else if (row.error !== null) request.reject(Error(String(row.error)))
        else if (row.result !== null) request.resolve(String(row.result))
        else if (request.expires <= Date.now()) request.reject(Error('Coordinator timed out. Inspect progress before retrying.'))
        else continue
        pending.delete(id)
        remove.run(id)
      }
    }
    if (!owner || processing) return
    const row = next.get(generation)
    if (!row) return
    const id = String(row.id)
    if (Number(row.expires) <= Date.now()) {
      remove.run(id)
      return
    }
    processing = true
    let result: string | null = null
    let failure: string | null = null
    try {
      result = await handle(String(row.path), String(row.action), row.message === null ? undefined : String(row.message))
    } catch (error) {
      failure = String(error)
    }
    // Never invoke a handler twice if the reply write fails.
    if (!closed) finish.run(result, failure, id)
    processing = false
  }
  const timer = setInterval(() => void poll().catch(() => {
    // A mailbox failure must never release the lease while agents still run.
    clearInterval(timer)
    for (const request of pending.values()) request.reject(offline())
    pending.clear()
    failed = true
  }), 150)
  let failed = false
  function close() {
    if (closed) return
    closed = true
    clearInterval(timer)
    try {
      for (const request of pending.values()) request.reject(offline())
      if (owner) db.exec('BEGIN IMMEDIATE; DELETE FROM driver; DELETE FROM requests; COMMIT')
      else for (const id of pending.keys()) remove.run(id)
    } finally {
      pending.clear()
      db.close()
      lease.close()
    }
  }
  async function request(path: string, action: string, message?: string): Promise<string> {
    if (closed || failed) throw offline()
    const id = randomUUID()
    const expires = Date.now() + timeout
    db.prepare('INSERT INTO requests(id,generation,expires,path,action,message) VALUES (?,?,?,?,?,?)')
      .run(id, generation, expires, path, action, message ?? null)
    return new Promise((resolve, reject) => pending.set(id, { resolve, reject, expires }))
  }
  return { owner, request, close }
}
