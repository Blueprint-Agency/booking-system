/**
 * The backend of any checkout, with a control port beside it.
 *
 *   tsx tools/bench/server.ts <be dir> <port>      control on <port> + 10
 *
 * It runs `<be dir>/src/server.ts` as production does, so the same tool measures
 * a baseline checkout and this one. The control port records what the HTTP side
 * cannot show:
 *
 *   /queries/start   begin recording every statement Drizzle sends
 *   /queries/stop    stop, and return them: text, parameters, rows, start, ms
 *   /jobs            run one tick of every scheduled job; after /queries/start, with its statements
 *   /cpu             CPU time this process has used, in ms
 *   /profile/start   begin a V8 CPU profile
 *   /profile/stop    stop, and return it as `.cpuprofile` JSON
 *
 * Nothing is wrapped until recording starts, so a timed run measures the
 * server's own code and nothing of this file's.
 */
import { createServer } from 'node:http'
import { Session } from 'node:inspector/promises'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { serverEnv } from './config'

export type Statement = { sql: string; params: unknown[]; rows: number; start: number; ms: number }

const beDir = resolve(process.argv[2]!)
const port = Number(process.argv[3])
Object.assign(process.env, serverEnv(port))
process.chdir(beDir)
// The server's own copy of everything, not this checkout's.
const load = createRequire(join(beDir, 'src', 'server.ts'))

type Prepared = { queryString: string; params: unknown[]; execute(values?: unknown): Promise<unknown[]> }

let statements: Statement[] = []
let restore: (() => void) | null = null

function recordQueries() {
  const { PostgresJsPreparedQuery } = load('drizzle-orm/postgres-js') as { PostgresJsPreparedQuery: { prototype: Prepared } }
  const prototype = PostgresJsPreparedQuery.prototype
  const execute = prototype.execute
  prototype.execute = async function (values) {
    const start = performance.now()
    const result = await execute.call(this, values)
    statements.push({ sql: this.queryString, params: this.params, rows: result.length, start, ms: performance.now() - start })
    return result
  }
  restore = () => {
    prototype.execute = execute
  }
}

const inspector = new Session()
inspector.connect()

const control: Record<string, () => unknown> = {
  '/queries/start': () => {
    statements = []
    if (!restore) recordQueries()
    return {}
  },
  '/queries/stop': () => {
    restore?.()
    restore = null
    return statements
  },
  // One tick of every scheduled job, one after another: what each takes, and what it sends.
  '/jobs': async () => {
    const { scheduledJobs } = load('./jobs') as { scheduledJobs: Record<string, () => Promise<void>> }
    const ticks = []
    for (const [name, tick] of Object.entries(scheduledJobs)) {
      statements = []
      const start = performance.now()
      await tick()
      ticks.push({ name, ms: performance.now() - start, statements })
    }
    return ticks
  },
  '/cpu': () => {
    const { user, system } = process.cpuUsage()
    return { ms: (user + system) / 1_000 }
  },
  '/profile/start': async () => {
    await inspector.post('Profiler.enable')
    await inspector.post('Profiler.setSamplingInterval', { interval: 200 })
    await inspector.post('Profiler.start')
    return {}
  },
  '/profile/stop': async () => (await inspector.post('Profiler.stop')).profile,
}

createServer((req, res) => {
  const answer = control[req.url ?? '']
  Promise.resolve()
    .then(() => (answer ? answer() : null))
    .then(body => res.end(JSON.stringify(body)))
    .catch(err => {
      res.statusCode = 500
      res.end(String(err))
    })
}).listen(port + 10, '127.0.0.1')

// Three admins stand for every admin here, so their budgets of calls a minute are made whole all the time.
const { forgetSignedInCalls } = load('./middleware/rate-limit') as { forgetSignedInCalls: () => void }
setInterval(forgetSignedInCalls, 50).unref()

load('./server.ts')
