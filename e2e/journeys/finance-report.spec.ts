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
test.beforeEach(({ page }) => holdAdminSession(page, admin))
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

const LONG = 130
type Ledger = { whole: 'answer' | 'hold' | 'fail'; release: () => void; wholeReads: number; pay: (number | null)[] }

/** 130 sessions, of which a list opens on the first 100. Reading them all waits, fails or answers, as the test says. */
async function longReport(page: Page): Promise<Ledger> {
  const held: (() => void)[] = []
  const ledger: Ledger = { whole: 'answer', wholeReads: 0, pay: Array.from({ length: LONG }, () => 50), release: () => held.splice(0).forEach(go => go()) }
  const api = `${studio().urls.api}/portal/admin/finance`
  await page.route(url => url.href.startsWith(`${api}?`), async route => {
    const query = new URL(route.request().url()).searchParams
    const rows = ledger.pay.map((pay_sgd, i) => ({
      kind: 'instructor_pay', type: 'class', id: `00000000-0000-4000-8000-000000000${String(i + 1).padStart(3, '0')}`, occurred_at: new Date(Date.UTC(2026, 11, 28) - i * 3_600_000).toISOString(),
      ends_at: null, variant: `Class ${i + 1}`, user_name: 'Anya', location_id: null, location_name: null, unattributed: true, list_price_sgd: null, paid_sgd: null, discount_sgd: null,
      promo_code: null, refunded: false, complimentary: false, paid_through: [], instructor_id: 'i-1', instructor_name: 'Anya', pay_sgd,
      unpriced: false, pay_kind: 'class', class_type_id: null, session_type: null, duration_minutes: 60, editable: true,
    }))
    if (query.get('sort') === 'amount') rows.reverse()
    const first = Number(query.get('rows') ?? 0)
    if (first) return route.fulfill({ json: { ...NO_FIGURES, rows: rows.slice(0, first), row_count: LONG, lists: { sales: false, pay: true }, unpriced_count: 0 } })
    ledger.wholeReads++
    if (ledger.whole === 'fail') return route.fulfill({ status: 500, json: { error: 'internal' } })
    if (ledger.whole === 'hold') await new Promise<void>(go => held.push(go))
    return route.fulfill({ json: { ...NO_FIGURES, rows, unpriced_count: 0 } })
  })
  await page.route(`${api}/pay/class/**`, route => {
    const i = Number(route.request().url().slice(-3)) - 1
    const { instructor_pay_sgd: amount, expected_pay_sgd: seen } = route.request().postDataJSON() as { instructor_pay_sgd: number; expected_pay_sgd: number }
    // As the backend does: an amount nobody here has seen is not written over.
    if (ledger.pay[i] !== seen && ledger.pay[i] !== amount) return route.fulfill({ status: 409, json: { error: 'pay_changed', current_pay_sgd: ledger.pay[i] } })
    ledger.pay[i] = amount
    return route.fulfill({ json: { ok: true } })
  })
  return ledger
}

const pages = (page: Page) => page.getByRole('navigation', { name: 'Transactions pages' })
const next = (page: Page) => page.getByRole('button', { name: 'Next page' })
const longBox = (page: Page, n: number) => box(page, `Class ${n},`)
/** The last of the pages a list opens with: rows 76 to 100. */
async function toPageFour(page: Page) {
  for (const n of [2, 3, 4]) {
    await next(page).click()
    await expect(pages(page)).toContainText(`${n} / 6`)
  }
}

test('FIN-165 Report opens on the first 100 rows and turns past them once the rest is in, with the focus still on Next', async ({ page }) => {
  const ledger = await longReport(page)
  await openReport(page)
  await expect(page.getByText('130 transactions')).toBeVisible()
  await toPageFour(page)
  expect(ledger.wholeReads).toBe(0)
  ledger.whole = 'hold'
  await next(page).focus()
  await page.keyboard.press('Enter')
  await expect.poll(() => ledger.wholeReads).toBe(1)
  await expect(next(page)).toBeFocused()
  // A second press while it waits neither asks again nor skips a page.
  await page.keyboard.press('Enter')
  await expect(pages(page)).toContainText('4 / 6')
  ledger.release()
  await expect(pages(page)).toContainText('5 / 6')
  await expect(next(page)).toBeFocused()
  await expect(longBox(page, 101)).toBeVisible()
  await expect(longBox(page, 100)).toHaveCount(0)
  await page.keyboard.press('Enter')
  await expect(longBox(page, 130)).toBeVisible()
  expect(ledger.wholeReads).toBe(1)
})

