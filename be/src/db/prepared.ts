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
 * Keep the statements Drizzle sends prepared on the connection that ran them.
 *
 * Drizzle runs everything through the driver's `unsafe`, which by default
 * prepares nothing: each query goes to Postgres to learn its parameter types,
 * waits for the answer, and only then runs, parsed and planned from nothing
 * every time. Prepared, a repeat is one round trip instead of two and skips the
 * parsing, and queries started together in one transaction (`Promise.all`) are
 * sent together instead of one after another.
 *
 * A statement belongs to its connection, never to a Tenant: Row-Level Security
 * reads `app.tenant_id` each time the statement runs, not when it was prepared
 * (`src/test/rls.test.ts`). The driver replaces a connection after an hour at
 * most, and what it had prepared goes with it.
 */
export function keepPrepared<S extends Sql | TransactionSql>(sql: S): S {
  const { unsafe } = sql
  sql.unsafe = ((text, params, options) =>
    unsafe(text, params, { prepare: isWorthPreparing(text), ...options })) as S['unsafe']

  // A transaction and a savepoint each hand their work a handle of their own.
  const inside = (scoped: 'begin' | 'savepoint') => {
    const open = (sql as unknown as Record<string, ((...args: unknown[]) => unknown) | undefined>)[scoped]
    if (!open) return
    Object.assign(sql, {
      [scoped]: (...args: unknown[]) => {
        const work = args.pop() as (handle: TransactionSql) => unknown
        return open(...args, (handle: TransactionSql) => work(keepPrepared(handle)))
      },
    })
  }
  inside('begin')
  inside('savepoint')
  return sql
}
