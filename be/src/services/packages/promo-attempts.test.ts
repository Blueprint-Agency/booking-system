import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { AppError, BadRequestError } from '../../shared/errors'
import { countingWrongCodes, wrongCodeCounter, WRONG_CODES_PER_DAY } from './promo-attempts'

/** How many wrong Promo Codes a member may try. The PRM rows of `docs/md/test-scenarios.md`. */

const wrong = async () => {
  throw new BadRequestError('promo_code_invalid', { reason: 'not_recognised' })
}
const codeOf = (attempt: Promise<unknown>) =>
  attempt.then(
    () => 'worked',
    (err: unknown) => (err instanceof AppError ? err.code : String(err)),
  )

test('PRM-28 a member is refused every code once a day’s worth have failed; codes that work, and other failures, count for nothing', async () => {
  const mia = { tenantId: 'one', clientId: randomUUID() }
  for (let i = 0; i < WRONG_CODES_PER_DAY * 2; i++) {
    assert.equal(await codeOf(countingWrongCodes(mia, async () => 'ok')), 'worked')
  }
  await assert.rejects(countingWrongCodes(mia, async () => Promise.reject(new Error('database down'))), /database down/)
  for (let i = 0; i < WRONG_CODES_PER_DAY; i++) assert.equal(await codeOf(countingWrongCodes(mia, wrong)), 'promo_code_invalid', `try ${i + 1}`)

  let looked = false
  const refused = await codeOf(countingWrongCodes(mia, async () => (looked = true)))
  assert.equal(refused, 'too_many_requests')
  assert.equal(looked, false, 'a right code is not looked up either')

  assert.equal(await codeOf(countingWrongCodes({ ...mia, clientId: randomUUID() }, wrong)), 'promo_code_invalid', 'another member')
  assert.equal(await codeOf(countingWrongCodes({ ...mia, tenantId: 'two' }, wrong)), 'promo_code_invalid', 'another studio')
})

test('PRM-28 the count ends with the day, and only so many members are remembered', () => {
  let at = 0
  const counter = wrongCodeCounter({ mostMembers: 3, now: () => at })
  for (let i = 0; i < WRONG_CODES_PER_DAY; i++) counter.wrong('a')
  assert.equal(counter.spent('a'), true)
  at = 24 * 60 * 60_000
  assert.equal(counter.spent('a'), false)

  for (const member of ['a', 'b', 'c', 'd', 'e']) counter.wrong(member)
  assert.equal(counter.size(), 3)
})
