import { expect, test, type APIRequestContext, type Locator, type Page, type Route } from '@playwright/test'
import { adminHeaders, holdAdminSession, staffHeaders, studio, studioTimezone } from '../src/studio'

/**
 * Journeys: a class's client list, on a class of sixteen that is over, so every
 * change of Status is open on it. It is one list, on the class page's
 * Attendance tab and on the Attendance page; what each change does with the
 * credit, and who may make it, is the backend suite's to prove
 * (be/src/test/booking-status.test.ts).
 */

/** The widths it is used at, a phone's first. At 768 the list is as narrow as it is with columns. */
const WIDTHS = [360, 390, 690, 768, 1024, 1280, 1440, 1600]

/** One sign-in for the whole file: sign-ins are limited over every journey in the run. */
let admin!: Record<string, string>
test.beforeAll(async ({ playwright }) => {
  const request = await playwright.request.newContext({ extraHTTPHeaders: { 'x-forwarded-for': '198.18.77.79' } })
  try {
    admin = await adminHeaders(request)
  } finally {
    await request.dispose()
  }
})

const rows = (page: Page) => page.getByTestId('attendance-row')
const rowOf = (page: Page, name: string): Locator => rows(page).filter({ has: page.getByText(name, { exact: true }) })
const names = (page: Page) => rows(page).evaluateAll(all => all.map(r => r.querySelector('button')!.textContent!))
/** Every column, on a list wide enough for them all. */
const COLUMNS = ['Client', 'Booking code', 'Package', 'Expires', 'Left', 'Visits', 'Status', 'Method', 'Updated']
/** A row's cell under one of them. */
const cellOf = (row: Locator, column: string) => row.getByRole('cell').nth(COLUMNS.indexOf(column))

/** One of the filters over the list, by its name. */
const filter = (page: Page, name: string) =>
  page.getByRole('group', { name: 'Show' }).getByRole('button', { name: new RegExp(`^${name}\\s*\\d+$`) })

/** Opens a row's Status and chooses one of what it offers. */
async function choose(row: Locator, to: string) {
  await row.getByRole('combobox').click()
  await row.page().getByRole('option', { name: new RegExp(`^${to}`) }).click()
}

/** What a narrow list has no room for, opened under the row from the client's name. */
async function openDetails(page: Page, name: string): Promise<Locator> {
  await rowOf(page, name).getByRole('button', { name, exact: true }).click()
  const details = page.getByTestId('client-details')
  await expect(details).toBeVisible()
  return details
}

const classPath = (who: 'admin' | 'instructor' = 'admin') =>
  `${studio().urls.portal}/${who}/schedule/class/${studio().classes.attendance.id}`

async function openClassPage(page: Page, who: 'admin' | 'instructor' = 'admin') {
  await page.goto(`${classPath(who)}?tab=attendance`)
  await expect(rows(page).first()).toBeVisible()
}

/** The class's own day at the studio. It is over by now, and may be yesterday. */
async function classDay(request: APIRequestContext) {
  const timeZone = await studioTimezone(request)
  return new Intl.DateTimeFormat('en-CA', { timeZone }).format(new Date(studio().classes.attendance.startsAt))
}

/** The Attendance page on that day, with the class picked. */
async function openAttendancePage(page: Page, request: APIRequestContext, who: 'admin' | 'instructor' = 'admin') {
  const { urls, classes } = studio()
  await page.goto(`${urls.portal}/${who}/check-in?date=${await classDay(request)}&session=class:${classes.attendance.id}`)
  await expect(rows(page).first()).toBeVisible()
}

