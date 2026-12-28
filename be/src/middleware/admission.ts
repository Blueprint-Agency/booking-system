/**
 * Who gets a database connection next, when more studio requests are open than
 * there are connections.
 *
 * A studio request holds one connection from start to finish (db/index.ts), so
 * the pool's size is how many run at once. Without this the rest would queue in
 * the driver, first come first served and without end: one studio's flood would
 * be every studio's outage, and a request nobody waits for any more would still
 * be run. So:
 *
 *  - **Some connections are kept back** for what is not a studio's request: the
 *    health check, the webhooks, the super portal, the jobs, the slug lookup.
 *  - **No studio may hold them all**, and a free one goes to the waiting studio
 *    that holds the fewest.
 *  - **A request waits only so long, in a queue only so deep**, and is then
 *    refused with a 503 the caller can try again.
 */
export const ADMISSION = {
  /** Studio requests running at once. The pool has 20: this leaves 4 for the rest. */
  running: 16,
  /** One studio's share of those, which leaves 4 for the others: enough for tens of ordinary requests a second. */
  runningPerTenant: 12,
  /** Waiting at once at one studio: five staff opening a page of 20 calls in the same moment. */
  waitingPerTenant: 100,
  /** Waiting at once in all: three studios doing that together, five seconds' work at the host's 65 a second. */
  waiting: 300,
  /** Long enough for that, and well inside the 15 seconds after which both apps give a request up. */
  waitMs: 5_000,
  /** What a refused caller is told to wait: about what a full queue takes to drain. */
  retryAfterSeconds: 5,
}

export type AdmissionLimits = Pick<
  typeof ADMISSION,
  'running' | 'runningPerTenant' | 'waitingPerTenant' | 'waiting' | 'waitMs'
>

type Waiting = { start: () => void }

export function createAdmission(limits: AdmissionLimits) {
  const running = new Map<string, number>()
  const queues = new Map<string, Waiting[]>()
  let runningTotal = 0
  let waitingTotal = 0

  const held = (tenantId: string) => running.get(tenantId) ?? 0
  const roomFor = (tenantId: string) => runningTotal < limits.running && held(tenantId) < limits.runningPerTenant

  function take(tenantId: string): void {
    running.set(tenantId, held(tenantId) + 1)
    runningTotal++
  }

  function forget(tenantId: string, entry: Waiting): void {
    const queue = queues.get(tenantId)
    const at = queue?.indexOf(entry) ?? -1
    if (!queue || at === -1) return
    queue.splice(at, 1)
    waitingTotal--
    if (queue.length === 0) queues.delete(tenantId)
  }

  /** Hand what is free to the waiting studios that hold the fewest, oldest request first. */
  function admitWaiting(): void {
    for (;;) {
      let next: string | undefined
      for (const tenantId of queues.keys()) {
        if (roomFor(tenantId) && (next === undefined || held(tenantId) < held(next))) next = tenantId
      }
      if (next === undefined) return
      const entry = queues.get(next)![0]!
      forget(next, entry)
      take(next)
      entry.start()
    }
  }

  function release(tenantId: string): void {
    const left = held(tenantId) - 1
    if (left > 0) running.set(tenantId, left)
    else running.delete(tenantId)
    runningTotal--
    admitWaiting()
  }

  /** Resolves once the request may run, or false when it is refused. */
  function admitted(tenantId: string, signal: () => AbortSignal | undefined): Promise<boolean> {
    if (roomFor(tenantId)) {
      take(tenantId)
      return Promise.resolve(true)
    }
    const queue = queues.get(tenantId) ?? []
    if (queue.length >= limits.waitingPerTenant || waitingTotal >= limits.waiting) return Promise.resolve(false)

    return new Promise(resolve => {
      const gone = signal()
      const settle = (answer: boolean) => {
        clearTimeout(timer)
        gone?.removeEventListener('abort', giveUp)
        resolve(answer)
      }
      const entry: Waiting = { start: () => settle(true) }
      const giveUp = () => {
        forget(tenantId, entry)
        settle(false)
      }
      const timer = setTimeout(giveUp, limits.waitMs)
      gone?.addEventListener('abort', giveUp, { once: true })
      queue.push(entry)
      queues.set(tenantId, queue)
      waitingTotal++
    })
  }

  return {
    /**
     * Run `work` when it is this request's turn. False when there was no turn to
     * give it, and `work` did not run. `signal` is asked for only if it has to
     * wait: a caller that goes away gives up its place.
     */
    async run(tenantId: string, work: () => Promise<void>, signal: () => AbortSignal | undefined = () => undefined): Promise<boolean> {
      if (!(await admitted(tenantId, signal))) return false
      try {
        await work()
      } finally {
        release(tenantId)
      }
      return true
    },
    state: () => ({ running: runningTotal, waiting: waitingTotal }),
  }
}
