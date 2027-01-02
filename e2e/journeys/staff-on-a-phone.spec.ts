import { expect, test, type Locator, type Page } from '@playwright/test'
import { choose } from '../src/dropdown'
import { adminHeaders, holdAdminSession, staffHeaders, studio } from '../src/studio'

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
    // A switch is as big as its row, and `data-compact` widens its own hit area. A button
    // drawn a little lower than a thumb answers past its edge (`press-area`): that is what is measured.
    for (const el of document.querySelectorAll<HTMLElement>('button:not([role=switch], [data-compact])')) {
      const drawn = el.getBoundingClientRect()
      if (!drawn.width || !drawn.height) continue
      const past = el.classList.contains('press-area') ? getComputedStyle(el, '::after') : null
      const width = Math.max(drawn.width, parseFloat(past?.width ?? '') || 0)
      const height = Math.max(drawn.height, parseFloat(past?.height ?? '') || 0)
      // Half a pixel for rounding.
      if (width < 43.5 || height < 43.5) {
        const name = el.getAttribute('aria-label') ?? el.textContent?.trim().slice(0, 40)
        wrong.push(`"${name}" is ${Math.round(width)}×${Math.round(height)}`)
      }
    }
    // Nor is a button past the edge of the screen, unless its row scrolls to it.
    const screen = document.documentElement.clientWidth
    for (const el of document.querySelectorAll<HTMLElement>('button')) {
      const { width, right } = el.getBoundingClientRect()
      if (!width || right <= screen + 1 || !el.checkVisibility()) continue
      let row = el.parentElement
      while (row && !(/auto|scroll/.test(getComputedStyle(row).overflowX) && row.scrollWidth > row.clientWidth)) row = row.parentElement
      if (!row || row.tagName === 'MAIN') wrong.push(`"${el.textContent?.trim().slice(0, 40)}" is ${Math.round(right - screen)}px off the side`)
    }
    // iOS zooms the page into any field set smaller.
    for (const el of document.querySelectorAll<HTMLElement>('input:not([type=checkbox], [type=radio], [type=file]), textarea')) {
      if (parseFloat(getComputedStyle(el).fontSize) < 16) wrong.push(`${el.id || el.tagName} is set under 16px`)
    }
    return wrong
  })
}

/** The type scale (fe-portal/src/app/globals.css), a phone's as a desktop's: each size with its line, in px. */
const SIZES = ['22/28', '16/24', '14/20', '12/16']

/** Text on screen set in any other size, and a page's name that is not the one title. */
function offScale(page: Page): Promise<string[]> {
  return page.evaluate(sizes => {
    const px = (value: string) => Math.round(parseFloat(value) * 10) / 10
    const sizeOf = (el: Element) => {
      const { fontSize, lineHeight } = getComputedStyle(el)
      return `${px(fontSize)}/${px(lineHeight)}`
    }
    const wrong = new Set<string>()
    const texts = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
    for (let node = texts.nextNode(); node; node = texts.nextNode()) {
      const el = node.parentElement!
      if (!node.textContent?.trim() || el.closest('script, style') || !el.checkVisibility({ visibilityProperty: true })) continue
      if (!sizes.includes(sizeOf(el))) wrong.add(`"${node.textContent.trim().slice(0, 40)}" is ${sizeOf(el)}`)
    }
    const titles = [...document.querySelectorAll('main h1')].map(sizeOf)
    if (titles.join() !== sizes[0]) wrong.add(`the title is ${titles.join(' and ')}`)
    return [...wrong]
  }, SIZES)
}

async function expectToFit(page: Page, path: string) {
  await page.setViewportSize({ width: 360, height: 740 })
  await page.goto(`${studio().urls.portal}${path}`)
  await expect(page.locator('main h1')).toBeVisible()
  await expect(page.locator('.page-loader')).toHaveAttribute('data-state', 'idle')
  await expect.poll(() => misfits(page), { message: path }).toEqual([])
  await page.setViewportSize({ width: 390, height: 844 })
  await expect.poll(() => offScale(page), { message: `${path}: sizes of text` }).toEqual([])
  // The narrowest phone, and the same one zoomed to 200%.
  for (const [width, height] of [[320, 640], [195, 422]] as const) {
    await page.setViewportSize({ width, height })
    await expect.poll(() => misfits(page), { message: `${path} at ${width}px` }).toEqual([])
  }
}