test('CHK-15, CHK-47 a change of status shows on the class page, the Attendance page and the schedule alike, and the row says how, who made it and when', async ({
  page,
  request,
}) => {
  const { catalogue, staff, urls } = studio()
  await holdAdminSession(page, admin)
  await openClassPage(page)
  await expect(filter(page, 'All')).toHaveText(/All\s*16/)
  await expect(filter(page, 'Booked')).toHaveText(/Booked\s*16/)
  // A filter that holds nobody is not there.
  await expect(filter(page, 'Attended')).toHaveCount(0)

  const alex = rowOf(page, 'Alex Morgan')
  await expect(alex.getByRole('combobox')).toHaveAccessibleName('Booked, status for Alex Morgan')
  await choose(alex, 'Attended')
  await expect(alex).toHaveAttribute('data-status', 'attended')
  await expect(filter(page, 'Booked')).toHaveText(/Booked\s*15/)
  await expect(filter(page, 'Attended')).toHaveText(/Attended\s*1/)

  // A no-show asks first, and says the credit stays used.
  await choose(alex, 'No-show')
  const ask = page.getByRole('dialog', { name: 'Mark Alex Morgan as a no-show?' })
  await expect(ask).toContainText('The credit stays used')
  await ask.getByRole('button', { name: 'Not now' }).click()
  await expect(alex).toHaveAttribute('data-status', 'attended')
  await choose(alex, 'No-show')
  await ask.getByTestId('status-confirm').click()
  await expect(alex).toHaveAttribute('data-status', 'no_show')

  // The same list from the Attendance page, on the class's own day.
  await openAttendancePage(page, request)
  await expect(page.getByTestId('client-list')).toHaveAccessibleName(`Clients of ${catalogue.attendanceClassType}`)
  await expect(alex).toHaveAttribute('data-status', 'no_show')
  await expect(cellOf(alex, 'Method')).toHaveText('Manual')
  await expect(cellOf(alex, 'Updated')).toHaveText(new RegExp(`^${staff.admin.name}.*\\d{1,2}:\\d{2}[ap]m$`))
  // The teacher and the room are on the class's own page.
  await expect(page.getByTestId('session-facts')).toHaveCount(0)

  // Taken back here at once, since an undo asks nothing, and the class page has it.
  await choose(alex, 'Booked')
  await expect(alex).toHaveAttribute('data-status', 'booked')
  const classDetails = page.getByRole('link', { name: `Class details of ${catalogue.attendanceClassType}`, exact: true })
  await expect(classDetails).toHaveText('Class details')
  await classDetails.click()
  await page.waitForURL(/\/schedule\/class\//)
  await expect(page.getByTestId('session-facts')).toContainText(staff.instructor.name)
  await page.getByRole('tab', { name: 'Attendance' }).click()
  await expect(alex).toHaveAttribute('data-status', 'booked')

  // And the schedule says how many are left to mark.
  await page.goto(`${urls.portal}/admin/schedule?date=${await classDay(request)}`)
  await expect(page.getByRole('link', { name: new RegExp(catalogue.attendanceClassType) }).first()).toContainText('16 to mark')
})

test('CXL-95, CXL-113 a late cancel stays where it is until the list is asked for again, its returned credit puts it under Cancelled, and once she is added again it points at that booking', async ({
  page,
}) => {
  const { catalogue } = studio()
  await holdAdminSession(page, admin)
  await openClassPage(page)
  const before = await names(page)
  const bea = rowOf(page, 'Bea Lindqvist')

  await bea.getByRole('combobox').click()
  await expect(page.getByRole('option')).toHaveText(['Booked', 'Attended', 'No-showCredit used', 'Late cancelCredit used', 'CancelledCredit returned'])
  await expect(page.getByRole('option', { selected: true })).toHaveText('Booked')
  await page.getByRole('option', { name: /^Late cancel/ }).click()
  await page.getByTestId('status-confirm').click()
  await expect(bea).toHaveAttribute('data-status', 'late_cancel')
  expect(await names(page), 'nobody has moved').toEqual(before)
  // Asked for again, late cancels are last.
  await filter(page, 'All').click()
  await expect(bea).toHaveCount(0)
  await page.getByRole('button', { name: 'Next page' }).click()
  await expect(rows(page).last()).toHaveAttribute('data-status', 'late_cancel')

  await choose(bea, 'Cancelled')
  const ask = page.getByRole('dialog', { name: "Return Bea Lindqvist's credit?" })
  await expect(ask).toContainText(`1 credit goes back to ${catalogue.packageName}`)
  await ask.getByTestId('status-confirm').click()
  await expect(bea).toHaveAttribute('data-status', 'cancelled')
  await expect(filter(page, 'All')).toHaveText(/All\s*15/)

  await filter(page, 'Cancelled').click()
  await expect(rows(page)).toHaveCount(1)
  await expect(bea.getByRole('combobox')).toHaveAccessibleName('Cancelled, status for Bea Lindqvist')
  // Where the credit went is in the row, and on a phone in its details.
  await expect(bea.getByTestId('client-outcome')).toContainText('credit returned')
  await expect(bea.getByTestId('client-outcome')).toBeVisible()
  await page.setViewportSize({ width: 390, height: 844 })
  const details = await openDetails(page, 'Bea Lindqvist')
  await expect(details.getByRole('term').last()).toHaveText('Cancelled')
  await expect(details.getByRole('definition').last()).toContainText('credit returned')
  await page.setViewportSize({ width: 1280, height: 720 })

  // Added again, the live booking is her row.
  await page.getByRole('button', { name: 'Add member' }).click()
  await page.getByLabel('Search members').fill('Bea Lind')
  await page.getByRole('button', { name: 'Add Bea Lindqvist' }).click()
  await expect(bea).toHaveAttribute('data-status', 'booked')
  await expect(filter(page, 'All')).toHaveAttribute('aria-pressed', 'true')
  await expect(filter(page, 'All')).toHaveText(/All\s*16/)
  const code = (await bea.getAttribute('data-booking-code'))!

  // The cancelled one can't be brought back beside it: the question points at the other.
  await filter(page, 'Cancelled').click()
  await expect(bea).toHaveAttribute('data-status', 'cancelled')
  await choose(bea, 'Attended')
  const twice = page.getByRole('dialog', { name: 'Bea Lindqvist is already on this class' })
  await expect(twice).toContainText(code)
  await expect(twice.getByTestId('status-confirm')).toHaveCount(0)
  await twice.getByRole('button', { name: 'Show that booking' }).click()
  await expect(twice).toHaveCount(0)
  await expect(rows(page)).toHaveCount(1)
  await expect(bea).toHaveAttribute('data-booking-code', code)
})

test('CXL-107 Attended, Cancelled and Attended again: the question says what becomes of the credit, and the balance follows each time', async ({
  page,
}) => {
  const { catalogue } = studio()
  await holdAdminSession(page, admin)
  await openClassPage(page)
  const hugo = rowOf(page, 'Hugo Ferreira')
  const left = cellOf(hugo, 'Left')
  const before = Number(await left.textContent())
  expect(before).toBeGreaterThan(0)

  await choose(hugo, 'Attended')
  await expect(hugo).toHaveAttribute('data-status', 'attended')
  await expect(left).toHaveText(String(before))

  await choose(hugo, 'Cancelled')
  const cancel = page.getByRole('dialog', { name: "Cancel Hugo Ferreira's booking?" })
  await expect(cancel).toContainText(`1 credit goes back to ${catalogue.packageName}`)
  await cancel.getByTestId('status-confirm').click()
  await expect(hugo).toHaveAttribute('data-status', 'cancelled')
  await expect(left).toHaveText(String(before + 1))

  await hugo.getByRole('combobox').click()
  await expect(page.getByRole('option')).toHaveText([
    'BookedCredit taken again',
    'AttendedCredit taken again',
    'No-showCredit taken again',
    'Late cancelCredit taken again',
    'Cancelled',
  ])
  await expect(page.getByRole('option', { selected: true })).toHaveText('Cancelled')
  await page.getByRole('option', { name: /^Attended/ }).click()
  const back = page.getByRole('dialog', { name: 'Mark Hugo Ferreira as attended?' })
  await expect(back).toContainText(`1 credit is taken from ${catalogue.packageName} again`)
  await back.getByRole('button', { name: 'Not now' }).click()
  await expect(left).toHaveText(String(before + 1))
  await choose(hugo, 'Attended')
  await back.getByTestId('status-confirm').click()
  await expect(hugo).toHaveAttribute('data-status', 'attended')
  await expect(left).toHaveText(String(before))

  // As the other journeys found it.
  await choose(hugo, 'Booked')
  await expect(hugo).toHaveAttribute('data-status', 'booked')
})

/** All of it on the screen, and under neither the bar at the top nor the one at the foot of a phone. */
async function expectClearOfBars(page: Page, what: Locator) {
  await expect
    .poll(() =>
      what.evaluate(el => {
        const box = el.getBoundingClientRect()
        const foot = document.querySelector('[data-tab-bar]')?.getBoundingClientRect()
        const top = document.querySelector('header')!.getBoundingClientRect().bottom
        const bottom = foot?.height ? foot.top : window.innerHeight
        return box.top >= top - 1 && box.bottom <= bottom + 1
      }),
    )
    .toBe(true)
}

/** At every width, nothing runs past the page or the list, and no cell holds more than it shows. */
async function expectNothingCutOff(page: Page) {
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 900 })
    await expect
      .poll(
        () =>
          page.evaluate(() => {
            const wrong: string[] = []
            const list = document.querySelector('[data-testid=client-list]')!
            const edge = list.getBoundingClientRect().right
            for (const el of [document.documentElement, document.querySelector('main')!, list, ...list.querySelectorAll('tr, td, th')]) {
              if (!el.getClientRects().length) continue
              if (el.scrollWidth - el.clientWidth > 1) wrong.push(`${el.tagName} "${el.textContent?.slice(0, 30)}" is ${el.scrollWidth - el.clientWidth}px too wide`)
              if (list.contains(el) && el.getBoundingClientRect().right > edge + 1) wrong.push(`${el.tagName} runs past the list`)
            }
            return wrong
          }),
        { message: `${width}px` },
      )
      .toEqual([])
  }
}

