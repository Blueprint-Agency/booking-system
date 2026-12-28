import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { createMisses } from './unknown-slugs'

describe('names that are nobody’s', () => {
  const start = (options: { rememberedMs?: number; most?: number } = {}) => {
    let now = 0
    let looked = 0
    const studios = new Set<string>()
    const misses = createMisses({ rememberedMs: 1_000, ...options, now: () => now })
    const find = (slug: string) =>
      misses.find(slug, async () => {
        looked++
        return studios.has(slug) ? slug : null
      })
    return { misses, find, studios, looked: () => looked, later: (ms: number) => (now += ms) }
  }

  test('are looked for once, and again a little later', async () => {
    const s = start()
    for (let i = 0; i < 50; i++) assert.equal(await s.find('nobody'), null)
    assert.equal(s.looked(), 1)
    s.later(1_000)
    s.studios.add('nobody')
    assert.equal(await s.find('nobody'), 'nobody')
  })

  test('are somebody’s the moment a studio is written', async () => {
    const s = start()
    await s.find('new-studio')
    s.studios.add('new-studio')
    s.misses.clear()
    assert.equal(await s.find('new-studio'), 'new-studio')
  })

  test('a studio written while its name was being looked for is not missed afterwards', async () => {
    const { misses } = start()
    const early = misses.find('new-studio', async () => {
      misses.clear()
      return null
    })
    assert.equal(await early, null)
    assert.equal(await misses.find('new-studio', async () => 'new-studio'), 'new-studio')
  })

  test('take a bounded amount of memory, however many and however long', async () => {
    const s = start({ most: 100 })
    for (let i = 0; i < 1_000; i++) await s.find(`name-${i}`)
    assert.equal(s.misses.size(), 100)
    const before = s.looked()
    assert.equal(await s.find('x'.repeat(5_000)), null)
    assert.equal(s.looked(), before, 'longer than any address: not even looked for')
    assert.equal(s.misses.size(), 100)
  })
})
