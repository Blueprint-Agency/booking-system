import {
  pgTable,
  uuid,
  text,
  integer,
  timestamp,
  date,
  index,
  uniqueIndex,
  unique,
  foreignKey,
  boolean,
} from 'drizzle-orm/pg-core'
import { sql } from 'drizzle-orm'
import { tenantIdColumn } from './tenancy'
import {
  clientStatusEnum,
  clientGenderEnum,
  clientThemeEnum,
  clientFontSizeEnum,
  staffRoleEnum,
  staffStatusEnum,
  invitationStatusEnum,
} from '../enums'

export const clients = pgTable(
  'clients',
  {
    tenantId: tenantIdColumn(),
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    // The member's `client_auth_users` id: this studio's login for them.
    // One person may be a member of two studios, and gets an independent record
    // and an independent login at each.
    authUserId: text('auth_user_id').notNull(),
    email: text('email').notNull(),
    name: text('name').notNull(),
    phone: text('phone').notNull(),
    gender: clientGenderEnum('gender'),
    dob: date('dob'),
    // The member app's General settings, followed on every device they sign
    // in on. Null until the member picks one: the app's default stands.
    theme: clientThemeEnum('theme'),
    fontSize: clientFontSizeEnum('font_size'),
    // The member's own Profile picture: an object key under `t/<tenant>/avatars/`,
    // new for every upload (`services/profile-pictures/pictures.ts`). Null shows
    // initials.
    photoR2Key: text('photo_r2_key'),
    status: clientStatusEnum('status').notNull().default('active'),
    suspendedAt: timestamp('suspended_at', { withTimezone: true }),
    // Soft-delete (admin-only). When set, the row is filtered out of every
    // admin/client read path, and the member's sessions here end so they can't
    // sign in. Restore clears it. Permanent deletion is separate and removes the
    // row (`services/clients/member-delete.ts`).
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    deletedByStaffId: uuid('deleted_by_staff_id'),
    // A **Booking ban**: until this moment the member cannot book for themselves
    // (`services/clients/booking-ban.ts`). A past moment is no ban, so nothing
    // has to clear it when it ends. The reason is staff's: the member app is
    // never sent it, though a member's data export carries the whole row.
    bookingBannedUntil: timestamp('booking_banned_until', { withTimezone: true }),
    bookingBanReason: text('booking_ban_reason'),
    referredByClientId: uuid('referred_by_client_id'),
    referralCreditGrantedAt: timestamp('referral_credit_granted_at', { withTimezone: true }),
    joinedAt: timestamp('joined_at', { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  table => ({
    referredByClientIdFkIdx: index('clients_referred_by_client_id_fk_idx').on(table.referredByClientId),
    tenantAuthUserUnique: unique('clients_tenant_auth_user_unique').on(
      table.tenantId,
      table.authUserId,
    ),
    tenantEmailUnique: unique('clients_tenant_email_unique').on(table.tenantId, table.email),
    statusIdx: index('clients_status_idx').on(table.tenantId, table.status),
    referrerIdx: index('clients_referrer_idx').on(table.tenantId, table.referredByClientId),
    nameIdx: index('clients_name_lower_idx').on(table.tenantId, sql`lower(${table.name})`),
    deletedIdx: index('clients_deleted_idx').on(table.tenantId, table.deletedAt),
    referrerFk: foreignKey({
      columns: [table.referredByClientId],
      foreignColumns: [table.id],
      name: 'clients_referrer_fk',
    }).onDelete('set null'),
  }),
)

/**
 * A member's Billing details: a name (their own, or a company's) and a
 * postal address, which a Purchase bills to. At most three per member per
 * studio, a cap the service holds under a lock on the member's row; at most
 * one of them the default, which the partial unique index holds.
 *
 * Deleting one is a hard delete: a Purchase and its Receipt carry their own
 * copy of the set they were billed to, never a reference to this row.
 */
export const clientBillingDetails = pgTable(
  'client_billing_details',
  {
    tenantId: tenantIdColumn(),
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    clientId: uuid('client_id')
      .notNull()
      .references(() => clients.id, { onDelete: 'restrict' }),
    name: text('name').notNull(),
    line1: text('line1').notNull(),
    line2: text('line2'),
    city: text('city').notNull(),
    state: text('state'),
    postcode: text('postcode').notNull(),
    // ISO 3166-1 alpha-2.
    country: text('country').notNull().default('SG'),
    isDefault: boolean('is_default').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  table => ({
    clientIdFkIdx: index('client_billing_details_client_id_fk_idx').on(table.clientId),
    clientIdx: index('client_billing_details_client_idx').on(table.tenantId, table.clientId, table.createdAt),
    oneDefault: uniqueIndex('client_billing_details_one_default')
      .on(table.tenantId, table.clientId)
      .where(sql`${table.isDefault}`),
  }),
)

export const staffUsers = pgTable(
  'staff_users',
  {
    tenantId: tenantIdColumn(),
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    // The `staff_auth_users` id: this studio's login for them. Written by
    // the invitation or seed that made the row, so a pending row has one too. The
    // same person may be an instructor at one studio and an admin at another,
    // with a login at each.
    authUserId: text('auth_user_id').notNull(),
    email: text('email').notNull(),
    name: text('name').notNull(),
    firstName: text('first_name'),
    lastName: text('last_name'),
    phone: text('phone'),
    address: text('address'),
    gender: clientGenderEnum('gender'),
    bio: text('bio'),
    // Their own Profile picture, as on `clients`: admins and instructors alike,
    // set by nobody but them.
    photoR2Key: text('photo_r2_key'),
    languages: text('languages').array().notNull().default(sql`'{}'`),
    role: staffRoleEnum('role').notNull(),
    status: staffStatusEnum('status').notNull().default('pending'),
    // Assigned Days: this staff member's yearly leave figures. Not a balance —
    // the input to a Leave Year's Pool. 14/14/7 unless an admin says otherwise.
    // On the staff row, not `instructors`, because admins take leave too and a
    // role change must not move anyone's days (be/docs/adr/0009).
    annualLeaveDays: integer('annual_leave_days').notNull().default(14),
    medicalLeaveDays: integer('medical_leave_days').notNull().default(14),
    studyLeaveDays: integer('study_leave_days').notNull().default(7),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    archivedByStaffId: uuid('archived_by_staff_id'),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    invitedAt: timestamp('invited_at', { withTimezone: true }),
    acceptedAt: timestamp('accepted_at', { withTimezone: true }),
    // The day they joined the studio, when an admin has said; null reads as the
    // day they accepted their invitation. Display only: what an account may do
    // is `acceptedAt`'s and `status`'s.
    joinedOn: date('joined_on'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  table => ({
    archivedByStaffIdFkIdx: index('staff_users_archived_by_staff_id_fk_idx').on(table.archivedByStaffId),
    tenantAuthUserUnique: unique('staff_users_tenant_auth_user_unique').on(
      table.tenantId,
      table.authUserId,
    ),
    tenantEmailUnique: unique('staff_users_tenant_email_unique').on(table.tenantId, table.email),
    roleStatusIdx: index('staff_role_status_idx').on(table.tenantId, table.role, table.status),
    deletedIdx: index('staff_users_deleted_idx').on(table.tenantId, table.deletedAt),
    archiverFk: foreignKey({
      columns: [table.archivedByStaffId],
      foreignColumns: [table.id],
      name: 'staff_archiver_fk',
    }).onDelete('restrict'),
  }),
)

export const staffInvitations = pgTable(
  'staff_invitations',
  {
    tenantId: tenantIdColumn(),
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    email: text('email').notNull(),
    // Copied onto the resulting staff_users row on accept (§4a).
    role: staffRoleEnum('role').notNull(),
    // Unique per Tenant — see `tokenUnique` below.
    token: text('token').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    status: invitationStatusEnum('status').notNull().default('pending'),
    // Null for a studio's first admin, invited from the super portal: the studio
    // has no staff yet to have done the inviting, and the mail is signed by the
    // studio itself (`inviterNameFor`).
    invitedByStaffId: uuid('invited_by_staff_id').references(() => staffUsers.id, { onDelete: 'restrict' }),
    staffUserId: uuid('staff_user_id').references(() => staffUsers.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    acceptedAt: timestamp('accepted_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
  },
  table => ({
    invitedByStaffIdFkIdx: index('staff_invitations_invited_by_staff_id_fk_idx').on(table.invitedByStaffId),
    staffUserIdFkIdx: index('staff_invitations_staff_user_id_fk_idx').on(table.staffUserId),
    emailStatusIdx: index('staff_invitations_email_status_idx').on(table.tenantId, table.email, table.status),
    inviterIdx: index('staff_invitations_inviter_idx').on(table.tenantId, table.invitedByStaffId),
    // An invitation token is looked up inside the Tenant it was issued for, so
    // its namespace is that Tenant's. Platform-wide it was one more reason a
    // studio's archive could not be restored beside the studio it came from.
    tokenUnique: uniqueIndex('staff_invitations_token_unique').on(table.tenantId, table.token),
  }),
)
