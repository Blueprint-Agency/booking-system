import { randomBytes } from 'node:crypto'
import { and, eq, inArray, like, lt, sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type { Hono } from 'hono'
import { withTenant } from '../db'
import { ALL_INSTRUCTOR_PERMISSIONS } from '../db/enums'
import * as schema from '../db/schema'
import { env } from '../env'
import { seedEntities } from '../db/seed/entities'
import { seedPolicy } from '../db/seed/policy'
import { tenantOrigin } from '../lib/allowed-origins'
import { discardedMail, transport } from '../lib/mailer'
import { forgetAnonymousBudgets } from '../services/auth/anonymous-gate'
import { ensureAuthUser, ensureAuthUsers, setFirstStaffPassword } from '../services/auth/auth-users'
import { configureProviderAccount } from '../services/billing/provider-onboarding'
import { saleLine } from '../services/billing/purchase-lines'
import { createClassType } from '../services/catalog/class-types'
import { createEntity, listEntities, updateEntity } from '../services/catalog/entities'
import { createMerch } from '../services/catalog/merch'
import { bookClass, staffBookClass } from '../services/bookings/book'
import { createClassPackage } from '../services/packages/class-packages'
import { createCorporatePackage } from '../services/packages/corporate-packages'
import { createPtPackage } from '../services/packages/pt-packages'
import { grantPackage } from '../services/packages/purchase'
import { readPtBookingWindow, submitPtRequest } from '../services/pt-sessions/request'
import { schedulePtRequest } from '../services/pt-sessions/schedule'
import { createDay } from '../services/workshops/days'
import { bookWorkshopFree } from '../services/workshops/book'
import { createWorkshop } from '../services/workshops/publish'
import { createTier } from '../services/workshops/tiers'
import { E2E_SLUG_PREFIX } from '../services/tenants/slug'
import { forgetCachedTenants } from '../services/tenants/tenants'
import { tenantTableOrder } from '../services/tenants/transfer'

/**
 * The throwaway studio the browser journeys run in, and its removal.
 *
 * Staging holds real studios and real members until cutover, so the journeys
 * never touch one: each run makes a studio of its own under the reserved
 * `e2e-` prefix (`services/tenants/slug.ts` — the super portal cannot create
 * one), with its own people, and removes it afterwards. Every row it writes
 * carries that studio's `tenant_id`, every address it invents is on Resend's
 * sink domain, and removal deletes by exactly those two things.
 *
 * What is written directly and what goes through the app is chosen the way the
 * test harness chooses it: which rows a studio *has* (premises, staff, a
 * policy) is fixture and written as the owner; anything with rules attached —
 * a member's registration and session, a class type, a plan, a grant — goes
 * through the same service or route a person's action would.
 *
 * Members are registered in-process with the emailed code read back from the
 * null mail transport, so this must run with `NODE_ENV=test` (the CLI sets it).
 * On a real transport no code can be read, and it says so rather than mailing.
 */

type Db = PostgresJsDatabase<typeof schema>

export type E2eStudio = {
  slug: string
  tenantId: string
  /**
   * `api` is this backend's own base, for what a journey must ask of the
   * running server rather than the database — a feature flag is cached per
   * process, so one written here would not reach it.
   */
  urls: { client: string; portal: string; api: string }
  staff: {
    /** One password for both staff accounts, made for this run only. */
    password: string
    /** The first of `admins`: whose work the studio's fixtures are written as. */
    admin: { email: string; name: string; role: 'admin' }
    /**
     * Every admin a journey may act as. One person may make 300 calls a minute
     * (middleware/rate-limit.ts), which all the journeys together pass, so each
     * journey file is given one of these (e2e/src/studio.ts).
     */
    admins: Array<{ email: string; name: string; role: 'admin' }>
    /** An admin no journey acts as, so a clean-up is never refused for a journey's calls. */
    spareAdmin: { email: string; name: string; role: 'admin' }
    instructor: { email: string; name: string; role: 'instructor' }
  }
  catalogue: {
    packageName: string
    packageCredits: number
    packagePriceSgd: string
    /** Journey 1's class — the buyer books it. */
    buyClassType: string
    /** Journey 3's class — the canceller books and cancels it. */
    cancelClassType: string
    /** The late cancel journey's class — hours away, inside the window, already booked. */
    lateCancelClassType: string
    /** Journey 2's class type, with nothing scheduled: the admin schedules it. */
    portalClassType: string
    /** Journey 4's class — starting minutes from now, inside the Check-in Window. */
    checkInClassType: string
    /** The attendance table journeys' class — over, its members booked and nobody marked. */
    attendanceClassType: string
    /** The waitlist journey's class — its one online seat taken, room for three in line. */
    waitlistClassType: string
    /**
     * The staff waitlist journey's class — its one online seat taken, one buffer
     * seat free, and two members already in line.
     */
    staffWaitlistClassType: string
    /** The my bookings journey's class — days away, the holder booked into it. */
    myBookingsClassType: string
    /**
     * A class type in the studio's second Entity (Pilates; the first is Yoga, which
     * holds every other class type here), so the member schedule has Entity buttons.
     */
    pilatesClassType: string
    /**
     * A class package in the second Entity: the Packages menu offers an Entity
     * only once it has one on sale, and every other package here is Yoga's.
     */
    pilatesPackageName: string
    /** A free workshop, one day, the holder holding a place on it. */
    workshopName: string
    /** A one-on-one PT package; the holder's session is scheduled from it. */
    ptPackageName: string
    /** A corporate package; the holder has a pending request for it. */
    corporatePackageName: string
    /** One merch item, priced above zero. */
    merchName: string
    merchPriceSgd: string
  }
  /**
   * What the studio has set for its footer (fe-client-features §9.2): its
   * tagline, its own footer text, its legal and social links, and where its
   * one Location is.
   */
  site: {
    /** The studio's name, as its pages show it. */
    name: string
    tagline: string
    footerText: string
    termsUrl: string
    privacyUrl: string
    instagramUrl: string
    locationName: string
    locationAddress: string
  }
  classes: {
    buy: { id: string; startsAt: string }
    cancel: { id: string; startsAt: string }
    lateCancel: { id: string; startsAt: string }
    checkIn: { id: string; startsAt: string }
    attendance: { id: string; startsAt: string }
    waitlist: { id: string; startsAt: string }
    staffWaitlist: { id: string; startsAt: string }
    myBookings: { id: string; startsAt: string }
    /** A class in the second Entity, hours out, bookable. */
    pilates: { id: string; startsAt: string }
  }
  /** The staff waitlist class's line, in order, by the names staff see. */
  staffWaitlistLine: string[]
  members: {
    /** Signed in, registered, holding no plan. */
    buyer: { email: string; token: string }
    /** Signed in, registered, holding the plan. */
    canceller: { email: string; token: string }
    /** Signed in, registered, holding the plan, with the late cancel class booked on it. */
    lateCanceller: { email: string; token: string }
    /** Signed in, registered, holding the plan: books the check-in class and is checked in. */
    arriver: { email: string; token: string }
    /** Signed in, registered, holding the plan: joins the waitlist class's line and leaves it. */
    waiter: { email: string; token: string }
    /** Registered, holding nothing, never booked: signs in through the form. */
    newcomer: { email: string; token: string }
    /** Registered, holding nothing: buys the plan through checkout, signing in through the form. */
    shopper: { email: string; token: string }
    /** Registered, holding nothing: buys the merch item, signing in through the form. */
    merchBuyer: { email: string; token: string }
    /** Registered, holding the plan, booked into nothing: signs in through the form to book. */
    returner: { email: string; token: string }
    /**
     * Registered, holding the plan and a PT package, with one of everything:
     * the my bookings class booked, a place on the workshop, a scheduled
     * private session, and a pending corporate request.
     */
    holder: { email: string; token: string }
    /**
     * Registered, holding the plan, with the check-in class booked: shows its QR
     * and is scanned while it is open.
     */
    scanned: { email: string; token: string }
  }
  /** Every member's password (they choose one at sign-up), made for this run only. */
  memberPassword: string
}

const HOUR = 60 * 60 * 1000

/**
 * How many admins a journey may act as: one each for every file in
 * `e2e/journeys`, with room for more (e2e/src/studio.ts refuses to share one).
 */
const JOURNEY_ADMINS = 36

/** The e2e studio's IANA zone (`tenants.timezone`). Whole-hour offsets all year, so "on the hour" in UTC is on the hour here. */
const E2E_STUDIO_TIMEZONE = 'Australia/Sydney'
const DAY = 24 * HOUR
const PACKAGE_CREDITS = 5
/** Long enough for the journey to book it before it starts, short enough to be inside the window. */
const CHECK_IN_CLASS_STARTS_IN = 15 * 60 * 1000
/**
 * Over, so every change of Status is open on it, and for less than the hour
 * after which the bell would count its attendance as unfinished.
 */
const ATTENDANCE_CLASS_STARTED_AGO = 80 * 60 * 1000
/** Who is booked on it: enough for a full table, and names and numbers of the lengths a real one has. */
const ATTENDEES = [
  'Alex Morgan', 'Bea Lindqvist', 'Cleo Marsh', 'Dev Anand', 'Edith Van Der Westhuizen', 'Farah Binte Osman',
  'Gus Oyelaran', 'Hugo Ferreira', 'Isolde Tan', 'Jo Park', 'Kit Nakamura', 'Lena Fitzgerald-Montgomery',
  'Mo Haddad', 'Nia Okafor', 'Sam Lee', 'Theo Ash',
]
/** Well inside the policy's 24-hour cancellation window, and hours from starting. */
const LATE_CANCEL_CLASS_STARTS_IN = 3 * HOUR

/** Resend's sink: accepted and reported delivered, never sent to a person. */
const addressFor = (slug: string, who: string) => `delivered+${slug}-${who}@resend.dev`

function isE2eSlug(slug: string): boolean {
  return slug.startsWith(E2E_SLUG_PREFIX) && /^[a-z0-9-]+$/.test(slug)
}

/** A client address from the benchmarking range, so sign-ins are not rate limited as one. */
function benchmarkAddress(): string {
  const n = randomBytes(2)
  return `198.18.${n[0]}.${n[1]}`
}

function hourFromNow(days: number): Date {
  const at = new Date(Date.now() + days * DAY)
  at.setUTCMinutes(0, 0, 0)
  return at
}

/**
 * The payment account the studio sells on. Every studio takes card payments on
 * its own account or not at all, so without this the buy journey's
 * checkout is refused `payments_not_configured`. Set up the way the super
 * portal sets up a studio's: the key's mode checked against the
 * environment, the account id asked of the provider, the studio's webhook
 * endpoint created on that account, and the key and signing secret sealed with
 * `PAYMENT_CREDENTIALS_KEY`.
 */
type E2ePayments = { secretKey: string }

export async function createE2eStudio({
  app,
  db,
  payments,
}: {
  app: Hono
  db: Db
  payments?: E2ePayments
}): Promise<E2eStudio> {
  if (transport.name !== 'null') {
    throw new Error('createE2eStudio reads sign-in codes from the null mail transport: run it with NODE_ENV=test')
  }

  const slug = `${E2E_SLUG_PREFIX}${Date.now().toString(36)}${randomBytes(3).toString('hex')}`
  const client = tenantOrigin('client', slug)
  const portal = tenantOrigin('portal', slug)
  if (!client || !portal) throw new Error('FRONTEND_URLS names no client or portal wildcard')

  const name = `E2E ${slug.slice(E2E_SLUG_PREFIX.length)}`
  // On a zone that is neither Singapore (the column's default) nor UTC, so a screen
  // that formats a time in the browser's zone, or in a fixed offset, shows in the
  // journeys. The browser itself is in a third zone in the journey that proves it
  // (`e2e/journeys/schedule-a-class.spec.ts`).
  const [tenant] = await db.insert(schema.tenants).values({ slug, name, timezone: E2E_STUDIO_TIMEZONE }).returning()
  if (!tenant) throw new Error('tenant insert returned no row')
  const seeded = { id: tenant.id, slug, name, timezone: tenant.timezone }
  // What a studio sets for its footer: a tagline, its own words, its legal and
  // social links (as the super portal writes them), on a sink domain.
  const site = {
    name,
    tagline: `Practice with ${name}`,
    footerText: `${name} is run by its own teachers.`,
    termsUrl: `https://example.com/${slug}/terms`,
    privacyUrl: `https://example.com/${slug}/privacy`,
    instagramUrl: `https://example.com/${slug}/instagram`,
    locationName: 'E2E Studio',
    locationAddress: '1 E2E Street, Singapore 000001',
  }
  await db.insert(schema.tenantSettings).values({
    tenantId: tenant.id,
    displayName: name,
    businessName: name,
    tagline: site.tagline,
    copy: { 'legal.terms_url': site.termsUrl, 'legal.privacy_url': site.privacyUrl, 'social.instagram': site.instagramUrl },
  })
  await db.insert(schema.marketingContent).values({
    tenantId: tenant.id,
    heroHeading: 'Find your practice.',
    heroSubheading: `Classes at ${name}.`,
    footerText: site.footerText,
  })
  // A cancellation policy: a created studio has none until a person writes it,
  // and cancelling needs one.
  await seedPolicy(db, seeded)
  // Every studio has an Entity, and "All classes" is the one a created studio starts with.
  await seedEntities(db, seeded)
  // Two Entities, so the member schedule shows its Entity buttons and
  // both can be verified: the starting Entity is named for what the studio's
  // classes are, and a second one is added. Every class type but one is in the first.
  const entityIds = await withTenant(tenant.id, async () => {
    const [first] = await listEntities(tenant.id, { includeArchived: false })
    await updateEntity(tenant.id, first!.id, { name: 'Yoga', slug: 'yoga' })
    const second = await createEntity(tenant.id, { name: 'Pilates' })
    return { yoga: first!.id, pilates: second.id }
  })
  if (payments) await configureProviderAccount(tenant.id, payments)

  const [location] = await db
    .insert(schema.locations)
    .values({ tenantId: tenant.id, name: site.locationName, address: site.locationAddress })
    .returning()
  const [room] = await db
    .insert(schema.rooms)
    .values({ tenantId: tenant.id, locationId: location!.id, name: 'E2E Room', capacity: 20 })
    .returning()

  const password = randomBytes(18).toString('base64url')
  const staffMember = async <R extends 'admin' | 'instructor'>(who: R, displayName: string, address: string = who) => {
    const email = addressFor(slug, address)
    const authUserId = await ensureAuthUser(db, 'staff', { tenantId: tenant.id, email, name: displayName })
    await setFirstStaffPassword(db, authUserId, password)
    const [first, last] = displayName.split(' ')
    const [row] = await db
      .insert(schema.staffUsers)
      .values({
        tenantId: tenant.id,
        email,
        name: displayName,
        firstName: first,
        lastName: last,
        role: who,
        status: 'active',
        acceptedAt: new Date(),
        authUserId,
      })
      .returning()
    return { id: row!.id, email, name: displayName, role: who }
  }
  const admin = await staffMember('admin', 'E2E Owner')
  const admins = [admin]
  // Numbered to the same width, so no name contains another and a journey that reads one reads only it.
  for (let n = 2; n <= JOURNEY_ADMINS; n++) {
    const number = String(n).padStart(2, '0')
    admins.push(await staffMember('admin', `E2E Admin${number}`, `admin${number}`))
  }
  const spareAdmin = await staffMember('admin', 'E2E Spare', 'spare-admin')
  const instructor = await staffMember('instructor', 'E2E Teacher')
  // PT too, which a new Instructor starts without: journeys have them run private sessions.
  await db
    .insert(schema.instructors)
    .values({ tenantId: tenant.id, staffUserId: instructor.id, permissions: [...ALL_INSTRUCTOR_PERMISSIONS] })

  const catalogue = {
    packageName: 'E2E five pack',
    packageCredits: PACKAGE_CREDITS,
    packagePriceSgd: '10.00',
    buyClassType: 'E2E buy class',
    cancelClassType: 'E2E cancel class',
    lateCancelClassType: 'E2E late cancel class',
    portalClassType: 'E2E portal class',
    checkInClassType: 'E2E check-in class',
    attendanceClassType: 'E2E attendance class',
    waitlistClassType: 'E2E waitlist class',
    staffWaitlistClassType: 'E2E staff waitlist class',
    myBookingsClassType: 'E2E my bookings class',
    pilatesClassType: 'E2E pilates class',
    pilatesPackageName: 'E2E pilates pack',
    workshopName: 'E2E workshop',
    ptPackageName: 'E2E private pack',
    corporatePackageName: 'E2E team session',
    merchName: 'E2E water bottle',
    merchPriceSgd: '7.00',
  }
  const { classPackage, classTypes } = await withTenant(tenant.id, async () => ({
    classPackage: await createClassPackage(tenant.id, {
      name: catalogue.packageName,
      kind: 'credit_bundle',
      credits: PACKAGE_CREDITS,
      validityDays: 30,
      priceSgd: catalogue.packagePriceSgd,
    }),
    pilatesPackage: await createClassPackage(tenant.id, {
      name: catalogue.pilatesPackageName,
      kind: 'credit_bundle',
      credits: 8,
      validityDays: 60,
      priceSgd: '120.00',
      entityId: entityIds.pilates,
    }),
    classTypes: {
      buy: await createClassType(tenant.id, { name: catalogue.buyClassType }),
      cancel: await createClassType(tenant.id, { name: catalogue.cancelClassType }),
      lateCancel: await createClassType(tenant.id, { name: catalogue.lateCancelClassType }),
      portal: await createClassType(tenant.id, { name: catalogue.portalClassType }),
      checkIn: await createClassType(tenant.id, { name: catalogue.checkInClassType }),
      attendance: await createClassType(tenant.id, { name: catalogue.attendanceClassType }),
      waitlist: await createClassType(tenant.id, { name: catalogue.waitlistClassType }),
      staffWaitlist: await createClassType(tenant.id, { name: catalogue.staffWaitlistClassType }),
      myBookings: await createClassType(tenant.id, { name: catalogue.myBookingsClassType }),
      pilates: await createClassType(tenant.id, { name: catalogue.pilatesClassType, entity_id: entityIds.pilates }),
    },
  }))
  const { ptPackage, corporatePackage } = await withTenant(tenant.id, async () => ({
    ptPackage: await createPtPackage(tenant.id, {
      name: catalogue.ptPackageName,
      sessionType: '1on1',
      numSessions: 3,
      validityDays: 60,
      priceSgd: '90.00',
    }),
    corporatePackage: await createCorporatePackage(tenant.id, {
      name: catalogue.corporatePackageName,
      priceSgd: '300.00',
      createdByStaffId: admin.id,
    }),
    merch: await createMerch(tenant.id, {
      title: catalogue.merchName,
      description: null,
      priceSgd: catalogue.merchPriceSgd,
    }),
  }))

  const addClass = async (
    classTypeId: string,
    startsAt: Date,
    capacity: { online: number; buffer?: number; waitlist: number } = { online: 10, waitlist: 0 },
  ) => {
    const [row] = await db
      .insert(schema.classes)
      .values({
        tenantId: tenant.id,
        classTypeId,
        mainInstructorId: instructor.id,
        locationId: location!.id,
        roomId: room!.id,
        startsAt,
        endsAt: new Date(startsAt.getTime() + HOUR),
        capacityOnline: capacity.online,
        capacityBuffer: capacity.buffer ?? 0,
        capacityWaitlist: capacity.waitlist,
        creditCost: 1,
        instructorPaySgd: '50.00',
        createdByStaffId: admin.id,
      })
      .returning({ id: schema.classes.id })
    return { id: row!.id, startsAt: startsAt.toISOString() }
  }
  const classes = {
    // Days out, so both are well outside the policy's 24-hour cancellation window.
    buy: await addClass(classTypes.buy.id, hourFromNow(3)),
    cancel: await addClass(classTypes.cancel.id, hourFromNow(4)),
    // Hours out: inside the window, so cancelling it is a late cancel.
    lateCancel: await addClass(classTypes.lateCancel.id, new Date(Date.now() + LATE_CANCEL_CLASS_STARTS_IN)),
    // Minutes out: bookable (it has not started) and already inside the
    // seeded Check-in Window, so the desk can check its member in today.
    checkIn: await addClass(classTypes.checkIn.id, new Date(Date.now() + CHECK_IN_CLASS_STARTS_IN)),
    attendance: await addClass(classTypes.attendance.id, new Date(Date.now() - ATTENDANCE_CLASS_STARTED_AGO), {
      online: 20,
      waitlist: 0,
    }),
    // Outside the window, so its line is open; one seat, which `seated` takes below.
    waitlist: await addClass(classTypes.waitlist.id, hourFromNow(2), { online: 1, waitlist: 3 }),
    // The same, with a buffer seat for staff to add the head of the line into.
    staffWaitlist: await addClass(classTypes.staffWaitlist.id, hourFromNow(2), { online: 1, buffer: 1, waitlist: 3 }),
    // Days out and well outside the window, so its booking can still be cancelled.
    myBookings: await addClass(classTypes.myBookings.id, hourFromNow(5)),
    // In the second Entity: on the Pilates button, not on the first one the schedule opens on.
    pilates: await addClass(classTypes.pilates.id, hourFromNow(6)),
  }

  const register = async (who: string, lastName: string) => {
    // Every fixture address is a `+tag` on one inbox, which the sign-up limits
    // count as one person. They are kept in this process, which is not the API's.
    forgetAnonymousBudgets()
    const email = addressFor(slug, who)
    const headers = {
      'Content-Type': 'application/json',
      Origin: client,
      'X-Tenant-Slug': slug,
      'X-Forwarded-For': benchmarkAddress(),
    }
    const sent = await app.request('/api/v1/auth/client/email-otp/send-verification-otp', {
      method: 'POST',
      headers,
      body: JSON.stringify({ email, type: 'sign-in' }),
    })
    if (sent.status !== 200) throw new Error(`code request for ${email} refused (${sent.status}): ${await sent.text()}`)
    const otp = [...discardedMail].reverse().find(m => m.to === email)?.html.match(/>(\d{6})</)?.[1]
    if (!otp) throw new Error(`no sign-in code was mailed to ${email}`)
    const registered = await app.request('/api/v1/public/members/register', {
      method: 'POST',
      headers,
      // Members choose a password at sign-up; the code still proves the
      // address. One password for every member of a run, made for that run.
      body: JSON.stringify({
        email,
        otp,
        first_name: 'E2E',
        last_name: lastName,
        phone: '+6580000000',
        password,
      }),
    })
    if (registered.status !== 200) {
      throw new Error(`registering ${email} failed (${registered.status}): ${await registered.text()}`)
    }
    const { token } = (await registered.json()) as { token: string }
    // Every member purchase but a trial is billed to Billing details: each member
    // keeps one set, their default, so a journey's checkout has it selected.
    const billing = await app.request('/api/v1/me/billing-details', {
      method: 'POST',
      headers: { ...headers, Authorization: `Bearer ${token}` },
      body: JSON.stringify({ name: `E2E ${lastName}`, line1: '1 Test Street', city: 'Singapore', postcode: '000001' }),
    })
    if (billing.status !== 201) {
      throw new Error(`saving Billing details for ${email} failed (${billing.status}): ${await billing.text()}`)
    }
    return { email, token }
  }
  const buyer = await register('buyer', 'Buyer')
  const canceller = await register('canceller', 'Canceller')
  const lateCanceller = await register('latecanceller', 'Late Canceller')
  const arriver = await register('arriver', 'Arriver')
  const waiter = await register('waiter', 'Waiter')
  const newcomer = await register('newcomer', 'Newcomer')
  const shopper = await register('shopper', 'Shopper')
  const merchBuyer = await register('merchbuyer', 'Merch Buyer')
  const returner = await register('returner', 'Returner')
  const holder = await register('holder', 'Holder')
  const scanned = await register('scanned', 'Scanned')
  // Not handed to the journeys: they only need the seat taken, and the line
  // filled. One seated member per waitlist class, since the two run at the same
  // hour and nobody may be booked into both.
  const seated = await register('seated', 'Seated')
  const seatedForStaff = await register('seatedstaff', 'Seated Staff')
  const queued = [await register('queued1', 'Queuer One'), await register('queued2', 'Queuer Two')]

  const clientIds: Record<string, string> = {}
  for (const member of [
    canceller,
    lateCanceller,
    arriver,
    waiter,
    seated,
    seatedForStaff,
    ...queued,
    returner,
    holder,
    scanned,
  ]) {
    const [row] = await db
      .select({ id: schema.clients.id })
      .from(schema.clients)
      .where(and(eq(schema.clients.tenantId, tenant.id), eq(schema.clients.email, member.email)))
    clientIds[member.email] = row!.id
    await withTenant(tenant.id, () =>
      grantPackage(tenant.id, {
        clientId: row!.id,
        purchaseId: null,
        amountSgd: catalogue.packagePriceSgd,
        packageKind: 'class',
        packageId: classPackage.id,
      }),
    )
  }
  // The attendance class's members: on its table and nowhere else, so none of
  // them signs in. Booked by staff after it started, as people who came without
  // booking are, each paying with a plan of their own.
  const attendees = ATTENDEES.map((name, i) => ({ name, email: addressFor(slug, `attendee${i + 1}`) }))
  const logins = await ensureAuthUsers(db, 'client', tenant.id, attendees)
  const attending = await db
    .insert(schema.clients)
    .values(
      attendees.map((a, i) => ({
        tenantId: tenant.id,
        email: a.email,
        name: a.name,
        phone: `+658000${String(i + 1).padStart(4, '0')}`,
        authUserId: logins[i]!,
      })),
    )
    .returning({ id: schema.clients.id })
  for (const { id: clientId } of attending) {
    await withTenant(tenant.id, async () => {
      await grantPackage(tenant.id, {
        clientId,
        purchaseId: null,
        amountSgd: catalogue.packagePriceSgd,
        packageKind: 'class',
        packageId: classPackage.id,
      })
      await staffBookClass(tenant.id, { clientId, classId: classes.attendance.id, role: 'admin', actorStaffId: admin.id })
    })
  }
  // The late cancel class, booked on the member's plan: the journey starts from
  // the booking, one credit spent.
  await withTenant(tenant.id, () =>
    bookClass(tenant.id, { clientId: clientIds[lateCanceller.email]!, classId: classes.lateCancel.id }),
  )
  // The check-in class, booked for the member whose QR is scanned while open.
  await withTenant(tenant.id, () =>
    bookClass(tenant.id, { clientId: clientIds[scanned.email]!, classId: classes.checkIn.id }),
  )
  // The waitlist class's one online seat, booked the way the member would book it.
  await withTenant(tenant.id, () =>
    bookClass(tenant.id, { clientId: clientIds[seated.email]!, classId: classes.waitlist.id }),
  )
  // The staff waitlist class: its online seat taken the same way, and two
  // members in its line. Written as rows, not joined through the service: the
  // studio's waitlist switch is off in this process (the journey turns it on
  // in the running backend), and a line from before the switch is exactly what
  // staff can still work. A second apart, so the order is certain.
  await withTenant(tenant.id, () =>
    bookClass(tenant.id, { clientId: clientIds[seatedForStaff.email]!, classId: classes.staffWaitlist.id }),
  )
  const joinedAt = Date.now() - 60_000
  await db.insert(schema.waitlistEntries).values(
    queued.map((member, i) => ({
      tenantId: tenant.id,
      clientId: clientIds[member.email]!,
      classId: classes.staffWaitlist.id,
      status: 'waiting' as const,
      joinedAt: new Date(joinedAt + i * 1000),
    })),
  )
  const queuedNames = await db
    .select({ email: schema.clients.email, name: schema.clients.name })
    .from(schema.clients)
    .where(and(eq(schema.clients.tenantId, tenant.id), inArray(schema.clients.email, queued.map(q => q.email))))
  const staffWaitlistLine = queued.map(q => queuedNames.find(n => n.email === q.email)!.name)

  // The holder's one of everything, each through the service a person's
  // action would take. Days apart, and later in the day than the classes, so
  // nothing shares the room or the member's own time.
  const holderId = clientIds[holder.email]!
  await withTenant(tenant.id, async () => {
    await bookClass(tenant.id, { clientId: holderId, classId: classes.myBookings.id })

    const workshop = await createWorkshop(tenant.id, {
      name: catalogue.workshopName,
      locationId: location!.id,
      mainInstructorId: instructor.id,
      mainInstructorPaySgd: null,
      createdByStaffId: admin.id,
    })
    const dayStarts = new Date(hourFromNow(6).getTime() + 2 * HOUR)
    const day = await createDay(tenant.id, workshop.id, {
      ord: 1,
      roomId: room!.id,
      startsAt: dayStarts,
      endsAt: new Date(dayStarts.getTime() + 2 * HOUR),
      basePriceSgd: '0.00',
      capacityOnline: 10,
    })
    const tier = await createTier(tenant.id, workshop.id, {
      name: 'Free place',
      regularPriceSgd: '0.00',
      ord: 1,
      dayIds: [day.id],
    })
    await bookWorkshopFree(tenant.id, {
      clientId: holderId,
      workshopId: workshop.id,
      workshopTierId: tier.id,
      lines: [saleLine({ description: `${catalogue.workshopName} — Free place`, listPriceSgd: '0.00' })],
    })

    // A private session: requested on a PT package, then scheduled by the admin
    // a week out — outside the studio's PT window, so it can still be cancelled.
    const { clientPackageId } = await grantPackage(tenant.id, {
      clientId: holderId,
      purchaseId: null,
      amountSgd: ptPackage.priceSgd,
      packageKind: 'pt',
      packageId: ptPackage.id,
    })
    const ptStarts = new Date(hourFromNow(7).getTime() + 2 * HOUR)
    const window = await readPtBookingWindow(tenant.id)
    const proposedIn = Math.min(Math.max(window.minDays, 7), window.maxDays)
    const proposedDate = new Intl.DateTimeFormat('en-CA', { timeZone: tenant.timezone }).format(
      new Date(Date.now() + proposedIn * DAY),
    )
    const { ptRequestId } = await submitPtRequest(tenant.id, {
      clientId: holderId,
      locationId: location!.id,
      sessionType: '1on1',
      clientPackageId,
      slots: [{ proposedDate, startTime: '10:00' }],
    })
    const scheduled = await schedulePtRequest(tenant.id, {
      ptRequestId,
      instructorId: instructor.id,
      locationId: location!.id,
      roomId: room!.id,
      startsAt: ptStarts,
      endsAt: new Date(ptStarts.getTime() + HOUR),
      actorStaffId: admin.id,
      actorIsAdmin: true,
    })
    if (!scheduled.ok) throw new Error(`scheduling the holder's private session failed: ${scheduled.error}`)
  })
  // A pending corporate request, written as the row a purchase leaves: how a
  // member comes to hold one is changing, and what the journeys check
  // is only what the member app offers once they do.
  await db.insert(schema.corporateRequests).values({
    tenantId: tenant.id,
    clientId: holderId,
    corporatePackageId: corporatePackage.id,
    status: 'pending',
  })

  return {
    slug,
    tenantId: tenant.id,
    urls: { client, portal, api: `${env.BETTER_AUTH_URL.replace(/\/$/, '')}/api/v1` },
    staff: {
      password,
      admin: { email: admin.email, name: admin.name, role: 'admin' },
      admins: admins.map(({ email, name }) => ({ email, name, role: 'admin' as const })),
      spareAdmin: { email: spareAdmin.email, name: spareAdmin.name, role: 'admin' },
      instructor: { email: instructor.email, name: instructor.name, role: 'instructor' },
    },
    catalogue,
    site,
    classes,
    staffWaitlistLine,
    members: { buyer, canceller, lateCanceller, arriver, waiter, newcomer, shopper, merchBuyer, returner, holder, scanned },
    memberPassword: password,
  }
}

/**
 * Delete an e2e studio: every row carrying its `tenant_id`, children before
 * parents, its logins, then the studio. Returns false when there was no such
 * studio, so it is safe to run after a setup that failed.
 *
 * Refuses any slug outside the e2e prefix — the one thing between a typo here
 * and a real studio's data.
 */
export async function removeE2eStudio({ db, slug }: { db: Db; slug: string }): Promise<boolean> {
  if (!isE2eSlug(slug)) throw new Error(`${slug} is not an e2e studio`)
  const [tenant] = await db.select().from(schema.tenants).where(eq(schema.tenants.slug, slug))

  if (!tenant) return false
  const { order, deferred } = await tenantTableOrder()
  await db.transaction(async tx => {
    // The references no write order satisfies (a PT request and its session
    // name each other) are untied first, as `clearStudioRows` does.
    for (const [table, columns] of Object.entries(deferred)) {
      await tx.execute(sql`
        UPDATE ${sql.identifier(table)}
        SET ${sql.join(columns.map(c => sql`${sql.identifier(c)} = NULL`), sql`, `)}
        WHERE tenant_id = ${tenant.id}
      `)
    }
    for (const table of [...order].reverse()) {
      await tx.execute(sql`DELETE FROM ${sql.identifier(table)} WHERE tenant_id = ${tenant.id}`)
    }
    // Its logins are its own and outside `order`: what hangs off a user
    // first, then the users, before the `tenants` row they restrict.
    for (const table of [
      schema.clientAuthSessions,
      schema.clientAuthAccounts,
      schema.clientAuthVerifications,
      schema.clientAuthUsers,
      schema.staffAuthSessions,
      schema.staffAuthAccounts,
      schema.staffAuthTwoFactors,
      schema.staffAuthVerifications,
      schema.staffAuthUsers,
    ]) {
      await tx.delete(table).where(eq(table.tenantId, tenant.id))
    }
    await tx.delete(schema.tenantSettings).where(eq(schema.tenantSettings.tenantId, tenant.id))
    await tx.delete(schema.tenants).where(eq(schema.tenants.id, tenant.id))
  })
  forgetCachedTenants()
  return Boolean(tenant)
}

/** Remove e2e studios older than `olderThanMs` — the ones a killed run never tore down. */
export async function removeStaleE2eStudios({ db, olderThanMs }: { db: Db; olderThanMs: number }): Promise<string[]> {
  const stale = await db
    .select({ slug: schema.tenants.slug })
    .from(schema.tenants)
    .where(
      and(
        like(schema.tenants.slug, `${E2E_SLUG_PREFIX}%`),
        lt(schema.tenants.createdAt, new Date(Date.now() - olderThanMs)),
      ),
    )
  const removed: string[] = []
  for (const { slug } of stale) {
    if (!isE2eSlug(slug)) continue
    await removeE2eStudio({ db, slug })
    removed.push(slug)
  }
  return removed
}