test('PAYR-38 pay typed before turning past the rows held is saved, what is no amount is said and kept, and nothing can be typed while it waits', async ({ page }) => {
  const ledger = await longReport(page)
  await openReport(page)
  await toPageFour(page)
  ledger.whole = 'hold'
  await longBox(page, 77).fill('8o')
  await longBox(page, 78).fill('99')
  await next(page).click()
  await expect.poll(() => ledger.pay[77]).toBe(99)
  // The page waits, and its rows with it.
  const waiting = page.getByLabel(/^Pay for Class 79,/)
  await expect(waiting).toBeVisible()
  await waiting.click({ force: true })
  await page.keyboard.type('77')
  await expect(waiting).toHaveValue('50.00')
  // The save reads the list again, and either answer may turn the page.
  await expect.poll(() => ledger.wholeReads).toBe(2)
  ledger.whole = 'answer'
  ledger.release()
  await expect(pages(page)).toContainText('5 / 6')
  await expect(page.getByText(/^Pay for Class 77, .* was not saved\. You had typed 8o\./)).toBeVisible()
  await page.getByRole('button', { name: 'Previous page' }).click()
  await expect(longBox(page, 77)).toHaveValue('8o')
  await expect(longBox(page, 78)).toHaveValue('99.00')
  await expect(longBox(page, 79)).toHaveValue('50.00')
})

/** "9" typed for Class 3 as another order lands and takes its row away. `back` brings the row back, with what is stored by then. */
async function halfTyped(page: Page) {
  const order = (by: string) => page.getByRole('columnheader', { name: by }).getByRole('button')
  await expect(longBox(page, 3)).toBeVisible()
  let land = () => {}
  await page.route(url => url.pathname.endsWith('/portal/admin/finance') && url.searchParams.get('sort') === 'amount', async route => {
    await new Promise<void>(go => (land = go))
    await route.fallback()
  })
  const sorted = page.waitForRequest(r => r.url().includes('sort=amount'))
  await order('Amount').click()
  await sorted
  await longBox(page, 3).fill('9')
  land()
  await expect(longBox(page, 130)).toBeVisible()
  await expect(page.getByText(/^Pay for Class 3, .* was not saved\. You had typed 9\./)).toBeVisible()
  return async () => {
    await order('Date').click()
    await expect(longBox(page, 3)).toHaveValue('9')
    return page.getByRole('row').filter({ has: longBox(page, 3) })
  }
}
/** Down the list by Enter: into Class 3's box from the one above, and out of it. */
async function enterPast(page: Page) {
  await longBox(page, 2).focus()
  await page.keyboard.press('Enter')
  await expect(longBox(page, 3)).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(longBox(page, 4)).toBeFocused()
  await page.waitForLoadState('networkidle')
}

test('PAYR-38 pay half typed when another list takes its row away is said, is in its box when the row is back, and is saved once it is finished', async ({ page }) => {
  const ledger = await longReport(page)
  await openReport(page)
  const row = await (await halfTyped(page))()
  await expect(row).toContainText('Not saved. The list changed while you were typing.')
  await enterPast(page)
  expect(ledger.pay[2]).toBe(50)
  await expect(longBox(page, 3)).toHaveValue('9')
  await longBox(page, 3).fill('95')
  await longBox(page, 3).press('Enter')
  await expect.poll(() => ledger.pay[2]).toBe(95)
})

