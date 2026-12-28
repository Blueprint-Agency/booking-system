import { AsyncLocalStorage } from 'node:async_hooks'
import type { BetterAuthPlugin } from 'better-auth'
import { APIError, createAuthMiddleware, getIP } from 'better-auth/api'
import { AppError } from '../../shared/errors'
import { logger } from '../../shared/logger'
import { authRateLimitStorage, PASSWORD_LINK_PATH, SEND_CODE_PATH, type Rule } from './rate-limit'

/**
 * What a caller nobody has signed in may set off: a sign-up code, a
 * set-password link, a registration. The limits in `rate-limit.ts` slow one
 * address or one email down; these bound the totals, because every studio's mail
 * leaves on the platform's one sending quota, and because one inbox can be
 * written to through several of our endpoints.
 *
 * Counts are in this process's memory, as `authRateLimitStorage` explains, so a restart
 * starts them again.
 */

const HOUR = 60 * 60
const DAY = 24 * HOUR

/**
 * What the mail plan sends in a day, for every studio together: Resend's Free
 * plan. The same figure as `DAILY_QUOTA` in `lib/send-gate.ts`; on another plan,
 * change both, and the two limits below follow it.
 */
const MAIL_PLAN_PER_DAY = 100
const shareOfPlan = (share: number) => Math.floor(MAIL_PLAN_PER_DAY * share)

/**
 * Mail anonymous callers may cause, on the whole platform. `codes` go to any
 * address a caller types; `all` adds the links, which go only to people who have
 * an account, so existing users can still get back in once the codes are spent.
 * What `all` leaves of the plan is for mail that is never refused here: second
 * factors, invitations and the studios' own notices.
 *
 * The hour stops a burst while leaving room for a class of thirty signing up
 * together with two codes each. The day is what keeps the quota: an hourly limit
 * alone refills. It turns over at midnight UTC, when the plan's own does.
 */
export const PLATFORM_MAIL_LIMITS = {
  codes: { hour: shareOfPlan(0.6), day: shareOfPlan(0.7) },
  all: { hour: shareOfPlan(0.7), day: shareOfPlan(0.85) },
} as const

/**
 * Mail to one inbox in an hour, over every kind of sign-in mail, studio and
 * pool. Anonymous callers are refused at the lower figure, so nobody can spend
 * the room a second factor or an admin's invitation needs. Above what the
 * limits per email allow at one studio (10 codes, 3 links at a time), so a
 * person at one studio meets those first.
 */
export const INBOX_LIMITS = { anonymous: 12, all: 20 } as const

/**
 * Codes mailed and accounts made in a day, per client address and per studio.
 *
 * Sized on a front desk signing up a class of thirty on the studio's wifi, one
 * address for all of them: 45 codes is half the class asking twice, and 40
 * accounts is the class and its latecomers. A studio's figures are higher, so
 * one address cannot stop a studio's sign-ups by itself.
 */
export const SIGN_UP_LIMITS = {
  codes: { address: { window: DAY, max: 45 }, studio: { window: DAY, max: 60 } },
  accounts: { address: { window: DAY, max: 40 }, studio: { window: DAY, max: 60 } },
} as const satisfies Record<string, Record<'address' | 'studio', Rule>>

/** Which limit refused, and the seconds until it would not. */
export type Refusal = { limit: 'inbox' | 'address' | 'studio' | 'platform'; retryAfter: number }

export type AnonymousCaller = {
  tenantId: string | null
  /** Null when the request named none: every such caller then shares one budget. */
  address: string | null
  /** The address they typed. */
  email: string
}

/** One limit a request counts against. */
type Spend = { limit: Refusal['limit']; key: string; rule: Rule }

// One each, so a flood of new keys in one cannot push the others' counts out.
const newStores = () => ({
  inbox: authRateLimitStorage(),
  signUp: authRateLimitStorage(),
  platform: authRateLimitStorage(),
})
let stores = newStores()

/** Start every count here again, as a restart does. For the test harness, whose files share one process. */
export function forgetAnonymousBudgets(): void {
  stores = newStores()
}

/**
 * The inbox an address delivers to, for counting: case, a `+tag`, and the dots
 * Gmail ignores all reach the same person.
 */
export function inboxOf(email: string): string {
  const [local = '', domain = ''] = email.trim().toLowerCase().split('@')
  const name = local.split('+')[0]!
  return domain === 'gmail.com' || domain === 'googlemail.com'
    ? `${name.replaceAll('.', '')}@gmail.com`
    : `${name}@${domain}`
}

const inboxSpend = (email: string, max: number): Spend => ({
  limit: 'inbox',
  key: inboxOf(email),
  rule: { window: HOUR, max },
})

function platformSpends(kind: keyof typeof PLATFORM_MAIL_LIMITS): Spend[] {
  const { hour, day } = PLATFORM_MAIL_LIMITS[kind]
  const untilMidnightUtc = DAY - (Math.floor(Date.now() / 1000) % DAY)
  return [
    { limit: 'platform', key: `${kind}|hour`, rule: { window: HOUR, max: hour } },
    { limit: 'platform', key: `${kind}|day`, rule: { window: untilMidnightUtc, max: day } },
  ]
}

const signUpSpends = (kind: keyof typeof SIGN_UP_LIMITS, caller: Omit<AnonymousCaller, 'email'>): Spend[] => [
  { limit: 'address', key: `${kind}|address|${caller.address ?? ''}`, rule: SIGN_UP_LIMITS[kind].address },
  { limit: 'studio', key: `${kind}|studio|${caller.tenantId ?? ''}`, rule: SIGN_UP_LIMITS[kind].studio },
]

const storeOf = (spend: Spend) =>
  spend.limit === 'inbox' ? stores.inbox : spend.limit === 'platform' ? stores.platform : stores.signUp

