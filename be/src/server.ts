import { env } from './env'
import type { Server } from 'node:http'
import { serve } from '@hono/node-server'
import app from './app'
import { ARCHIVE_ARRIVAL_MS, endSlowRequests } from './middleware/request-body'
import { logger } from './shared/logger'
import { appRoleProblem, closeDb } from './db'

/**
 * Node entry point. `env` is validated up front — if anything required is
 * missing, boot fails loudly with a Zod error report before we open the HTTP
 * socket.
 *
 * Background lifecycle jobs start here, unless `RUN_JOBS=false` — the deploy's
 * smoke-test container, which shares the live server's database. Tests import
 * `app`, not this file, so they never run them.
 */
let server: ReturnType<typeof serve> | undefined

async function start() {
  await refuseWrongDatabaseRole()
  if (shuttingDown) return

  // The server's one figure is the longest any request needs, a studio
  // archive's; `endSlowRequests` holds every other request to five minutes, and
  // the app holds its body to far less (middleware/request-body.ts). A stalled
  // archive is still cut off by the import's own idle timer, and
  // `headersTimeout` (60 s) still guards against slow headers.
  server = serve({ fetch: app.fetch, port: env.PORT, serverOptions: { requestTimeout: ARCHIVE_ARRIVAL_MS } }, info => {
    logger.info({ port: info.port, env: env.NODE_ENV }, 'reservetoday-be started')
  })
  endSlowRequests(server as Server)

  if (env.RUN_JOBS === 'false') {
    logger.info('background jobs off (RUN_JOBS=false)')
    return
  }
  try {
    const { registerJobs } = await import('./jobs')
    await registerJobs()
    logger.info('background jobs registered')
  } catch (err) {
    logger.error({ err }, 'failed to register background jobs')
  }
}

/**
 * Nothing is served, and no job runs, until the database has said which role
 * this is. A database that is not answering yet is waited for: only its answer
 * can refuse.
 */
async function refuseWrongDatabaseRole() {
  for (;;) {
    let problem: string | null
    try {
      problem = await appRoleProblem()
    } catch (err) {
      if (shuttingDown) return
      logger.warn({ err }, 'database not reachable yet; the server starts once it is')
      await new Promise(resolve => setTimeout(resolve, 2_000))
      continue
    }
    if (problem) {
      logger.fatal(problem)
      process.exit(1)
    }
    return
  }
}

// ---- Graceful shutdown -------------------------------------------------------
// Docker sends SIGTERM on `stop`/redeploy; drain in-flight requests, then exit.
let shuttingDown = false
function shutdown(code: number, reason: string) {
  if (shuttingDown) return
  shuttingDown = true
  logger.info({ reason }, 'shutting down')
  const finish = async () => {
    logger.info('http server closed')
    try {
      await closeDb()
    } catch (err) {
      logger.error({ err }, 'error closing db pool')
    }
    process.exit(code)
  }
  if (server) server.close(finish)
  else void finish()
  // Safety net: force-exit if connections don't drain in time.
  setTimeout(() => {
    logger.error('forced exit — shutdown timed out')
    process.exit(code)
  }, 10_000).unref()
}

process.on('SIGTERM', () => shutdown(0, 'SIGTERM'))
process.on('SIGINT', () => shutdown(0, 'SIGINT'))

// ---- Process-level safety nets -----------------------------------------------
// An unhandled rejection is logged but kept alive (often recoverable).
process.on('unhandledRejection', reason => {
  logger.error({ err: reason }, 'unhandledRejection')
})

// An uncaught exception means unknown state (a programmer error) — log, then
// exit so the container restarts clean rather than limping along.
process.on('uncaughtException', err => {
  logger.fatal({ err }, 'uncaughtException — exiting')
  shutdown(1, 'uncaughtException')
})

// Last, once everything above it is in place. A failure to start is an
// uncaught exception like any other, not a rejection to live with.
start().catch(err => {
  logger.fatal({ err }, 'could not start')
  shutdown(1, 'could not start')
})