/** How far a touch on the middle of a pill reaches, up and down together. */
function pressHeight(pill: Locator): Promise<number> {
  return pill.evaluate(el => {
    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })
    const { left, top, width, height } = el.getBoundingClientRect()
    let reach = 0
    for (let y = -30; y < height + 30; y += 0.5) if (el.contains(document.elementFromPoint(left + width / 2, top + y))) reach += 0.5
    return reach
  })
}

test('ADM-31 a filter pill is drawn small and answers a touch 44px high, and the period control and its menu are 44px, on a phone and on a tablet', async ({ page, request }) => {
  // An Instructor's pages, which draw the same controls: an Admin's calls are limited, and the test below makes many.
  await holdAdminSession(page, await staffHeaders(request, 'instructor'))
  await page.goto(`${studio().urls.portal}/instructor/schedule/class/${studio().classes.attendance.id}?tab=attendance`)
  const pill = page.locator('button[aria-pressed]').filter({ hasText: /^Booked/ }).first()
  await expect(pill).toBeVisible()
  await expect(page.locator('.page-loader')).toHaveAttribute('data-state', 'idle')
  for (const width of [390, 820]) {
    await page.setViewportSize({ width, height: 844 })
    expect((await pill.boundingBox())!.height, `the pill at ${width}`).toBeLessThan(40)
    expect(await pressHeight(pill), `the pill at ${width}`).toBeGreaterThanOrEqual(43)
  }

  await page.goto(`${studio().urls.portal}/instructor/payroll`)
  const period = page.getByRole('button', { name: /^Period: / })
  await expect(period).toBeVisible()
  await expect(page.locator('.page-loader')).toHaveAttribute('data-state', 'idle')
  await period.tap()
  const menu = page.getByRole('dialog', { name: 'Period' })
  // Every period the menu offers, by name, and dates of one's own.
  await expect(menu.getByRole('button')).toHaveText([
    'This month', 'Last month', 'Today', 'This week', 'Last 7 days', 'Last 14 days', 'Last 30 days', 'This year', 'All time',
    'Show these dates',
  ])
  for (const width of [390, 820]) {
    await page.setViewportSize({ width, height: 844 })
    for (const control of [
      page.getByRole('button', { name: 'Month before' }),
      period,
      ...(await menu.getByRole('button').all()),
    ]) {
      const name = (await control.getAttribute('aria-label')) ?? (await control.textContent())
      expect(await pressHeight(control), `${name} at ${width}`).toBeGreaterThanOrEqual(43)
    }
  }
})

test('ADM-23, ADM-30, ADM-32 on a phone no admin page scrolls sideways, every button and field is big enough for a thumb, and text has only the four sizes', async ({
  page,
  request,
}) => {
  test.slow()
  await holdAdminSession(page, await adminHeaders(request))
  for (const path of ADMIN_PAGES) await test.step(path, () => expectToFit(page, `/admin/${path}`))
})

test('ADM-24, ADM-30, ADM-32 on a phone no instructor page scrolls sideways, every button and field is big enough for a thumb, and text has only the four sizes', async ({
  page,
  request,
}) => {
  await holdAdminSession(page, await staffHeaders(request, 'instructor'))
  for (const path of INSTRUCTOR_PAGES) await test.step(path, () => expectToFit(page, `/instructor/${path}`))
})