/** The first of these limits with no room left, or null. Counts nothing. */
function refusedBy(spends: Spend[]): Refusal | null {
  for (const spend of spends) {
    const retryAfter = storeOf(spend).refusal(spend.key, spend.rule)
    if (retryAfter === null) continue
    logReached(spend, retryAfter)
    return { limit: spend.limit, retryAfter }
  }
  return null
}

const count = (spends: Spend[]) => spends.forEach(spend => storeOf(spend).take(spend.key, spend.rule))

/**
 * One line each time the platform's or a studio's limit is reached, not one per
 * refusal, which would let the flood into the log. A studio that reaches one is
 * either being abused or having its busiest day, and both want someone to look.
 */
function logReached(spend: Spend, retryAfter: number): void {
  if (spend.limit !== 'platform' && spend.limit !== 'studio') return
  const once = { window: retryAfter, max: 1 }
  if (!storeOf(spend).take(`logged|${spend.key}`, once).allowed) return
  logger.warn({ scope: 'auth', code: 'anonymous_limit_reached', limit: spend.key, retryAfter }, 'sign-up and link requests are being refused')
}

const onBehalfOfStaff = new AsyncLocalStorage<true>()

/**
 * Run `fn`, which asks a pool for a link, as something a signed-in admin did:
 * it is held to the inbox's whole limit and none of the anonymous ones.
 */
export function byStaff<T>(fn: () => T): T {
  return onBehalfOfStaff.run(true, fn)
}

/**
 * May this anonymous request go ahead? Null for yes, and the mail it causes is
 * counted.
 *
 * **Where a bot check goes.** Every anonymous code, link and registration passes
 * here before anything is spent, looked up, hashed or mailed, and an admin's
 * request does not (`byStaff`). A challenge token (Cloudflare Turnstile, say)
 * would be a field on `AnonymousCaller`, verified first. The pools' own routes
 * take it from a request header; a link asked for through our routes reaches the
 * pool in-process, which carries over only the headers in `FORWARDED_HEADERS`
 * (`better-auth.ts`).
 */
export async function admitAnonymous(
  action: 'send_code' | 'password_link' | 'register',
  caller: AnonymousCaller,
): Promise<Refusal | null> {
  if (action === 'register') return refusedBy(signUpSpends('accounts', caller))

  const inbox = inboxSpend(caller.email, INBOX_LIMITS.anonymous)
  if (action === 'send_code') {
    const spends = [inbox, ...signUpSpends('codes', caller), ...platformSpends('codes'), ...platformSpends('all')]
    const refused = refusedBy(spends)
    if (!refused) count(spends)
    return refused
  }

  // The platform's count waits until the link is mailed (`countAnonymousLink`):
  // most addresses a stranger tries have no account, and so cost no mail. The
  // inbox's does not, or the answer would say which addresses do.
  const refused = refusedBy([inbox, ...platformSpends('all')])
  if (!refused) count([inbox])
  return refused
}

/** A link is on its way to someone with an account. Counted unless an admin asked for it. */
export function countAnonymousLink(): void {
  if (!onBehalfOfStaff.getStore()) count(platformSpends('all'))
}

/**
 * Count an account about to be made, once its emailed code has checked out, so
 * mistyped codes cost a front desk nothing. The refusal, when there is no room.
 */
export function spendRegistration(caller: Omit<AnonymousCaller, 'email'>): Refusal | null {
  const spends = signUpSpends('accounts', caller)
  const refused = refusedBy(spends)
  if (!refused) count(spends)
  return refused
}

/** Count a mail someone signed in has caused, to `email`. The refusal, when the inbox has had its share. */
export function spendInbox(email: string): Refusal | null {
  const spends = [inboxSpend(email, INBOX_LIMITS.all)]
  const refused = refusedBy(spends)
  if (!refused) count(spends)
  return refused
}

/** `spendInbox` for our own routes: 429 with a sentence for the admin, before anything is written. */
export function spendInboxOrThrow(email: string): void {
  if (!spendInbox(email)) return
  throw new AppError(429, 'too_many_requests', {
    message: 'This address has been sent several emails in the last hour. Try again later.',
  })
}

/** A refusal in Better Auth's own words for a spent limit, for the pools' endpoints. */
export const refusalError = ({ retryAfter }: Pick<Refusal, 'retryAfter'>) =>
  new APIError(
    'TOO_MANY_REQUESTS',
    { message: 'Too many requests. Please try again later.' },
    { 'X-Retry-After': String(retryAfter) },
  )

/**
 * The gate as a Better Auth plugin, on every pool, listed after
 * `emailRateLimit`: a request refused for its email counts against nothing here.
 */
export function anonymousGate(tenantOf: () => string | null) {
  return {
    id: 'anonymous-gate',
    hooks: {
      before: [
        {
          matcher: (ctx: { path?: string }) => ctx.path === SEND_CODE_PATH || ctx.path === PASSWORD_LINK_PATH,
          handler: createAuthMiddleware(async ctx => {
            const email = (ctx.body as { email?: unknown } | undefined)?.email
            // Not a request the endpoint will accept either.
            if (typeof email !== 'string' || !email.trim()) return
            if (onBehalfOfStaff.getStore()) {
              const refused = spendInbox(email)
              if (refused) throw refusalError(refused)
              return
            }
            const headers = ctx.request?.headers ?? ctx.headers
            const refused = await admitAnonymous(ctx.path === SEND_CODE_PATH ? 'send_code' : 'password_link', {
              tenantId: tenantOf(),
              address: headers ? getIP(headers, ctx.context.options) : null,
              email,
            })
            if (refused) throw refusalError(refused)
          }),
        },
      ],
    },
  } satisfies BetterAuthPlugin
}
