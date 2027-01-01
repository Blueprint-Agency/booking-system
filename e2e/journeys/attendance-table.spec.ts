import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test'
import { adminHeaders, holdAdminSession, staffHeaders, studio, studioTimezone } from '../src/studio'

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

/** The Attendance page on the class's own day, which is over by now and may be yesterday at the studio, with the class picked. */
async function openAttendancePage(page: Page, request: APIRequestContext, who: 'admin' | 'instructor' = 'admin') {
  const { urls, classes } = studio()
  const timeZone = await studioTimezone(request)
  const day = new Intl.DateTimeFormat('en-CA', { timeZone }).format(new Date(classes.attendance.startsAt))
  await page.goto(`${urls.portal}/${who}/check-in?date=${day}&session=class:${classes.attendance.id}`)
  await expect(page.getByTestId('attendance-row').first()).toBeVisible()
}

/** One of the totals, which is the filter of that name. */
const filter = (page: Page, name: string) =>
  page.getByRole('group', { name: 'Show' }).getByRole('button', { name: new RegExp(`^${name}`) })

test('CHK-15 staff mark a member attended at once, call them a no-show after all, and read who did what; the Attendance page has the same', async ({
  page,
  request,
}) => {
  const { catalogue, staff } = studio()
  await holdAdminSession(page, await adminHeaders(request))
  await openClassPage(page)
  await expect(totals(page)).toHaveText(/All\s*16\s*Booked\s*16\s*Attended\s*0\s*No-show\s*0\s*Late cancel\s*0/)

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
  await expect(history.getByRole('listitem')).toHaveText([/^Attended to No-show/, /^Booked to Attended/, /^Booked/])
  await expect(history.getByRole('listitem').first()).toContainText(`Manual, ${staff.admin.name}`)
  // The booking code is in the table, and is not said again here.
  await expect(history).not.toContainText(/RT-/)
  await page.keyboard.press('Escape')
  await expect(alex.getByRole('cell', { name: /^RT-[0-9A-Z]{6}$/ })).toBeVisible()

  // The same table from the Attendance page, on the class's own day.
  await openAttendancePage(page, request)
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
  await openAttendancePage(page, request)
  await expect(page.getByTestId('check-in-session').first()).toBeVisible()
  await expectNothingCutOff(page)

  const heads = page.getByRole('columnheader').locator('visible=true')
  const cleo = rowOf(page, 'Cleo Marsh')
  if ((await cleo.getAttribute('data-status')) !== 'attended') await choose(cleo, 'Attended')
  await expect(cleo).toHaveAttribute('data-status', 'attended')
  // Beside the open sidebar, twelve columns and a row one line high, a marked one's Updated by included.
  for (const width of [1440, 1600]) {
    await page.setViewportSize({ width, height: 900 })
    await expect(heads).toHaveText([
      '#', 'Client name', 'Booking code', 'Visits', 'Email', 'Phone', 'Payment type', 'Expiration date', 'Remaining', 'Status', 'Method', 'Updated by',
    ])
    const heights = await page.getByTestId('attendance-row').evaluateAll((rows) => rows.map((r) => r.getBoundingClientRect().height))
    expect(Math.max(...heights), `${width}px`).toBeLessThan(50)
  }
  await expect(cleo.getByRole('link', { name: 'Email Cleo Marsh' })).toHaveAttribute('href', /^mailto:/)

  // A phone has Status at the right, and call, email and history in a menu beside it.
  await page.setViewportSize({ width: 390, height: 844 })
  await expect(heads).toHaveCount(0)
  await expect(cleo).toContainText(/left, expires/)
  await expect(cleo.getByRole('cell', { name: /^RT-[0-9A-Z]{6}$/ })).toBeVisible()
  const more = cleo.getByRole('button', { name: 'More for Cleo Marsh' })
  for (const control of [more, cleo.getByRole('combobox')]) {
    const box = (await control.boundingBox())!
    expect(box.width).toBeGreaterThanOrEqual(43.5)
    expect(box.height).toBeGreaterThanOrEqual(43.5)
  }
  await more.click()
  await expect(page.getByRole('menuitem')).toHaveText([/^Call/, 'Email', 'History'])
  await expect(page.getByRole('menuitem', { name: /^Call/ })).toHaveAttribute('href', /^tel:\+?\d+$/)
  await expect(page.getByRole('menuitem', { name: 'Email' })).toHaveAttribute('href', /^mailto:/)
  await page.getByRole('menuitem', { name: 'History' }).click()
  await expect(page.getByTestId('booking-history')).toContainText('Booked to Attended')
  await page.keyboard.press('Escape')
  await expect(more).toBeFocused()
  // The name opens the profile in a new tab here, and its label says so after it.
  const [name, status] = [await cleo.getByRole('link', { name: /^Cleo Marsh/ }).boundingBox(), await cleo.getByRole('combobox').boundingBox()]
  expect(status!.x).toBeGreaterThan(name!.x + name!.width)
  // Without headings to press, a phone sorts from beside the totals.
  await page.getByRole('combobox', { name: /^Sort by/ }).click()
  await page.getByRole('option', { name: 'Attended order' }).click()
  await expect(page.getByTestId('attendance-row').first()).toHaveAttribute('data-status', 'attended')
})

