import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { and, eq } from 'drizzle-orm'
import {
  integrationTestsEnabled,
  SKIP_REASON,
  startTestApp,
  type TestApp,
} from './harness'

/**
 * A studio admin manages every staff member, other admins included.
 * Each test runs in a studio of its own, provisioned with no
 * staff, so "how many admins does this studio have" is the test's to state and
 * not whatever another suite left in the shared fixtures.
 */
describe('admins manage staff', { skip: integrationTestsEnabled ? false : SKIP_REASON }, () => {
  let harness!: TestApp
  let schema!: typeof import('../db/schema')
  let provision!: typeof import('../services/tenants/provision')
  let withTenant!: typeof import('../db')['withTenant']
  let staffService!: typeof import('../services/auth/staff-archive')

  const run = Date.now().toString(36)
  let studios = 0

  type Studio = { id: string; slug: string }
  type Role = 'admin' | 'instructor'
  type StaffFixture = { headers: Record<string, string>; id: string; authUserId: string; email: string }

  before(async () => {
    harness = await startTestApp()
    schema = await import('../db/schema')
    provision = await import('../services/tenants/provision')
    ;({ withTenant } = await import('../db'))
    staffService = await import('../services/auth/staff-archive')
  })

  after(async () => {
    await harness?.close()
  })

  const send = (path: string, init: { body?: unknown; headers: Record<string, string>; method?: string }) =>
    harness.app.request(path, {
      method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
      headers: { ...(init.body === undefined ? {} : { 'Content-Type': 'application/json' }), ...init.headers },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    })

  const expectStatus = async (res: Response, status: number, error?: string) => {
    const body = await res.text()
    assert.equal(res.status, status, body)
    const parsed = body ? (JSON.parse(body) as Record<string, unknown>) : {}
    if (error) assert.equal(parsed.error, error, body)
    return parsed
  }

  /** A studio of its own, created the way the super portal does. Its first
   *  admin is only invited — pending, not active — so it counts for nothing
   *  and every active staff member is one the test adds. */
  const freshStudio = async (): Promise<Studio> => {
    const slug = `staff-mgmt-${run}-${++studios}`
    const { tenant } = await provision.provisionTenant({ slug, name: 'Staff Management Studio', adminEmail: `owner@${slug}.test` })
    return { id: tenant.id, slug }
  }

  /** An active staff member of `studio` with `role`, signed in on its portal. */
  const staffAt = async (studio: Studio, name: string, role: Role): Promise<StaffFixture> => {
    const email = `${name}@${studio.slug}.test`
    const headers = await harness.signInAs('staff', email, studio)
    const [user] = await harness.db.select().from(schema.staffAuthUsers).where(eq(schema.staffAuthUsers.email, email))
    const [row] = await harness.db
      .insert(schema.staffUsers)
      .values({ tenantId: studio.id, email, name, role, status: 'active', authUserId: user!.id })
      .returning()
    return { headers, id: row!.id, authUserId: user!.id, email }
  }

  const staffRow = async (studio: Studio, id: string) => {
    const [row] = await harness.db
      .select()
      .from(schema.staffUsers)
      .where(and(eq(schema.staffUsers.tenantId, studio.id), eq(schema.staffUsers.id, id)))
    return row!
  }

  const staffPath = (id = '') => `/api/v1/portal/admin/staff${id ? `/${id}` : ''}`

  test('an admin invites an admin, and revokes and resends invitations', async () => {
    const studio = await freshStudio()
    const admin = await staffAt(studio, 'admin', 'admin')

    const invited = await expectStatus(
      await send(`${staffPath()}/invite`, { body: { email: `new-admin@${studio.slug}.test`, role: 'admin' }, headers: admin.headers }),
      201,
    )
    assert.equal(invited.role, 'admin')

    await expectStatus(
      await send(`${staffPath()}/invitations/${invited.id}/resend`, { body: {}, headers: admin.headers }),
      200,
    )
    const revoked = await expectStatus(
      await send(`${staffPath()}/invitations/${invited.id}/revoke`, { body: {}, headers: admin.headers }),
      200,
    )
    assert.equal(revoked.status, 'revoked')
  })

  test('an admin archives, unarchives, demotes, signs out and deletes another admin', async () => {
    const studio = await freshStudio()
    const admin = await staffAt(studio, 'admin', 'admin')
    const peer = await staffAt(studio, 'peer', 'admin')

    const signedOut = await expectStatus(
      await send(`${staffPath(peer.id)}/sessions/revoke`, { body: {}, headers: admin.headers }),
      200,
    )
    assert.equal(signedOut.revoked, 1)
    await expectStatus(await send(staffPath(), { headers: peer.headers }), 401)

    const demoted = await expectStatus(
      await send(staffPath(peer.id), { method: 'PATCH', body: { role: 'instructor' }, headers: admin.headers }),
      200,
    )
    assert.equal(demoted.role, 'instructor')
    await expectStatus(
      await send(staffPath(peer.id), { method: 'PATCH', body: { role: 'admin' }, headers: admin.headers }),
      200,
    )

    const archived = await expectStatus(await send(`${staffPath(peer.id)}/archive`, { body: {}, headers: admin.headers }), 200)
    assert.equal(archived.status, 'archived')
    const unarchived = await expectStatus(
      await send(`${staffPath(peer.id)}/unarchive`, { body: {}, headers: admin.headers }),
      200,
    )
    assert.equal(unarchived.status, 'active')

    await expectStatus(await send(`${staffPath(peer.id)}/archive`, { body: {}, headers: admin.headers }), 200)
    await expectStatus(await send(staffPath(peer.id), { method: 'DELETE', headers: admin.headers }), 204)
    assert.ok((await staffRow(studio, peer.id)).deletedAt, 'the peer is soft-deleted')
  })

  test('STF-65 the staff list carries archived admins and instructors only when asked, and never deleted ones', async () => {
    const studio = await freshStudio()
    const admin = await staffAt(studio, 'admin', 'admin')
    const peer = await staffAt(studio, 'peer', 'admin')
    const teacher = await staffAt(studio, 'teacher', 'instructor')
    const statuses = async (query = '') => {
      const { staff } = (await expectStatus(await send(`${staffPath()}${query}`, { headers: admin.headers }), 200)) as {
        staff: Array<{ id: string; status: string; archived_at: string | null }>
      }
      return new Map(staff.map(s => [s.id, s]))
    }

    for (const who of [peer, teacher]) {
      await expectStatus(await send(`${staffPath(who.id)}/archive`, { body: {}, headers: admin.headers }), 200)
    }

    const everyone = await statuses('?include_archived=true')
    for (const who of [peer, teacher]) {
      assert.equal(everyone.get(who.id)?.status, 'archived')
      assert.ok(everyone.get(who.id)?.archived_at)
    }
    assert.equal(everyone.get(admin.id)?.status, 'active')

    const current = await statuses()
    assert.ok(current.has(admin.id))
    assert.ok(!current.has(peer.id) && !current.has(teacher.id), 'left out unless asked for')

    await expectStatus(await send(staffPath(peer.id), { method: 'DELETE', headers: admin.headers }), 204)
    const afterDelete = await statuses('?include_archived=true')
    assert.ok(!afterDelete.has(peer.id), 'a deleted person is not listed')
    assert.ok(afterDelete.has(teacher.id))
  })

  test('STF-13, STF-14 an admin still cannot change their own role or archive themselves', async () => {
    const studio = await freshStudio()
    const admin = await staffAt(studio, 'admin', 'admin')
    await staffAt(studio, 'peer', 'admin')

    await expectStatus(
      await send(staffPath(admin.id), { method: 'PATCH', body: { role: 'instructor' }, headers: admin.headers }),
      403,
      'self_role_edit_forbidden',
    )
    await expectStatus(
      await send(`${staffPath(admin.id)}/archive`, { body: {}, headers: admin.headers }),
      403,
      'self_archive_forbidden',
    )
    assert.equal((await staffRow(studio, admin.id)).role, 'admin')
    assert.equal((await staffRow(studio, admin.id)).status, 'active')
  })

  test('STF-18, STF-21 an instructor gets 403 on every staff-management action', async () => {
    const studio = await freshStudio()
    const admin = await staffAt(studio, 'admin', 'admin')
    const instructor = await staffAt(studio, 'instructor', 'instructor')
    const invited = await expectStatus(
      await send(`${staffPath()}/invite`, { body: { email: `pending@${studio.slug}.test`, role: 'instructor' }, headers: admin.headers }),
      201,
    )

    const attempts: Array<[string, { method?: string; body?: unknown }]> = [
      [staffPath(), {}],
      [`${staffPath()}/invite`, { body: { email: `nope@${studio.slug}.test`, role: 'admin' } }],
      [`${staffPath()}/invitations/${invited.id}/revoke`, { body: {} }],
      [`${staffPath()}/invitations/${invited.id}/resend`, { body: {} }],
      [staffPath(admin.id), { method: 'PATCH', body: { role: 'instructor' } }],
      [`${staffPath(admin.id)}/archive`, { body: {} }],
      [`${staffPath(admin.id)}/unarchive`, { body: {} }],
      [`${staffPath(admin.id)}/sessions`, {}],
      [`${staffPath(admin.id)}/sessions/revoke`, { body: {} }],
      [`${staffPath(admin.id)}/resend-invitation`, { body: {} }],
      [staffPath(admin.id), { method: 'DELETE' }],
    ]
    for (const [path, init] of attempts) {
      const res = await send(path, { ...init, headers: instructor.headers })
      assert.equal(res.status, 403, `${init.method ?? (init.body === undefined ? 'GET' : 'POST')} ${path}: ${await res.text()}`)
    }
    assert.equal((await staffRow(studio, admin.id)).status, 'active')
  })

  test('STF-72 an admin sets, changes and clears the day anyone joined, their own included; an impossible or future day is refused in words, an instructor cannot, and the day they accepted is left alone', async () => {
    const studio = await freshStudio()
    const admin = await staffAt(studio, 'admin', 'admin')
    const instructor = await staffAt(studio, 'instructor', 'instructor')
    const accepted = new Date('2026-02-03T04:05:06.000Z')
    await harness.db.update(schema.staffUsers).set({ acceptedAt: accepted }).where(eq(schema.staffUsers.id, instructor.id))
    const patch = (id: string, joined_on: unknown, by = admin) =>
      send(staffPath(id), { method: 'PATCH', body: { joined_on }, headers: by.headers })
    const listed = async (id: string) => {
      const { staff } = await expectStatus(await send(staffPath(), { headers: admin.headers }), 200)
      return (staff as { id: string; joined_on: string | null; accepted_at: string | null }[]).find(s => s.id === id)!
    }
    assert.equal((await listed(instructor.id)).joined_on, null)

    for (const who of [instructor, admin]) {
      assert.equal((await expectStatus(await patch(who.id, '2019-06-01'), 200)).joined_on, '2019-06-01')
      assert.equal((await expectStatus(await patch(who.id, '2020-02-29'), 200)).joined_on, '2020-02-29')
      assert.equal((await listed(who.id)).joined_on, '2020-02-29')
    }
    // An edit of something else leaves it.
    await expectStatus(await send(staffPath(instructor.id), { method: 'PATCH', body: { phone: '+6581234567' }, headers: admin.headers }), 200)
    assert.equal((await listed(instructor.id)).joined_on, '2020-02-29')

    const tomorrow = new Date(Date.now() + 2 * 24 * HOUR).toISOString().slice(0, 10)
    for (const [value, says] of [
      ['2026-02-30', /The Joined date must be a date/],
      ['last June', /The Joined date must be a date/],
      [tomorrow, /can’t be in the future/],
    ] as const) {
      const refused = await expectStatus(await patch(instructor.id, value), 400, 'invalid_request')
      assert.match(String(refused.message), says)
    }
    await expectStatus(await patch(instructor.id, '2018-01-01', instructor), 403)
    assert.equal((await listed(instructor.id)).joined_on, '2020-02-29', 'a refusal changes nothing')

    await expectStatus(await patch(instructor.id, null), 200)
    const after = await listed(instructor.id)
    assert.deepEqual([after.joined_on, after.accepted_at], [null, accepted.toISOString()])
  })

  // The guard, at the service. Over HTTP the actor is always an active admin
  // who cannot target themselves, so a lone admin is never reachable by one
  // request — only by two that race, which is the last test.
  test('the last active admin cannot be archived until a second admin is promoted', async () => {
    const studio = await freshStudio()
    const onlyAdmin = await staffAt(studio, 'only-admin', 'admin')
    const instructor = await staffAt(studio, 'instructor', 'instructor')
    const inStudio = <T>(fn: () => Promise<T>) => withTenant(studio.id, fn)

    await assert.rejects(
      inStudio(() => staffService.archiveStaff({ tenantId: studio.id, targetStaffId: onlyAdmin.id, actorStaffId: instructor.id })),
      (err: { code?: string; details?: { message?: string } }) => {
        assert.equal(err.code, 'cannot_archive_last_admin')
        assert.match(err.details?.message ?? '', /promote/i)
        return true
      },
    )
    assert.equal((await staffRow(studio, onlyAdmin.id)).status, 'active')

    // A second admin, then the same archive goes through.
    await inStudio(() =>
      staffService.updateStaffProfile({
        tenantId: studio.id,
        targetStaffId: instructor.id,
        actorStaffId: onlyAdmin.id,
        patch: { role: 'admin' },
      }),
    )
    const archived = await inStudio(() =>
      staffService.archiveStaff({ tenantId: studio.id, targetStaffId: onlyAdmin.id, actorStaffId: instructor.id }),
    )
    assert.equal(archived.status, 'archived')
  })

  test('demoting the last active admin is refused with the last-admin error, then allowed once there are two', async () => {
    const studio = await freshStudio()
    const onlyAdmin = await staffAt(studio, 'only-admin', 'admin')
    const archivedAdmin = await staffAt(studio, 'archived-admin', 'admin')
    const inStudio = <T>(fn: () => Promise<T>) => withTenant(studio.id, fn)
    await harness.db
      .update(schema.staffUsers)
      .set({ status: 'archived', archivedAt: new Date() })
      .where(eq(schema.staffUsers.id, archivedAdmin.id))

    // The actor is an archived admin: it passes the rank rule but does not
    // count, so the studio has exactly one active admin.
    const demote = () =>
      inStudio(() =>
        staffService.updateStaffProfile({
          tenantId: studio.id,
          targetStaffId: onlyAdmin.id,
          actorStaffId: archivedAdmin.id,
          patch: { role: 'instructor' },
        }),
      )
    await assert.rejects(demote(), (err: { code?: string }) => {
      assert.equal(err.code, 'cannot_demote_last_admin')
      return true
    })
    assert.equal((await staffRow(studio, onlyAdmin.id)).role, 'admin')

    await harness.db
      .update(schema.staffUsers)
      .set({ status: 'active', archivedAt: null })
      .where(eq(schema.staffUsers.id, archivedAdmin.id))
    assert.equal((await demote()).role, 'instructor')
  })

  test('STF-16 two admins archiving each other at once cannot leave the studio with none', async () => {
    const studio = await freshStudio()
    const a = await staffAt(studio, 'a', 'admin')
    const b = await staffAt(studio, 'b', 'admin')
    const archive = (target: StaffFixture, actor: StaffFixture) =>
      withTenant(studio.id, () =>
        staffService.archiveStaff({ tenantId: studio.id, targetStaffId: target.id, actorStaffId: actor.id }),
      )

    const results = await Promise.allSettled([archive(a, b), archive(b, a)])
    assert.equal(results.filter(r => r.status === 'fulfilled').length, 1, JSON.stringify(results))
    const [refused] = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected')
    assert.equal(refused!.reason.code, 'cannot_archive_last_admin')

    const active = [await staffRow(studio, a.id), await staffRow(studio, b.id)].filter(r => r.status === 'active')
    assert.equal(active.length, 1)
  })

  /* ── What an Instructor still has to teach ─────────────────────────── */

  const HOUR = 3_600_000
  const inHours = (h: number) => new Date(Date.now() + h * HOUR)

  /** Premises and a catalogue to schedule at, in a studio provisioned bare. */
  const premises = async (studio: Studio) => {
    const db = harness.db
    const [location] = await db.insert(schema.locations).values({ tenantId: studio.id, name: 'Hall' }).returning()
    const [room] = await db.insert(schema.rooms).values({ tenantId: studio.id, locationId: location!.id, name: 'Room', capacity: 9 }).returning()
    const [classType] = await db.insert(schema.classTypes).values({ tenantId: studio.id, name: 'Flow basics' }).returning()
    return { locationId: location!.id, roomId: room!.id, classTypeId: classType!.id }
  }
  type Premises = Awaited<ReturnType<typeof premises>>

  const instructorAt = async (studio: Studio, name: string) => {
    const row = await staffAt(studio, name, 'instructor')
    await harness.db.insert(schema.instructors).values({ tenantId: studio.id, staffUserId: row.id })
    return row
  }

  /** One of each kind of session led by `main`, at `at`, with `supporting` on it too; each as [kind, id]. */
  const oneOfEach = async (
    studio: Studio,
    p: Premises,
    admin: StaffFixture,
    main: string,
    supporting: string,
    at: Date,
    /** Hours between one and the next, for a test that edits them and must not meet a clash. */
    apart = 0,
  ) => {
    const { db } = harness
    const slot = (n: number) => {
      const startsAt = new Date(at.getTime() + n * apart * HOUR)
      return { startsAt, endsAt: new Date(startsAt.getTime() + HOUR) }
    }
    const place = { tenantId: studio.id, locationId: p.locationId }
    const [cls] = await db
      .insert(schema.classes)
      .values({ ...place, ...slot(0), roomId: p.roomId, classTypeId: p.classTypeId, mainInstructorId: main, capacityOnline: 5, creditCost: 1, createdByStaffId: admin.id })
      .returning()
    const [pt] = await db
      .insert(schema.ptSessions)
      .values({ ...place, ...slot(1), roomId: p.roomId, instructorId: main, sessionType: '1on1', capacityOnline: 1, scheduledAt: new Date(), scheduledByStaffId: admin.id })
      .returning()
    const [workshop] = await db.insert(schema.workshops).values({ ...place, name: 'Weekend', createdByStaffId: admin.id }).returning()
    await db.insert(schema.workshopDays).values({ tenantId: studio.id, workshopId: workshop!.id, ord: 1, roomId: p.roomId, ...slot(2), basePriceSgd: '0.00', capacityOnline: 5 })
    const [pkg] = await db.insert(schema.corporatePackages).values({ tenantId: studio.id, name: 'Team', priceSgd: '1.00', createdByStaffId: admin.id }).returning()
    const [corp] = await db
      .insert(schema.corporateSessions)
      .values({ tenantId: studio.id, ...slot(3), corporatePackageId: pkg!.id, clientName: 'Acme team', mainInstructorId: main, locationText: 'Off-site', createdByStaffId: admin.id })
      .returning()
    await db.insert(schema.workshopInstructors).values([
      { tenantId: studio.id, workshopId: workshop!.id, instructorId: main, role: 'main' },
      { tenantId: studio.id, workshopId: workshop!.id, instructorId: supporting, role: 'supporting' },
    ])
    await db.insert(schema.classSupportingInstructors).values({ tenantId: studio.id, classId: cls!.id, instructorId: supporting })
    await db.insert(schema.ptSessionSupportingInstructors).values({ tenantId: studio.id, ptSessionId: pt!.id, instructorId: supporting })
    await db.insert(schema.corporateSessionSupportingInstructors).values({ tenantId: studio.id, corporateSessionId: corp!.id, instructorId: supporting })
    return { class: cls!.id, pt_session: pt!.id, workshop: workshop!.id, corporate_session: corp!.id }
  }

  test('STF-12 an instructor who still has a class, private session, workshop or corporate session to come or under way, leading or supporting, cannot be archived, and the refusal lists each; with none left they can', async () => {
    const studio = await freshStudio()
    const admin = await staffAt(studio, 'admin', 'admin')
    const p = await premises(studio)
    const lead = await instructorAt(studio, 'lead')
    const second = await instructorAt(studio, 'second')
    const archive = (who: StaffFixture) => send(`${staffPath(who.id)}/archive`, { body: {}, headers: admin.headers })

    await oneOfEach(studio, p, admin, lead.id, second.id, inHours(-50)) // held
    const upcoming = await oneOfEach(studio, p, admin, lead.id, second.id, inHours(50))
    const running = await oneOfEach(studio, p, admin, lead.id, second.id, inHours(-0.5))

    for (const who of [lead, second]) {
      const refused = await expectStatus(await archive(who), 409, 'staff_still_assigned')
      const listed = refused.sessions as { kind: string; id: string; title: string; starts_at: string }[]
      assert.deepEqual(
        listed.map(s => `${s.kind}:${s.id}`).sort(),
        [running, upcoming].flatMap(s => Object.entries(s).map(([kind, id]) => `${kind}:${id}`)).sort(),
      )
      assert.ok(Date.parse(listed[0]!.starts_at) < Date.now(), 'soonest first')
      assert.ok(listed.every(s => s.title))
      assert.match(String(refused.message), /8/)
      assert.equal((await staffRow(studio, who.id)).status, 'active')
      await expectStatus(await send('/api/v1/portal/instructor/schedule', { headers: who.headers }), 200)
    }

    // Cancelled or handed over, none of it holds them.
    for (const s of [upcoming, running]) {
      await harness.db.update(schema.classes).set({ lifecycle: 'cancelled' }).where(eq(schema.classes.id, s.class))
      await harness.db.update(schema.ptSessions).set({ lifecycle: 'cancelled' }).where(eq(schema.ptSessions.id, s.pt_session))
      await harness.db.update(schema.workshops).set({ lifecycle: 'cancelled' }).where(eq(schema.workshops.id, s.workshop))
      await harness.db.update(schema.corporateSessions).set({ lifecycle: 'cancelled' }).where(eq(schema.corporateSessions.id, s.corporate_session))
    }
    assert.equal((await expectStatus(await archive(lead), 200)).status, 'archived')
  })

  test('STF-64 an archived instructor cannot be put on a new session or an existing one, while an edit of a session they are already on still saves', async () => {
    const studio = await freshStudio()
    const admin = await staffAt(studio, 'admin', 'admin')
    const p = await premises(studio)
    const gone = await instructorAt(studio, 'gone')
    const here = await instructorAt(studio, 'here')
    const theirs = await oneOfEach(studio, p, admin, gone.id, here.id, inHours(50), 2)
    const other = await oneOfEach(studio, p, admin, here.id, (await instructorAt(studio, 'third')).id, inHours(60), 2)
    // As a studio may already hold one: archived before archiving looked.
    await harness.db.update(schema.staffUsers).set({ status: 'archived', archivedAt: new Date() }).where(eq(schema.staffUsers.id, gone.id))
    const patch = (path: string, body: unknown) => send(`/api/v1/portal/admin/${path}`, { method: 'PATCH', body, headers: admin.headers })
    const time = { starts_at: inHours(80).toISOString(), ends_at: inHours(81).toISOString() }

    await expectStatus(
      await send('/api/v1/portal/admin/schedule/classes', {
        body: { class_type_id: p.classTypeId, main_instructor_id: gone.id, location_id: p.locationId, room_id: p.roomId, ...time, capacity_online: 5, credit_cost: 1 },
        headers: admin.headers,
      }),
      400,
      'invalid_instructor_id',
    )
    await expectStatus(await patch(`schedule/classes/${other.class}`, { main_instructor_id: gone.id }), 400, 'invalid_instructor_id')
    await expectStatus(
      await patch(`pt-sessions/sessions/${other.pt_session}`, { supporting_instructors: [{ instructor_id: gone.id }] }),
      400,
      'invalid_instructor_id',
    )
    await expectStatus(await patch(`workshops/${other.workshop}`, { main_instructor_id: gone.id }), 400, 'invalid_instructor_id')

    // The portal re-sends who is on it with every save.
    await expectStatus(
      await patch(`schedule/classes/${theirs.class}`, { main_instructor_id: gone.id, instructor_pay_sgd: 30, capacity_online: 6 }),
      200,
    )
    await expectStatus(await patch(`pt-sessions/sessions/${theirs.pt_session}`, { instructor_id: gone.id, instructor_pay_sgd: 40 }), 200)
    await expectStatus(await patch(`workshops/${theirs.workshop}`, { name: 'Renamed', main_instructor_id: gone.id }), 200)
    // And a one-off pay line for someone who has left is not an assignment.
    await expectStatus(
      await send('/api/v1/portal/admin/finance/manual', {
        body: { instructor_id: gone.id, amount_sgd: 20, label: 'Last pay' },
        headers: admin.headers,
      }),
      201,
    )
  })
})
