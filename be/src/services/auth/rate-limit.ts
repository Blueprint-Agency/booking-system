import type { BetterAuthPlugin, BetterAuthRateLimitOptions } from 'better-auth'
import { APIError, createAuthMiddleware, getIP, isAPIError } from 'better-auth/api'

type RateLimitStorage = NonNullable<BetterAuthRateLimitOptions['customStorage']>
export type Rule = { window: number; max: number }

/**
 * The two budgets on sign-in, per client address, per pool. Windows
 * are in seconds, as Better Auth reads them.
 *
 * Sized for a studio's front desk, not for one person: members arriving for a
 * class share the studio's wifi and so its address, and each of them asks for a
 * code. A bot rotating through addresses is not what this stops; a bot
 * hammering from one is.
 */
export const AUTH_RATE_LIMITS = {
  /** A code mailed: the member's sign-in code, or a staff second factor. */
  codeRequest: { window: 60, max: 5 },
  /** A password, a sign-in code or a second factor offered for checking. */
  signInAttempt: { window: 60, max: 10 },
  /**
   * A set-password or reset link mailed, on any pool. Tighter than a
   * code because one link is enough and a second covers the one that went
   * astray — and because it is the same figure Better Auth applies to this path
   * by itself, which the staff resend-invitation refusal is written against.
   */
  passwordLink: { window: 60, max: 3 },
} as const satisfies Record<string, Rule>

/**
 * Wrong codes from one signed-in operator: the two-factor plugin's own lock, ten
 * in a row and then fifteen minutes, which it keeps for sign-in only.
 */
export const OPERATOR_CODE_ATTEMPTS: Rule = { window: 15 * 60, max: 10 }

const CODE_REQUEST_PATHS = ['/email-otp/send-verification-otp', '/two-factor/send-otp']
const PASSWORD_LINK_PATHS = ['/request-password-reset']
const SIGN_IN_ATTEMPT_PATHS = [
  '/sign-in/email',
  '/sign-in/email-otp',
  '/email-otp/check-verification-otp',
  '/email-otp/verify-email',
  '/two-factor/verify-otp',
  '/two-factor/verify-totp',
  '/two-factor/verify-backup-code',
]

/**
 * Where one pool's request counts are kept: this process's memory.
 *
 * One backend process serves every studio (`docs/md/deployment.md`), so memory
 * is the whole count; a restart forgives everyone, which is the right way for a
 * limiter to fail. Not Better Auth's own memory store, because that one is a
 * single module-level map keyed on `ip|path`, with the path relative to each
 * pool's base path — so the staff and platform pools' `/sign-in/email` would
 * share one budget. Each pool builds its own store, and so its own map.
 *
 * Fixed windows: the first request opens one, the budget refills when it
 * closes, and refused requests do not push it out. `now` is for tests.
 *
 * It holds at most `MOST_KEYS`, whatever callers send: past that, a new key
 * takes the place of the one whose window opened first. A key is cut at
 * `LONGEST_KEY`, as part of it (a path, an email) is the caller's own text.
 */
export function authRateLimitStorage(now: () => number = () => Date.now()) {
  // In the order the windows opened, so the first is always the oldest.
  const windows = new Map<string, { count: number; closesAt: number }>()
  const cut = (key: string) => key.slice(0, LONGEST_KEY)

  /** The seconds until `key` has room again, or null when it has some now. Spends nothing. */
  const refusal = (key: string, rule: Rule): number | null => {
    const open = windows.get(cut(key))
    const at = now()
    return open && at < open.closesAt && open.count >= rule.max ? Math.ceil((open.closesAt - at) / 1000) : null
  }

  const take = (key: string, rule: Rule): { allowed: boolean; retryAfter: number | null } => {
    const retryAfter = refusal(key, rule)
    if (retryAfter !== null) return { allowed: false, retryAfter }
    const at = now()
    const open = windows.get(cut(key))
    if (open && at < open.closesAt) {
      open.count += 1
    } else {
      windows.delete(cut(key))
      if (windows.size >= MOST_KEYS) windows.delete(windows.keys().next().value!)
      windows.set(cut(key), { count: 1, closesAt: at + rule.window * 1000 })
    }
    return { allowed: true, retryAfter: null }
  }

  return {
    refusal,
    take,
    /** Forget what `key` has spent. */
    giveBack: (key: string): void => void windows.delete(cut(key)),
    size: () => windows.size,
    /** `take`, as Better Auth's limiter asks for it. */
    consume: async (key: string, rule: Rule) => take(key, rule),
  } satisfies RateLimitStorage & Record<string, unknown>
}

/** How many keys one store holds: a few megabytes at the very most. */
export const MOST_KEYS = 20_000
/** Longer than a Tenant, a path and the longest email address together. */
const LONGEST_KEY = 400

