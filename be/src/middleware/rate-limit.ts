import type { Context, MiddlewareHandler } from 'hono'
import { clientNetwork } from '../lib/client-address'
import { ERROR_CODES } from '../shared/error-codes'
import { setLogContext } from '../shared/logger'
import { isFileUpload } from './request-body'

/**
 * How often one caller may ask, per minute. Two layers:
 *
 *  - **Per address**, before any sign-in is read and any database connection is
 *    taken. Loose, because a whole studio shares its wifi's one address.
 *  - **Per signed-in person**, once the session is verified, wherever they call
 *    from. This is the budget a person can meet.
 *
 * What the numbers are sized on: a page opens with 5 to 20 calls, both apps
 * poll a few times a minute, and a front desk checking in a class of 40 sends a
 * check-in and a roster read for each. The host serves about 65 requests a
 * second in all, so no one address may ask for much over a third of that.
 * Sign-in codes, passwords and links have their own, much smaller, budgets
 * (services/auth/rate-limit.ts).
 */
export const RATE_LIMITS = {
  /** Public reads: 40 phones on one wifi opening the timetable and moving on once, at 6 to 8 reads a page. */
  publicPerAddress: 600,
  /** Before the sign-in is read: five staff at their whole personal budget, or 75 members opening a page of 20. */
  signedInPerAddress: 1_500,
  /**
   * A member's open QR asking whether it has been scanned
   * (`services/bookings/scan-result.ts`): a share of the signed-in budget, not
   * an addition to it, so that a class queueing at the door on the studio's
   * wifi always leaves the desk 300 calls a minute. 40 phones ask 880 times
   * in their first minute (every 2.5 seconds for 30, then every 3) and 800 a
   * minute after; past the share, a phone waits and asks again.
   */
  scanResultPerAddress: 1_200,
  /** The sign-in pools: a class of 40 signing in together at up to 10 calls each, with room for retries. */
  authPerAddress: 600,
  /**
   * The slug lookup, for a studio's name. The frontends' servers send every
   * studio's from the few addresses their host has. Each server keeps an answer
   * for a minute, so this is 100 studios on 12 servers, all through one address.
   * Answered from memory.
   */
  knownSlugPerAddress: 1_200,
  /**
   * The same lookup for a name no studio is known by. A budget apart, so that
   * visitors to made-up hostnames, who arrive through those same servers, cannot
   * use up the studios'. Room for every studio to be new again after a restart.
   */
  otherSlugPerAddress: 300,
  /**
   * Payment and mail webhooks. Each provider sends every studio's from a few
   * addresses: cancelling several full classes at once sets off a refund, a sent
   * and a delivered event per member. Both try again after a 429.
   */
  webhookPerAddress: 1_200,
  /** Accounts made from one address: a class signing up at the studio's front desk, a retry each. */
  registrationPerAddress: 20,

  /** One person, everything together: five calls a second, kept up. */
  signedInPerPerson: 300,
  /** Drawing a Receipt PDF: a member keeping a year of them at one sitting. */
  pdfPerPerson: 20,
  /** A CSV, a member's data or a studio archive, each a heavy read: a year's months downloaded one by one. */
  exportPerPerson: 20,
  /** A typed search, sent at each pause in the typing. */
  searchPerPerson: 60,
  /** A photo or a document: a studio adding its shop's pictures one after another. */
  uploadPerPerson: 20,
  /** Naming a partner for a private session: says whether an email is a member's, so few. */
  partnerLookupPerPerson: 10,
} as const

const WINDOW_MS = 60_000

/** How many callers one limiter remembers at once: about 2 MB. */
export const MOST_CALLERS = 20_000

/**
 * Counts in fixed windows of a minute, for at most `mostCallers` keys.
 *
 * A caller past that number takes the place of the one whose window opened
 * first, so many addresses cannot grow the process's memory. In memory because
 * one backend process serves every studio (docs/md/deployment.md).
 */
export function callCounter(options: { limit: number; windowMs?: number; mostCallers?: number; now?: () => number }) {
  const { limit, windowMs = WINDOW_MS, mostCallers = MOST_CALLERS, now = Date.now } = options
  // In the order the windows opened, so the first is always the oldest.
  const windows = new Map<string, { calls: number; closesAt: number }>()
  return {
    size: () => windows.size,
    clear: () => windows.clear(),
    /** Count one call. Null when it is within the limit, else the seconds until it would be. */
    spend(key: string): number | null {
      const at = now()
      const open = windows.get(key)
      if (open && at < open.closesAt) {
        open.calls++
        return open.calls > limit ? Math.max(1, Math.ceil((open.closesAt - at) / 1000)) : null
      }
      windows.delete(key)
      if (windows.size >= mostCallers) windows.delete(windows.keys().next().value!)
      windows.set(key, { calls: 1, closesAt: at + windowMs })
      return null
    },
  }
}

