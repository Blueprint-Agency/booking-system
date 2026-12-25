import { expect, test } from '@playwright/test'
import { signInStaff, studio } from '../src/studio'

/**
 * Journey: an admin who has typed something is asked before the portal throws
 * it away, in a dialog and on a page. Nothing is saved, so it leaves no rows.
 */
test('ADM-11 a dialog that was typed in asks "Discard changes?" on Escape, the X and the backdrop; an untouched one, and its own Cancel, just close', async ({
  page,
}) => {
  const { urls, staff } = studio()
  await signInStaff(page, staff.admin)
  await page.waitForURL(/\/admin/)
  await page.goto(`${urls.portal}/admin/customers`)

  const add = page.getByRole('button', { name: 'Customer', exact: true })
  const form = page.getByRole('dialog', { name: 'Add customer' })
  const question = page.getByRole('dialog', { name: 'Discard changes?' })
  const firstName = form.getByLabel('First name')

  await test.step('untouched, it closes without asking and focus returns to its button', async () => {
    await add.click()
    await expect(form).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(form).toBeHidden()
    await expect(question).toBeHidden()
    await expect(add).toBeFocused()
  })

  await add.click()
  await firstName.fill('Unsaved')

  await test.step('Escape asks, and Keep editing leaves what was typed', async () => {
    await page.keyboard.press('Escape')
    await expect(question).toBeVisible()
    await question.getByRole('button', { name: 'Keep editing' }).click()
    await expect(question).toBeHidden()
    await expect(firstName).toHaveValue('Unsaved')
  })

  await test.step('the backdrop asks too', async () => {
    await page.mouse.click(5, 5)
    await expect(question).toBeVisible()
    await question.getByRole('button', { name: 'Keep editing' }).click()
    await expect(firstName).toHaveValue('Unsaved')
  })

  await test.step('the X asks, and Discard closes it', async () => {
    await form.getByRole('button', { name: 'Close' }).click()
    await question.getByRole('button', { name: 'Discard', exact: true }).click()
    await expect(question).toBeHidden()
    await expect(form).toBeHidden()
  })

  await test.step("the form's own Cancel does not ask", async () => {
    await add.click()
    await expect(firstName).toHaveValue('')
    await firstName.fill('Unsaved')
    await form.getByRole('button', { name: 'Cancel' }).click()
    await expect(form).toBeHidden()
    await expect(question).toBeHidden()
  })
})

test('ADM-12 a changed form asks before a link leaves the page; an edit put back does not', async ({ page }) => {
  const { urls, staff } = studio()
  await signInStaff(page, staff.admin)
  await page.waitForURL(/\/admin/)
  await page.goto(`${urls.portal}/admin/policy`)

  const field = page.getByLabel('Cycle (days)')
  const question = page.getByRole('dialog', { name: 'Discard changes?' })
  const customers = page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Customers' })
  await expect(field).toBeVisible()
  const before = await field.inputValue()
  const changed = String(Number(before) + 1)

  await test.step('a changed form asks, and Keep editing stays on it', async () => {
    await field.fill(changed)
    await customers.click()
    await expect(question).toBeVisible()
    await question.getByRole('button', { name: 'Keep editing' }).click()
    await expect(page).toHaveURL(/\/admin\/policy/)
    await expect(field).toHaveValue(changed)
  })

  await test.step('put back as it was, it leaves without asking', async () => {
    await field.fill(before)
    await customers.click()
    await page.waitForURL(/\/admin\/customers/)
    await expect(question).toBeHidden()
  })

  await test.step('Discard carries on to the link, and nothing was saved', async () => {
    await page.goto(`${urls.portal}/admin/policy`)
    await expect(field).toHaveValue(before)
    await field.fill(changed)
    await customers.click()
    await question.getByRole('button', { name: 'Discard', exact: true }).click()
    await page.waitForURL(/\/admin\/customers/)
    await page.goto(`${urls.portal}/admin/policy`)
    await expect(field).toHaveValue(before)
  })

  await test.step('from the menu on a phone, Escape puts away the question and not the menu, and Discard leaves a page that scrolls', async () => {
    await page.setViewportSize({ width: 390, height: 844 })
    const menu = page.getByRole('dialog', { name: 'Menu' })
    const overflow = () => page.evaluate(() => document.body.style.overflow)
    await field.fill(changed)
    await page.getByRole('button', { name: 'Open menu' }).click()
    await menu.getByRole('link', { name: 'Customers' }).click()
    await expect(question).toBeVisible()

    await page.keyboard.press('Escape')
    await expect(question).toBeHidden()
    await expect(menu).toBeVisible()

    await menu.getByRole('link', { name: 'Customers' }).click()
    await question.getByRole('button', { name: 'Discard', exact: true }).click()
    await page.waitForURL(/\/admin\/customers/)
    await expect(menu).toBeHidden()
    await expect.poll(overflow).not.toBe('hidden')
  })
})
