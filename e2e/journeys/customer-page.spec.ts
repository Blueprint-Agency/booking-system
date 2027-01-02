import { randomBytes } from 'node:crypto'
import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test'
import { adminHeaders, holdAdminSession, studio } from '../src/studio'

/**
 * Journey: the front desk opens a customer's package, reads what has happened to
 * its credits, changes them and its end date, and is back on the package with
 * the new figures each time. What each change does is the backend suite's to
 * prove (be/src/test/customers-directory.test.ts, pt-requests.test.ts); this is
 * the screens.
 *
 * With a customer of its own, so no other journey meets the package.
 */

/** From an address of its own: sign-ins are limited per address, over every journey in the run. */
let desk!: APIRequestContext
let admin!: Record<string, string>
const customer = { id: '', name: `Front ${randomBytes(3).toString('hex')}`, purchase: '' }

test.beforeAll(async ({ playwright }) => {
  desk = await playwright.request.newContext({ extraHTTPHeaders: { 'x-forwarded-for': '198.18.77.63' } })
  admin = await adminHeaders(desk)
  const { urls, catalogue } = studio()
  const made = await desk.post(`${urls.api}/portal/admin/clients`, {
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

  const onSale = await desk.get(`${urls.api}/portal/admin/class-packages`, { headers: admin })
  const packages = Object.values((await onSale.json()) as Record<string, { id: string; name: string; price_sgd: string }[]>).flat()
  const pack = packages.find(p => p.name === catalogue.packageName)!
  const sale = await desk.post(`${urls.api}/portal/admin/clients/${customer.id}/packages`, {
    headers: admin,
    data: {
      request_id: crypto.randomUUID(), package_kind: 'class', package_id: pack.id, price_sgd: pack.price_sgd, total_sgd: pack.price_sgd,
      payment_method: 'cash', processed_by: 'customer',
    },
  })
  expect(sale.ok(), await sale.text()).toBe(true)
  const profile = await desk.get(`${urls.api}/portal/admin/clients/${customer.id}`, { headers: admin })
  customer.purchase = ((await profile.json()) as { packages: { purchase_id: string }[] }).packages[0]!.purchase_id
})
test.afterAll(() => desk?.dispose())

const address = (query = '') => `${studio().urls.portal}/admin/customers/${customer.id}${query}`
const row = (page: Page) => page.getByRole('tabpanel', { name: 'Packages' }).getByRole('button', { name: studio().catalogue.packageName, exact: true })
const history = (dialog: Locator) => dialog.getByRole('table', { name: 'Credit history' }).getByRole('row')
const fact = (page: Page, dialog: Locator, label: string) =>
  dialog.locator('div').filter({ has: page.getByRole('term').filter({ hasText: new RegExp(`^${label}$`) }) }).last().getByRole('definition').first()

test('CUS-62 a package opens on its figures and its history, each change comes back to it with the new ones, and closing it goes back to its row', async ({
  page,
}) => {
  const { catalogue } = studio()
  const credits = catalogue.packageCredits
  const pack = page.getByRole('dialog', { name: catalogue.packageName })
  await holdAdminSession(page, admin)
  await page.goto(address())

  await test.step('the row says what is left, and opens the package', async () => {
    await expect(page.getByRole('table', { name: 'Current packages' })).toContainText(`${credits} of ${credits} credits`)
    await row(page).click()
    await expect(fact(page, pack, 'Left')).toHaveText(`${credits} of ${credits} credits`)
    await expect(fact(page, pack, 'Valid until')).toHaveText('Not started')
    await expect(history(pack).filter({ hasText: 'Package added, paid in cash' })).toHaveCount(1)
  })

  await test.step('a credit added is in its figures and its history at once', async () => {
    await pack.getByRole('button', { name: 'Change credits' }).click()
    const form = page.getByRole('dialog', { name: 'Change credits' })
    await expect(form.getByRole('button', { name: 'Save' })).toBeDisabled()
    await form.getByLabel('How many credits').fill('1')
    await expect(form.getByRole('status')).toContainText(`${credits + 1} after`)
    await form.getByLabel('Reason (required)').fill('Class ended early')
    await form.getByRole('button', { name: 'Save' }).click()
    await expect(form).toHaveCount(0)
    await expect(fact(page, pack, 'Left')).toContainText(String(credits + 1))
    const moved = history(pack).filter({ hasText: 'Class ended early' })
    await expect(moved).toContainText('Adjusted by staff')
    await expect(moved).toContainText('+1')
  })

  const day = new Date(Date.now() + 40 * 86_400_000).toISOString().slice(0, 10)
  const said = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }).format(new Date(day)).replace('Sept', 'Sep')
  await test.step('an end date half changed asks before it is dropped, and one saved shows on the package', async () => {
    const change = pack.getByRole('button', { name: 'Change valid until' })
    await change.click()
    const form = page.getByRole('dialog', { name: 'Change valid until' })
    await form.getByLabel('Valid until').fill(day)
    await page.keyboard.press('Escape')
    const question = page.getByRole('dialog', { name: 'Discard changes?' })
    await question.getByRole('button', { name: 'Keep editing' }).click()
    await expect(form.getByLabel('Valid until')).toHaveValue(day)
    await form.getByLabel('Reason (required)').fill('Away for a month')
    await form.getByRole('button', { name: 'Save' }).click()
    await expect(form).toHaveCount(0)
    await expect(fact(page, pack, 'Valid until')).toHaveText(said)
    await expect(change).toBeFocused()
  })

  await test.step('Escape closes it back to its row, which says the same', async () => {
    await page.keyboard.press('Escape')
    await expect(pack).toHaveCount(0)
    await expect(row(page)).toBeFocused()
    await expect(page.getByRole('table', { name: 'Current packages' })).toContainText(said)
  })
})

