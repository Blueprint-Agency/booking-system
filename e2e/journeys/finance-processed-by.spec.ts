import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { expect, test, type APIRequestContext, type Page } from '@playwright/test'
import { choose } from '../src/dropdown'
import { adminHeaders, holdAdminSession, studio } from '../src/studio'

/**
 * Journey: an Admin adds a sale, which waits until they say who sold it;
 * Finance then shows, filters and exports it by that person, and it is corrected
 * from Finance and from the customer's page. Who may be chosen, the totals and
 * the audit trail are the backend suite's to prove
 * (be/src/test/sale-processor.test.ts); this is the screens.
 *
 * With a customer of its own, so no other journey meets these sales.
 */

/** From an address of its own: sign-ins are limited per address, over every journey in the run. */
let desk!: APIRequestContext
let admin!: Record<string, string>
const customer = { id: '', name: `Processed ${randomBytes(3).toString('hex')}` }

test.beforeAll(async ({ playwright }) => {
  desk = await playwright.request.newContext({ extraHTTPHeaders: { 'x-forwarded-for': '198.18.77.62' } })
  admin = await adminHeaders(desk)
  const made = await desk.post(`${studio().urls.api}/portal/admin/clients`, {
    headers: admin,
    data: {
      name: customer.name,
      email: `delivered+${customer.name.replace(' ', '-').toLowerCase()}@resend.dev`,
      phone: '+6580000000',
      send_invite: false,
    },
  })
  expect(made.ok(), await made.text()).toBe(true)
  customer.id = ((await made.json()) as { id: string }).id
})
test.afterAll(() => desk?.dispose())

const report = (page: Page) => page.getByRole('tabpanel', { name: 'Report' })
/** The one row of the customer's sale: pressed by their name, and opening on the rest of it underneath. */
const sale = (page: Page) => report(page).getByRole('row').filter({ has: page.getByRole('button', { name: customer.name, exact: true }) })
const details = (page: Page) => report(page).getByRole('row').filter({ has: page.getByRole('term') })

async function openReport(page: Page, staffName?: string) {
  await page.goto(`${studio().urls.portal}/admin/finance?tab=report`)
  await report(page).getByLabel('Search the report').fill(customer.name)
  if (!staffName) return
  await choose(report(page).getByLabel('Staff', { exact: true }), staffName)
}

