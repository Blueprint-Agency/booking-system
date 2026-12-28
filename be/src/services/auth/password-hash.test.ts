import assert from 'node:assert/strict'
import { test } from 'node:test'
import bcrypt from 'bcryptjs'
import { hashPassword } from 'better-auth/crypto'
import { hashingTurns, isBcryptDigest, verifyPoolPassword } from './password-hash'

test('a bcrypt digest carried over by the user import verifies against its password (#120)', async () => {
  const hash = await bcrypt.hash('imported-password', 10)
  assert.equal(await verifyPoolPassword({ hash, password: 'imported-password' }), true)
  assert.equal(await verifyPoolPassword({ hash, password: 'not-it' }), false)
})

test("a password Better Auth hashed itself still verifies the way it always did", async () => {
  const hash = await hashPassword('chosen-after-the-swap')
  assert.equal(await verifyPoolPassword({ hash, password: 'chosen-after-the-swap' }), true)
  assert.equal(await verifyPoolPassword({ hash, password: 'not-it' }), false)
})

test('AUTH-35 so many passwords are hashed at once, so many wait their turn in order, and the rest are refused', async () => {
  const turns = hashingTurns({ running: 2, waiting: 3 })
  const started: number[] = []
  const finish: Array<() => void> = []
  const work = (i: number) =>
    turns.run(async () => {
      started.push(i)
      await new Promise<void>(resolve => (finish[i] = resolve))
      if (i === 0) throw new Error('a hash that fails gives its turn back')
      return i
    })
  const settle = () => new Promise(resolve => setImmediate(resolve))

  const results = [0, 1, 2, 3, 4].map(work)
  const outcomes = Promise.allSettled(results)
  await assert.rejects(work(5), { status: 'TOO_MANY_REQUESTS' })
  await settle()
  assert.deepEqual(started, [0, 1])

  for (const i of [0, 1, 2, 3, 4]) {
    finish[i]!()
    await settle()
    assert.ok(started.length <= i + 3, 'never more than two at once')
  }
  assert.deepEqual(started, [0, 1, 2, 3, 4])
  assert.deepEqual((await outcomes).map(o => o.status), ['rejected', ...Array(4).fill('fulfilled')])

  const again = turns.run(async () => 'free')
  assert.equal(await again, 'free')
})

test('every bcrypt variant is recognised, and nothing else is', () => {
  for (const prefix of ['$2a$', '$2b$', '$2y$']) assert.equal(isBcryptDigest(`${prefix}10$abcdefghijklmnopqrstuv`), true)
  assert.equal(isBcryptDigest('0123abcd:ef45'), false)
  assert.equal(isBcryptDigest('$argon2id$v=19$m=65536'), false)
})
