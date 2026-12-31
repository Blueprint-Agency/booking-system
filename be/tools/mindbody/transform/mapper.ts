import { buildEmailTemplates } from '../../../src/db/seed/email-copy'
import { parseOriginPatterns, tenantOriginFor } from '../../../src/lib/origin'
import { joinName, splitName } from '../../../src/lib/name'
import { inAnotherTenantsFolder } from '../../../src/lib/object-key'
import { slugForEntityName } from '../../../src/services/catalog/entity-rules'
import { ARCHIVE_VERSION, type TenantArchive } from '../../../src/services/tenants/transfer-shape'
import { unconfirmedTerms } from './catalogue'
import type { StudioConfig } from './config'
import { mapCreditHistory } from './credit-history'
import { mapOtherEntities } from './entities'
import { normaliseClassPassLocation } from '../../../src/services/classpass/location-name'
import { cleanWhatsappNumber } from '../../../src/services/paynow/message'
import { idsFor, secretBytes, secretToken } from './ids'
import { mapHistory, type MappedHistory } from './history'
import { configLookups } from './lookups'
import { mapPackages, memberHomes, type AccountBalance, type NotMigrated } from './packages'
import type {
  AccountBalanceRow,
  AttendanceRow,
  AutopayRow,
  BirthdayRow,
  CancellationRow,
  GroupCancellationRow,
  HoldingRow,
  MemberListRow,
  MembershipRow,
  OptionSaleRow,
  PayRateRow,
  PayrollRow,
  PhoneBookRow,
  PromotionRow,
  ReferralRow,
  RetentionRow,
  RosterRow,
  SaleMethodRow,
  SaleRow,
  SaleTotals,
  ScheduledClassRow,
  WaitlistRow,
} from './readers'
import { withRosterWorkshops } from './roster-workshops'
import { bookingCoder } from './booking-codes'
import { joinSales, mergePayments } from './sales'
import { checkSales, salesTable, type SalesCheck } from './sales-check'
import { mapSchedule } from './schedule'
import {
  dayNumber,
  formatPhone,
  localDateOf,
  normaliseClassName,
  normaliseStaffName,
  zonedToInstant,
  type CalendarDate,
  type LocalDateTime,
} from './values'
import { mapWorkshops, workshopOptionKeys } from './workshops'

/**
 * Report rows plus the studio config in, archive rows out. Pure: no clock, no
 * randomness, no database — the same inputs give byte-for-byte the same rows,
 * which is what makes a rehearsal comparable with launch day.
 *
 * The rows are written in the archive format the super portal already imports
 * (`services/tenants/transfer.ts`), for the Tenant the archive is headed for:
 * `manifest.tenant.id` is that Tenant, so the importer keeps these ids as they
 * are. Nobody's sign-in account is in here — accounts are platform rows — so
 * the manifest asks the importer to ensure them (`ensureAccounts`).
 */

export type MindbodyReports = {
  members: MemberListRow[]
  referrals: ReferralRow[]
  retention: RetentionRow[]
  /** Where each membership is held (Membership, New Version Detail). Empty where not downloaded. */
  membership: MembershipRow[]
  phoneBook: PhoneBookRow[]
  /** What every client holds of every pricing option. */
  holdings: HoldingRow[]
  /** Every pricing option sold: what each purchase became (activation, expiry, what is left), by name and phone. */
  optionSales: OptionSaleRow[]
  /** Every sale line and return, by client id: the studio's takings (`./sales.ts`). */
  sales: SaleRow[]
  /** What a promotion took off each sale, by sale number. Empty where the report was not downloaded. */
  promotions: PromotionRow[]
  /** Money on account, either way. Empty where the report was not downloaded. */
  balances: AccountBalanceRow[]
  /** The timetable, past and to come, empty classes included. */
  schedule: ScheduledClassRow[]
  /** Who is booked into what. Reaches past the download only where it was run over future dates. */
  roster: RosterRow[]
  payRates: PayRateRow[]
  /** Every past visit and how it ended. Empty where the report was not downloaded, or no history is wanted. */
  attendance: AttendanceRow[]
  /** What each teacher was actually paid, per past class. Empty where the report was not downloaded. */
  payroll: PayrollRow[]
  /** When each booking was cancelled and by whom (Cancellations, Individual records). Empty where not downloaded. */
  cancellations: CancellationRow[]
  /** The classes the studio called off, a line per member on each (Cancellations, Group cancellations). Empty where not downloaded. */
  groupCancellations: GroupCancellationRow[]
  /** The autopays still to run (Autopay Detail): none is imported. Empty where not downloaded. */
  autopay: AutopayRow[]
  /** How each sale was paid, a row per sale × method (Sales, Detail Accrual): a Purchase's method. Empty where not downloaded. */
  saleMethods: SaleMethodRow[]
  /**
   * Who is waiting on each future class, in queue order (Class Waitlists, scraped). Null or
   * absent where the download has no such file — which says nothing about whether anyone waits.
   */
  waitlists?: WaitlistRow[] | null
  /** The Sales report's own total for each month, which Finance is held against; absent or null where it was not downloaded. */
  salesByMonth?: Record<string, SaleTotals> | null
  /** Sale number → the client id the Sales report gives it: who bought a sale Big Spenders links to an id no member has. */
  saleClients?: Record<string, string> | null
  /** What one of an item cost in each sale (`readItemPrices`): which Big Spenders lines are payments of one item. */
  itemPrices?: Record<string, number> | null
  /** Members' birthdays, wherever a report gives one. */
  birthdays?: BirthdayRow[]
  /** How many members have an address, which is not imported. */
  addresses?: number
}