test('ADM-28 on a phone an admin has Schedule, Attendance and More along the bottom, More opens the whole menu, and a long form’s Save sits above them', async ({
  page,
  request,
}) => {
  const { urls, classes } = studio()
  await holdAdminSession(page, await adminHeaders(request))
  await page.goto(`${urls.portal}/admin/schedule`)
  const bar = page.getByRole('navigation', { name: 'Main' })
  await expect(bar.getByRole('link')).toHaveText([/Schedule$/, /Attendance$/])
  await expect(bar.getByRole('link', { name: 'Schedule' })).toHaveAttribute('aria-current', 'page')
  await bar.getByRole('link', { name: /Attendance$/ }).tap()
  await page.waitForURL(/\/admin\/check-in$/)
  await expect(bar.getByRole('link', { name: /Attendance$/ })).toHaveAttribute('aria-current', 'page')
  // At the very foot of the screen, whatever the page is scrolled to.
  const box = (await bar.boundingBox())!
  expect(box.y + box.height).toBeCloseTo(740, 0)

  const more = bar.getByRole('button', { name: /More$/ })
  await more.tap()
  const menu = page.getByRole('dialog', { name: 'Menu' })
  await menu.getByRole('link', { name: 'Customers' }).tap()
  await page.waitForURL(/\/admin\/customers/)
  await expect(menu).toHaveCount(0)
  await expect(bar.getByRole('link', { name: /Attendance$/ })).not.toHaveAttribute('aria-current', 'page')

  await page.goto(`${urls.portal}/admin/schedule/class/${classes.staffWaitlist.id}`)
  const save = page.getByRole('button', { name: 'Save changes' })
  await expect(save).toBeInViewport({ ratio: 1 })
  const pinned = (await save.boundingBox())!
  expect(pinned.y + pinned.height).toBeLessThanOrEqual((await bar.boundingBox())!.y)
})

/** How far down the screen the middle of something is. */
async function middle(locator: Locator): Promise<number> {
  const box = (await locator.boundingBox())!
  return box.y + box.height / 2
}

test('ADM-25 on a phone the schedule has one row of controls, adding is one tap, the view is a menu, and Filters opens the rest, says how many are on and clears them', async ({
  page,
  request,
}) => {
  await holdAdminSession(page, await adminHeaders(request))
  await page.goto(`${studio().urls.portal}/admin/schedule`)
  const filters = page.getByRole('button', { name: /^Filters/ })
  await expect(filters).toBeVisible()

  // The arrows, the date, Today, the view and Filters in a row, then straight on to the days.
  const view = page.getByRole('combobox', { name: 'View' })
  await expect(view).toHaveText('Day')
  const today = page.getByRole('button', { name: 'Today', exact: true })
  const row = await middle(page.getByRole('button', { name: 'Previous' }))
  for (const control of [page.getByRole('button', { name: 'Next', exact: true }), today, view, filters])
    expect(Math.abs((await middle(control)) - row)).toBeLessThan(4)
  const controls = (await view.boundingBox())!
  const strip = (await page.getByRole('group', { name: 'Days this week' }).boundingBox())!
  expect(strip.y - (controls.y + controls.height)).toBeLessThan(20)

  // Another view, by touch and from the keyboard, is what the menu then says.
  await view.tap()
  await page.getByRole('option', { name: 'Month' }).tap()
  await expect(view).toHaveText('Month')
  await view.press('Enter')
  await page.keyboard.press('Home')
  await page.keyboard.press('Enter')
  await expect(view).toHaveText('Day')

  // A class or a private session is one tap; the other two are in the menu beside them.
  for (const [name, noun] of [['Class', 'class'], ['PT Session', 'PT session']] as const) {
    await page.getByRole('button', { name, exact: true }).tap()
    await expect(page.getByText(`Pick a slot for the new ${noun}.`)).toBeVisible()
    await page.getByRole('button', { name: 'Cancel', exact: true }).tap()
  }
  for (const [name, noun] of [['Workshop', 'workshop'], ['Corporate', 'corporate session']] as const) {
    await page.getByRole('button', { name: 'More to add' }).tap()
    await page.getByRole('menuitem', { name }).tap()
    await expect(page.getByText(`Pick a slot for the new ${noun}.`)).toBeVisible()
    await page.getByRole('button', { name: 'Cancel', exact: true }).tap()
  }

  await filters.tap()
  const sheet = page.getByRole('dialog', { name: 'Filters' })
  await choose(sheet.getByRole('combobox', { name: 'Type' }), 'Private')
  await sheet.getByRole('button', { name: 'Done' }).tap()
  await expect(filters).toHaveAccessibleName('Filters 1 on')
  await filters.tap()
  await sheet.getByRole('button', { name: 'Clear' }).tap()
  await expect(sheet.getByRole('combobox', { name: 'Type' })).toContainText('All')
  await sheet.getByRole('button', { name: 'Done' }).tap()
  await expect(filters).toHaveAccessibleName('Filters')
})

