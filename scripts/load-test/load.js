// k6 script for the member's paths through the API. MODE picks the load:
//   users  N members with the app open: a page, then 5-9 s of reading
//   login  N sign-ins started per second
//   buy    N package purchases started per second (checkout, then confirmation)
//   rush   N members booking one class inside the same second (CLASS=0..39;
//          use a new one each time, a member can book a class once)
// Modes combine: MODE=users+buy N=2 VUS=50 is 50 members reading and 2 purchases
// a second. Sign-up is not here: it needs a code sent by email.
import http from 'k6/http'
import { check, sleep } from 'k6'
import { hmac } from 'k6/crypto'
import { Trend, Counter } from 'k6/metrics'
import exec from 'k6/execution'

const S = JSON.parse(open('./studio.json'))
const BASE = `${__ENV.BASE}/api/v1`
const MODE = __ENV.MODE
const N = Number(__ENV.N || 10)
const D = __ENV.D || '40s'

const page = new Trend('page_ms', true)
const login = new Trend('login_ms', true)
const checkout = new Trend('checkout_ms', true)
const grant = new Trend('grant_ms', true)
const book = new Trend('book_ms', true)
const failed = new Counter('failed_steps')

const scenarios = {
  users: { executor: 'constant-vus', vus: Number(__ENV.VUS || N), duration: D, gracefulStop: '10s', exec: 'browse' },
  login: { executor: 'constant-arrival-rate', rate: N, timeUnit: '1s', duration: D, preAllocatedVUs: 60, maxVUs: 200, gracefulStop: '15s', exec: 'signIn' },
  buy: { executor: 'constant-arrival-rate', rate: N, timeUnit: '1s', duration: D, preAllocatedVUs: 60, maxVUs: 200, gracefulStop: '25s', exec: 'buy' },
  rush: { executor: 'per-vu-iterations', vus: N, iterations: 1, maxDuration: '60s', exec: 'rush' },
}

export const options = {
  scenarios: Object.fromEntries(MODE.split('+').map(m => [m, scenarios[m]])),
  summaryTrendStats: ['med', 'p(95)', 'p(99)', 'max', 'count'],
}

// Each member has an address of their own, as members on mobile data do, so the
// per-address limits are not what is measured.
const ip = n => `198.18.${Math.floor(n / 250) % 250}.${(n % 250) + 1}`
const headers = (n, auth = true) => ({
  'Content-Type': 'application/json',
  'X-Tenant-Slug': S.slug,
  Origin: S.urls.client,
  'X-Forwarded-For': ip(n),
  ...(auth ? { Authorization: `Bearer ${signed(`benchtoken${String(n).padStart(22, '0')}`)}` } : {}),
})
const signed = token => encodeURIComponent(`${token}.${hmac('sha256', S.authSecret, token, 'base64')}`)

// What the member app asks for. Its schedule is ten days, one Location, one Entity.
const DAY = 864e5
const today = Math.floor(Date.now() / DAY) * DAY
const CLASSES = `/me/classes?from=${new Date(today).toISOString()}&to=${new Date(today + 10 * DAY).toISOString()}&location_id=${S.locationId}&entity=yoga`
const HOME = ['/auth/client/get-session', CLASSES, '/me/packages', '/me/approvals', '/public/entities', '/public/locations', '/public/cancellation-policy']
const BOOKINGS = ['/auth/client/get-session', '/me/bookings/upcoming', '/me/bookings/past', '/me/workshop-bookings', '/me/pt-sessions', '/me/packages', '/me/approvals']

const allowed = {}
function view(n, paths) {
  const start = Date.now()
  // The browser asks permission for every cross-origin call first, unless the
  // server let it remember the answer (each VU is one browser).
  const ask = paths.filter(p => !allowed[p])
  if (ask.length) {
    const preflight = { headers: { Origin: S.urls.client, 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'authorization,x-tenant-slug' }, tags: { name: 'preflight' } }
    http.batch(ask.map(p => ['OPTIONS', BASE + p, null, preflight])).forEach((r, i) => {
      if (Number(r.headers['Access-Control-Max-Age']) > 60) allowed[ask[i]] = true
    })
  }
  const answers = http.batch(paths.map(p => ['GET', BASE + p, null, { headers: headers(n), timeout: '30s', tags: { name: p } }]))
  page.add(Date.now() - start)
  for (const r of answers) if (r.status !== 200) failed.add(1)
}

export function browse() {
  if (exec.vu.iterationInScenario === 0) sleep(Math.random() * 7)
  view(exec.vu.idInTest, Math.random() < 0.6 ? HOME : BOOKINGS)
  sleep(5 + Math.random() * 4)
}

// seed.sql gives the first 600 members a password, a session and a live package.
const member = () => 1 + (exec.scenario.iterationInTest % 600)

export function signIn() {
  const n = member()
  const email = `bench-${n}@example.test`
  const h = { headers: { ...headers(n, false), 'X-Forwarded-For': ip(exec.scenario.iterationInTest) }, timeout: '30s' }
  const start = Date.now()
  const step = http.post(`${BASE}/public/members/sign-in-step`, JSON.stringify({ email }), h)
  const signedIn = http.post(`${BASE}/auth/client/sign-in/email`, JSON.stringify({ email, password: S.memberPassword }), h)
  login.add(Date.now() - start)
  if (!check(signedIn, { signedIn: r => r.status === 200 }) || step.status !== 200) failed.add(1)
}

export function buy() {
  const n = member()
  const h = { headers: headers(n), timeout: '40s' }
  let start = Date.now()
  const opened = http.post(`${BASE}/me/checkout/package`, JSON.stringify({ package_kind: 'class', package_id: S.packageId, billing_details_id: S.billing[n - 1] }), h)
  checkout.add(Date.now() - start)
  if (!check(opened, { sessionOpened: r => r.status === 200 })) return failed.add(1)
  sleep(1)
  start = Date.now()
  const granted = http.post(`${BASE}/me/checkout/sync-session`, JSON.stringify({ session_id: opened.json('url').split('/').pop() }), h)
  grant.add(Date.now() - start)
  if (!check(granted, { granted: r => r.status === 200 && r.json('status') === 'granted' })) failed.add(1)
}

export function rush() {
  sleep(Math.random())
  const start = Date.now()
  const r = http.post(`${BASE}/me/bookings/class`, JSON.stringify({ class_id: S.classes[Number(__ENV.CLASS || 0)] }), { headers: headers(exec.vu.idInTest), timeout: '40s' })
  book.add(Date.now() - start)
  if (!check(r, { booked: x => x.status === 201 })) failed.add(1)
}

export function handleSummary({ metrics }) {
  const out = [`## ${MODE} N=${N} VUS=${__ENV.VUS || ''} D=${D}`]
  for (const k of ['page_ms', 'login_ms', 'checkout_ms', 'grant_ms', 'book_ms', 'http_req_waiting']) {
    const v = metrics[k] && metrics[k].values
    if (v) out.push(`${k.padEnd(18)} med=${Math.round(v.med)} p95=${Math.round(v['p(95)'])} p99=${Math.round(v['p(99)'])} max=${Math.round(v.max)} n=${v.count}`)
  }
  const get = (k, f) => (metrics[k] ? metrics[k].values[f] : 0)
  out.push(`requests/s=${get('http_reqs', 'rate').toFixed(1)} failed_steps=${get('failed_steps', 'count')} http_failed=${(100 * get('http_req_failed', 'rate')).toFixed(2)}% not_started=${get('dropped_iterations', 'count')}`)
  return { stdout: out.join('\n') + '\n\n' }
}