test('CHK-92 the list has all nine columns on a desktop and two lines a client on a phone, and nothing is cut off or scrolls sideways between', async ({
  page,
  request,
}) => {
  await holdAdminSession(page, admin)
  await openClassPage(page)
  await expectNothingCutOff(page)
  await openAttendancePage(page, request)
  await expectNothingCutOff(page)

  const heads = page.getByRole('columnheader').locator('visible=true')
  for (const width of [1280, 1440, 1600]) {
    await page.setViewportSize({ width, height: 900 })
    await expect(heads).toHaveText(COLUMNS)
    if (width === 1280) continue
    // The client's own cell is the tallest thing in every row: a name, a phone and an email make 83px, and an
    // address as long as these studios' wraps onto one 16px line more.
    const heights = await rows(page).evaluateAll(all => all.map(r => r.getBoundingClientRect().height))
    expect(heights).toHaveLength(10)
    expect(Math.max(...heights), `${width}px`).toBeLessThanOrEqual(100)
  }
  await page.setViewportSize({ width: 1024, height: 768 })
  await expect(heads).toHaveText(['Client', 'Booking code', 'Package', 'Expires', 'Left', 'Status'])
  // Always with its year.
  await expect(rowOf(page, 'Cleo Marsh').getByRole('cell').nth(3)).toHaveText(/^\d{1,2} \w{3} \d{4}$/)

  await page.setViewportSize({ width: 390, height: 844 })
  await expect(heads).toHaveCount(0)
  const cleo = rowOf(page, 'Cleo Marsh')
  await expect(cleo.getByRole('cell').locator('visible=true')).toHaveText([/^Cleo Marsh\s+\S.*, \d+ left$/, /^Booked$/], { useInnerText: true })
  const [name, status] = [(await cleo.getByRole('cell').first().boundingBox())!, (await cleo.getByRole('combobox').boundingBox())!]
  expect(status.x).toBeGreaterThanOrEqual(name.x + name.width)
  expect(status.height).toBeGreaterThanOrEqual(43.5)
  // The whole left of the row opens the client, the line under the name too.
  await page.mouse.click(name.x + 40, name.y + name.height - 14)
  await expect(page.getByTestId('client-details')).toBeVisible()
  await expectNothingCutOff(page)
})

