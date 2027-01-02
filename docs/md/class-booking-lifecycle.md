# Class Booking Lifecycle — Completion Spec

Status: **implemented (2026-06-07)** — steps 1–6 + 8 of the build order landed on
`feat/pt-typed-credits-package-active`. Scope: **classes only** (credit + unlimited). PT and
workshops are referenced where they share policy but are not the subject here.

## Implementation status

| Item | Status | File |
|---|---|---|
| Cancellation policy engine (G5) | ✅ done | `services/policy/evaluate-cancellation.ts` |
| Client self-cancel + admin force-cancel (G2, G3) | ✅ done | `services/bookings/cancel.ts`, routes `client/bookings.ts` `DELETE /:id`, `admin/bookings.ts` `/:id/cancel` |
| No-show (G9) | ✅ done | `services/bookings/no-show.ts`, `admin/bookings.ts` `/:id/no-show` |
| Admin cancel-class bulk refund (G6, G10) | ✅ done | `services/bookings/cancel-class.ts`, `admin/schedule.ts` `/classes/:id/cancel` |
| Attendee roster (G4) | ✅ done | `services/schedule/detail.ts` (`attendees`), exposed in `admin/schedule.ts` |
| Booking-time expiry validation (G1) | ✅ done | `services/bookings/book.ts` |
| Credit-movement ledger on refund (G8) | ✅ done | writes `manual_adjustments` rows in cancel paths |
| Inbox notifications (§13) | ✖ not being built (#237) | class and booking cancels write no inbox rows; the admin Inbox routes and `services/inbox.ts` are gone, and so is the `inbox_items` table (#508) |
| Waitlist seat-free hook / promotion (G7) | ✅ done | `services/waitlist/promote.ts`, called from `services/bookings/cancel.ts` (`spec-waitlist.md` §5) and from a class edit that raises its online seats (§7) |
| Admin bookings list/detail (G9 partial) | ✖ not being built | the Admin has no bookings list: a member's bookings are on Customer detail and a class's roster on its session page; `admin/bookings.ts` holds the cancel and no-show routes only |

No DB migration was required — `cancellations`, `manual_adjustments`,
`classes.cancelled_*`, and the `refund_outcome`/`checkin_state` enum values already existed.

Locked decisions (see §5): **D1** refund returns to the original package (safe given G1 —
a client always cancels before class start ≤ package expiry); **D2** all client
cancellations count toward the shared cap uniformly (incl. unlimited); **D3** cancel is
always allowed and forfeits past the window.

Verified with `npx tsc --noEmit` in `be/` (no test infra per project convention).

Sources of truth: `be-client.md §4`, `be-portal.md`, `admin-restructure.md §4/§10/§13`,
`backend-architecture.md §5/§8`, `spec-pre-launch-batch.md §1–§3` (Location filter,
Activation, `use_credits`). This doc records the current implementation, the gaps,
and the build order to complete the lifecycle.

---

## 1. Lifecycle map (current state)

| Stage | Status | Location |
|---|---|---|
| Admin creates class | ✅ done | `routes/portal/class-create.ts` → `services/schedule/classes.ts:createClass` |
| Client books class | ✅ done | `routes/client/bookings.ts` → `services/bookings/book.ts` |
| Admin views class detail | 🟡 count only, no roster | `services/schedule/detail.ts:getClassDetail` |
| Client cancels booking | ❌ 501 stub | `routes/client/bookings.ts:24`, `services/bookings/cancel.ts` |
| Cancellation policy eval | ❌ mock (always forfeit) | `services/policy/evaluate-cancellation.ts` |
| Admin cancels class (bulk refund) | ❌ 501 stub | `routes/portal/admin/schedule.ts` `/classes/:id/cancel` |
| Admin bookings list / force-cancel / no-show | ✖ no list is planned; cancel and no-show are built | `routes/portal/admin/bookings.ts` |
| Refund outcome decision | ✅ pure fn done | `services/bookings/refund-outcome.ts:decideOutcome` |

### What already works

`book.ts` is correct and race-safe:
1. Locks the `classes` row `FOR UPDATE`; rejects non-active, and already-started for a member.
   Staff may add a member once the class has started or ended, however long ago (BKG-53): the
   package must have been valid when the class started (one expired since may pay, after any still in
   use; a Dormant one starts its clock today: BKG-58), no email goes out, and the member is not checked in by it.
2. Rejects double-book (one `confirmed` booking per client per class), and an overlapping
   booking — see §Overlapping bookings below.
3. Capacity check against `capacity_online` only.
4. Server-side package selection, via `services/packages/selection` (see §1a below):
   candidate Unlimited Plans are filtered to the class's Location, Activated preferred over
   Dormant, soonest-expiring first → debit 0; no covering plan and no `use_credits: true` →
   `409 location_not_covered`; else **soonest-expiring `credit_bundle`/`trial` with
   `remaining >= credit_cost` → debit `credit_cost`**; else `409 insufficient_credits`.
5. If the chosen package is a Dormant Unlimited Plan, stamps Activation on it (§1a).
6. Inserts `bookings` row with `state='confirmed'`, `creditsOrSessionsUsed`, `qrToken`, `code`.

Schema is already refund-ready: `bookings.clientPackageId` (which package paid),
`bookings.creditsOrSessionsUsed` (how much to return), `cancellations`
(`source`, `wasWithinWindow`, `wasWithinCap`, `refundFired`), and singleton `global_policy`
(`classWindowHours=2`, `ptWindowHours=24`, `cancelCapCount=3`, `cancelCapCycleDays=30`).

### 1a. Home Location, Activation and the `use_credits` escape (landed later, `spec-pre-launch-batch.md` §1–§3)

> **Superseded in part by `be/docs/adr/0010-several-packages-run-per-family.md` (2026-09-27).** The `use_credits` escape is gone, and so is the ordering below: several class packages may run at once, and selection classifies every live class package (Eligible, or `location_not_covered` / `plan_expires_before_class` / `insufficient_credits`) and then takes the package the member named (`client_package_id`) if Eligible, else the **Default payer** — running soonest-ending first, then Dormant with Unlimited Plans before credits. A plan that does not Cover the Location is still never silently stepped around; it is Ineligible, and credits pay only when picked or when they are the first Eligible package. Activation of any kind (not just an Unlimited Plan) stamps from the booking moment, and coverage is still tested once, at booking. `be-client.md` §4a has the current flow; the bullets below record the rule as it stood.

Package selection was pulled out of `book.ts` into a pure module,
`services/packages/selection`. `book.ts` loads and locks rows and calls in; the module
returns which package pays and why, or a refusal.

- **Location filter.** A candidate Unlimited Plan is one whose `location_id` equals the
  class's Location **or** whose `cross_location_paid_sgd` is non-null (it Covers both
  Locations via a Cross-Location Add-On). No covering Unlimited Plan → refuse
  `409 location_not_covered` — **not** a silent fall-through to credits.
