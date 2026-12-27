import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { gunzipSync } from 'node:zlib'
import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { eq, inArray } from 'drizzle-orm'
import { acceptsGzip, compressLargeReads } from '../middleware/compress'
import { integrationTestsEnabled, SKIP_REASON, startTestApp, type TestApp } from './harness'

const LARGE = { rows: Array.from({ length: 400 }, (_, i) => ({ id: i, name: 'A yoga class' })) }

/** The middleware in front of every kind of answer the API gives, without a database. */
function answers() {
  const app = new Hono()
  app.use('*', cors({ origin: o => o }))
  app.use('*', compressLargeReads)
  app.get('/large', c => c.json(LARGE))
  app.post('/large', c => c.json(LARGE))
  app.get('/small', c => c.json({ ok: true }))
  app.get('/csv', c => c.body('name,email\n'.repeat(1_000), 200, { 'Content-Type': 'text/csv; charset=utf-8' }))
  app.get('/pdf', c => c.body(new Uint8Array(20_000), 200, { 'Content-Type': 'application/pdf' }))
  app.get('/zip', c => c.body(new Uint8Array(20_000), 200, { 'Content-Type': 'application/zip' }))
  app.get('/image', c => c.body(new Uint8Array(20_000), 200, { 'Content-Type': 'image/png' }))
  app.get('/encoded', c => c.body('x'.repeat(9_000), 200, { 'Content-Type': 'application/json', 'Content-Encoding': 'br' }))
  app.get('/as-is', c => c.json(LARGE, 200, { 'Cache-Control': 'private, no-transform' }))
  app.get('/none', c => c.body(null, 204))
  app.get('/unchanged', c => c.body(null, 304))
  app.get('/failed', c => c.json(LARGE, 500))
  app.get('/api/v1/auth/client/get-session', c => c.json(LARGE))
  return (path: string, init: RequestInit = {}) =>
    app.request(path, { ...init, headers: { 'Accept-Encoding': 'gzip, br', Origin: 'http://a.test', ...init.headers } })
}

describe('compressing large reads', () => {
  const ask = answers()

  test('TEN-155 a large JSON or CSV answer is gzipped and unpacks to the same body', async () => {
    const res = await ask('/large')
    assert.equal(res.headers.get('content-encoding'), 'gzip')
    assert.match(res.headers.get('content-type')!, /^application\/json/)
    const packed = Buffer.from(await res.arrayBuffer())
    assert.deepEqual(JSON.parse(gunzipSync(packed).toString()), LARGE)
    assert.ok(packed.length < JSON.stringify(LARGE).length / 4)
    assert.equal((await ask('/csv')).headers.get('content-encoding'), 'gzip')
  })

  test('TEN-155 a cache in between keeps the two forms, and each origin’s, apart', async () => {
    const vary = async (headers: Record<string, string>) =>
      (await ask('/large', { headers })).headers.get('vary')!.toLowerCase().split(/\s*,\s*/).sort()
    assert.deepEqual(await vary({}), ['accept-encoding', 'origin'])
    // The form sent uncompressed says so too, or a cache would hand it to everyone.
    assert.deepEqual(await vary({ 'Accept-Encoding': 'identity' }), ['accept-encoding', 'origin'])
  })

  test('TEN-155 a caller that does not take gzip is sent the plain body', async () => {
    const res = await ask('/large', { headers: { 'Accept-Encoding': 'gzip;q=0, identity' } })
    assert.equal(res.headers.get('content-encoding'), null)
    assert.deepEqual(await res.json(), LARGE)
  })

  test('TEN-155 small, binary, already encoded, empty and failed answers are sent as they are', async () => {
    for (const path of ['/small', '/pdf', '/zip', '/image', '/as-is', '/none', '/unchanged', '/failed']) {
      assert.equal((await ask(path)).headers.get('content-encoding'), null, path)
    }
    assert.deepEqual(await (await ask('/small')).json(), { ok: true })
    assert.equal((await (await ask('/pdf')).arrayBuffer()).byteLength, 20_000)
    assert.equal((await ask('/encoded')).headers.get('content-encoding'), 'br')
    const head = await ask('/large', { method: 'HEAD' })
    assert.equal(head.headers.get('content-encoding'), null)
    assert.equal(await head.text(), '')
    const preflight = await ask('/large', { method: 'OPTIONS', headers: { 'Access-Control-Request-Method': 'GET' } })
    assert.equal(preflight.status, 204)
    assert.equal(preflight.headers.get('content-encoding'), null)
  })

  test('TEN-155 an answer that could carry a token is never compressed: a write’s, or an auth pool’s', async () => {
    assert.equal((await ask('/large', { method: 'POST' })).headers.get('content-encoding'), null)
    assert.equal((await ask('/api/v1/auth/client/get-session')).headers.get('content-encoding'), null)
  })

  test('Accept-Encoding is read as the browser means it', () => {
    assert.equal(acceptsGzip('gzip, deflate, br, zstd'), true)
    assert.equal(acceptsGzip('br;q=1.0, GZIP;q=0.5'), true)
    assert.equal(acceptsGzip('*'), true)
    assert.equal(acceptsGzip('*, gzip;q=0'), false)
    assert.equal(acceptsGzip('br'), false)
    assert.equal(acceptsGzip(undefined), false)
  })
})