test('CHK-94 a total narrows the table to its status, and a row changed meanwhile stays, with the keyboard on it, until the total is pressed again', async ({
  page,
  request,
}) => {
  await holdAdminSession(page, await adminHeaders(request))
  await openClassPage(page)
  const dev = rowOf(page, 'Dev Anand')
  await expect(dev).toHaveAttribute('data-status', 'booked')
  const rows = page.getByTestId('attendance-row')
  const booked = filter(page, 'Booked')
  await booked.click()
  await expect(booked).toHaveAttribute('aria-pressed', 'true')
  await expect(filter(page, 'All')).toHaveAttribute('aria-pressed', 'false')
  const count = await rows.count()
  await expect(booked).toHaveText(new RegExp(`Booked\\s*${count}$`))
  await expect(page.locator('[data-testid=attendance-row]:not([data-status=booked])')).toHaveCount(0)

  // By the keyboard alone: open the status, pick the first choice.
  const status = dev.getByRole('combobox')
  await status.focus()
  await page.keyboard.press('Enter')
  await expect(page.getByRole('option').first()).toHaveText(/^Attended/)
  await page.keyboard.press('Enter')
  await expect(dev).toHaveAttribute('data-status', 'attended')
  await expect(status).toBeFocused()
  await expect(rows).toHaveCount(count)
  await expect(booked).toHaveText(new RegExp(`Booked\\s*${count - 1}$`))
  await expect(page.getByTestId('attendance-moved')).toContainText('1 row changed and still listed here.')
  await page.getByTestId('attendance-moved').getByRole('button', { name: 'Hide' }).click()
  await expect(dev).toHaveCount(0)
  await expect(booked).toBeFocused()

  // Nothing found says so, and one press brings everyone back.
  await page.getByRole('searchbox').fill('nobody by this name')
  await expect(page.getByText('No one under Booked matches “nobody by this name”.')).toBeVisible()
  await page.getByRole('button', { name: 'Show everyone' }).click()
  await expect(filter(page, 'All')).toHaveAttribute('aria-pressed', 'true')
  await expect(dev).toBeVisible()
  // The code on the row is what the search takes too.
  const code = (await dev.getAttribute('data-booking-code'))!
  await page.getByRole('searchbox').fill(code.toLowerCase())
  await expect(rows).toHaveCount(1)
  await expect(dev).toBeVisible()
})

test('CHK-95 the headings sort the table: Updated by in the order members attended, Client name by name', async ({ page, request }) => {
  await holdAdminSession(page, await adminHeaders(request))
  await openClassPage(page)
  await page.setViewportSize({ width: 1440, height: 900 })
  // Attended in an order that is not the alphabet's.
  for (const name of ['Nia Okafor', 'Kit Nakamura']) {
    const row = rowOf(page, name)
    if ((await row.getAttribute('data-status')) !== 'attended') await choose(row, 'Attended')
    await expect(row).toHaveAttribute('data-status', 'attended')
  }
  const byName = page.getByRole('columnheader', { name: 'Client name' })
  const byUpdate = page.getByRole('columnheader', { name: /^Updated by/ })
  await expect(byName).toHaveAttribute('aria-sort', 'ascending')
  await expect(byUpdate).toHaveAttribute('aria-sort', 'none')
  const order = () => page.getByTestId('attendance-row').evaluateAll((rows) => rows.map((r) => r.querySelector('a')!.textContent!))
  const alphabetical = await order()
  expect(alphabetical.indexOf('Kit Nakamura')).toBeLessThan(alphabetical.indexOf('Nia Okafor'))

  await byUpdate.getByRole('button').focus()
  await page.keyboard.press('Enter')
  await expect(byUpdate).toHaveAttribute('aria-sort', 'ascending')
  await expect(byName).toHaveAttribute('aria-sort', 'none')
  const arrived = await order()
  expect(arrived.indexOf('Nia Okafor')).toBeLessThan(arrived.indexOf('Kit Nakamura'))
  await expect(page.getByTestId('attendance-row').first()).toHaveAttribute('data-status', 'attended')

  await byName.getByRole('button').click()
  expect(await order()).toEqual(alphabetical)
})

