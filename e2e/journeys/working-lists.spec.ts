import { expect, test, type APIRequestContext, type Page, type Route } from '@playwright/test'
import { adminHeaders, holdAdminSession, studio } from '../src/studio'

/**
 * Journeys over the lists an admin works through, a row at a time: what one row
 * is doing never costs another its press, and a question backed out of leaves
 * the keyboard where it was. Each test makes the rows it changes.
 *
 * Files run in order of name, and every admin journey shares one admin and so
 * one budget of calls a minute (be/src/middleware/rate-limit.ts). This name puts
 * these last, after members' journeys: beside staff-on-a-phone, which opens
 * every page of the menu, the two went over it together.
 */

/** One sign-in for all of them: a studio's sign-ins are limited. */
let admin!: Record<string, string>
test.beforeAll(async ({ playwright }) => {
  const desk = await playwright.request.newContext({ extraHTTPHeaders: { 'x-forwarded-for': '198.18.77.64' } })
  admin = await adminHeaders(desk)
  await desk.dispose()
})
test.beforeEach(({ page }) => holdAdminSession(page, admin))

const portal = (path: string) => `${studio().urls.portal}${path}`
const api = (path: string) => `${studio().urls.api}${path}`

/** A day so many days on, written as the calendar has it. */
const dayAhead = (days: number) => new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)

async function askForLeave(request: APIRequestContext, days: number, reason: string): Promise<string> {
  const day = dayAhead(days)
  const res = await request.post(api('/portal/leave'), {
    headers: admin,
    data: { type: 'annual', start_date: day, end_date: day, reason },
  })
  expect(res.ok(), `leave on ${day}: ${res.status()} ${await res.text()}`).toBe(true)
  return ((await res.json()) as { id: string }).id
}

const statusOf = async (request: APIRequestContext, id: string) => {
  const res = await request.get(api('/portal/admin/leave?status=all'), { headers: admin })
  const { leave_requests: rows } = (await res.json()) as { leave_requests: { id: string; status: string }[] }
  return rows.find(r => r.id === id)?.status
}

test('LEV-163 two leave requests approved one straight after the other are both approved, the second pressed while the first is still saving', async ({
  page,
  request,
}) => {
  const first = await askForLeave(request, 40, 'First of two')
  const second = await askForLeave(request, 42, 'Second of two')

  // The first save is held open until the second press has been made.
  let letFirstThrough!: () => void
  const held = new Promise<void>(resolve => (letFirstThrough = resolve))
  const sent: string[] = []
  await page.route(/\/portal\/admin\/leave\/[^/]+\/approve$/, async (route: Route) => {
    sent.push(route.request().url())
    if (route.request().url().includes(first)) await held
    await route.fallback()
  })

  await page.goto(portal('/admin/leave'))
  const row = (reason: string) => page.getByRole('row').filter({ hasText: reason })
  await row('First of two').getByRole('button', { name: /^Approve/ }).click()
  await expect(row('First of two').getByRole('button', { name: /^Approve/ })).toBeDisabled()
  await row('Second of two').getByRole('button', { name: /^Approve/ }).click()
  await expect.poll(() => sent.length, { message: 'the second press was sent while the first was out' }).toBe(2)
  letFirstThrough()

  await expect(row('First of two')).toHaveCount(0)
  await expect(row('Second of two')).toHaveCount(0)
  expect(await statusOf(request, first)).toBe('approved')
  expect(await statusOf(request, second)).toBe('approved')
  expect(sent, 'each was approved once').toHaveLength(2)
  for (const id of [first, second]) await request.post(api(`/portal/admin/leave/${id}/revoke`), { headers: admin })
})

