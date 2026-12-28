import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { createFloodLog, FLOOD } from './flood-log'

describe('what a flood of refused requests writes to the log', () => {
  const start = () => {
    const lines: Array<{ level: string } & Record<string, unknown>> = []
    let now = 0
    const log = createFloodLog((level, fields) => lines.push({ level, ...fields }), () => now)
    return { log, lines, later: (ms: number) => (now += ms) }
  }

  test('a few are logged like any request, and nothing more is said', () => {
    const { log, lines, later } = start()
    for (let i = 0; i < FLOOD.logged; i++) assert.equal(log.note('rate_limited'), true)
    later(FLOOD.windowMs)
    assert.equal(log.note('rate_limited'), true)
    assert.deepEqual(lines, [])
  })

  test('a flood writes a handful of lines a minute, one of which says so while it is going on', () => {
    const { log, lines, later } = start()
    let written = 0
    for (let i = 0; i < 6_000; i++) if (log.note(i % 3 ? 'rate_limited' : 'busy', i % 3 ? undefined : 'studio-one')) written++
    assert.equal(written, FLOOD.logged)
    const [flood, ...others] = lines
    assert.deepEqual(others, [])
    assert.equal(flood!.level, 'warn')
    assert.equal(flood!.code, 'request_flood')

    later(FLOOD.windowMs)
    log.note('rate_limited')
    assert.deepEqual(lines[1], {
      level: 'info',
      code: 'requests_refused',
      refused: { busy: 2_000, rate_limited: 4_000 },
      mostRefusedTenantId: 'studio-one',
      logged: FLOOD.logged,
    })
  })

  test('one that goes on says so again each minute', () => {
    const { log, lines, later } = start()
    for (let minute = 0; minute < 3; minute++) {
      for (let i = 0; i < FLOOD.isFlood * 2; i++) log.note('busy')
      later(FLOOD.windowMs)
    }
    assert.equal(lines.filter(l => l.code === 'request_flood').length, 3)
  })
})