export type Preflight = {
  /** Live in Mindbody and not a package here: mat storage, a workshop place, a lone access pass. */
  notMigrated: NotMigrated[]
  /** Money on account. The platform keeps no such balance. */
  balances: AccountBalance[]
  /**
   * The timetable: a booking with no class or no package, a class over
   * capacity, a series with nothing to continue, a workshop with no days left,
   * and — where history came across — everything about the past that could not
   * be placed.
   */
  schedule: string[]
  /** Active staff with no email: imported by name, with no login. */
  staffWithoutLogin: { name: string; placeholder: string }[]
  /** Members with no usable email: imported under a placeholder, fixed later by an admin. */
  noEmail: { id: string; name: string; placeholder: string }[]
  /** Emails more than one member holds: one keeps it, the others get placeholders. */
  sharedEmails: {
    email: string
    keeper: { id: string; name: string }
    others: { id: string; name: string; placeholder: string }[]
  }[]
  /** Members' phones that could not be formatted for their country: imported with none. */
  badPhones: { id: string; name: string; phone: string; country: string }[]
  /** Members' phones read as another country's than their profile's, because they could be nothing else. */
  movedPhones: { id: string; name: string; phone: string; country: string; to: string; toCountry: string }[]
  /** Members imported with a gender (Retention Management's F or M). The rest come across with none. */
  membersWithGender: number
  /** Every member imported, for the count above to be read against. */
  members: number
  /** Workshops nothing of which comes across that have sales or returns against them (`./workshop-money.ts`). */
  workshopMoney: string[]
  /** Courses, workshops with no day and event tickets still held, which are no package here: who holds each, and what they paid. */
  heldNoClasses: string[]
  /** Finance against the Sales report, month by month (`./sales-check.ts`). */
  sales: SalesCheck
  /** Autopays still live in Mindbody. The platform charges none of them: each is stopped there and re-signed here. */
  autopays: LiveAutopay[]
}

/** Mindbody key → platform id, per table: how any imported row is traced back to its source. */
export type IdMapping = Record<string, Record<string, string>>

export type Transformed = { archive: TenantArchive; ids: IdMapping; preflight: Preflight }

/**
 * Where a placeholder email lives. `.invalid` is reserved (RFC 2606): nothing
 * is ever delivered there, so a set-password link cannot reach a stranger.
 */
const PLACEHOLDER_DOMAIN = 'no-email.invalid'

const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000

/**
 * The studio's waitlist switch, as `services/waitlist/line.ts` names it. Spelled
 * here because that module reaches the database, which the transform never
 * loads; `waitlists.test.ts` holds the two spellings together.
 */
export const WAITLIST_FLAG = 'waitlist_enabled'

type Row = Record<string, unknown>

/** A studio importing no history: the shape, with nothing in it. */
const noHistory = (): MappedHistory => ({
  classes: [],
  bookings: [],
  checkIns: [],
  cancellations: [],
  ptRequests: [],
  ptSessions: [],
  ptSessionClients: [],
  clientPackages: [],
  purchases: [],
  carried: new Map(),
  manualPayrollEntries: [],
  instructors: [],
  notes: [],
})