- **Order.** Candidates sort Activated first (soonest-expiring), Dormant last. A Dormant
  candidate must also pass a *prospective* test — `now + duration_months >= class.startsAt`
  — or it is skipped; otherwise a member could book far enough out to activate a plan that
  the same booking would instantly invalidate.
- **The `use_credits` escape.** Selection only falls through to the credit/trial branch
  when the caller passes `use_credits: true`. This is the one place a client input
  overrides server-only package selection, so a member holding both a plan and credits can
  spend a credit on a class outside their plan's coverage instead of being blocked.
- **Activation.** The first confirmed booking a Dormant Unlimited Plan pays for stamps its
  `expires_at` — `now + duration_months` from the booking moment, not the class date —
  inside the same transaction that already locks the package rows. Activation is one-way;
  nothing un-stamps it automatically, only staff by hand. A member who pays with
  `use_credits: true` leaves their Dormant plan Dormant.
- **Coverage is tested once, at booking, and never re-tested.** A confirmed booking was
  paid for by the plan that covered it at the time; renewing without an Add-On does not
  retroactively strand an existing booking at the other Location.

---

## 2. Gaps

### Critical

- **G1 — Expiry checked at booking time, not class time.** `book.ts:90` filters packages on
  `expiresAt > now`, but never checks `class.startsAt <= package.expiresAt`. A client can
  spend a credit (or use unlimited) on a class scheduled *after* the package expires.
  Affects both credit and unlimited.

- **G2 — Refund-to-expired-package.** On cancel, credit returns to the original
  `clientPackageId`, which may have expired/deactivated since booking, leaving the refunded
  credit dead. Spec promises "full refund or nothing", so the credit must remain usable.

- **G3 — Unlimited cancel mislabels outcome.** `decideOutcome` returns `credit_returned`
  for any class cancel, but an unlimited booking had `creditsUsed=0`. Cancel must branch on
  `creditsOrSessionsUsed === 0` → seat-release only, `refundOutcome='n_a'`, no balance write.

- **G4 — No attendee roster.** `getClassDetail` returns `bookedCount` only; admin cannot
  see *who* booked. `admin-restructure.md §10` requires an attendees list.

- **G5 — `evaluate-cancellation.ts` is a hardcoded stub.** Always `forfeit`. Real policy
  (window + shared class/PT cap) is required before any refund path is meaningful.

- **G6 — Admin cancel-class does nothing.** No bulk refund, no lifecycle flip, no notification.

### Secondary

