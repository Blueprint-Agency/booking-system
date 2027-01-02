/**
 * Bring an archive written by an older schema up to the current one, before
 * `importTenant` writes it. Exports are `SELECT *`, so an archive carries the
 * column names of the day it was taken.
 *
 * Pure, and kept out of `transfer.ts` for the reason `transfer-shape.ts` is:
 * importing that module builds a database pool.
 *
 * Named moves only, like `RETIRED_COLUMNS` beside the importer: a column the
 * archive has and the table lacks for any other reason is still an error.
 */

import { randomUUID } from 'node:crypto'
import { ALL_INSTRUCTOR_PERMISSIONS } from '../../db/enums'
import { DEFAULT_ENTITY_NAME, slugForEntityName } from '../catalog/entity-rules'

type Rows = Record<string, Record<string, unknown>[]>

const ASSIGNED_DAYS = ['annual_leave_days', 'medical_leave_days', 'study_leave_days'] as const

/**
 * Migration 0091: leave belongs to a staff member. `leave_requests` and
 * `leave_pools` renamed `instructor_id` to `staff_user_id` — the same value,
 * since an instructor's key is its staff user id — and the Assigned Days moved
 * from `instructors` onto `staff_users`, where 0089 gave everyone else 14/14/7.
 *
 * `archived.tenantName` is the studio's name as the archive's manifest records
 * it, for a step that names the studio as its migration did.
 */
