import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import {
  AUTH_EMAIL_RATE_LIMITS,
  AUTH_RATE_LIMITS,
  authRateLimit,
  authRateLimitStorage,
  emailBudget,
  emailRateLimit,
  MOST_KEYS,
  PASSWORD_POOL_ADDRESS_SHARES,
  PASSWORD_POOL_EMAIL_BUDGETS,
} from './rate-limit'
import { betterAuth } from 'better-auth'
import { memoryAdapter } from 'better-auth/adapters/memory'
import { getIP } from 'better-auth/api'

describe('auth rate limits', () => {
  test('a budget is spent, refused with the time left, and refilled by the next window', async () => {
    let now = 1_000_000
    const storage = authRateLimitStorage(() => now)
    const rule = { window: 60, max: 2 }

    assert.deepEqual(await storage.consume('1.2.3.4|/sign-in/email-otp', rule), { allowed: true, retryAfter: null })
    assert.deepEqual(await storage.consume('1.2.3.4|/sign-in/email-otp', rule), { allowed: true, retryAfter: null })
    now += 15_000
    assert.deepEqual(await storage.consume('1.2.3.4|/sign-in/email-otp', rule), { allowed: false, retryAfter: 45 })

    now += 45_000
    assert.deepEqual(await storage.consume('1.2.3.4|/sign-in/email-otp', rule), { allowed: true, retryAfter: null })
  })

  test('a refused request does not push the window out', async () => {
    let now = 0
    const storage = authRateLimitStorage(() => now)
    const rule = { window: 10, max: 1 }
    await storage.consume('k', rule)
    for (let i = 0; i < 5; i++) {
      now += 1_000
      assert.equal((await storage.consume('k', rule)).allowed, false)
    }
    now = 10_000
    assert.equal((await storage.consume('k', rule)).allowed, true)
  })

  test('addresses and paths have their own budgets', async () => {
    const storage = authRateLimitStorage(() => 0)
    const rule = { window: 60, max: 1 }
    assert.equal((await storage.consume('1.1.1.1|/sign-in/email-otp', rule)).allowed, true)
    assert.equal((await storage.consume('2.2.2.2|/sign-in/email-otp', rule)).allowed, true)
    assert.equal((await storage.consume('1.1.1.1|/email-otp/send-verification-otp', rule)).allowed, true)
  })

  test('two pools never share a budget, though Better Auth names their paths alike', async () => {
    // The limiter keys on `ip|path` with the path relative to each pool's base
    // path, so the staff and platform `/sign-in/email` are the same key.
    const rule = { window: 60, max: 1 }
    const staff = authRateLimit().customStorage
    const platform = authRateLimit().customStorage
    assert.equal((await staff.consume('1.1.1.1|/sign-in/email', rule)).allowed, true)
    assert.equal((await platform.consume('1.1.1.1|/sign-in/email', rule)).allowed, true)
    assert.equal((await staff.consume('1.1.1.1|/sign-in/email', rule)).allowed, false)
  })

  test('every sign-in attempt and every code request on a pool is on a named budget', () => {
    const { enabled, customRules } = authRateLimit()
    assert.equal(enabled, true, 'on in every environment, not only production')
    for (const path of ['/email-otp/send-verification-otp', '/two-factor/send-otp']) {
      assert.deepEqual(customRules[path], AUTH_RATE_LIMITS.codeRequest, path)
    }
    assert.deepEqual(customRules['/request-password-reset'], AUTH_RATE_LIMITS.passwordLink)
    for (const path of [
      '/sign-in/email',
      '/sign-in/email-otp',
      '/email-otp/check-verification-otp',
      '/email-otp/verify-email',
      '/two-factor/verify-otp',
      '/two-factor/verify-totp',
      '/two-factor/verify-backup-code',
    ]) {
      assert.deepEqual(customRules[path], AUTH_RATE_LIMITS.signInAttempt, path)
    }
  })

  test('AUTH-36 a store never holds more than so many keys, and lets the oldest go first', () => {
    const storage = authRateLimitStorage(() => 0)
    const rule = { window: 60, max: 1 }
    storage.take('oldest', rule)
    storage.take('next', rule)
    for (let i = 0; i < MOST_KEYS - 1; i++) storage.take(`flood-${i}`, rule)
    assert.equal(storage.size(), MOST_KEYS)
    assert.equal(storage.refusal('oldest', rule), null, 'the oldest was let go')
    assert.equal(storage.refusal('next', rule), 60)
    storage.take('x'.repeat(100_000), rule)
    assert.equal(storage.refusal(`${'x'.repeat(100_000)}y`, rule), 60, 'a key is kept cut short')
  })

  test('AUTH-36 every address in one IPv6 /64 is one address to a pool, and the next /64 is another', async () => {
    const from = (address: string) =>
      getIP(new Headers({ 'x-forwarded-for': address }), { advanced: { ipAddress: { ipv6Subnet: 64 } } })
    assert.equal(from('2001:db8:1:2::1'), from('2001:db8:1:2:ffff:ffff:ffff:ffff'))
    assert.notEqual(from('2001:db8:1:2::1'), from('2001:db8:1:3::1'))
  })

  test('a set-password link and a password attempt are also budgeted per email, case-folded (#173)', () => {
    assert.deepEqual(emailBudget('/request-password-reset', { email: 'Member@Example.com ' }), {
      key: '/request-password-reset|member@example.com',
      rule: AUTH_EMAIL_RATE_LIMITS.linkRequest,
    })
    assert.deepEqual(emailBudget('/sign-in/email', { email: 'member@example.com', password: 'x' }), {
      key: '/sign-in/email|member@example.com',
      rule: AUTH_EMAIL_RATE_LIMITS.signInAttempt,
    })
    assert.equal(emailBudget('/sign-out', { email: 'member@example.com' }), null)
    assert.equal(emailBudget('/sign-in/email', {}), null)
  })

  test('AUTH-28 one address spends only its share of a staff email’s attempts, so the person it belongs to still signs in', async () => {
    const { staffSignInAttempt, staffSignInAttemptPerAddress } = AUTH_EMAIL_RATE_LIMITS
    let now = 1_000_000
    // The per-address limiter is off: spread over the window, guesses pass under it.
    const auth = betterAuth({
      baseURL: 'http://localhost',
      secret: 'only-for-this-test-and-long-enough-to-pass',
      database: memoryAdapter({ user: [], session: [], account: [], verification: [] }),
      // Hashing is not what this is about, and a hundred real ones take seconds.
      emailAndPassword: {
        enabled: true,
        password: { hash: async plain => plain, verify: async ({ hash, password: offered }) => hash === offered },
      },
      rateLimit: { enabled: false },
      logger: { disabled: true },
      plugins: [emailRateLimit(() => 'studio', PASSWORD_POOL_EMAIL_BUDGETS, PASSWORD_POOL_ADDRESS_SHARES, () => now)],
    })
    const email = 'owner@example.com'
    const password = 'the right password'
    const post = (path: string, body: unknown, address: string) =>
      auth.handler(
        new Request(`http://localhost/api/auth${path}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Origin: 'http://localhost', 'X-Forwarded-For': address },
          body: JSON.stringify(body),
        }),
      )
    const signIn = async (address: string, offered: string) => (await post('/sign-in/email', { email, password: offered }, address)).status
    assert.equal((await post('/sign-up/email', { email, password, name: 'Owner' }, '192.0.2.1')).status, 200)

    for (let i = 0; i < staffSignInAttemptPerAddress.max; i++) assert.equal(await signIn('198.51.100.1', 'a guess'), 401)
    assert.equal(await signIn('198.51.100.1', password), 429, 'the address has spent its share')
    assert.equal(await signIn('192.0.2.1', password), 200, 'the owner, from somewhere else')

    // The owner's sign-in gave the email's attempts back, but not the guesser's share.
    assert.equal(await signIn('198.51.100.1', 'a guess'), 429)

    for (let i = 0; i < staffSignInAttempt.max; i++) assert.equal(await signIn(`203.0.113.${i}`, 'a guess'), 401)
    assert.equal(await signIn('203.0.113.200', password), 429, 'the email’s own limit still ends it, from any address')
    now += staffSignInAttempt.window * 1000
    assert.equal(await signIn('198.51.100.1', password), 200)
  })
})
