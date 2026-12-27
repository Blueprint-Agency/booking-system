import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { isWorthPreparing } from './prepared'

describe('which statements a connection keeps prepared', () => {
  test('one whose text is the same every time is kept, a short list and an insert of one row included', () => {
    assert.equal(isWorthPreparing('select "id" from "clients" where "clients"."tenant_id" = $1 limit $2'), true)
    assert.equal(isWorthPreparing('select "id" from "bookings" where "bookings"."state" in ($1, $2, $3, $4)'), true)
    assert.equal(isWorthPreparing('select "id" from "bookings" where "bookings"."class_id" = any($1)'), true)
    assert.equal(isWorthPreparing('insert into "clients" ("id", "email", "name") values (default, $1, $2)'), true)
  })

  test('one whose text grows with its values is not, so a connection never collects one per length', () => {
    assert.equal(isWorthPreparing('select "id" from "bookings" where "class_id" in ($1, $2, $3, $4, $5)'), false)
    assert.equal(isWorthPreparing('insert into "leave_pools" ("id", "type") values ($1, $2), ($3, $4)'), false)
  })
})
