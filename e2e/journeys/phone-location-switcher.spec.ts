import { expect, test, type APIRequestContext, type Page } from '@playwright/test'
import { signInStaff, studio } from '../src/studio'

/**
 * Journeys: an admin on a phone changes location, from the top bar and from the
 * menu.
 *
 * The studio is given a second location first, through the admin API, and it is
 * archived at the end: the studio is shared with the other journeys.
 */
const SECOND = 'E2E Upstairs'

async function withSecondLocation(request: APIRequestContext, journey: () => Promise<void>) {
  const { slug, urls, staff } = studio()
  const headers = { Origin: urls.portal, 'X-Tenant-Slug': slug }
  const signedIn = await request.post(`${urls.api}/auth/staff/sign-in/email`, {
    headers,
    data: { email: staff.admin.email, password: staff.password },
  })
  expect(signedIn.ok(), `admin sign-in: ${signedIn.status()}`).toBe(true)
  const asAdmin = { ...headers, Authorization: `Bearer ${signedIn.headers()['set-auth-token']}` }

  const created = await request.post(`${urls.api}/portal/admin/locations`, {
    headers: asAdmin,
    data: { name: SECOND, address: '2 E2E Street, Singapore 000002' },
  })
  expect(created.ok(), `second location: ${created.status()} ${await created.text()}`).toBe(true)
  try {
    await journey()
  } finally {
    const listed = await request.get(`${urls.api}/portal/admin/locations`, { headers: asAdmin })
    const { locations } = (await listed.json()) as { locations: Array<{ id: string; name: string }> }
    for (const { id } of locations.filter(l => l.name === SECOND)) {
      const archived = await request.post(`${urls.api}/portal/admin/locations/${id}/archive`, { headers: asAdmin })
      expect(archived.ok(), `archive: ${archived.status()}`).toBe(true)
    }
  }
}

const switcherIn = (page: Page, where: 'banner' | 'menu') =>
  (where === 'banner' ? page.getByRole('banner') : page.getByRole('dialog', { name: 'Menu' })).getByRole('button', {
    name: /^Location: /,
  })

test.use({ viewport: { width: 360, height: 740 } })

test('LOC-03 switching location in the top bar shows only the chosen location on the page, and the choice survives a reload', async ({
  page,
  request,
}) => {
  const { urls, staff, site } = studio()
  await withSecondLocation(request, async () => {
    await signInStaff(page, staff.admin)
    await page.waitForURL(/\/admin/)
    await page.goto(`${urls.portal}/admin/rooms`)
    const switcher = switcherIn(page, 'banner')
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

test('ADM-16 on a phone the menu changes the location from any page and stays open, Escape closes its list before the menu, and Add location returns to it', async ({
  page,
  request,
}) => {
  const { urls, staff, site } = studio()
  await withSecondLocation(request, async () => {
    await signInStaff(page, staff.admin)
    await page.waitForURL(/\/admin/)
    // Not one of the pages the switcher filters, so the top bar has none.
    await page.goto(`${urls.portal}/admin/customers`)
    await expect(page.getByRole('heading', { name: 'Customers' })).toBeVisible()
    await expect(switcherIn(page, 'banner')).toHaveCount(0)

    await page.getByRole('button', { name: 'Open menu' }).click()
    const menu = page.getByRole('dialog', { name: 'Menu' })
    const switcher = switcherIn(page, 'menu')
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
    await expect(switcherIn(page, 'banner')).toHaveAccessibleName(`Location: ${SECOND}`)
  })
})