export function mapStudio(given: MindbodyReports, config: StudioConfig, tenantId: string): Transformed {
  const id = idsFor(tenantId)
  const ids: IdMapping = { locations: {}, rooms: {}, class_types: {}, clients: {}, staff_users: {} }
  const asOf = new Date(config.asOf)
  const slug = config.studio.slug
  const tz = config.studio.timezone
  const reports = withRosterWorkshops(given, config.workshops, localDateOf(asOf, tz))
  const instant = (local: LocalDateTime) => zonedToInstant(local, tz).toISOString()
  const placeholder = (kind: string, key: string) =>
    `${kind}-${key.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}.${slug}@${PLACEHOLDER_DOMAIN}`

  /* ── The studio shell ──────────────────────────────────────────────────── */

  const locations: Row[] = config.locations.map(l => {
    const row = {
      id: id('location', l.key),
      tenant_id: tenantId,
      name: l.name,
      address: l.address,
      gmaps_url: l.gmapsUrl,
      phone: l.phone,
    }
    ids.locations![l.key] = row.id
    return row
  })

  const rooms: Row[] = config.rooms.map(r => {
    const row = {
      id: id('room', `${r.location}/${r.name.trim().toLowerCase()}`),
      tenant_id: tenantId,
      location_id: ids.locations![r.location],
      name: r.name,
      capacity: r.capacity,
    }
    for (const spelling of [r.name, ...r.mindbodyNames]) ids.rooms![spelling] = row.id
    return row
  })

  // The studio's one Entity. A Mindbody studio is one Entity as far as this
  // export can tell, so everything it creates (Class Types, and the packages
  // that name this id too) lands in it. Its name is the config's `entityName`:
  // the generic default every studio starts with, unless the studio already
  // calls its line of practice something. The studio renames and splits it from
  // settings. Carried in the archive, because the archive is built offline, the
  // importer refuses a studio that already has rows, and so the studio it is
  // restored into arrives with no Entity of its own.
  const entitySlug = slugForEntityName(config.entityName)
  const entityId = id('entity', entitySlug)
  const entities: Row[] = [
    { id: entityId, tenant_id: tenantId, name: config.entityName, slug: entitySlug, position: 0, archived_at: null },
  ]

  const classTypes: Row[] = config.classTypes.map(t => {
    const row = { id: id('class-type', t.name.trim().toLowerCase()), tenant_id: tenantId, name: t.name, entity_id: entityId }
    for (const name of [t.name, ...t.mindbodyNames]) ids.class_types![name] = row.id
    return row
  })

  const globalPolicy: Row[] = [
    {
      id: id('policy', 'global'),
      tenant_id: tenantId,
      cancel_cap_enabled: config.policy.cancelCapEnabled,
      cancel_cap_count: config.policy.cancelCapCount,
      cancel_cap_cycle_days: config.policy.cancelCapCycleDays,
      class_window_hours: config.policy.classWindowHours,
      pt_window_hours: config.policy.ptWindowHours,
    },
  ]
  const ptBookingConfig: Row[] = [
    { id: id('policy', 'pt'), tenant_id: tenantId, book_in_advance_days: config.policy.ptBookInAdvanceDays },
  ]
  // Decision 21, Mindbody's "Enable Waitlists": the studio's switch, written either way so it is said.
  const featureFlags: Row[] = [
    { tenant_id: tenantId, key: WAITLIST_FLAG, enabled: config.waitlist.enabled, updated_at: asOf.toISOString(), updated_by_staff_id: null },
  ]

  // The same copy a studio provisioned in the super portal gets, pointing at
  // this studio's own hostnames in the environment the archive is for.
  const patterns = parseOriginPatterns(config.originPatterns)
  const clientUrl = tenantOriginFor('client', slug, patterns)
  const portalUrl = tenantOriginFor('portal', slug, patterns)
  if (!clientUrl || !portalUrl) {
    throw new Error(`originPatterns "${config.originPatterns}" has no ${clientUrl ? 'portal' : 'client'} wildcard`)
  }
  const emailTemplates: Row[] = buildEmailTemplates({
    clientUrl,
    portalUrl,
    studio: { name: config.studio.displayName, footer: config.studio.emailFooter ?? undefined },
  }).map(t => ({
    id: id('email-template', t.slug),
    tenant_id: tenantId,
    slug: t.slug,
    subject: t.subject,
    body_html: t.bodyHtml,
  }))

  // The ClassPass switch and Location names. The address token is a stand-in the
  // importer never writes: it gives a restored studio a fresh one, and a replace
  // leaves the studio's whole settings row, address included, as it is.
  const classpassSettings: Row[] = config.classpass
    ? [
        {
          id: id('classpass', 'settings'),
          tenant_id: tenantId,
          address_token: secretBytes(config.secret, `classpass-address:${tenantId}`).toString('hex').slice(0, 32),
          enabled: config.classpass.enabled,
        },
      ]
    : []
  const classpassLocations: Row[] = Object.entries(config.classpass?.locations ?? {}).map(([name, key]) => {
    const locationName = normaliseClassPassLocation(name)
    return {
      id: id('classpass-location', locationName),
      tenant_id: tenantId,
      location_name: locationName,
      location_id: ids.locations![key],
    }
  })

  // Off until an admin uploads the studio's QR: with none, there is nothing to pay.
  const paynowSettings: Row[] = config.paynow
    ? [{ tenant_id: tenantId, enabled: false, whatsapp_number: cleanWhatsappNumber(config.paynow.whatsappNumber) }]
    : []

  const details = config.studio.businessDetails
  const tenantSettings: Row[] = [
    {
      tenant_id: tenantId,
      display_name: config.studio.displayName,
      logo_url: config.studio.logoUrl,
      // Only the ones named are written at all: the importer clears a Business
      // detail the archive carries as null, and leaves one it does not carry.
      ...(details.businessName === null ? {} : { business_name: details.businessName }),
      ...(details.receiptPrefix === null ? {} : { receipt_prefix: details.receiptPrefix }),
      ...(details.registrationNumber === null ? {} : { receipt_registration_number: details.registrationNumber }),
      ...(details.address === null ? {} : { receipt_address: details.address }),
      ...(details.footer === null ? {} : { receipt_footer: details.footer }),
      // Null here is "not said", and the importer keeps the Tenant's own: the
      // logo above and the copy below where none is given, and the theme and
      // mail-from, which neither Mindbody nor the config holds.
      mail_from_name: null,
      mail_reply_to: config.studio.mailReplyTo,
      copy: config.studio.copy,
      theme: null,
    },
  ]

  /* ── Members ───────────────────────────────────────────────────────────── */

  // One profile per barcode, said by name here rather than by a duplicate
  // primary key halfway through the import.
  const seen = new Set<string>()
  for (const m of reports.members) {
    if (seen.has(m.id)) throw new Error(`the member list has client ${m.id} twice`)
    seen.add(m.id)
  }

  const created = new Map(reports.referrals.map(r => [r.id, r.createdAt]))
  const retention = new Map(reports.retention.map(r => [r.id, r]))
  const joinedOn = (id: string) => created.get(id) ?? retention.get(id)?.memberSince ?? null
  const memberName = (m: MemberListRow) => joinName(m.firstName, m.lastName) || `Member ${m.id}`

  // Who holds which address. Case is already folded by the reader.
  const holders = new Map<string, MemberListRow[]>()
  for (const m of reports.members) {
    if (m.email) holders.set(m.email, [...(holders.get(m.email) ?? []), m])
  }

  const preflight: Preflight = {
    noEmail: [],
    sharedEmails: [],
    badPhones: [],
    movedPhones: [],
    membersWithGender: 0,
    members: reports.members.length,
    notMigrated: [],
    balances: [],
    schedule: [],
    staffWithoutLogin: [],
    workshopMoney: [],
    heldNoClasses: [],
    sales: { months: {}, problems: [], notes: [] },
    autopays: liveAutopays(reports.autopay),
  }
  const lastVisits = lastVisitOf(reports.attendance, localDateOf(asOf, tz))
  const emailOf = new Map<string, string>()
  for (const m of reports.members) {
    if (!m.email) {
      const email = placeholder('member', m.id)
      emailOf.set(m.id, email)
      preflight.noEmail.push({ id: m.id, name: memberName(m), placeholder: email })
    }
  }
  for (const [email, group] of [...holders].sort(([a], [b]) => a.localeCompare(b))) {
    if (group.length === 1) {
      emailOf.set(group[0]!.id, email)
      continue
    }
    const keeper = keeperOf(email, group, config.sharedEmailKeepers[email], lastVisits, retention, created)
    emailOf.set(keeper.id, email)
    const others = group
      .filter(m => m !== keeper)
      .map(m => {
        const stand = placeholder('member', m.id)
        emailOf.set(m.id, stand)
        return { id: m.id, name: memberName(m), placeholder: stand }
      })
    preflight.sharedEmails.push({ email, keeper: { id: keeper.id, name: memberName(keeper) }, others })
  }

  // One day per member, or none: two reports that disagree leave no way to say
  // which is right, and a member born last year is a slip at the front desk.
  const birthdays = new Map<string, Set<string>>()
  for (const b of reports.birthdays ?? []) birthdays.set(b.clientId, (birthdays.get(b.clientId) ?? new Set()).add(b.birthday))
  const lastYear = `${localDateOf(asOf, tz).year - 1}-01-01`
  const born = (id: string) => {
    const [day, ...others] = birthdays.get(id) ?? []
    return day !== undefined && others.length === 0 && day < lastYear ? day : null
  }

  const clients: Row[] = reports.members.map(m => {
    const joined = joinedOn(m.id)
    // Dialled from the country the member lives in; one that cannot be is none, and listed.
    const country = m.country || config.defaultCountry.toUpperCase()
    const phone = formatPhone(m.mobile, country, config.defaultCountry.toUpperCase())
    if (!phone.ok) preflight.badPhones.push({ id: m.id, name: memberName(m), phone: m.mobile, country })
    if (phone.country) preflight.movedPhones.push({ id: m.id, name: memberName(m), phone: m.mobile, country, to: phone.phone, toCountry: phone.country })
    const row = {
      id: id('client', m.id),
      tenant_id: tenantId,
      // Filled by the importer from the client pool, by email (`ensureAccounts`).
      auth_user_id: null,
      email: emailOf.get(m.id),
      name: memberName(m),
      phone: phone.phone,
      // Female or male where Retention Management has it; none, not a default, otherwise.
      gender: retention.get(m.id)?.gender ?? null,
      dob: born(m.id),
      status: 'active',
      joined_at: joined ? instant(joined) : asOf.toISOString(),
    }
    ids.clients![m.id] = row.id
    if (row.gender) preflight.membersWithGender++
    return row
  })

  /* ── Staff ─────────────────────────────────────────────────────────────── */

  const phoneBook = new Map(reports.phoneBook.map(p => [normaliseStaffName(p.name), p]))
  const owner = config.studio.ownerEmail.trim().toLowerCase()
  // The owner and every listed admin run the portal from the first minute.
  const admins = new Set([owner, ...config.studio.admins.map(a => a.email.trim().toLowerCase())])
  const staffUsers: Row[] = []
  const instructors: Row[] = []
  const invitations: Row[] = []
  const staffIds = new Map<string, string>()
  /** Each staff member's Instructor Permissions, for whichever instructor profile they end up with. */
  const permissionsOf = new Map<string, readonly string[]>()
  let ownerId: string | null = null
  const seatedAdmins = new Set<string>()

  for (const s of config.staff) {
    if (s.migrate === 'skip') continue
    const key = normaliseStaffName(s.mindbodyName)
    const listed = phoneBook.get(key)
    const name = listed?.name ?? s.mindbodyName.trim()
    // Mindbody keeps a teacher in training apart by a tag on their name. Members see the name alone.
    const { firstName, lastName } = splitName(name.replace(/\s*\(trainee teacher\)\s*$/i, ''))
    const staffId = id('staff', key)
    const archived = s.migrate === 'archived'
    const real = archived || (s.migrate === 'active' && s.noLogin) ? '' : (s.email?.trim().toLowerCase() ?? '')
    // No email, no login: they come across by name so their classes and pay
    // name them, under an address nobody receives, and nobody can sign in as them.
    const loginless = !archived && !real
    const email = real || placeholder('staff', key)
    const isAdmin = !archived && !loginless && admins.has(email)
    if (isAdmin) seatedAdmins.add(email)
    const role = isAdmin ? 'admin' : (s.role ?? 'instructor')
    // Onboarded now: active, no invitation, signing in by setting a password.
    const onboarded = isAdmin || (!archived && !loginless && config.staffOnboarding === 'active')
    const pending = !archived && !loginless && !onboarded
    if (loginless) preflight.staffWithoutLogin.push({ name, placeholder: email })

    staffUsers.push({
      id: staffId,
      tenant_id: tenantId,
      auth_user_id: null,
      email,
      name: joinName(firstName, lastName),
      first_name: firstName,
      last_name: lastName,
      role,
      // The owner, the admins and — with `staffOnboarding: 'active'` — everyone
      // with an email run the studio from the first minute; otherwise they
      // arrive by invitation, sent or resent by an admin when the studio decides.
      status: archived ? 'archived' : pending ? 'pending' : 'active',
      granted_location_ids: [],
      phone: listed?.phone || null,
      invited_at: pending ? asOf.toISOString() : null,
      archived_at: archived ? asOf.toISOString() : null,
    })
    ids.staff_users![s.mindbodyName] = staffId
    staffIds.set(key, staffId)
    if (isAdmin && email === owner) ownerId = staffId

    const permissions = s.permissions ?? config.instructorPermissions
    permissionsOf.set(staffId, permissions)
    if (s.teaches || role === 'instructor') instructors.push({ staff_user_id: staffId, tenant_id: tenantId, permissions })

    if (pending) {
      invitations.push({
        id: id('staff-invitation', key),
        tenant_id: tenantId,
        email,
        role,
        granted_location_ids: [],
        token: secretToken(config.secret, `staff-invitation:${tenantId}:${key}`),
        expires_at: new Date(asOf.getTime() + INVITE_TTL_MS).toISOString(),
        status: 'pending',
        invited_by_staff_id: null,
        staff_user_id: staffId,
        created_at: asOf.toISOString(),
      })
    }
  }

  // Admins Mindbody never listed as staff — an owner who never taught, whoever
  // runs the migration: a staff row each, active, with no invitation to send.
  for (const email of admins) {
    if (seatedAdmins.has(email)) continue
    const listedName = config.studio.admins.find(a => a.email.trim().toLowerCase() === email)?.name?.trim()
    const { firstName, lastName } = splitName(listedName || email.split('@')[0]!)
    const staffId = id('staff', `admin:${email}`)
    staffUsers.push({
      id: staffId,
      tenant_id: tenantId,
      auth_user_id: null,
      email,
      name: joinName(firstName, lastName),
      first_name: firstName,
      last_name: lastName,
      role: 'admin',
      status: 'active',
      granted_location_ids: [],
      phone: null,
      invited_at: null,
      archived_at: null,
    })
    ids.staff_users![email] = staffId
    if (email === owner) ownerId = staffId
  }

  // An Admin sees everything, and Mindbody may have been told they left. Said, never acted on.
  const inactiveAdmins = staffUsers.filter(s => {
    if (s.role !== 'admin' || s.status !== 'active' || String(s.email).endsWith(PLACEHOLDER_DOMAIN)) return false
    const listed = reports.phoneBook.filter(
      p => p.email?.toLowerCase() === s.email || normaliseStaffName(p.name) === normaliseStaffName(String(s.name)),
    )
    return listed.length > 0 && !listed.some(p => p.active)
  })

  /* ── The catalogue, and what members still hold of it (`./packages.ts`) ─── */

  const memberNames = new Map(reports.members.map(m => [m.id, memberName(m)]))
  // The pricing options that buy a place on a workshop: a booking, never a package.
  const workshopOptions = workshopOptionKeys(config)
  // Every sale, joined to the register row it created and the return that
  // reversed it: the live packages leave a refunded purchase out, and history
  // rebuilds the past from it.
  // A sale linked to an id no member has any more is the member's whom the Sales report names for that sale number.
  const renamed = new Map<string, number>()
  const saleRows = reports.sales.map(s => {
    const now = reports.saleClients?.[s.saleId]
    if (!s.clientId || memberNames.has(s.clientId) || !now || !memberNames.has(now)) return s
    const line = `under client ${s.clientId}, whom no member is, are on ${now} ${memberNames.get(now)}`
    renamed.set(line, (renamed.get(line) ?? 0) + 1)
    return { ...s, clientId: now }
  })
  const sales = joinSales({ sales: mergePayments(saleRows, reports.itemPrices ?? {}), optionSales: reports.optionSales, promotions: reports.promotions, members: reports.members })
  const packages = mapPackages({
    holdings: reports.holdings,
    balances: reports.balances,
    config,
    tenantId,
    entityId,
    id,
    ids,
    memberNames,
    workshopOptions,
    optionSales: reports.optionSales,
    members: reports.members,
    sales,
    homes: memberHomes(config, reports),
    attendance: reports.attendance,
    roster: reports.roster,
    staffIds,
  })
  preflight.notMigrated = packages.notMigrated
  preflight.heldNoClasses = packages.heldNoClasses
  preflight.balances = packages.balances

  /* ── The timetable to come, and who is booked on it (`./schedule.ts`) ───── */

  // `validateConfig` has already refused a config whose owner is not among the staff.
  if (!ownerId) throw new Error('the owner is not among the staff coming across')
  // The studio's other Entities, after the first: new, with nothing of the export in them.
  const others = mapOtherEntities({ config, tenantId, id, ownerId })
  // One coder for the whole archive: a booking reference is unique within a
  // studio, and a class seat, a workshop place and a visit years ago all share
  // that one namespace.
  const codes = bookingCoder(config.secret, tenantId)
  const instructorIds = new Set(instructors.map(i => i.staff_user_id as string))
  const lookups = configLookups(config, id)

  // The Class Type a PT appointment's focus is. Made at most once, whichever of
  // the timetable and the history first needs it, so two PT imports are never
  // two Class Types of one name.
  const ptTypeKey = normaliseClassName(config.ptClassType)
  const ptClassTypes: Row[] = []
  let ptTypeId = lookups.types.get(ptTypeKey)?.id ?? null
  const ensurePtType = () => {
    if (!ptTypeId) {
      ptTypeId = id('class-type', ptTypeKey)
      ptClassTypes.push({ id: ptTypeId, tenant_id: tenantId, name: config.ptClassType, entity_id: entityId, archived_at: null })
      ids.class_types![config.ptClassType] = ptTypeId
    }
    return ptTypeId
  }

  const schedule = mapSchedule({
    schedule: reports.schedule,
    roster: reports.roster,
    waitlists: reports.waitlists ?? null,
    payRates: reports.payRates,
    payroll: reports.payroll,
    config,
    tenantId,
    id,
    ids,
    memberNames,
    staffIds,
    instructorIds,
    ownerId,
    clientPackages: packages.clientPackages,
    holdings: reports.holdings,
    ptPackages: packages.ptPackages,
    codes,
    lookups,
    ensurePtType,
  })

  /* ── Credits set aside for bookings that did not come across ─────────────── */

  // A package's balance is Mindbody's *Unbooked*: its credits less those already
  // set aside for future bookings, because each of those bookings arrives here
  // having spent its credit. A booking that does not arrive — the roster was not
  // downloaded far enough ahead, or its class did not come across — would take
  // its credit with it. So, per member and Family, whatever Mindbody set aside
  // beyond the bookings that did arrive is given back to the package it came from.
  const restored = restoreBookedAhead(packages, schedule.bookings)
  if (restored.credits > 0) {
    const rosterEnd = reports.roster.reduce<string | null>((last, r) => {
      const day = `${r.date.year}-${String(r.date.month).padStart(2, '0')}-${String(r.date.day).padStart(2, '0')}`
      return last === null || day > last ? day : last
    }, null)
    const asOfDay = config.asOf.slice(0, 10)
    schedule.notes.push(
      `packages: ${restored.credits} credit(s) on ${restored.packages} package(s) that Mindbody had set aside for future bookings which did not come across were given back` +
        (rosterEnd === null || rosterEnd <= asOfDay
          ? ` — Schedule at a Glance ends ${rosterEnd ?? '(not downloaded)'}, not after the download (${asOfDay}): download it into the future so those bookings come across`
          : ''),
    )
  }
  startBooked(packages, schedule)
  schedule.notes.push(...packages.notes)
  if (config.studio.logoUrl && inAnotherTenantsFolder(tenantId, config.studio.logoUrl)) {
    schedule.notes.push('logo: studio.logoUrl is a picture uploaded at another Tenant, so the import copies it into this studio\'s own folder (a replace keeps a logo the studio already has). If the import says it could not, upload it by hand on the Business details page')
  }

  /* ── Workshops and retreats, to come and held, and who has a place (`./workshops.ts`) ── */

  const workshops = mapWorkshops({
    schedule: reports.schedule,
    holdings: reports.holdings,
    attendance: reports.attendance,
    payroll: reports.payroll,
    sales,
    history: config.history,
    config,
    tenantId,
    id,
    ids,
    memberNames,
    staffIds,
    instructorIds,
    ownerId,
    codes,
  })
  preflight.workshopMoney = workshops.moneyLeftOut

  /* ── The studio's past, if the config asks for it (`./history.ts`) ─────── */

  const history = config.history
    ? mapHistory({
        history: config.history,
        schedule: reports.schedule,
        roster: reports.roster,
        attendance: reports.attendance,
        payroll: reports.payroll,
        cancellations: reports.cancellations,
        groupCancellations: reports.groupCancellations,
        sales,
        saleMethods: reports.saleMethods,
        config,
        tenantId,
        id,
        ids,
        memberNames,
        staffIds,
        instructorIds,
        ownerId,
        lookups,
        ensurePtType,
        clientPackages: packages.clientPackages,
        packagesCarried: packages.carried,
        addOnSales: packages.addOnSales,
        packageRuns: packages.runs,
        packageUsed: usedBefore(packages, schedule.bookings),
        workshopOptions,
        workshopSales: workshops.placedSales,
        holdings: reports.holdings,
        packageSales: new Set([...packages.carried.values(), ...packages.addOnSales.values()].flat()),
        workshopPayroll: workshops.placedPayroll,
        codes,
      })
    : noHistory()

  linkEndedSeries(schedule, history.classes, tz)

  // Last, once every balance and every visit is settled.
  const creditHistory = mapCreditHistory({
    clientPackages: [...packages.clientPackages, ...history.clientPackages],
    classPackages: packages.classPackages,
    ptPackages: packages.ptPackages,
    bookings: [...history.bookings, ...schedule.bookings],
    cancellations: history.cancellations,
    tenantId,
    timezone: tz,
    asOf,
    id,
  })

  preflight.schedule = [...schedule.notes, ...workshops.notes, ...history.notes, ...creditHistory.notes, ...unconfirmedTerms(config.catalogue, reports)]
  if (inactiveAdmins.length > 0) {
    preflight.schedule.push(
      `staff: ${inactiveAdmins.length} Admin(s) with a login are inactive in Mindbody: ${inactiveAdmins.map(s => `${s.name} <${s.email}>`).join(', ')}. They come across able to sign in: ask the studio whether each still should`,
    )
  }
  for (const [line, n] of renamed)preflight.schedule.push(`sales: ${n} sale line(s) ${line}, whom the Sales report names for them`)
  const unjoined = reports.members.filter(m => !joinedOn(m.id)).length
  if (unjoined > 0) {
    preflight.schedule.push(`members: ${unjoined} have no creation date in Mindbody's reports, so each is shown as joined on the download day`)
  }

  const withBirthday = reports.members.filter(m => birthdays.has(m.id))
  const wrong = withBirthday.filter(m => born(m.id) === null).map(m => m.id).sort()
  if (withBirthday.length > 0) {
    preflight.schedule.push(
      `members: ${withBirthday.length - wrong.length} came across with a birthday` +
        (wrong.length > 0 ? `; ${wrong.length} more have one that cannot be right (this year or last, or two different ones), so came across with none: ${wrong.join(', ')}` : ''),
    )
  }
  if (reports.addresses) {
    preflight.schedule.push(
      `members: ${reports.addresses} have an address in Mindbody, which is not imported: the platform keeps one only as Billing details, which the member confirms. Keep the Mailing List report if the studio wants them`,
    )
  }

  const barcodeOf = new Map(Object.entries(ids.clients!).map(([barcode, clientId]) => [clientId, barcode]))
  preflight.sales = checkSales({
    report: reports.salesByMonth ?? null,
    sold: sales.sold,
    carried: new Map([...packages.carried, ...history.carried, ...workshops.carried]),
    addOnSales: packages.addOnSales,
    clientPackages: [...packages.clientPackages, ...history.clientPackages],
    bookings: workshops.bookings,
    nameOf: clientId => `${barcodeOf.get(clientId)} ${memberNames.get(barcodeOf.get(clientId)!)}`,
    timezone: tz,
  })

  // A Class Type nothing is scheduled under from launch — no future class, no
  // Class Series to extend — is kept for the history that names it, archived so
  // it does not clutter the catalogue. The PT focus stays: every new PT request is for it.
  const inUse = new Set([...schedule.classes, ...schedule.classSeries].map(r => String(r.class_type_id)))
  let archivedTypes = 0
  for (const t of classTypes) {
    const used = inUse.has(String(t.id)) || t.id === ptTypeId
    t.archived_at = used ? null : asOf.toISOString()
    if (!used) archivedTypes++
  }
  if (archivedTypes > 0) {
    preflight.schedule.push(`classTypes: ${archivedTypes} Class Type(s) have no future class and no Class Series, so they came across archived`)
  }

  /* ── The archive ───────────────────────────────────────────────────────── */

  // One profile per staff member, however many things they lead: the timetable
  // and the workshops each name whoever was not an instructor already.
  const extraInstructors = new Map<string, Row>()
  for (const i of [...schedule.instructors, ...workshops.instructors, ...history.instructors]) {
    const staffId = i.staff_user_id as string
    extraInstructors.set(staffId, { ...i, permissions: permissionsOf.get(staffId) ?? config.instructorPermissions })
  }

  // Parents first, as an export writes them — the importer orders by the
  // schema, but a person reading the zip reads it in this order.
  const rows: Record<string, Row[]> = {
    entities: [...entities, ...others.entities],
    locations,
    rooms,
    class_types: [...classTypes, ...ptClassTypes, ...others.classTypes],
    staff_users: staffUsers,
    instructors: [...instructors, ...extraInstructors.values()],
    staff_invitations: invitations,
    clients,
    // Provider-less: how each package was paid, and what a returned one's Refund hangs from.
    purchases: history.purchases,
    class_packages: [...packages.classPackages, ...others.classPackages],
    pt_packages: [...packages.ptPackages, ...others.ptPackages],
    // A launch price on another Entity's package: after the packages it names.
    promotions: others.promotions,
    client_packages: [...packages.clientPackages, ...history.clientPackages],
    class_series: schedule.classSeries,
    classes: [...history.classes, ...schedule.classes],
    pt_requests: [...history.ptRequests, ...schedule.ptRequests],
    pt_sessions: [...history.ptSessions, ...schedule.ptSessions],
    pt_session_clients: [...history.ptSessionClients, ...schedule.ptSessionClients],
    workshops: workshops.workshops,
    workshop_days: workshops.workshopDays,
    workshop_tiers: workshops.workshopTiers,
    workshop_tier_days: workshops.workshopTierDays,
    workshop_instructors: workshops.workshopInstructors,
    bookings: [...history.bookings, ...schedule.bookings, ...workshops.bookings],
    // After `bookings`, which they point at. The importer sorts the tables it
    // writes by the schema's own foreign keys, so this order is for a person
    // reading the zip; it costs nothing to have it read the way it must be written.
    check_ins: [...history.checkIns, ...workshops.checkIns],
    cancellations: history.cancellations,
    // After the packages and `bookings`, which they point at.
    credit_movements: creditHistory.creditMovements,
    // After `classes` and `clients`, which they point at: nobody waiting is a table with no rows.
    waitlist_entries: schedule.waitlistEntries,
    manual_payroll_entries: history.manualPayrollEntries,
    global_policy: globalPolicy,
    pt_booking_config: ptBookingConfig,
    feature_flags: featureFlags,
    tenant_paynow_settings: paynowSettings,
    classpass_settings: classpassSettings,
    classpass_location_mappings: classpassLocations,
    email_templates: emailTemplates,
    tenant_settings: tenantSettings,
  }
  const tables = Object.keys(rows)

  return {
    archive: {
      manifest: {
        version: ARCHIVE_VERSION,
        exportedAt: asOf.toISOString(),
        tenant: { id: tenantId, slug, name: config.studio.displayName, timezone: tz },
        tables,
        deferred: {},
        counts: Object.fromEntries(tables.map(t => [t, rows[t]!.length])),
        ensureAccounts: true,
      },
      rows,
    },
    ids,
    preflight,
  }
}

