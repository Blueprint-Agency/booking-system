import { expect, test, type Page } from '@playwright/test'
import { adminHeaders, holdAdminSession, studio } from '../src/studio'

/**
 * Journey: an Admin reads the period's figures over Finance's Report while the
 * list under them is narrowed, paid and cleared. The card is always the whole
 * period's, read again when a filter changes, and the line over the table is the
 * listed rows'.
 *
 * The rows and the figures are this file's own answers in place of the
 * backend's, which has its own tests, so that the two differ, and one can be slow.
 */

let admin!: Record<string, string>
test.beforeAll(async ({ request }) => {
  admin = await adminHeaders(request)
})
test.beforeEach(({ page }) => holdAdminSession(page, admin))
test.afterEach(({ page }) => page.unrouteAll({ behavior: 'ignoreErrors' }))

/** A sale, two sessions with no amount and, where `extra` is set, an entry of extra pay, in a period that holds S$300 of pay besides. */
async function period(page: Page, { extra = 0 } = {}) {
  const state = {
    extra, refunded: 0, overviewReads: 0,
    /** Fails the figures alone. */
    overviewDown: false,
    /** What an answer waits for before it is sent. */
    list: Promise.resolve(), november: Promise.resolve(),
  }
  const pay: (number | null)[] = [null, null]
  const api = `${studio().urls.api}/portal/admin/finance`
  const row = {
    location_id: null, location_name: null, unattributed: true, ends_at: null, list_price_sgd: null, paid_sgd: null, discount_sgd: null, promo_code: null,
    refunded: false, complimentary: false, paid_through: [], instructor_id: null, instructor_name: null, pay_sgd: null, unpriced: false, pay_kind: null,
    class_type_id: null, session_type: null, duration_minutes: null, editable: false,
  }
  const money = () => {
    const paid = pay.reduce<number>((sum, p) => sum + (p ?? 0), state.extra)
    return { paid, unpriced_count: pay.filter(p => p === null).length }
  }
  await page.route(url => url.href.startsWith(`${api}?`), async route => {
    await state.list
    const onlyPay = new URL(route.request().url()).searchParams.get('side') === 'pay'
    const { paid, unpriced_count } = money()
    const anya = { ...row, kind: 'instructor_pay', user_name: 'Anya', instructor_id: 'i-1', instructor_name: 'Anya', editable: true }
    const sale = { ...row, kind: 'purchase', type: 'credit', id: '00000000-0000-4000-8000-000000000009', occurred_at: '2026-12-15T02:00:00.000Z', variant: 'Ten pack', user_name: 'Mia', list_price_sgd: 250, paid_sgd: 250, discount_sgd: 0 }
    const entry = { ...anya, type: 'manual', id: '00000000-0000-4000-8000-000000000008', occurred_at: '2026-12-14T02:00:00.000Z', variant: 'Cover', pay_sgd: state.extra, pay_kind: 'manual' }
    const sessions = pay.map((pay_sgd, i) => ({
      ...anya, type: 'class', id: `00000000-0000-4000-8000-00000000000${i}`, occurred_at: `2026-12-1${i}T02:00:00.000Z`, variant: ['Hatha', 'Yin'][i],
      pay_sgd, unpriced: pay_sgd === null, pay_kind: 'class', duration_minutes: 60,
    }))
    return route.fulfill({ json: {
      rows: [...(onlyPay ? [] : [sale]), ...(state.extra ? [entry] : []), ...sessions], lists: { sales: !onlyPay, pay: true }, instructor_totals: [], edited_pay: [], unpriced_count,
      in_sgd: 0, out_sgd: 0, net_sgd: 0, totals: { gross_sgd: 0, discounts_sgd: 0, refunds_sgd: 0, instructor_pay_sgd: 0, net_sgd: 0 },
      revenue_sgd: onlyPay ? 0 : 1000, instructor_pay_sgd: paid, stripe_fees_sgd: onlyPay ? 0 : 20, stripe_fees_missing: 0, expenses_sgd: 0, profit_sgd: 0,
    } })
  })
  await page.route(`${api}/overview?**`, async route => {
    state.overviewReads++
    if (state.overviewDown) return route.fulfill({ status: 500, json: { error: 'internal' } })
    // A month begins on the studio's clock the day before it does in UTC.
    const month = new Date(Date.parse(new URL(route.request().url()).searchParams.get('from')!) + 86_400_000).getUTCMonth() + 1
    const answer = await route.fetch()
    if (month === 11) await state.november
    const { paid, unpriced_count } = money()
    const revenue = ({ 10: 1010, 11: 1011 }[month] ?? 1000) - state.refunded
    const whole = { revenue_sgd: revenue, instructor_pay_sgd: 300 + paid, stripe_fees_sgd: 20, stripe_fees_missing: 0, expenses_sgd: 320 + paid, profit_sgd: revenue - 320 - paid, unpriced_count }
    await route.fulfill({ response: answer, json: { ...(await answer.json()), ...whole } })
  })
  await page.route(`${api}/pay/class/**`, route => {
    pay[Number(route.request().url().at(-1))] = (route.request().postDataJSON() as { instructor_pay_sgd: number }).instructor_pay_sgd
    return route.fulfill({ json: { ok: true } })
  })
  await page.route(`${api}/manual/**`, route => {
    state.extra = 0
    return route.fulfill({ json: { ok: true } })
  })
  return state
}

