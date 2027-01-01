import { expect, test, type Browser, type Page } from '@playwright/test'
import { adminHeaders, holdAdminSession, signInMember, studio } from '../src/studio'

/**
 * The member's phone and the desk show a scan's result at once. Two browsers:
 * the member holds their QR open while an admin types the code under it (a
 * camera cannot be pointed at a headless browser; the backend suite covers the
 * scan by token). Neither page is reloaded.
 */

/**
 * One sign-in for the whole file, and not through the portal's form: its email
 * step is limited per email over every journey in the run.
 */
let admin: Record<string, string>

test.beforeAll(async ({ playwright }) => {
  const request = await playwright.request.newContext()
  try {
    admin = await adminHeaders(request)
  } finally {
    await request.dispose()
  }
})

async function memberPhone(browser: Browser, member: { token: string }, path: string): Promise<Page> {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } })
  // The holder may have an approved private session still to be celebrated, and
  // that sheet takes every tap (as member-read-failures.spec.ts sets it aside).
  // Answered for this page only: nothing is marked seen on the server.
  await page.route(
    url => url.pathname.endsWith('/me/approvals'),
    route => {
      const request = route.request()
      if (request.method() !== 'GET') return route.fallback()
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        headers: { 'access-control-allow-origin': request.headers().origin ?? '*', vary: 'Origin' },
        body: JSON.stringify({ approvals: [] }),
      })
    },
  )
  await signInMember(page, member)
  await page.goto(`${studio().urls.client}${path}`)
  return page
}

async function desk(browser: Browser): Promise<Page> {
  const page = await browser.newPage()
  await holdAdminSession(page, admin)
  await page.goto(`${studio().urls.portal}/admin/check-in?view=scan`)
  return page
}

async function type(page: Page, code: string): Promise<void> {
  await page.getByTestId('check-in-code-input').fill(code)
  await page.getByTestId('check-in-code-submit').click()
}

test('CHK-75, CHK-77 a scan shows on the member’s open QR and on the desk at once, taking it back does too, and the ticket behind says so', async ({ browser, request }) => {
  const { catalogue, members } = studio()
  const member = await memberPhone(browser, members.scanned, '/account')
  const card = member.getByTestId('next-class-card')
  await expect(card).toContainText(catalogue.checkInClassType)
  const firstRead = member.waitForRequest(req => req.method() === 'GET' && /\/me\/bookings\/[^/]+\/attendance/.test(req.url()))
  await card.getByTestId('next-class-show-qr').click()
  const bookingId = (await firstRead).url().match(/\/me\/bookings\/([^/]+)\/attendance/)![1]!
  const dialog = member.getByTestId('booking-qr-dialog')
  const code = (await dialog.getByTestId('booking-qr-code').innerText()).trim()
  const front = await desk(browser)

  await type(front, code)

  const banner = front.getByTestId('check-in-result')
  await expect(banner).toContainText('E2E Scanned attended')
  await expect(banner).toContainText(`${catalogue.packageName}, expires`)

  const result = dialog.getByTestId('attendance-result')
  await expect(result).toHaveAttribute('data-outcome', 'attended', { timeout: 10_000 })
  await expect(result).toContainText(catalogue.checkInClassType)
  await expect(result).toContainText('Marked at')
  await expect(dialog.getByRole('img', { name: 'Attendance QR code' })).toHaveCount(0)
  await expect(dialog.getByRole('status')).toContainText('Attended.')

  // Taken back at the desk, the phone's QR comes back; marked by hand, it says so again.
  const mark = async (attended: boolean) => {
    const res = await request.post(`${studio().urls.api}/portal/admin/check-in/manual`, {
      headers: admin,
      data: { booking_id: bookingId, attended },
    })
    expect(res.status(), await res.text()).toBe(200)
  }
  await mark(false)
  await expect(dialog.getByRole('img', { name: 'Attendance QR code' })).toBeVisible({ timeout: 15_000 })
  await mark(true)
  await expect(result).toHaveAttribute('data-outcome', 'attended', { timeout: 10_000 })

  await result.getByRole('button', { name: 'Done' }).click()
  await expect(dialog).toHaveCount(0)
  await expect(member.getByTestId('next-class-checked-in')).toBeVisible()
})

test('CHK-76 a refused scan says why on both screens, and the QR can be shown again', async ({ browser }) => {
  // The holder's class is days away: the desk refuses it, and nothing of theirs changes.
  const { catalogue, members } = studio()
  const member = await memberPhone(browser, members.holder, '/account/bookings')
  const card = member.getByRole('listitem').filter({ hasText: catalogue.myBookingsClassType })
  await card.getByRole('button', { name: 'Show QR code' }).click()
  const dialog = member.getByRole('dialog', { name: /^QR code/ })
  const code = (await dialog.getByText(/RT-[0-9A-Z]{6}/).innerText()).match(/RT-[0-9A-Z]{6}/)![0]
  const front = await desk(browser)

  await type(front, code)

  const banner = front.getByTestId('check-in-result')
  await expect(banner).toContainText('E2E Holder was not marked')
  await expect(banner).toContainText('not today')

  const result = dialog.getByTestId('attendance-result')
  await expect(result).toHaveAttribute('data-outcome', 'not_marked', { timeout: 10_000 })
  await expect(result).toContainText('Attendance opens on')
  await expect(result).toContainText('Please speak to the front desk.')

  // Back to the QR, and the refusal already seen stays gone through the next reads.
  await result.getByRole('button', { name: 'Show my QR again' }).click()
  await expect(dialog.getByText('Show this code at the studio to mark your attendance.')).toBeVisible()
  const read = () => member.waitForResponse(res => res.url().includes('/attendance') && res.ok())
  await read()
  await read()
  await expect(result).toHaveCount(0)
})
