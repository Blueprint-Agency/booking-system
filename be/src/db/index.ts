import './url'
import { AsyncLocalStorage } from 'node:async_hooks'
import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { sql } from 'drizzle-orm'
import postgres, { type Sql, type TransactionSql } from 'postgres'
import * as schema from './schema'
import { keepPrepared, statementSet } from './prepared'
import { isRetryableAbort } from './retryable-abort'
import { logger, reportError } from '../shared/logger'

/**
 * The app connects as `booking_app`, NOT as the owner in `DATABASE_URL`.
 *
 * Migrations and seeds still run as the owner (src/db/migrate.ts), because they
 * have to create tables and write across tenants. Everything the server does at
 * runtime goes through this pool, and the difference is the entire reason the
 * Row-Level Security policies in migration 0033 are enforceable: the owner —
 * and any superuser — bypasses them.
 *
 * Required, with no fall back to `DATABASE_URL`. A fallback is exactly the bug
 * this guards against: the app would keep working, every test would pass, and
 * isolation would be nothing but a comment.
 */
const url = process.env.DATABASE_APP_URL
// Invariant: boot-time configuration — the process does not start without it.
if (!url) throw new Error('DATABASE_APP_URL is required')

/**
 * How many transactions this process may have open. A request holds one from
 * start to finish, its call to the payment provider included, so this is how
 * many are served at once; the rest wait their turn.
 */
const POOL_SIZE = 20

/**
 * Connections for statements outside any transaction: the health check, a slug
 * lookup, the jobs' list of studios. Short, and they queue among themselves, so
 * a pool full of requests never holds them up. A deploy's smoke container has
 * both pools again beside the live server's, and all of it must fit in
 * Postgres's default of 100 connections.
 */
const BARE_POOL_SIZE = 4

/**
 * A connection is replaced after a day, and closed after 15 minutes unused.
 *
 * A new one is expensive: its first request reads Postgres's catalogue and
 * plans every statement from nothing, two to ten times the wait of the same
 * request on one that has seen it. The driver's default replaces each after 30
 * to 60 minutes, so at a studio's pace most requests met a new one. Unused ones
 * are closed because what makes one fast is memory: about 40 MB once it has
 * seen every page. One busy minute can leave 16 that warm, over half of what
 * the database's container may use, so they are not kept for long after it.
 */
const MAX_LIFETIME_S = 24 * 60 * 60
const IDLE_TIMEOUT_S = 15 * 60

/**
 * How long a connection may sit in an open transaction with nothing to do
 * before Postgres ends it and takes back its locks. A backstop: the longest
 * wait inside one is a call to a payment provider, 8 seconds a try and three
 * tries at most (lib/outbound.ts), and an import works through its transaction
 * without a pause.
 */
export const IDLE_IN_TRANSACTION_MS = 5 * 60_000

const SESSION_SETTINGS = {
  idle_in_transaction_session_timeout: IDLE_IN_TRANSACTION_MS,
  // Compiling a plan to machine code pays off over seconds, and no query here
  // runs that long: it only ever added its 50 ms or more to the plans Postgres
  // guessed would be expensive. It costs memory too: about 9 MB a connection.
  jit: 'off',
}

const bareClient = postgres(url, { max: BARE_POOL_SIZE, connection: SESSION_SETTINGS })
const barePool = drizzle(bareClient, { schema })

const statements = statementSet()
const connections = Array.from({ length: POOL_SIZE }, () => {
  const client = postgres(url, {
    max: 1,
    max_lifetime: MAX_LIFETIME_S,
    idle_timeout: IDLE_TIMEOUT_S,
    connection: SESSION_SETTINGS,
  })
  return { client, db: drizzle(keepPrepared(endedWithItsConnection(client), statements), { schema }) }
})
type Connection = (typeof connections)[number]

/** The connections nobody holds, the one given back last at the end. */
const free = [...connections].reverse()
/** Whoever is waiting for one, first come first served. */
const waiting: Array<(connection: Connection) => void> = []

/**
 * A transaction on the free connection that was used last.
 *
 * The driver's own pool hands its connections out in turn, so a quiet studio's
 * requests were spread over ten of them and each page was new to every one. The
 * last one used has seen the most, and the rest are left to be closed.
 */
const openTransaction = (async (...args: Parameters<Db['transaction']>) => {
  const connection = free.pop() ?? (await new Promise<Connection>(resolve => waiting.push(resolve)))
  try {
    return await connection.db.transaction(...args)
  } finally {
    const next = waiting.shift()
    if (next) next(connection)
    else free.push(connection)
  }
}) as Db['transaction']

