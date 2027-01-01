import { expect, test, type Page } from '@playwright/test'
import { adminHeaders, holdAdminSession, signInStaff, studio } from '../src/studio'

/**
 * Journeys: staff work from a small touch screen. Every page of the menus fits
 * it, with controls a thumb can hit, and what a column says on a desktop is
 * still on the row.
 */

// A touch screen, not only a narrow one: the sizes answer to the pointer.
test.use({ viewport: { width: 360, height: 740 }, hasTouch: true, isMobile: true })

const ADMIN_PAGES = [
  'schedule',
  'schedule/new/class',
  'check-in',
  'pt-requests',
  'classpass',
  'rooms',
  'customers',
  'corporate-requests',
  'finance',
  'paynow',
  'purchases',
  'receipts',
  'classes',
  'private-sessions',
  'workshops',
  'workshops/new',
  'packages/corporate',
  'merch',
  'packages/promo-codes',
  'staff',
  'leave',
  'my-leave',
  'class-types',
  'entities',
  'policy',
  'business-details',
  'paynow-settings',
  'locations',
  'profile',
]
const INSTRUCTOR_PAGES = ['schedule', 'check-in', 'pt-requests', 'payroll', 'leave', 'profile']

/** What is wrong with the page on screen, in words that say where. */
function misfits(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const wrong: string[] = []
    // `main` scrolls on its own, so a page too wide for it never widens the document.
    for (const el of [document.documentElement, document.querySelector('main')!]) {
      const sideways = el.scrollWidth - el.clientWidth
      if (sideways > 0) wrong.push(`${el.tagName} scrolls ${sideways}px sideways`)
    }
    // A switch is as big as its row, and `data-compact` widens its own hit area.
    for (const el of document.querySelectorAll<HTMLElement>('button:not([role=switch], [data-compact])')) {
      const { width, height } = el.getBoundingClientRect()
      if (!width || !height) continue
      // Half a pixel for rounding.
      if (width < 43.5 || height < 43.5) {
        const name = el.getAttribute('aria-label') ?? el.textContent?.trim().slice(0, 40)
        wrong.push(`"${name}" is ${Math.round(width)}×${Math.round(height)}`)
      }
    }
    // iOS zooms the page into any field set smaller.
    for (const el of document.querySelectorAll<HTMLElement>('input:not([type=checkbox], [type=radio], [type=file]), textarea')) {
      if (parseFloat(getComputedStyle(el).fontSize) < 16) wrong.push(`${el.id || el.tagName} is set under 16px`)
    }
    return wrong
  })
}

async function expectToFit(page: Page, path: string) {
  await page.goto(`${studio().urls.portal}${path}`)
  await expect(page.locator('main h1')).toBeVisible()
  await expect(page.locator('.page-loader')).toHaveAttribute('data-state', 'idle')
  await expect.poll(() => misfits(page), { message: path }).toEqual([])
}

test('ADM-19 on a phone no admin page scrolls sideways, and every button and field is big enough for a thumb', async ({
  page,
  request,
}) => {
  test.slow()
  await holdAdminSession(page, await adminHeaders(request))
  for (const path of ADMIN_PAGES) await test.step(path, () => expectToFit(page, `/admin/${path}`))
})

test('ADM-20 on a phone no instructor page scrolls sideways, and every button and field is big enough for a thumb', async ({
  page,
}) => {
  await signInStaff(page, studio().staff.instructor)
  await page.waitForURL(/\/instructor\/schedule/)
  for (const path of INSTRUCTOR_PAGES) await test.step(path, () => expectToFit(page, `/instructor/${path}`))
})

test('FIN-114 on a phone a transaction still says its type and where it was, and a receipt whose it is', async ({
  page,
  request,
}) => {
  const { catalogue, members, site, urls } = studio()
  await holdAdminSession(page, await adminHeaders(request))

  await page.goto(`${urls.portal}/admin/finance?tab=transactions`)
  await expect(
    page.getByRole('tabpanel').getByRole('button', { name: catalogue.workshopName }).getByText(`Workshop · ${site.locationName}`),
  ).toBeVisible()

  await page.goto(`${urls.portal}/admin/receipts`)
  await expect(page.getByRole('link', { name: /^R-/ }).filter({ hasText: members.holder.email }).first()).toBeVisible()
})
