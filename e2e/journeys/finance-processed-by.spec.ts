import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { expect, test, type APIRequestContext, type Page } from '@playwright/test'
import { choose } from '../src/dropdown'
import { adminHeaders, holdAdminSession, studio } from '../src/studio'

/**
 * Journey: an Admin adds a sale, which waits until they say who processed it;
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

const transactions = (page: Page) => page.getByRole('tabpanel', { name: 'Transactions' })
const sale = (page: Page) => transactions(page).getByRole('button', { name: customer.name })

async function openTransactions(page: Page, processedBy?: string) {
  await page.goto(`${studio().urls.portal}/admin/finance?tab=transactions`)
  await transactions(page).getByLabel('Search transactions').fill(customer.name)
  if (!processedBy) return
  await transactions(page).getByRole('button', { name: 'Filters', exact: true }).click()
  await choose(transactions(page).getByLabel('Processed by'), processedBy)
}

test('FIN-125 a sale waits until staff say who processed it, and Finance and the customer’s page show, filter, export and correct it', async ({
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
    const processedBy = form.getByLabel('Processed by')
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
    await openTransactions(page)
    await expect(sale(page)).toContainText(staff.instructor.name)
    await sale(page).click()
    const details = page.getByRole('dialog', { name: customer.name })
    await expect(details.getByRole('term').filter({ hasText: 'Added by' })).toBeVisible()
    await expect(details).toContainText(staff.admin.name)
  })

  await test.step('the filter and the file follow', async () => {
    await openTransactions(page, staff.instructor.name)
    await expect(sale(page)).toHaveCount(1)
    await expect(transactions(page).getByRole('status')).toContainText('1 transaction')
    const [file] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Export CSV' }).click()])
    const [header, ...lines] = readFileSync(await file.path(), 'utf8').split('\r\n')
    expect(header!.split(',')).toContain('processed_by')
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain(`,${staff.instructor.name},`)

    await choose(transactions(page).getByLabel('Processed by'), 'Customer')
    await expect(page.getByText('Nothing matches these filters')).toBeVisible()
  })

  await test.step('corrected to the customer from Finance, it is the customer’s everywhere', async () => {
    await openTransactions(page)
    await sale(page).click()
    const details = page.getByRole('dialog', { name: customer.name })
    await details.getByRole('button', { name: /^Change who processed/ }).click()
    const change = page.getByRole('dialog', { name: 'Who processed this sale?' })
    await expect(change.getByRole('button', { name: 'Save' })).toBeDisabled()
    await choose(change.getByLabel('Processed by'), customer.name)
    await change.getByRole('button', { name: 'Save' }).click()
    await expect(change).toHaveCount(0)
    await expect(details.getByRole('definition').filter({ hasText: 'Change' })).toContainText(customer.name)

    await openTransactions(page, 'Customer')
    await expect(sale(page)).toHaveCount(1)
  })

  await test.step('and back to a staff member from the customer’s page', async () => {
    await page.goto(`${urls.portal}/admin/customers/${customer.id}?tab=payments`)
    const payments = page.getByRole('tabpanel', { name: 'Payments' })
    await expect(payments).toContainText(`Processed by${customer.name}`)
    await payments.getByRole('button', { name: `Change who processed ${catalogue.merchName}` }).click()
    const change = page.getByRole('dialog', { name: 'Who processed this sale?' })
    await choose(change.getByLabel('Processed by'), staff.admin.name)
    await change.getByRole('button', { name: 'Save' }).click()
    await expect(payments).toContainText(`Processed by${staff.admin.name}`)
  })
})