/**
 * A transaction whose connection is lost is over, and so is everything its
 * code still does with it.
 *
 * The driver fails the transaction at once, but the code inside it runs on, and
 * the driver would send that code's next statement, and in the end its COMMIT
 * or ROLLBACK, down the same connection once it is reopened: by then another
 * transaction's, perhaps another studio's. So once the transaction has failed,
 * its handle refuses statements, and its code never reports back to the driver.
 */
function endedWithItsConnection(sql: Sql): Sql {
  type Work = (handle: TransactionSql) => unknown
  type Opens = (...args: unknown[]) => Promise<unknown>
  type State = { over: boolean }
  const begin = sql.begin as unknown as Opens
  const never = () => new Promise<never>(() => {})

  /** `work`, whose outcome reaches the driver only while the transaction is still its own. */
  const inside = (work: Work, state: State) => async (handle: TransactionSql) => {
    try {
      const result = await work(guarded(handle, state))
      return state.over ? await never() : result
    } catch (err) {
      if (state.over) return never()
      throw err
    }
  }

  const guarded = (handle: TransactionSql, state: State): TransactionSql => {
    const { unsafe } = handle
    const savepoint = handle.savepoint as unknown as Opens
    const refuseWhenOver = () => {
      // Invariant: only code left running after its transaction failed gets here.
      if (state.over) throw new Error('this transaction has already ended')
    }
    handle.unsafe = ((...args: Parameters<typeof unsafe>) => {
      refuseWhenOver()
      return unsafe(...args)
    }) as typeof unsafe
    handle.savepoint = (async (...args: unknown[]) => {
      refuseWhenOver()
      const work = inside(args.pop() as Work, state)
      return savepoint(...args, work)
    }) as unknown as TransactionSql['savepoint']
    return handle
  }

  sql.begin = (async (...args: unknown[]) => {
    const state = { over: false }
    const work = inside(args.pop() as Work, state)
    try {
      return await begin(...args, work)
    } catch (err) {
      state.over = true
      throw err
    }
  }) as unknown as Sql['begin']
  return sql
}

/**
 * Why the server must not run as the role it connected as, or null when it may.
 *
 * Row-Level Security does not apply to a superuser, to a role with BYPASSRLS,
 * or to a table's owner (or a member of the owner's role) unless the table is
 * forced. Every query would still succeed, so nothing else would say so.
 */
export async function appRoleProblem(sql: Sql = bareClient): Promise<string | null> {
  const [role] = await sql<{ name: string; superuser: boolean; bypasses: boolean; owns: string | null }[]>`
    select r.rolname as name, r.rolsuper as superuser, r.rolbypassrls as bypasses,
           (select min(c.relname) from pg_class c
             where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p')
               and pg_has_role(r.oid, c.relowner, 'USAGE')) as owns
      from pg_roles r where r.rolname = current_user`
  const wrong = role?.superuser
    ? 'is a superuser'
    : role?.bypasses
      ? 'has BYPASSRLS'
      : role?.owns
        ? `owns tables (${role.owns})`
        : null
  if (!role || !wrong) return null
  return (
    `the server is connected to Postgres as ${role.name}, which ${wrong}: Row-Level Security would not apply to it. ` +
    'DATABASE_APP_URL must name the booking_app role that `npm run db:migrate` provisions (src/db/roles.ts).'
  )
}

type Db = PostgresJsDatabase<typeof schema>
/** Work to run once the transaction a scope opened has committed. */
type AfterCommitWork = () => Promise<unknown> | unknown
type TenantScope = {
  tenantId: string
  tx: Db
  afterCommit: AfterCommitWork[]
  /** Shared by a scope and its savepoints: no longer open once the transaction has ended. */
  transaction: { open: boolean }
}

const scope = new AsyncLocalStorage<TenantScope>()

/**
 * Run `fn` with a Tenant context the database can see.
 *
 * Opens one transaction, writes `app.tenant_id` into it, and makes that
 * transaction the `db` every query inside `fn` reaches. The policies in 0033
 * read the setting back, so a query that forgets its `WHERE tenant_id = ?`
 * returns this tenant's rows rather than everybody's.
 *
 * **Transaction-local, via the third argument to `set_config`.** Session scope
 * would survive the connection's return to the pool and be inherited by whoever
 * picked it up next — which on a busy server means one studio's request reading
 * another studio's data, the precise failure the policies exist to prevent.
 * `src/test/rls.test.ts` pins that down.
 *
 * **Inside an open context for the same Tenant, it is a savepoint of that one**,
 * on the connection already held. A second connection would be one the caller
 * waits for while keeping its own: with every connection held that way, none is
 * ever given back and the whole API stops. `fn` failing takes back what `fn`
 * wrote and nothing else, and its `afterCommit` work waits for the outermost
 * commit. A context for another Tenant, or on an isolation level of its own,
 * cannot be a savepoint, so asking for one there throws. Await it where it is
 * opened: a savepoint left running beside the code around it takes that code's
 * writes back with its own. Work that must run beside it goes through
 * `outsideTenant`.
 *
 * The cost is that a request holds a pooled connection for its whole life,
 * including any Stripe or mail call inside it. That is the price of a database
 * that can refuse a cross-tenant read; if it starts to bite, the fix is to move
 * the external call out of the request path, not to widen the context. Mail
 * already is: it goes through `afterCommit`, which runs once this transaction
 * has committed.
 */
