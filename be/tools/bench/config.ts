/**
 * What the bench tools agree on: the database, the invented studios in it, the
 * server's environment, and the requests that are measured.
 */
import { createHash, createHmac, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse } from 'dotenv'
import postgres from 'postgres'

export const BE_DIR = join(__dirname, '..', '..')
export const BENCH_DB = process.env.BENCH_DB || 'reservetoday-perf-be'
export const PLATFORM_ADMIN = 'operator@bench.test'
/** Signs bench sessions on a throwaway local database, and nothing else. */
const BENCH_SECRET = 'bench-only-secret-bench-only-secret-bench'

if (!BENCH_DB.startsWith('reservetoday-perf-')) {
  throw new Error(`the bench only touches a database named reservetoday-perf-*, not ${BENCH_DB}`)
}

const vars = parse(readFileSync(join(BE_DIR, '.env')))

/**
 * Run `fn` with a login for the bench server to connect as, gone again after.
 *
 * It inherits every grant of `booking_app` and, like it, is bound by the
 * Row-Level Security policies. Not `booking_app` itself, whose password belongs
 * to the whole Postgres server: a test run on the same machine sets it to
 * another one. Each run makes its own, named and with a password nobody else
 * knows, handed to the servers it starts through the environment. A run killed
 * outright leaves its login behind, with a password that died with it.
 */
export async function withBenchLogin<T>(fn: () => Promise<T>): Promise<T> {
  const role = `booking_app_bench_${randomBytes(4).toString('hex')}`
  const password = randomBytes(24).toString('hex')
  const owner = postgres(benchDatabaseUrl('owner'), { max: 1, onnotice: () => {} })
  try {
    await owner.unsafe(`create role ${role} login nosuperuser nobypassrls inherit password '${password}' in role booking_app`)
    process.env.BENCH_LOGIN = `${role}:${password}`
    return await fn()
  } finally {
    await owner.unsafe(`drop role if exists ${role}`)
    await owner.end()
  }
}

/** The bench database on the local Postgres `be/.env` names, as the owner or as the app (`withBenchLogin`). */
export function benchDatabaseUrl(as: 'owner' | 'app', database = BENCH_DB): string {
  const [user, password] =
    as === 'owner' ? [vars.POSTGRES_USER!, vars.POSTGRES_PASSWORD!] : (process.env.BENCH_LOGIN ?? '').split(':')
  if (!user || !password) throw new Error('no bench login: run this inside withBenchLogin')
  const auth = `${encodeURIComponent(user)}:${encodeURIComponent(password)}`
  return `postgres://${auth}@localhost:${vars.POSTGRES_PORT || '5432'}/${encodeURIComponent(database)}`
}

/** Production's settings, minus every key that could reach a service outside this machine. */
export function serverEnv(port: number, database = BENCH_DB): Record<string, string> {
  return {
    NODE_ENV: 'production',
    APP_ENV: 'development',
    PORT: String(port),
    RUN_JOBS: 'false',
    DATABASE_URL: benchDatabaseUrl('owner', database),
    DATABASE_APP_URL: benchDatabaseUrl('app', database),
    PLATFORM_ADMIN_EMAIL: PLATFORM_ADMIN,
    FRONTEND_URLS: 'http://*.localhost:3000,http://*.portal.localhost:3001',
    BETTER_AUTH_SECRET: BENCH_SECRET,
    BETTER_AUTH_URL: `http://localhost:${port}`,
    IMPERSONATION_SECRET: BENCH_SECRET,
    RESEND_API_KEY: 'bench-no-mail',
  }
}

/** How many years of history each studio has: `BENCH_YEARS=5`, to seed and to run, shows what growth costs. */
const YEARS = Number(process.env.BENCH_YEARS || 1)
export const DAYS_BACK = 365 * YEARS

