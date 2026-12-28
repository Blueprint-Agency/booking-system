import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { harnessAddress, integrationTestsEnabled, SKIP_REASON, startTestApp, type TestApp } from './harness'

/** The check a production deploy is kept or rolled back on, against the real app. */
describe('the check after going live', { skip: integrationTestsEnabled ? false : SKIP_REASON }, () => {
  let harness!: TestApp
  let liveProblems!: typeof import('../live-check/check').liveProblems

  before(async () => {
    harness = await startTestApp()
    ;({ liveProblems } = await import('../live-check/check'))
    // Set wherever the API is deployed; without it the webhook can judge no signature.
    process.env.RESEND_WEBHOOK_SECRET = 'whsec_bGl2ZS1jaGVjay10ZXN0'
  })
  after(async () => {
    delete process.env.RESEND_WEBHOOK_SECRET
    await harness?.close()
  })

  type Answer = (path: string, init: RequestInit) => Response | Promise<Response> | null
  /** The app behind `api`, unless `instead` answers first. */
  const check = (instead: Answer = () => null, attempts = 1) => {
    const calls: Array<{ path: string; method: string }> = []
    const asked = (async (url: URL, init: RequestInit) => {
      const path = url.pathname + url.search
      calls.push({ path, method: init.method ?? 'GET' })
      const headers = { ...(init.headers as Record<string, string>), 'X-Forwarded-For': harnessAddress() }
      return (await instead(path, init)) ?? harness.app.request(path, { ...init, headers })
    }) as unknown as typeof fetch
    const slugs = [harness.tenants.one.slug, harness.tenants.two.slug]
    return liveProblems({ api: 'https://api.example.test', slugs, fetch: asked, attempts, waitMs: 0 }).then(r => ({ ...r, calls }))
  }

  test('the app as it is passes, for every studio, and nothing it is asked could write', async () => {
    const { checked, problems, calls } = await check()
    assert.deepEqual(problems, [])
    assert.equal(checked, calls.length)
    assert.ok(checked > 15, `${checked} checks`)
    assert.deepEqual([...new Set(calls.filter(c => c.method !== 'GET').map(c => c.path))], ['/api/v1/webhooks/resend'])
  })

  test('a read that breaks at one studio is a problem, and the words for it name no studio', async () => {
    const { problems } = await check((path, init) =>
      path.endsWith('/packages') && (init.headers as Record<string, string>)['X-Tenant-Slug'] === harness.tenants.two.slug
        ? Response.json({ error: 'internal_error' }, { status: 500 })
        : null,
    )
    assert.deepEqual(problems, ['studio 2: packages: answered 500, not 200'])
  })

  test('so is a page where an answer should be, a door left open, and no answer at all', async () => {
    const { problems } = await check(path => {
      if (path === '/health') return new Response('<html>', { status: 200 })
      if (path === '/api/v1/platform/tenants') return Response.json({ tenants: [] })
      if (path === '/api/v1/webhooks/resend') throw new TypeError('fetch failed')
      return null
    })
    assert.deepEqual(problems, [
      'health: answered 200 without `db`',
      'the super portal hides from strangers: answered 200, not 404',
      'the mail webhook refuses an unsigned event: no answer (TypeError)',
    ])
  })

  test('a call that fails once and then answers is not a problem', async () => {
    let failed = false
    const { problems, checked, calls } = await check(path => {
      if (path !== '/health' || failed) return null
      failed = true
      return new Response('bad gateway', { status: 502 })
    }, 2)
    assert.deepEqual(problems, [])
    assert.equal(calls.length, checked + 1, 'only what failed is asked again')
  })

  test('studios closed for maintenance around the deploy are not a problem', async () => {
    const { problems } = await check((_, init) =>
      (init.headers as Record<string, string>)['X-Tenant-Slug'] ? Response.json({ error: 'maintenance' }, { status: 503 }) : null,
    )
    assert.deepEqual(problems, [])
  })

  test('what was already wrong before the deploy is not held against it, and anything else is', async () => {
    const { newProblems } = await import('../live-check/check')
    const before = 'live-check: studio 1: classes: answered 404, not 200\nlive-check: health: answered 200 without `db`\nlive-check: 2 wrong\n'
    const now = [
      'health: no answer (TimeoutError)',
      'studio 1: classes: answered 500, not 200',
      'studio 1: class-types: answered 500, not 200',
      'studio 2: classes: answered 404, not 200',
    ]
    assert.deepEqual(newProblems(before, now), now.slice(2))
    assert.deepEqual(newProblems('', now), now)
  })
})