test('PKG-137 two merch items archived one straight after the other are both archived', async ({ page, request }) => {
  const names = ['Quick press one', 'Quick press two']
  const ids: string[] = []
  for (const title of names) {
    const res = await request.post(api('/portal/admin/merch'), { headers: admin, data: { title, price_sgd: '5.00' } })
    expect(res.ok(), `${title}: ${res.status()} ${await res.text()}`).toBe(true)
    ids.push(((await res.json()) as { id?: string; merch?: { id: string } }).merch?.id ?? '')
  }
  let letThrough!: () => void
  const held = new Promise<void>(resolve => (letThrough = resolve))
  const sent: string[] = []
  await page.route(/\/portal\/admin\/merch\/[^/?]+$/, async route => {
    if (route.request().method() !== 'PATCH') return route.fallback()
    sent.push(route.request().url())
    await held
    await route.fallback()
  })

  await page.goto(portal('/admin/merch'))
  for (const name of names) await page.getByRole('button', { name: `Archive ${name}`, exact: true }).click()
  await expect.poll(() => sent.length).toBe(2)
  letThrough()
  for (const name of names) await expect(page.getByText(name, { exact: true })).toHaveCount(0)
  await page.getByRole('tab', { name: /^Archived/ }).click()
  for (const name of names) await expect(page.getByText(name, { exact: true })).toBeVisible()
  for (const id of ids.filter(Boolean)) await request.delete(api(`/portal/admin/merch/${id}`), { headers: admin })
})

/** Asks, backs out with the keyboard, and finds the keyboard where it was. */
async function expectFocusBack(page: Page, button: ReturnType<Page['getByRole']>, question: string) {
  await button.focus()
  await page.keyboard.press('Enter')
  const dialog = page.getByRole('dialog', { name: question })
  await expect(dialog).toBeVisible()
  await expect(dialog.getByRole('button', { name: /^(Cancel|Go back)$/ })).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(dialog).toBeHidden()
  await expect(button).toBeFocused()
}

test('PKG-138, ADM-35 a corporate package is archived and restored from its page, Delete backed out of gives focus back to its button, and Delete agreed to removes it', async ({
  page,
  request,
}) => {
  const name = 'Lunchtime stretch'
  const made = await request.post(api('/portal/admin/corporate-packages'), { headers: admin, data: { name, price_sgd: '400.00' } })
  expect(made.ok(), `${made.status()} ${await made.text()}`).toBe(true)
  const list = await request.get(api('/portal/admin/corporate-packages'), { headers: admin })
  const { corporatePackages } = (await list.json()) as { corporatePackages: { id: string; name: string }[] }
  const id = corporatePackages.find(p => p.name === name)!.id

  await page.goto(portal(`/admin/packages/corporate/${id}/edit`))
  await expect(page.getByLabel('Name', { exact: true })).toHaveValue(name)
  await page.getByRole('button', { name: 'Archive package' }).click()
  const remove = page.getByRole('button', { name: 'Delete package' })
  await expect(page.getByRole('button', { name: 'Restore package' })).toBeVisible()
  await expect(remove).toBeVisible()

  await test.step('it is archived after a reload, and on the Archived tab', async () => {
    await page.reload()
    await expect(page.getByRole('button', { name: 'Restore package' })).toBeVisible()
    await page.goto(portal('/admin/packages/corporate'))
    await expect(page.getByRole('tab', { name: /^Active/ })).toHaveAttribute('aria-selected', 'true')
    await expect(page.getByRole('table', { name: 'Corporate packages' })).toBeVisible()
    await expect(page.getByRole('link', { name })).toHaveCount(0)
    await page.getByRole('tab', { name: /^Archived/ }).click()
    await page.getByRole('link', { name }).click()
  })
  await test.step('Restore brings it back, and Archive again', async () => {
    await page.getByRole('button', { name: 'Restore package' }).click()
    await page.getByRole('button', { name: 'Archive package' }).click()
    await expect(remove).toBeEnabled()
  })

  await expectFocusBack(page, remove, `Delete ${name}?`)

  await remove.click()
  await page.getByRole('dialog', { name: `Delete ${name}?` }).getByRole('button', { name: 'Delete package' }).click()
  await page.waitForURL(/\/admin\/packages\/corporate\?view=archived/)
  expect((await request.get(api(`/portal/admin/corporate-packages/${id}`), { headers: admin })).status()).toBe(404)
})