/**
 * Give back the credits Mindbody set aside for future bookings that no imported
 * booking spends. Per member and Family, because a seat is paid by whichever
 * package runs, not necessarily the one Mindbody set the credit aside on.
 */
function restoreBookedAhead(
  packages: { clientPackages: Row[]; bookedAhead: Map<string, number> },
  bookings: Row[],
): { credits: number; packages: number } {
  const family = (kind: unknown) => (kind === 'pt' ? 'pt' : 'class')
  const spent = new Map<string, number>()
  const byId = new Map(packages.clientPackages.map(p => [String(p.id), p]))
  for (const b of bookings) {
    if (!b.client_package_id || Number(b.credits_or_sessions_used) < 1) continue
    const pkg = byId.get(String(b.client_package_id))
    if (!pkg) continue
    const key = `${pkg.client_id}/${family(pkg.kind)}`
    spent.set(key, (spent.get(key) ?? 0) + 1)
  }
  let credits = 0
  const touched = new Set<string>()
  for (const p of packages.clientPackages) {
    const aside = packages.bookedAhead.get(String(p.id))
    if (!aside || p.credits_or_sessions_remaining === null) continue
    const key = `${p.client_id}/${family(p.kind)}`
    const accounted = Math.min(aside, spent.get(key) ?? 0)
    spent.set(key, (spent.get(key) ?? 0) - accounted)
    const back = aside - accounted
    if (back > 0) {
      p.credits_or_sessions_remaining = Number(p.credits_or_sessions_remaining) + back
      credits += back
      touched.add(String(p.id))
    }
  }
  return { credits, packages: touched.size }
}

