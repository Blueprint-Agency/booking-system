import type { Sql, TransactionSql } from 'postgres'

/**
 * A statement whose text depends on how many values it was given: a list of ids
 * longer than a handful, or an insert of several rows. Every length is another
 * text, so keeping each one prepared would never stop growing. A short list
 * (`state in ($2, $3)`) has few lengths and is kept.
 */
const VARIES_IN_LENGTH = /\bin \((?:\$\d+, ){4}|\), \(/

export const isWorthPreparing = (text: string): boolean => !VARIES_IN_LENGTH.test(text)

/**
 * Postgres saying a prepared statement was made for a type that has since
 * changed. It never says so of a statement it is parsing for the first time.
 */
function madeForAnotherType(err: unknown): boolean {
  const { code, message = '' } = err as { code?: string; message?: string }
  return (
    (code === '0A000' && message === 'cached plan must not change result type') ||
    (code === 'XX000' && message.startsWith('cache lookup failed for type '))
  )
}

/**
 * Which set of prepared statements a pool is on. A deploy migrates while
 * the old build is still serving (db/migrations/README.md), and a migration that
 * remakes a type leaves every connection holding statements made for the old
 * one: each fails, on each connection, until the connection is replaced. So the
 * first to fail starts a new set. The set's number is written into the text,
 * which makes every statement a new one to the driver and to Postgres alike.
 */
type StatementSet = {
  number: number
  /** What has answered in this set. Only a statement that worked can have gone stale. */
  answered: Set<string>
}
export const statementSet = (): StatementSet => ({ number: 0, answered: new Set() })
/** Past this many sets something else is wrong, and nothing is prepared any more. */
const MOST_SETS = 20

/** One transaction's handle, or a savepoint's. */
function preparing(sql: TransactionSql, set: StatementSet): TransactionSql {
  const { unsafe, savepoint } = sql
  sql.unsafe = ((text, params, options) => {
    if (!params?.length || set.number > MOST_SETS || !isWorthPreparing(text)) return unsafe(text, params, options)
    const sentIn = set.number
    const query = unsafe(sentIn === 0 ? text : `${text} /* ${sentIn} */`, params, { prepare: true, ...options })
    query.then(
      () => {
        if (sentIn === set.number) set.answered.add(text)
      },
      err => {
        if (sentIn !== set.number || !set.answered.has(text) || !madeForAnotherType(err)) return
        set.number++
        set.answered.clear()
      },
    )
    return query
  }) as TransactionSql['unsafe']
  sql.savepoint = ((...args: unknown[]) => {
    const work = args.pop() as (handle: TransactionSql) => unknown
    const open = savepoint as (...args: unknown[]) => unknown
    return open(...args, (handle: TransactionSql) => work(preparing(handle, set)))
  }) as TransactionSql['savepoint']
  return sql
}

/**
 * Keep the statements Drizzle sends inside a transaction prepared on the
 * connection that ran them.
 *
 * Drizzle runs everything through the driver's `unsafe`, which by default
 * prepares nothing: each query goes to Postgres to learn its parameter types,
 * waits for the answer, and only then runs, parsed and planned from nothing
 * every time. Prepared, a repeat is one round trip instead of two and skips the
 * parsing, and queries started together in one transaction (`Promise.all`) are
 * sent together instead of one after another.
 *
 * Inside a transaction only, which every studio request is. On the bare pool the
 * driver has two faults that preparing brings out: a transaction that opens as
 * the hundredth thing waiting on a connection is not given it, and is left open
 * there; and a statement it runs again by itself has its parameters written
 * twice, so `true` is stored as `false`. A transaction holds its connection
 * alone, and a statement that failed in one is never run again.
 *
 * A statement belongs to its connection, never to a Tenant: Row-Level Security
 * reads `app.tenant_id` each time the statement runs, not when it was prepared
 * (`src/test/rls.test.ts`). What a connection had prepared goes with it when it
 * closes (`MAX_LIFETIME_S`, ./index.ts).
 *
 * Connections to one database share a `set`, so that the first statement found
 * to be stale on one of them starts a new set for all.
 */
export function keepPrepared(sql: Sql, set: StatementSet = statementSet()): Sql {
  const begin = sql.begin as unknown as (...args: unknown[]) => unknown
  sql.begin = ((...args: unknown[]) => {
    const work = args.pop() as (handle: TransactionSql) => unknown
    return begin(...args, (handle: TransactionSql) => work(preparing(handle, set)))
  }) as unknown as Sql['begin']
  return sql
}
