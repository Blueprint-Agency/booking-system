import { sql, type AnyColumn, type SQL } from 'drizzle-orm'

/**
 * `column` is one of `values`, sent as one array.
 *
 * The same rows as `inArray`, for a list as long as a page's rows. `inArray`
 * writes one parameter per value, so a schedule of five hundred classes builds
 * a five-hundred-parameter statement, and a new one for every length. This is
 * one statement whatever the length, which is what lets the connection keep it
 * prepared (`./prepared.ts`). An empty list matches nothing.
 */
export const anyOf = (column: AnyColumn, values: readonly string[]): SQL =>
  sql`${column} = any(${sql.param([...values])})`