const hold = () => {
  let release = () => {}
  const until = new Promise<void>(go => (release = go))
  return { until, release }
}
const openReport = (page: Page) => page.goto(`${studio().urls.portal}/admin/finance?tab=report&from=2026-12-01&to=2026-12-31`)
const report = (page: Page) => page.getByRole('tabpanel')
const card = (page: Page) => report(page).getByRole('group', { name: "The period's figures" })
const line = (page: Page) => report(page).getByRole('status').filter({ hasText: 'transaction' })
const whole = (pay: string, profit: string, revenue = 'S$1,000.00') => `Revenue${revenue}Instructor pay${pay}Stripe feesS$20.00Profit${profit}`
/** What a screen reader is told of the figures. */
const told = (page: Page) => page.getByRole('status').filter({ hasText: 'Profit' })
async function show(page: Page, what: string) {
  await report(page).getByRole('combobox', { name: 'Show' }).click()
  await page.getByRole('option', { name: what }).click()
}

test('FIN-168 the card keeps the whole period under a filter, the line over the table says the listed ones, and the card follows a saved amount', async ({ page }) => {
  const state = await period(page)
  await openReport(page)
  await expect(card(page)).toHaveText(whole('S$300.00', 'S$680.00'))
  await expect(line(page)).toHaveText('3 transactions')
  await expect(report(page).getByText('2 sessions need an amount. Not in the totals yet.')).toBeVisible()

  await show(page, 'All instructor pay')
  await expect(line(page)).toHaveText('2 transactionsInstructor pay S$0.00')
  await expect(card(page)).toHaveText(whole('S$300.00', 'S$680.00'))
  await expect(told(page)).toHaveCount(0)

  const box = report(page).getByRole('textbox', { name: /^Pay for Hatha/ })
  await box.fill('80')
  await box.press('Enter')
  await expect(card(page)).toHaveText(whole('S$380.00', 'S$600.00'))
  await expect(told(page)).toHaveText('Instructor pay S$380.00, Profit S$600.00')
  await expect(line(page)).toHaveText('2 transactionsInstructor pay S$80.00')

  await report(page).getByRole('button', { name: 'Clear filters' }).click()
  await expect(line(page)).toHaveText('3 transactions')
  await expect(card(page)).toHaveText(whole('S$380.00', 'S$600.00'))

  // Figures that cannot be read are never nought, and Try again brings them.
  state.overviewDown = true
  await page.reload()
  await expect(card(page).getByText("Couldn't load the period's figures.")).toBeVisible()
  await expect(line(page)).toHaveText('3 transactions')
  await expect(report(page)).not.toContainText('Profit')
  state.overviewDown = false
  await card(page).getByRole('button', { name: "Try loading the period's figures again" }).click()
  await expect(card(page)).toBeFocused()
  await expect(card(page)).toHaveText(whole('S$380.00', 'S$600.00'))
  await expect(card(page)).toBeFocused()
})