- **G7 — Waitlist/buffer unused.** `capacity_waitlist`/`capacity_buffer` are stored but
  booking only checks `capacity_online`; no waitlist booking, no promotion on seat-free.
  (Resolved: seats by `bookings.seat` (#307) and the class waitlist with promotion on an
  online-seat cancel (#308) — `spec-waitlist.md`.)
- **G8 — No audit/credit-ledger writes.** `auditLog`/`manualAdjustments` exist but booking and
  cancel write neither; credit movements are only reconstructable from booking rows.
- **G9 — No-show flow missing.** Forfeit credit + mark check-in + exclude from cap; all 501.
- **G10 — Admin-cancel vs in-flight booking race.** Admin cancel must lock the class row or a
  booking can land mid-cancel.
- **G11 — Unlimited late-cancel governance undefined.** No refund exists to gate, so an
  unlimited client's repeated late cancels are ungoverned. Product decision needed.

---

## 3. Target behaviour

### 3.1 Client cancels a class booking — `cancelBooking`

`DELETE /client/bookings/:id`. In one transaction:

1. Load booking; assert ownership (`clientId`), `kind='class'`, `state='confirmed'`.
   404 if missing, 409 if already cancelled.
2. Load the class; capture `startsAt`.
3. `evaluation = evaluateCancellation({ clientId, kind:'class', sessionStartsAt: startsAt, now })`.
4. `outcome = decideOutcome('class', 'client', evaluation)`.
5. **Refund branch:**
   - If `booking.creditsOrSessionsUsed === 0` (unlimited) → no balance write,
     `refundOutcome='n_a'` (G3).
   - Else if `evaluation.refund === 'full'` → return `creditsOrSessionsUsed` to the package.
     If the original package is expired/inactive (G2), apply the resolved policy
     (see Open Decisions) rather than writing dead credit.
   - Else → forfeit, no balance change.
6. Insert `cancellations` row (`source='client'`, `wasWithinWindow`, `wasWithinCap`,
   `refundFired`).
7. Update booking: `state='cancelled'`, `refundOutcome`, `cancelledAt=now`.
8. (G7) A freed online seat promotes the head of the class's waitlist, in the same
   transaction, outside the Cancellation Window only (`services/waitlist/promote.ts`).
9. (G8) Write `auditLog`.

Cancellation is **always allowed**; window/cap only gate the refund, never the action.
A cancelled booking does not block re-booking (double-book check is `state='confirmed'` only).

### 3.2 Cancellation policy — `evaluateCancellation`

Pure-ish: read `global_policy` + count cancellations. For class:
- `wasWithinWindow = now <= sessionStartsAt - classWindowHours`.
- `wasWithinCap = clientCancelCountInCycle < cancelCapCount`, where the count is
  `cancellations` with `source='client'` and `cancelled_at >= now - cancelCapCycleDays`,
  **shared across class + PT** (one bucket). No-shows excluded.
- `refund = (wasWithinWindow && wasWithinCap) ? 'full' : 'forfeit'`.
- `reason` ∈ `within_window_within_cap | late | over_cap | late_and_over_cap`.

### 3.3 Admin views roster — extend `getClassDetail`

Add `attendees: { bookingId, client:{id,name}, packageKind, creditsUsed, checkInState, code }[]`,
joined from `bookings` + `clients` + `client_packages`, filtered `state='confirmed'`,
ordered by `bookedAt`. Keep `bookedCount` for back-compat.

### 3.4 Admin cancels a class — bulk refund

`POST /portal/admin/schedule/classes/:id/cancel`. One transaction:
1. Lock class `FOR UPDATE` (G10); assert `lifecycle='active'`; else idempotent 200/409.
   A class that has ended is refused `409 class_completed`, with one exception: an Admin may cancel
   one recorded after it ended (`created_at` after `ends_at`) once no booking on it is `confirmed`
   or `no_show`, so a mistyped one can be taken off and recorded again. Its instructor pay goes
   with it, and nobody is told (CXL-102). One that has **started with members
   checked in** is refused `409 class_has_check_ins { message, checked_in }` until the request
   carries `allow_checked_in: true`: the dialog first says how many are checked in, that they get
   their credits back, and that the instructor is not owed for a cancelled class. It sends the number it
   showed (`checked_in`), and with more checked in since is refused again with the new one. The same holds
   for the main instructor's own cancel.
2. Set `lifecycle='cancelled'`, `cancelled_at`, `cancelled_by_staff_id`.
3. For each `confirmed` booking:
   - Return `creditsOrSessionsUsed` to its package (skip if 0 / unlimited → `n_a`).
   - `state='cancelled'`, `refundOutcome` per `decideOutcome('class','admin')` (always full).
   - Insert `cancellations` (`source='admin'`, `refundFired = creditsUsed>0`).
4. After commit, email each member whose booking was cancelled, and each member still on the
   class's waitlist. No Inbox item is written: there is no admin Inbox (`admin-restructure.md §13`).
5. (G8) `auditLog`, with `{ allow_checked_in, checked_in }` when it was acknowledged. The
   `check_ins` rows are kept, so the cancelled class's list still says who had checked in and when
   (`cancelled_bookings[].checked_in_at`).

Admin cancel bypasses window/cap entirely (always full refund).

### 3.5 Booking-time hardening (G1)

In `book.ts`, after locking the class, reject when the chosen package's `expiresAt` is
non-null and `< class.startsAt` (both unlimited and credit). Surface `409 package_expires_before_class`.

### 3.6 Overlapping bookings

One body, one session at a time: a member may not hold two bookings whose times overlap — a
class, a private session, or any day of a workshop tier they hold. Strictly: no travel time
is added between Locations, and back-to-back is allowed (windows are half-open
`[starts_at, ends_at)`, occupancy's `overlaps`, the rule rooms and instructors are held to).
Only `confirmed` bookings on `active` events hold time; a waitlist entry does not.

`services/bookings/member-time.ts` is the rule: `lockMemberTime` takes a transaction-scoped
advisory lock per member (after the event's own lock — the class row, the PT request, the
slot), `memberClash` reads the member's held windows and `firstClash` (pure) decides. It
runs in:

| Path | On a clash |
|---|---|
| `payAndBook` — every class booking: member, staff, waitlist promotion, staff Add to class | Member: `409 time_clash`. Staff: `409 time_clash`, or through with `allow_clash: true`. A promotion skips the member (`PromotionOutcome = 'time_clash'`), who stays `waiting` |
| Waitlist join (`waitlist/entries.ts:join`) | Member: `409 time_clash`. Staff putting a member in line: the same, or `allow_clash` |
| PT: schedule a request, create a manual session, add a member, retype to 2on1, move a session | `409 time_clash`, or `allow_clash` — admins and instructors alike |
| Workshop checkout start (`beginWorkshopCheckout`) | `409 time_clash`, before any payment. A paid place arriving by webhook is not refused: its money is taken |

`409 time_clash` carries `{ client_id, client_name, clash: { booking_id, kind, title,
starts_at, ends_at, location_name } }` — the booking in the way. Staff are shown it and asked
"Book anyway?"; the retry's `allow_clash` is recorded on the audit row as
`payload.detail.allow_clash`. The member route takes no `allow_clash`.

An admin moving or lengthening a **class** is not refused for its booked members' other
bookings. The member app shows each overlapping class as a clash before the tap (`clash` on
`GET /me/classes`, `fe-client-features.md` §3.1).

### 3.7 A class's time, its members' packages and the clock

- **Moved past a package's end.** A member who paid for a seat with credits keeps it when the class
  moves later than the package's end, but a credit given back after that end can't be used. So the
  move is refused once, `409 packages_end_before_class { message, members: [{ client_id,
  client_name, package_ends_at }] }`, and staff may "Move it anyway" (`allow_ended_packages: true`,
  recorded on the audit row). A private session's move is refused outright
  (`package_expires_before_session`): it has one or two members to agree a time with, where one
  short package must not pin a full class to its time. An Unlimited Plan's booking spent no credit,
  and a package already ended before the class is not asked about again (SCH-95).
- **Created in the past.** A class that would already have ended is `400 starts_at_in_past`
  unless the request says `allow_past: true`, which the portal sends once staff confirm (SCH-102,
  SCH-103). Its instructor is paid as for any held class and is told nothing, no check-in nag is
  sent for it, and members cannot book it. One that has started and is still running needs no flag
  (SCH-96). A Class Series still starts today or later, and an edit still cannot move an upcoming
  class into the past. A class recorded this way has ended; an Admin can cancel it once it holds no booking (§3.4).

---

## 4. Build order

1. **`evaluate-cancellation.ts`** (G5) — unblocks every refund path.
2. **Client `cancel.ts` + route** (G2, G3) — wire `DELETE /client/bookings/:id`.
3. **Attendee roster** in `getClassDetail` (G4).
4. **Admin cancel-class** bulk refund + notifications (G6, G10).
5. **No-show + admin bookings list/detail** (G9).
6. **Booking-time expiry validation** (G1).
7. **Waitlist seat-free hook + notifications** (G7).
8. **Audit/credit-ledger writes** threaded through 1–6 (G8).

Verify each step with `npx tsc --noEmit` in `be/` (no test infra).

---

## 5. Open product decisions

- **D1 (G2) — Refund to an expired package:** (a) reactivate/extend the original package,
  (b) re-route credit to another active package, or (c) accept the loss. Spec's
  "full refund or nothing" implies (a) or (b).
- **D2 (G11) — Unlimited late-cancel governance:** do unlimited clients' late cancels count
  toward the cap (deterrent) even though no refund is at stake, or are they exempt?
- **D3 — Cancel after class has started:** confirm always forfeit (window already covers it,
  but make explicit).