/**
 * Each package's past visits, by Mindbody's count: its size, less what is left
 * and less the bookings to come that are on it. How history tells which of two
 * packs running at once a visit came off.
 */
function usedBefore(packages: { clientPackages: Row[]; classPackages: Row[]; ptPackages: Row[] }, ahead: Row[]): Map<string, number> {
  const sizes = new Map<unknown, number>([
    ...packages.classPackages.flatMap(p => (p.credits == null ? [] : [[p.id, Number(p.credits)] as const])),
    ...packages.ptPackages.map(p => [p.id, Number(p.num_sessions)] as const),
  ])
  const used = new Map<string, number>()
  for (const p of packages.clientPackages) {
    const size = sizes.get(p.source_class_package_id ?? p.source_pt_package_id)
    if (size !== undefined && p.credits_or_sessions_remaining !== null) used.set(String(p.id), size - Number(p.credits_or_sessions_remaining))
  }
  for (const b of ahead) {
    const on = String(b.client_package_id)
    if (used.has(on)) used.set(on, used.get(on)! - Number(b.credits_or_sessions_used))
  }
  return used
}

/**
 * A weekly class with nothing still to come is written as a series ending on its
 * last class before the download. That class, where history brought it, is the
 * series': the portal extends a series from the page of one of its classes, so
 * with none linked nobody could reach it.
 */