export function upgradeArchiveRows(rows: Readonly<Rows>, archived: { tenantName?: string } = {}): Rows {
  const out: Rows = { ...rows }

  for (const table of ['leave_requests', 'leave_pools']) {
    const tableRows = rows[table]
    if (!tableRows?.some(r => 'instructor_id' in r)) continue
    out[table] = tableRows.map(({ instructor_id, ...rest }) =>
      instructor_id === undefined ? rest : { ...rest, staff_user_id: instructor_id },
    )
  }

  const instructors = rows.instructors
  if (instructors?.some(r => ASSIGNED_DAYS.some(c => c in r))) {
    const days = new Map<unknown, Record<string, unknown>>()
    out.instructors = instructors.map(row => {
      const kept = { ...row }
      const moved: Record<string, unknown> = {}
      for (const c of ASSIGNED_DAYS) {
        if (c in kept) {
          moved[c] = kept[c]
          delete kept[c]
        }
      }
      days.set(row.staff_user_id, moved)
      return kept
    })
    if (rows.staff_users) {
      out.staff_users = rows.staff_users.map(row => ({ ...row, ...days.get(row.id) }))
    }
  }

  // Migration 0097: Instructor Permissions. Before it every instructor could do
  // all of it, and it gave all of it to those there were. An archive from then
  // is restored the same way, not with what a new Instructor starts with today,
  // which would take PT away from people who had it.
  if (out.instructors?.some(r => !('permissions' in r))) {
    out.instructors = out.instructors.map(r =>
      'permissions' in r ? r : { ...r, permissions: `{${ALL_INSTRUCTOR_PERMISSIONS.join(',')}}` },
    )
  }

  // Migration `instructor_photos_to_staff`: a Profile picture is the staff
  // member's own, on `staff_users`. A staff row with no picture column
  // predates it, and the instructor's photo becomes their picture. The photo
  // stays where it was on `instructors` too, a column nothing reads.
  const photos = new Map((rows.instructors ?? []).flatMap(r => (r.photo_r2_key ? [[r.staff_user_id, r.photo_r2_key]] : [])))
  if (photos.size > 0 && out.staff_users) {
    out.staff_users = out.staff_users.map(row =>
      'photo_r2_key' in row || !photos.has(row.id) ? row : { ...row, photo_r2_key: photos.get(row.id) },
    )
  }

  // Migration 0115: the Legal name became the Business name, and a
  // studio named as 0115 named it: its Legal name, else its display name, else
  // the studio's name as the archive recorded it (`tenants.name`). A Receipt's
  // copy is renamed as it is.
  const settings = rows.tenant_settings
  if (settings?.some(r => 'receipt_legal_name' in r)) {
    const named = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value.trim() : null)
    out.tenant_settings = settings.map(({ receipt_legal_name, ...rest }) => {
      if ('business_name' in rest) return rest
      const business = named(receipt_legal_name) ?? named(rest.display_name) ?? named(archived.tenantName)
      return business ? { ...rest, business_name: business } : rest
    })
  }
  const receipts = rows.receipts
  if (receipts?.some(r => 'seller_legal_name' in r)) {
    out.receipts = receipts.map(({ seller_legal_name, ...rest }) =>
      seller_legal_name === undefined ? rest : { ...rest, seller_business_name: seller_legal_name },
    )
  }

  // Migration 0140: a request's `scheduled_pt_session_id` is a foreign key to
  // `pt_sessions`. Before it, a request could name a session that was no
  // longer there, and the migration cleared those ids; an archive taken before
  // it still holds them, and the key would refuse them. A request is brought
  // to what the migration made of it: no session.
  const requests = rows.pt_requests
  if (requests?.some(r => r.scheduled_pt_session_id != null)) {
    const sessions = new Set((rows.pt_sessions ?? []).map(r => r.id))
    out.pt_requests = requests.map(row =>
      row.scheduled_pt_session_id != null && !sessions.has(row.scheduled_pt_session_id)
        ? { ...row, scheduled_pt_session_id: null }
        : row,
    )
  }

  // Migration 0142: a studio always has an Entity. An archive taken before the
  // table has no `entities` at all, and restoring it would leave a studio with
  // none, which the admin screens and every later "belongs to an Entity" rule
  // take as impossible. It is given the one every studio starts with, as
  // migration 0143 gave one to the studios that existed. Only an archive with
  // no `entities` key: one that has the key carries the studio's own Entities,
  // renamed or archived as it likes, and is restored as it is.
  if (rows.entities === undefined) {
    out.entities = [
      {
        id: randomUUID(),
        name: DEFAULT_ENTITY_NAME,
        slug: slugForEntityName(DEFAULT_ENTITY_NAME),
        position: 0,
        archived_at: null,
      },
    ]
  }

  // Migrations 0144 and 0146: every Class Type and every catalogue package
  // belongs to an Entity. A row with no `entity_id` key in the archive predates
  // the column (taken before it, whether or not the archive has Entities; with
  // none, the Entity above is the one made for it) and goes to the studio's
  // first live Entity by display order, as migrations 0145 and 0147 put the
  // studio's own. Sub-types included, so one equals its parent. A row that has
  // the key is the studio's own choice and is restored as it is, null included.
  const live = (out.entities ?? [])
    .filter(entity => entity.archived_at == null)
    .sort((a, b) => Number(a.position) - Number(b.position))
  const first = live[0]?.id
  if (first !== undefined) {
    for (const table of ['class_types', 'class_packages', 'pt_packages', 'corporate_packages']) {
      const tableRows = rows[table]
      if (!tableRows?.some(r => !('entity_id' in r))) continue
      out[table] = tableRows.map(r => ('entity_id' in r ? r : { ...r, entity_id: first }))
    }
  }

  // Migrations 0150 and 0151: a trial is a tick on its parent package, and a
  // Credit Bundle trial, once stored as kind `trial`, is a `credit_bundle` with
  // `is_trial`. An archive taken before then (with no `is_trial` at all) or
  // between them (with both) is brought to what 0151 made of it.
  for (const table of ['class_packages', 'client_packages']) {
    const tableRows = rows[table]
    if (!tableRows?.some(r => r.kind === 'trial')) continue
    out[table] = tableRows.map(r => (r.kind === 'trial' ? { ...r, kind: 'credit_bundle', is_trial: true } : r))
  }

  return out
}
