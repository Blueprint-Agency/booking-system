import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'

/**
 * What the CDN's edge function (`cdn/api/asset.ts`) serves, refuses and says
 * about it. The bucket behind it is faked: `asked` is every address fetched.
 */
process.env.R2_ORIGIN = 'https://bucket.example.test'
const { default: handler } = await import('../cdn/api/asset.ts')

let asked = []
let contentType = 'image/png'
beforeEach(() => {
  asked = []
  contentType = 'image/png'
  globalThis.fetch = async url => {
    asked.push(String(url))
    return new Response('bytes', { status: 200, headers: { 'content-type': contentType } })
  }
})

/** A request as Vercel's rewrite hands it on: the path, as the caller typed it, in `key`. */
const get = path => handler(new Request(`https://cdn.example.test/api/asset?key=${path}`))

test('a picture is served from the bucket, cached, and as nothing but what it is', async () => {
  const res = await get('t/studio/workshops/hatha.png')
  assert.equal(res.status, 200)
  assert.deepEqual(asked, ['https://bucket.example.test/t/studio/workshops/hatha.png'])
  assert.equal(res.headers.get('content-type'), 'image/png')
  assert.equal(res.headers.get('cache-control'), 'public, max-age=31536000, immutable')
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(res.headers.get('content-security-policy'), "default-src 'none'; sandbox")
  assert.equal((await get('t/studio/avatars/a.png')).headers.get('cache-control'), 'public, max-age=86400')
})

test('a staff document is not found, however its key is written, and the bucket is not asked', async () => {
  for (const path of [
    't/studio/supporting-documents/a/b/c.pdf',
    'supporting-documents/a/b/c.pdf',
    'medical-certificates/a/b.pdf',
    't/studio/medical-certificates/a/b.pdf',
    't/studio/%73upporting-documents/a/b/c.pdf',
    't%2Fstudio%2Fsupporting-documents%2Fa.pdf',
    't/studio/Supporting-Documents/a.pdf',
    't/studio/./supporting-documents/a.pdf',
    't/studio/supporting-documents',
  ]) {
    const res = await get(path)
    assert.equal(res.status, 404, path)
    assert.equal(res.headers.get('cache-control'), 'no-store', path)
  }
  assert.deepEqual(asked, [])
})

test('a key that could be read a second way is refused, and the bucket is not asked', async () => {
  for (const path of [
    't/studio/%2573upporting-documents/a.pdf',
    't/studio/50%25.png',
    't/studio%5Csupporting-documents%5Ca.pdf',
    't/studio/support%09ing-documents/a.pdf',
    't/studio/support%0Aing-documents/a.pdf',
    't/studio/a%00.png',
    't/studio/a%7F.png',
    't/studio/a.png%3Fx=1',
    't/studio/a%3F.png',
    't/studio/a.png%23top',
    '../a.png',
    '/a.png',
    'a//b.png',
  ]) {
    assert.equal((await get(path)).status, 400, path)
  }
  assert.deepEqual(asked, [])
})

test('an asset has one address: one asked for with a query of the caller’s own is refused, and the bucket is not asked', async () => {
  for (const query of ['&x=1', '&v=', '&key=b.png', '&utm_source=a&utm_medium=b']) {
    assert.equal((await get(`t/studio/a.png${query}`)).status, 400, query)
  }
  assert.deepEqual(asked, [])
})

test('a key that only mentions a document is served', async () => {
  assert.equal((await get('t/studio/workshops/supporting-documents.png')).status, 200)
  assert.equal((await get('t/studio/workshops/caf%C3%A9%20day.png')).status, 200)
})

test('every answer names its own type, a refusal and a miss included', async () => {
  globalThis.fetch = async () => new Response('gone', { status: 404 })
  for (const res of [await get('a.png'), await get('a%25.png'), await get(''), await handler(new Request('https://cdn.example.test/api/asset?key=a', { method: 'POST' }))]) {
    assert.ok(res.status >= 400)
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(res.headers.get('content-security-policy'), "default-src 'none'; sandbox")
  }
})