export async function withTenant<T>(
  tenantId: string,
  fn: () => Promise<T>,
  options: { isolation?: 'repeatable read' } = {},
): Promise<T> {
  const outer = scope.getStore()
  // Work left running after its context ended still carries that context's
  // store. Its transaction is gone, so the work opens one of its own.
  if (outer?.transaction.open) {
    // Invariant: code acting for one studio never opens another's context.
    if (outer.tenantId !== tenantId) throw new Error('withTenant called inside another Tenant context')
    // Invariant: Postgres takes an isolation level only before a transaction's first query.
    if (options.isolation) throw new Error('withTenant cannot set the isolation level of an open context')
    return savepoint(outer)(() => fn())
  }

  const work: AfterCommitWork[] = []
  const transaction = { open: true }
  const result = await openTransaction(async tx => {
    // Before anything else, because Postgres refuses SET TRANSACTION once the
    // transaction has run a query — and `set_config` below is a query.
    //
    // The default is READ COMMITTED, where every statement takes its own
    // snapshot. That is right for a request, which reads a little and writes a
    // little, and wrong for anything that reads many tables and expects them to
    // agree: a row inserted between two of the reads is in one and not the
    // other. `exportTenant` is that case, and a studio archive whose bookings
    // reference a member the archive does not contain only fails on the day it
    // is restored.
    if (options.isolation === 'repeatable read') {
      await tx.execute(sql`set transaction isolation level repeatable read`)
    }
    await tx.execute(sql`select set_config('app.tenant_id', ${tenantId}, true)`)
    try {
      return await scope.run({ tenantId, tx: tx as unknown as Db, afterCommit: work, transaction }, fn)
    } finally {
      transaction.open = false
    }
  })
  // Committed. A transaction that threw never reaches here, so its work is
  // dropped with it.
  await runAfterCommit(tenantId, work)
  return result
}

/**
 * Run `fn` as if no Tenant context were open, so a `withTenant` inside it takes
 * a connection of its own and commits at once, whatever the transaction around
 * it goes on to do.
 *
 * For background work started inside a context that nobody in it waits for: an
 * import's progress, which the page must read before the import commits. Never
 * for work the open context awaits. That would hold one connection while
 * waiting for another, which is how the pool runs dry for good.
 */
export function outsideTenant<T>(fn: () => T): T {
  return scope.exit(fn)
}

/**
 * Run `work` once the transaction this code runs in has committed: an email
 * announcing a booking, never anything the write itself depends on.
 *
 * A studio request is ONE transaction (middleware/tenant.ts opens it), so a
 * service's own `db.transaction` is only a savepoint inside it. Work done when
 * that savepoint returns still happens before COMMIT: it holds the request's
 * row locks across a mail provider's call, and a database error on its path
 * aborts the request's transaction under a write the route already answered.
 * Registered here, it waits for the outermost `withTenant` — the request's, a
 * scheduled job's per-Tenant step, a webhook delivery's — to commit.
 *
 * - Dropped if that transaction rolls back, or if the savepoint (`db.transaction`)
 *   it was registered in does.
 * - Run in the order registered, each in a Tenant context and transaction of its
 *   own, so it reads and writes as the code that registered it could, and one
 *   piece's database error cannot undo another's.
 * - A failure is reported and goes no further: the write is committed, and the
 *   caller's result — a request's response — is already decided.
 *
 * The outermost `withTenant` awaits the work before it returns, so a request
 * answers once its emails are handed over — after the transaction, not inside it.
 *
 * Outside any Tenant context there is no transaction to wait for, and that is
 * a wiring bug, so it throws.
 */
export function afterCommit(work: AfterCommitWork): void {
  const store = scope.getStore()
  // Invariant: only code running inside `withTenant` registers after-commit work.
  if (!store) throw new Error('afterCommit called outside a Tenant context')
  store.afterCommit.push(work)
}

async function runAfterCommit(tenantId: string, work: readonly AfterCommitWork[]): Promise<void> {
  for (const run of work) {
    try {
      await withTenant(tenantId, async () => {
        await run()
      })
    } catch (err) {
      reportError(err, 'after-commit work failed', { scope: 'after-commit', tenantId })
    }
  }
}