function tooMany(c: Context, retryAfterSeconds: number) {
  setLogContext({ refused: 'rate_limited' })
  c.header('Retry-After', String(retryAfterSeconds))
  return c.json({ error: ERROR_CODES.rate_limited, message: 'Too many requests. Wait a minute, then try again.' }, 429)
}

/** What a refusal that does not say how long to wait is taken to mean, in seconds. */
const RETRY_AFTER_DEFAULT: Record<number, string> = { 429: '60', 503: '5' }

/**
 * Every `429` and `503` says when to try again. Most that a service throws do
 * not, and the auth pools say it in a header of their own.
 */
export const sayWhenToRetry: MiddlewareHandler = async (c, next) => {
  await next()
  const byDefault = RETRY_AFTER_DEFAULT[c.res.status]
  if (!byDefault || c.res.headers.has('Retry-After')) return
  c.res.headers.set('Retry-After', c.res.headers.get('X-Retry-After') ?? byDefault)
}

/**
 * At most `limit` calls a minute from one network. With `within`, a share of
 * that budget: a call must fit both, and one over its share spends nothing of
 * the larger budget.
 */
export function limitPerAddress(limit: number, within?: MiddlewareHandler): MiddlewareHandler {
  const counter = callCounter({ limit })
  return async (c, next) => {
    const wait = counter.spend(clientNetwork(c))
    if (wait !== null) return tooMany(c, wait)
    if (within) return within(c, next)
    await next()
  }
}

const everything = callCounter({ limit: RATE_LIMITS.signedInPerPerson })

/** The routes that cost far more than a page read, each kind with a budget of its own. */
const COSTLY: ReadonlyArray<{ matches: (c: Context) => boolean; counter: ReturnType<typeof callCounter> }> = [
  {
    matches: c => c.req.method === 'GET' && /\/receipts\/[^/]+\/pdf$/.test(c.req.path),
    counter: callCounter({ limit: RATE_LIMITS.pdfPerPerson }),
  },
  {
    matches: c => c.req.method === 'GET' && /\/export(\.csv)?$/.test(c.req.path),
    counter: callCounter({ limit: RATE_LIMITS.exportPerPerson }),
  },
  {
    matches: c => c.req.method === 'GET' && Boolean(c.req.query('q')?.trim()),
    counter: callCounter({ limit: RATE_LIMITS.searchPerPerson }),
  },
  {
    matches: c => isFileUpload(c.req.method, c.req.path),
    counter: callCounter({ limit: RATE_LIMITS.uploadPerPerson }),
  },
  {
    matches: c => c.req.path === '/api/v1/me/pt-sessions/partner-lookup',
    counter: callCounter({ limit: RATE_LIMITS.partnerLookupPerPerson }),
  },
]

/**
 * Test seam: every signed-in person's budgets are whole again, as after a
 * restart. For a test that makes one person's calls faster than a person can.
 */
export function forgetSignedInCalls(): void {
  everything.clear()
  for (const { counter } of COSTLY) counter.clear()
}

/**
 * The signed-in person's budgets. Mounted straight after the auth middlewares,
 * whose verified row it counts by: a studio's people share an address and never
 * a budget, and one account has one budget from however many addresses. A person
 * is only a person inside their own studio, so the Tenant is in the key.
 * Checkout has a tighter one still (middleware/checkout-rate-limit.ts).
 */
export const signedInRateLimit: MiddlewareHandler = async (c, next) => {
  const person = c.get('clientId') ?? c.get('staffUserId') ?? c.get('platformAdminEmail')
  // Invariant: mounted behind an auth middleware, which sets one of the three.
  if (!person) throw new Error('signedInRateLimit mounted where nobody is signed in')
  const key = `${c.get('tenantId') ?? 'platform'}:${person}`

  const costly = COSTLY.find(kind => kind.matches(c))
  const wait = everything.spend(key) ?? costly?.counter.spend(key) ?? null
  if (wait !== null) return tooMany(c, wait)
  await next()
}