test('CHK-96 the class page opens on its roster; the waitlist, the details and the edit form are tabs, and an edit begun in one is not lost by looking at another', async ({
  page,
  request,
}) => {
  const { urls, catalogue, classes, staff } = studio()
  await holdAdminSession(page, await adminHeaders(request))
  await page.goto(`${urls.portal}/admin/schedule/class/${classes.staffWaitlist.id}`)
  await expect(page.getByRole('heading', { level: 1, name: catalogue.staffWaitlistClassType })).toBeVisible()
  await expect(page.getByTestId('session-facts')).toContainText(staff.instructor.name)
  await expect(page.getByTestId('session-facts')).toContainText(/\d+ of \d+ places taken/)
  const tab = (name: RegExp) => page.getByRole('tab', { name })
  await expect(tab(/^Roster/)).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByTestId('attendance-table')).toBeVisible()

  // By the arrow keys, as tabs are; the address names the one that is open.
  await tab(/^Roster/).focus()
  await page.keyboard.press('ArrowRight')
  await expect(tab(/^Waitlist \(\d+\)/)).toBeFocused()
  await expect(page).toHaveURL(/\?tab=waitlist$/)
  await expect(page.getByTestId('attendance-table')).toBeHidden()
  await tab(/^Class details/).click()
  await expect(page).toHaveURL(/\?tab=details$/)
  for (const fact of ['Scheduled by', 'Accepts', 'Credit cost', 'Online', 'Buffer']) {
    await expect(page.getByRole('tabpanel').getByText(fact, { exact: true }).first()).toBeVisible()
  }
  await expect(page.getByRole('button', { name: 'Cancel class' }).locator('visible=true')).toBeVisible()

  const pay = page.getByLabel('Main instructor pay (S$)')
  await pay.fill('123')
  await expect(tab(/^Class details, not saved/)).toBeVisible()
  await tab(/^Roster/).click()
  await expect(page).toHaveURL(new RegExp(`/class/${classes.staffWaitlist.id}$`))
  await expect(pay).toBeHidden()
  // Leaving the page asks; looking back finds the edit as it was.
  await page.getByRole('link', { name: 'Back to Schedule' }).click()
  const ask = page.getByRole('dialog', { name: /Discard/ })
  await ask.getByRole('button', { name: /Keep/ }).click()
  await tab(/^Class details/).click()
  await expect(pay).toHaveValue('123')

  // A link to a tab opens on it.
  await page.getByRole('link', { name: 'Back to Schedule' }).click()
  await ask.getByRole('button', { name: /Discard/ }).click()
  await page.waitForURL(/\/admin\/schedule$/)
  await page.goto(`${urls.portal}/admin/schedule/class/${classes.staffWaitlist.id}?tab=details`)
  await expect(pay).toBeVisible()
  await expect(pay).not.toHaveValue('123')
})

test('CHK-97 an instructor has the same pages without a member’s email or phone, or the edit form', async ({ page, request }) => {
  const { urls, classes } = studio()
  await holdAdminSession(page, await staffHeaders(request, 'instructor'))
  await page.goto(`${urls.portal}/instructor/schedule/class/${classes.attendance.id}`)
  await expect(page.getByTestId('attendance-row').first()).toBeVisible()
  await expectNothingCutOff(page)
  await page.setViewportSize({ width: 1440, height: 900 })
  await expect(page.getByRole('columnheader').locator('visible=true')).toHaveText([
    '#', 'Client name', 'Booking code', 'Visits', 'Payment type', 'Expiration date', 'Remaining', 'Status', 'Method', 'Updated by',
  ])
  await page.getByRole('tab', { name: 'Class details' }).click()
  await expect(page.getByText('Accepts', { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Save changes' })).toHaveCount(0)

  await openAttendancePage(page, request, 'instructor')
  await page.setViewportSize({ width: 390, height: 844 })
  await page.getByTestId('attendance-row').first().getByRole('button', { name: /^More for/ }).click()
  await expect(page.getByRole('menuitem')).toHaveText(['History'])
})
