import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { mkdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

type Handler = (path: string, action: string, message?: string) => Promise<string>
const timeout = 120_000
const chatTimeout = 195_000
export const observerRequest = new AsyncLocalStorage<{ id: string; signal: AbortSignal }>()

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
    const supportsClaims = () => mailbox!.prepare('PRAGMA table_info(requests)').all().some(c => c.name === 'accepted')
    if (owner) {
      generation = randomUUID()
      mailbox.exec(`BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS driver (generation TEXT PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS requests (
          id TEXT PRIMARY KEY, generation TEXT, expires INTEGER, path TEXT,
          action TEXT, message TEXT, result TEXT, error TEXT, accepted INTEGER DEFAULT 0
        );
        DELETE FROM requests;
        DELETE FROM driver;`)
      if (!supportsClaims())
        mailbox.exec('ALTER TABLE requests ADD COLUMN accepted INTEGER DEFAULT 0')
      mailbox.prepare('INSERT INTO driver VALUES (?)').run(generation)
      mailbox.exec('COMMIT')
    } else {
      if (!supportsClaims()) throw Error('Reload the coordinator window first, then reconnect this observer.')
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
  const pending = new Map<string, { resolve(value: string): void; reject(error: Error): void }>()
  let closed = false
  const stop = new AbortController()
  const busy = new Set<string>()
  const remove = db.prepare('DELETE FROM requests WHERE id=?')
  const offline = () => Error('Coordinator disconnected. Reconnect before continuing.')
  const lookup = db.prepare('SELECT result,error,expires FROM requests WHERE id=?')
  const expire = db.prepare('DELETE FROM requests WHERE id=? AND expires<=? AND result IS NULL AND error IS NULL RETURNING accepted')
  const waiting = db.prepare('SELECT * FROM requests WHERE generation=? AND accepted=0 AND expires>? ORDER BY rowid')
  const accept = db.prepare('UPDATE requests SET accepted=1,expires=? WHERE id=? AND accepted=0 AND expires>?')
  const finish = db.prepare('UPDATE requests SET result=?, error=? WHERE id=? AND expires>?')
  function poll() {
    if (closed) return
    if (pending.size) {
      const connected = db.prepare('SELECT generation FROM driver').get()?.generation === generation
      for (const [id, request] of pending) {
        const row = lookup.get(id)
        if (!connected || !row) request.reject(offline())
        else if (row.error !== null) request.reject(Error(String(row.error)))
        else if (row.result !== null) request.resolve(String(row.result))
        else {
          // A concurrent claim extends a chat deadline. Only expire the row we actually delete.
          if (Number(row.expires) > Date.now()) continue
          const expired = expire.get(id, Date.now())
          if (!expired) continue
          request.reject(Error(expired.accepted
            ? 'Request ' + id + ' unconfirmed. Inspect progress before retrying.'
            : 'Request expired in queue. No action taken.'))
        }
        pending.delete(id)
        remove.run(id)
      }
    }
    if (!owner) return
    for (const row of waiting.all(generation, Date.now())) {
      const action = String(row.action)
      const lane = action === 'chat' ? 'chat:' + row.path :
        action === 'snapshot' || action === 'version' ? 'read' : 'control'
      if (busy.has(lane)) continue
      const now = Date.now()
      const expires = action === 'chat' ? now + chatTimeout : row.expires
      if (!accept.run(expires, row.id, now).changes) continue
      busy.add(lane)
      const id = String(row.id)
      const message = row.message === null ? undefined : String(row.message)
      void deliver(id, String(row.path), action, message).catch(fail).finally(() => busy.delete(lane))
    }
  }
  async function deliver(id: string, path: string, action: string, message?: string) {
    let result: string | null = null
    let failure: string | null = null
    try {
      result = await observerRequest.run({ id, signal: stop.signal }, () => handle(path, action, message))
    } catch (error) {
      failure = String(error)
    }
    // Never invoke a handler twice if the reply write fails.
    if (!closed) finish.run(result, failure, id, Date.now())
  }
  function fail() {
    // A mailbox failure must never release the lease while agents still run.
    clearInterval(timer)
    for (const request of pending.values()) request.reject(offline())
    pending.clear()
    failed = true
  }
  const timer = setInterval(() => {
    try { poll() } catch { fail() }
  }, 150)
  let failed = false
  function close() {
    if (closed) return
    closed = true
    stop.abort()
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
    return new Promise((resolve, reject) => pending.set(id, { resolve, reject }))
  }
  return { owner, request, close }
}