/**
 * Better Auth's limiter for one pool, on in every environment — its default is
 * production only, which would leave the tests proving nothing about it.
 *
 * The client address is Better Auth's reading of a single-valued
 * `X-Forwarded-For` (what Traefik sets); with none, every such request shares
 * one bucket per path, which throttles rather than exempts. Paths not named
 * here keep Better Auth's own budgets. It answers before any endpoint runs, so
 * a request over its limit never reaches a password hash. What an anonymous
 * caller may cause in total is bounded in `anonymous-gate.ts`.
 */
export function authRateLimit() {
  return {
    enabled: true,
    customStorage: authRateLimitStorage(),
    customRules: Object.fromEntries([
      ...CODE_REQUEST_PATHS.map(path => [path, AUTH_RATE_LIMITS.codeRequest]),
      ...PASSWORD_LINK_PATHS.map(path => [path, AUTH_RATE_LIMITS.passwordLink]),
      ...SIGN_IN_ATTEMPT_PATHS.map(path => [path, AUTH_RATE_LIMITS.signInAttempt]),
    ]) as Record<string, Rule>,
  } satisfies BetterAuthRateLimitOptions
}

/**
 * The pools' budgets per **email**, on top of the per-address
 * ones above. An address budget stops one machine; it does nothing against
 * guesses at one member's password spread over many addresses, or against a
 * flood of set-password links to one inbox. These do.
 *
 * Kept small for links — a member needs one, and a second when the first went
 * astray — and as generous as the address budget for passwords, so a member
 * who mistypes a few times is not locked out of their own account.
 *
 * Every per-email budget is kept per **Tenant** and email: the same
 * address at two studios is two logins, so attempts at one studio must
 * not spend the other's budget. The super portal has no Tenant, so an operator
 * has one budget.
 */
export const AUTH_EMAIL_RATE_LIMITS = {
  /** A set-password link mailed, whether asked for by the email step, "forgot password" or an admin. */
  linkRequest: { window: 15 * 60, max: 3 },
  /** A password offered for one member's email. */
  signInAttempt: { window: 5 * 60, max: 10 },
  /**
   * A password offered for one staff or platform email, from every address
   * together. Three times what one address may spend of it (below), so nobody at
   * a single address can keep that person from signing in.
   */
  staffSignInAttempt: { window: 10 * 60, max: 60 },
  /**
   * The same from one address. The members' rate over twice the window, so a
   * person mistyping meets their address's own limit first and is held back a
   * minute, not ten.
   */
  staffSignInAttemptPerAddress: { window: 10 * 60, max: 20 },
  /**
   * A sign-up code mailed to one email. Each code allows three guesses, so this
   * also bounds the guesses at one email. Room for a member who asks again
   * several times while a slow inbox catches up.
   */
  codeRequest: { window: 60 * 60, max: 10 },
  /** The email step asked about one email — it says whether that email has a password. */
  signInStep: { window: 5 * 60, max: 10 },
} as const satisfies Record<string, Rule>

/**
 * The email step's per-address budget. It is our route, not a pool endpoint,
 * so Better Auth's limiter never sees the answers that say `password`; this
 * one does. Roomier than a code request, as a whole class signs in from the
 * studio's wifi.
 */
const SIGN_IN_STEP_ADDRESS_LIMIT: Rule = { window: 60, max: 20 }

const signInStepStorage = authRateLimitStorage()

/** The key of a per-email budget at one studio: the Tenant, then the case-folded email. */
const tenantEmailKey = (tenantId: string, email: string) => `${tenantId}|${email.trim().toLowerCase()}`

/**
 * Spend the email step's budgets — per address, and per email at this studio.
 * False when either is gone. Without an address every caller shares one
 * bucket, which throttles rather than exempts, as the pools' own limiter does.
 */
export async function spendSignInStepBudget(
  tenantId: string,
  email: string,
  address: string | null,
): Promise<boolean> {
  const byAddress = await signInStepStorage.consume(`address|${address ?? ''}`, SIGN_IN_STEP_ADDRESS_LIMIT)
  if (!byAddress.allowed) return false
  const byEmail = await signInStepStorage.consume(
    `email|${tenantEmailKey(tenantId, email)}`,
    AUTH_EMAIL_RATE_LIMITS.signInStep,
  )
  return byEmail.allowed
}

const staffLinkStorage = authRateLimitStorage()

/**
 * The per-email budget for the set-password links the portal's email step
 * mails. Spent before the pool is asked, so a repeat here costs the caller's
 * address nothing. The pool keeps its own per-email count on top, which the
 * portal's "Forgot password" and an admin's resend spend too.
 */
export async function spendStaffLinkBudget(tenantId: string, email: string): Promise<boolean> {
  const { allowed } = await staffLinkStorage.consume(
    `email|${tenantEmailKey(tenantId, email)}`,
    AUTH_EMAIL_RATE_LIMITS.linkRequest,
  )
  return allowed
}

export const SEND_CODE_PATH = '/email-otp/send-verification-otp'
export const PASSWORD_LINK_PATH = '/request-password-reset'
const PASSWORD_SIGN_IN_PATH = '/sign-in/email'

