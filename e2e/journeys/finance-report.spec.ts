import { expect, test, type Page, type Route } from '@playwright/test'
import { adminHeaders, holdAdminSession, studio } from '../src/studio'

/**
 * Journey: an Admin types pay in Finance's Report quickly, on a slow or failing
 * connection, and moves about while it saves. Nothing typed is lost, no row goes
 * from under the cursor, and the address goes where the browser's buttons and
 * links say.
 *
 * The pay rows, and how long a save takes, are this file's own answers in place
 * of the backend's, which has its own tests: the studio's classes are shared
 * with every other journey, and a slow save cannot be asked of it.
 */

let admin!: Record<string, string>
test.beforeAll(async ({ playwright }) => {
  const desk = await playwright.request.newContext({ extraHTTPHeaders: { 'x-forwarded-for': '198.18.77.63' } })
  admin = await adminHeaders(desk)
  await desk.dispose()
})
/**
 * What every page asks for around the report, asked of the backend once and
 * answered the same after: one person may make 300 calls a minute, and this file
 * opens the page too often for that.
 */
const AROUND = ['auth/me', 'attention/summary', 'admin/locations', 'admin/entities', 'admin/finance/attention', 'admin/finance/processors']
const asked = new Map<string, { status: number; headers: Record<string, string>; body: Buffer }>()
test.beforeEach(async ({ page }) => {
  await holdAdminSession(page, admin)
  await page.route(url => AROUND.some(path => url.pathname.endsWith(`/portal/${path}`)), async route => {
    if (route.request().method() !== 'GET') return route.fallback()
    const url = route.request().url()
    const known = asked.get(url)
    if (known) return route.fulfill(known)
    const answer = await route.fetch()
    const kept = { status: answer.status(), headers: answer.headers(), body: await answer.body() }
    if (answer.ok()) asked.set(url, kept)
    await route.fulfill(kept)
  })
})
// An answer still on its way when a test ends is nobody's.
test.afterEach(({ page }) => page.unrouteAll({ behavior: 'ignoreErrors' }))

const CLASSES = ['Hatha', 'Yin', 'Flow']
const NO_FIGURES = {
  in_sgd: 0, out_sgd: 0, net_sgd: 0, revenue_sgd: 0, instructor_pay_sgd: 0, stripe_fees_sgd: 0, stripe_fees_missing: 0, expenses_sgd: 0, profit_sgd: 0,
  totals: { gross_sgd: 0, discounts_sgd: 0, refunds_sgd: 0, instructor_pay_sgd: 0, net_sgd: 0 },
  instructor_totals: [], edited_pay: [],
}

/** Three sessions with no amount, and a backend that saves one in its own time, or not at all. */
async function threeToSet(page: Page, save: (route: Route, store: () => void) => Promise<void> = async (route, store) => {
  store()
  await route.fulfill({ json: { ok: true } })
}) {
  const pay: (number | null)[] = CLASSES.map(() => null)
  const api = `${studio().urls.api}/portal/admin/finance`
  await page.route(url => url.href.startsWith(`${api}?`), route => {
    const needs = new URL(route.request().url()).searchParams.get('needs_pay') === 'true'
    const rows = CLASSES.map((variant, i) => ({
      kind: 'instructor_pay', type: 'class', id: `00000000-0000-4000-8000-00000000000${i}`, occurred_at: `2026-12-1${i}T02:00:00.000Z`, ends_at: null, variant,
      user_name: 'Anya', location_id: null, location_name: null, unattributed: true, list_price_sgd: null, paid_sgd: null, discount_sgd: null,
      promo_code: null, refunded: false, complimentary: false, paid_through: [], instructor_id: 'i-1', instructor_name: 'Anya', pay_sgd: pay[i],
      unpriced: pay[i] === null, pay_kind: 'class', class_type_id: null, session_type: null, duration_minutes: 60, editable: true,
    })).filter(r => !needs || r.unpriced)
    return route.fulfill({ json: { ...NO_FIGURES, rows, unpriced_count: pay.filter(p => p === null).length } })
  })
  await page.route(`${api}/overview?**`, async route => {
    const answer = await route.fetch()
    await route.fulfill({ response: answer, json: { ...(await answer.json()), unpriced_count: pay.filter(p => p === null).length } })
  })
  await page.route(`${api}/pay/class/**`, route => {
    const i = Number(route.request().url().at(-1))
    return save(route, () => void (pay[i] = (route.request().postDataJSON() as { instructor_pay_sgd: number }).instructor_pay_sgd))
  })
}

