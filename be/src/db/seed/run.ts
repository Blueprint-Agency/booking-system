import '../url'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { serializeError } from '../../shared/log-error'
import * as schema from '../schema'
import { seedPlatformAdmins } from './platform-admin'

/**
 * What a fresh deployment provisions: the super portal's way in, and nothing
 * else.
 *
 * This seeds no studio. On a multi-tenant platform a studio's premises,
 * catalogue, waiver and email copy are one customer's *data*, and shipped
 * inside every other customer's product every new deployment would start life
 * holding it.
 *
 * So a new platform is empty. A studio arrives one of two ways, both from the
 * super portal and neither from this file:
 *
 *  1. **Created** — a name, a slug and a first admin, in one transaction
 *     (`services/tenants/provision.ts`). It starts with no premises and no
 *     catalogue, and its own admins fill those in.
 *  2. **Restored** — from an archive of a studio that existed before
 *     (`services/tenants/transfer.ts`). This is how a studio that predates the
 *     super portal comes back, and how any studio survives being deleted.
 *
 * The per-tenant seeders are mostly **fixtures for the test harness**, which needs two
 * studios with data in order to prove that neither can see the other's. The
 * policy and Entity ones are also called by `provisionTenant`, per studio, when
 * one is created.
 */
async function main() {
  // Invariant: the seed script's own configuration — run by an operator, never a request.
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required to seed')

  // As the owner, like every seed: the auth pools carry no Row-Level Security,
  // but the seed is provisioning, not the app.
  const client = postgres(process.env.DATABASE_URL, { max: 1 })
  try {
    console.log('[seed] platform administrators…')
    await seedPlatformAdmins(drizzle(client, { schema }))
    console.log('[seed] done — the platform has no studios; create one from the super portal')
  } finally {
    await client.end({ timeout: 5 })
  }
}

main().catch(err => {
  console.error('[seed] failed:', serializeError(err))
  process.exit(1)
})