/** The Tenant whose context is currently open, or null outside `withTenant`. */
export function currentTenantId(): string | null {
  return scope.getStore()?.tenantId ?? null
}

/**
 * The database handle every service imports.
 *
 * Inside `withTenant` it *is* that transaction, so services keep writing plain
 * `db.select(...)` and get the Tenant context for free — there is no second
 * handle to remember to use, and therefore no way to forget it. Outside one it
 * is the bare pool, which reaches only the two tables RLS does not cover —
 * `tenants` and `tenant_settings`, read during slug resolution before any tenant
 * is known — and returns nothing anywhere else.
 */
export const db: Db = new Proxy({} as Db, {
  get(_target, property, _receiver) {
    const store = scope.getStore()
    // A savepoint that rolls back takes the after-commit work registered
    // inside it along (see `afterCommit`).
    if (property === 'transaction') return store ? savepoint(store) : openTransaction
    const active: any = store?.tx ?? barePool
    const value = Reflect.get(active, property, active)
    return typeof value === 'function' ? value.bind(active) : value
  },
})

const RETRY_ATTEMPTS = 4
const retrying = new AsyncLocalStorage<true>()

/**
 * The paths that run again when Postgres aborts them, by the short fixed name
 * their retry warning carries, so the logs say which of them deadlock. One name
 * per path, and never member data in it.
 */
export type RetriedOperation =
  | 'booking cancel'
  | 'booking status change'
  | 'booking package change'
  | 'whole-class cancel'
  | 'Package rule change'
  | 'Complimentary Remove'
  | 'Refund unwind'
  | 'PT request cancel'
  | 'manual-session member removal'

/**
 * `db.transaction(fn)`, run again from the start when Postgres aborts it to
 * break a deadlock or a serialization conflict (`isRetryableAbort`): up to
 * four attempts, a short random pause between them. Once they run out, the
 * last attempt's error is thrown, as `db.transaction` would have thrown it.
 * Each retry is logged with `operation`, the fixed name of the path that ran
 * again.
 *
 * Inside a Tenant context this is a savepoint of the outer transaction. Rolling
 * back to it lets go of every lock the attempt took, so the transaction it
 * deadlocked with can finish, and drops the after-commit work the attempt
 * registered, so an aborted attempt mails nobody.
 *
 * `fn` must not reach outside the database (a payment provider, storage, mail)
 * except through `afterCommit`: a retry runs it again.
 *
 * Only the outermost of nested calls retries. An inner one is a plain
 * savepoint, and its abort reaches the outer one, which starts over: the inner
 * attempt alone could not go through while the outer one keeps the locks it
 * took before it.
 */
export function retryingTransaction<T>(operation: RetriedOperation, fn: (tx: Tx) => Promise<T>): Promise<T> {
  if (retrying.getStore()) return db.transaction(fn)
  return retrying.run(true, async () => {
    for (let attempt = 1; ; attempt++) {
      try {
        return await db.transaction(fn)
      } catch (err) {
        if (attempt >= RETRY_ATTEMPTS || !isRetryableAbort(err)) throw err
        logger.warn(
          { scope: 'db', operation, attempt, tenantId: currentTenantId() },
          'transaction aborted by Postgres; retrying',
        )
        await new Promise(resolve => setTimeout(resolve, 10 + Math.random() * 40 * attempt))
      }
    }
  })
}

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0]

/**
 * `db.transaction` inside a Tenant context: a savepoint whose rollback drops
 * its after-commit work, and whose body runs with the shared `db` pointed at
 * the savepoint.
 *
 * The second half matters to the driver's error bookkeeping, not to what
 * Postgres does: a statement already runs within the innermost open savepoint
 * whichever handle sent it, but postgres.js records a failed statement on the
 * scope of the handle that sent it and rethrows it when that scope ends. A
 * helper deep inside a retried body that sent its statement on the request's
 * handle would therefore fail the whole request after the retry succeeded.
 * Pointing `db` at the savepoint keeps a failure with the savepoint
 * that rolls it back. The after-commit list stays the request's one list.
 */
function savepoint(store: TenantScope): Db['transaction'] {
  return (async (fn: Parameters<Db['transaction']>[0], config?: Parameters<Db['transaction']>[1]) => {
    const mark = store.afterCommit.length
    try {
      return await store.tx.transaction(
        (inner: any) => scope.run({ ...store, tx: inner as Db }, () => fn(inner)),
        config,
      )
    } catch (err) {
      store.afterCommit.length = mark
      throw err
    }
  }) as Db['transaction']
}

/** Close every Postgres connection — called during graceful shutdown. */
export const closeDb = async (): Promise<void> => {
  await Promise.all([bareClient, ...connections.map(c => c.client)].map(client => client.end({ timeout: 5 })))
}