test('FIN-169 the card is read again once with a list read for another filter or on coming back, never for an order, and is not left old when that fails', async ({ page }) => {
  const state = await period(page)
  await openReport(page)
  await expect(card(page)).toHaveText(whole('S$300.00', 'S$680.00'))
  await expect(line(page)).toHaveText('3 transactions')

  // Refunded on the customer's page, in another tab.
  state.refunded = 50
  let reads = state.overviewReads
  const list = hold()
  state.list = list.until
  await show(page, 'All instructor pay')
  await expect(card(page)).toHaveText(whole('S$300.00', 'S$630.00', 'S$950.00'))
  // The list is still the one before, and so is the line, which is dimmed with it.
  await expect(line(page)).toHaveText('3 transactions')
  await expect(line(page)).toHaveAttribute('aria-busy', 'true')
  list.release()
  await expect(line(page)).toHaveText('2 transactionsInstructor pay S$0.00')
  await expect(line(page)).toHaveAttribute('aria-busy', 'false')
  expect(state.overviewReads).toBe(reads + 1)

  const sorted = page.waitForResponse(r => r.url().includes('sort=amount'))
  await report(page).getByRole('columnheader', { name: 'Amount' }).getByRole('button').click()
  await sorted
  await expect(line(page)).toHaveAttribute('aria-busy', 'false')
  expect(state.overviewReads).toBe(reads + 1)

  state.refunded = 60
  reads = state.overviewReads
  await page.getByRole('tab', { name: 'Summary' }).click()
  await page.getByRole('tab', { name: 'Report' }).click()
  await expect(card(page)).toHaveText(whole('S$300.00', 'S$620.00', 'S$940.00'))
  expect(state.overviewReads).toBe(reads + 1)
  await expect(told(page)).toHaveCount(0)

  state.overviewDown = true
  await report(page).getByRole('button', { name: 'Clear filters' }).click()
  await expect(card(page)).toContainText("Couldn't load the period's figures.")
  await expect(card(page)).not.toContainText('S$')
})

test('FIN-169 an entry deleted is off the card before the list has been read again', async ({ page }) => {
  const state = await period(page, { extra: 60 })
  await openReport(page)
  await expect(card(page)).toHaveText(whole('S$360.00', 'S$620.00'))
  await report(page).getByRole('button', { name: /Cover/ }).click()
  await report(page).getByRole('button', { name: 'Delete this entry' }).click()
  const list = hold()
  state.list = list.until
  await page.getByRole('dialog', { name: 'Delete this entry?' }).getByRole('button', { name: 'Delete', exact: true }).click()
  await expect(card(page)).toHaveText(whole('S$300.00', 'S$680.00'))
  await expect(told(page)).toHaveText('Instructor pay S$300.00, Profit S$680.00')
  await expect(line(page)).toHaveText('4 transactions')
  list.release()
  await expect(line(page)).toHaveText('3 transactions')
})

test('FIN-169 a slow answer for a month just left is not drawn under the one now shown', async ({ page }) => {
  const state = await period(page)
  const november = hold()
  state.november = november.until
  await openReport(page)
  await expect(card(page)).toHaveText(whole('S$300.00', 'S$680.00'))
  const before = page.getByRole('button', { name: 'Month before' })
  await before.click()
  await expect(page.getByRole('button', { name: /^Period: November 2026/ })).toBeVisible()
  await expect(card(page)).not.toContainText('S$')
  await before.click()
  const october = whole('S$300.00', 'S$690.00', 'S$1,010.00')
  await expect(card(page)).toHaveText(october)
  const late = page.waitForResponse(r => r.url().includes('/overview?'))
  november.release()
  await late
  await page.waitForLoadState('networkidle')
  await expect(card(page)).toHaveText(october)
})