test('PAYR-39 kept pay whose amount somebody else has changed comes back as a conflict, and only Save mine writes over theirs', async ({ page }) => {
  const ledger = await longReport(page)
  await openReport(page)
  const back = await halfTyped(page)
  ledger.pay[2] = 70
  const row = await back()
  await expect(row).toContainText(/Someone else changed this to .*70\.00/)
  await enterPast(page)
  expect(ledger.pay[2]).toBe(70)
  await row.getByRole('button', { name: 'Save mine' }).click()
  await expect.poll(() => ledger.pay[2]).toBe(9)
})

test('PAYR-39 Try again on kept pay does not write over a change made since the row came back', async ({ page }) => {
  const ledger = await longReport(page)
  await openReport(page)
  const row = await (await halfTyped(page))()
  ledger.pay[2] = 70
  await row.getByRole('button', { name: 'Try again' }).click()
  await expect(row).toContainText(/Someone else changed this to .*70\.00/)
  expect(ledger.pay[2]).toBe(70)
  await row.getByRole('button', { name: 'Keep theirs' }).click()
  await expect(longBox(page, 3)).toHaveValue('70.00')
})

test('PAYR-40 Enter passes a refused save by, and only Save mine writes over the other amount', async ({ page }) => {
  const ledger = await longReport(page)
  await openReport(page)
  await expect(longBox(page, 3)).toBeVisible()
  ledger.pay[2] = 70
  await longBox(page, 3).fill('60')
  await longBox(page, 3).press('Enter')
  const row = page.getByRole('row').filter({ has: longBox(page, 3) })
  await expect(row).toContainText(/Someone else changed this to .*70\.00/)
  await enterPast(page)
  expect(ledger.pay[2]).toBe(70)
  await expect(longBox(page, 3)).toHaveValue('60')
  await row.getByRole('button', { name: 'Save mine' }).click()
  await expect(row).toContainText(/Saved, was .*70\.00/)
  expect(ledger.pay[2]).toBe(60)
})

test('PAYR-41 Undo takes back the admin’s own save, and never an amount somebody else has stored since', async ({ page }) => {
  const ledger = await longReport(page)
  await openReport(page)
  const row = (n: number) => page.getByRole('row').filter({ has: longBox(page, n) })
  const set = async (n: number, amount: string) => {
    await longBox(page, n).fill(amount)
    await longBox(page, n).press('Enter')
    await expect(row(n)).toContainText('Saved, was')
  }
  const undo = (n: number) => row(n).getByRole('button', { name: 'Undo' })

  await set(3, '45')
  await undo(3).click()
  await expect(row(3)).toContainText('Change undone.')
  expect(ledger.pay[2]).toBe(50)

  // Changed since, and the list does not know: Undo is refused.
  await set(3, '45')
  ledger.pay[2] = 70
  await undo(3).click()
  await expect(row(3)).toContainText(/Someone else changed this to .*70\.00/)
  expect(ledger.pay[2]).toBe(70)

  // Changed since, and another save has read the list again: there is none to press.
  await set(5, '45')
  ledger.pay[4] = 80
  await set(6, '45')
  await expect(longBox(page, 5)).toHaveValue('80.00')
  await expect(row(5)).not.toContainText('Saved')
  await expect(undo(5)).toHaveCount(0)
  await expect(undo(6)).toBeVisible()

  // The same of an Undo, and of a conflict the other admin ends by storing the same amount: the 50 that Undo asked for on row 3.
  await undo(6).click()
  await expect(row(6)).toContainText('Change undone.')
  await expect(row(3)).toContainText('Someone else changed this')
  ledger.pay[5] = 90
  ledger.pay[2] = 50
  await set(7, '45')
  await expect(longBox(page, 6)).toHaveValue('90.00')
  await expect(row(6)).not.toContainText('Change undone.')
  await expect(longBox(page, 3)).toHaveValue('50.00')
  await expect(row(3)).not.toContainText('Not saved.')
})