test('CHK-94 a filter narrows the list to its status, and a row changed meanwhile stays, with the keyboard on it, until the filter is pressed again', async ({
  page,
}) => {
  await holdAdminSession(page, admin)
  await openClassPage(page)
  const dev = rowOf(page, 'Dev Anand')
  await expect(dev).toHaveAttribute('data-status', 'booked')
  const booked = filter(page, 'Booked')
  await booked.click()
  await expect(booked).toHaveAttribute('aria-pressed', 'true')
  await expect(filter(page, 'All')).toHaveAttribute('aria-pressed', 'false')
  const count = Number((await booked.innerText()).match(/\d+/)![0])
  const before = await names(page)

  // By the keyboard alone: open the status, which starts on what it is now, and pick the next.
  const status = dev.getByRole('combobox')
  await status.focus()
  await page.keyboard.press('Enter')
  await expect(page.getByRole('option').nth(0)).toHaveText('Booked')
  await expect(page.getByRole('option').nth(1)).toHaveText(/^Attended/)
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  await expect(dev).toHaveAttribute('data-status', 'attended')
  await expect(status).toBeFocused()
  await expect(booked).toHaveText(new RegExp(`Booked\\s*${count - 1}$`))
  expect(await names(page)).toEqual(before)
  await booked.click()
  await expect(dev).toHaveCount(0)

  // Nothing found says so. The code is what the search takes too.
  const search = page.getByRole('searchbox')
  await search.fill('nobody by this name')
  await expect(page.getByText('No one matches “nobody by this name”.')).toBeVisible()
  await filter(page, 'All').click()
  await search.fill('Dev An')
  await expect(rows(page)).toHaveCount(1)
  await search.fill((await dev.getAttribute('data-booking-code'))!.toLowerCase())
  await expect(rows(page)).toHaveCount(1)
  await expect(dev).toBeVisible()
})

test('CHK-95 the headings sort the list, and press again to turn it round', async ({ page }) => {
  await holdAdminSession(page, admin)
  await openClassPage(page)
  await page.setViewportSize({ width: 1440, height: 900 })
  const search = page.getByRole('searchbox')
  // Marked in an order that is not the alphabet's.
  for (const name of ['Nia Okafor', 'Kit Nakamura']) {
    await search.fill(name)
    await choose(rowOf(page, name), 'Attended')
    await expect(rowOf(page, name)).toHaveAttribute('data-status', 'attended')
  }
  await search.fill('')
  await filter(page, 'Attended').click()
  const byName = page.getByRole('columnheader', { name: 'Client' })
  const byUpdate = page.getByRole('columnheader', { name: 'Updated' })
  await expect(byName).toHaveAttribute('aria-sort', 'ascending')
  await expect(byUpdate).toHaveAttribute('aria-sort', 'none')
  const two = async () => (await names(page)).filter(n => n === 'Nia Okafor' || n === 'Kit Nakamura')
  expect(await two()).toEqual(['Kit Nakamura', 'Nia Okafor'])

  await byUpdate.getByRole('button').focus()
  await page.keyboard.press('Enter')
  await expect(byUpdate).toHaveAttribute('aria-sort', 'ascending')
  await expect(byName).toHaveAttribute('aria-sort', 'none')
  expect(await two()).toEqual(['Nia Okafor', 'Kit Nakamura'])
  await page.keyboard.press('Enter')
  await expect(byUpdate).toHaveAttribute('aria-sort', 'descending')
  expect(await two()).toEqual(['Kit Nakamura', 'Nia Okafor'])
})