const box = (page: Page, name: string) => page.getByRole('textbox', { name: new RegExp(`^Pay for ${name}`) })
const openReport = (page: Page, query = 'tab=report') => page.goto(`${studio().urls.portal}/admin/finance?${query}&from=2026-12-01&to=2026-12-31`)
const tab = (page: Page, name: string) => page.getByRole('tab', { name })

test('PAYR-36 pay typed and not saved is still there after a look at Summary, which says so', async ({ page }) => {
  await threeToSet(page)
  await openReport(page)
  await box(page, 'Hatha').fill('8o')
  await tab(page, 'Summary').click()
  await expect(page.getByText(/pay amount .*not saved/i)).toBeVisible()
  await tab(page, 'Report').click()
  await expect(box(page, 'Hatha')).toHaveValue('8o')
  await expect(page.getByRole('row').filter({ has: box(page, 'Hatha') })).toContainText('Not saved.')
})

test('PAYR-36 a save that fails after the Report is left is said, and what was typed is kept', async ({ page }) => {
  await threeToSet(page, async route => {
    await new Promise(r => setTimeout(r, 800))
    await route.fulfill({ status: 500, json: { error: 'internal' } })
  })
  await openReport(page)
  await box(page, 'Hatha').fill('80')
  await tab(page, 'Summary').click()
  await expect(page.getByText(/^Pay for Hatha, .* was not saved\./)).toBeVisible()
  await tab(page, 'Report').click()
  await expect(box(page, 'Hatha')).toHaveValue('80')
})

test('PAYR-37 amounts typed faster than they save all stay on the list', async ({ page }) => {
  await threeToSet(page, async (route, store) => {
    await new Promise(r => setTimeout(r, 700))
    store()
    await route.fulfill({ json: { ok: true } })
  })
  await openReport(page, 'needs_pay=1')
  // The list stands newest first: Flow, Yin, Hatha.
  await box(page, 'Hatha').fill('41')
  await box(page, 'Hatha').press('Enter')
  await box(page, 'Yin').fill('42')
  await box(page, 'Yin').press('Enter')
  await expect(page.getByText('Saved.')).toHaveCount(2)
  await page.waitForLoadState('networkidle')
  await expect(box(page, 'Hatha')).toHaveValue('41.00')
  await expect(box(page, 'Yin')).toHaveValue('42.00')
  await expect(box(page, 'Flow')).toHaveValue('')
})

test('FIN-151 Report never says every session has an amount while it does not know', async ({ page }) => {
  await threeToSet(page)
  await page.route('**/portal/admin/finance/overview?**', route => route.fulfill({ status: 500, json: { error: 'internal' } }))
  await openReport(page, 'needs_pay=1')
  await expect(box(page, 'Hatha')).toBeVisible()
  await expect(page.getByText('3 sessions need an amount')).toBeVisible()
  await expect(page.getByText('Every session has an amount')).toHaveCount(0)
})

test('FIN-149 an answer without the figures is a list that could not load, still after a look at Summary, and Try again brings it', async ({ page }) => {
  await threeToSet(page)
  // As a backend from before these figures answers.
  let older = true
  await page.route('**/portal/admin/finance?**', route => (older ? route.fulfill({ json: { rows: [], totals: NO_FIGURES.totals, in_sgd: 0, out_sgd: 0 } }) : route.fallback()))
  await openReport(page)
  const failed = page.getByText('Couldn\'t load the report.')
  await expect(failed).toBeVisible()
  await tab(page, 'Summary').click()
  await tab(page, 'Report').click()
  await expect(failed).toBeVisible()
  await expect(page.getByRole('tabpanel')).not.toContainText('NaN')
  older = false
  await page.getByRole('button', { name: 'Try loading the report again' }).click()
  await expect(box(page, 'Hatha')).toBeVisible()
})

