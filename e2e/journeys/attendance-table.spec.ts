import { expect, test, type Locator, type Page } from '@playwright/test'
import { adminHeaders, holdAdminSession, studio } from '../src/studio'

/**
 * Journeys: the attendance table, on a class of sixteen that is over, so every
 * change of Status is open on it. The same table on the class page and the
 * Attendance page; what each change does with the credit, and who may make it,
 * is the backend suite's to prove (be/src/test/booking-status.test.ts).
 */

/** The table's sidebar-open widths, a phone's first. */
const WIDTHS = [360, 390, 768, 1024, 1280, 1440, 1600]

const rowOf = (page: Page, name: string): Locator =>
  page.getByTestId('attendance-row').filter({ has: page.getByRole('link', { name: new RegExp(`^${name}`) }) })

/** Opens a row's Status and chooses one of what it offers. */
async function choose(row: Locator, to: string) {
  await row.getByRole('combobox').click()
  await row.page().getByRole('option', { name: new RegExp(`^${to}`) }).click()
}

const totals = (page: Page) => page.getByTestId('attendance-totals')

async function openClassPage(page: Page) {
  const { urls, classes } = studio()
  await page.goto(`${urls.portal}/admin/schedule/class/${classes.attendance.id}`)
  await expect(page.getByTestId('attendance-row')).toHaveCount(16)
}

test('CHK-15 staff mark a member attended at once, call them a no-show after all, and read who did what; the Attendance page has the same', async ({
  page,
  request,
}) => {
  const { catalogue, staff } = studio()
  await holdAdminSession(page, await adminHeaders(request))
  await openClassPage(page)
  await expect(totals(page)).toHaveText(/Booked\s*16\s*Attended\s*0\s*No-show\s*0\s*Late cancel\s*0/)

  const alex = rowOf(page, 'Alex Morgan')
  await expect(alex.getByRole('combobox')).toHaveAccessibleName('Booked, status for Alex Morgan')
  await choose(alex, 'Attended')
  await expect(alex).toHaveAttribute('data-status', 'attended')
  await expect(totals(page)).toHaveText(/Booked\s*15\s*Attended\s*1/)

  // A no-show asks first, and says the credit stays used.
  await choose(alex, 'No-show')
  const ask = page.getByRole('dialog', { name: 'Mark Alex Morgan as a no-show?' })
  await expect(ask).toContainText('The credit stays used')
  await ask.getByRole('button', { name: 'Not now' }).click()
  await expect(alex).toHaveAttribute('data-status', 'attended')
  await choose(alex, 'No-show')
  await ask.getByTestId('status-confirm').click()
  await expect(alex).toHaveAttribute('data-status', 'no_show')

  await alex.getByRole('button', { name: /history for Alex Morgan$/ }).locator('visible=true').click()
  const history = page.getByTestId('booking-history')
  await expect(history).toContainText(/RT-[0-9A-Z]{6}/)
  await expect(history.getByRole('listitem')).toHaveText([/^Attended to No-show/, /^Booked to Attended/, /^Booked/])
  await expect(history.getByRole('listitem').first()).toContainText(`Manual, ${staff.admin.name}`)
  await page.keyboard.press('Escape')

  // The same table from the Attendance page, on the class's own day.
  await page.getByTestId('open-in-check-in').click()
  await expect(page.getByTestId('attendance-table')).toHaveAccessibleName(`Attendance for ${catalogue.attendanceClassType}`)
  await expect(alex).toHaveAttribute('data-status', 'no_show')
  // Taken back at once: an undo asks nothing.
  await choose(alex, 'Booked')
  await expect(alex).toHaveAttribute('data-status', 'booked')
  await page.reload()
  await expect(alex).toHaveAttribute('data-status', 'booked')
})

