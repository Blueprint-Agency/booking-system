import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { sql } from 'drizzle-orm'
import postgres, { type Sql, type TransactionSql } from 'postgres'
import { keepPrepared } from '../db/prepared'
import { appRoleUrl, integrationTestsEnabled, SKIP_REASON, startTestApp, TEST_DATABASE_URL, type TestApp } from './harness'

/**
 * What keeping statements prepared must not cost: a server left unable to run
 * them after a deploy changed a type under it, a connection the driver loses
 * track of, or a pool that prepares outside a transaction. On connections of its
 * own as the app's role, against tables in a schema of its own.
 */
describe('statements kept prepared', { skip: integrationTestsEnabled ? false : SKIP_REASON }, () => {
  let harness!: TestApp
  let owner!: Sql

  before(async () => {
    harness = await startTestApp()
    owner = postgres(TEST_DATABASE_URL!, { max: 1, onnotice: () => {} })
    await owner.unsafe(`
      drop schema if exists prepared_probe cascade;
      create schema prepared_probe;
      create type prepared_probe.kind as enum ('credit_bundle', 'unlimited', 'trial');
      create table prepared_probe.packages (id int primary key, kind prepared_probe.kind not null);
      insert into prepared_probe.packages values (1, 'unlimited');
      create function prepared_probe.fails(boolean) returns int language plpgsql as $$
        begin
          if $1 then raise exception 'cache lookup failed for type 1' using errcode = 'XX000'; end if;
          return 1;
        end $$;
      grant usage on schema prepared_probe to booking_app;
      grant select on all tables in schema prepared_probe to booking_app;
      grant execute on all functions in schema prepared_probe to booking_app;
    `)
  })

  after(async () => {
    if (owner) {
      await owner.unsafe('drop schema if exists prepared_probe cascade')
      await owner.end()
    }
    await harness?.close()
  })

  /** A pool as `db/index.ts` makes it, of `max` connections. */
  const withPool = async (max: number, fn: (pool: Sql) => Promise<void>) => {
    const pool = keepPrepared(
      postgres(appRoleUrl(TEST_DATABASE_URL!), {
        max,
        onnotice: () => {},
        connection: { application_name: 'prepared-probe' },
      }),
    )
    try {
      await fn(pool)
    } finally {
      await pool.end({ timeout: 5 })
    }
  }
  const outcome = (run: Promise<unknown>) => run.then(() => 'ok', (err: Error) => err.message)

  /** What migration 0152 does to retire an enum value, while the old build serves. */
  const retireAValue = () =>
    owner.begin(async tx => {
      await tx.unsafe('alter table prepared_probe.packages alter column kind set data type text')
      await tx.unsafe('drop type prepared_probe.kind')
      await tx.unsafe(`create type prepared_probe.kind as enum ('credit_bundle', 'unlimited')`)
      await tx.unsafe(
        'alter table prepared_probe.packages alter column kind set data type prepared_probe.kind using kind::prepared_probe.kind',
      )
    })

  for (const [what, statement, params] of [
    ['returns', (i: number) => `select id, kind, ${i} as n from prepared_probe.packages where id = $1`, [1]],
    ['compares with', (i: number) => `select id, ${i} as n from prepared_probe.packages where kind = $1`, ['unlimited']],
  ] as const) {
    test(`TEN-157 a migration that remakes an enum fails at most the request that first ${what} it, on every connection and every statement`, async () => {
      await withPool(3, async pool => {
        // Both at once, so more than one connection has every statement prepared.
        const readAll = () =>
          pool.begin(async tx => {
            await tx.unsafe('select pg_sleep(0.05)')
            for (let i = 0; i < 6; i++) assert.equal((await tx.unsafe(statement(i), [...params])).length, 1)
          })
        for (let round = 0; round < 3; round++) await Promise.all([readAll(), readAll(), readAll()])

        await retireAValue()

        const first = await outcome(readAll())
        const later = []
        for (let round = 0; round < 3; round++) later.push(...(await Promise.all([1, 2, 3].map(() => outcome(readAll())))))
        assert.deepEqual([...new Set(later)], ['ok'], `after the first answered: ${first}`)
      })
    })
  }

  test('TEN-157 an error that only looks like a changed type does not have every statement prepared again and again', async () => {
    await withPool(1, async pool => {
      const healthy = 'select id from prepared_probe.packages where id = $1'
      const flaky = (fail: boolean) => outcome(pool.begin(tx => tx.unsafe('select prepared_probe.fails($1)', [fail])))
      const versions = async () => {
        const [row] = await pool`select count(*)::int as n from pg_prepared_statements where statement like ${`${healthy}%`}`
        return row!.n as number
      }
      const read = () => pool.begin(tx => tx.unsafe(healthy, [1]))

      // It answered once, then fails every time: that is taken for a change once, not each time.
      assert.equal(await flaky(false), 'ok')
      await read()
      for (let i = 0; i < 15; i++) {
        assert.match(await flaky(true), /cache lookup failed/)
        await read()
      }
      assert.ok((await versions()) <= 2, `${await versions()} copies of one statement`)

      // Failing every other time, it runs out of new starts, and the pool still answers.
      for (let i = 0; i < 60; i++) {
        await flaky(i % 2 === 1)
        await read()
      }
      assert.ok((await versions()) <= 21, `${await versions()} copies of one statement`)
    })
  })

  test('TEN-158 a statement is prepared inside a transaction, a Tenant context included, and never on the bare pool', async () => {
    await withPool(1, async pool => {
      await pool.unsafe('select $1::int as outside', [1])
      await pool.begin(async tx => {
        await tx.unsafe('select $1::int as inside', [1])
        await tx.savepoint(sp => sp.unsafe('select $1::int as nested', [1]))
      })
      await pool.unsafe('select $1::int as outside', [2])
      const kept = await pool`select statement from pg_prepared_statements where statement like 'select $1::int as %'`
      assert.deepEqual(kept.map(r => r.statement as string).sort(), ['select $1::int as inside', 'select $1::int as nested'])
    })

    const { db, withTenant } = await import('../db')
    const kept = await withTenant(harness.tenants.one.id, async () => {
      await db.execute(sql`select ${1}::int as tenant_probe`)
      return db.execute<{ n: number }>(
        sql`select count(*)::int as n from pg_prepared_statements where statement = 'select $1::int as tenant_probe'`,
      )
    })
    assert.equal(kept[0]!.n, 1)
  })

  test('TEN-158 a transaction opened behind a queue of bare reads keeps its connection, and hands it back', async () => {
    await withPool(2, async pool => {
      const read = (on: Sql | TransactionSql) => on.unsafe('select pg_sleep($1::float8), $2::int as n', [0.001, 1])
      for (let round = 0; round < 2; round++) await Promise.all([read(pool), read(pool)])
      // The driver sends up to a hundred at once per connection; a transaction must open right at that edge.
      for (let waiting = 192; waiting <= 206; waiting++) {
        // `execute`, or the driver sends nothing until the read is awaited.
        const queue = Array.from({ length: waiting }, () => read(pool).execute())
        await pool.begin(async tx => void (await read(tx)))
        await Promise.all(queue)
        const stuck = await owner`
          select count(*)::int as n from pg_stat_activity
          where datname = current_database() and state like 'idle in transaction%' and application_name = 'prepared-probe'
        `
        assert.equal(stuck[0]!.n, 0, `with ${waiting} waiting, a connection was left in a transaction`)
      }
    })
  })
})
