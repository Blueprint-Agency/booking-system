import { expect, type Locator } from '@playwright/test'

/**
 * Choose from one of the apps' own dropdowns, as a person does: press it, press
 * the option, and see it chosen. Both apps draw theirs (`SelectMenu` in the
 * portal, `Select` in the member app), so `selectOption` has nothing to act on.
 *
 * `option` is the whole of the option's name, or its place among those that can
 * be chosen, from 0.
 */
export async function choose(dropdown: Locator, option: string | number): Promise<void> {
  await dropdown.click()
  const options = dropdown.page().getByRole('listbox').getByRole('option', { disabled: false })
  const wanted =
    typeof option === 'number'
      ? options.nth(option)
      : dropdown.page().getByRole('listbox').getByRole('option', { name: option, exact: true, disabled: false })
  const label = (await wanted.innerText()).trim().split('\n')[0]!
  await wanted.click()
  await expect(dropdown).toHaveAttribute('aria-expanded', 'false')
  await expect(dropdown).toContainText(label)
}