export type Studio = {
  id: string
  slug: string
  members: number
  staff: number
  classesPerDay: number
  sales: number
  bookings: number
  ptSessions: number
  workshops: number
}

const small = (n: number): Studio => ({
  id: `00000000-0000-4000-8000-00000000be0${n}`,
  slug: `bench-small-${n}`,
  members: 300,
  staff: 8,
  classesPerDay: 4,
  sales: 900 * YEARS,
  bookings: 6_000 * YEARS,
  ptSessions: 150 * YEARS,
  workshops: 8 * YEARS,
})

export const LARGE: Studio = {
  id: '00000000-0000-4000-8000-00000000be00',
  slug: 'bench-large',
  members: 5_000,
  staff: 25,
  classesPerDay: 29,
  sales: 14_000 * YEARS,
  bookings: 90_000 * YEARS,
  ptSessions: 5_000 * YEARS,
  workshops: 40 * YEARS,
}

export const STUDIOS: Studio[] = [small(1), LARGE, small(2), small(3), small(4)]

/** The id `seed.ts` gave the `n`th row of a kind. */
export function seedId(studio: Studio, kind: string, n: number | string): string {
  const h = createHash('md5').update(`${studio.slug}:${kind}:${n}`).digest('hex')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
}

const bearer = (token: string) =>
  `Bearer ${encodeURIComponent(`${token}.${createHmac('sha256', BENCH_SECRET).update(token).digest('base64')}`)}`

type Audience = 'public' | 'member' | 'admin' | 'instructor' | 'platform'
export type Scenario = {
  name: string
  as: Audience
  /** The path of the `n`th request, so a run spreads over members and days. */
  path: (n: number) => string
}

const DAY = 86_400_000
const iso = (days: number) => {
  const at = new Date()
  at.setUTCHours(0, 0, 0, 0)
  return encodeURIComponent(new Date(at.getTime() + days * DAY).toISOString())
}
/** A class some days from now: the timetable's `n`th slot of that day, or the one before a cancelled one. */
function classId(days: number, n: number): string {
  const slot = (DAYS_BACK + days) * LARGE.classesPerDay + (n % LARGE.classesPerDay)
  return seedId(LARGE, 'class', slot % 50 === 49 ? slot - 1 : slot)
}

