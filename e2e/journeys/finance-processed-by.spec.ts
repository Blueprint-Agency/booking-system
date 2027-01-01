import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { expect, test, type APIRequestContext, type Page } from '@playwright/test'
import { choose } from '../src/dropdown'
import { adminHeaders, holdAdminSession, studio } from '../src/studio'

/**
 * Journey: an Admin adds a sale, which waits until they say who conducted it;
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

async function openReport(page: Page, conductedBy?: string) {
  await page.goto(`${studio().urls.portal}/admin/finance?tab=report`)
  await report(page).getByLabel('Search the report').fill(customer.name)
  if (!conductedBy) return
  await choose(report(page).getByLabel('Conducted by'), conductedBy)
}

test('FIN-113, FIN-125 a sale waits until staff say who conducted it, and Finance and the customer’s page show, filter, export and correct it', async ({
  page,
}) => {
  const { urls, catalogue, staff } = studio()
  await holdAdminSession(page, admin)

  await test.step('the form asks, prefills nothing, and will not add the sale without it', async () => {
    await page.goto(`${urls.portal}/admin/customers/${customer.id}`)
    await page.getByRole('button', { name: 'Add sale', exact: true }).click()
    const form = page.getByRole('dialog', { name: /^Add a sale/ })
    await expect(form.getByLabel('Item', { exact: true })).toBeEnabled()
    await form.getByLabel('Item', { exact: true }).click()
    await page.getByRole('listbox').getByRole('option', { name: catalogue.merchName }).click()
    await form.getByRole('radio', { name: 'PayNow' }).click()
    const processedBy = form.getByLabel('Conducted by')
    const add = form.getByRole('button', { name: 'Add merch' })
    await expect(processedBy).toContainText('Choose')
    await expect(add).toBeDisabled()

    await processedBy.click()
    await expect(page.getByRole('listbox').getByRole('option').first()).toHaveAccessibleName(customer.name)
    await page.keyboard.press('Escape')
    await choose(processedBy, staff.instructor.name)
    await add.click()
    await expect(page.getByText(/^Merch added\./)).toBeVisible()
  })

  await test.step('Finance shows them, beside who added it', async () => {
    await openReport(page)
    await expect(sale(page)).toContainText(staff.instructor.name)
    await sale(page).getByRole('button', { name: customer.name }).click()
    await expect(details(page).getByRole('term').filter({ hasText: 'Added by' })).toBeVisible()
    await expect(details(page)).toContainText(staff.admin.name)
    // A payment's amount is not for changing here, and nothing stands in for the control.
    await expect(details(page).getByRole('button', { name: /who conducted/ })).toBeVisible()
    await expect(details(page).getByRole('button')).toHaveCount(1)
    await expect(sale(page).getByRole('textbox')).toHaveCount(0)
    await expect(details(page).getByRole('textbox')).toHaveCount(0)
    await expect(report(page)).not.toContainText('can\'t be edited')
  })

  await test.step('the filter and the file follow', async () => {
    await openReport(page, staff.instructor.name)
    await expect(sale(page)).toHaveCount(1)
    await expect(report(page).getByRole('status').filter({ hasText: 'transaction' })).toContainText('1 transaction')
    const [file] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Export CSV' }).click()])
    const [header, ...lines] = readFileSync(await file.path(), 'utf8').split('\r\n')
    expect(header!.split(',')).toContain('Conducted by')
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain(`,${staff.instructor.name},`)

    await choose(report(page).getByLabel('Conducted by'), 'Customer')
    await expect(page.getByText('Nothing matches these filters')).toBeVisible()
  })

  await test.step('corrected to the customer from Finance, it is the customer’s everywhere', async () => {
    await openReport(page)
    await sale(page).getByRole('button', { name: customer.name }).click()
    await details(page).getByRole('button', { name: /^Change who conducted/ }).click()
    const change = page.getByRole('dialog', { name: 'Who conducted this sale?' })
    await expect(change.getByRole('button', { name: 'Save' })).toBeDisabled()
    await choose(change.getByLabel('Conducted by'), customer.name)
    await change.getByRole('button', { name: 'Save' }).click()
    await expect(page.getByText(`Saved. Conducted by ${customer.name}.`, { exact: true })).toBeVisible()
    await expect(change).toHaveCount(0)
    await expect(details(page).getByRole('definition').filter({ hasText: 'Change' })).toContainText(customer.name)

    await openReport(page, 'Customer')
    await expect(sale(page)).toHaveCount(1)
  })

  await test.step('and back to a staff member from the customer’s page', async () => {
    await page.goto(`${urls.portal}/admin/customers/${customer.id}?tab=payments`)
    const payments = page.getByRole('tabpanel', { name: 'Payments' })
    await expect(payments).toContainText(`Conducted by${customer.name}`)
    await payments.getByRole('button', { name: `Change who conducted ${catalogue.merchName}` }).click()
    const change = page.getByRole('dialog', { name: 'Who conducted this sale?' })
    await choose(change.getByLabel('Conducted by'), staff.admin.name)
    await change.getByRole('button', { name: 'Save' }).click()
    await expect(payments).toContainText(`Conducted by${staff.admin.name}`)
  })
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
  await expect(report(page).getByLabel('Show', { exact: true })).toContainText('Instructor pay')
  await page.getByRole('button', { name: 'Add extra pay or deduction' }).click()
  const form = page.getByRole('dialog', { name: 'Add extra pay or deduction' })
  await choose(form.getByLabel('Instructor'), instructor)
  await form.getByLabel('Amount').fill('1234.50')
  await form.getByLabel('Reason').fill(reason)
  await form.getByRole('button', { name: 'Add', exact: true }).click()
  await expect(box).toHaveValue('1234.50')

  await page.getByRole('tab', { name: 'Summary' }).click()
  await page.getByRole('region', { name: 'Expenses' }).getByRole('button', { name: new RegExp(`^${instructor}`) }).click()
  await expect(report(page).getByLabel('Conducted by')).toContainText(instructor)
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
