/**
 * The access lines of refused requests, during a flood of them.
 *
 * A refusal costs next to nothing to answer and as much as any other request to
 * log, so a flood that is being refused well could still use up the log
 * allowance. So in each minute the first few refusals are logged like any
 * request, the rest are counted, and the minute ends with one line of totals.
 *
 * One line says that a flood is under way, at the moment it is: `warn`, with
 * `code: "request_flood"`, at most once a minute for as long as it lasts. An
 * alert can match that code and nothing else.
 */
export const FLOOD = {
  windowMs: 60_000,
  /** Refusals a minute logged in full: enough to see who and what. */
  logged: 10,
  /** Refusals in one minute that are a flood, and not a person who clicked too much. */
  isFlood: 100,
}

/** Why a request was refused: its caller's limit, or no connection free in time. */
export type Refusal = 'rate_limited' | 'busy'

type Write = (level: 'info' | 'warn', fields: Record<string, unknown>, message: string) => void

export function createFloodLog(write: Write, now: () => number = Date.now) {
  let opened = 0
  let total = 0
  let refused: Partial<Record<Refusal, number>> = {}
  let perTenant = new Map<string, number>()
  let timer: NodeJS.Timeout | undefined

  /** The totals so far, and the studio that was refused the most, when any was named. */
  const totals = () => {
    const [mostRefused] = [...perTenant].sort((a, b) => b[1] - a[1])
    return { refused: { ...refused }, ...(mostRefused ? { mostRefusedTenantId: mostRefused[0] } : {}) }
  }

  function close(): void {
    clearTimeout(timer)
    if (total > FLOOD.logged) {
      write('info', { code: 'requests_refused', ...totals(), logged: FLOOD.logged }, 'requests refused in the last minute')
    }
    total = 0
    refused = {}
    perTenant = new Map()
  }

  return {
    /** Count one refusal. True when its access line should be written. */
    note(kind: Refusal, tenantId?: string): boolean {
      if (total > 0 && now() - opened >= FLOOD.windowMs) close()
      if (total === 0) {
        opened = now()
        timer = setTimeout(close, FLOOD.windowMs)
        timer.unref()
      }
      total++
      refused[kind] = (refused[kind] ?? 0) + 1
      if (tenantId) perTenant.set(tenantId, (perTenant.get(tenantId) ?? 0) + 1)
      if (total === FLOOD.isFlood) {
        write('warn', { code: 'request_flood', ...totals() }, 'request flood: refusing requests')
      }
      return total <= FLOOD.logged
    },
  }
}