export const SCENARIOS: Scenario[] = [
  { name: 'public slug lookup', as: 'public', path: () => `/api/v1/public/tenants/by-slug/${LARGE.slug}` },
  { name: 'public schedule 7d', as: 'public', path: () => `/api/v1/public/classes?from=${iso(0)}&to=${iso(7)}` },
  { name: 'public schedule (no window)', as: 'public', path: () => '/api/v1/public/classes' },
  { name: 'public packages', as: 'public', path: () => '/api/v1/public/packages' },
  { name: 'public marketing', as: 'public', path: () => '/api/v1/public/marketing' },
  { name: 'me', as: 'member', path: () => '/api/v1/me' },
  { name: 'me schedule 7d', as: 'member', path: () => `/api/v1/me/classes?from=${iso(0)}&to=${iso(7)}` },
  { name: 'me schedule (no window)', as: 'member', path: () => '/api/v1/me/classes' },
  { name: 'me class detail', as: 'member', path: n => `/api/v1/me/classes/${classId(2, n)}` },
  { name: 'me packages', as: 'member', path: () => '/api/v1/me/packages' },
  { name: 'me class-packages', as: 'member', path: () => '/api/v1/me/class-packages' },
  { name: 'me bookings upcoming', as: 'member', path: () => '/api/v1/me/bookings/upcoming' },
  { name: 'me bookings past', as: 'member', path: () => '/api/v1/me/bookings/past' },
  { name: 'me workshops', as: 'member', path: () => '/api/v1/me/workshops' },
  { name: 'me receipts', as: 'member', path: () => '/api/v1/me/receipts' },
  { name: 'me waitlist', as: 'member', path: () => '/api/v1/me/waitlist' },
  { name: 'admin auth/me', as: 'admin', path: () => '/api/v1/portal/auth/me' },
  { name: 'admin attention summary', as: 'admin', path: () => '/api/v1/portal/attention/summary' },
  { name: 'admin attention panel', as: 'admin', path: () => '/api/v1/portal/attention' },
  { name: 'admin schedule 7d', as: 'admin', path: () => `/api/v1/portal/admin/schedule?from=${iso(-3)}&to=${iso(4)}` },
  { name: 'admin schedule 42d', as: 'admin', path: () => `/api/v1/portal/admin/schedule?from=${iso(-14)}&to=${iso(28)}` },
  { name: 'admin class detail', as: 'admin', path: n => `/api/v1/portal/admin/schedule/classes/${classId(-2, n)}` },
  { name: 'admin check-in day', as: 'admin', path: () => '/api/v1/portal/admin/check-in' },
  { name: 'admin clients list', as: 'admin', path: n => `/api/v1/portal/admin/clients?page=${1 + (n % 5)}&page_size=25` },
  { name: 'admin clients search', as: 'admin', path: n => `/api/v1/portal/admin/clients?q=ka${n % 10}&page=1&page_size=25` },
  { name: 'admin clients trials', as: 'admin', path: () => '/api/v1/portal/admin/clients?filter=trials&page=1&page_size=25' },
  { name: 'admin client detail', as: 'admin', path: n => `/api/v1/portal/admin/clients/${seedId(LARGE, 'client', n % 4_000)}` },
  { name: 'admin finance month', as: 'admin', path: () => `/api/v1/portal/admin/finance?from=${iso(-30)}&to=${iso(1)}` },
  { name: 'admin finance year', as: 'admin', path: () => `/api/v1/portal/admin/finance?from=${iso(-365)}&to=${iso(1)}` },
  // As the portal opens its list: the first rows, and the figures over all of them.
  { name: 'admin finance open month', as: 'admin', path: () => `/api/v1/portal/admin/finance?from=${iso(-30)}&to=${iso(1)}&rows=100` },
  { name: 'admin finance open year', as: 'admin', path: () => `/api/v1/portal/admin/finance?from=${iso(-365)}&to=${iso(1)}&rows=100` },
  { name: 'admin finance overview', as: 'admin', path: () => `/api/v1/portal/admin/finance/overview?from=${iso(-30)}&to=${iso(1)}` },
  { name: 'admin finance overview year', as: 'admin', path: () => `/api/v1/portal/admin/finance/overview?from=${iso(-365)}&to=${iso(1)}` },
  { name: 'admin finance attention', as: 'admin', path: () => '/api/v1/portal/admin/finance/attention' },
  { name: 'admin receipts', as: 'admin', path: () => '/api/v1/portal/admin/receipts?page=1&page_size=25' },
  { name: 'admin leave', as: 'admin', path: () => '/api/v1/portal/admin/leave' },
  { name: 'admin workshops', as: 'admin', path: () => '/api/v1/portal/admin/workshops' },
  { name: 'admin class types', as: 'admin', path: () => '/api/v1/portal/admin/class-types' },
  { name: 'admin class packages', as: 'admin', path: () => '/api/v1/portal/admin/class-packages' },
  { name: 'admin staff', as: 'admin', path: () => '/api/v1/portal/admin/staff' },
  { name: 'admin emails', as: 'admin', path: () => '/api/v1/portal/admin/emails' },
  { name: 'admin pt requests', as: 'admin', path: () => '/api/v1/portal/admin/pt-sessions' },
  { name: 'admin client sessions', as: 'admin', path: n => `/api/v1/portal/admin/clients/${seedId(LARGE, 'client', n % 4_000)}/sessions` },
  { name: 'admin entities', as: 'admin', path: () => '/api/v1/portal/admin/entities' },
  { name: 'admin locations', as: 'admin', path: () => '/api/v1/portal/admin/locations' },
  { name: 'admin rooms', as: 'admin', path: () => '/api/v1/portal/admin/rooms' },
  { name: 'admin instructors', as: 'admin', path: () => '/api/v1/portal/admin/instructors' },
  { name: 'admin pt packages', as: 'admin', path: () => '/api/v1/portal/admin/pt-packages' },
  { name: 'admin promo codes', as: 'admin', path: () => '/api/v1/portal/admin/promo-codes' },
  { name: 'admin merch', as: 'admin', path: () => '/api/v1/portal/admin/merch' },
  { name: 'admin policy', as: 'admin', path: () => '/api/v1/portal/admin/policy' },
  { name: 'admin corporate sessions', as: 'admin', path: () => '/api/v1/portal/admin/corporate-sessions' },
  { name: 'admin class members', as: 'admin', path: n => `/api/v1/portal/admin/schedule/classes/${classId(2, n)}/members?q=ka${n % 10}` },
  { name: 'admin pt detail', as: 'admin', path: n => `/api/v1/portal/admin/schedule/pt/${seedId(LARGE, 'pt', n % 5_000)}` },
  { name: 'admin workshop detail', as: 'admin', path: n => `/api/v1/portal/admin/workshops/${seedId(LARGE, 'workshop', n % 40)}` },
  { name: 'admin workshop attendees', as: 'admin', path: n => `/api/v1/portal/admin/workshops/${seedId(LARGE, 'workshop', n % 40)}/attendees` },
  { name: 'admin paynow payments', as: 'admin', path: () => '/api/v1/portal/admin/paynow/payments' },
  { name: 'admin part payments', as: 'admin', path: () => '/api/v1/portal/admin/purchases' },
  { name: 'admin classpass locations', as: 'admin', path: () => '/api/v1/portal/admin/classpass' },
  { name: 'admin classpass review', as: 'admin', path: () => '/api/v1/portal/admin/classpass/review' },
  { name: 'admin classpass bookings', as: 'admin', path: () => '/api/v1/portal/admin/classpass/bookings?range=past' },
  { name: 'instructor schedule 7d', as: 'instructor', path: () => `/api/v1/portal/instructor/schedule?from=${iso(-3)}&to=${iso(4)}` },
  { name: 'instructor clients', as: 'instructor', path: n => `/api/v1/portal/instructor/clients?q=ka${n % 10}` },
  { name: 'instructor payroll', as: 'instructor', path: () => `/api/v1/portal/instructor/payroll?from=${iso(-30)}&to=${iso(1)}` },
  { name: 'instructor attention', as: 'instructor', path: () => '/api/v1/portal/attention/summary' },
  { name: 'instructor check-in day', as: 'instructor', path: () => '/api/v1/portal/instructor/check-in' },
  { name: 'platform tenants', as: 'platform', path: () => '/api/v1/platform/tenants' },
]

/** The nth caller's headers. The address varies so the per-address limits, left as they are, never fill. */
export function headersFor(as: Audience, n: number): Record<string, string> {
  const headers: Record<string, string> = {
    'x-forwarded-for': `198.18.${(n >> 8) & 255}.${n & 255}`,
    accept: 'application/json',
  }
  if (as === 'platform') return { ...headers, authorization: bearer('bench-platform-token') }
  headers['x-tenant-slug'] = LARGE.slug
  // Every fortieth member is blocked; the rest sign in.
  const member = (n * 7) % 4_000
  if (as === 'member') headers.authorization = bearer(`${LARGE.slug}-client-token-${member % 40 === 39 ? member - 1 : member}`)
  if (as === 'admin') headers.authorization = bearer(`${LARGE.slug}-staff-token-${n % 3}`)
  if (as === 'instructor') headers.authorization = bearer(`${LARGE.slug}-staff-token-${3 + (n % 20)}`)
  return headers
}