function linkEndedSeries(schedule: { classSeries: Row[]; classes: Row[] }, past: Row[], tz: string) {
  const linked = new Set(schedule.classes.map(c => c.series_id))
  for (const s of schedule.classSeries) {
    if (linked.has(s.id)) continue
    const [year, month, day] = String(s.last_date).split('-').map(Number)
    const [hour, minute] = String(s.start_time).split(':').map(Number)
    const at = zonedToInstant({ year: year!, month: month!, day: day!, hour: hour!, minute: minute!, second: 0 }, tz).getTime()
    const last = past.find(
      c => c.series_id === null && c.class_type_id === s.class_type_id && c.room_id === s.room_id && new Date(String(c.starts_at)).getTime() === at,
    )
    if (last) last.series_id = s.id
  }
}

/**
 * Start each Dormant package a booking to come is already on. The platform
 * starts a package on the first booking it pays for (`activation.ts`), and that
 * booking has been made; left Dormant it would read "Not started" with a credit
 * gone, and its clock would wait for some later booking. It ends when Mindbody
 * says it does. One Mindbody ends before the class cannot be what pays for it
 * there, so its dates say nothing here and it stays as it was.
 */
function startBooked(packages: { clientPackages: Row[]; waitingUntil: Map<string, string> }, schedule: { bookings: Row[]; classes: Row[]; ptSessions: Row[] }) {
  const startsAt = new Map([...schedule.classes, ...schedule.ptSessions].map(s => [s.id, String(s.starts_at)]))
  const lastOn = new Map<string, string>()
  for (const b of schedule.bookings) {
    const at = startsAt.get(b.class_id ?? b.pt_session_id)
    const on = String(b.client_package_id)
    if (b.client_package_id && at && at > (lastOn.get(on) ?? '')) lastOn.set(on, at)
  }
  for (const p of packages.clientPackages) {
    const until = packages.waitingUntil.get(String(p.id))
    const last = lastOn.get(String(p.id))
    if (until && last && last <= until) p.expires_at = until
  }
}

