import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test'
import { adminHeaders, holdAdminSession, staffHeaders, studio } from '../src/studio'

/**
 * Journeys: an Admin changes which package pays for one class, from the
 * client's row on its list. Which packages may pay, every refusal
 * and what moves in the ledger are the backend suite's to prove
 * (be/src/test/booking-package-change.test.ts); this is the panel.
 *
 * On the attendance class, over by now, with members no other journey touches.
 * Each is given a second package the way staff give one.
 */

interface Booked {
  booking_id: string
  client_id: string
  name: string
}

/**
 * The Admin's calls to the backend. Signed in once for the file and from an
 * address of its own: sign-ins are limited per address, over every journey in
 * the run.
 */
let desk!: APIRequestContext
let admin!: Record<string, string>

test.beforeAll(async ({ playwright }) => {
  desk = await playwright.request.newContext({ extraHTTPHeaders: { 'x-forwarded-for': '198.18.77.77' } })
  admin = await adminHeaders(desk)
})
test.afterAll(() => desk?.dispose())

async function read<T>(path: string): Promise<T> {
  const res = await desk.get(`${studio().urls.api}/portal/admin${path}`, { headers: admin })
  expect(res.ok(), await res.text()).toBe(true)
  return res.json()
}
async function send<T>(path: string, data: unknown): Promise<T> {
  const res = await desk.post(`${studio().urls.api}/portal/admin${path}`, { headers: admin, data })
  expect(res.ok(), await res.text()).toBe(true)
  return res.json()
}

async function bookedAs(name: string): Promise<Booked> {
  const { attendance } = await read<{ attendance: { rows: Booked[] } }>(`/schedule/classes/${studio().classes.attendance.id}`)
  const row = attendance.rows.find(r => r.name === name)
  if (!row) throw new Error(`${name} is not on the attendance class`)
  return row
}

/** Gives the member a second package of the studio's, Not started, as a Gift from their page. */
async function giveAnother(who: Booked): Promise<string> {
  const { packageName } = studio().catalogue
  const { class_packages } = await read<{ class_packages: { id: string; name: string }[] }>('/class-packages')
  const pack = class_packages.find(p => p.name === packageName)
  if (!pack) throw new Error(`no ${packageName} in the catalogue`)
  const { client_package_id } = await send<{ client_package_id: string }>(`/clients/${who.client_id}/packages`, {
    request_id: randomUUID(),
    package_kind: 'class',
    package_id: pack.id,
    price_sgd: '0.00',
    total_sgd: '0.00',
    payment_method: 'gift',
    processed_by: 'customer',
    note: 'For the change package journey',
  })
  return client_package_id
}

/** The package that pays for the booking now, as the backend has it. */
const payingFor = async (who: Booked) =>
  (await read<{ current: { client_package_id: string; remaining: number } }>(`/bookings/${who.booking_id}/package-options`)).current

const rowOf = (page: Page, name: string): Locator => page.getByTestId('attendance-row').filter({ hasText: name })
/** A phone's details of a client, opened under their row from their name. */
const details = (page: Page) => page.getByTestId('client-details')
/** Change package itself: the dialog over the list. */
const panel = (page: Page) => page.getByRole('dialog').filter({ has: page.getByTestId('change-package') })
const change = (within: Locator) => within.getByRole('button', { name: 'Change package' })

async function openClassPage(page: Page) {
  const { urls, classes } = studio()
  await page.goto(`${urls.portal}/admin/schedule/class/${classes.attendance.id}?tab=attendance`)
  await expect(page.getByTestId('attendance-row').first()).toBeVisible()
}