test('FIN-113, FIN-125, FIN-156, FIN-157, FIN-158 a sale waits until staff say who sold it, and Finance and the customer’s page show, filter, export and correct it', async ({
  page,
}) => {
  const { urls, catalogue, staff } = studio()
  const fact = (label: string) => details(page).locator('div').filter({ has: page.getByRole('term').filter({ hasText: new RegExp(`^${label}$`) }) }).last().getByRole('definition')
  await holdAdminSession(page, admin)

  await test.step('the form asks, prefills nothing, and will not add the sale without it', async () => {
    await page.goto(`${urls.portal}/admin/customers/${customer.id}`)
    await page.getByRole('button', { name: 'Add sale', exact: true }).click()
    const form = page.getByRole('dialog', { name: /^Add a sale/ })
    await expect(form.getByLabel('Item', { exact: true })).toBeEnabled()
    await form.getByLabel('Item', { exact: true }).click()
    await page.getByRole('listbox').getByRole('option', { name: catalogue.merchName }).click()
    const method = form.getByRole('radiogroup', { name: 'Payment method' })
    await form.getByRole('radio', { name: 'Cash' }).click()
    await expect(method).toHaveAccessibleDescription('')
    await form.getByRole('radio', { name: 'PayNow' }).click()
    await expect(form.getByText('PayNow: check the money has arrived first.')).toBeVisible()
    await expect(method).toHaveAccessibleDescription('PayNow: check the money has arrived first.')
    const processedBy = form.getByLabel('Sold by')
    const add = form.getByRole('button', { name: 'Add merch' })
    await expect(processedBy).toContainText('Choose')
    await expect(add).toBeDisabled()

    await processedBy.click()
    await expect(page.getByRole('listbox').getByRole('option').first()).toHaveAccessibleName('Self-purchase (customer)')
    await page.keyboard.press('Escape')
    await choose(processedBy, staff.instructor.name)
    await add.click()
    await expect(page.getByText(/^Merch added\./)).toBeVisible()
  })

  await test.step('Finance shows them, and the Admin who recorded the PayNow as who confirmed it', async () => {
    await openReport(page)
    await expect(sale(page)).toContainText(staff.instructor.name)
    await sale(page).getByRole('button', { name: customer.name }).click()
    await expect(fact('Sold by')).toContainText(staff.instructor.name)
    await expect(fact('PayNow confirmed by')).toHaveText(staff.admin.name)
    await expect(details(page)).not.toContainText('Added by')
    // A payment's amount is not for changing here, and nothing stands in for the control.
    await expect(details(page).getByRole('button', { name: /who sold/ })).toBeVisible()
    await expect(details(page).getByRole('button')).toHaveCount(1)
    await expect(sale(page).getByRole('textbox')).toHaveCount(0)
    await expect(details(page).getByRole('textbox')).toHaveCount(0)
    await expect(report(page)).not.toContainText('can\'t be edited')
  })

  await test.step('FIN-167 the customer and who sold it each open in a new tab, and the report stays', async () => {
    const opens = async (name: string, at: RegExp) => {
      const opened = page.waitForEvent('popup')
      await sale(page).getByRole('link', { name: `${name} (opens in a new tab)` }).click()
      const other = await opened
      await expect(other).toHaveURL(at)
      return other
    }
    await (await opens(customer.name, new RegExp(`/admin/customers/${customer.id}$`))).close()
    const team = await opens(staff.instructor.name, /\/admin\/staff/)
    await expect(team.getByRole('dialog')).toContainText(staff.instructor.name)
    await team.close()
    await expect(sale(page)).toBeVisible()
  })

  await test.step('the filter and the file follow', async () => {
    await openReport(page, staff.instructor.name)
    await expect(sale(page)).toHaveCount(1)
    await expect(report(page).getByRole('status').filter({ hasText: 'transaction' })).toContainText('1 transaction')
    const [file] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Export CSV' }).click()])
    const [header, ...lines] = readFileSync(await file.path(), 'utf8').split('\r\n')
    expect(header!.split(',')).toContain('Staff')
    expect(header!.split(',').at(-1)).toBe('Recorded by')
    expect(lines).toHaveLength(1)
    expect(lines[0]!.split(',').at(-1)).toBe(staff.admin.name)
    expect(lines[0]).toContain(`,${staff.instructor.name},`)

    await choose(report(page).getByLabel('Staff', { exact: true }), 'Self-purchase')
    await expect(page.getByText('Nothing matches these filters')).toBeVisible()
  })

  await test.step('corrected to the customer from Finance, it is the customer’s everywhere', async () => {
    await openReport(page)
    await sale(page).getByRole('button', { name: customer.name }).click()
    await details(page).getByRole('button', { name: /^Change who sold/ }).click()
    const change = page.getByRole('dialog', { name: 'Who sold this?' })
    await expect(change.getByRole('button', { name: 'Save' })).toBeDisabled()
    await choose(change.getByLabel('Sold by'), 'Self-purchase (customer)')
    await change.getByRole('button', { name: 'Save' }).click()
    await expect(page.getByText('Saved as a self-purchase.', { exact: true })).toBeVisible()
    await expect(change).toHaveCount(0)
    await expect(fact('Sold by')).toContainText('Self-purchase')
    await expect(fact('Sold by')).not.toContainText(customer.name)

    await openReport(page, 'Self-purchase')
    await expect(sale(page)).toHaveCount(1)
  })

  await test.step('and back to a staff member from the customer’s page', async () => {
    await page.goto(`${urls.portal}/admin/customers/${customer.id}?tab=payments`)
    const payments = page.getByRole('tabpanel', { name: 'Payments' })
    await payments.getByRole('button', { name: catalogue.merchName, exact: true }).click()
    const payment = page.getByRole('dialog', { name: catalogue.merchName })
    const soldBy = payment.locator('div').filter({ has: page.getByRole('term').filter({ hasText: /^Sold by$/ }) }).last().getByRole('definition').first()
    await expect(soldBy).toHaveText('Self-purchase')
    await payment.getByRole('button', { name: `Change who sold ${catalogue.merchName}` }).click()
    const change = page.getByRole('dialog', { name: 'Who sold this?' })
    await choose(change.getByLabel('Sold by'), staff.admin.name)
    await change.getByRole('button', { name: 'Save' }).click()
    await expect(soldBy).toHaveText(staff.admin.name)
  })
})

