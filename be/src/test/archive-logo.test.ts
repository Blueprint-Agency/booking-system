import assert from 'node:assert/strict'
import { after, before, beforeEach, describe, test } from 'node:test'
import { sql } from 'drizzle-orm'
import { integrationTestsEnabled, SKIP_REASON, startTestApp, type TestApp } from './harness'
import { withEnv } from './with-env'

const PUBLIC_HOST = 'https://archive-logo.cdn.test'

/** One transparent pixel: the smallest whole PNG. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
)

/**
 * A studio's archive names its logo, which is a file in that studio's own
 * folder. Importing it anywhere else copies the picture into the target's
 * folder, so the logo comes with the studio and does not go when the source is
 * deleted. Storage is faked in memory; every studio here is invented.
 */
describe('importing an archive brings the studio’s logo', { skip: integrationTestsEnabled ? false : SKIP_REASON }, () => {
  withEnv({
    R2_BUCKET_NAME: 'archive-logo-bucket',
    R2_ACCOUNT_ID: 'archive-logo-account',
    R2_ACCESS_KEY_ID: 'archive-logo-key',
    R2_SECRET_ACCESS_KEY: 'archive-logo-secret',
    R2_PUBLIC_URL: PUBLIC_HOST,
  })

  const run = Date.now().toString(36)
  let harness!: TestApp
  let transfer!: typeof import('../services/tenants/transfer')
  let r2!: typeof import('../lib/r2')
  let restoreStorage: () => void = () => {}
  let studios = 0
  const bucket = new Map<string, Buffer>()
  let reads: string[] = []
  let broken: 'read' | 'write' | null = null

  before(async () => {
    harness = await startTestApp()
    transfer = await import('../services/tenants/transfer')
    r2 = await import('../lib/r2')
    const original = r2.r2.send
    r2.r2.send = (async (command: { constructor: { name: string }; input: Record<string, any> }) => {
      const { input } = command
      switch (command.constructor.name) {
        case 'PutObjectCommand':
          if (broken === 'write') throw new Error('the bucket refused the write')
          bucket.set(input.Key, Buffer.from(input.Body))
          return {}
        case 'GetObjectCommand': {
          reads.push(input.Key)
          if (broken === 'read') throw new Error('the bucket did not answer')
          const bytes = bucket.get(input.Key)
          if (!bytes) throw Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey' })
          return { ContentLength: bytes.length, Body: (async function* () { yield bytes })() }
        }
        case 'DeleteObjectCommand':
          bucket.delete(input.Key)
          return {}
        case 'ListObjectsV2Command':
          return { Contents: [...bucket.keys()].filter(k => k.startsWith(input.Prefix)).map(Key => ({ Key })) }
        case 'DeleteObjectsCommand':
          for (const { Key } of input.Delete.Objects) bucket.delete(Key)
          return {}
        default:
          throw new Error(`unexpected ${command.constructor.name}`)
      }
    }) as unknown as typeof r2.r2.send
    restoreStorage = () => {
      r2.r2.send = original
    }
  })

  beforeEach(() => {
    bucket.clear()
    reads = []
    broken = null
  })

  after(async () => {
    restoreStorage()
    await harness?.close()
  })

  async function studio(): Promise<{ id: string; slug: string }> {
    const slug = `archlogo-${run}-${++studios}`
    const [row] = await harness.db.execute<{ id: string }>(sql`
      INSERT INTO tenants (slug, name, timezone, status) VALUES (${slug}, ${`Studio ${slug}`}, 'Asia/Singapore', 'active') RETURNING id
    `)
    return { id: row!.id, slug }
  }
  const logoOf = async (id: string) => {
    const [row] = await harness.db.execute<{ logo_url: string | null }>(sql`SELECT logo_url FROM tenant_settings WHERE tenant_id = ${id}`)
    return row?.logo_url ?? null
  }
  const setLogo = (id: string, url: string | null) =>
    harness.db.execute(sql`
      INSERT INTO tenant_settings (tenant_id, display_name, business_name, logo_url) VALUES (${id}, 'Northwind', 'Northwind', ${url})
      ON CONFLICT (tenant_id) DO UPDATE SET logo_url = excluded.logo_url
    `)

  /** A studio whose logo is this file in its own folder, and its archive. */
  async function source(bytes: Buffer | null = PNG, file = 'branding/logo-1.png') {
    const from = await studio()
    const key = `t/${from.id}/${file}`
    if (bytes) bucket.set(key, bytes)
    await setLogo(from.id, `${PUBLIC_HOST}/${key}`)
    return { ...from, key, archive: await transfer.exportTenant(from.id) }
  }
  const under = (id: string) => [...bucket.keys()].filter(k => k.startsWith(`t/${id}/`))
  const byHand = /upload it by hand on the studio’s Business details page/

  test('TEN-162 the picture is copied into the studio’s own folder, and is still there when the source is deleted', async () => {
    const from = await source()
    const to = await studio()
    const summary = await transfer.importTenant(to.id, from.archive)

    const url = (await logoOf(to.id))!
    assert.match(url, new RegExp(`^${PUBLIC_HOST}/t/${to.id}/branding/logo-[0-9a-f-]{36}\\.png$`))
    assert.equal(summary.logoLeftOut, null)

    await r2.deleteObjectsUnder(`t/${from.id}/`)
    assert.deepEqual(under(from.id), [])
    assert.ok(bucket.get(url.slice(PUBLIC_HOST.length + 1))!.equals(PNG))
  })

  test('TEN-162 a replace brings the logo to a studio with none, and leaves one that has its own alone', async () => {
    const from = await source()
    const bare = await studio()
    await transfer.importTenant(bare.id, from.archive, undefined, { mode: 'replace', confirmSlug: bare.slug, by: 'operator@platform.test' })
    assert.match((await logoOf(bare.id))!, new RegExp(`/t/${bare.id}/branding/logo-`))

    const branded = await studio()
    const own = `${PUBLIC_HOST}/t/${branded.id}/branding/logo-own.png`
    await setLogo(branded.id, own)
    reads = []
    await transfer.importTenant(branded.id, from.archive, undefined, { mode: 'replace', confirmSlug: branded.slug, by: 'operator@platform.test' })
    assert.equal(await logoOf(branded.id), own)
    assert.deepEqual([reads, under(branded.id)], [[], []], 'nothing was copied to be thrown away')
  })

  test('TEN-160 only a logo in our own bucket is read: another host, or another file of a studio’s, is not', async t => {
    const fetched = t.mock.method(globalThis, 'fetch', async () => {
      throw new Error('nothing is fetched over HTTP')
    })
    const from = await studio()
    for (const url of [
      `https://elsewhere.test/t/${from.id}/branding/logo-1.png`,
      `${PUBLIC_HOST}.elsewhere.test/t/${from.id}/branding/logo-1.png`,
      `${PUBLIC_HOST}/t/${from.id}/supporting-documents/letter.png`,
      `${PUBLIC_HOST}/t/${from.id}/branding/../avatars/face.png`,
    ]) {
      await setLogo(from.id, url)
      const to = await studio()
      const summary = await transfer.importTenant(to.id, await transfer.exportTenant(from.id))
      assert.equal(await logoOf(to.id), null, url)
      assert.match(summary.logoLeftOut!, byHand)
    }
    assert.deepEqual(reads, [])
    assert.equal(fetched.mock.callCount(), 0)
  })

  test('TEN-160 a file too large, or not a picture, is refused as an upload of it would be, and the import still succeeds', async () => {
    for (const bytes of [Buffer.concat([PNG, Buffer.alloc(2 * 1024 * 1024)]), Buffer.from('<svg onload="alert(1)"/>'), Buffer.alloc(0)]) {
      const from = await source(bytes)
      const to = await studio()
      const summary = await transfer.importTenant(to.id, from.archive)
      assert.equal(await logoOf(to.id), null)
      assert.match(summary.logoLeftOut!, byHand)
      assert.deepEqual(under(to.id), [])
    }
  })

  test('TEN-161 storage that fails, or is not set up, does not fail the import: it says to upload the logo by hand', async () => {
    const from = await source()
    for (const how of ['read', 'write'] as const) {
      broken = how
      const to = await studio()
      const summary = await transfer.importTenant(to.id, from.archive)
      assert.equal(summary.written.tenant_settings, 1)
      assert.equal(await logoOf(to.id), null)
      assert.match(summary.logoLeftOut!, byHand)
    }
    broken = null

    const host = process.env.R2_BUCKET_NAME
    delete process.env.R2_BUCKET_NAME
    try {
      const to = await studio()
      assert.match((await transfer.importTenant(to.id, from.archive)).logoLeftOut!, byHand)
      assert.equal(await logoOf(to.id), null)
    } finally {
      process.env.R2_BUCKET_NAME = host
    }
  })

  test('TEN-161 an import that fails after the copy leaves no picture behind', async () => {
    const from = await source()
    const to = await studio()
    await harness.db.execute(sql`INSERT INTO locations (tenant_id, name) VALUES (${to.id}, 'Already here')`)
    await assert.rejects(transfer.importTenant(to.id, from.archive), (err: { code?: string }) => err.code === 'import_refused')
    assert.deepEqual(under(to.id), [])
    assert.ok(bucket.has(from.key), 'and the source keeps its own')
  })
})
