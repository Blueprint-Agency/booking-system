import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { DrizzleQueryError } from 'drizzle-orm/errors'
import postgres from 'postgres'
import { serializeError } from './log-error'

const SECRET = 'mia@private.test'
const QUERY = 'insert into "clients" ("email", "phone") values ($1, $2)'

/** What Postgres reports for a duplicate, as the driver builds it: the detail quotes the row. */
function duplicate(): Error {
  const PostgresError = (postgres as unknown as { PostgresError: new (fields: Record<string, unknown>) => Error }).PostgresError
  return new PostgresError({
    message: 'duplicate key value violates unique constraint "clients_tenant_email_unique"',
    severity: 'ERROR',
    code: '23505',
    detail: `Key (email)=(${SECRET}) already exists.`,
    where: `COPY clients, line 1: "${SECRET}"`,
    constraint_name: 'clients_tenant_email_unique',
    table_name: 'clients',
    query: QUERY,
    parameters: [SECRET],
  })
}

const failedQuery = (cause: Error = duplicate()) => new DrizzleQueryError(QUERY, [SECRET, '+6591234567'], cause)

type Line = Record<string, unknown> & { message: string; stack: string }
const line = (err: unknown) => JSON.parse(JSON.stringify(serializeError(err))) as Line

describe('a database error on a log line', () => {
  test('carries its SQL, code, constraint and stack, and none of the values', () => {
    const written = line(failedQuery())
    const text = JSON.stringify(written)
    assert.ok(!text.includes(SECRET), text)
    assert.ok(!text.includes('6591234567'), text)
    assert.ok(written.message.includes(QUERY))
    assert.match(written.message, /duplicate key value violates unique constraint/)
    assert.match(written.stack, /\n\s+at .*log-error\.test/)
    assert.equal(written.query, QUERY)
  })

  test('says the same when the error is wrapped, or logged by itself', () => {
    const wrapped = line(new Error('could not register', { cause: failedQuery() }))
    assert.ok(!JSON.stringify(wrapped).includes(SECRET))
    assert.match(wrapped.message, /^could not register: Failed query: insert/)

    const alone = line(duplicate())
    assert.ok(!JSON.stringify(alone).includes(SECRET), JSON.stringify(alone))
    assert.equal(alone.code, '23505')
    assert.equal(alone.constraint_name, 'clients_tenant_email_unique')
    assert.equal(alone.table_name, 'clients')
  })

  test('keeps the cause’s code beside the query', () => {
    assert.match(line(failedQuery()).stack, /caused by: PostgresError/)
    assert.equal(line(failedQuery()).code, '23505')
  })

  test('a value that spans lines, or looks like a stack frame, is left out too', () => {
    const err = new DrizzleQueryError(QUERY, ['first line\n    at secretPlace (diary.ts:1:1)'], duplicate())
    assert.ok(!JSON.stringify(line(err)).includes('secretPlace'))
  })

  test('a value Postgres quotes in its message is left out', () => {
    const err = duplicate()
    err.message = 'invalid input syntax for type uuid: "not-a-uuid"'
    assert.equal(line(err).message, 'invalid input syntax for type uuid')
  })
})

describe('any other error on a log line', () => {
  test('is written as it was, class, fields and stack', () => {
    class VendorError extends Error {
      statusCode = 402
    }
    const written = line(new VendorError('card declined'))
    assert.equal(written.type, 'VendorError')
    assert.equal(written.message, 'card declined')
    assert.equal(written.statusCode, 402)
    assert.match(written.stack, /VendorError|card declined/)
  })

  test('names nobody’s email address', () => {
    const written = line(new Error(`Invalid \`to\` field: ${SECRET} is not deliverable`))
    assert.ok(!JSON.stringify(written).includes(SECRET))
    assert.match(written.message, /\[email\] is not deliverable/)
    assert.match(written.stack, /\n\s+at /)
  })

  test('one that causes itself still ends', () => {
    const err = new Error('round')
    err.cause = err
    assert.match(line(err).message, /round/)
  })

  test('what is not an error is left alone', () => {
    assert.equal(serializeError('a string'), 'a string')
    assert.equal(serializeError(undefined), undefined)
  })
})
