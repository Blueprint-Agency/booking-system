import { expect, test, type APIRequestContext, type Browser, type Page } from '@playwright/test'
import { signInStaff, staffHeaders, studio } from '../src/studio'

/**
 * Journeys: what the staff portal asks for ahead of a page is what the page uses.
 *
 * The document sends a page's reads before the page's own scripts are there
 * (`fe-portal/src/lib/page-reads.ts` says which). Nothing else ties that list to
 * the pages: one that stops making a read, or asks with another query, would
 * leave a request nobody uses and send its own beside it. So every address on
 * the list is opened here, and nothing sent early may be left over, nor any read
 * asked for twice. A unit test in the portal holds the two lists of addresses
 * together.
 */

const ADMIN = [
  '/admin/schedule',
  '/admin/check-in',
  '/admin/pt-requests',
  '/admin/classpass',
  '/admin/rooms',
  '/admin/customers',
  '/admin/customers/:id',
  '/admin/corporate-requests',
  '/admin/paynow',
  '/admin/purchases',
  '/admin/receipts',
  '/admin/classes',
  '/admin/private-sessions',
  '/admin/workshops',
  '/admin/workshops/:id/edit',
  '/admin/packages/corporate',
  '/admin/packages/corporate/new',
  '/admin/packages/promo-codes',
  '/admin/packages/promo-codes/new',
  '/admin/merch',
  '/admin/staff',
  '/admin/leave',
  '/admin/my-leave',
  '/admin/class-types',
  '/admin/entities',
  '/admin/policy',
  '/admin/business-details',
  '/admin/paynow-settings',
  '/admin/locations',
  '/admin/schedule/class/:id',
  '/admin/schedule/pt/:id',
  '/admin/schedule/new/class',
  '/admin/schedule/new/workshop',
  '/admin/schedule/workshop/:id/edit',
]
const INSTRUCTOR = [
  '/instructor/schedule',
  '/instructor/check-in',
  '/instructor/pt-requests',
  '/instructor/leave',
  '/instructor/payroll',
  '/instructor/profile',
  '/instructor/schedule/new/class',
]

/** What the reads before a page's own are: who is signed in, and the staff member. */
const SHELL = ['/auth/staff/get-session', '/portal/auth/me']

type Early = { __earlyReads?: { reads: Record<string, unknown> } }

/** Signs in once and hands back how to open each address in a tab of its own, as somebody who was here before. */
async function opener(browser: Browser, person: { email: string }) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } })
  const first = await context.newPage()
  await signInStaff(first, person)
  await first.waitForURL(/\/(admin|instructor)\//)
  // The location this browser remembers, which some reads name.
  await first.waitForLoadState('networkidle')
  await first.close()
  return { context, open: () => context.newPage() }
}

/** Opens `path`, lets it finish, and says what was asked of the API and what was sent early and left over. */
async function visit(page: Page, path: string) {
  const { api, portal } = studio().urls
  const asked: string[] = []
  page.on('request', request => {
    if (request.method() === 'GET' && request.url().startsWith(api)) asked.push(request.url().slice(api.length))
  })
  await page.goto(`${portal}${path}`)
  await expect(page.getByRole('main')).toBeVisible()
  await expect(page.locator('main [aria-busy="true"]')).toHaveCount(0)
  await page.waitForLoadState('networkidle')
  const left = await page.evaluate(() => Object.keys((window as Early).__earlyReads?.reads ?? { 'no early reads at all': 1 }))
  return { left, twice: asked.filter((url, i) => asked.indexOf(url) !== i), own: asked.filter(url => !SHELL.includes(url)) }
}

/** One of each thing a page is about. */
async function ids(request: APIRequestContext): Promise<Record<string, string>> {
  const { urls, classes } = studio()
  const headers = await staffHeaders(request, 'spareAdmin')
  const read = async <T>(path: string): Promise<T> => {
    const res = await request.get(`${urls.api}/portal/admin/${path}`, { headers })
    expect(res.ok(), `${path}: ${res.status()}`).toBe(true)
    return (await res.json()) as T
  }
  const day = 86_400_000
  const window = new URLSearchParams({
    from: new Date(Date.now() - 30 * day).toISOString(),
    to: new Date(Date.now() + 60 * day).toISOString(),
  })
  const { entries } = await read<{ entries: { kind: string; id: string; workshop_id: string | null }[] }>(`schedule?${window}`)
  const { clients } = await read<{ clients: { id: string }[] }>('clients?page=1&page_size=10')
  const pt = entries.find(e => e.kind === 'pt')
  const workshop = entries.find(e => e.kind === 'workshop')
  expect(clients[0] && pt && workshop, 'the studio has a customer, a private session and a workshop').toBeTruthy()
  return {
    '/admin/customers/': clients[0]!.id,
    '/admin/schedule/class/': classes.staffWaitlist.id,
    '/admin/schedule/pt/': pt!.id,
    '/admin/schedule/workshop/': workshop!.workshop_id ?? workshop!.id,
    '/admin/workshops/': workshop!.workshop_id ?? workshop!.id,
  }
}

test('ADM-37 every page the portal reads ahead for uses what was read, and asks for nothing twice', async ({ browser, request }) => {
  test.setTimeout(240_000)
  const { staff } = studio()
  const of = await ids(request)
  for (const [person, addresses] of [
    [staff.admin, ADMIN],
    [staff.instructor, INSTRUCTOR],
  ] as const) {
    const { context, open } = await opener(browser, person)
    try {
      for (const address of addresses) {
        const path = address.replace(/^(.*\/):id/, (_, before: string) => before + of[before])
        const page = await open()
        const { left, twice, own } = await visit(page, path)
        expect.soft(left, `${address}: sent early and used by nobody`).toEqual([])
        expect.soft(twice, `${address}: asked for twice`).toEqual([])
        expect.soft(own.length, `${address}: read something`).toBeGreaterThan(0)
        await page.close()
      }
    } finally {
      await context.close()
    }
  }
})

test('ADM-38 a page asks for its data before any of its scripts has arrived', async ({ browser, request }) => {
  const customer = (await ids(request))['/admin/customers/']!
  const { context, open } = await opener(browser, studio().staff.admin)
  try {
    const page = await open()
    await page.route('**/_next/static/**/*.js', route => route.abort())
    const asked = page.waitForRequest(r => r.method() === 'GET' && r.url().endsWith(`/portal/admin/clients/${customer}`))
    await page.goto(`${studio().urls.portal}/admin/customers/${customer}`)
    await asked
  } finally {
    await context.close()
  }
})
