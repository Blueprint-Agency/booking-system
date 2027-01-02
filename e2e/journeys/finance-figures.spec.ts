import { expect, test, type Page } from '@playwright/test'
import { adminHeaders, holdAdminSession, studio } from '../src/studio'

/**
 * Journey: an Admin reads the period's figures over Finance's Report while the
 * list under them is narrowed, paid and cleared. The card is always the whole
 * period's, and the line over the table the listed rows'.
 *
 * The rows and the figures are this file's own answers in place of the
 * backend's, which has its own tests, so that the two differ.
 */

let admin!: Record<string, string>
test.beforeAll(async ({ request }) => {
  admin = await adminHeaders(request)
})
test.beforeEach(({ page }) => holdAdminSession(page, admin))
test.afterEach(({ page }) => page.unrouteAll({ behavior: 'ignoreErrors' }))

/** A sale, and two sessions with no amount, in a period that holds S$300 of pay besides. `overviewDown` fails the figures alone. */
async function period(page: Page) {
  const state = { overviewDown: false }
  const pay: (number | null)[] = [null, null]
  const api = `${studio().urls.api}/portal/admin/finance`
  const row = {
    location_id: null, location_name: null, unattributed: true, ends_at: null, list_price_sgd: null, paid_sgd: null, discount_sgd: null, promo_code: null,
    refunded: false, complimentary: false, paid_through: [], instructor_id: null, instructor_name: null, pay_sgd: null, unpriced: false, pay_kind: null,
    class_type_id: null, session_type: null, duration_minutes: null, editable: false,
  }
  const money = () => {
    const paid = pay.reduce<number>((sum, p) => sum + (p ?? 0), 0)
    return { paid, unpriced_count: pay.filter(p => p === null).length }
  }
  await page.route(url => url.href.startsWith(`${api}?`), route => {
    const onlyPay = new URL(route.request().url()).searchParams.get('side') === 'pay'
    const { paid, unpriced_count } = money()
    const sale = { ...row, kind: 'purchase', type: 'credit', id: '00000000-0000-4000-8000-000000000009', occurred_at: '2026-12-15T02:00:00.000Z', variant: 'Ten pack', user_name: 'Mia', list_price_sgd: 250, paid_sgd: 250, discount_sgd: 0 }
    const sessions = pay.map((pay_sgd, i) => ({
      ...row, kind: 'instructor_pay', type: 'class', id: `00000000-0000-4000-8000-00000000000${i}`, occurred_at: `2026-12-1${i}T02:00:00.000Z`, variant: ['Hatha', 'Yin'][i],
      user_name: 'Anya', instructor_id: 'i-1', instructor_name: 'Anya', pay_sgd, unpriced: pay_sgd === null, pay_kind: 'class', duration_minutes: 60, editable: true,
    }))
    return route.fulfill({ json: {
      rows: onlyPay ? sessions : [sale, ...sessions], lists: { sales: !onlyPay, pay: true }, instructor_totals: [], edited_pay: [], unpriced_count,
      in_sgd: 0, out_sgd: 0, net_sgd: 0, totals: { gross_sgd: 0, discounts_sgd: 0, refunds_sgd: 0, instructor_pay_sgd: 0, net_sgd: 0 },
      revenue_sgd: onlyPay ? 0 : 1000, instructor_pay_sgd: paid, stripe_fees_sgd: onlyPay ? 0 : 20, stripe_fees_missing: 0, expenses_sgd: 0, profit_sgd: 0,
    } })
  })
  await page.route(`${api}/overview?**`, async route => {
    if (state.overviewDown) return route.fulfill({ status: 500, json: { error: 'internal' } })
    const answer = await route.fetch()
    const { paid, unpriced_count } = money()
    const whole = { revenue_sgd: 1000, instructor_pay_sgd: 300 + paid, stripe_fees_sgd: 20, stripe_fees_missing: 0, expenses_sgd: 320 + paid, profit_sgd: 680 - paid, unpriced_count }
    await route.fulfill({ response: answer, json: { ...(await answer.json()), ...whole } })
  })
  await page.route(`${api}/pay/class/**`, route => {
    pay[Number(route.request().url().at(-1))] = (route.request().postDataJSON() as { instructor_pay_sgd: number }).instructor_pay_sgd
    return route.fulfill({ json: { ok: true } })
  })
  return state
}

test('FIN-168 the card keeps the whole period under a filter, the line over the table says the listed ones, and the card follows a saved amount', async ({ page }) => {
  const state = await period(page)
  await page.goto(`${studio().urls.portal}/admin/finance?tab=report&from=2026-12-01&to=2026-12-31`)
  const report = page.getByRole('tabpanel')
  const card = report.locator('dl').first()
  const line = report.getByRole('status').filter({ hasText: 'transaction' })
  const whole = (pay: string, profit: string) => `RevenueS$1,000.00Instructor pay${pay}Stripe feesS$20.00Profit${profit}`
  await expect(card).toHaveText(whole('S$300.00', 'S$680.00'))
  await expect(line).toHaveText('3 transactions')
  await expect(report.getByText('2 sessions need an amount. Not in the totals yet.')).toBeVisible()

  await report.getByRole('combobox', { name: 'Show' }).click()
  await page.getByRole('option', { name: 'All instructor pay' }).click()
  await expect(line).toHaveText('2 transactionsInstructor pay S$0.00')
  await expect(card).toHaveText(whole('S$300.00', 'S$680.00'))

  const box = report.getByRole('textbox', { name: /^Pay for Hatha/ })
  await box.fill('80')
  await box.press('Enter')
  await expect(card).toHaveText(whole('S$380.00', 'S$600.00'))
  await expect(line).toHaveText('2 transactionsInstructor pay S$80.00')

  await report.getByRole('button', { name: 'Clear filters' }).click()
  await expect(line).toHaveText('3 transactions')
  await expect(card).toHaveText(whole('S$380.00', 'S$600.00'))

  // Figures that cannot be read are never nought, and Try again brings them.
  state.overviewDown = true
  await page.reload()
  await expect(report.getByText("Couldn't load the period's figures.")).toBeVisible()
  await expect(line).toHaveText('3 transactions')
  await expect(report).not.toContainText('Profit')
  state.overviewDown = false
  await report.getByRole('button', { name: "Try loading the period's figures again" }).click()
  await expect(card).toHaveText(whole('S$380.00', 'S$600.00'))
})
