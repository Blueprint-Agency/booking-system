import { stdSerializers } from 'pino'

/**
 * An error as a log line may hold it.
 *
 * Logs are kept longer, and read by more people, than the rows they are about,
 * so a line says what failed and never whose data it failed on. A database
 * error is written with its SQL text, code, constraint, table, column and stack
 * frames. Its parameters are not, nor the row values Postgres quotes back in its
 * detail. An email address in any error's message is masked.
 */

const isError = (value: unknown): value is Error =>
  typeof value === 'object' && value !== null && typeof (value as Error).message === 'string'

const EMAIL = /[^\s"'<>(),;:=[\]]+@[^\s"'<>(),;:=[\]]+\.[a-z0-9-]{2,}/gi

export const withoutAddresses = (text: string): string => text.replace(EMAIL, '[email]')

/**
 * An error's message when that is all there is of it: no addresses, and neither
 * the parameters Drizzle lists after a failed query nor the value Postgres quotes.
 */
export const withoutValues = (message: string): string =>
  withoutAddresses(message.replace(/\nparams: .*$/s, '').replace(/: ".*"$/s, ''))

/** Drizzle's wrapper around a failed query: its message is the SQL, then the parameters. */
const isQueryError = (err: Error): err is Error & { query: string } => {
  const { query, params } = err as { query?: unknown; params?: unknown }
  return typeof query === 'string' && Array.isArray(params)
}

/** The driver's report of what Postgres said. */
const isPostgresError = (err: Error): boolean => err.name === 'PostgresError'

/** What Postgres's report holds that names no row. */
const POSTGRES_FIELDS = [
  'name',
  'severity',
  'code',
  'position',
  'schema_name',
  'table_name',
  'column_name',
  'data_type_name',
  'constraint_name',
  'routine',
] as const

function safeMessage(err: Error): string {
  if (isQueryError(err)) return `Failed query: ${err.query}`
  // `invalid input syntax for type uuid: "…"` quotes the value it was given.
  if (isPostgresError(err)) return err.message.replace(/: ".*"$/s, '')
  return withoutAddresses(err.message)
}

/** The stack with its message replaced. One that does not hold its message as it stands gives up its frames. */
function safeStack(err: Error, message: string): string | undefined {
  if (!err.stack || err.message === message) return err.stack
  const at = err.message ? err.stack.indexOf(err.message) : -1
  if (at === -1) return `${err.name}: ${message}`
  return err.stack.slice(0, at) + message + err.stack.slice(at + err.message.length)
}

function safe(err: Error, seen: Map<Error, Error>): Error {
  const known = seen.get(err)
  if (known) return known

  // The same prototype, so the line still names the error's own class.
  const copy = Object.create(Object.getPrototypeOf(err) as object) as Error & Record<string, unknown>
  seen.set(err, copy)
  const put = (key: string, value: unknown) =>
    Object.defineProperty(copy, key, { value, enumerable: true, configurable: true, writable: true })

  const message = safeMessage(err)
  put('message', message)
  put('stack', safeStack(err, message))

  const fields = err as unknown as Record<string, unknown>
  const keys = isPostgresError(err)
    ? POSTGRES_FIELDS.filter(key => fields[key] !== undefined)
    : Object.keys(err).filter(key => !(isQueryError(err) && key === 'params'))
  for (const key of keys) {
    if (key === 'message' || key === 'stack') continue
    const value = fields[key]
    put(
      key,
      isError(value) ? safe(value, seen) : Array.isArray(value) ? value.map(v => (isError(v) ? safe(v, seen) : v)) : value,
    )
  }
  // `cause` given to `new Error` is not enumerable, so the loop above misses it.
  if (isError(err.cause)) put('cause', safe(err.cause, seen))
  // Pino writes a cause's message and stack and no more, and the wrapper says
  // nothing of what Postgres answered: its code and constraint go beside the query.
  if (isQueryError(err) && isError(err.cause) && isPostgresError(err.cause)) {
    const answered = err.cause as unknown as Record<string, unknown>
    for (const key of POSTGRES_FIELDS) if (key !== 'name' && answered[key] !== undefined) put(key, answered[key])
  }
  return copy
}

/** Pino's `err` serializer: its own, given an error with nobody's data in it. */
export function serializeError(err: unknown): unknown {
  return isError(err) ? stdSerializers.err(safe(err, new Map())) : err
}

/** A field that says who a message was for: kept, unless it is an email address. */
export function maskAddress(value: unknown): unknown {
  return typeof value === 'string' ? withoutAddresses(value) : value
}
