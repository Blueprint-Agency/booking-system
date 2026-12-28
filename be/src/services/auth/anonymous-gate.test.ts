import assert from 'node:assert/strict'
import { beforeEach, describe, mock, test } from 'node:test'
import {
  admitAnonymous,
  countAnonymousLink,
  byStaff,
  forgetAnonymousBudgets,
  INBOX_LIMITS,
  inboxOf,
  PLATFORM_MAIL_LIMITS,
  SIGN_UP_LIMITS,
  spendInbox,
  spendRegistration,
} from './anonymous-gate'

describe('what anonymous callers may set off', () => {
  let n = 0
  /** A caller sharing nothing with any other, unless told to. */
  const caller = (same: Partial<Parameters<typeof admitAnonymous>[1]> = {}) => {
    n++
    return { tenantId: `studio-${n}`, address: `198.18.${n >> 8}.${n & 255}`, email: `person-${n}@example.test`, ...same }
  }
  const refusals = async (times: number, ask: (i: number) => Promise<{ limit: string } | null>) => {
    const answers: Array<string | null> = []
    for (let i = 0; i < times; i++) answers.push((await ask(i))?.limit ?? null)
    return answers
  }
  const allowed = (times: number) => Array<string | null>(times).fill(null)

  beforeEach(() => forgetAnonymousBudgets())

  test('AUTH-32 one inbox gets so much anonymous mail an hour, whatever kind, studio or spelling of the address', async () => {
    const spellings = ['victim@gmail.com', 'Vic.Tim@gmail.com', 'victim+1@googlemail.com', 'v.ictim+x@gmail.com']
    assert.deepEqual(new Set(spellings.map(inboxOf)).size, 1)
    const answers = await refusals(INBOX_LIMITS.anonymous + 1, i =>
      admitAnonymous(i % 2 ? 'send_code' : 'password_link', caller({ email: spellings[i % 4]! })),
    )
    assert.deepEqual(answers, [...allowed(INBOX_LIMITS.anonymous), 'inbox'])
    assert.equal(await admitAnonymous('send_code', caller()), null, 'another inbox is not held back')

    // Room is kept for a second factor and an invitation, and that ends too.
    for (let i = INBOX_LIMITS.anonymous; i < INBOX_LIMITS.all; i++) assert.equal(spendInbox('victim@gmail.com'), null)
    assert.equal(spendInbox('victim@gmail.com')?.limit, 'inbox')
  })

  test('AUTH-33 anonymous mail stops short of the mail plan in an hour and in a day, and links outlast codes', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 5, 1) })
    const { codes, all } = PLATFORM_MAIL_LIMITS
    assert.ok(all.day < 100 && codes.day < all.day && codes.hour < all.hour, 'below the plan, links above codes')

    assert.deepEqual(await refusals(codes.hour + 1, () => admitAnonymous('send_code', caller())), [
      ...allowed(codes.hour),
      'platform',
    ])
    assert.equal(await admitAnonymous('password_link', caller()), null, 'someone with an account can still get in')
    countAnonymousLink()

    t.mock.timers.tick(60 * 60 * 1000)
    assert.deepEqual(await refusals(codes.day - codes.hour + 1, () => admitAnonymous('send_code', caller())), [
      ...allowed(codes.day - codes.hour),
      'platform',
    ])
    for (let i = codes.day + 1; i < all.day; i++) countAnonymousLink()
    t.mock.timers.tick(60 * 60 * 1000)
    const refused = await admitAnonymous('password_link', caller())
    assert.equal(refused?.limit, 'platform')
    assert.equal(refused!.retryAfter, 21 * 60 * 60, 'until midnight UTC, when the plan starts again')
    assert.equal(spendInbox('staff@example.test'), null, 'a second factor is never held to it')

    t.mock.timers.tick(21 * 60 * 60 * 1000)
    assert.equal(await admitAnonymous('send_code', caller()), null)
  })

  test("AUTH-33 a link an admin sends counts against none of the platform's anonymous mail", () => {
    for (let i = 0; i < PLATFORM_MAIL_LIMITS.all.day * 2; i++) byStaff(() => countAnonymousLink())
    return admitAnonymous('password_link', caller()).then(refused => assert.equal(refused, null))
  })

  test('AUTH-33 a link asked for an address with no account spends no mail', async () => {
    const asked = await refusals(PLATFORM_MAIL_LIMITS.all.day * 2, () => admitAnonymous('password_link', caller()))
    assert.ok(asked.every(limit => limit === null))
  })

  test('AUTH-29 codes are limited per address across studios, and per studio across addresses', async () => {
    const { address, studio } = SIGN_UP_LIMITS.codes
    assert.deepEqual(await refusals(address.max + 1, () => admitAnonymous('send_code', caller({ address: '192.0.2.1' }))), [
      ...allowed(address.max),
      'address',
    ])

    forgetAnonymousBudgets()
    const answers = await refusals(studio.max + 1, () => admitAnonymous('send_code', caller({ tenantId: 'one-studio' })))
    assert.deepEqual(answers, [...allowed(studio.max), 'studio'])
  })

  test('AUTH-34 accounts are limited per address and per studio in a day', async () => {
    const { address, studio } = SIGN_UP_LIMITS.accounts
    for (let i = 0; i < address.max; i++) assert.equal(spendRegistration(caller({ address: '192.0.2.2' })), null)
    assert.equal((await admitAnonymous('register', caller({ address: '192.0.2.2' })))?.limit, 'address')
    assert.equal(spendRegistration(caller({ address: '192.0.2.2' }))?.limit, 'address')

    for (let i = 0; i < studio.max; i++) assert.equal(spendRegistration(caller({ tenantId: 'busy' })), null)
    assert.equal((await admitAnonymous('register', caller({ tenantId: 'busy' })))?.limit, 'studio')
    assert.equal(await admitAnonymous('register', caller()), null)
  })

  test('AUTH-29, AUTH-34 a class of thirty signs up from one shared address, half of them asking for a second code', async () => {
    const frontDesk = { tenantId: 'studio', address: '192.0.2.3' }
    for (let i = 0; i < 30; i++) {
      const member = { ...frontDesk, email: `member-${i}@example.test` }
      assert.equal(await admitAnonymous('send_code', member), null, `code ${i + 1}`)
      if (i % 2) assert.equal(await admitAnonymous('send_code', member), null, `second code ${i + 1}`)
      assert.equal(await admitAnonymous('register', member), null)
      assert.equal(spendRegistration(member), null, `account ${i + 1}`)
    }
  })
})
