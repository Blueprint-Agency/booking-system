import { closeDb } from '../db'
import { env } from '../env'
import { effectiveStatus } from '../services/tenants/term-dates'
import { listTenants } from '../services/tenants/tenants'
import { liveProblems } from './check'

/**
 * `npm run -s live-check`, inside the running server's container: checks the
 * API at its own public address, for every open studio. Exits 1 when something
 * is wrong. Reads only, so it is safe to run at any time.
 */
async function main(): Promise<number> {
  const open = (await listTenants()).filter(t => effectiveStatus(t) === 'active')
  const { checked, problems } = await liveProblems({ api: env.BETTER_AUTH_URL, slugs: open.map(t => t.slug) })
  for (const why of problems) console.error(`live-check: ${why}`)
  console.log(`live-check: ${checked - problems.length} of ${checked} as they should be, over ${open.length} studios`)
  return problems.length ? 1 : 0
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