test('PKG-131 an Admin moves a class to another package by keyboard alone, is told what it does first, gives a reason, and two presses move one credit', async ({
  page,
}) => {
  const { catalogue } = studio()
  const hugo = await bookedAs('Hugo Ferreira')
  const second = await giveAnother(hugo)
  const was = await payingFor(hugo)
  await holdAdminSession(page, admin)
  await openClassPage(page)

  // The package in the row is the control.
  const name = change(rowOf(page, 'Hugo Ferreira'))
  await expect(name).toHaveText(catalogue.packageName)
  await expect(name).toHaveAccessibleName(`${catalogue.packageName}, Change package for Hugo Ferreira`)
  await name.focus()
  await page.keyboard.press('Enter')
  await expect(page.getByRole('dialog', { name: catalogue.packageName })).toContainText('Paid for Hugo Ferreira')
  await expect(panel(page).getByRole('definition')).toHaveText([
    `${was.remaining} of ${catalogue.packageCredits}`,
    /^\d{1,2} \w{3} \d{4}$/,
    /^\d{1,2} \w{3} \d{4}$/,
    `S$${Number(catalogue.packagePriceSgd).toFixed(2)}`,
  ])

  // Escape leaves everything as it was, with focus back on the package.
  await page.keyboard.press('Escape')
  await expect(panel(page)).toHaveCount(0)
  await expect(name).toBeFocused()

  await page.keyboard.press('Enter')
  await panel(page).getByRole('button', { name: 'Change package' }).focus()
  await page.keyboard.press('Enter')
  const choose = page.getByRole('dialog', { name: 'Change package for Hugo Ferreira' })
  const other = choose.getByRole('group', { name: 'Can pay for this class' }).getByRole('radio')
  await expect(other).toHaveCount(1)
  await expect(other).toHaveAccessibleName(new RegExp(`^${catalogue.packageName}\\s*Not started.*${catalogue.packageCredits} left$`))
  const next = choose.getByRole('button', { name: 'Next' })
  await expect(next).toBeDisabled()
  // Focus came with the step, so the package is one Tab away.
  await page.keyboard.press('Tab')
  await expect(other).toBeFocused()
  await page.keyboard.press('Space')
  await expect(next).toBeEnabled()
  await page.keyboard.press('Enter')

  const confirm = page.getByRole('dialog', { name: `Move this class to ${catalogue.packageName}?` })
  await expect(confirm.getByRole('row')).toHaveText([
    /PackageNowAfter/,
    new RegExp(`${was.remaining} left\\s*${was.remaining + 1} left$`),
    new RegExp(`${catalogue.packageCredits} left\\s*${catalogue.packageCredits - 1} left$`),
  ])
  await expect(confirm.getByTestId('package-warning')).toContainText(`This starts ${catalogue.packageName}.`)
  await expect(confirm.getByTestId('package-warning')).toContainText(/would start today and it would expire on \d/)

  // No reason, no change: it says so and waits in the box.
  const save = confirm.getByTestId('package-change-confirm')
  await save.click()
  const reason = confirm.getByLabel('Reason (required)')
  await expect(reason).toBeFocused()
  await expect(reason).toHaveAccessibleDescription(/Say why/)
  await page.keyboard.type('Client wants this class on the new package')
  // Words are not thrown away by a stray Escape.
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: 'Keep editing' }).click()

  const sent: string[] = []
  page.on('request', r => {
    if (r.method() === 'POST' && r.url().endsWith('/package-change')) sent.push(r.url())
  })
  await save.dblclick()
  await expect(panel(page)).toHaveCount(0)
  await expect(page.getByText('now pays for Hugo Ferreira’s class.')).toBeVisible()
  expect(sent).toHaveLength(1)
  await expect(name).toBeFocused()

  expect(await payingFor(hugo)).toMatchObject({ client_package_id: second, remaining: catalogue.packageCredits - 1 })
  // The row was read again without a reload, and the booking is as it was.
  await expect(rowOf(page, 'Hugo Ferreira').getByRole('cell', { name: String(catalogue.packageCredits - 1), exact: true })).toBeVisible()
  await expect(rowOf(page, 'Hugo Ferreira')).toHaveAttribute('data-status', 'booked')
})

test.describe('on a phone', () => {
  test.use({ viewport: { width: 360, height: 640 }, hasTouch: true, isMobile: true })

  test('PKG-132 Change is a thumb’s size, the panel fits, and when someone else changes the package meanwhile it says so and starts again; an Instructor sees only the name', async ({
    page,
    browser,
  }) => {
    const { catalogue, urls, classes } = studio()
    const isolde = await bookedAs('Isolde Tan')
    const second = await giveAnother(isolde)
    const first = (await payingFor(isolde)).client_package_id
    await holdAdminSession(page, admin)
    await openClassPage(page)

    await rowOf(page, 'Isolde Tan').getByRole('button', { name: 'Isolde Tan', exact: true }).tap()
    await expect(details(page)).toContainText(catalogue.packageName)
    const size = (await change(details(page)).boundingBox())!
    expect(size.width).toBeGreaterThanOrEqual(43.5)
    expect(size.height).toBeGreaterThanOrEqual(43.5)

    const fits = async () => {
      const box = (await panel(page).boundingBox())!
      expect(box.x).toBeGreaterThanOrEqual(0)
      expect(box.x + box.width).toBeLessThanOrEqual(360)
      expect(box.y + box.height).toBeLessThanOrEqual(640)
      expect(await panel(page).evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
    }
    await change(details(page)).tap()
    await fits()
    await panel(page).getByRole('button', { name: 'Change package' }).tap()
    // The whole line is the target, not the dot alone.
    await panel(page).getByText('Not started').tap()
    await fits()
    await panel(page).getByRole('button', { name: 'Next' }).tap()
    await panel(page).getByLabel('Reason (required)').fill('Asked at the desk')
    await expect(panel(page).getByTestId('package-change-confirm')).toBeInViewport()
    await fits()

    // Another Admin gets there first.
    await send(`/bookings/${isolde.booking_id}/package-change`, {
      current_client_package_id: first,
      client_package_id: second,
      reason: 'From the other desk',
    })
    await panel(page).getByTestId('package-change-confirm').tap()
    await expect(panel(page).getByRole('alert')).toContainText('has changed since you opened this')
    await panel(page).getByRole('button', { name: 'See what pays now' }).tap()
    await expect(panel(page).getByRole('definition').first()).toHaveText(
      `${catalogue.packageCredits - 1} of ${catalogue.packageCredits}`,
    )
    expect((await payingFor(isolde)).remaining, 'one change, not two').toBe(catalogue.packageCredits - 1)

    const instructor = await browser.newContext()
    try {
      const theirs = await instructor.newPage()
      await holdAdminSession(theirs, await staffHeaders(desk, 'instructor'))
      await theirs.goto(`${urls.portal}/instructor/schedule/class/${classes.attendance.id}?tab=attendance`)
      // On a desktop, where the Admin's is a button, and on a phone.
      await theirs.setViewportSize({ width: 1280, height: 720 })
      await expect(rowOf(theirs, 'Isolde Tan').getByRole('cell').nth(2)).toHaveText(catalogue.packageName)
      await expect(change(theirs.getByTestId('client-list'))).toHaveCount(0)
      await theirs.setViewportSize({ width: 360, height: 640 })
      await rowOf(theirs, 'Isolde Tan').getByRole('button', { name: 'Isolde Tan', exact: true }).click()
      await expect(details(theirs)).toContainText(catalogue.packageName)
      await expect(change(theirs.getByTestId('client-list'))).toHaveCount(0)
    } finally {
      await instructor.close()
    }
  })
})
