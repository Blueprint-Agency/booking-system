import { expect, test } from '@playwright/test'
import { signInStaff, studio, studioTimezone } from '../src/studio'

/**
 * Journey: staff work a class's waitlist from its session page.
 *
 * The class has one online seat, taken, one buffer seat free, and two members
 * already in line. The admin sees the line in order with what each would pay
 * with, adds the first to the class — into the buffer seat — and removes the
 * second. The line is worked whatever the studio's waitlist switch says, so the
 * journey leaves it alone.
 */
test('WTL-26 staff see a class waitlist, add the first member to the class, and remove the next', async ({ page, request }) => {
  const { urls, catalogue, classes, staff, staffWaitlistLine } = studio()
  const [first, second] = staffWaitlistLine as [string, string]

  await signInStaff(page, staff.admin)
  await page.waitForURL(/\/admin/)
  await page.goto(`${urls.portal}/admin/schedule/class/${classes.staffWaitlist.id}?tab=attendance`)

  const waitlist = page.getByRole('button', { name: /^Waitlist\s*\d+$/ })
  await expect(waitlist).toHaveText(/2$/)
  const panel = page.getByRole('region', { name: 'Waitlist' })
  // The bell's link to the waitlist works with the class already open.
  await page.evaluate(() => window.history.pushState(null, '', `${window.location.href}&filter=waitlist`))
  await expect(waitlist).toHaveAttribute('aria-pressed', 'true')
  await expect(panel.getByTestId('waitlist-row').first()).toBeVisible()
  await page.getByRole('button', { name: /^All\s*\d+$/ }).click()
  await waitlist.click()
  const rows = panel.getByTestId('waitlist-row')
  await expect(rows).toHaveCount(2)
  await expect(rows.nth(0)).toContainText('#1')
  await expect(rows.nth(0)).toContainText(first)
  await expect(rows.nth(0)).toContainText(`Pending: ${catalogue.packageName}`)
  await expect(rows.nth(1)).toContainText('#2')
  await expect(rows.nth(1)).toContainText(second)

  // Add to class: the online seat is taken, so the first in line takes the buffer seat.
  await rows.nth(0).getByRole('button', { name: 'Add to class' }).click()
  await expect(rows).toHaveCount(1)
  await expect(rows.nth(0)).toContainText('#1')
  await expect(rows.nth(0)).toContainText(second)
  await page.getByRole('button', { name: /^All\s*\d+$/ }).click()
  const booked = page.getByTestId('attendance-row').filter({ hasText: first })
  await expect(booked).toHaveAttribute('data-status', 'booked')
  // The seat and where the booking came from are in its history.
  await booked.getByRole('button', { name: first, exact: true }).click()
  await page.getByRole('dialog', { name: first }).getByRole('button', { name: 'History' }).click()
  const history = page.getByTestId('booking-history')
  await expect(history.getByText('Promoted from waitlist', { exact: true })).toBeVisible()
  await expect(history.getByText('Buffer', { exact: true })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(history).toHaveCount(0)
  await page.keyboard.press('Escape')

  // The rest from the Attendance page, on the class's day: the same list and the same line.
  const timeZone = await studioTimezone(request)
  const day = new Intl.DateTimeFormat('en-CA', { timeZone }).format(new Date(classes.staffWaitlist.startsAt))
  await page.goto(`${urls.portal}/admin/check-in?date=${day}&session=class:${classes.staffWaitlist.id}`)
  await expect(waitlist).toHaveText(/1$/)
  await waitlist.click()
  await expect(rows).toHaveCount(1)
  await expect(rows.nth(0)).toContainText(second)
  // Searching it reads nothing again: the line stays as each letter is typed.
  let reads = 0
  page.on('request', req => {
    if (req.method() === 'GET' && req.url().endsWith(`/schedule/classes/${classes.staffWaitlist.id}`)) reads++
  })
  await page.getByRole('searchbox').pressSequentially(second.slice(0, 4), { delay: 50 })
  await expect(rows).toHaveCount(1)
  await page.getByRole('searchbox').fill('nobody by this name')
  await expect(rows).toHaveCount(0)
  await page.getByRole('searchbox').fill('')
  await expect(rows).toHaveCount(1)
  expect(reads, 'the class was not read again').toBe(0)
  // Remove: asked once, then gone, and the line is empty.
  await rows.nth(0).getByRole('button', { name: 'Remove' }).click()
  await rows.nth(0).getByRole('button', { name: 'Remove' }).click()
  await expect(panel.getByText('No one is waiting')).toBeVisible()
  await page.getByRole('button', { name: /^All\s*\d+$/ }).click()
  // Nobody left in it, so the filter goes.
  await expect(waitlist).toHaveCount(0)
  await expect(page.locator('li').filter({ hasText: second })).toHaveCount(0)
  await expect(page.getByTestId('attendance-row').filter({ hasText: second })).toHaveCount(0)
})
