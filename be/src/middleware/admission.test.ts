import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { createAdmission, type AdmissionLimits } from './admission'

const LIMITS: AdmissionLimits = { running: 4, runningPerTenant: 3, waitingPerTenant: 5, waiting: 8, waitMs: 1_000 }

/** Requests that run until they are told to finish, in the order they were let in. */
function requests(limits: Partial<AdmissionLimits> = {}) {
  const admission = createAdmission({ ...LIMITS, ...limits })
  const started: string[] = []
  const finish = new Map<string, () => void>()
  const open = (tenant: string, name: string, signal?: AbortSignal) =>
    admission.run(
      tenant,
      () =>
        new Promise<void>(resolve => {
          started.push(name)
          finish.set(name, resolve)
        }),
      () => signal,
    )
  const settle = () => new Promise(resolve => setImmediate(resolve))
  return {
    admission,
    started,
    open,
    settle,
    end: async (...names: string[]) => {
      await settle()
      for (const name of names) finish.get(name)!()
      await settle()
    },
  }
}

describe('whose turn it is for a database connection', () => {
  test('one studio cannot hold them all', async () => {
    const r = requests()
    const flood = Array.from({ length: 6 }, (_, i) => r.open('one', `one ${i}`))
    void r.open('two', 'two 0')
    await r.settle()
    assert.deepEqual(r.started, ['one 0', 'one 1', 'one 2', 'two 0'])

    await r.end('one 0', 'one 1', 'one 2', 'two 0')
    await r.end('one 3', 'one 4', 'one 5')
    assert.deepEqual(await Promise.all(flood), Array(6).fill(true), 'and every one it asked for is answered in the end')
    assert.deepEqual(r.admission.state(), { running: 0, waiting: 0 })
  })

  test('a free one goes to the waiting studio that holds the fewest, not to the longest queue', async () => {
    const r = requests({ running: 3 })
    for (let i = 0; i < 3; i++) void r.open('one', `one ${i}`)
    for (let i = 3; i < 6; i++) void r.open('one', `one ${i}`)
    void r.open('two', 'two 0')
    await r.end('one 0')
    assert.equal(r.started.at(-1), 'two 0')
  })

  test('past the queue’s depth a request is refused at once, and the others keep their place', async () => {
    const r = requests()
    for (let i = 0; i < 8; i++) void r.open('one', `one ${i}`)
    assert.equal(await r.open('one', 'one too many'), false)
    await r.end('one 0')
    assert.equal(r.started.at(-1), 'one 3')
    assert.ok(!r.started.includes('one too many'))
  })

  test('the depth is shared: a full waiting room turns away a studio with none waiting', async () => {
    const r = requests({ waiting: 2 })
    for (let i = 0; i < 5; i++) void r.open('one', `one ${i}`)
    void r.open('two', 'two 0')
    assert.equal(await r.open('three', 'three 0'), false)
  })

  test('one that waits too long is refused and never run', async () => {
    const r = requests({ waitMs: 20 })
    for (let i = 0; i < 3; i++) void r.open('one', `one ${i}`)
    assert.equal(await r.open('one', 'late'), false)
    await r.end('one 0')
    assert.ok(!r.started.includes('late'))
  })

  test('one whose caller has gone gives up its place', async () => {
    const r = requests()
    for (let i = 0; i < 3; i++) void r.open('one', `one ${i}`)
    const caller = new AbortController()
    const gone = r.open('one', 'gone', caller.signal)
    void r.open('one', 'next')
    caller.abort()
    assert.equal(await gone, false)
    await r.end('one 0')
    assert.equal(r.started.at(-1), 'next')
  })

  test('one that fails gives its connection back', async () => {
    const { admission } = requests()
    await assert.rejects(admission.run('one', () => Promise.reject(new Error('broken'))), /broken/)
    assert.deepEqual(admission.state(), { running: 0, waiting: 0 })
  })
})
