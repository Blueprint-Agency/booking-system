import { expect, test } from '@playwright/test'
import { atStartOf, closeBookedCelebration, openDayOf } from '../src/schedule'
import { adminHeaders, holdAdminSession, signInMember, signInStaff, studio, studioTimezone } from '../src/studio'

/**
 * Journey 4: a member books, shows their code at the desk, and is checked in.
 *
 * The class starts minutes from now — inside the studio's Check-in Window, so
 * this is the early arrival the window exists for. The desk types the code the
 * member's full-screen QR shows under it; a camera cannot be pointed at a
 * headless browser, and the QR encodes the same booking (the backend suite
 * covers the scan by token).
 */
test('CHK-23 a member shows their code at the desk and is checked in', async ({ browser }) => {
  const { urls, catalogue, members, staff } = studio()

  const member = await browser.newPage({ viewport: { width: 360, height: 740 } })
  await signInMember(member, members.arriver)
  await member.goto(urls.client)
  await openDayOf(member, catalogue.checkInClassType)
  const row = member
    .locator('div')
    .filter({ has: member.getByRole('heading', { name: catalogue.checkInClassType, exact: true }) })
    .filter({ has: member.getByRole('button', { name: 'Book Now' }) })
    .last()
  await row.getByRole('button', { name: 'Book Now' }).locator('visible=true').click()
  const sheet = member.getByRole('dialog', { name: `Book ${catalogue.checkInClassType}?` })
  // The Book sheet lists the member's packages with the one that will pay
  // already picked, so booking stays one tap.
  await expect(sheet.getByRole('radio', { name: catalogue.packageName })).toBeChecked()
  await sheet.getByRole('button', { name: 'Book class' }).click()
  await closeBookedCelebration(member)
  await expect(row.getByText('Booked', { exact: true }).locator('visible=true')).toBeVisible()

  await member.reload()
  const card = member.getByTestId('next-class-card')
  await expect(card).toContainText(catalogue.checkInClassType)
  await card.getByTestId('next-class-show-qr').click()
  const dialog = member.getByTestId('booking-qr-dialog')
  await expect(dialog.getByRole('img', { name: 'Attendance QR code' })).toBeVisible()
  const code = (await dialog.getByTestId('booking-qr-code').innerText()).trim()
  expect(code).toMatch(/^RT-[0-9A-Z]{6}$/)

  const desk = await browser.newPage()
  await signInStaff(desk, staff.admin)
  await desk.waitForURL(/\/admin/)
  await desk.goto(`${urls.portal}/admin/check-in`)
  const entry = desk.locator(`[data-testid="attendance-row"][data-booking-code="${code}"]`)
  await expect(entry).toHaveAttribute('data-status', 'booked')

  // Typed as a person reads it off a phone: lower case is fine.
  await desk.getByRole('button', { name: 'Scan', exact: true }).click()
  await desk.getByTestId('check-in-code-input').fill(code.toLowerCase())
  await desk.getByTestId('check-in-code-submit').click()
  await expect(desk.getByTestId('check-in-result')).toHaveAttribute('data-outcome', 'checked_in')
  await expect(entry).toHaveAttribute('data-status', 'attended')

  // The same code again is a friendly no-op.
  await desk.getByTestId('check-in-code-input').fill(code)
  await desk.getByTestId('check-in-code-submit').click()
  await expect(desk.getByTestId('check-in-result')).toHaveAttribute('data-outcome', 'already_checked_in')

  // The client's row says how, and by whom and when.
  await desk.keyboard.press('Escape')
  await expect(desk.getByRole('columnheader').locator('visible=true').last()).toHaveText('Updated')
  await expect(entry.getByRole('cell').nth(7)).toHaveText('Booking code')
  await expect(entry.getByRole('cell').nth(8)).toHaveText(new RegExp(`^${staff.admin.name}.*\\d{1,2}:\\d{2}[ap]m$`))

  // And the member sees it on their own phone.
  await member.reload()
  await expect(member.getByTestId('next-class-checked-in')).toBeVisible()
})

