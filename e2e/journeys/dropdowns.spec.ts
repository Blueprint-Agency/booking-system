import { expect, test } from '@playwright/test'
import { choose } from '../src/dropdown'
import { adminHeaders, holdAdminSession, signInMember, studio } from '../src/studio'

/**
 * Journey: the apps draw their own dropdowns, and each still does what a native
 * select did for the form it is in. Nothing is saved, so it leaves no rows.
 */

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

test('ADM-20 a required dropdown left empty stops the form, says so and takes the focus; choosing clears it', async ({
  page,
}) => {
  const { urls, catalogue } = studio()
  await holdAdminSession(page, headers)
  await page.goto(`${urls.portal}/admin/schedule/new/class`)

  const classType = page.getByLabel('Class type', { exact: true })
  await expect(classType).toBeEnabled()
  await page.getByRole('button', { name: 'Create class' }).click()

  await expect(classType).toBeFocused()
  await expect(classType).toHaveAttribute('aria-invalid', 'true')
  await expect(classType).toHaveAccessibleDescription('Choose an option.')
  await expect(page).toHaveURL(/\/admin\/schedule\/new\/class/)

  await choose(classType, catalogue.portalClassType)
  await expect(classType).not.toHaveAttribute('aria-invalid')
  await expect(classType).toHaveAccessibleDescription('')
})

test('ADM-21 the packages to sell are grouped, priced and searched by keyboard; Escape closes the list and not its dialog, and a pick counts as a change', async ({
  page,
}) => {
  const { urls, members, catalogue } = studio()
  await holdAdminSession(page, headers)
  await page.goto(`${urls.portal}/admin/customers?q=${encodeURIComponent(members.newcomer.email)}`)
  await page.getByRole('link').filter({ hasText: members.newcomer.email }).first().click()
  await page.getByRole('button', { name: 'Add sale', exact: true }).click()

  const dialog = page.getByRole('dialog', { name: /^Add a sale/ })
  const question = page.getByRole('dialog', { name: 'Discard changes?' })
  const packages = dialog.getByLabel('Item', { exact: true })
  const list = page.getByRole('listbox')
  const search = page.getByRole('combobox', { name: 'Search Item' })
  await expect(packages).toBeEnabled()

  await test.step('grouped, each with its price', async () => {
    await packages.focus()
    await page.keyboard.press('Enter')
    const groups = ['Class packages', 'Private training', 'Merch', 'Workshops & retreats']
    for (const [at, name] of groups.entries()) await expect(list.getByRole('group').nth(at)).toHaveAccessibleName(name)
    const classes = list.getByRole('group', { name: 'Class packages' })
    await expect(classes.getByRole('option', { name: catalogue.packageName })).toContainText('S$')
    await expect(
      list.getByRole('group', { name: 'Private training' }).getByRole('option', { name: catalogue.ptPackageName }),
    ).toContainText('S$')
    await expect(
      list.getByRole('group', { name: 'Merch' }).getByRole('option', { name: catalogue.merchName }),
    ).toContainText('S$')
  })

  await test.step('scrolled, a group’s heading stays over it and the keyboard’s row is never under it', async () => {
    // Short enough that the list scrolls, whatever the studio sells.
    await list.evaluate(el => (el.parentElement!.style.maxHeight = '180px'))
    await page.keyboard.press('PageDown')
    const rows = await list.getByRole('option').count()
    for (let n = 0; n < rows; n++) {
      await page.keyboard.press('ArrowUp')
      const hidden = await list.evaluate(el => {
        const row = document.getElementById(document.activeElement!.getAttribute('aria-activedescendant')!)!
        const heading = document.getElementById(row.closest('[role="group"]')!.getAttribute('aria-labelledby')!)!
        const [box, at, head] = [el, row, heading].map(e => e.getBoundingClientRect())
        return {
          // Half a pixel for rounding.
          headingGone: head!.top < box!.top - 0.5,
          rowUnderHeading: at!.top < head!.bottom - 0.5,
          rowBelowList: at!.bottom > box!.bottom + 0.5,
        }
      })
      expect(hidden).toEqual({ headingGone: false, rowUnderHeading: false, rowBelowList: false })
    }
  })

  await test.step('a search that finds nothing says so', async () => {
    await expect(search).toBeFocused()
    await page.keyboard.type('zzzz')
    await expect(page.getByText('No matches')).toBeVisible()
    await expect(list.getByRole('option')).toHaveCount(0)
  })

  await test.step('Escape closes the list alone, and an untouched dialog still closes without asking', async () => {
    await page.keyboard.press('Escape')
    await expect(list).toBeHidden()
    await expect(dialog).toBeVisible()
    await expect(packages).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(question).toBeHidden()
    await expect(dialog).toBeHidden()
  })

  await test.step('searched and chosen from the keyboard, it fills in the price, and closing then asks', async () => {
    await page.getByRole('button', { name: 'Add sale', exact: true }).click()
    await expect(packages).toBeEnabled()
    await packages.focus()
    await page.keyboard.press('ArrowDown')
    await expect(search).toBeFocused()
    await page.keyboard.type(catalogue.packageName)
    await page.keyboard.press('Enter')
    await expect(packages).toContainText(catalogue.packageName)
    await expect(packages).toBeFocused()
    await expect(dialog.getByLabel('Price (SGD)')).toHaveValue(catalogue.packagePriceSgd)
    await page.keyboard.press('Escape')
    await expect(question).toBeVisible()
  })
})

test('ADM-22 a dropdown whose choice has left its list, as a class type under an archived parent, can still be set to none', async ({
  page,
}) => {
  const { urls, catalogue } = studio()
  await holdAdminSession(page, headers)
  await page.route(/\/portal\/admin\/class-types\?/, async route => {
    const response = await route.fetch()
    const body = (await response.json()) as { class_types: { name: string; parent_id: string | null }[] }
    for (const type of body.class_types) {
      if (type.name === catalogue.portalClassType) type.parent_id = '00000000-0000-4000-8000-000000000000'
    }
    await route.fulfill({ response, json: body })
  })
  await page.goto(`${urls.portal}/admin/class-types`)
  await page
    .getByRole('listitem')
    .filter({ hasText: catalogue.portalClassType })
    .getByRole('button', { name: 'Edit' })
    .click()

  const parent = page.getByRole('dialog', { name: 'Edit class type' }).getByLabel('Parent class')
  await expect(parent).toHaveText('Select…')
  await choose(parent, 'None (top-level)')
})

test("ACC-71 in a member's billing details, the country is searched for and chosen, and Escape closes the list and not the sheet", async ({
  page,
}) => {
  const { urls, members } = studio()
  await signInMember(page, members.newcomer)
  await page.goto(`${urls.client}/account/billing-details`)
  await page.getByRole('button', { name: /^Add/ }).first().click()

  const sheet = page.getByRole('dialog')
  const country = sheet.getByLabel('Country', { exact: true })
  const search = page.getByRole('combobox', { name: 'Search Country' })
  const list = page.getByRole('listbox')

  await country.click()
  await search.fill('zealand')
  await page.keyboard.press('Escape')
  await expect(list).toBeHidden()
  await expect(sheet).toBeVisible()
  await expect(country).toBeFocused()

  await country.click()
  await search.fill('zealand')
  await expect(list.getByRole('option')).toHaveCount(1)
  await page.keyboard.press('Enter')
  await expect(list).toBeHidden()
  await expect(country).toHaveText('New Zealand')
})
