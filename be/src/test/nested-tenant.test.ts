import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, describe, test } from 'node:test'
import { eq, like, sql } from 'drizzle-orm'
import { integrationTestsEnabled, SKIP_REASON, startTestApp, type TestApp } from './harness'

const run = randomUUID().slice(0, 8)
const NAME = `Nested ${run}`

/**
 * A Tenant context opened inside one that is already open (`withTenant`,
 * db/index.ts). A request holds one pooled connection for its whole life, so a
 * second connection taken inside it is one that can never be given: with every
 * connection held by a request waiting for another, all of them wait for ever
 * and the API answers nobody until it is restarted.
 */
describe('a Tenant context inside another', { skip: integrationTestsEnabled ? false : SKIP_REASON }, () => {
  let harness!: TestApp
  let schema!: typeof import('../db/schema')
  let dbModule!: typeof import('../db')
  let one!: string
  let two!: string

  const addClassType = (name: string) =>
    dbModule.db.insert(schema.classTypes).values({ tenantId: one, name: `${NAME} ${name}` })
  const names = async () =>
    (
      await harness.db
        .select({ name: schema.classTypes.name })
        .from(schema.classTypes)
        .where(like(schema.classTypes.name, `${NAME}%`))
    )
      .map(r => r.name.slice(NAME.length + 1))
      .sort()
  const backend = async () =>
    (await dbModule.db.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`))[0]!.pid

  before(async () => {
    harness = await startTestApp()
    schema = await import('../db/schema')
    dbModule = await import('../db')
    one = harness.tenants.one.id
    two = harness.tenants.two.id
  })

  after(async () => {
    if (!harness) return
    try {
      await harness.db.delete(schema.classTypes).where(like(schema.classTypes.name, `${NAME}%`))
    } finally {
      await harness.close()
    }
  })

  test('TEN-150 more requests than there are connections each open a second context, and every one finishes', { timeout: 30_000 }, async () => {
    const { withTenant, db } = dbModule
    const requests = Array.from({ length: 60 }, (_, i) =>
      withTenant(one, async () => {
        // Long enough for every connection to be held at once.
        await db.execute(sql`SELECT pg_sleep(0.1)`)
        return withTenant(one, async () => {
          const [row] = await db
            .select({ id: schema.tenants.id })
            .from(schema.tenants)
            .where(eq(schema.tenants.id, one))
          return row?.id === one ? i : -1
        })
      }),
    )
    assert.deepEqual(await Promise.all(requests), requests.map((_, i) => i))
  })

  test('TEN-151 the inner context is on the outer one\'s connection, and sees what the outer one wrote', async () => {
    const { withTenant, db } = dbModule
    await withTenant(one, async () => {
      await addClassType('uncommitted')
      const outer = await backend()
      await withTenant(one, async () => {
        assert.equal(await backend(), outer)
        const rows = await db
          .select()
          .from(schema.classTypes)
          .where(eq(schema.classTypes.name, `${NAME} uncommitted`))
        assert.equal(rows.length, 1)
      })
    })
  })

  test('TEN-151 an inner context that fails takes back its own writes and its after-commit work, and leaves the outer one\'s', async () => {
    const { withTenant, afterCommit } = dbModule
    const ran: string[] = []
    await withTenant(one, async () => {
      await addClassType('outer before')
      afterCommit(() => void ran.push('outer'))
      await assert.rejects(
        withTenant(one, async () => {
          await addClassType('inner failed')
          afterCommit(() => void ran.push('inner failed'))
          throw new Error('inner')
        }),
        /inner/,
      )
      await withTenant(one, async () => {
        await addClassType('inner kept')
        afterCommit(() => void ran.push('inner kept'))
      })
      assert.deepEqual(ran, [], 'nothing runs before the outer context commits')
    })
    assert.deepEqual(ran, ['outer', 'inner kept'])
    const written = await names()
    assert.ok(written.includes('outer before') && written.includes('inner kept'))
    assert.ok(!written.includes('inner failed'))
  })

  test('TEN-151 the outer context rolling back takes the inner one\'s writes and after-commit work with it', async () => {
    const { withTenant, afterCommit } = dbModule
    const ran: string[] = []
    await assert.rejects(
      withTenant(one, async () => {
        await withTenant(one, async () => {
          await addClassType('undone')
          afterCommit(() => void ran.push('undone'))
        })
        throw new Error('outer')
      }),
      /outer/,
    )
    assert.deepEqual(ran, [])
    assert.ok(!(await names()).includes('undone'))
  })

  test('TEN-152 a context for another studio, or on another isolation level, is refused inside an open one', async () => {
    const { withTenant, currentTenantId } = dbModule
    await withTenant(one, async () => {
      await assert.rejects(withTenant(two, async () => 'reached'), /another Tenant/)
      await assert.rejects(withTenant(one, async () => 'reached', { isolation: 'repeatable read' }), /isolation/)
      assert.equal(currentTenantId(), one)
    })
  })

  test('TEN-152 work left running after its context ended opens one of its own', async () => {
    const { withTenant } = dbModule
    let late!: Promise<number>
    let end!: () => void
    const ended = new Promise<void>(resolve => (end = resolve))
    await withTenant(one, async () => {
      late = ended.then(() =>
        withTenant(one, async () => {
          await addClassType('late')
          return backend()
        }),
      )
    })
    end()
    assert.ok((await late) > 0)
    assert.ok((await names()).includes('late'))
  })
})
