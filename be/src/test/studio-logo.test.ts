import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { eq, sql } from 'drizzle-orm'
import { frontendOrigin, integrationTestsEnabled, SKIP_REASON, startTestApp, type TestApp } from './harness'
import { memberFixtures, type Staff, type Tenant } from './member-fixtures'
import { withEnv } from './with-env'

const PUBLIC_HOST = 'https://logo.cdn.test'

/** One transparent pixel: the smallest whole PNG. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
)

/** A JPEG's skeleton: start, a frame header of this size, a scan, and its end marker unless cut short. */
const jpeg = (width: number, height: number, { cutShort = false } = {}) =>
  Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    Buffer.from([0xff, 0xc0, 0x00, 0x0b, 0x08, height >> 8, height & 0xff, width >> 8, width & 0xff, 0x01, 0x01, 0x11, 0x00]),
    Buffer.from([0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0x12, 0x34]),
    ...(cutShort ? [] : [Buffer.from([0xff, 0xd9])]),
  ])

/**
 * A studio's logo, uploaded by its admin on the Business details page and read
 * by both apps through the public tenant lookup. Storage is faked in memory.
 *
 * Written from the TEN rows of the Scenario Inventory
 * (`docs/md/test-scenarios.md`).
 */
describe('a studio’s logo over HTTP', { skip: integrationTestsEnabled ? false : SKIP_REASON }, () => {
  withEnv({
    R2_BUCKET_NAME: 'logo-test-bucket',
    R2_ACCOUNT_ID: 'logo-test-account',
    R2_ACCESS_KEY_ID: 'logo-test-key',
    R2_SECRET_ACCESS_KEY: 'logo-test-secret',
    R2_PUBLIC_URL: PUBLIC_HOST,
  })

  const DOMAIN = `studio-logo-${Date.now().toString(36)}.test`
  const LOGO_PATH = '/api/v1/portal/admin/settings/logo'

  let harness!: TestApp
  let schema!: typeof import('../db/schema')
  let fixtures!: ReturnType<typeof memberFixtures>
  let one!: Tenant
  let two!: Tenant
  let admin!: Staff
  let adminAtTwo!: Staff
  let instructor!: Staff
  let stored: { key: string; type: string }[] = []
  let restoreStorage: () => void = () => {}
  /** What each fixture studio had, put back afterwards: other files read it. */
  const logosBefore = new Map<string, string | null>()

  type Reply = { status: number; body: Record<string, any> }
  const reply = async (res: Response): Promise<Reply> => {
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : {} }
  }

  const upload = async (by: Staff, bytes: Uint8Array, type = 'image/png'): Promise<Reply> => {
    const form = new FormData()
    form.set('file', new File([new Uint8Array(bytes)], 'logo', { type }))
    return reply(await harness.app.request(LOGO_PATH, { method: 'POST', headers: by.headers, body: form }))
  }
  const read = async (by: Staff) => reply(await harness.app.request(LOGO_PATH, { headers: by.headers }))
  const remove = async (by: Staff) =>
    reply(await harness.app.request(LOGO_PATH, { method: 'DELETE', headers: by.headers }))

  /** The logo the studio's own apps draw. */
  const publicLogo = async (at: Tenant): Promise<string | null> => {
    const res = await reply(
      await harness.app.request(`/api/v1/public/tenants/by-slug/${at.slug}`, {
        headers: { 'X-Tenant-Slug': at.slug, Origin: frontendOrigin('client', at) },
      }),
    )
    assert.equal(res.status, 200)
    return res.body.settings.logo_url
  }

  before(async () => {
    harness = await startTestApp()
    schema = await import('../db/schema')
    fixtures = memberFixtures(harness, schema, DOMAIN)
    one = harness.tenants.one
    two = harness.tenants.two
    for (const { id } of [one, two]) {
      const [row] = await harness.db
        .select({ logoUrl: schema.tenantSettings.logoUrl })
        .from(schema.tenantSettings)
        .where(eq(schema.tenantSettings.tenantId, id))
      logosBefore.set(id, row?.logoUrl ?? null)
    }

    const r2Module = await import('../lib/r2')
    const originalSend = r2Module.r2.send
    r2Module.r2.send = (async (command: { input: { Key: string; ContentType: string } }) => {
      stored.push({ key: command.input.Key, type: command.input.ContentType })
      return {}
    }) as unknown as typeof r2Module.r2.send
    restoreStorage = () => {
      r2Module.r2.send = originalSend
    }

    admin = await fixtures.staffAt(one, fixtures.at('admin'), 'admin')
    adminAtTwo = await fixtures.staffAt(two, fixtures.at('admin-two'), 'admin')
    instructor = await fixtures.staffAt(one, fixtures.at('instructor'), 'instructor')
  })

  after(async () => {
    if (!harness) return
    try {
      restoreStorage()
      for (const [id, logoUrl] of logosBefore) {
        await harness.db.update(schema.tenantSettings).set({ logoUrl }).where(eq(schema.tenantSettings.tenantId, id))
      }
      const ours = `%@${DOMAIN}`
      await harness.db.execute(
        sql`DELETE FROM audit_log WHERE actor_staff_id IN (SELECT id FROM staff_users WHERE email LIKE ${ours})`,
      )
      await harness.db.execute(sql`DELETE FROM staff_users WHERE email LIKE ${ours}`)
      await harness.db.execute(sql`DELETE FROM staff_auth_users WHERE email LIKE ${ours}`)
    } finally {
      await harness.close()
    }
  })

  test('TEN-147 an admin uploads the studio’s logo and its apps draw it at once, replaces it, and takes it down; another studio’s is untouched', async () => {
    const theirs = await publicLogo(two)

    const first = await upload(admin, PNG)
    assert.equal(first.status, 200, JSON.stringify(first.body))
    assert.match(first.body.logo_url, new RegExp(`^${PUBLIC_HOST}/t/${one.id}/branding/logo-[0-9a-f-]{36}\\.png$`))
    assert.deepEqual(stored.at(-1), { key: first.body.logo_url.slice(PUBLIC_HOST.length + 1), type: 'image/png' })
    assert.deepEqual((await read(admin)).body, first.body)
    assert.equal(await publicLogo(one), first.body.logo_url, 'not the logo cached before the upload')

    const second = await upload(admin, jpeg(400, 100), 'image/jpeg')
    assert.match(second.body.logo_url, /\.jpg$/)
    assert.notEqual(second.body.logo_url, first.body.logo_url, 'a new address, so no cache shows the old one')
    assert.equal(await publicLogo(one), second.body.logo_url)

    assert.equal(await publicLogo(two), theirs)
    assert.equal((await read(adminAtTwo)).body.logo_url, theirs)

    assert.deepEqual(await remove(admin), { status: 200, body: { logo_url: null } })
    assert.equal((await read(admin)).body.logo_url, null)
    assert.equal(await publicLogo(one), null)
  })

  test('TEN-148 a logo that is not a readable PNG or JPG of at most 2MB is refused in a sentence, an instructor is refused, and nothing changes', async () => {
    const before = (await upload(admin, PNG)).body.logo_url
    stored = []

    const webp = await upload(admin, PNG, 'image/webp')
    assert.equal(webp.status, 400)
    assert.equal(webp.body.error, 'image_type_not_allowed')
    assert.equal(webp.body.message, 'A logo must be a PNG or JPG picture.')

    const notAPicture = await upload(admin, Buffer.from('not a picture at all'))
    assert.equal(notAPicture.status, 400)
    assert.equal(notAPicture.body.error, 'image_type_not_allowed')

    for (const [what, bytes] of [
      ['only a JPEG’s first bytes', Buffer.from([0xff, 0xd8, 0xff, 0x41, 0x42])],
      ['a JPEG cut short', jpeg(400, 100, { cutShort: true })],
      ['a JPEG over the pixel limit', jpeg(8000, 8000)],
    ] as const) {
      const refused = await upload(admin, bytes, 'image/jpeg')
      assert.equal(refused.status, 400, what)
      assert.equal(refused.body.error, 'image_type_not_allowed', what)
    }

    const empty = await upload(admin, new Uint8Array())
    assert.equal(empty.status, 400)
    assert.equal(empty.body.error, 'image_empty')

    const tooLarge = await upload(admin, new Uint8Array(2 * 1024 * 1024 + 1))
    assert.equal(tooLarge.body.error, 'image_too_large')
    assert.equal(tooLarge.body.message, 'A logo can be at most 2MB.')

    for (const refused of [await upload(instructor, PNG), await remove(instructor), await read(instructor)]) {
      assert.equal(refused.status, 403)
    }

    assert.deepEqual(stored, [], 'nothing refused was stored')
    assert.equal((await read(admin)).body.logo_url, before)
  })
})
