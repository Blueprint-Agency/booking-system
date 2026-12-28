import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, describe, test } from 'node:test'
import { like, sql } from 'drizzle-orm'
import postgres from 'postgres'
import { appRoleUrl, integrationTestsEnabled, SKIP_REASON, startTestApp, TEST_DATABASE_URL, type TestApp } from './harness'

const NAME = `Connection ${randomUUID().slice(0, 8)}`
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

describe('the connections the app holds', { skip: integrationTestsEnabled ? false : SKIP_REASON }, () => {
  let harness!: TestApp
  let schema!: typeof import('../db/schema')
  let dbModule!: typeof import('../db')
  let one!: string
  let two!: string

  before(async () => {
    harness = await startTestApp()
    schema = await import('../db/schema')
    dbModule = await import('../db')
    one = harness.tenants.one.id
    two = harness.tenants.two.id
  })

  after(async () => {
    if (!harness) return
    await harness.db.delete(schema.classTypes).where(like(schema.classTypes.name, `${NAME}%`))
    await harness.close()
  })

  test('Postgres ends a transaction left idle, after longer than any request waits on a provider', async () => {
    const [row] = await dbModule.withTenant(one, () =>
      dbModule.db.execute<{ timeout: string }>(sql`select current_setting('idle_in_transaction_session_timeout') as timeout`),
    )
    assert.equal(row!.timeout, '5min')
  })

  test('code still running after its connection was lost cannot reach the transaction that has it next', { timeout: 30_000 }, async () => {
    const { db, withTenant } = dbModule
    const add = (tenantId: string, name: string) =>
      db.insert(schema.classTypes).values({ tenantId, name: `${NAME} ${name}` })

    let lateWrite: Promise<unknown> | undefined
    const lost = withTenant(one, async () => {
      await db.execute(sql`set local idle_in_transaction_session_timeout = 100`)
      await add(one, 'lost')
      await db.transaction(async () => {
        await pause(1_000)
        lateWrite = Promise.resolve(add(one, 'late')).then(
          () => 'written',
          () => 'refused',
        )
        await lateWrite
      })
    })
    await assert.rejects(lost, 'the transaction fails when its connection goes')

    // Every connection in use again, by the other studio, while the first one's code wakes up.
    const others = Array.from({ length: 20 }, (_, i) =>
      withTenant(two, async () => {
        await add(two, `other ${i}`)
        await pause(1_500)
      }),
    )
    await Promise.all(others)

    assert.equal(await lateWrite, 'refused')
    const rows = await harness.db
      .select({ tenantId: schema.classTypes.tenantId })
      .from(schema.classTypes)
      .where(like(schema.classTypes.name, `${NAME}%`))
    assert.equal(rows.filter(r => r.tenantId === two).length, 20, 'all of the other studio’s work is kept')
    assert.equal(rows.filter(r => r.tenantId === one).length, 0)
  })

  test('the server may run as the app role, and not as the owner', async () => {
    assert.equal(await dbModule.appRoleProblem(), null)

    const owner = postgres(TEST_DATABASE_URL!, { max: 1 })
    try {
      assert.match((await dbModule.appRoleProblem(owner)) ?? '', /superuser/)
    } finally {
      await owner.end()
    }
  })

  test('nor as a role that bypasses Row-Level Security or owns a table, or belongs to one that does', async () => {
    const suffix = randomUUID().slice(0, 8)
    const role = `probe_${suffix}`
    const url = new URL(appRoleUrl(TEST_DATABASE_URL!))
    url.username = role
    url.password = 'probe'
    const problem = async () => {
      const sql = postgres(url.toString(), { max: 1 })
      try {
        return (await dbModule.appRoleProblem(sql)) ?? ''
      } finally {
        await sql.end()
      }
    }
    const run = (statement: string) => harness.db.execute(sql.raw(statement))

    await run(`create role ${role} login password 'probe' bypassrls`)
    try {
      assert.match(await problem(), /BYPASSRLS/)
      await run(`alter role ${role} nobypassrls`)
      assert.equal(await problem(), '')
      await run(`create role ${role}_owner`)
      await run(`create table ${role}_table (id int)`)
      await run(`alter table ${role}_table owner to ${role}_owner`)
      await run(`grant ${role}_owner to ${role}`)
      assert.match(await problem(), new RegExp(`owns tables \\(${role}_table\\)`))
    } finally {
      await run(`drop table if exists ${role}_table`)
      await run(`drop role if exists ${role}`)
      await run(`drop role if exists ${role}_owner`)
    }
  })
})
