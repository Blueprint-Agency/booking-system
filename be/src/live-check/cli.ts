import { closeDb } from '../db'
import { env } from '../env'
import { effectiveStatus } from '../services/tenants/term-dates'
import { listTenants } from '../services/tenants/tenants'
import { liveProblems, newProblems } from './check'

/**
 * `npm run -s live-check`, inside the running server's container: checks the
 * API at its own public address, for the studios that are open. Exits 1 when
 * something is wrong. Reads only, so it is safe to run at any time. What it
 * prints is in a public log: no studio's name, nor how many there are.
 */

/** All of them would in time go over the API's own limit on one address, and fail a good deploy. */
const MOST_STUDIOS = 20

async function main(): Promise<number> {
  const open = (await listTenants()).filter(t => effectiveStatus(t) === 'active').slice(0, MOST_STUDIOS)
  const { problems } = await liveProblems({ api: env.BETTER_AUTH_URL, slugs: open.map(t => t.slug) })
  for (const why of problems) console.error(`live-check: ${why}`)
  // What this printed before the deploy (deploy-be.yml), which is not held against it.
  const fresh = newProblems(process.env.LIVE_CHECK_BEFORE ?? '', problems)
  const old = problems.length - fresh.length
  console.log(
    problems.length ? `live-check: ${problems.length} wrong${old ? `, ${old} of them already before the deploy` : ''}` : 'live-check: all as it should be',
  )
  return fresh.length ? 1 : 0
}

main()
  .catch(err => {
    // The name alone: this is printed in a public log.
    console.error('live-check: could not run:', (err as Error).name)
    return 1
  })
  .then(async code => {
    await closeDb().catch(() => {})
    process.exit(code)
  })
