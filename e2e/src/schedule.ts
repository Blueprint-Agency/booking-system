import { expect, type Page } from '@playwright/test'

/**
 * Open the day on the member schedule that holds `className`, as a member does.
 *
 * The schedule shows its days one open at a time, the soonest day with classes
 * open to begin with (fe-client-features.md), so a class on any later day sits
 * in a closed day until its header is tapped. A closed day's rows are still in
 * the page, sliding shut, and Playwright finds them; clicking one only hits the
 * headers stacked over it. A day already open is left open: tapping the open
 * day's header would close it.
 */
export async function openDayOf(page: Page, className: string): Promise<void> {
  const day = page
    .locator('section:has(> h2 > button[aria-controls^="day-"])')
    .filter({ has: page.getByRole('heading', { name: className, exact: true }) })
    .last()
  const header = day.locator(':scope > h2 > button')
  // Retried: a tap before the page has hydrated opens nothing.
  await expect(async () => {
    if ((await header.getAttribute('aria-expanded')) !== 'true') await header.click()
    await expect(header).toHaveAttribute('aria-expanded', 'true', { timeout: 1_000 })
  }).toPass()
}

/**
 * Set a page's clock to when a class starts, from where it runs on. The check-in
 * class starts 15 minutes from now (be/src/e2e/studio.ts): late in the studio's
 * evening that is tomorrow, and the portal offers Scan only on a class's own day.
 * Only the browser's clock moves, and never by more than those minutes; whether
 * the class can be checked in to is still the server's to say, by its own. Call
 * before the first page.
 */
export async function atStartOf(page: Page, startsAt: string): Promise<void> {
  await page.clock.install({ time: new Date(startsAt) })
}

/**
 * The celebration a booked class opens (fe-client-features.md §3.1): it says
 * the class is booked, offers it to the member's calendar, and is closed with
 * Done, as a member does before going on with the schedule underneath.
 */
export async function closeBookedCelebration(page: Page): Promise<void> {
  const booked = page.getByRole('dialog', { name: "You're booked!" })
  await expect(booked.getByRole('link', { name: 'Add to Google Calendar' })).toHaveAttribute(
    'href',
    /^https:\/\/calendar\.google\.com\/calendar\/render\?action=TEMPLATE&/,
  )
  await booked.getByRole('button', { name: 'Done' }).click()
  await expect(booked).toBeHidden()
}
