import { CapacityFull } from '../bus/rpc.ts'

const delays = [2000, 5000, 15000]
type Backoff = { attempts: number; timer?: NodeJS.Timeout }

type Member = {
  count(): Promise<number>
  launch(): Promise<string | undefined>
  signal?: AbortSignal
  changed?(): void
  failed?(error: unknown): void
  invalidate?(): void
}

// Failed jobs reject their caller without blocking subsequent work.
export function serialQueue() {
  let tail = Promise.resolve()
  return function enqueue<T>(job: () => Promise<T>) {
    const result = tail.then(job)
    tail = result.then(() => {}, () => {})
    return result
  }
}

// One project lease holder serializes all controllers, including the gap
// between reserving a durable attempt and recording its runner ID.
export class Pool {
  readonly limit: number
  readonly enqueue = serialQueue()
  private members = new Map<string, Member>()
  private turn = 0
  private granting?: Member
  private retries = new Map<Member, Backoff>()
  private lastGrant = new WeakMap<Member, number>()
  private ready = new Set<Member>()

  constructor(limit = 8) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw Error('Expected a positive project slot limit')
    this.limit = limit
  }

  capacity(key: string) {
    const member = this.members.get(key)
    const retry = member && this.retries.get(member)
    if (retry?.timer) return 'waiting'
    if (retry && retry.attempts > delays.length) return 'exhausted'
  }

  private clear(member: Member) {
    clearTimeout(this.retries.get(member)?.timer)
    if (this.retries.delete(member)) member.changed?.()
  }

  private pause(member: Member) {
    this.ready.delete(member)
    this.clear(member)
    member.invalidate?.()
  }

  // Only an explicit pre-launch rejection may wake the pool on a timer.
  private backoff(member: Member) {
    if (!this.ready.has(member)) return
    const attempts = (this.retries.get(member)?.attempts ?? 0) + 1
    const retry: Backoff = { attempts }
    this.retries.set(member, retry)
    if (attempts > delays.length) {
      member.changed?.()
      return
    }
    retry.timer = setTimeout(() => {
      void this.enqueue(async () => {
        if (this.retries.get(member) !== retry) return
        // A grant can defer for merge verification. Preserve the count but
        // let the operator check merges again if verification fails.
        retry.timer = undefined
        member.changed?.()
        await this.fill(member)
      }).catch(error => member.failed?.(error))
    }, delays[attempts - 1])
    retry.timer.unref?.()
    member.changed?.()
  }

  forget(key: string) {
    const member = this.members.get(key)
    if (member) this.pause(member)
    this.members.delete(key)
  }

  register(key: string, member: Member) {
    const previous = this.members.get(key)
    if (previous) this.pause(previous)
    this.members.set(key, member)
    // A failed grant can remove a member from the rotation while durable
    // work stays eligible. Keep monitoring until an explicit pause or detach.
    let enabled = false
    const pause = () => {
      enabled = false
      this.pause(member)
    }
    member.signal?.addEventListener('abort', pause, { once: true })
    return {
      pause,
      enabled: () => enabled && this.members.get(key) === member && !this.capacity(key) && !member.signal?.aborted,
      granted: () => this.granting === member && this.ready.has(member) && !member.signal?.aborted,
      dispatch: async (enable = false) => {
        if (this.members.get(key) !== member || member.signal?.aborted) return []
        if (enable) {
          enabled = true
          this.ready.add(member)
        }
        return this.fill(member)
      },
    }
  }

  // Called in the same project queue turn as scheduler selection.
  async hasSlot() {
    let free = this.limit
    for (const member of this.members.values()) if ((free -= await member.count()) <= 0) return false
    return true
  }

  private async fill(caller: Member) {
    // Pausing or detaching does not retire an outstanding reservation.
    const counts = new Map<Member, number>()
    let free = this.limit
    for (const member of this.members.values()) {
      const count = await member.count()
      counts.set(member, count)
      free -= count
    }
    const launched: string[] = []
    const idle = new Set<Member>()
    let failure: { error: unknown } | undefined
    while (free > 0) {
      // Fewest running first. Rotate ties after every successful dispatch.
      const candidate = [...this.ready]
        .filter(m => counts.has(m) && !idle.has(m) && !m.signal?.aborted)
        .sort((a, b) => counts.get(a)! - counts.get(b)! ||
          (this.lastGrant.get(a) ?? 0) - (this.lastGrant.get(b) ?? 0))[0]
      if (!candidate) break
      const retry = this.retries.get(candidate)
      if (retry && (retry.timer || retry.attempts > delays.length)) {
        idle.add(candidate)
        continue
      }
      let id
      this.granting = candidate
      try {
        id = await candidate.launch()
      } catch (error) {
        if (error instanceof CapacityFull) {
          this.backoff(candidate)
          idle.add(candidate)
          continue
        }
        this.pause(candidate)
        if (candidate === caller || !candidate.failed) failure ??= { error }
        else candidate.failed(error)
        // Only this member could have reserved a slot in the held queue
        // turn. Recount it before offering a rejected grant to another plan.
        free += counts.get(candidate)! - await candidate.count()
        continue
      } finally {
        this.granting = undefined
      }
      if (!id) {
        idle.add(candidate)
        continue
      }
      this.clear(candidate)
      if (candidate === caller) launched.push(id)
      this.lastGrant.set(candidate, ++this.turn)
      counts.set(candidate, counts.get(candidate)! + 1)
      free--
    }
    if (failure) throw failure.error
    return launched
  }
}