test('ADM-40 on a phone the day’s hours start in the top third of the screen, only they scroll, and placing a session moves and hides nothing', async ({
  page,
  request,
}) => {
  await holdAdminSession(page, await adminHeaders(request))
  await page.setViewportSize({ width: 390, height: 664 })
  await page.goto(`${studio().urls.portal}/admin/schedule`)
  await expect(page.locator('.page-loader')).toHaveAttribute('data-state', 'idle')
  const strip = page.getByRole('group', { name: 'Days this week' })
  const grid = page.locator('[data-hours]')
  const bar = page.getByRole('navigation', { name: 'Main' })
  const hoursStart = async () => {
    const box = (await strip.boundingBox())!
    return box.y + box.height
  }
  const start = await hoursStart()
  expect(start).toBeLessThanOrEqual(216)

  // The page itself has nowhere to go, and the tab bar is at its foot.
  const pageScrolls = () =>
    page.evaluate(() => Math.max(...[document.documentElement, document.querySelector('main')!].map(el => el.scrollHeight - el.clientHeight)))
  expect(await pageScrolls()).toBeLessThanOrEqual(1)
  const foot = (await bar.boundingBox())!
  expect(foot.y + foot.height).toBeCloseTo(664, 0)

  await page.getByRole('button', { name: 'PT Session', exact: true }).tap()
  const notice = page.getByRole('status').filter({ hasText: 'Pick a slot for the new PT session.' })
  await expect(notice).toBeVisible()
  expect(await hoursStart()).toBe(start)
  expect(await pageScrolls()).toBeLessThanOrEqual(1)
  const cancel = page.getByRole('button', { name: 'Cancel', exact: true })
  const placing = (await cancel.boundingBox())!
  expect(placing.y + placing.height).toBeLessThanOrEqual(foot.y)
  // The last of the hours scrolls clear of it.
  await grid.evaluate(el => {
    let box = el.parentElement!
    while (!/auto|scroll/.test(getComputedStyle(box).overflowY)) box = box.parentElement!
    box.scrollTop = box.scrollHeight
  })
  const end = (await grid.boundingBox())!
  expect(end.y + end.height).toBeLessThanOrEqual(placing.y)
  await cancel.tap()
  await expect(notice).toHaveCount(0)
  expect(await hoursStart()).toBe(start)

  // Held sideways there is no room for both, so the page scrolls, and all of it is in reach.
  await page.setViewportSize({ width: 740, height: 360 })
  await expect.poll(pageScrolls).toBeGreaterThan(500)
  await page.evaluate(() => window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'instant' }))
  const last = (await grid.boundingBox())!
  expect(last.y + last.height).toBeLessThanOrEqual((await bar.boundingBox())!.y + 1)

  // The week's names stay under the top bar while its hours go by.
  await page.getByRole('button', { name: 'Week', exact: true }).tap()
  const monday = page.locator('[data-day] [data-grid-head]').first()
  await expect(monday).toBeVisible()
  await page.evaluate(() => window.scrollTo({ top: 700, behavior: 'instant' }))
  const top = (await page.getByRole('banner').boundingBox())!
  await expect.poll(async () => (await monday.boundingBox())!.y).toBeCloseTo(top.y + top.height, 0)
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0)
})

