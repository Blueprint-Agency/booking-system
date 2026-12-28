import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { callCounter } from './rate-limit'

describe('counting a caller’s calls', () => {
  test('a call past the limit is told how long until the next window, and the next window starts fresh', () => {
    let now = 0
    const counter = callCounter({ limit: 2, windowMs: 60_000, now: () => now })
    assert.equal(counter.spend('a'), null)
    assert.equal(counter.spend('a'), null)
    now = 45_000
    assert.equal(counter.spend('a'), 15)
    assert.equal(counter.spend('b'), null, 'another caller has their own')
    now = 60_000
    assert.equal(counter.spend('a'), null)
  })

  test('refused calls do not push the window out', () => {
    let now = 0
    const counter = callCounter({ limit: 1, windowMs: 60_000, now: () => now })
    counter.spend('a')
    for (now = 1_000; now < 60_000; now += 1_000) assert.notEqual(counter.spend('a'), null)
    assert.equal(counter.spend('a'), null)
  })

  test('any number of callers takes a bounded amount of memory, the oldest forgotten first', () => {
    const counter = callCounter({ limit: 1, mostCallers: 100, now: () => 0 })
    for (let i = 0; i < 10_000; i++) counter.spend(`caller ${i}`)
    assert.equal(counter.size(), 100)
    assert.notEqual(counter.spend('caller 9999'), null, 'a recent one is still counted')
  })
})