test('CUS-65 when the page cannot be read again after a save, the package closes to the warning, and nothing can be changed twice until it is read', async ({
  page,
}) => {
  const { catalogue } = studio()
  const pack = page.getByRole('dialog', { name: catalogue.packageName })
  const change = pack.getByRole('button', { name: /^(Change|Add|Refund)/ })
  const warning = page.getByText(/^Couldn't refresh this page/)
  const addSale = page.getByRole('button', { name: 'Add sale', exact: true })
  await holdAdminSession(page, admin)
  await page.goto(address())
  await row(page).click()
  const before = Number.parseInt(await fact(page, pack, 'Left').innerText(), 10)

  let down = true
  await page.route(new RegExp(`/portal/admin/clients/${customer.id}$`), route =>
    down && route.request().method() === 'GET' ? route.fulfill({ status: 503, json: {} }) : route.fallback(),
  )
  await pack.getByRole('button', { name: 'Change credits' }).click()
  const form = page.getByRole('dialog', { name: 'Change credits' })
  await form.getByLabel('How many credits').fill('1')
  await form.getByLabel('Reason (required)').fill('Saved once')
  await form.getByRole('button', { name: 'Save' }).click()

  await expect(warning).toBeInViewport()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(addSale).toBeDisabled()
  await row(page).click()
  await expect(fact(page, pack, 'Left')).toContainText(String(before))
  await expect(change).toHaveCount(0)
  await page.keyboard.press('Escape')

  await page.getByRole('button', { name: 'Try the customer again' }).click()
  await expect(warning).toBeVisible()
  await expect(addSale).toBeDisabled()
  down = false
  await page.getByRole('button', { name: 'Try the customer again' }).click()
  await expect(warning).toHaveCount(0)
  await expect(addSale).toBeEnabled()
  await row(page).click()
  await expect(fact(page, pack, 'Left')).toContainText(String(before + 1))
  await expect(change.first()).toBeVisible()
  await expect(history(pack).filter({ hasText: 'Saved once' })).toHaveCount(1)
})

test('CUS-60, CUS-59 a link to a purchase or to credit history opens its package, and the tab picked is kept in the address', async ({ page }) => {
  const { catalogue } = studio()
  const pack = page.getByRole('dialog', { name: catalogue.packageName })
  await holdAdminSession(page, admin)

  for (const query of [`?purchase=${customer.purchase}`, '?tab=credits']) {
    await test.step(query.split('=')[0]!, async () => {
      await page.goto(address(query))
      await expect(pack).toBeVisible()
      await expect(page.getByRole('tab', { name: 'Packages' })).toHaveAttribute('aria-selected', 'true')
      await pack.getByRole('button', { name: 'Close' }).first().click()
      await expect(pack).toHaveCount(0)
    })
  }

  // As the bell's link does, from the page it is for.
  const follow = (query: string) =>
    page.evaluate(
      to => (window as unknown as { next: { router: { push: (to: string) => void } } }).next.router.push(to),
      `/admin/customers/${customer.id}${query}`,
    )
  await test.step('a link closed and followed again opens it again', async () => {
    for (let n = 0; n < 2; n++) {
      await follow(`?purchase=${customer.purchase}`)
      await expect(pack).toBeVisible()
      await pack.getByRole('button', { name: 'Close' }).first().click()
      await expect(pack).toHaveCount(0)
      await expect(page).toHaveURL(address())
    }
  })
  await test.step('and a form left open does not stay over what the next link opens', async () => {
    await row(page).click()
    await pack.getByRole('button', { name: 'Change credits' }).click()
    await expect(page.getByRole('dialog', { name: 'Change credits' })).toBeVisible()
    await follow('?tab=payments')
    await expect(page.getByRole('tab', { name: 'Payments' })).toHaveAttribute('aria-selected', 'true')
    await expect(page.getByRole('dialog')).toHaveCount(0)
  })

  await page.getByRole('tab', { name: 'Bookings' }).click()
  await page.getByRole('button', { name: /^Cancelled/ }).click()
  await expect(page).toHaveURL(address('?tab=bookings&show=cancelled'))
  await page.reload()
  await expect(page.getByText('No cancelled bookings.')).toBeVisible()
  await expect(page.getByRole('tab', { name: 'Bookings' })).toHaveAttribute('aria-selected', 'true')
})