/**
 * Each member's last visit in the attendance history, up to the download: a
 * class or appointment they came to. A no-show, a cancel or a seat still only
 * reserved is no visit.
 */
function lastVisitOf(attendance: AttendanceRow[], today: CalendarDate): Map<string, LocalDateTime> {
  const last = new Map<string, LocalDateTime>()
  const stamp = (d: LocalDateTime) => Date.UTC(d.year, d.month - 1, d.day, d.hour, d.minute)
  for (const v of attendance) {
    if (dayNumber(v.date) > dayNumber(today) || /cancel|absent|no[ -]?show|reserved|booked/i.test(v.status)) continue
    const at = { ...v.date, ...v.start, second: 0 }
    const had = last.get(v.clientId)
    if (!had || stamp(at) > stamp(had)) last.set(v.clientId, at)
  }
  return last
}

/**
 * Who keeps an email several members share.
 *
 * The config decides where it names someone. Otherwise the member with the most
 * recent visit keeps it — the one most likely to be the person reading that
 * inbox — by the attendance history, or by Retention Management's last visit
 * for a member it has none for; then the most recently created profile, then
 * the lowest id, so the answer never depends on report order.
 */
function keeperOf(
  email: string,
  group: MemberListRow[],
  named: string | undefined,
  lastVisits: Map<string, LocalDateTime>,
  retention: Map<string, RetentionRow>,
  created: Map<string, LocalDateTime>,
): MemberListRow {
  if (named) {
    const chosen = group.find(m => m.id === named)
    if (!chosen) throw new Error(`sharedEmailKeepers: ${named} does not hold ${email}`)
    return chosen
  }
  const stamp = (d: LocalDateTime | null | undefined) =>
    d ? Date.UTC(d.year, d.month - 1, d.day, d.hour, d.minute, d.second) : -Infinity
  const visited = (id: string) => stamp(lastVisits.get(id) ?? retention.get(id)?.lastVisit)
  return [...group].sort(
    (a, b) => visited(b.id) - visited(a.id) || stamp(created.get(b.id)) - stamp(created.get(a.id)) || a.id.localeCompare(b.id),
  )[0]!
}