test('CHK-41 the Attendance page opens another day from its arrows or its date and goes back to today, and a class days away offers no scan', async ({ page }) => {
  const { urls, catalogue, classes, staff } = studio()
  await signInStaff(page, staff.admin)
  await page.waitForURL(/\/admin/)

  // The staff waitlist's class is days away: nobody to scan yet.
  await page.goto(`${urls.portal}/admin/schedule/class/${classes.staffWaitlist.id}?tab=attendance`)
  await expect(page.getByTestId('attendance-row').first()).toBeVisible()
  await expect(page.getByTestId('scan-open')).toHaveCount(0)

  // It opens on today's classes.
  await page.goto(`${urls.portal}/admin/check-in`)
  const stepper = page.getByRole('group', { name: 'Day' })
  await expect(stepper).toContainText('Today')
  const day = page.getByTestId('check-in-day')
  const today = await day.inputValue()
  const from = (days: number) =>
    new Date(new Date(`${today}T00:00:00Z`).getTime() + days * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
  await day.fill(from(-7))
  await expect(page).toHaveURL(new RegExp(`/admin/check-in\\?date=${from(-7)}$`))
  await expect(page.getByText('No classes that day')).toBeVisible()

  await page.getByRole('link', { name: 'Back to today' }).click()
  await expect(page).toHaveURL(/\/admin\/check-in$/)
  await expect(day).toHaveValue(today)
  await expect(page.getByTestId('check-in-session').filter({ hasText: catalogue.checkInClassType })).toBeVisible()

  // A day at a time, both ways.
  await page.getByRole('button', { name: 'Previous day' }).click()
  await expect(page).toHaveURL(new RegExp(`\\?date=${from(-1)}$`))
  await expect(stepper).not.toContainText('Today')
  await page.getByRole('button', { name: 'Next day' }).click()
  await expect(page).toHaveURL(/\/admin\/check-in$/)
  await expect(stepper).toContainText('Today')
  await page.getByRole('button', { name: 'Next day' }).click()
  await expect(page).toHaveURL(new RegExp(`\\?date=${from(1)}$`))
})

test('CHK-98 Scan opens over the list with the camera on, and closing it, or going back, turns the camera off', async ({ page }) => {
  const { urls, staff } = studio()
  // A camera a headless browser can have: a blank picture, and a count of those left running.
  await page.addInitScript(() => {
    const tracks: MediaStreamTrack[] = []
    Object.assign(window, { liveCameras: () => tracks.filter((t) => t.readyState === 'live').length })
    navigator.mediaDevices.getUserMedia = async () => {
      const canvas = document.createElement('canvas')
      canvas.getContext('2d')!.fillRect(0, 0, 10, 10)
      const stream = canvas.captureStream(5)
      tracks.push(...stream.getTracks())
      return stream
    }
  })
  const live = () => page.evaluate(() => (window as unknown as { liveCameras: () => number }).liveCameras())
  await signInStaff(page, staff.admin)
  await page.waitForURL(/\/admin/)

  await page.goto(`${urls.portal}/admin/check-in`)
  const open = page.getByRole('button', { name: 'Scan', exact: true })
  const panel = page.getByRole('dialog', { name: 'Scan QR' })
  const camera = panel.getByTestId('scan-camera')
  await open.click()
  await expect(page).toHaveURL(/\/admin\/check-in\?view=scan$/)
  await expect(camera).toHaveAttribute('data-camera', 'on')
  expect(await live()).toBe(1)

  for (const close of [
    () => panel.getByRole('button', { name: 'Close' }).click(),
    () => page.keyboard.press('Escape'),
    () => page.goBack(),
  ]) {
    if (!(await panel.isVisible())) await open.click()
    await expect(camera).toHaveAttribute('data-camera', 'on')
    await close()
    await expect(panel).toHaveCount(0)
    await expect(page).toHaveURL(/\/admin\/check-in$/)
    await expect(open).toBeFocused()
    await expect.poll(live).toBe(0)
  }

  // Close pressed twice is one close: the second press does not leave the page.
  await open.click()
  await expect(camera).toHaveAttribute('data-camera', 'on')
  await panel.getByRole('button', { name: 'Close' }).evaluate((el: HTMLElement) => {
    el.click()
    el.click()
  })
  await expect(panel).toHaveCount(0)
  await page.waitForTimeout(500)
  await expect(page).toHaveURL(/\/admin\/check-in$/)
  await expect(open).toBeVisible()

  // A link straight to it closes onto the page too.
  await page.goto(`${urls.portal}/admin/check-in?view=scan`)
  await expect(camera).toHaveAttribute('data-camera', 'on')
  await panel.getByRole('button', { name: 'Close' }).click()
  await expect(page).toHaveURL(/\/admin\/check-in$/)
  await expect(panel).toHaveCount(0)
  await expect.poll(live).toBe(0)
})

test('CHK-103 a code typed while the day’s classes are still being read is kept when they arrive', async ({ page, request }) => {
  const { urls } = studio()
  await holdAdminSession(page, await adminHeaders(request))
  let arrive = () => {}
  const held = new Promise<void>((resolve) => (arrive = resolve))
  await page.route(
    (url) => url.pathname.endsWith('/portal/admin/check-in'),
    async (route) => {
      await held
      await route.fallback()
    },
  )
  await page.goto(`${urls.portal}/admin/check-in?view=scan`)
  const code = page.getByRole('dialog', { name: 'Scan QR' }).getByLabel('Booking code')
  await code.fill('RT-123')
  await expect(page.getByText('Loading classes…')).toBeVisible()
  arrive()
  await expect(page.getByTestId('client-list')).toBeVisible()
  await expect(code).toHaveValue('RT-123')
  await expect(code).toBeFocused()
})

test('CHK-102 the scan panel takes one client after another while the list behind follows, and a client for another class is marked on theirs, one press away', async ({
  page,
  request,
}) => {
  const { urls, catalogue, classes } = studio()
  const headers = await adminHeaders(request)
  // Three of the studio's members, put on the class whose doors are open.
  const api = `${urls.api}/portal/admin/schedule/classes`
  type Rows = { attendance: { rows: { name: string; client_id: string; code: string }[] } }
  const read = async (id: string) => ((await (await request.get(`${api}/${id}`, { headers })).json()) as Rows).attendance.rows
  const people = ['Farah Binte Osman', 'Jo Park', 'Lena Fitzgerald-Montgomery']
  for (const who of (await read(classes.attendance.id)).filter(r => people.includes(r.name))) {
    const res = await request.post(`${api}/${classes.checkIn.id}/bookings`, { headers, data: { client_id: who.client_id } })
    expect(res.ok(), await res.text()).toBe(true)
  }
  const code = Object.fromEntries((await read(classes.checkIn.id)).map(r => [r.name, r.code]))

  await atStartOf(page, classes.checkIn.startsAt)
  await holdAdminSession(page, headers)
  const panel = page.getByRole('dialog', { name: 'Scan QR' })
  const result = panel.getByTestId('check-in-result')
  const type = async (typed: string) => {
    await panel.getByLabel('Booking code').fill(typed)
    await panel.getByRole('button', { name: 'Mark' }).click()
  }
  const row = (name: string) => page.locator(`[data-testid="attendance-row"][data-booking-code="${code[name]}"]`)

  // From the class's own page, one after the other.
  await page.goto(`${urls.portal}/admin/schedule/class/${classes.checkIn.id}?tab=attendance`)
  await page.getByRole('button', { name: 'Scan', exact: true }).click()
  for (const name of people.slice(0, 2)) {
    await type(code[name]!)
    await expect(result).toContainText(`${name} attended`)
    await expect(result.getByRole('button')).toHaveCount(0)
    await expect(row(name)).toHaveAttribute('data-status', 'attended')
  }
  // A code nobody has is refused in words, and the panel stays for the next.
  await type('RT-000000')
  await expect(result).toContainText('Not marked attended')

  // From the Attendance page, with another class picked.
  const timeZone = await studioTimezone(request)
  const day = new Intl.DateTimeFormat('en-CA', { timeZone }).format(new Date(classes.attendance.startsAt))
  await page.goto(`${urls.portal}/admin/check-in?date=${day}&session=class:${classes.attendance.id}`)
  await expect(page.getByTestId('client-list')).toHaveAccessibleName(`Clients of ${catalogue.attendanceClassType}`)
  await page.getByRole('button', { name: 'Scan', exact: true }).click()
  await type(code[people[2]!]!)
  await expect(result).toContainText(`${people[2]} attended`)
  await expect(result).toContainText(catalogue.checkInClassType)
  // A button to pick it on this page, or a link to its own where the day is another.
  await result.getByText(`Open ${catalogue.checkInClassType}`).click()
  await expect(panel).toHaveCount(0)
  await expect(page.getByTestId('client-list')).toHaveAccessibleName(`Clients of ${catalogue.checkInClassType}`)
  await expect(row(people[2]!)).toHaveAttribute('data-status', 'attended')
})