test('PKG-140, FIN-161 a sale paid by bank transfer is added from the form, and Report finds it outside the app', async ({ page }) => {
  const { urls, catalogue, staff } = studio()
  await holdAdminSession(page, admin)
  await page.goto(`${urls.portal}/admin/customers/${customer.id}`)
  await page.getByRole('button', { name: 'Add sale', exact: true }).click()
  const form = page.getByRole('dialog', { name: /^Add a sale/ })
  await expect(form.getByLabel('Item', { exact: true })).toBeEnabled()
  await form.getByLabel('Item', { exact: true }).click()
  await page.getByRole('listbox').getByRole('option', { name: catalogue.merchName }).click()
  await form.getByRole('radio', { name: 'Bank transfer' }).click()
  await choose(form.getByLabel('Sold by'), staff.admin.name)
  await form.getByRole('button', { name: 'Add merch' }).click()
  await expect(page.getByText(/^Merch added\./)).toBeVisible()

  await openReport(page)
  const paid = report(page).getByRole('combobox', { name: 'Paid with' })
  const pick = async (group: RegExp, name: string) => {
    await paid.click()
    await page.getByRole('group', { name: group }).getByRole('option', { name, exact: true }).click()
  }
  await pick(/^Outside the app/, 'Bank transfer')
  await expect(sale(page)).toHaveCount(1)
  await expect(sale(page)).toContainText('Bank transfer')
  await expect(sale(page)).toContainText('Outside the app')
  await pick(/^In the app/, 'All')
  await expect(page.getByText('Nothing matches these filters')).toBeVisible()
})

test('FIN-148 what an instructor is paid is added, read on the summary, opened from it, changed in its row, exported and taken off again', async ({
  page,
}) => {
  const { urls, staff } = studio()
  const reason = `Cover ${randomBytes(3).toString('hex')}`
  const instructor = staff.instructor.name
  const entry = report(page).getByRole('row').filter({ hasText: reason })
  const box = report(page).getByRole('textbox', { name: new RegExp(`^Pay for ${reason}`) })
  await holdAdminSession(page, admin)

  // The older tab's address still opens the pay.
  await page.goto(`${urls.portal}/admin/finance?tab=pay`)
  await expect(report(page).getByLabel('Show', { exact: true })).toContainText('All instructor pay')
  await page.getByRole('button', { name: 'Adjust instructor pay' }).click()
  const form = page.getByRole('dialog', { name: 'Adjust instructor pay' })
  await choose(form.getByLabel('Instructor'), instructor)
  await form.getByLabel('Amount').fill('1234.50')
  await form.getByLabel('Reason').fill(reason)
  await form.getByRole('button', { name: 'Add', exact: true }).click()
  await expect(box).toHaveValue('1234.50')

  await page.getByRole('tab', { name: 'Summary' }).click()
  await page.getByRole('region', { name: 'Expenses' }).getByRole('button', { name: new RegExp(`^${instructor}`) }).click()
  await expect(report(page).getByLabel('Staff', { exact: true })).toContainText(instructor)
  await expect(entry).toHaveCount(1)

  await box.fill('soon')
  await box.press('Enter')
  await expect(entry).toContainText('Not saved.')
  await box.fill('1300')
  await box.press('Enter')
  await expect(entry).toContainText('Saved, was S$1,234.50.')
  const [file] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Export CSV' }).click()])
  const line = readFileSync(await file.path(), 'utf8').split('\r\n').find(l => l.includes(reason))
  expect(line).toContain(',-1300,')

  await entry.getByRole('button', { name: new RegExp(reason) }).click()
  await report(page).getByRole('button', { name: 'Delete this entry' }).click()
  const question = page.getByRole('dialog', { name: 'Delete this entry?' })
  await expect(question).toContainText('This cannot be undone.')
  await question.getByRole('button', { name: 'Delete', exact: true }).click()
  await expect(entry).toHaveCount(0)
})
