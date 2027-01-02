import { expect, test, type Frame, type Page } from '@playwright/test'
import { closeBookedCelebration, openDayOf } from '../src/schedule'
import { signInMember, studio } from '../src/studio'

/**
 * Journey 1: a member buys a plan with a Stripe test card and books a class.
 *
 * The buyer holds no plan, so the credit they book with can only have come from
 * this purchase. Payment is Stripe's own hosted Checkout, in test mode.
 */
test('PAY-16 INV-11 INV-126 a member buys a plan with a test card, opens its Receipt, a sheet of A4 on any screen and printed, and books a class', async ({ page }) => {
  const { urls, catalogue, members } = studio()
  await signInMember(page, members.buyer)

  await page.goto(`${urls.client}/packages`)
  const plan = page
    .locator('div')
    .filter({ has: page.getByText(catalogue.packageName, { exact: true }) })
    .filter({ has: page.getByRole('button', { name: 'Purchase' }) })
    .last()
  await plan.getByRole('button', { name: 'Purchase' }).click()

  await page.getByRole('button', { name: /^Pay \S*\$[\d,.]+$/ }).click()
  await payWithTestCard(page)

  await expect(page.getByText("You're all set!")).toBeVisible({ timeout: 60_000 })
  await expect(page.getByText(`${catalogue.packageCredits} class credits added`)).toBeVisible()

  // The studio's Receipt for the sale, straight from the confirmation:
  // its number, and the total the member just paid. The page titles itself
  // "Receipt R-…" and shows the Receipt's own html in a frame, so what
  // the Receipt says is read inside that frame.
  await page.getByRole('link', { name: /^View receipt R-\d{6}$/ }).click()
  await expect(page).toHaveURL(new RegExp(`${urls.client}/account/receipts/[0-9a-f-]{36}$`))
  await expect(page.getByRole('heading', { name: /^Receipt R-\d{6}$/ })).toBeVisible()
  const receipt = page.getByTitle(/^Receipt R-\d{6}$/).contentFrame()
  await expect(receipt.getByText(`S$${Number(catalogue.packagePriceSgd).toFixed(2)}`).first()).toBeVisible()
  await expect(receipt.getByText(catalogue.packageName, { exact: true })).toBeVisible()
  await isSheetOfA4(page)

  await page.goto(urls.client)
  await openDayOf(page, catalogue.buyClassType)
  const row = page
    .locator('div')
    .filter({ has: page.getByRole('heading', { name: catalogue.buyClassType, exact: true }) })
    .filter({ has: page.getByRole('button', { name: 'Book Now' }) })
    .last()
  await row.getByRole('button', { name: 'Book Now' }).locator('visible=true').click()
  const sheet = page.getByRole('dialog', { name: `Book ${catalogue.buyClassType}?` })
  // The Book sheet lists the member's packages with the one that will pay
  // already picked, so booking stays one tap: here, the plan just bought.
  await expect(sheet.getByRole('radio', { name: catalogue.packageName })).toBeChecked()
  await sheet.getByRole('button', { name: 'Book class' }).click()
  await closeBookedCelebration(page)
  await expect(row.getByText('Booked', { exact: true }).locator('visible=true')).toBeVisible()
})

/** The Receipt on the open page is a whole sheet of A4, 210 by 297, on a desktop, on a phone and alone on one printed page. */
async function isSheetOfA4(page: Page) {
  const desktop = page.viewportSize()!
  for (const size of [desktop, { width: 360, height: 740 }]) {
    await page.setViewportSize(size)
    await expect(async () => {
      const sheet = (await page.getByTitle(/^Receipt R-\d{6}$/).boundingBox())!
      expect(sheet.height / sheet.width).toBeCloseTo(297 / 210, 2)
      expect(sheet.x + sheet.width).toBeLessThanOrEqual(size.width)
      const sideways = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
      expect(sideways).toBe(0)
    }).toPass({ timeout: 10_000 })
    const printed = (await page.pdf({ preferCSSPageSize: true })).toString('latin1')
    expect(printed.match(/\/Type\s*\/Page\b/g)).toHaveLength(1)
  }
  await page.setViewportSize(desktop)

  // An app that does not mark the page, as an older one in a tab left open,
  // cannot scale it: its Receipt asks for no width, so nothing is cut off.
  const unmarked = await page.getByTitle(/^Receipt R-\d{6}$/).evaluate((frame: HTMLIFrameElement) => {
    const { body } = frame.contentDocument!
    const width = () => getComputedStyle(body).minWidth
    const marked = width()
    delete body.dataset.framed
    const without = width()
    body.dataset.framed = ''
    return [marked, without]
  })
  expect(unmarked).toEqual(['794px', '0px'])
}

/** Stripe's hosted Checkout page, paid with the card that always succeeds. */
async function payWithTestCard(page: Page) {
  await page.waitForURL(/checkout\.stripe\.com/, { timeout: 60_000 })
  // The email is prefilled from the member's account. The card form lives in a
  // frame of Stripe's own, and which frame has moved before — so it is found by
  // what it holds rather than by its name.
  const cardNumber = (frame: Frame) => frame.getByRole('textbox', { name: 'Card number' })
  await expect
    .poll(async () => {
      for (const frame of page.frames()) if (await cardNumber(frame).count()) return true
      return false
    }, { timeout: 60_000 })
    .toBe(true)
  let form!: Frame
  for (const frame of page.frames()) if (await cardNumber(frame).count()) form = frame

  await cardNumber(form).fill('4242 4242 4242 4242')
  await form.getByRole('textbox', { name: /expiration/i }).fill('12 / 34')
  await form.getByRole('textbox', { name: /CVC/ }).fill('123')
  await form.getByRole('textbox', { name: 'Cardholder name' }).fill('E2E Buyer')

  // Stripe shapes the form by where the browser appears to be. From a US runner
  // it defaults the country to the United States (asking for a ZIP) and ticks
  // "Save my information" for Link, which then requires a phone number and
  // leaves Pay doing nothing. So the country is set to the studio's own, and
  // Link is declined — the journey is paying by card, not signing up to Link.
  const country = form.getByRole('combobox', { name: 'Country or region' })
  if (await country.isVisible().catch(() => false)) await country.selectOption({ label: 'Singapore' })
  const postal = form.getByRole('textbox', { name: /postal|ZIP/i })
  if (await postal.isVisible().catch(() => false)) await postal.fill('018956')
  for (const frame of page.frames()) {
    const saveForLink = frame.getByRole('checkbox', { name: /Save my information/i })
    if ((await saveForLink.count()) && (await saveForLink.isChecked())) await saveForLink.uncheck()
  }
  await form.getByRole('button', { name: 'Pay', exact: true }).click()
}