test('ADM-35 cancelling a workshop, backed out of, gives focus back to its button and cancels nothing', async ({ page, request }) => {
  const res = await request.get(api('/portal/admin/workshops'), { headers: admin })
  const { workshops } = (await res.json()) as { workshops: { id: string; name: string }[] }
  const workshop = workshops.find(w => w.name === studio().catalogue.workshopName)!
  const cancels: string[] = []
  page.on('request', r => void (r.method() === 'POST' && r.url().endsWith('/cancel') && cancels.push(r.url())))
  await page.goto(portal(`/admin/workshops/${workshop.id}/edit`))
  await expectFocusBack(page, page.getByRole('button', { name: 'Cancel workshop' }), `Cancel ${workshop.name}?`)
  expect(cancels).toEqual([])
})

test('ADM-35 when an action takes its own row away, focus goes to the tab the list is under; when it only changes it, back to its button', async ({
  page,
}) => {
  await test.step('a corporate request cancelled', async () => {
    // Made up, so no other journey's request is cancelled.
    const request = (id: string, name: string) => ({
      id, status: 'pending', preferred_location: null, message: null, created_at: new Date().toISOString(), resolved_at: null, session: null,
      client: { id: `c-${id}`, name, email: `${id}@example.test`, photo_url: null }, package: { id: 'p', name: 'Team class' },
    })
    let waiting = [request('one', 'Robin Example'), request('two', 'Sasha Example')]
    await page.route(/\/portal\/admin\/corporate-requests(\?|$)/, route => route.fulfill({ json: { corporate_requests: waiting } }))
    await page.route(/\/portal\/admin\/corporate-requests\/one\/cancel$/, route => {
      waiting = waiting.slice(1)
      return route.fulfill({ json: { ok: true } })
    })
    await page.goto(portal('/admin/corporate-requests'))
    await page.getByRole('button', { name: 'Robin Example' }).click()
    await page.getByRole('button', { name: 'Cancel request' }).focus()
    await page.keyboard.press('Enter')
    await expect(page.getByText('Robin Example')).toHaveCount(0)
    await expect(page.getByText('Sasha Example')).toBeVisible()
    await expect(page.getByRole('tab', { name: 'Pending' })).toBeFocused()
  })

  await test.step('the ClassPass address replaced', async () => {
    let replaced = 0
    await page.route(/\/portal\/admin\/classpass\/address\/regenerate$/, route => {
      replaced++
      return route.fulfill({ json: {} })
    })
    await page.goto(portal('/admin/classpass?tab=setup'))
    const replace = page.getByRole('button', { name: 'Replace address' })
    await replace.focus()
    await page.keyboard.press('Enter')
    await page.getByRole('dialog', { name: 'Replace your ClassPass address?' }).getByRole('button', { name: 'Replace address' }).press('Enter')
    await expect(page.getByText('New ClassPass address made.')).toBeVisible()
    expect(replaced).toBe(1)
    await expect(replace).toBeFocused()
  })
})

test('ADM-36 a question left unanswered by Back is gone from the page Back leads to, and nothing it asked about is done', async ({ page }) => {
  const sent: string[] = []
  page.on('request', r => void (r.method() === 'POST' && r.url().includes('/classpass/') && sent.push(r.url())))
  const question = page.getByRole('dialog', { name: 'Replace your ClassPass address?' })

  await page.goto(portal('/admin/customers'))
  await page.getByRole('link', { name: 'ClassPass' }).click()
  await page.getByRole('tab', { name: 'Setup' }).click()
  await page.getByRole('button', { name: 'Replace address' }).click()
  await expect(question).toBeVisible()
  await page.goBack()
  await expect(page).toHaveURL(/\/admin\/customers/)
  await expect(page.getByRole('heading', { name: 'Customers', level: 1 })).toBeVisible()
  await expect(question).toHaveCount(0)

  await test.step('nor does it outlive a Back that only changes the address of the same page', async () => {
    await page.goto(portal('/admin/classpass?tab=setup'))
    await page.evaluate(() => window.history.pushState(null, '', '?tab=setup&step=2'))
    await page.getByRole('button', { name: 'Replace address' }).click()
    await expect(question).toBeVisible()
    await page.goBack()
    await expect(question).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Replace address' })).toBeVisible()
  })
  expect(sent).toEqual([])
})

