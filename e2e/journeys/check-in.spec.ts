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

test('CHK-41 the desk opens an earlier day from its date and goes back to today, and a class days away offers no link to it', async ({ page }) => {
  const { urls, catalogue, classes, staff } = studio()
  await signInStaff(page, staff.admin)
  await page.waitForURL(/\/admin/)

  // The staff waitlist's class is days away: nobody to mark yet, so no link.
  await page.goto(`${urls.portal}/admin/schedule/class/${classes.staffWaitlist.id}`)
  await expect(page.getByTestId('attendance-row').first()).toBeVisible()
  await expect(page.getByTestId('open-in-check-in')).toHaveCount(0)

  // Today opens on the scanner; an earlier day on its rosters, a scan being closed.
  await page.goto(`${urls.portal}/admin/check-in`)
  await expect(page.getByTestId('check-in-view-scan')).toHaveAttribute('aria-selected', 'true')
  const day = page.getByTestId('check-in-day')
  const today = await day.inputValue()
  const earlier = new Date(new Date(`${today}T00:00:00Z`).getTime() - 7 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
  await day.fill(earlier)
  await expect(page).toHaveURL(new RegExp(`/admin/check-in\\?date=${earlier}$`))
  await expect(page.getByTestId('check-in-view-rosters')).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByText('No sessions that day')).toBeVisible()

  await page.getByRole('link', { name: 'Back to today' }).click()
  await expect(page).toHaveURL(/\/admin\/check-in$/)
  await expect(day).toHaveValue(today)
  await page.getByTestId('check-in-view-rosters').click()
  await expect(page.getByTestId('check-in-session').filter({ hasText: catalogue.checkInClassType })).toBeVisible()
})