test('FIN-166 when the rest of the rows cannot be read the page stays, a save does not turn it, and Try again goes on to the page asked for', async ({ page }) => {
  const ledger = await longReport(page)
  await openReport(page)
  await toPageFour(page)
  ledger.whole = 'fail'
  const failed = page.getByText("Couldn't load the rest of the report.")
  await next(page).click()
  await expect(failed).toBeVisible()
  await expect(pages(page)).toContainText('4 / 6')
  await expect(page.getByText("Couldn't load the latest amounts.")).toHaveCount(0)

  ledger.whole = 'answer'
  await longBox(page, 80).fill('61')
  await longBox(page, 80).press('Enter')
  await expect.poll(() => ledger.pay[79]).toBe(61)
  await expect(failed).toHaveCount(0)
  await page.waitForLoadState('networkidle')
  await expect(pages(page)).toContainText('4 / 6')
  await expect(longBox(page, 81)).toBeFocused()

  // Opened again, so that the rest is still to be read.
  await openReport(page)
  await toPageFour(page)
  ledger.whole = 'fail'
  await next(page).click()
  await expect(failed).toBeVisible()
  ledger.whole = 'answer'
  await page.getByRole('button', { name: 'Try loading the rest of the report again' }).click()
  await expect(pages(page)).toContainText('5 / 6')
  await expect(next(page)).toBeFocused()
  await expect(longBox(page, 101)).toBeVisible()

  // Another page size has other pages, so there is no page left to go on to.
  await openReport(page)
  await toPageFour(page)
  ledger.whole = 'fail'
  await next(page).click()
  await expect(failed).toBeVisible()
  await page.getByRole('combobox', { name: 'Transactions per page' }).click()
  await page.getByRole('option', { name: '50', exact: true }).click()
  await expect(pages(page)).toContainText('1 / 3')
  await expect(failed).toHaveCount(0)
  ledger.whole = 'answer'
  await next(page).click()
  await next(page).click()
  await expect(pages(page)).toContainText('3 / 3')
  await expect(longBox(page, 101)).toBeVisible()
})

test('FIN-167 the item of a pay row opens its class in a new tab, and leaves the report as it was', async ({ page }) => {
  await threeToSet(page)
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 800 })
    await openReport(page)
    await box(page, 'Hatha').fill('8o')
    const row = page.getByRole('row').filter({ has: box(page, 'Hatha') })
    const opened = page.waitForEvent('popup')
    await row.getByRole('link', { name: 'Hatha (opens in a new tab)' }).click()
    const session = await opened
    await expect(session).toHaveURL(/\/admin\/schedule\/class\/00000000-0000-4000-8000-000000000000$/)
    await session.close()
    await expect(row.getByRole('button', { expanded: false })).toBeVisible()
    await expect(box(page, 'Hatha')).toHaveValue('8o')
  }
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
  await expect(outside.getByRole('option').first()).toHaveText('All')
  await outside.getByRole('option', { name: 'PayNow', exact: true }).click()
  await expect(paid).toContainText('PayNow, outside the app')
  await expect(page.getByText('Couldn\'t load the report.')).toBeVisible()
  expect([asked.at(-1)!.get('through'), asked.at(-1)!.get('method')]).toEqual(['outside', 'paynow'])
})

test('FIN-163 a line of the summary that is no choice of the filters is named by its dropdown, and Clear filters takes it off', async ({ page }) => {
  await threeToSet(page)
  await openReport(page, 'tab=summary')
  await page.getByRole('region', { name: 'Revenue' }).getByRole('button', { name: /^Non-Stripe payment/ }).click()
  const paid = page.getByRole('combobox', { name: 'Paid with' })
  await expect(paid).toContainText('Non-Stripe payment')
  await expect(page).toHaveURL(/paid=not_stripe/)
  await page.getByRole('button', { name: 'Clear filters' }).click()
  await expect(paid).toContainText('Any payment')
  await expect(page).not.toHaveURL(/paid=/)

  // An address from when Credit was a choice.
  await openReport(page, 'tab=report&type=type:credit')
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
    // A Wednesday: on a Sunday the last 7 days are also This week, which is what the button calls them.
    await page.clock.setFixedTime('2026-12-16T02:00:00Z')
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