test('FIN-159 an address that asks for the rows with no entity opens on all of them, and the filter does not offer it', async ({ page }) => {
  await threeToSet(page)
  const asked: (string | null)[] = []
  page.on('request', r => {
    const url = new URL(r.url())
    if (/\/portal\/admin\/finance(\/overview)?$/.test(url.pathname)) asked.push(url.searchParams.get('entity'))
  })
  for (const name of ['report', 'summary']) {
    await openReport(page, `tab=${name}&entity=none`)
    const entity = page.getByRole('combobox', { name: 'Entity' })
    await expect(entity).toContainText('All entities')
    await entity.click()
    const choices = page.getByRole('listbox').getByRole('option')
    await expect(choices.first()).toHaveText('All entities')
    expect(await choices.count()).toBeGreaterThan(2)
    await expect(choices.filter({ hasText: 'No entity' })).toHaveCount(0)
    await page.keyboard.press('Escape')
    if (name === 'report') await expect(box(page, 'Hatha')).toBeVisible()
    else await expect(page.getByRole('region', { name: 'Expenses' })).toBeVisible()
    await expect(page.getByText(/Couldn.t load/)).toHaveCount(0)
  }
  expect(asked.length).toBeGreaterThan(1)
  expect(asked.filter(Boolean)).toEqual([])
})

test('FIN-160 an older address asking for the rows with no location opens on any location, drops it, and does not offer it', async ({ page }) => {
  await threeToSet(page)
  const asked: (string | null)[] = []
  page.on('request', r => {
    const url = new URL(r.url())
    if (url.pathname.endsWith('/portal/admin/finance')) asked.push(url.searchParams.get('location'))
  })
  await openReport(page, 'tab=report&location=unattributed')
  await expect(box(page, 'Hatha')).toBeVisible()
  const location = page.getByRole('combobox', { name: 'Location' })
  await expect(location).toContainText('Any location')
  await expect(page).not.toHaveURL(/location=/)
  await location.click()
  const choices = page.getByRole('listbox').getByRole('option')
  await expect(choices.first()).toHaveText('Any location')
  expect(await choices.count()).toBeGreaterThan(1)
  await expect(choices.filter({ hasText: 'No location' })).toHaveCount(0)
  await page.keyboard.press('Escape')
  expect(asked.length).toBeGreaterThan(0)
  expect(asked.filter(Boolean)).toEqual([])
  // The rows themselves still say it.
  await page.getByRole('button', { name: /Hatha/ }).click()
  await expect(page.getByRole('definition').filter({ hasText: 'No location' })).toBeVisible()
})

test('FIN-161, FIN-162, FIN-164 two dropdowns say what is listed and where it was paid, and a backend that does not know the second is a list that could not load', async ({ page }) => {
  const asked: URLSearchParams[] = []
  // As a backend from before these choices answers.
  await page.route('**/portal/admin/finance?**', route => {
    const query = new URL(route.request().url()).searchParams
    asked.push(query)
    return ['in_app', 'outside'].includes(query.get('through') ?? '') ? route.fulfill({ status: 400, json: { error: 'invalid_request' } }) : route.fallback()
  })
  await openReport(page)
  const show = page.getByRole('combobox', { name: 'Show' })
  const paid = page.getByRole('combobox', { name: 'Paid with' })
  await expect(show).toContainText('Everything')
  await expect(page.getByRole('combobox', { name: 'Type' })).toHaveCount(0)
  await show.click()
  await page.getByRole('option', { name: 'Merch', exact: true }).click()
  await expect(show).toContainText('Merch')
  await expect.poll(() => asked.at(-1)?.get('category')).toBe('merch')
  expect(asked.at(-1)!.get('side')).toBe('sales')

  await paid.click()
  const outside = page.getByRole('group', { name: /^Outside the app/ })
  await expect(outside).toContainText('Staff typed it in, or it came from the old system')
  await outside.getByRole('option', { name: 'PayNow', exact: true }).click()
  await expect(paid).toContainText('PayNow, outside the app')
  await expect(page.getByText('Couldn\'t load the report.')).toBeVisible()
  expect([asked.at(-1)!.get('through'), asked.at(-1)!.get('method')]).toEqual(['outside', 'paynow'])
  await expect(page.getByText(/^Showing:/)).toHaveCount(0)
})