test('CHK-100 a list past ten has pages: a change keeps the page, and a filter, a search or another order goes back to the first', async ({
  page,
}) => {
  await holdAdminSession(page, admin)
  await openClassPage(page)
  await page.setViewportSize({ width: 1440, height: 900 })
  const pages = page.getByTestId('client-pages')
  await expect(rows(page)).toHaveCount(10)
  await expect(pages).toHaveText('1–10 of 16')
  const [back, next] = [pages.getByRole('button', { name: 'Previous page' }), pages.getByRole('button', { name: 'Next page' })]
  await expect(back).toBeDisabled()

  await next.click()
  await expect(pages).toHaveText('11–16 of 16')
  await expect(rows(page)).toHaveCount(6)
  await expect(next).toBeDisabled()
  const theo = rowOf(page, 'Theo Ash')
  await choose(theo, 'Attended')
  await expect(theo).toHaveAttribute('data-status', 'attended')
  await expect(pages).toHaveText('11–16 of 16')
  await choose(theo, 'Booked')
  await expect(theo).toHaveAttribute('data-status', 'booked')
  await expect(pages).toHaveText('11–16 of 16')

  await page.getByRole('columnheader', { name: 'Package' }).getByRole('button').click()
  await expect(pages).toHaveText('1–10 of 16')
  await next.click()
  await filter(page, 'Booked').click()
  await expect(pages).toHaveText(/^1–10 of \d+$/)
  await filter(page, 'All').click()
  await next.click()
  await page.getByRole('searchbox').fill('a')
  await expect(rows(page).first()).toBeVisible()
  await expect(pages).not.toContainText('11–')
  // Ten or fewer need no pages.
  await page.getByRole('searchbox').fill('Theo')
  await expect(rows(page)).toHaveCount(1)
  await expect(pages).toHaveCount(0)
})

