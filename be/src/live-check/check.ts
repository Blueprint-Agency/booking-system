import { ERROR_CODES } from '../shared/error-codes'

/**
 * Is the deployed API answering people? Asked by the production deploy once the
 * new server has taken over (deploy-be.yml), over the API's public address, so
 * through DNS, TLS and the proxy as a browser's calls are. A deploy that fails
 * it is rolled back.
 *
 * It reads and never writes, so it can run against production at any time:
 * every call is a `GET`, or a request the API must refuse.
 */

/** What one call must answer. */
type Expectation = {
  /** Safe to print: names no studio, as the deploy's log is public. */
  what: string
  path: string
  method?: 'GET' | 'POST'
  slug?: string
  status: number
  /** The key the answer's body must have: a page of HTML is not an answer. */
  key: string
}

/** What every visitor's first page is drawn from. */
const STUDIO_READS = [
  ['locations', 'locations'],
  ['entities', 'entities'],
  ['class-types', 'class_types'],
  ['classes', 'classes'],
  ['packages', 'class_packages'],
  ['instructors', 'instructors'],
  ['online-payments', 'online_payments'],
] as const

const PLATFORM: Expectation[] = [
  { what: 'health', path: '/health', status: 200, key: 'db' },
  { what: 'the super portal hides from strangers', path: '/api/v1/platform/tenants', status: 404, key: 'error' },
  { what: 'the mail webhook refuses an unsigned event', path: '/api/v1/webhooks/resend', method: 'POST', status: 400, key: 'error' },
]

const forStudio = (slug: string, n: number): Expectation[] => [
  ...STUDIO_READS.map(([path, key]) => ({ what: `studio ${n}: ${path}`, path: `/api/v1/public/${path}`, slug, status: 200, key })),
  { what: `studio ${n}: the portal asks for a sign-in`, path: '/api/v1/portal/auth/me', slug, status: 401, key: 'error' },
]

export type LiveCheckOptions = {
  /** The API's public address. */
  api: string
  /** The studios that are open. */
  slugs: string[]
  fetch?: typeof fetch
  /** How often a call that fails is tried, and the wait between: one lost packet is not a bad deploy. */
  attempts?: number
  waitMs?: number
  timeoutMs?: number
}

/** Why `expected` was not met, or null when it was. */
async function problem(expected: Expectation, options: Required<LiveCheckOptions>): Promise<string | null> {
  const { what, path, method = 'GET', slug, status, key } = expected
  try {
    const res = await options.fetch(new URL(path, options.api), {
      method,
      headers: slug ? { 'X-Tenant-Slug': slug } : {},
      signal: AbortSignal.timeout(options.timeoutMs),
    })
    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null
    // An operator closed every studio around the deploy, which is an answer.
    if (slug && res.status === 503 && body?.error === ERROR_CODES.maintenance) return null
    if (res.status !== status) return `${what}: answered ${res.status}, not ${status}`
    return body && key in body ? null : `${what}: answered ${status} without \`${key}\``
  } catch (err) {
    return `${what}: no answer (${(err as Error).name})`
  }
}

/** Everything wrong with the API at `api`, in words that name no studio. Empty when it is well. */
export async function liveProblems(input: LiveCheckOptions): Promise<{ checked: number; problems: string[] }> {
  const options = { fetch, attempts: 4, waitMs: 3_000, timeoutMs: 10_000, ...input }
  const all = [...PLATFORM, ...input.slugs.flatMap((slug, i) => forStudio(slug, i + 1))]
  let failing = all
  let problems: string[] = []
  for (let attempt = 1; attempt <= options.attempts; attempt++) {
    if (attempt > 1) await new Promise(resolve => setTimeout(resolve, options.waitMs))
    const stillFailing: Expectation[] = []
    problems = []
    // One at a time: this is a look, not a load.
    for (const expected of failing) {
      const why = await problem(expected, options)
      if (!why) continue
      stillFailing.push(expected)
      problems.push(why)
    }
    failing = stillFailing
    if (!failing.length) break
  }
  return { checked: all.length, problems }
}

/**
 * Of the problems found `now`, the ones that what this check printed `before`
 * does not already have. A studio whose setup lacks something is no fault of
 * the deploy, and going back would not mend it.
 */
export function newProblems(before: string, now: string[]): string[] {
  const about = (line: string) => line.replace(/^live-check: /, '').replace(/: (answered \d|no answer).*$/, '')
  const already = new Set(before.split('\n').map(line => about(line.trim())))
  return now.filter(why => !already.has(about(why)))
}
