type Member = {
  count(): Promise<number>
  launch(): Promise<string | undefined>
  signal?: AbortSignal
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
  private lastGrant = new WeakMap<Member, number>()
  private ready = new Set<Member>()

  constructor(limit = 8) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw Error('Expected a positive project slot limit')
    this.limit = limit
  }

  forget(key: string) {
    const member = this.members.get(key)
    if (member) this.ready.delete(member)
    this.members.delete(key)
  }

  register(key: string, member: Member) {
    const previous = this.members.get(key)
    if (previous) this.ready.delete(previous)
    this.members.set(key, member)
    return {
      pause: () => this.ready.delete(member),
      dispatch: async (enable = false) => {
        if (this.members.get(key) !== member || member.signal?.aborted) return []
        if (enable) this.ready.add(member)
        return this.fill(member)
      },
    }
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
    while (free > 0) {
      // Fewest running first. Rotate ties after every successful dispatch.
      const candidate = [...this.ready]
        .filter(m => counts.has(m) && !idle.has(m) && !m.signal?.aborted)
        .sort((a, b) => counts.get(a)! - counts.get(b)! ||
          (this.lastGrant.get(a) ?? 0) - (this.lastGrant.get(b) ?? 0))[0]
      if (!candidate) break
      let id
      try {
        id = await candidate.launch()
      } catch (error) {
        this.ready.delete(candidate)
        // The RPC may have launched before failing. Recount on the next event.
        throw error
      }
      if (!id) {
        idle.add(candidate)
        continue
      }
      if (candidate === caller) launched.push(id)
      this.lastGrant.set(candidate, ++this.turn)
      counts.set(candidate, counts.get(candidate)! + 1)
      free--
    }
    return launched
  }
}
