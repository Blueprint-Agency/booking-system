import assert from 'node:assert/strict'
import { describe, test, type TestContext } from 'node:test'
import { DrizzleQueryError } from 'drizzle-orm/errors'
import { logger } from '../../shared/logger'
import { poolLog } from './pool-log'

const TOKEN = 'reset-password:a-secret-token'
const QUERY = 'select "value" from "staff_auth_verifications" where "identifier" = $1'

describe('AUTH-31 what a sign-in pool says about itself', () => {
  const said = (t: TestContext, ...line: Parameters<ReturnType<typeof poolLog>>) => {
    const written = t.mock.method(logger, line[0], () => {})
    poolLog('staff')(...line)
    assert.equal(written.mock.callCount(), 1)
    return written.mock.calls[0]!.arguments as unknown as [Record<string, unknown>, string]
  }

  test('its error goes where our logger leaves the values out', t => {
    const err = new DrizzleQueryError(QUERY, [TOKEN])
    assert.deepEqual(said(t, 'error', 'INTERNAL_SERVER_ERROR', err), [
      { scope: 'auth', pool: 'staff', err },
      'INTERNAL_SERVER_ERROR',
    ])
  })

  test('so does one handed over in the message’s place', t => {
    const err = new DrizzleQueryError(QUERY, [TOKEN])
    assert.deepEqual(said(t, 'error', err as unknown as string), [{ scope: 'auth', pool: 'staff', err }, 'sign-in error'])
  })

  test('an error’s message alone keeps its SQL and loses its values', t => {
    const { message } = new DrizzleQueryError(QUERY, [TOKEN, 'two\nlines'])
    assert.deepEqual(said(t, 'error', message), [{ scope: 'auth', pool: 'staff' }, `Failed query: ${QUERY}`])
  })

  test('addresses are masked, and anything else it passes along is left out', t => {
    assert.deepEqual(said(t, 'warn', 'No user mia@private.test', { token: TOKEN }), [
      { scope: 'auth', pool: 'staff' },
      'No user [email]',
    ])
  })
})
