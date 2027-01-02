/**
 * Measure the backend over HTTP, one checkout or two against each other.
 *
 *   npx tsx tools/bench/run.ts counts  <be dir> <out.json>              queries and bytes per request
 *   npx tsx tools/bench/run.ts timed   <out.json> <base dir> <be dir>   latency, throughput and CPU, A/B
 *   npx tsx tools/bench/run.ts cold    <out.json> <be dir> [<be dir>]   latency on a new database connection, then as it warms
 *   npx tsx tools/bench/run.ts jobs    <be dir> <out.json>              one idle tick of every scheduled job
 *   npx tsx tools/bench/run.ts profile <be dir> <out dir>               a flamegraph per audience
 *   npx tsx tools/bench/run.ts compare <base dir> <be dir>              the two answer every request alike
 *
 * `BENCH_ONLY=me,finance` keeps the scenarios whose name holds one of the words.
 * `BENCH_BASE_DB` gives the first checkout of an A/B a database of its own, for
 * when the two disagree on the schema; both must be seeded the same day.
 *
 * `timed` alternates the checkouts scenario by scenario and round by round, so
 * whatever else the machine is doing falls on both. Judge a change by the
 * counters first (queries, CPU ms a request), then by the medians.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { Agent, request } from 'node:http'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import postgres from 'postgres'
import { BE_DIR, BENCH_DB, benchDatabaseUrl, headersFor, SCENARIOS, withBenchLogin, type Scenario } from './config'
import { flamegraph, hottest } from './flamegraph'
import type { Statement } from './server'

const FIRST_PORT = Number(process.env.BENCH_PORT || 4100)
const CONCURRENCY = Number(process.env.BENCH_CONCURRENCY || 8)
const ROUNDS = Number(process.env.BENCH_ROUNDS || 3)
/** How long one scenario of one round runs, per checkout. */
const SLICE_MS = Number(process.env.BENCH_SLICE_MS || 400)

const only = process.env.BENCH_ONLY?.split(',')
const scenarios = SCENARIOS.filter(s => !only || only.some(word => s.name.includes(word)))

type Server = { port: number; child: ChildProcess }

async function start(dir: string, slot: number, database = BENCH_DB): Promise<Server> {
  const port = FIRST_PORT + slot
  const child = spawn(
    process.execPath,
    // Not through the tsx command: that is a parent process, and killing it on
    // Windows leaves the server it started running.
    ['--import', 'tsx', join(BE_DIR, 'tools/bench/server.ts'), dir, String(port)],
    { cwd: BE_DIR, stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, BENCH_DB: database } },
  )
  // A line per request is noise; an error is why a run failed.
  createInterface({ input: child.stdout! }).on('line', line => {
    if (/"level":"(error|fatal)"/.test(line)) console.error(`${dir}: ${line.slice(0, 1_500)}`)
  })
  for (let attempt = 0; attempt < 800; attempt++) {
    const up = await send(port, '/health', {}).catch(() => null)
    if (up?.status === 200) return { port, child }
    if (child.exitCode !== null) break
    await new Promise(r => setTimeout(r, 250))
  }
  child.kill()
  throw new Error(`the server of ${dir} did not come up on ${port}`)
}

const agent = new Agent({ keepAlive: true, maxSockets: 256 })
type Reply = { status: number; ms: number; body: Buffer }

function send(port: number, path: string, headers: Record<string, string>): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const started = performance.now()
    const req = request({ port, host: '127.0.0.1', path, headers, agent }, res => {
      const chunks: Buffer[] = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('end', () => resolve({ status: res.statusCode!, ms: performance.now() - started, body: Buffer.concat(chunks) }))
      res.on('error', reject)
    })
    req.on('error', reject)
    req.end()
  })
}

const control = async <T>(s: Server, path: string): Promise<T> =>
  JSON.parse((await send(s.port + 10, path, {})).body.toString()) as T

/** Which request of the run this is, so no two share an address and members rotate. */
let sent = 0

async function hit(s: Server, scenario: Scenario, n = sent++, extra: Record<string, string> = {}): Promise<Reply> {
  const reply = await send(s.port, scenario.path(n), { ...headersFor(scenario.as, n), ...extra })
  if (reply.status !== 200) throw new Error(`${scenario.name}: ${reply.status} ${reply.body.toString().slice(0, 300)}`)
  return reply
}

/** What a browser offers. `BENCH_GZIP=0` offers nothing, to price the compression on its own. */
const ENCODINGS: Record<string, string> = process.env.BENCH_GZIP === '0' ? {} : { 'accept-encoding': 'gzip, br' }

/** Closed loop: `CONCURRENCY` callers, each asking again as soon as it is answered. */
async function load(s: Server, scenario: Scenario, ms: number): Promise<{ times: number[]; seconds: number; bytes: number }> {
  const times: number[] = []
  let bytes = 0
  const started = performance.now()
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      while (performance.now() - started < ms) {
        const reply = await hit(s, scenario, sent++, ENCODINGS)
        times.push(reply.ms)
        bytes = reply.body.length
      }
    }),
  )
  return { times, seconds: (performance.now() - started) / 1_000, bytes }
}

