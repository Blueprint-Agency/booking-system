import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { connect, type AddressInfo, type Socket } from 'node:net'
import { after, afterEach, before, describe, test } from 'node:test'
import { serve } from '@hono/node-server'
import { sql } from 'drizzle-orm'
import { frontendOrigin, harnessAddress, integrationTestsEnabled, SKIP_REASON, startTestApp, type TestApp } from './harness'
import { memberFixtures, type Staff } from './member-fixtures'

const MB = 1024 * 1024
const DOMAIN = `request-limits-${randomUUID().slice(0, 8)}.test`

/** What one caller may send and ask for, and what it may take from everybody else. */
describe('request limits', { skip: integrationTestsEnabled ? false : SKIP_REASON }, () => {
  let harness!: TestApp
  let schema!: typeof import('../db/schema')
  let dbModule!: typeof import('../db')
  let body!: typeof import('../middleware/request-body')
  let limits!: typeof import('../middleware/rate-limit').RATE_LIMITS
  let admission!: typeof import('../middleware/admission').ADMISSION
  let fixtures!: ReturnType<typeof memberFixtures>
  let admin!: Staff
  let second!: Staff
  let member!: { clientId: string; headers: Record<string, string> }

  before(async () => {
    harness = await startTestApp()
    schema = await import('../db/schema')
    dbModule = await import('../db')
    body = await import('../middleware/request-body')
    limits = (await import('../middleware/rate-limit')).RATE_LIMITS
    admission = (await import('../middleware/admission')).ADMISSION
    fixtures = memberFixtures(harness, schema, DOMAIN)
    admin = await fixtures.staffAt(harness.tenants.one, `admin@${DOMAIN}`, 'admin')
    second = await fixtures.staffAt(harness.tenants.one, `second@${DOMAIN}`, 'admin')
    member = await fixtures.memberAt(harness.tenants.one, admin.headers, `member@${DOMAIN}`)
  })

  after(async () => {
    if (!harness) return
    await fixtures?.cleanup()
    await harness.close()
  })

  const publicHeaders = (tenant = harness.tenants.one, address = harnessAddress()) => ({
    'X-Tenant-Slug': tenant.slug,
    Origin: frontendOrigin('client', tenant),
    'X-Forwarded-For': address,
  })

  /** A body that sends `chunks` and then, unless `ends`, nothing more. */
  function stream(chunks: Uint8Array[], ends: boolean): ReadableStream<Uint8Array> {
    return new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk)
        if (ends) controller.close()
      },
    })
  }

  const send = (path: string, sent: ReadableStream<Uint8Array>, headers: Record<string, string>, method = 'POST') =>
    harness.app.request(path, { method, headers, body: sent, duplex: 'half' } as RequestInit)

  describe('a body', () => {
    let defaults!: typeof body.BODY_LIMITS
    before(() => (defaults = structuredClone(body.BODY_LIMITS)))
    afterEach(() => Object.assign(body.BODY_LIMITS, structuredClone(defaults)))

    const KB = 1024
    /** A body of `bytes` that stops short of its end, so it is held until its time is up. */
    const stalled = (path: string, bytes: number, headers: Record<string, string>) =>
      send(path, stream([new Uint8Array(bytes).fill(32)], false), { 'Content-Type': 'application/json', ...headers })
    const arrived = () => new Promise(resolve => setTimeout(resolve, 200))
    const statuses = async (answers: Array<Response | Promise<Response>>) => (await Promise.all(answers)).map(a => a.status)

    test('callers still sending theirs hold no database connection, however many there are', { timeout: 20_000 }, async () => {
      body.BODY_LIMITS.ordinary.deadlineMs = 3_000
      const slow = Array.from({ length: 40 }, () =>
        send('/api/v1/public/members/sign-in-step', stream([Buffer.from('{')], false), {
          ...publicHeaders(),
          'Content-Type': 'application/json',
        }),
      )
      const started = Date.now()
      const res = await harness.app.request('/api/v1/public/locations', { headers: publicHeaders() })
      assert.equal(res.status, 200)
      assert.ok(Date.now() - started < 1_500, 'answered while the others were still sending')

      for (const answer of await Promise.all(slow)) {
        assert.equal(answer.status, 408)
        assert.equal(((await answer.json()) as { error: string }).error, 'invalid_request')
      }
    })

    test('too large is a 413 in the API’s own shape, whether or not it said how large', async () => {
      const chunks = Array.from({ length: 5 }, () => new Uint8Array(MB / 4).fill(32))
      const headers = { ...publicHeaders(), 'Content-Type': 'application/json' }
      for (const [says, extra] of [
        ['says nothing', {}],
        ['says so', { 'Content-Length': String(5 * (MB / 4)) }],
      ] as const) {
        const res = await send('/api/v1/public/members/sign-in-step', stream(chunks, true), { ...headers, ...extra })
        assert.equal(res.status, 413, says)
        const answer = (await res.json()) as { error: string; message: string }
        assert.equal(answer.error, 'invalid_request')
        assert.match(answer.message, /too large/)
      }
    })

    test('a webhook’s is held to the same limit, before its signature is looked at', async () => {
      const chunks = Array.from({ length: 5 }, () => new Uint8Array(MB / 4).fill(32))
      for (const path of [`/api/v1/webhooks/stripe/${harness.tenants.one.slug}`, '/api/v1/webhooks/resend']) {
        const res = await send(path, stream(chunks, true), { 'X-Forwarded-For': harnessAddress() })
        assert.equal(res.status, 413, path)
      }
    })

    test('an upload has its own route’s limit and refusal', async () => {
      const chunks = Array.from({ length: 6 }, () => new Uint8Array(MB))
      const refused = await send('/api/v1/me/photo', stream(chunks, true), {
        ...member.headers,
        'Content-Type': 'multipart/form-data; boundary=x',
      })
      assert.equal(refused.status, 413)
      assert.equal(((await refused.json()) as { error: string }).error, 'image_too_large')

      // Over the ordinary limit and under the picture's: the route is what answers.
      const form = new FormData()
      form.set('file', new File([new Uint8Array(3 * MB)], 'a.gif', { type: 'image/gif' }))
      const read = await harness.app.request('/api/v1/me/photo', { method: 'POST', headers: member.headers, body: form })
      assert.equal(read.status, 400, await read.clone().text())
      assert.equal(((await read.json()) as { error: string }).error, 'image_type_not_allowed')
    })

    test('uploads together may hold only so much, and what one held is free again after it', async () => {
      body.BODY_LIMITS.uploadsHeldBytes = 2 * MB
      const upload = async (bytes: number) => {
        const form = new FormData()
        form.set('file', new File([new Uint8Array(bytes)], 'a.gif', { type: 'image/gif' }))
        return (await harness.app.request('/api/v1/me/photo', { method: 'POST', headers: member.headers, body: form })).status
      }
      assert.equal(await upload(3 * MB), 429)
      assert.equal(await upload(1.5 * MB), 400)
      assert.equal(await upload(1.5 * MB), 400)
    })

    test('one address’s unfinished uploads leave room for everybody else’s, and are free again after', { timeout: 20_000 }, async () => {
      Object.assign(body.BODY_LIMITS, { uploadsHeldBytes: 6 * MB, uploadsHeldPerAddress: 3 * MB, uploadDeadlineMs: 2_000 })
      const headers = { 'X-Forwarded-For': harnessAddress(), 'X-Tenant-Slug': harness.tenants.one.slug }
      const flood = Array.from({ length: 6 }, () => stalled('/api/v1/me/photo', 1 * MB, headers))
      await arrived()

      const upload = async (from: string) => {
        const form = new FormData()
        form.set('file', new File([new Uint8Array(1.5 * MB)], 'a.gif', { type: 'image/gif' }))
        const sent = { method: 'POST', headers: { ...member.headers, 'X-Forwarded-For': from }, body: form }
        return (await harness.app.request('/api/v1/me/photo', sent)).status
      }
      assert.equal(await upload(harnessAddress()), 400, 'read, and refused for its type')
      assert.deepEqual((await statuses(flood)).sort(), [408, 408, 408, 429, 429, 429])
      assert.equal(await upload(headers['X-Forwarded-For']), 400, 'what it held was given back')
    })

    test('one address’s unfinished requests may hold only so much memory, signed in or not', { timeout: 20_000 }, async () => {
      Object.assign(body.BODY_LIMITS, { ordinaryHeldPerAddress: 2 * MB })
      body.BODY_LIMITS.ordinary.deadlineMs = 2_000
      const from = { 'X-Forwarded-For': harnessAddress() }
      const flood = Array.from({ length: 8 }, (_, i) =>
        stalled(i % 2 ? '/api/v1/webhooks/resend' : '/api/v1/me/whatever', MB / 2, from),
      )
      await arrived()
      const started = Date.now()
      assert.equal((await stalled('/api/v1/webhooks/resend', 1 * KB, from)).status, 429)
      assert.ok(Date.now() - started < 1_000, 'refused at once')
      assert.notEqual((await send('/api/v1/webhooks/resend', stream([Buffer.from('{}')], true), { 'X-Forwarded-For': harnessAddress() })).status, 429)

      assert.deepEqual((await statuses(flood)).sort(), [408, 408, 408, 408, 429, 429, 429, 429])
      assert.notEqual((await send('/api/v1/webhooks/resend', stream([Buffer.from('{}')], true), from)).status, 429)
    })

    test('when many addresses hold all there is, a small request is still read and a large one is told to wait', { timeout: 20_000 }, async () => {
      Object.assign(body.BODY_LIMITS, { ordinaryHeldBytes: 1 * MB })
      body.BODY_LIMITS.ordinary.deadlineMs = 2_000
      const flood = Array.from({ length: 4 }, () => stalled('/api/v1/webhooks/resend', MB / 4, { 'X-Forwarded-For': harnessAddress() }))
      await arrived()

      const webhook = (bytes: number) =>
        send('/api/v1/webhooks/resend', stream([new Uint8Array(bytes).fill(32)], true), { 'X-Forwarded-For': harnessAddress() })
      assert.notEqual((await webhook(20 * KB)).status, 429)
      const refused = await webhook(200 * KB)
      assert.equal(refused.status, 429)
      assert.ok(Number(refused.headers.get('Retry-After')) > 0)
      assert.equal(((await refused.json()) as { error: string }).error, 'too_many_requests')
      assert.deepEqual(await statuses(flood), [408, 408, 408, 408])
    })

    test('a body cut into single bytes still arrives whole', async () => {
      const text = JSON.stringify({ email: `nobody-${'x'.repeat(3_000)}@${DOMAIN}` })
      const bytes = [...Buffer.from(text)].map(b => Uint8Array.of(b))
      const res = await send('/api/v1/platform/sign-in/step', stream(bytes, true), {
        'X-Forwarded-For': harnessAddress(),
        Origin: frontendOrigin('platform', null),
        'Content-Type': 'application/json',
      })
      assert.notEqual(res.status, 413)
      assert.notEqual(res.status, 408)
      assert.notEqual(((await res.json()) as { error?: string }).error, 'internal_error')
    })
  })

  describe('over a real connection', () => {
    let server!: Server
    let port!: number
    const sockets: Socket[] = []
    // Serving swaps the process's own `Request` and `Response` for faster ones,
    // as the live server does. Put back after, for the files that follow.
    const globals = { Request: globalThis.Request, Response: globalThis.Response }

    before(async () => {
      server = serve({ fetch: harness.app.fetch, port: 0, serverOptions: { requestTimeout: body.ARCHIVE_ARRIVAL_MS } }) as Server
      body.endSlowRequests(server, 700)
      if (!server.listening) await new Promise(resolve => server.once('listening', resolve))
      port = (server.address() as AddressInfo).port
    })
    after(() => {
      for (const socket of sockets) socket.destroy()
      server?.close()
      for (const [name, value] of Object.entries(globals)) {
        Object.defineProperty(globalThis, name, { value, configurable: true, writable: true })
      }
    })

    /** Sends the head of a request and one byte of its body; says whether the server hung up within `ms`. */
    const hungUp = (head: string, ms: number) =>
      new Promise<boolean>(resolve => {
        const socket = connect(port, '127.0.0.1', () => socket.write(`${head}\r\nHost: localhost\r\nContent-Length: 1000\r\n\r\n{`))
        sockets.push(socket)
        socket.on('error', () => {})
        socket.resume()
        const timer = setTimeout(() => resolve(false), ms)
        socket.once('close', () => {
          clearTimeout(timer)
          resolve(true)
        })
      })

    test('a request that never finishes arriving is ended, even one answered without its body', async () => {
      assert.equal(await hungUp('GET /health HTTP/1.1', 4_000), true)
      assert.equal(await hungUp('POST /api/v1/public/members/sign-in-step HTTP/1.1', 4_000), true)
    })

    test('an archive’s hour is not lent to a caller who may not send one', async () => {
      const id = randomUUID()
      assert.equal(await hungUp(`PUT /api/v1/platform/tenants/${id}/imports/${id}/archive HTTP/1.1`, 4_000), true)
    })

    test('an archive on its way is left to its own timer', async () => {
      // The listener alone: which requests it ends does not turn on who sent them.
      const bare = createServer(() => {})
      body.endSlowRequests(bare, 300)
      await new Promise<void>(resolve => bare.listen(0, resolve))
      const own = port
      port = (bare.address() as AddressInfo).port
      try {
        const id = randomUUID()
        assert.equal(await hungUp(`PUT /api/v1/platform/tenants/${id}/imports/${id}/archive HTTP/1.1`, 1_200), false)
        assert.equal(await hungUp('PUT /api/v1/platform/tenants HTTP/1.1', 1_200), true)
      } finally {
        port = own
        bare.close()
        bare.closeAllConnections()
      }
    })
  })

  describe('how often', () => {
    /** Calls until one is refused; answers with how many were let through, and the refusal. */
    async function untilRefused(most: number, call: () => Response | Promise<Response>): Promise<{ allowed: number; refused: Response | null }> {
      for (let allowed = 0; allowed < most; allowed++) {
        const res = await call()
        if (res.status === 429) return { allowed, refused: res }
      }
      return { allowed: most, refused: null }
    }

    test('an address is refused past its budget, with when to come back, and another is not', async () => {
      const address = harnessAddress()
      const ask = (from: string) => harness.app.request('/api/v1/public/maintenance', { headers: publicHeaders(harness.tenants.one, from) })
      const { allowed, refused } = await untilRefused(limits.publicPerAddress + 1, () => ask(address))
      assert.equal(allowed, limits.publicPerAddress)
      const answer = (await refused!.json()) as { error: string; message: string }
      assert.equal(answer.error, 'rate_limited')
      assert.match(answer.message, /Too many requests/)
      const wait = Number(refused!.headers.get('Retry-After'))
      assert.ok(wait > 0 && wait <= 60, `Retry-After: ${wait}`)

      assert.equal((await ask(harnessAddress())).status, 200)
      // What the caller writes ahead of the address our proxy adds changes nothing.
      assert.equal((await ask(`203.0.113.77, ${address}`)).status, 429)
    })

    test('a signed-in person has one budget wherever they call from, and shares it with nobody at their address', async () => {
      const wifi = harnessAddress()
      const ask = (who: Staff, from: string) =>
        harness.app.request('/api/v1/portal/auth/me', { headers: { ...who.headers, 'X-Forwarded-For': from } })
      const { allowed, refused } = await untilRefused(limits.signedInPerPerson + 1, () => ask(admin, harnessAddress()))
      assert.ok(allowed <= limits.signedInPerPerson && allowed > limits.signedInPerPerson - 20, `${allowed} let through`)
      assert.ok(Number(refused!.headers.get('Retry-After')) > 0)
      assert.equal((await ask(admin, wifi)).status, 429)
      assert.equal((await ask(second, wifi)).status, 200)
    })

    test('a route that costs more has a smaller budget of its own', async () => {
      const lookup = () =>
        harness.app.request(`/api/v1/me/pt-sessions/partner-lookup?email=nobody@${DOMAIN}`, { headers: member.headers })
      const { allowed } = await untilRefused(limits.partnerLookupPerPerson + 1, lookup)
      assert.equal(allowed, limits.partnerLookupPerPerson)
      assert.equal((await harness.app.request('/api/v1/me', { headers: member.headers })).status, 200)
    })

    test('every path has a limit, one that leads nowhere and the health check included', async () => {
      for (const path of ['/health', '/nowhere', '/api/v1/nowhere', '/api/v1/auth/client/get-session']) {
        const headers = publicHeaders()
        const { refused } = await untilRefused(1_300, () => harness.app.request(path, { headers }))
        assert.equal(refused?.status, 429, path)
      }
    })

    test('a flood of made-up studio names does not use up the lookups of the real ones', async () => {
      const server = { 'X-Forwarded-For': harnessAddress() }
      const lookup = (slug: string) => harness.app.request(`/api/v1/public/tenants/by-slug/${slug}`, { headers: server })
      assert.equal((await lookup(harness.tenants.one.slug)).status, 200)
      let n = 0
      const { refused } = await untilRefused(limits.otherSlugPerAddress + 1, () => lookup(`made-up-${n++}`))
      assert.equal(refused?.status, 429)
      assert.equal((await lookup(harness.tenants.one.slug)).status, 200)
    })

    test('a flood is a few access lines and one line that says so', async () => {
      harness.logs.clear()
      const headers = publicHeaders()
      for (let i = 0; i < limits.publicPerAddress + 400; i++) await harness.app.request('/nowhere', { headers })
      const refused = harness.logs.lines().filter(l => l.msg === 'request' && l.status === 429)
      assert.ok(refused.length <= 10, `${refused.length} access lines`)
      const flood = harness.logs.lines().filter(l => l.code === 'request_flood')
      assert.ok(flood.length >= 1 && flood.length <= 2, `${flood.length} flood lines`)
      assert.equal(flood[0]!.level, 'warn')
      assert.equal(flood[0]!.requestId, undefined, 'about no one request')
    })

    test('accounts made from one address are few', async () => {
      const headers = { ...publicHeaders(), 'Content-Type': 'application/json' }
      const { allowed } = await untilRefused(limits.registrationPerAddress + 1, () =>
        harness.app.request('/api/v1/public/members/register', { method: 'POST', headers, body: '{}' }),
      )
      assert.equal(allowed, limits.registrationPerAddress)
    })
  })

  describe('when one studio takes every connection it can', () => {
    test('the other studio, the health check and the webhooks are still answered, and what cannot be is told when to try again', { timeout: 30_000 }, async () => {
      const held = { waitMs: admission.waitMs, waitingPerTenant: admission.waitingPerTenant }
      Object.assign(admission, { waitMs: 500, waitingPerTenant: 5 })
      const { one, two } = harness.tenants
      let letGo!: () => void
      const holding = new Promise<void>(resolve => (letGo = resolve))
      let taken!: () => void
      const lockTaken = new Promise<void>(resolve => (taken = resolve))
      // The owner's lock on the row the studio's requests all have to read: each
      // one holds its connection until it is let go, as a flood of slow ones would.
      const locked = harness.db.transaction(async tx => {
        await tx.execute(sql`lock table locations in access exclusive mode`)
        taken()
        await holding
      })
      try {
        await Promise.race([lockTaken, locked])
        const flood = Array.from({ length: 40 }, () =>
          harness.app.request('/api/v1/public/locations', { headers: publicHeaders(one) }),
        )
        // Waited for, not timed: a busy machine takes longer to get here.
        let answered = 0
        for (const call of flood) void Promise.resolve(call).then(() => answered++, () => {})
        const answeredReaches = async (count: number) => {
          const until = Date.now() + 10_000
          while (answered < count && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 20))
          assert.ok(answered >= count, `${answered} of the flood answered while the rest hold their connections, not ${count}`)
        }
        // Those with no room to wait are refused at once.
        await answeredReaches(40 - admission.runningPerTenant - admission.waitingPerTenant)

        const other = await harness.app.request('/api/v1/public/class-types', { headers: publicHeaders(two) })
        assert.equal(other.status, 200)
        assert.equal((await harness.app.request('/health', { headers: { 'X-Forwarded-For': harnessAddress() } })).status, 200)
        const webhook = await harness.app.request(`/api/v1/webhooks/stripe/${one.slug}`, {
          method: 'POST',
          headers: { 'X-Forwarded-For': harnessAddress(), 'stripe-signature': 't=1,v1=nope' },
          body: '{}',
        })
        assert.equal(webhook.status, 400, 'read, and refused for its signature')

        // Those that waited have given up, with the connections still held.
        await answeredReaches(40 - admission.runningPerTenant)
        letGo()
        await locked
        const answers = await Promise.all(flood)
        const shed = answers.filter(a => a.status === 503)
        assert.equal(answers.filter(a => a.status === 200).length, admission.runningPerTenant)
        assert.equal(shed.length, 40 - admission.runningPerTenant)
        for (const res of shed) {
          assert.ok(Number(res.headers.get('Retry-After')) > 0)
          assert.equal(typeof ((await res.json()) as { error: string }).error, 'string')
        }
      } finally {
        letGo()
        await locked
        Object.assign(admission, held)
      }
    })
  })
})