test('ATN-150 a bell link to a purchase, followed while its customer is already open, waits for the profile read afresh and shows that purchase', async ({
  page,
  request,
}) => {
  const who = `Linked ${Date.now().toString(36)}`
  const made = await request.post(api('/portal/admin/clients'), {
    headers: admin,
    data: { name: who, email: `delivered+${who.replace(' ', '-').toLowerCase()}@resend.dev`, phone: '+6580000000', send_invite: false },
  })
  expect(made.ok(), await made.text()).toBe(true)
  const { id } = (await made.json()) as { id: string }
  const catalogue = await request.get(api('/portal/admin/class-packages'), { headers: admin })
  const packages = Object.values((await catalogue.json()) as Record<string, { id: string; name: string; price_sgd: string }[]>).flat()
  const pack = packages.find(p => p.name === studio().catalogue.packageName)!
  const sell = async () => {
    const sale = await request.post(api(`/portal/admin/clients/${id}/packages`), {
      headers: admin,
      data: {
        request_id: crypto.randomUUID(), package_kind: 'class', package_id: pack.id, price_sgd: pack.price_sgd, total_sgd: pack.price_sgd,
        payment_method: 'cash', processed_by: 'customer',
      },
    })
    expect(sale.ok(), `${sale.status()} ${await sale.text()}`).toBe(true)
  }
  const purchases = async () => {
    const profile = await request.get(api(`/portal/admin/clients/${id}`), { headers: admin })
    return ((await profile.json()) as { packages: { purchase_id: string | null }[] }).packages.map(p => p.purchase_id)
  }

  // One payment before the page opens: without any, Payments is never the answer.
  await sell()
  const before = await purchases()
  await page.goto(portal(`/admin/customers/${id}`))
  await expect(page.getByRole('heading', { name: who, level: 1 })).toBeVisible()
  await expect(page.locator(`#purchase-${before[0]}`)).toBeVisible()

  await sell()
  const bought = (await purchases()).find(p => !before.includes(p))
  expect(bought, 'the second sale has a purchase of its own').toBeTruthy()

  // The read the link starts takes a while, as on a studio's wifi.
  await page.route(new RegExp(`/portal/admin/clients/${id}$`), async route => {
    await new Promise(resolve => setTimeout(resolve, 800))
    await route.fallback()
  })
  // As the bell's link does, from the page it is for.
  await page.evaluate(
    to => (window as unknown as { next: { router: { push: (to: string) => void } } }).next.router.push(to),
    `/admin/customers/${id}?purchase=${bought}`,
  )
  await expect(page.locator(`#purchase-${bought}`)).toBeInViewport()
  await expect(page.getByRole('dialog', { name: pack.name })).toBeVisible()
  await expect(page.getByRole('tab', { name: 'Packages' })).toHaveAttribute('aria-selected', 'true')
})

