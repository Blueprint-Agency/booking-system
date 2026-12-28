import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, describe, test } from 'node:test'
import { Hono, type Context } from 'hono'
import { like } from 'drizzle-orm'
import { integrationTestsEnabled, SKIP_REASON, startTestApp, type TestApp } from './harness'

const NAME = `Failed request ${randomUUID().slice(0, 8)}`

/**
 * A studio request is one transaction (middleware/tenant.ts). One that ends in
 * an error leaves nothing behind but its answer.
 */
describe('a studio request that ends in an error', { skip: integrationTestsEnabled ? false : SKIP_REASON }, () => {
  let harness!: TestApp
  let schema!: typeof import('../db/schema')
  let probe!: Hono

  before(async () => {
    harness = await startTestApp()
    schema = await import('../db/schema')
    const { db, afterCommit } = await import('../db')
    const { resolveTenant } = await import('../middleware/tenant')
    const { onAppError, AppError } = await import('../middleware/error')

    const add = (name: string) =>
      db.insert(schema.classTypes).values({ tenantId: harness.tenants.one.id, name: `${NAME} ${name}` })
    /** Writes `name`, and once committed `name, announced`. */
    const write = async (c: Context) => {
      const name = c.req.param('name')!
      await add(name)
      afterCommit(() => add(`${name}, announced`))
    }

    // Routes of its own behind the real middleware: a write, then each way of ending.
    probe = new Hono()
    probe.onError(onAppError)
    probe.use('*', resolveTenant)
    probe.post('/answered/:name', async c => {
      await write(c)
      return c.json({ ok: true })
    })
    probe.post('/refused/:name', async c => {
      await write(c)
      throw new AppError(409, 'conflict', { message: 'No.' })
    })
    probe.post('/broken/:name', async c => {
      await write(c)
      throw new Error('deliberately unhandled')
    })
    probe.post('/database/:name', async c => {
      await write(c)
      await db.insert(schema.classTypes).values({ tenantId: harness.tenants.one.id, name: null as unknown as string })
      return c.json({ ok: true })
    })
  })

  after(async () => {
    if (!harness) return
    await harness.db.delete(schema.classTypes).where(like(schema.classTypes.name, `${NAME}%`))
    await harness.close()
  })

  const call = (path: string) =>
    probe.request(path, { method: 'POST', headers: { 'X-Tenant-Slug': harness.tenants.one.slug } })

  const written = async (name: string) =>
    (
      await harness.db
        .select({ name: schema.classTypes.name })
        .from(schema.classTypes)
        .where(like(schema.classTypes.name, `${NAME} ${name}%`))
    )
      .map(r => r.name.slice(NAME.length + 1))
      .sort()

  test('one that is answered keeps its writes and does its after-commit work', async () => {
    assert.equal((await call('/answered/a')).status, 200)
    assert.deepEqual(await written('a'), ['a', 'a, announced'])
  })

  test('a refusal takes back what was written before it, and announces nothing', async () => {
    const res = await call('/refused/b')
    assert.equal(res.status, 409)
    assert.deepEqual(await res.json(), { error: 'conflict', message: 'No.' }, 'the refusal still answers in its own words')
    assert.deepEqual(await written('b'), [])
  })

  test('so does an unexpected error', async () => {
    const res = await call('/broken/c')
    assert.equal(res.status, 500)
    assert.equal(((await res.json()) as { error: string }).error, 'internal_error')
    assert.deepEqual(await written('c'), [])
  })

  test('so does a database error, which has already ended the transaction', async () => {
    assert.equal((await call('/database/d')).status, 500)
    assert.deepEqual(await written('d'), [])
  })

  test('a refused sign-up code still counts, so a code cannot be guessed at for ever', async () => {
    const email = `guess-${randomUUID().slice(0, 8)}@failed-request.test`
    const { one } = harness.tenants
    const headers = {
      'Content-Type': 'application/json',
      'X-Tenant-Slug': one.slug,
      Origin: `http://${one.slug}.localhost:3000`,
      'X-Forwarded-For': '198.51.100.41',
    }
    const sent = await harness.app.request('/api/v1/auth/client/email-otp/send-verification-otp', {
      method: 'POST',
      headers,
      body: JSON.stringify({ email, type: 'sign-in' }),
    })
    assert.equal(sent.status, 200, await sent.clone().text())

    const answers: string[] = []
    for (let i = 0; i < 4; i++) {
      const res = await harness.app.request('/api/v1/public/members/register', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          email,
          otp: 'wrong',
          first_name: 'Gia',
          last_name: 'Guess',
          phone: '+6591234567',
          password: 'a-long-enough-password',
        }),
      })
      answers.push(((await res.json()) as { error: string }).error)
    }
    assert.ok(answers.includes('too_many_attempts'), answers.join(', '))
  })
})