/** The paths a pool budgets per email, and by how much. */
type EmailBudgets = Record<string, Rule>

export const MEMBER_EMAIL_BUDGETS: EmailBudgets = {
  [PASSWORD_LINK_PATH]: AUTH_EMAIL_RATE_LIMITS.linkRequest,
  [PASSWORD_SIGN_IN_PATH]: AUTH_EMAIL_RATE_LIMITS.signInAttempt,
  [SEND_CODE_PATH]: AUTH_EMAIL_RATE_LIMITS.codeRequest,
}

/** The staff and platform pools', which mail no sign-up code. */
export const PASSWORD_POOL_EMAIL_BUDGETS: EmailBudgets = {
  [PASSWORD_LINK_PATH]: AUTH_EMAIL_RATE_LIMITS.linkRequest,
  [PASSWORD_SIGN_IN_PATH]: AUTH_EMAIL_RATE_LIMITS.staffSignInAttempt,
}

/** What one address may spend of those pools' budgets. */
export const PASSWORD_POOL_ADDRESS_SHARES: EmailBudgets = {
  [PASSWORD_SIGN_IN_PATH]: AUTH_EMAIL_RATE_LIMITS.staffSignInAttemptPerAddress,
}

/** Which per-email budget a request spends, if any: keyed on the path and the case-folded email. */
export function emailBudget(
  path: string,
  body: unknown,
  budgets: EmailBudgets = MEMBER_EMAIL_BUDGETS,
): { key: string; rule: Rule } | null {
  const rule = budgets[path]
  const email = (body as { email?: unknown } | null)?.email
  if (!rule || typeof email !== 'string' || !email.trim()) return null
  return { key: `${path}|${email.trim().toLowerCase()}`, rule }
}

/** How a spent budget of ours is refused; the per-address limiter answers in Better Auth's words. */
export const BUDGET_SPENT = 'too_many_requests'

const budgetSpent = (retryAfter: number | null) =>
  new APIError(
    'TOO_MANY_REQUESTS',
    { message: BUDGET_SPENT },
    retryAfter ? { 'X-Retry-After': String(retryAfter) } : undefined,
  )

type HookContext = Parameters<Parameters<typeof createAuthMiddleware>[0]>[0]

/**
 * The per-email budgets as a Better Auth plugin: a before-hook, so it runs
 * after the per-address limiter has let the request through and before the
 * endpoint does any work. Its own store, for the reason `authRateLimitStorage`
 * gives — one per pool.
 *
 * Each budget is spent at the studio `tenantOf` names — the Tenant context the
 * request runs in. With none, as on the platform pool, every such request
 * shares one bucket per email, which throttles rather than exempts.
 *
 * `shares` caps what one address may spend of an email's budget. It is asked
 * first, so a request it refuses costs the email nothing.
 *
 * A password that is accepted gives the email's attempts back: the budget
 * counts guesses, and someone who signs in all day at the front desk is not
 * guessing.
 */
export function emailRateLimit(
  tenantOf: () => string | null,
  budgets: EmailBudgets = MEMBER_EMAIL_BUDGETS,
  shares: EmailBudgets = {},
  now: () => number = () => Date.now(),
) {
  const storage = authRateLimitStorage(now)
  // Its own store, so many addresses cannot push the emails' counts out.
  const shareStorage = authRateLimitStorage(now)
  const keyOf = (budget: { key: string }) => `${tenantOf() ?? ''}|${budget.key}`
  const shareKeyOf = (budget: { key: string }, ctx: HookContext) => {
    const headers = ctx.request?.headers ?? ctx.headers
    return `${(headers && getIP(headers, ctx.context.options)) ?? ''}|${keyOf(budget)}`
  }
  return {
    id: 'email-rate-limit',
    hooks: {
      before: [
        {
          matcher: (ctx: { path?: string }) => Boolean(ctx.path && ctx.path in budgets),
          handler: createAuthMiddleware(async ctx => {
            const budget = emailBudget(ctx.path, ctx.body, budgets)
            if (!budget) return
            const share = shares[ctx.path]
            if (share) {
              const theirs = shareStorage.take(shareKeyOf(budget, ctx), share)
              if (!theirs.allowed) throw budgetSpent(theirs.retryAfter)
            }
            const { allowed, retryAfter } = await storage.consume(keyOf(budget), budget.rule)
            if (!allowed) throw budgetSpent(retryAfter)
          }),
        },
      ],
      after: [
        {
          matcher: (ctx: { path?: string }) => ctx.path === PASSWORD_SIGN_IN_PATH,
          handler: createAuthMiddleware(async ctx => {
            if (isAPIError(ctx.context.returned)) return
            const budget = emailBudget(ctx.path, ctx.body, budgets)
            if (!budget) return
            storage.giveBack(keyOf(budget))
            shareStorage.giveBack(shareKeyOf(budget, ctx))
          }),
        },
      ],
    },
  } satisfies BetterAuthPlugin
}