test('PKG-139 Private sessions is its packages alone: one is saved there, and the PT booking window is on Global policy', async ({ page }) => {
  const { catalogue } = studio()
  await page.goto(portal('/admin/private-sessions'))

  await page.getByRole('button', { name: `Edit ${catalogue.ptPackageName}`, exact: true }).click()
  const form = page.getByRole('dialog')
  const saved = page.waitForResponse(r => r.request().method() === 'PATCH' && /\/pt-packages\//.test(r.url()))
  await form.getByRole('button', { name: /^Save/ }).click()
  expect((await saved).ok()).toBe(true)
  await expect(form).toBeHidden()
  await expect(page.getByText('Package saved.')).toBeVisible()

  await expect(page.getByText(/booking window/i)).toHaveCount(0)
  await page.goto(portal('/admin/policy'))
  await expect(page.getByText('PT booking window')).toBeVisible()
})

test('STF-70 an instructor’s permissions are changed in a pop-up, where nothing is saved until Save', async ({ page }) => {
  const { staff } = studio()
  await page.goto(portal('/admin/staff'))
  await page.getByRole('tab', { name: /^Instructors/ }).click()
  await page.getByRole('button', { name: `Permissions for ${staff.instructor.name}` }).click()
  const form = page.getByRole('dialog', { name: `${staff.instructor.name}’s permissions` })
  await expect(form.getByRole('switch')).toHaveCount(2)
  const pt = form.getByRole('switch', { name: 'Manage PT sessions' })
  await expect(pt).toBeChecked()

  const writes: string[] = []
  page.on('request', r => void (r.method() === 'PATCH' && writes.push(r.url())))
  await pt.click()
  await expect(pt).not.toBeChecked()
  await form.getByRole('button', { name: 'Cancel' }).click()
  await expect(form).toBeHidden()
  expect(writes).toEqual([])

  // Saved, the row says so, and still does after a reload. Then put back, for the journeys after this one.
  const row = page.getByRole('row').filter({ has: page.getByText(staff.instructor.name, { exact: true }) })
  for (const [was, now] of [
    ['Yes', 'No'],
    ['No', 'Yes'],
  ] as const) {
    await expect(row.getByText(was, { exact: true })).toBeVisible()
    await row.getByRole('button', { name: `Permissions for ${staff.instructor.name}` }).click()
    await expect(pt).toBeChecked({ checked: was === 'Yes' })
    await pt.click()
    await form.getByRole('button', { name: 'Save' }).click()
    await expect(form).toBeHidden()
    await expect(row.getByText(now, { exact: true })).toBeVisible()
    await page.reload()
    await page.getByRole('tab', { name: /^Instructors/ }).click()
    await expect(row.getByText(now, { exact: true })).toBeVisible()
  }
})

test('STF-66 Invite staff starts from the role of the tab it was opened on, and from Instructor on Archived', async ({ page }) => {
  await page.goto(portal('/admin/staff'))
  for (const [tab, role] of [
    ['Admins', /^Admin/],
    ['Instructors', /^Instructor/],
    ['Archived', /^Instructor/],
  ] as const) {
    await page.getByRole('tab', { name: new RegExp(`^${tab}`) }).click()
    await page.getByRole('button', { name: 'Invite staff' }).click()
    const form = page.getByRole('dialog', { name: 'Invite staff' })
    await expect(form.getByRole('radio', { name: role }), tab).toBeChecked()
    await form.getByRole('button', { name: 'Cancel' }).click()
    await expect(form).toBeHidden()
  }
})

test.describe('on the narrowest phone', () => {
  test.use({ viewport: { width: 360, height: 740 }, hasTouch: true, isMobile: true })

  test('LEV-164 Who’s away is in view on Leave without scrolling the tabs', async ({ page }) => {
    await page.goto(portal('/admin/leave'))
    // With its count, as the tabs then stand.
    await expect(page.getByRole('tab', { name: /^Pending\s*\d/ })).toBeVisible()
    await expect(page.getByRole('tab', { name: 'Who’s away' })).toBeInViewport({ ratio: 1 })
  })

  test('STF-71 a person’s actions on Staff are in a three-dot menu, whole on the screen, and a dialog opened from it gives focus back', async ({ page }) => {
    const { staff } = studio()
    await page.goto(portal('/admin/staff'))
    for (const [tab, words] of [
      ['Instructors', ['Info', 'Permissions', 'Archive']],
      ['Admins', ['Info']],
    ] as const) {
      await page.getByRole('tab', { name: new RegExp(`^${tab}`) }).tap()
      const who = tab === 'Admins' ? staff.admin.name : staff.instructor.name
      const dots = page.getByRole('button', { name: `More options for ${who}` })
      await dots.tap()
      const menu = page.getByRole('menu', { name: `More options for ${who}` })
      await expect(menu.getByRole('menuitem')).toHaveText([...words])
      await expect(menu).toBeInViewport({ ratio: 1 })
      await menu.getByRole('menuitem', { name: 'Info' }).tap()
      const info = page.getByRole('dialog')
      await info.getByRole('button', { name: 'Close' }).last().tap()
      await expect(info).toBeHidden()
      await expect(dots).toBeFocused()
    }
  })
})