test('CXL-95 a late cancel keeps its row at the bottom, and its returned credit puts it under Cancelled', async ({
  page,
  request,
}) => {
  const { catalogue } = studio()
  await holdAdminSession(page, await adminHeaders(request))
  await openClassPage(page)
  const bea = rowOf(page, 'Bea Lindqvist')

  await bea.getByRole('combobox').click()
  await expect(page.getByRole('option')).toHaveText([
    'Attended',
    'No-showCredit stays used',
    'Late cancelFrees the place, credit stays used',
    'CancelledFrees the place, credit returned',
  ])
  await page.getByRole('option', { name: /^Late cancel/ }).click()
  await page.getByTestId('status-confirm').click()
  await expect(bea).toHaveAttribute('data-status', 'late_cancel')
  await expect(page.getByTestId('attendance-row').last()).toHaveAttribute('data-status', 'late_cancel')

  await choose(bea, 'Cancelled')
  const ask = page.getByRole('dialog', { name: "Return Bea Lindqvist's credit?" })
  await expect(ask).toContainText(`1 credit goes back to ${catalogue.packageName}`)
  await ask.getByTestId('status-confirm').click()
  await expect(page.getByTestId('attendance-row')).toHaveCount(15)
  await page.getByText('Cancelled (1)').click()
  const gone = page.getByTestId('attendance-cancelled-row')
  await expect(gone).toContainText('Bea Lindqvist')
  await expect(gone).toContainText('credit returned')
  await expect(gone.getByRole('combobox')).toHaveCount(0)

  // Back on the class the only way there is: added again, the live booking is her row.
  await page.getByRole('button', { name: 'Add member' }).click()
  await page.getByLabel('Search members').fill('Bea Lind')
  await page.getByRole('button', { name: 'Add Bea Lindqvist' }).click()
  await expect(bea).toHaveAttribute('data-status', 'booked')
  await expect(page.getByTestId('attendance-row')).toHaveCount(16)
})

/** At every width, nothing runs past the page or the table, and no cell holds more than it shows. */
async function expectNothingCutOff(page: Page) {
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 900 })
    await expect
      .poll(() =>
        page.evaluate(() => {
          const wrong: string[] = []
          const table = document.querySelector('[data-testid=attendance-table]')!
          const edge = table.getBoundingClientRect().right
          for (const el of [document.documentElement, document.querySelector('main')!, table, ...table.querySelectorAll('tr, td, th')]) {
            if (el.scrollWidth - el.clientWidth > 1) wrong.push(`${el.tagName} "${el.textContent?.slice(0, 30)}" is ${el.scrollWidth - el.clientWidth}px too wide`)
            if (table.contains(el) && el.getBoundingClientRect().right > edge + 1) wrong.push(`${el.tagName} runs past the table`)
          }
          return wrong
        }),
        { message: `${width}px` },
      )
      .toEqual([])
  }
}

test('CHK-92 nothing on the table is cut off or scrolls sideways, from a phone to a wide screen', async ({ page, request }) => {
  await holdAdminSession(page, await adminHeaders(request))
  await openClassPage(page)
  await expectNothingCutOff(page)

  // The same under the Attendance page's strip of sessions, which is longer than a phone is wide.
  await page.getByTestId('open-in-check-in').click()
  await page.waitForURL(/\/check-in\?/)
  await expect(page.getByTestId('check-in-session').first()).toBeVisible()
  await expect(page.getByTestId('attendance-row').first()).toBeVisible()
  await expectNothingCutOff(page)

  const heads = page.getByRole('columnheader').locator('visible=true')
  await expect(heads).toHaveText([
    '#', 'Client name', 'Visits', 'Email', 'Phone', 'Payment type', 'Expiration date', 'Remaining', 'Status', 'Method', 'Updated by',
  ])
  const cleo = rowOf(page, 'Cleo Marsh')
  await expect(cleo.getByRole('link', { name: 'Email Cleo Marsh' })).toHaveAttribute('href', /^mailto:/)

  // A phone keeps call and write one tap away, and Status at the right.
  await page.setViewportSize({ width: 390, height: 844 })
  await expect(heads).toHaveCount(0)
  await expect(cleo).toContainText(/left, expires/)
  for (const name of [/^Call Cleo Marsh/, 'Email Cleo Marsh']) {
    const box = await cleo.getByRole('link', { name }).boundingBox()
    expect(box!.width).toBeGreaterThanOrEqual(43.5)
    expect(box!.height).toBeGreaterThanOrEqual(43.5)
  }
  // The name opens the profile in a new tab here, and its label says so after it.
  const [name, status] = [await cleo.getByRole('link', { name: /^Cleo Marsh/ }).boundingBox(), await cleo.getByRole('combobox').boundingBox()]
  expect(status!.x).toBeGreaterThan(name!.x + name!.width)
})
