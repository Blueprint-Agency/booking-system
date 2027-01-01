import { expect, test, type APIRequestContext, type Page } from '@playwright/test'
import { adminHeaders, holdAdminSession, studio } from '../src/studio'

/**
 * Journeys: an admin on a phone changes location, from the top bar and from the
 * menu.
 *
 * The studio is given a second location first, through the admin API, and it is
 * archived at the end: the studio is shared with the other journeys.
 */
const SECOND = 'E2E Upstairs'

/** One sign-in for the whole file. */
let headers: Record<string, string>

test.beforeAll(async ({ playwright }) => {
  const request = await playwright.request.newContext()
  try {
    headers = await adminHeaders(request)
  } finally {
    await request.dispose()
  }
})

async function withSecondLocation(request: APIRequestContext, journey: () => Promise<void>) {
  const locationsUrl = `${studio().urls.api}/portal/admin/locations`
  const created = await request.post(locationsUrl, {
    headers,
    data: { name: SECOND, address: '2 E2E Street, Singapore 000002' },
  })
  expect(created.ok(), `second location: ${created.status()} ${await created.text()}`).toBe(true)
  try {
    await journey()
  } finally {
    const listed = await request.get(locationsUrl, { headers })
    const { locations } = (await listed.json()) as { locations: Array<{ id: string; name: string }> }
    for (const { id } of locations.filter(l => l.name === SECOND)) {
      const archived = await request.post(`${locationsUrl}/${id}/archive`, { headers })
      expect(archived.ok(), `archive: ${archived.status()}`).toBe(true)
    }
  }
}

async function openAsAdmin(page: Page, path: string) {
  await holdAdminSession(page, headers)
  await page.goto(`${studio().urls.portal}${path}`)
}

const SWITCHER = { name: /^Location: / }

test.use({ viewport: { width: 360, height: 740 } })

test('LOC-22 on a phone, switching location in the top bar of Rooms shows only the chosen location, and the choice survives a reload', async ({
  page,
  request,
}) => {
  const { site } = studio()
  await withSecondLocation(request, async () => {
    await openAsAdmin(page, '/admin/rooms')
    const switcher = page.getByRole('banner').getByRole('button', SWITCHER)
    await expect(switcher).toHaveAccessibleName(`Location: ${site.locationName}`)
    await expect(page.getByText('E2E Room', { exact: true })).toBeVisible()

    await switcher.click()
    const list = page.getByRole('group', { name: 'Locations' })
    await expect(list.locator('[aria-current="true"]')).toHaveText(site.locationName)
    await list.getByRole('button', { name: SECOND, exact: true }).click()

    await expect(switcher).toHaveAccessibleName(`Location: ${SECOND}`)
    await expect(page.getByText('E2E Room', { exact: true })).toHaveCount(0)

    await page.reload()
    await expect(switcher).toHaveAccessibleName(`Location: ${SECOND}`)
    await expect(page.getByText('E2E Room', { exact: true })).toHaveCount(0)
  })
})

test('ADM-16, ADM-17 on a phone the menu changes the location from any page and stays open, and its list and dialogs close back to it', async ({
  page,
  request,
}) => {
  const { site } = studio()
  await withSecondLocation(request, async () => {
    // Not one of the pages the switcher filters, so the top bar has none.
    await openAsAdmin(page, '/admin/customers')
    await expect(page.getByRole('heading', { name: 'Customers' })).toBeVisible()
    const inTopBar = page.getByRole('banner').getByRole('button', SWITCHER)
    await expect(inTopBar).toHaveCount(0)

    await page.getByRole('button', { name: 'Open menu' }).click()
    const menu = page.getByRole('dialog', { name: 'Menu' })
    const switcher = menu.getByRole('button', SWITCHER)
    const list = menu.getByRole('group', { name: 'Locations' })
    await expect(switcher).toHaveAccessibleName(`Location: ${site.locationName}`)

    await switcher.click()
    await expect(list).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(list).toHaveCount(0)
    await expect(menu).toBeVisible()
    await expect(switcher).toBeFocused()

    await switcher.click()
    await list.getByRole('button', { name: 'Add location' }).click()
    const form = page.getByRole('dialog', { name: 'Add location' })
    await expect(form).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(form).toHaveCount(0)
    await expect(menu).toBeVisible()
    await expect(switcher).toBeFocused()

    await switcher.click()
    await list.getByRole('button', { name: SECOND, exact: true }).click()
    await expect(list).toHaveCount(0)
    await expect(switcher).toHaveAccessibleName(`Location: ${SECOND}`)
    await expect(switcher).toBeFocused()

    await menu.getByRole('link', { name: 'Rooms' }).click()
    await page.waitForURL(/\/admin\/rooms/)
    await expect(menu).toHaveCount(0)
    await expect(inTopBar).toHaveAccessibleName(`Location: ${SECOND}`)
  })
})

test('ADM-18 a tablet turned on its side keeps the form opened from the menu, and the menu goes once the form closes', async ({
  page,
}) => {
  await page.setViewportSize({ width: 820, height: 1180 })
  await openAsAdmin(page, '/admin/customers')
  await page.getByRole('button', { name: 'Open menu' }).click()
  const menu = page.getByRole('dialog', { name: 'Menu', includeHidden: true })
  await menu.getByRole('button', SWITCHER).click()
  await menu.getByRole('button', { name: 'Add location' }).click()
  const form = page.getByRole('dialog', { name: 'Add location' })
  await form.getByLabel('Name').fill('Half typed')

  await page.setViewportSize({ width: 1180, height: 820 })
  await expect(page.getByRole('navigation', { name: 'Main' })).toBeVisible()
  await expect(form.getByLabel('Name')).toHaveValue('Half typed')

  await form.getByRole('button', { name: 'Cancel' }).click()
  await expect(form).toHaveCount(0)
  await expect(menu).toHaveCount(0)
  // Nothing is left holding the page still.
  await expect(page.locator('body')).not.toHaveCSS('overflow', 'hidden')
})