describe('compressing large reads, on the API itself', { skip: integrationTestsEnabled ? false : SKIP_REASON }, () => {
  let harness!: TestApp
  let schema!: typeof import('../db/schema')
  let ids: string[] = []

  before(async () => {
    harness = await startTestApp()
    schema = await import('../db/schema')
    const rows = await harness.db
      .insert(schema.locations)
      .values(
        Array.from({ length: 60 }, (_, i) => ({
          tenantId: harness.tenants.one.id,
          name: `Compression probe ${i}`,
          address: `${i} Example Road, Singapore`,
        })),
      )
      .returning({ id: schema.locations.id })
    ids = rows.map(r => r.id)
  })

  after(async () => {
    if (ids.length) await harness.db.delete(schema.locations).where(inArray(schema.locations.id, ids))
    await harness?.close()
  })

  test('TEN-155 a studio’s own read comes back gzipped, readable by its origin, and the same as without', async () => {
    const { slug } = harness.tenants.one
    const headers = { 'X-Tenant-Slug': slug, Origin: `http://${slug}.localhost:3000` }
    const plain = await harness.app.request('/api/v1/public/locations', { headers })
    const res = await harness.app.request('/api/v1/public/locations', { headers: { ...headers, 'Accept-Encoding': 'gzip' } })
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('content-encoding'), 'gzip')
    assert.equal(res.headers.get('access-control-allow-origin'), headers.Origin)
    assert.equal(gunzipSync(Buffer.from(await res.arrayBuffer())).toString(), await plain.text())
  })

  test('TEN-155 a gzipped Finance export unpacks to the plain file byte for byte, the mark Excel reads it by included', async () => {
    const { one } = harness.tenants
    const email = `csv-probe-${Date.now().toString(36)}@staff.test`
    const headers = await harness.signInAs('staff', email, one)
    const [user] = await harness.db.select().from(schema.staffAuthUsers).where(eq(schema.staffAuthUsers.email, email))
    const [staff] = await harness.db
      .insert(schema.staffUsers)
      .values({ tenantId: one.id, email, name: 'Zoë Probe', role: 'admin', status: 'active', authUserId: user!.id })
      .returning({ id: schema.staffUsers.id })
    try {
      await harness.db.insert(schema.instructors).values({ tenantId: one.id, staffUserId: staff!.id })
      await harness.db.insert(schema.manualPayrollEntries).values(
        Array.from({ length: 80 }, (_, i) => ({
          tenantId: one.id,
          instructorId: staff!.id,
          amountSgd: '12.50',
          label: `Cover — class ${i} ··`,
          entryDate: new Date('2031-05-04T04:00:00Z'),
          createdByStaffId: staff!.id,
        })),
      )
      const path = '/api/v1/portal/admin/finance/export?from=2031-05-01T00:00:00Z&to=2031-05-31T00:00:00Z'
      const plain = Buffer.from(await (await harness.app.request(path, { headers })).arrayBuffer())
      const res = await harness.app.request(path, { headers: { ...headers, 'Accept-Encoding': 'gzip' } })
      assert.equal(res.status, 200)
      assert.equal(res.headers.get('content-encoding'), 'gzip')
      assert.deepEqual([...plain.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'the export starts with a byte-order mark')
      assert.ok(gunzipSync(Buffer.from(await res.arrayBuffer())).equals(plain))
    } finally {
      await harness.db.delete(schema.manualPayrollEntries).where(eq(schema.manualPayrollEntries.instructorId, staff!.id))
      await harness.db.delete(schema.instructors).where(eq(schema.instructors.staffUserId, staff!.id))
      await harness.db.delete(schema.staffUsers).where(eq(schema.staffUsers.id, staff!.id))
      await harness.db.delete(schema.staffAuthUsers).where(eq(schema.staffAuthUsers.id, user!.id))
    }
  })
})