test('ADM-25 on a phone an Instructor changes whose schedule it is from Filters', async ({ page, request }) => {
  await holdAdminSession(page, await staffHeaders(request, 'instructor'))
  await page.goto(`${studio().urls.portal}/instructor/schedule`)
  await page.getByRole('button', { name: /^Filters/ }).tap()
  const sheet = page.getByRole('dialog', { name: 'Filters' })
  await choose(sheet.getByRole('combobox', { name: 'Whose schedule' }), 'Full studio schedule')
  await sheet.getByRole('button', { name: 'Done' }).tap()
  await expect(page.getByRole('heading', { level: 1, name: 'Studio schedule' })).toBeVisible()
})

test('ADM-26 on a phone a long form keeps Save at the foot of the screen, above the tab bar and clear of the field being typed in, and it saves', async ({
  page,
  request,
}) => {
  await holdAdminSession(page, await staffHeaders(request, 'instructor'))
  await page.goto(`${studio().urls.portal}/instructor/profile`)
  const save = page.getByRole('button', { name: 'Save profile' })
  const bio = page.getByLabel('Bio')
  await expect(bio).toBeVisible()

  // The form is longer than the screen, and Save is on it without scrolling.
  await expect(save).toBeInViewport({ ratio: 1 })
  const tabs = (await page.getByRole('navigation', { name: 'Main' }).boundingBox())!
  const pinned = (await save.boundingBox())!
  expect(pinned.y + pinned.height).toBeLessThanOrEqual(tabs.y)
  expect((await page.getByLabel('Phone').boundingBox())!.y).toBeGreaterThan(pinned.y)

  const words = `Teaches at ${studio().site.name}.`
  await bio.fill(words)
  const bar = page.locator('[data-pinned-actions]')
  await expect(bar).toHaveCSS('position', 'static')
  await bio.blur()
  await expect(bar).toHaveCSS('position', 'sticky')

  await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }))
  await save.tap()
  await expect(page.getByText('Profile saved')).toBeVisible()
  await page.reload()
  await expect(bio).toHaveValue(words)

  // Typed in again, and Save scrolled only partly into view: the tap takes the
  // focus, which pins the bar again, and must still land on Save.
  const more = `${words} Back soon.`
  await bio.fill(more)
  await expect(bar).toHaveCSS('position', 'static')
  const showing = 12
  const edge = (await page.getByRole('navigation', { name: 'Main' }).boundingBox())!.y - showing
  // Again until it stays: focusing the field may still be scrolling the page.
  await expect(async () => {
    const off = (await save.boundingBox())!.y - edge
    await page.evaluate(top => window.scrollBy({ top, behavior: 'instant' }), off)
    expect(Math.abs(off)).toBeLessThan(2)
  }).toPass()
  const peeking = (await save.boundingBox())!
  await page.touchscreen.tap(peeking.x + peeking.width / 2, peeking.y + showing / 2)
  await expect(page.getByText('Profile saved')).toBeVisible()
  await page.reload()
  await expect(bio).toHaveValue(more)
})

test('FIN-115 on a phone a transaction still says its type and where it was, and a receipt whose it is', async ({
  page,
  request,
}) => {
  const { catalogue, members, site, urls } = studio()
  await holdAdminSession(page, await adminHeaders(request))

  await page.goto(`${urls.portal}/admin/finance?tab=transactions`)
  await expect(
    page.getByRole('tabpanel').getByRole('row').filter({ hasText: catalogue.workshopName }).getByText(new RegExp(`Workshop$|${site.locationName}$`)).filter({ visible: true }),
  ).toHaveCount(2)

  await page.goto(`${urls.portal}/admin/receipts`)
  const receipt = page
    .getByRole('row')
    .filter({ has: page.getByRole('link', { name: /^R-/ }) })
    .filter({ hasText: members.holder.email })
    .first()
  await expect(receipt.getByText(members.holder.email)).toBeVisible()
  // All of the row opens it, not only its number.
  await receipt.getByText(members.holder.email).tap({ force: true })
  await page.waitForURL(/\/admin\/receipts\/[0-9a-f-]+$/)
})