test('FIN-163 a line of the summary that is no choice of the filters is named over the list, and cleared there', async ({ page }) => {
  await threeToSet(page)
  await openReport(page, 'tab=summary')
  await page.getByRole('region', { name: 'Revenue' }).getByRole('button', { name: /^Not through Stripe/ }).click()
  const paid = page.getByRole('combobox', { name: 'Paid with' })
  const showing = page.getByText('Showing: Not through Stripe')
  await expect(showing).toBeVisible()
  await expect(paid).toContainText('Not through Stripe')
  await expect(page).toHaveURL(/paid=not_stripe/)
  await page.getByRole('button', { name: 'Clear Not through Stripe' }).click()
  await expect(showing).toHaveCount(0)
  await expect(paid).toContainText('Any payment')
  await expect(page).not.toHaveURL(/paid=/)

  // An address from when Credit was a choice.
  await openReport(page, 'tab=report&type=type:credit')
  await expect(page.getByText('Showing: Credit')).toBeVisible()
  await expect(page.getByRole('combobox', { name: 'Show' })).toContainText('Credit')
})

test('FIN-152 Back returns from a line of the summary, and a link followed on the page is followed', async ({ page }) => {
  await threeToSet(page)
  await page.goto(`${studio().urls.portal}/admin/finance?from=2026-12-01&to=2026-12-31`)
  await page.getByRole('region', { name: 'Expenses' }).getByRole('button', { name: /^Instructor pay/ }).click()
  await expect(page.getByRole('combobox', { name: 'Show' })).toContainText('All instructor pay')
  await page.goBack()
  await expect(tab(page, 'Summary')).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByRole('button', { name: /^Period: December 2026/ })).toBeVisible()
  await page.goForward()
  await expect(page.getByRole('combobox', { name: 'Show' })).toContainText('All instructor pay')

  // As the bell's link does, from the page it is for.
  await page.evaluate(() =>
    (window as unknown as { next: { router: { push: (to: string) => void } } }).next.router.push('/admin/finance?needs_pay=1&from=2026-11-01&to=2026-12-31'),
  )
  await expect(page.getByRole('combobox', { name: 'Show' })).toContainText('Needs an amount')
  await expect(page).toHaveURL(/from=2026-11-01/)
  await page.getByRole('link', { name: 'Finance', exact: true }).click()
  await expect(tab(page, 'Summary')).toHaveAttribute('aria-selected', 'true')
})

test('FIN-153 the cursor goes to the first amount to fill in once, when Summary sends somebody for it', async ({ page }) => {
  await threeToSet(page)
  await page.goto(`${studio().urls.portal}/admin/finance?from=2026-12-01&to=2026-12-31`)
  await page.getByRole('region', { name: 'Expenses' }).getByRole('button', { name: 'Add', exact: true }).click()
  await expect(box(page, 'Hatha')).toBeFocused()
  await tab(page, 'Summary').click()
  await tab(page, 'Report').click()
  await expect(box(page, 'Hatha')).toBeVisible()
  await page.waitForTimeout(600)
  await expect(tab(page, 'Report')).toBeFocused()
})

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })

  test('FIN-147 a period that is no month says its dates on its button', async ({ page }) => {
    await page.goto(`${studio().urls.portal}/admin/finance?from=2026-12-03&to=2026-12-09`)
    await expect(page.getByRole('button', { name: 'Period: 3 to 9 Dec 2026' })).toContainText('3 to 9 Dec 2026')
    await page.getByRole('button', { name: /^Period/ }).click()
    await page.getByRole('button', { name: 'Last 7 days' }).click()
    const period = page.getByRole('button', { name: /^Period: Last 7 days, .* to / })
    await expect(period.getByText(/ to /).filter({ visible: true })).toBeVisible()
  })

  test('FIN-154 the way to the sessions that need an amount is big enough for a thumb', async ({ page }) => {
    await threeToSet(page)
    await page.goto(`${studio().urls.portal}/admin/finance?from=2026-12-01&to=2026-12-31`)
    for (const name of ['Add', 'Show them']) {
      const button = page.getByRole('button', { name, exact: true })
      await expect(button).toBeVisible()
      const at = (await button.boundingBox())!
      expect(Math.min(at.height, at.width), `${name} is ${at.width} by ${at.height}`).toBeGreaterThanOrEqual(44)
      if (name === 'Add') await tab(page, 'Report').click()
    }
  })
})