/** Time during which at least one statement was in flight. */
function busy(statements: Statement[]): number {
  let total = 0
  let end = 0
  for (const q of [...statements].sort((a, b) => a.start - b.start)) {
    total += Math.max(0, q.start + q.ms - Math.max(end, q.start))
    end = Math.max(end, q.start + q.ms)
  }
  return total
}

const quantile = (sorted: number[], q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!
const round = (n: number, digits = 1) => Number(n.toFixed(digits))

async function counts(dir: string, out: string) {
  const s = await start(dir, 0)
  try {
    const rows = []
    for (const scenario of scenarios) {
      for (let n = 0; n < 5; n++) await hit(s, scenario, n)
      await control(s, '/queries/start')
      const reply = await hit(s, scenario, 5)
      const statements = await control<Statement[]>(s, '/queries/stop')
      rows.push({
        name: scenario.name,
        queries: statements.length,
        rows: statements.reduce((sum, q) => sum + q.rows, 0),
        dbMs: round(busy(statements)),
        ms: round(reply.ms),
        kb: round(reply.body.length / 1024),
        statements,
      })
      process.stderr.write('.')
    }
    writeFileSync(out, JSON.stringify(rows, null, 1))
    console.table(rows.map(({ statements: _, ...row }) => row))
  } finally {
    s.child.kill()
  }
}

async function timed(out: string, dirs: string[]) {
  const servers = await Promise.all(
    dirs.map((dir, i) => start(dir, i, i === 0 && dirs.length > 1 ? process.env.BENCH_BASE_DB || BENCH_DB : BENCH_DB)),
  )
  try {
    const results = scenarios.map(scenario => ({
      name: scenario.name,
      sides: servers.map(() => ({ times: [] as number[], seconds: 0, bytes: 0, cpu: 0, rounds: [] as number[] })),
    }))
    for (const s of servers) for (const scenario of scenarios) await load(s, scenario, 150)
    for (let r = 0; r < ROUNDS; r++) {
      for (const [i, scenario] of scenarios.entries()) {
        const order = r % 2 ? [...servers.keys()].reverse() : [...servers.keys()]
        for (const side of order) {
          const s = servers[side]!
          const before = await control<{ ms: number }>(s, '/cpu')
          const { times, seconds, bytes } = await load(s, scenario, SLICE_MS)
          const after = await control<{ ms: number }>(s, '/cpu')
          const into = results[i]!.sides[side]!
          into.times.push(...times)
          into.seconds += seconds
          into.bytes = bytes
          into.cpu += after.ms - before.ms
          into.rounds.push(round(quantile(times.sort((a, b) => a - b), 0.5), 2))
        }
      }
    }
    const summary = results.map(({ name, sides }) => ({
      name,
      sides: sides.map(({ times, seconds, bytes, cpu, rounds }) => {
        times.sort((a, b) => a - b)
        return {
          n: times.length,
          p50: round(quantile(times, 0.5), 2),
          p95: round(quantile(times, 0.95), 2),
          p99: round(quantile(times, 0.99), 2),
          perSecond: round(times.length / seconds),
          cpuMs: round(cpu / times.length, 2),
          kb: round(bytes / 1024),
          /** Each round's median: how far apart they are is how noisy the run was. */
          rounds,
        }
      }),
    }))
    writeFileSync(out, JSON.stringify({ dirs, CONCURRENCY, ROUNDS, SLICE_MS, at: new Date().toISOString(), summary }, null, 1))
    console.table(
      Object.fromEntries(
        summary.map(({ name, sides }) => [
          name,
          Object.fromEntries(
            (['p50', 'p95', 'p99', 'perSecond', 'cpuMs', 'kb'] as const).map(key => [key, sides.map(s => s[key]).join(' -> ')]),
          ),
        ]),
      ),
    )
  } finally {
    for (const s of servers) s.child.kill()
  }
}

/**
 * What a request costs on a database connection that was just opened, and on
 * the same connection afterwards. One request at a time, so one connection
 * serves them all; between two samples every connection is closed from the
 * server's side, which is what the driver's own retirement of them amounts to.
 */
async function cold(out: string, dirs: string[]) {
  const WARM = 12
  const owner = postgres(benchDatabaseUrl('owner'), { max: 1 })
  const servers = await Promise.all(dirs.map((dir, i) => start(dir, i)))
  try {
    const results = scenarios.map(scenario => ({ name: scenario.name, sides: servers.map(() => [] as number[][]) }))
    for (const s of servers) for (const scenario of scenarios) for (let n = 0; n < 20; n++) await hit(s, scenario)
    for (let r = 0; r < ROUNDS; r++) {
      for (const [i, scenario] of scenarios.entries()) {
        for (const side of r % 2 ? [...servers.keys()].reverse() : servers.keys()) {
          await owner`select pg_terminate_backend(pid) from pg_stat_activity where usename like 'booking_app_bench_%' and datname = current_database()`
          await new Promise(resolve => setTimeout(resolve, 100))
          const times = []
          for (let n = 0; n < WARM; n++) times.push((await hit(servers[side]!, scenario, r * WARM + n)).ms)
          results[i]!.sides[side]!.push(times)
        }
      }
    }
    const median = (numbers: number[]) => round(quantile(numbers.sort((a, b) => a - b), 0.5))
    const summary = results.map(({ name, sides }) => ({
      name,
      sides: sides.map(samples => ({
        first: median(samples.map(times => times[0]!)),
        second: median(samples.map(times => times[1]!)),
        fifth: median(samples.map(times => times[4]!)),
        warm: median(samples.flatMap(times => times.slice(8))),
      })),
    }))
    writeFileSync(out, JSON.stringify({ dirs, ROUNDS, summary }, null, 1))
    console.table(
      Object.fromEntries(
        summary.map(({ name, sides }) => [
          name,
          Object.fromEntries((['first', 'second', 'fifth', 'warm'] as const).map(key => [key, sides.map(s => s[key]).join(' -> ')])),
        ]),
      ),
    )
  } finally {
    await owner.end()
    for (const s of servers) s.child.kill()
  }
}

/** One tick of every scheduled job at a moment when there is nothing for it to do, which is nearly all of them. */
async function jobs(dir: string, out: string) {
  const s = await start(dir, 0)
  try {
    await control(s, '/jobs')
    await control(s, '/queries/start')
    const ticks = await control<Array<{ name: string; ms: number; statements: Statement[] }>>(s, '/jobs')
    await control(s, '/queries/stop')
    writeFileSync(out, JSON.stringify(ticks, null, 1))
    console.table(ticks.map(({ name, ms, statements }) => ({ name, queries: statements.length, dbMs: round(busy(statements)), ms: round(ms) })))
  } finally {
    s.child.kill()
  }
}

async function profile(dir: string, out: string) {
  mkdirSync(out, { recursive: true })
  const s = await start(dir, 0)
  try {
    for (const as of ['public', 'member', 'admin', 'instructor'] as const) {
      const mine = scenarios.filter(scenario => scenario.as === as)
      if (mine.length === 0) continue
      for (const scenario of mine) await load(s, scenario, 150)
      await control(s, '/profile/start')
      for (const scenario of mine) await load(s, scenario, 4_000 / mine.length)
      const cpuProfile = await control<Parameters<typeof flamegraph>[0]>(s, '/profile/stop')
      writeFileSync(join(out, `${as}.cpuprofile`), JSON.stringify(cpuProfile))
      writeFileSync(join(out, `${as}.svg`), flamegraph(cpuProfile, `${as}: ${mine.length} endpoints, ${CONCURRENCY} callers`))
      console.log(`\n${as}`)
      console.table(hottest(cpuProfile, 15))
    }
  } finally {
    s.child.kill()
  }
}

/** A body with its objects' keys in one order: which count finished first is not part of an answer. */
const canonical = (body: Buffer): string =>
  JSON.stringify(JSON.parse(body.toString()), (_, value: unknown) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)))
      : value,
  )

