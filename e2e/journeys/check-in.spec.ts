import { expect, test } from '@playwright/test'
import { closeBookedCelebration, openDayOf } from '../src/schedule'
import { signInMember, signInStaff, studio } from '../src/studio'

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
  await desk.getByRole('button', { name: 'Scan QR' }).click()
  await desk.getByTestId('check-in-code-input').fill(code.toLowerCase())
  await desk.getByTestId('check-in-code-submit').click()
  await expect(desk.getByTestId('check-in-result')).toHaveAttribute('data-outcome', 'checked_in')
  await expect(entry).toHaveAttribute('data-status', 'attended')
  // The table says how, and by whom.
  await expect(entry).toContainText('Booking code')
  await expect(entry).toContainText(`${staff.admin.name}, `)

  // The same code again is a friendly no-op.
  await desk.getByTestId('check-in-code-input').fill(code)
  await desk.getByTestId('check-in-code-submit').click()
  await expect(desk.getByTestId('check-in-result')).toHaveAttribute('data-outcome', 'already_checked_in')

  // And the member sees it on their own phone.
  await member.reload()
  await expect(member.getByTestId('next-class-checked-in')).toBeVisible()
})

test('CHK-41 the desk opens another day from its arrows or its date and goes back to today, and a class days away offers no link to it', async ({ page }) => {
  const { urls, catalogue, classes, staff } = studio()
  await signInStaff(page, staff.admin)
  await page.waitForURL(/\/admin/)

  // The staff waitlist's class is days away: nobody to mark yet, so no link.
  await page.goto(`${urls.portal}/admin/schedule/class/${classes.staffWaitlist.id}`)
  await expect(page.getByTestId('attendance-row').first()).toBeVisible()
  await expect(page.getByTestId('open-in-check-in')).toHaveCount(0)
  await expect(page.getByTestId('scan-qr')).toHaveCount(0)

  // It opens on today's list.
  await page.goto(`${urls.portal}/admin/check-in`)
  const list = page.getByTestId('check-in-list')
  await expect(list).toBeVisible()
  await expect(page.getByTestId('check-in-scan')).toBeHidden()
  const stepper = page.getByRole('group', { name: 'Day' })
  await expect(stepper).toContainText(/^Today, \d+ \w+/)
  const day = page.getByTestId('check-in-day')
  const today = await day.inputValue()
  const from = (days: number) =>
    new Date(new Date(`${today}T00:00:00Z`).getTime() + days * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
  await day.fill(from(-7))
  await expect(page).toHaveURL(new RegExp(`/admin/check-in\\?date=${from(-7)}$`))
  await expect(page.getByText('No sessions that day')).toBeVisible()

  await page.getByRole('link', { name: 'Back to today' }).click()
  await expect(page).toHaveURL(/\/admin\/check-in$/)
  await expect(day).toHaveValue(today)
  await expect(list.getByTestId('check-in-session').filter({ hasText: catalogue.checkInClassType })).toBeVisible()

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

test('CHK-98 Scan QR opens the scan screen, and the camera is off whenever the list is up', async ({ page }) => {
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
  const open = page.getByRole('button', { name: 'Scan QR' })
  await open.click()
  await expect(page).toHaveURL(/\/admin\/check-in\?view=scan$/)
  await expect(page.getByRole('heading', { level: 1, name: 'Scan QR' })).toBeFocused()
  await page.getByTestId('check-in-camera-start').click()
  await expect(page.getByTestId('check-in-camera-stop')).toBeVisible()
  expect(await live()).toBe(1)

  // Back is the page's own button, and the browser's: each closes the camera.
  await page.getByTestId('check-in-back').click()
  await expect(page).toHaveURL(/\/admin\/check-in$/)
  await expect(page.getByTestId('check-in-list')).toBeVisible()
  await expect(open).toBeFocused()
  await expect.poll(live).toBe(0)
  await open.click()
  await expect(page.getByTestId('check-in-camera-stop')).toBeVisible()
  await expect.poll(live).toBe(1)
  await page.goBack()
  await expect(page.getByTestId('check-in-list')).toBeVisible()
  await expect.poll(live).toBe(0)

  // A link straight to it has a way to the list too.
  await page.goto(`${urls.portal}/admin/check-in?view=scan`)
  await expect(page.getByTestId('check-in-code-input')).toBeVisible()
  await page.getByTestId('check-in-back').click()
  await expect(page).toHaveURL(/\/admin\/check-in$/)
  await expect(page.getByTestId('check-in-list')).toBeVisible()
  await expect.poll(live).toBe(0)
})