/** The preflight report, for a person: what the studio should fix in Mindbody before the final download. */
export function renderPreflight(p: Preflight): string {
  const lines = ['# Preflight', '']
  if (p.workshopMoney.length > 0) {
    lines.push(`## DECIDE FIRST: money against a workshop that does not come across (${p.workshopMoney.length})`, '')
    lines.push('Members paid for these, and nothing of them is imported: no place, and no money in Finance. Decide with the studio whether each should be.', '')
    for (const w of p.workshopMoney) lines.push(`- ${w}`)
    lines.push('')
  }
  if (p.heldNoClasses.length > 0) {
    lines.push(`## DECIDE FIRST: courses, workshops and event tickets still held (${p.heldNoClasses.length})`, '')
    lines.push(
      'Mindbody has no day for these, and they never paid for an ordinary class, so nobody holds them here: as a package they would book any class. ' +
        'Their sales are past purchases, so the money is in Finance in the month it was taken. Give each member their place by hand once the course or workshop is set up.',
      '',
    )
    for (const h of p.heldNoClasses) lines.push(`- ${h}`)
    lines.push('')
  }
  lines.push(`## Members with no email (${p.noEmail.length})`, '')
  lines.push('Imported under a placeholder address nobody receives. Add a real email in Mindbody before the final download, or have an admin set it after launch.', '')
  for (const m of p.noEmail) lines.push(`- ${m.id} ${m.name} → ${m.placeholder}`)
  lines.push('', `## Emails shared by more than one member (${p.sharedEmails.length})`, '')
  lines.push('One member keeps the address (named in `sharedEmailKeepers`, or else the one whose last visit in the attendance history is latest); the others get placeholders.', '')
  for (const s of p.sharedEmails) {
    lines.push(`- ${s.email}: kept by ${s.keeper.id} ${s.keeper.name}`)
    for (const o of s.others) lines.push(`  - ${o.id} ${o.name} → ${o.placeholder}`)
  }
  lines.push('', `## Phones that could not be formatted (${p.badPhones.length})`, '')
  lines.push("Imported with no phone. Each is formatted with the member's Country in the Mailing List (or `defaultCountry`): fix the number or the Country in Mindbody, or have an admin set it after launch.", '')
  for (const b of p.badPhones) lines.push(`- ${b.id} ${b.name}: "${b.phone}" (${b.country})`)
  lines.push('', `## Phones read as another country's (${p.movedPhones.length})`, '')
  lines.push("The member's Country in Mindbody does not fit the number, and only one other country's does. Imported as shown: check any that look wrong.", '')
  for (const m of p.movedPhones) lines.push(`- ${m.id} ${m.name}: "${m.phone}" (${m.country}) → ${m.to} (${m.toCountry})`)
  lines.push('', `## Members imported with a gender (${p.membersWithGender} of ${p.members})`, '')
  lines.push('From Retention Management, which lists only members with a membership. The rest come across with none; an admin or the member can set it after launch.')
  lines.push('', `## Staff with no email: imported by name, with no login (${p.staffWithoutLogin.length})`, '')
  lines.push('They teach, are paid and appear on the timetable; nobody can sign in as them until they have a real email.', '')
  for (const s of p.staffWithoutLogin) lines.push(`- ${s.name} → ${s.placeholder}`)
  lines.push('', `## Still live in Mindbody, and not migrated (${p.notMigrated.length})`, '')
  lines.push('The platform has no package for these. Decide with the studio how each is honoured after launch.', '')
  for (const n of p.notMigrated) {
    lines.push(`- ${n.clientId} ${n.name}: ${n.option} — ${n.left}, until ${n.expires} (${n.reason})`)
  }
  lines.push('', `## Money on account (${p.balances.length})`, '')
  lines.push('The platform keeps no account balance. A negative figure is money the member owes.', '')
  for (const b of p.balances) lines.push(`- ${b.clientId} ${b.name}: ${b.balance}`)
  lines.push('', `## The timetable and bookings (${p.schedule.length})`, '')
  lines.push('Imported as far as it could be; each line is something for a person to look at.', '')
  for (const note of p.schedule) lines.push(`- ${note}`)
  lines.push('', '## Sales by month: Finance against the Sales report', '')
  lines.push(
    'Refunds are not taken off either side. "Left out" is sold in Mindbody and on no package or workshop place here (the lines above say what); "No sale found" is money dated on some other day than its sale\'s; "Other" is Add-Ons, sales in parts, and prices that differ from the sale.',
    '',
  )
  lines.push(...salesTable(p.sales.months), '')
  for (const problem of p.sales.problems) lines.push(`- **WRONG** ${problem}`)
  for (const note of p.sales.notes) lines.push(`- ${note}`)
  lines.push('', `## Autopays still live in Mindbody (${p.autopays.length})`, '')
  lines.push('Mindbody will keep charging these after launch. Stop each in Mindbody, and have the member sign up again on the platform.')
  for (const a of p.autopays) {
    lines.push(
      `- ${a.clientId ?? '(no id)'} ${a.client}${a.email ? ` <${a.email}>` : ''}: ${a.item}, next due ${a.next}` +
        `${a.location ? ` at ${a.location}` : ''} (${a.status}; ${a.runs} run${a.runs === 1 ? '' : 's'} scheduled)`,
    )
  }
  return `${lines.join('\n')}\n`
}

type LiveAutopay = Omit<AutopayRow, 'date'> & { next: string; runs: number }

/**
 * Autopay Detail lists every run due in the next 12 months, so a monthly
 * autopay is twelve rows: one autopay per member and item, at its first run,
 * with how many are scheduled.
 */
function liveAutopays(rows: AutopayRow[]): LiveAutopay[] {
  const byKey = new Map<string, LiveAutopay>()
  for (const { date, ...a } of rows) {
    const key = `${a.clientId ?? a.client}\u0000${a.item}`
    const had = byKey.get(key)
    if (had) had.runs++
    else byKey.set(key, { ...a, next: date, runs: 1 })
  }
  return [...byKey.values()]
}