test('CHK-101 every fact about a client is in their row on a desktop; narrower, their name opens the rest under it, by keyboard too, and closes it again', async ({
  page,
}) => {
  const { catalogue, staff } = studio()
  await holdAdminSession(page, admin)
  await openClassPage(page)
  await page.setViewportSize({ width: 1440, height: 900 })
  const gus = rowOf(page, 'Gus Oyelaran')
  const code = (await gus.getAttribute('data-booking-code'))!
  const EMAIL = /^delivered\+.+@resend\.dev$/
  const DAY = /^\d{1,2} \w{3} \d{4}$/

  const client = cellOf(gus, 'Client')
  const profile = client.getByRole('link', { name: 'Gus Oyelaran, profile, opens in a new tab' })
  await expect(profile).toHaveAttribute('href', /^\/admin\/customers\//)
  await expect(profile).toHaveAttribute('target', '_blank')
  await expect(client.getByRole('link', { name: /^Call/ })).toHaveAttribute('href', /^tel:\+?\d+$/)
  await expect(client.getByText(EMAIL)).toBeVisible()
  await expect(client.getByRole('link')).toHaveCount(2)
  await expect(client.getByRole('button')).toHaveCount(0)
  await expect(cellOf(gus, 'Booking code')).toHaveText(code)
  await expect(cellOf(gus, 'Package')).toHaveText(catalogue.packageName)
  await expect(cellOf(gus, 'Expires')).toHaveText(DAY)
  await expect(cellOf(gus, 'Left')).toHaveText(String(catalogue.packageCredits - 1))
  await expect(cellOf(gus, 'Visits')).toHaveText('0')
  await expect(cellOf(gus, 'Method')).toHaveText('–')
  await expect(cellOf(gus, 'Updated')).toHaveText('–')

  // Changed by keyboard, and the keyboard is still on it after.
  const status = gus.getByRole('combobox')
  await status.focus()
  await page.keyboard.press('Enter')
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  await expect(status).toHaveAccessibleName('Attended, status for Gus Oyelaran')
  await expect(status).toBeFocused()
  await expect(cellOf(gus, 'Visits')).toHaveText('1')
  await expect(cellOf(gus, 'Method')).toHaveText('Manual')
  await expect(cellOf(gus, 'Updated')).toContainText(staff.admin.name)

  // On a tablet the details hold only what the columns do not.
  const name = gus.getByRole('button', { name: 'Gus Oyelaran', exact: true })
  const details = page.getByTestId('client-details')
  await page.setViewportSize({ width: 768, height: 1024 })
  await expect(name).toHaveAttribute('aria-expanded', 'false')
  await name.focus()
  await page.keyboard.press('Enter')
  await expect(name).toHaveAttribute('aria-expanded', 'true')
  await expect(details).toHaveId((await name.getAttribute('aria-controls'))!)
  await expect(details.getByRole('term')).toHaveText(['Visits', 'Phone', 'Email', 'Method', 'Updated'])

  // On a phone they hold everything but the name and the Status.
  await page.setViewportSize({ width: 390, height: 844 })
  await expect(details.getByRole('term')).toHaveText([
    'Package', 'Left', 'Expires', 'Booking code', 'Visits', 'Phone', 'Email', 'Method', 'Updated',
  ])
  await expect(details.getByRole('definition')).toHaveText([
    new RegExp(`^${catalogue.packageName}\\s*Change$`),
    String(catalogue.packageCredits - 1),
    DAY,
    code,
    '1',
    /^\+?[\d ]+$/,
    EMAIL,
    'Manual',
    new RegExp(`^${staff.admin.name}, `),
  ])
  await expect(details.getByRole('link', { name: /^Call/ })).toHaveAttribute('href', /^tel:\+?\d+$/)
  const phoneProfile = details.getByRole('link', { name: 'Profile, opens in a new tab' })
  await expect(phoneProfile).toHaveAttribute('href', /^\/admin\/customers\//)
  await expect(phoneProfile).toHaveAttribute('target', '_blank')
  // Right under the row they belong to. Both measured at once: the page may still be settling to its new width.
  const gap = await details.evaluate(el => el.getBoundingClientRect().top - el.previousElementSibling!.getBoundingClientRect().bottom)
  expect(gap).toBeCloseTo(0, 0)
  expect(await details.evaluate(el => el.previousElementSibling!.getAttribute('data-booking-code'))).toBe(code)

  // Another name opens in its place, and the same one pressed again closes.
  await openDetails(page, 'Cleo Marsh')
  await expect(details).toHaveCount(1)
  await expect(name).toHaveAttribute('aria-expanded', 'false')
  await name.focus()
  await page.keyboard.press('Enter')
  await expect(name).toHaveAttribute('aria-expanded', 'true')
  await page.keyboard.press('Enter')
  await expect(details).toHaveCount(0)
  await expect(name).toBeFocused()

  // A client opened from under a tall one: that one closes, and the row pressed is still in sight. Safari does
  // not keep a page's place as what is above it goes, so this browser is told not to either.
  await page.addStyleTag({ content: '* { overflow-anchor: none !important }' })
  await page.setViewportSize({ width: 390, height: 600 })
  await openDetails(page, 'Alex Morgan')
  const edith = rowOf(page, 'Edith Van Der Westhuizen')
  // At the top of the screen, just under the bar.
  await edith.evaluate(el => window.scrollBy({ top: el.getBoundingClientRect().top - 70, behavior: 'instant' }))
  await openDetails(page, 'Edith Van Der Westhuizen')
  await expect(edith.getByRole('button', { expanded: true })).toBeVisible()
  await expectClearOfBars(page, edith)
})

test('CHK-107 a change that is refused says so under the client’s row, in view, and leaves the keyboard on their Status', async ({ page }) => {
  await holdAdminSession(page, admin)
  await openClassPage(page)
  await page.route(
    url => /\/bookings\/[^/]+\/status$/.test(url.pathname),
    route =>
      route.request().method() === 'POST'
        ? route.fulfill({
            status: 409,
            contentType: 'application/json',
            headers: { 'access-control-allow-origin': route.request().headers().origin ?? '*', vary: 'Origin' },
            body: JSON.stringify({ error: 'status_changed', message: 'Someone else changed this.' }),
          })
        : route.fallback(),
  )
  for (const { width, open } of [
    { width: 1440, open: false },
    { width: 390, open: false },
    { width: 390, open: true },
  ]) {
    await page.setViewportSize({ width, height: 700 })
    const last = rows(page).last()
    const status = last.getByRole('combobox')
    if (open) await last.getByRole('button', { expanded: false }).click()
    await expect(page.getByTestId('client-details')).toHaveCount(open ? 1 : 0)
    await status.scrollIntoViewIfNeeded()
    await status.focus()
    await page.keyboard.press('Enter')
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('Enter')
    const error = page.getByTestId('attendance-error')
    await expect(error).toContainText('Someone else changed this.')
    await expect(status).toBeFocused()
    await expectClearOfBars(page, error)
    const gap = await error.evaluate(el => {
      const line = el.closest('tr')!
      return el.getBoundingClientRect().top - line.previousElementSibling!.getBoundingClientRect().bottom
    })
    expect(gap, `${width}px`).toBeGreaterThanOrEqual(0)
    expect(gap, `${width}px`).toBeLessThan(20)
    expect(await error.evaluate(el => el.closest('tr')!.previousElementSibling!.getAttribute('data-booking-id'))).toBe(
      await last.getAttribute('data-booking-id'),
    )
  }
})

test('CHK-106 on a phone a class whose clients fit one page shows how many there are and Add; a longer one, or one with a waitlist, keeps Search and the filters', async ({
  page,
}) => {
  const { classes } = studio()
  await holdAdminSession(page, admin)
  await page.setViewportSize({ width: 390, height: 844 })
  const search = page.getByRole('searchbox')
  const filters = page.getByTestId('client-filters')
  const open = async (id: string) => {
    await page.goto(`${studio().urls.portal}/admin/schedule/class/${id}?tab=attendance`)
    await expect(rows(page).first()).toBeVisible()
  }

  await open(classes.checkIn.id)
  const shown = await rows(page).count()
  await expect(page.getByTestId('client-list').getByText(`${shown} client${shown === 1 ? '' : 's'}`, { exact: true })).toBeVisible()
  await expect(search).toBeHidden()
  await expect(filters).toBeHidden()
  await expect(page.getByRole('button', { name: 'Add member' })).toBeVisible()
  // A desktop has the room for them.
  await page.setViewportSize({ width: 1280, height: 900 })
  await expect(search).toBeVisible()
  await expect(filters).toBeVisible()
  // One in use stays, and emptying it does not take it from under the keyboard.
  await search.fill('nobody by this name')
  await page.setViewportSize({ width: 390, height: 844 })
  await expect(page.getByText('No one matches “nobody by this name”.')).toBeVisible()
  await expect(filters).toBeVisible()
  await search.fill('')
  await expect(filters).toBeHidden()
  await expect(search).toBeFocused()
  await expect(search).toBeVisible()
  await search.blur()
  await expect(search).toBeHidden()

  for (const id of [classes.attendance.id, classes.staffWaitlist.id]) {
    await open(id)
    await expect(search).toBeVisible()
    await expect(filters).toBeVisible()
  }
})

test('CHK-96 the class page opens on its details, the address names the tab, and an edit begun there is not lost by looking at the list', async ({
  page,
}) => {
  const { urls, catalogue, classes, staff } = studio()
  await holdAdminSession(page, admin)
  const path = `${urls.portal}/admin/schedule/class/${classes.staffWaitlist.id}`
  await page.goto(path)
  await expect(page.getByRole('heading', { level: 1, name: catalogue.staffWaitlistClassType })).toBeVisible()
  await expect(page.getByTestId('session-facts')).toContainText(staff.instructor.name)
  const details = page.getByRole('tab', { name: /^Details/ })
  const attendance = page.getByRole('tab', { name: 'Attendance' })
  await expect(details).toHaveAttribute('aria-selected', 'true')
  for (const fact of ['Scheduled by', 'Credit cost', 'Online', 'Buffer', 'Accepted packages']) {
    await expect(page.getByRole('tabpanel').getByText(fact, { exact: true }).first()).toBeVisible()
  }
  await expect(page.getByRole('button', { name: 'Cancel class' }).locator('visible=true')).toBeVisible()

  const pay = page.getByLabel('Main instructor pay (S$)')
  await pay.fill('123')
  await expect(details).toHaveText('Details, not saved')
  // By the arrow keys, as tabs are.
  await details.focus()
  await page.keyboard.press('ArrowRight')
  await expect(attendance).toBeFocused()
  await expect(page).toHaveURL(/\?tab=attendance$/)
  await expect(page.getByTestId('client-list')).toBeVisible()
  await expect(pay).toBeHidden()
  // Days away, there is nothing to scan.
  await expect(page.getByTestId('scan-open')).toHaveCount(0)

  // Leaving the page asks; looking back finds the edit as it was.
  const back = page.getByRole('main').getByRole('link', { name: 'Schedule' })
  await back.click()
  const ask = page.getByRole('dialog', { name: /Discard/ })
  await ask.getByRole('button', { name: /Keep/ }).click()
  await details.click()
  await expect(page).toHaveURL(new RegExp(`/class/${classes.staffWaitlist.id}$`))
  await expect(pay).toHaveValue('123')
  await back.click()
  await ask.getByRole('button', { name: /Discard/ }).click()
  await page.waitForURL(/\/admin\/schedule$/)
  await page.goto(path)
  await expect(pay).not.toHaveValue('123')
})

/** Every read of `path` fails from now on, until `stop`. */
async function failReads(page: Page, path: string) {
  const matches = (url: URL) => url.pathname.endsWith(path)
  const handler = (route: Route) =>
    route.request().method() === 'GET'
      ? route.fulfill({
          status: 500,
          contentType: 'application/json',
          headers: { 'access-control-allow-origin': route.request().headers().origin ?? '*', vary: 'Origin' },
          body: JSON.stringify({ error: 'internal_error' }),
        })
      : route.fallback()
  await page.route(matches, handler)
  return { stop: () => page.unroute(matches, handler) }
}

test('CHK-104 when the class cannot be read again after a change, its page stays with the change and the edit not saved, and says it may be out of date', async ({
  page,
}) => {
  const { classes } = studio()
  // Its doors are open and it has not started: it can be both marked and edited.
  const { id } = classes.checkIn
  await holdAdminSession(page, admin)
  await page.goto(`${studio().urls.portal}/admin/schedule/class/${id}`)
  const pay = page.getByLabel('Main instructor pay (S$)')
  await pay.fill('321')
  await page.getByRole('tab', { name: 'Attendance' }).click()

  const reads = await failReads(page, `/portal/admin/schedule/classes/${id}`)
  const who = page.locator('[data-testid="attendance-row"][data-status="booked"]').first()
  const row = page.locator(`[data-booking-id="${await who.getAttribute('data-booking-id')}"]`)
  await choose(row, 'Attended')
  // Before the start it asks first.
  const early = page.getByRole('dialog', { name: /^Mark .* as attended\?$/ })
  await expect(early).toContainText("This class hasn't started yet")
  await early.getByTestId('status-confirm').click()
  const stale =page.getByText("Couldn't refresh. This may be out of date.")
  await expect(stale).toBeVisible()
  await expect(row).toHaveAttribute('data-status', 'attended')
  await expect(pay).toHaveValue('321')

  await reads.stop()
  await page.getByRole('button', { name: 'Try the page again' }).click()
  await expect(stale).toHaveCount(0)
  await expect(row).toHaveAttribute('data-status', 'attended')
  await expect(pay).toHaveValue('321')
  await choose(row, 'Booked')
  await expect(row).toHaveAttribute('data-status', 'booked')
})

test('CHK-105 a private session’s page reads itself again when staff come back to it, and an edit not saved stays', async ({ page, request }) => {
  const { urls } = studio()
  const from = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()
  const to = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString()
  const listed = await request.get(`${urls.api}/portal/admin/schedule?type=pt&from=${from}&to=${to}`, { headers: admin })
  const { entries } = (await listed.json()) as { entries: { id: string; kind: string }[] }
  const id = entries.find(e => e.kind === 'pt')!.id

  await holdAdminSession(page, admin)
  await page.goto(`${urls.portal}/admin/schedule/pt/${id}`)
  const pay = page.getByLabel('Main instructor pay (S$)')
  await pay.fill('321')
  await page.getByRole('tab', { name: 'Attendance' }).click()
  await expect(rows(page)).toHaveCount(1)

  const again = page.waitForResponse(res => res.request().method() === 'GET' && res.url().endsWith(`/schedule/pt/${id}`))
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
  expect((await again).ok()).toBe(true)
  await expect(rows(page)).toHaveCount(1)
  await page.getByRole('tab', { name: 'Details, not saved' }).click()
  await expect(pay).toHaveValue('321')
})

test('CHK-97 an instructor has the same list and pages without a client’s email, phone, profile or package change, or the edit form', async ({
  page,
  request,
}) => {
  await holdAdminSession(page, await staffHeaders(request, 'instructor'))
  await openClassPage(page, 'instructor')
  await expectNothingCutOff(page)
  await page.setViewportSize({ width: 1440, height: 900 })
  await expect(page.getByRole('columnheader').locator('visible=true')).toHaveText(COLUMNS)
  await page.getByRole('tab', { name: 'Details' }).click()
  await expect(page.getByText('Accepts', { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Save changes' })).toHaveCount(0)

  await openAttendancePage(page, request, 'instructor')
  const list = page.getByTestId('client-list')
  const nothingOfAnAdmins = async () => {
    await expect(list.getByRole('link')).toHaveCount(0)
    await expect(list.getByText('@')).toHaveCount(0)
    await expect(list.getByRole('button', { name: 'Change package' })).toHaveCount(0)
  }
  await expect(cellOf(rowOf(page, 'Cleo Marsh'), 'Package')).toHaveText(studio().catalogue.packageName)
  await nothingOfAnAdmins()
  await page.setViewportSize({ width: 390, height: 844 })
  const details = await openDetails(page, 'Cleo Marsh')
  await expect(details.getByRole('term')).toHaveText(['Package', 'Left', 'Expires', 'Booking code', 'Visits', 'Method', 'Updated'])
  await nothingOfAnAdmins()
})