/** Both checkouts must give every request the same answer, down to the order of every list. */
async function compare(dirs: string[]) {
  const servers = await Promise.all(
    dirs.map((dir, i) => start(dir, i, i === 0 ? process.env.BENCH_BASE_DB || BENCH_DB : BENCH_DB)),
  )
  let different = 0
  try {
    for (const scenario of scenarios) {
      for (let n = 0; n < 40; n++) {
        const [a, b] = await Promise.all(servers.map(s => hit(s, scenario, n)))
        if (a!.body.equals(b!.body)) continue
        const [x, y] = [canonical(a!.body), canonical(b!.body)]
        if (x === y) continue
        different++
        const at = [...x].findIndex((ch, i) => ch !== y[i])
        const near = (text: string) => text.slice(Math.max(0, at - 100), at + 100)
        console.log(`${scenario.name} #${n} differs at ${at}:\n  ${near(x)}\n  ${near(y)}`)
        break
      }
    }
    console.log(`${scenarios.length} scenarios, 40 requests each: ${different} differ`)
    if (different) process.exitCode = 1
  } finally {
    for (const s of servers) s.child.kill()
  }
}

async function main() {
  const [mode, ...args] = process.argv.slice(2)
  if (mode === 'counts') await counts(args[0]!, args[1]!)
  else if (mode === 'timed') await timed(args[0]!, args.slice(1))
  else if (mode === 'cold') await cold(args[0]!, args.slice(1))
  else if (mode === 'jobs') await jobs(args[0]!, args[1]!)
  else if (mode === 'profile') await profile(args[0]!, args[1]!)
  else if (mode === 'compare') await compare(args.slice(0, 2))
  else throw new Error('usage: run.ts counts|timed|cold|jobs|profile|compare …')
}

withBenchLogin(main)
  .catch(err => {
    console.error(err)
    process.exitCode = 1
  })
  .finally(() => agent.destroy())
