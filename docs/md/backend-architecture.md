# Backend Architecture — ReserveToday

The structural spine for the ReserveToday backend (`/be`). Stack, folder structure, database schema, external integrations, jobs, and shared cross-cutting infrastructure live here. Per-audience surface (routes, endpoints, business flows) lives in two sister docs:

- **`be-portal.md`** — staff backend (admin + instructor scopes), maps `admin-restructure.md` behaviour onto routes/services.
- **`be-client.md`** — client backend (`/me/*` and public reads), maps `fe-client-features.md` behaviour onto routes/services.

The single backend serves **both** `fe-portal` and `fe-client`. `fe-portal` is the staff app (admin + instructor views) signing in on the `staff` auth pool; `fe-client` is the client app signing in on the separate `client` pool; the super portal signs in on the `platform` pool. URL prefixes:

- `/api/v1/public/*` — unauthenticated reads (catalog, marketing, referral resolve)
- `/api/v1/auth/{client,staff,platform}/*` — the three Better Auth pools (sign-in, sign-out, codes, password reset, 2FA)
- `/api/v1/me/*` — `client` pool session (see `be-client.md`)
- `/api/v1/portal/admin/*` and `/api/v1/portal/instructor/*` — `staff` pool session (see `be-portal.md`)
- `/api/v1/platform/*` — `platform` pool session + `PLATFORM_ADMIN_EMAIL`
- `/api/v1/webhooks/*` — Stripe and Resend signed webhooks

---

## 1. Stack

| Concern | Pick |
|---|---|
| HTTP framework | **Hono** + `@hono/zod-validator` |
| ORM | **Drizzle** (pg dialect, `postgres-js` driver) |
| Database | **Postgres** |
| Validation | **Zod** |
| Auth | **Better Auth**, self-hosted — three pools on separate tables: `client`, `staff`, `platform` (per §15b session isolation). Bearer sessions. See `docs/adr/0004-self-hosted-auth-with-better-auth.md` |
| File storage | **Cloudflare R2** (S3-compatible via `@aws-sdk/client-s3`) — server-side multipart upload for imagery (merch photos, Profile pictures) and private documents, signed GET for the documents (§6c) |
| Background jobs | **`node-cron`** for non-critical periodic jobs (reminders, expiry sweeps); **BullMQ** (Redis-backed) added when the durable refund flow lands. Until then, no Redis dependency. |
| Email | **Resend** HTTP API (transactional; each studio's seeded templates, each switchable on or off for a studio — §4j `email_switches`). One API key, one envelope address on the platform's verified domain — see §6d. |
| Payments | **Stripe** (Payment Intents + Refund API; no Subscriptions in v1) |

---

## 2. Folder Structure

The layout splits **routes by audience** (single-owner folders → minimal merge collisions between the two devs working in parallel) and **services by feature** (one source of domain rules → admin force-cancel and client self-cancel hit the same `services/bookings/cancel.ts`, so policy can't drift between flows).

Top-level audience split is **portal vs client vs public vs webhooks**. `portal/` groups admin + instructor since they share the `staff` auth pool and a single `staff_users` identity (role differentiates at middleware). `client/` is the separate `client` pool.

```
be/
├── package.json
├── tsconfig.json
├── drizzle.config.ts
├── .env.example
├── tools/                             # Operator tooling, NOT the app: never imported by src/, not in the image
│   └── mindbody/                      # Mindbody migration — see docs/md/mindbody-import.md
│       ├── report-files.json          # The report files the transform reads = the files the download writes
│       ├── download/                  # Report downloader (Playwright, the studio's Mindbody sign-in)
│       └── transform/                 # Reports + studio config → the super portal's import archive
└── src/
    ├── server.ts                      # Node entry — boots Hono app + cron schedulers
    ├── app.ts                         # Hono instance + global middleware + route mounting
    ├── env.ts                         # Zod-validated env vars (loaded once)
    │
    ├── db/
    │   ├── client.ts                  # Drizzle + postgres-js connection (singleton)
    │   ├── enums.ts                   # pgEnum definitions (one place for all enums)
    │   ├── schema/
    │   │   ├── index.ts               # Re-exports tables
    │   │   ├── identity.ts            # clients, staff_users, staff_invitations
    │   │   ├── catalog.ts             # locations, class_types, instructors, instructor_class_types, merch, merch_orders
    │   │   ├── policy.ts              # global_policy, pt_booking_config (singletons)
    │   │   ├── packages.ts            # class_packages, pt_packages, client_packages, promotions
    │   │   ├── schedule.ts            # classes, workshops, workshop_days, workshop_tiers,
    │   │   │                          #   workshop_tier_days, workshop_images, workshop_instructors,
    │   │   │                          #   pt_requests, pt_sessions, pt_session_clients
    │   │   ├── # availability.ts      # REMOVED in v1 — see §4f (replaced by pt_requests)
    │   │   ├── bookings.ts            # bookings, cancellations, check_ins, scan_refusals
    │   │   ├── ledger.ts              # manual_adjustments, credit_movements, audit_log, audit_log_archive, stripe_payments
    │   │   ├── content.ts             # email_templates, email_switches, email_log, marketing_content
    │   │   ├── ops.ts                 # feature_flags
    │   │   └── relations.ts           # All Drizzle `relations()` declarations
    │   ├── seed/
    │   │   ├── run.ts                 # Orchestrator (idempotent)
    │   │   ├── email-templates.ts     # Test fixture: the old email_templates rows (§4j)
    │   │   ├── marketing.ts           # Seed marketing_content singleton with placeholder copy
    │   │   └── policy.ts              # Seed defaults: global_policy, pt_booking_config
    │   └── migrations/                # drizzle-kit-generated SQL
    │
    ├── routes/                        # Audience-split — single-owner folders
    │   ├── portal/                    # Staff pool (admin + instructor share `staff_users`)
    │   │   ├── index.ts               # Mounts /admin and /instructor under shared staff auth
    │   │   ├── admin/                 # Owned by fe-portal dev — gated by require-role('admin')
    │   │   │   ├── index.ts           # Mounts all admin routers
    │   │   │   ├── locations.ts
    │   │   │   ├── class-types.ts
    │   │   │   ├── instructors.ts     # CRUD + archive/restore + invite
    │   │   │   ├── policy.ts          # read + update singletons
    │   │   │   ├── class-packages.ts  # CRUD incl. Trial Pass (§5)
    │   │   │   ├── pt-packages.ts     # CRUD (§6)
    │   │   │   ├── promotions.ts      # CRUD nested under class_packages / pt_packages / workshops (§5d, §19)
    │   │   │   ├── workshops.ts       # workshops CRUD + days + tiers + tier_day junction (§19)
    │   │   │   ├── schedule.ts        # class create/edit/admin-cancel + workshop admin-cancel (§7)
    │   │   │   ├── pt-sessions.ts     # PT Request triage queue — schedule/cancel; a request is never declined (§9); editing a scheduled session
    │   │   │   ├── bookings.ts        # admin cancel + roster
    │   │   │   ├── check-in.ts        # generic page + per-session (§11)
    │   │   │   ├── clients.ts         # list, profile, status toggle, adjustments (§16)
    │   │   │   ├── staff.ts           # list, invite, revoke, archive, resend invite (§15)
    │   │   │   ├── emails.ts          # list the studio's emails, switch one on or off
    │   │   │   ├── marketing.ts       # edit hero / pricing / footer copy
    │   │   │   └── feature-flags.ts   # toggle ops flags
    │   │   └── instructor/            # gated by require-role('instructor'|'admin')
    │   │       ├── index.ts
    │   │       ├── schedule.ts        # own schedule view
    │   │       ├── roster.ts          # own session rosters
    │   │       ├── check-in.ts        # own (QR + code + manual)
    │   │       ├── pt-requests.ts     # PT requests for own sessions
    │   │       │  # availability.ts   # REMOVED — Availability system gone (§4f)
    │   │       └── profile.ts         # own bio (the picture is portal/profile.ts, every staff member's)
    │   │
    │   ├── client/                    # Owned by fe-client dev — client pool session + require-active
    │   │   ├── index.ts               # Mounts all client routers under /api/v1/me
    │   │   ├── me.ts                  # profile (§16, fe-client /account)
    │   │   ├── catalog.ts             # browse classes, workshops, packages, instructor availability for PT picker
    │   │   ├── bookings.ts            # book + cancel + view own + QR
    │   │   ├── pt-sessions.ts         # submit request + view own + cancel
    │   │   ├── purchases.ts           # initiate Stripe checkout (package or workshop)
    │   │   ├── receipts.ts            # own Receipts: list (dates, pages) + one (#384) + its PDF (#386)
    │   │   └── referral.ts            # own referral code + conversion stats
    │   │
    │   ├── public/                    # Unauthenticated reads — no session required
    │   │   ├── index.ts
    │   │   ├── catalog.ts             # locations, classes, workshops, packages (browse)
    │   │   ├── marketing.ts           # hero / testimonials / pricing blurb / footer
    │   │   └── referral.ts            # GET /referral/by-code/:code — resolve at register
    │   │
    │   └── webhooks/                  # Public endpoints with vendor signature verification
    │       ├── index.ts
    │       ├── stripe.ts              # payment_intent.succeeded → grant; charge.refunded → mark
    │       └── resend.ts              # delivered / bounced / complained / suppressed → email_log status, with alerts
    │
    ├── services/                      # Per-feature — jointly owned, single source of domain rules
    │   ├── bookings/
    │   │   ├── book.ts                # Class book (capacity + credit deduct in tx)
    │   │   ├── cancel.ts              # Cancel flow (client + admin paths) — calls services/policy
    │   │   ├── refund-outcome.ts      # Decide credit_returned | session_returned | stripe_refunded | forfeited
    │   │   └── qr.ts                  # `generateBookingCodes()` → { qrToken, code }
    │   ├── workshops/
    │   │   ├── publish.ts             # Validate basics + days + tiers + tier_days + images on save (§19)
    │   │   ├── days.ts                # Day CRUD + per-day capacity-vs-booked validation
    │   │   ├── tiers.ts               # Tier CRUD + workshop_tier_days junction rewrites
    │   │   └── refund-fanout.ts       # Workshop admin-cancel → enqueue stripe-refund per booking
    │   ├── pt-sessions/
    │   │   ├── request.ts             # Client submits pt_requests row (no inbox insert in v1)
    │   │   ├── schedule.ts            # scheduleFromRequest — converts pt_requests → pt_sessions + bookings
    │   │   └── cancel.ts              # Cancel a pt_requests row (pending or scheduled) and its pt_sessions row; the expiry sweep ends a lapsed pending one here
    │   ├── promotions/
    │   │   └── resolve.ts             # bestPriceFor(parent_type, parent_id) — best-price-wins resolver
    │   ├── packages/
    │   │   ├── purchase.ts            # On Stripe success: insert client_packages row
    │   │   ├── adjust.ts              # Manual credit/session adjust (§16d) — writes manual_adjustments
    │   │   └── expire.ts              # Cron: mark expired, send reminder
    │   ├── billing/
    │   │   ├── webhook-handler.ts     # Stripe webhook → grants
    │   │   └── refunds.ts             # Stripe Refund API wrapper (queue handler when BullMQ lands)
    │   ├── notifications/
    │   │   ├── send.ts                # `enqueueEmail(slug, recipient, vars)` — used by all services
    │   │   ├── render.ts              # Variable substitution + sanitisation
    │   │   └── variables.ts           # Allowed variables per template slug (validation source)
    │   ├── policy/
    │   │   ├── evaluate-cancellation.ts # `evaluateCancellation(client, kind, sessionStartsAt, now)` (§4)
    │   │   └── event-state.ts         # `computeEventState({ starts_at, ends_at, lifecycle, now })`
    │   ├── auth/
    │   │   ├── better-auth.ts         # The three Better Auth pools + session reader
    │   │   ├── auth-users.ts          # Passwordless pool users for seeds + invitations
    │   │   └── invitations.ts         # Pending staff + auth user + token, mailed set-password link
    │   ├── clients/
    │   │   ├── profile.ts             # GET/PATCH self profile
    │   │   ├── dashboard.ts           # Next-up + balances aggregation
    │   │   └── admin-views.ts         # List + detail aggregations for admin clients page
    │   ├── marketing.ts               # Read + update marketing_content
    │   ├── referrals.ts               # Code generate + conversion grant via manual_adjustments
    │   └── feature-flags.ts           # Read (cached) + toggle
    │
    ├── middleware/
    │   ├── client-auth.ts             # `client` pool session + Tenant claim → load `clients` row
    │   ├── staff-auth.ts              # `staff` pool session + Tenant claim → load `staff_users` row
    │   ├── platform-admin.ts          # `platform` pool session + PLATFORM_ADMIN_EMAIL
    │   ├── require-role.ts            # Factory: `requireRole('admin' | 'instructor')`
    │   ├── require-active.ts          # Block suspended clients / archived staff
    │   ├── impersonate.ts             # Admin acts as a member (sets ctx.actingAs + audit)
    │   ├── audit.ts                   # Auto-write audit_log on mutating staff requests
    │   ├── validate.ts                # `@hono/zod-validator` wrapper conventions
    │   ├── rate-limit.ts              # Hono rate-limiter (public + authenticated tiers)
    │   ├── error.ts                   # AppError → HTTP mapping
    │   └── request-id.ts              # Trace ID per request
    │
    ├── lib/
    │   ├── stripe.ts                  # Stripe SDK + signed webhook verification
    │   ├── r2.ts                      # S3 client + private-bucket put + signed-GET helpers
    │   ├── mailer.ts                  # Resend transport (API key + two from-addresses from env) + send wrapper
    │   ├── studio-time.ts             # The studio's clock: its zone (`tenants.timezone`) is an argument — calendar day, wall time → instant, day window, N days ahead, cached formatter
    │   ├── richtext.ts                # Sanitise/render rich text bodies (waiver, workshop description, email)
    │   ├── capacity.ts                # `getBookedCount(classId | workshopTierId)` query helpers
    │   └── feature-flags-cache.ts     # In-memory cache populated at boot + on toggle
    │
    ├── jobs/
    │   ├── index.ts                   # Every job and its `node-cron` schedule (§5); the work itself is in services/
    │   ├── local-time.ts              # A 15-minute tick asks each Tenant whether it is its hour
    │   └── queue/                     # ADDED WHEN BullMQ lands for refund durability
    │       ├── queues.ts              # BullMQ queue instances + Redis connection
    │       ├── worker.ts              # Worker process entry (separate from HTTP)
    │       └── stripe-refund.ts       # Per-booking refund on workshop admin-cancel (§7a)
    │
    └── shared/
        ├── errors.ts                  # AppError, NotFoundError, ConflictError, ForbiddenError
        ├── http.ts                    # Hono response helpers (`ok`, `created`, etc.)
        └── types.ts                   # Shared TS types (Hono context augmentation)
```

**Run topology (v1):** single long-lived Node process (`src/server.ts`) running Hono HTTP + `node-cron` schedulers in-process. **When BullMQ is added** (for durable Stripe refund retries), introduce a second process — `src/jobs/queue/worker.ts` — sharing the same Drizzle client and `services/`. No shared in-memory state between processes.

**Hard rule:** no business logic in `routes/*`. Route handlers do `auth → zod parse → call service → format response`. Every domain rule (cap evaluation, refund decision, credit return, event-state computation) lives in `services/*`. This is what makes the audience split safe — admin force-cancel and client self-cancel both call `services/bookings/cancel.ts`, so policy can't drift between them.

---

## 3. Routing & Mounting

The top-level mount lives in `be/src/app.ts`:

```ts
const app = new Hono();

app.use('*', requestId, errorBoundary);
app.use('/api/v1/public/*', rateLimitPublic);
app.use('/api/v1/me/*',     rateLimitAuthed);
app.use('/api/v1/portal/*', rateLimitAuthed);

app.route('/api/v1/public',   publicRoutes);
app.route('/api/v1/me',       clientRoutes);        // see be-client.md
app.route('/api/v1/portal',   portalRoutes);        // see be-portal.md
app.route('/api/v1/webhooks', webhookRoutes);
```

The `portal/*` prefix mirrors the `staff` pool boundary: one auth gate for both admin and instructor; role-specific gates added per sub-router. A session from another pool (member session presented to `/portal`, staff session to `/me`) is a row that pool has never seen, and is rejected 401 at `staffAuth` / `clientAuth`.

**Hard rule for every route file:** `auth → zod parse → call service → format response`. Business logic lives in `services/<feature>/*`, not in route files. This is what lets admin and client share the same domain rules without drift.

Per-audience endpoint enumeration, mount internals, middleware stacks, and business flows are documented in:

- **`be-portal.md`** — staff auth (admin + instructor), endpoint tables per route file, portal-driven flows (staff invitations, schedule create, admin cancel + refund fanout, manual adjustments, PT approval, etc.).
- **`be-client.md`** — member auth + verification gate, public reads, client endpoints, client-driven flows (registration, booking, self-cancel, purchases, referral conversion).

### File ownership

- `routes/portal/admin/*`, `routes/portal/instructor/*` — fe-portal dev (single-owner; minimal merge collisions)
- `routes/client/*` — fe-client dev (single-owner)
- `routes/public/*`, `routes/webhooks/*`, `services/*`, `db/schema/*`, `middleware/*`, `lib/*` — joint, PR-reviewed by both devs

---

## 4. Database Schema

All tables use `id uuid primary key default gen_random_uuid()` unless noted. Timestamps are `timestamptz`. Soft delete is a nullable `archived_at`. Money is `numeric(10, 2)` SGD. All FKs `on delete restrict` (we soft-delete) unless noted.

### 4a. Identity

#### `clients`

| Column | Type | Constraints |
|---|---|---|
| id | uuid | PK |
| auth_user_id | text | not null, unique per tenant — the member's `client_auth_users` id |
| email | text | unique, not null |
| name | text | not null |
| phone | text | not null |
| gender | enum `client_gender` | nullable — values: `female`, `male`, `non_binary`, `prefer_not_to_say`. Optional at registration. |
| photo_r2_key | text | nullable — the member's own **Profile picture**, `t/<tenant id>/avatars/<uuid>.<ext>`, set only by the member (§6c). Served as `photo_url`. |
| dob | date | nullable — optional at registration; client may add later via `/account/profile`. |
| status | enum `client_status` | not null, default `'active'` — values: `active`, `suspended` |
| suspended_at | timestamptz | nullable |
| referred_by_client_id | uuid | FK → clients.id, nullable, on delete set null (self-FK) |
| referral_credit_granted_at | timestamptz | nullable — set when we have credited this client's referrer; gates idempotency (see §7 Referral conversion crediting) |
| joined_at | timestamptz | not null, default now() |
| created_at, updated_at | timestamptz | not null, default now() |

**Indexes:** `(tenant_id, auth_user_id) unique`, `(tenant_id, email) unique`, `(status)`, `(referred_by_client_id)`, `(lower(name))` for case-insensitive search.

**Phone/email verification state — not stored on `clients`.** A member's email is proven by the code at registration, or by the set-password link they followed (#173). Phone verification (`fe-client-features.md`) is not built; its state would belong on the `client` pool user.

#### `staff_users`

| Column | Type | Constraints |
|---|---|---|
| id | uuid | PK |
| auth_user_id | text | not null, unique per tenant — the `staff_auth_users` id, written by the invitation or seed that made the row |
| email | text | unique, not null |
| name | text | not null |
| role | enum `staff_role` | not null — `admin`, `instructor`. Rank is admin > instructor: nobody edits a staff member who outranks them, and only an admin changes a role (`services/auth/staff-rank.ts`). See `be/docs/adr/0006-two-staff-roles.md`. |
| status | enum `staff_status` | not null, default `'pending'` — `pending`, `active`, `archived` |
| photo_r2_key | text | nullable — the staff member's own **Profile picture**, admins and instructors alike, set only by them (§6c). Moved here from `instructors` (#471). Served as `photo_url`. |
| annual_leave_days | int | not null, default 14 — **Assigned Days**, annual. Per staff member, admins included, set on the staff profile by an admin. The input to next year's Pool, not a balance (#315). |
| medical_leave_days | int | not null, default 14 — Assigned Days, medical. |
| study_leave_days | int | not null, default 7 — Assigned Days, study. |
| archived_at | timestamptz | nullable |
| archived_by_staff_id | uuid | FK → staff_users.id, nullable |
| invited_at, accepted_at | timestamptz | nullable |
| joined_on | date | nullable — the day they joined the studio, as an admin set it. Null reads as the day of `accepted_at`. Shown, and read by nothing else. |
| created_at, updated_at | timestamptz | not null, default now() |

**Indexes:** `(tenant_id, auth_user_id) unique`, `(tenant_id, email) unique`, `(role, status)`.

**Hard delete: never** (per §15c). Archive only. Email uniqueness enforces "one email = one staff account."

**Workspace semantics.** `locations.id` doubles as the workspace identifier referenced here. All workspace-scoped portal reads (Schedule, Workshops, Check-in) filter by the selected location — see `be-portal.md` §1 for the middleware contract. An admin may select any of the studio's active locations; there are no per-staff location grants (the `granted_location_ids` column was dropped in the two-roles migration — ADR 0006).

**Last-admin guard.** Archiving a staff member, or changing their role away from `admin`, is refused when the target is the studio's only active admin — `role = 'admin'`, `status = 'active'`, not soft-deleted. The count and the write run in one transaction, so two concurrent removals cannot both pass. Delete requires an already-archived row and so needs no check of its own; signing a staff member out everywhere is not guarded. Changing your own role and archiving yourself stay refused. The guard lives in one place in the staff service, and every removal path calls it.

#### `staff_invitations`

| Column | Type | Constraints |
|---|---|---|
| id | uuid | PK |
| email | text | not null |
| role | enum `staff_role` | not null — `admin` or `instructor`, defaulting to `admin`. Only an admin may send an invitation. |
| token | text | unique, not null — opaque random string |
| expires_at | timestamptz | not null — issuance + 7 days (§15b) |
| status | enum `invitation_status` | not null, default `'pending'` — `pending`, `accepted`, `revoked`, `expired` |
| invited_by_staff_id | uuid | FK → staff_users.id, not null |
| staff_user_id | uuid | FK → staff_users.id, nullable — set on accept |
| created_at, accepted_at, revoked_at | timestamptz | |

**Indexes:** `(token) unique`, `(email, status)`, `(invited_by_staff_id)`.

### 4b. Catalog

#### `locations`

id, name (text, not null), address (text), gmaps_url (text), phone (text), archived_at (nullable).
**Indexes:** `(archived_at)`.

#### `entities` — what a studio sells packages under (Yoga, Pilates)

id, name (text, not null), slug (text, not null), position (integer, not null), archived_at (nullable), created_at, updated_at. Every studio has at least one; each studio created, restored or migrated starts with "All classes" (migration 0143, `provisionTenant`, an archive that predates the table).
**Indexes:** `(tenant_id, position)`; unique `(tenant_id, lower(name))` and `(tenant_id, lower(slug))`, each **among non-archived rows only**, so an archived Entity gives its name and slug back. Nothing references it yet; Class Types and the catalogue packages take a nullable `entity_id` in later changes.

#### `rooms` — physical spaces, location-scoped

id, location_id (uuid, FK → locations.id, on delete restrict, not null), name (text, not null), capacity (integer, not null, CHECK `> 0` — reference metadata only; does **not** cap a session's booking capacity), archived_at (nullable).
**Indexes:** `(location_id, archived_at)`, unique `(location_id, lower(name))` so a location can't have two rooms with the same name.

Every scheduled `classes` / `workshop_days` / `pt_sessions` row carries a `room_id` (nullable in DB so legacy rows survive; **required at the app layer** for new creates/reschedules). The scheduler hard-blocks two **active** sessions sharing a room at overlapping times, across all three tables (see `services/schedule/room-conflicts.ts`).

**Archive blocking:** blocked if any active future `classes` / `workshop_days` / `pt_sessions` reference the room. Returns `409 room_in_use` with the offending ids.

#### `class_types`

id, name (text, not null), description (text, nullable — short blurb shown to clients on `/classes` and workshop cards per `admin-restructure.md` §3), parent_id (uuid, FK → class_types.id, on delete restrict, nullable — single-level hierarchy with depth capped at 1; enforced at service layer: a row whose `parent_id IS NOT NULL` cannot itself be referenced as a parent), archived_at (nullable).
**Indexes:** `(archived_at)`, `(lower(name))` for search, `(parent_id)` for child lookup.

**Archive blocking** (per `admin-restructure.md` §3): blocked if any `instructor_class_types` references the type, or any active future `classes`/`workshops` reference it. For parents, also blocked while any child still has linked data — service walks children + checks each.

#### `instructors` — 1:1 extension of staff_users where role=instructor

| Column | Type | Constraints |
|---|---|---|
| staff_user_id | uuid | PK + FK → staff_users.id, on delete cascade |
| photo_r2_key | text | nullable — **retired** (#471): the picture is on `staff_users.photo_r2_key`, where migration `instructor_photos_to_staff` copied it. Nothing reads or writes it; a later deploy drops it. |
| bio | text | nullable |
| phone | text | nullable — overrides staff_users.phone if needed (admin doc §3 lists this) |

The **Assigned Days** (`annual_leave_days`, `medical_leave_days`, `study_leave_days`; 14 / 14 / 7) used to be columns here. Since migration 0091 (#315) they live on `staff_users`, because leave belongs to a staff member, admins included (`be/docs/adr/0009-leave-belongs-to-a-staff-member.md`).

#### `leave_conflicts` — declared **Leave Conflicts** (§17)

Two instructors an admin has declared cannot be away at the same time. Replaced `instructors.in_cover_group` and `global_policy.cover_group_leave_cap`, both dropped in `0024_retire_cover_group.sql`; the survey behind that decision is `docs/archive/research-cover-group-ux.md`.

| Column | Type | Constraints |
|---|---|---|
| instructor_a_id | uuid | FK → instructors.staff_user_id, on delete cascade |
| instructor_b_id | uuid | FK → instructors.staff_user_id, on delete cascade |
| **PK** (instructor_a_id, instructor_b_id) | | uniqueness over the pair |
| **CHECK** `instructor_a_id < instructor_b_id` | | canonical ordering |

The two constraints together are what make symmetry a **database guarantee rather than an application convention**: the CHECK forces the lower id into the first column, so the reversed row cannot exist, and the primary key stops the same pair being declared twice. The CHECK also rules out a self-pair. Callers normalise before writing; these are the backstop. Rows cascade on instructor deletion, and an archived instructor's declarations refuse nothing (the rule input is filtered to active instructors, so archiving is reversible without touching the table).

The list is saved as **one replacement set** in the same transaction as the numeric Global Policy fields — `PATCH /portal/admin/policy/global` carries `leave_conflicts` — so a half-applied save cannot leave a cap raised over a set that never changed. That transaction takes every `instructors` row lock in staff-user-id order first, matching the order a leave submission takes its locks in, so the two cannot deadlock.

The leave tables themselves (`leave_requests`, `leave_pools`) are specified in `spec-instructor-leave.md` and `spec-instructor-leave-pools.md`, with `be/CONTEXT.md` binding on the vocabulary; `be/docs/adr/0001-per-instructor-leave-pools-with-carry-over.md` records why a Pool is stored. Both are keyed by `staff_user_id` → `staff_users.id` (0091, #315; `be/docs/adr/0009-leave-belongs-to-a-staff-member.md`): an admin files leave too, and a role change keeps a person's history.

#### `instructor_class_types` — M:N eligibility (§3)

| Column | Type | Constraints |
|---|---|---|
| instructor_id | uuid | FK → instructors.staff_user_id, on delete cascade |
| class_type_id | uuid | FK → class_types.id, on delete restrict |
| **PK** (instructor_id, class_type_id) |

#### `merch` — studio goods (mats, props, apparel)

| Column | Type | Constraints |
|---|---|---|
| id | uuid | PK, default gen_random_uuid() |
| title | text | not null |
| description | text | nullable |
| price_sgd | numeric(10,2) | not null, CHECK >= 0 |
| image_r2_key | text | nullable — `merch/<id>.<ext>`, served via `R2_PUBLIC_URL` |
| archived_at | timestamptz | nullable — hides the item from `/public/merch` and refuses new checkouts |
| created_at | timestamptz | not null, default now() |

Index on `archived_at`. **No stock count and no location**: merch is paid for online and handed over physically at the studio. Delete is a real `DELETE` — nothing references a merch row.

#### `merch_orders` — a merch purchase

| Column | Type | Constraints |
|---|---|---|
| id | uuid | PK, default gen_random_uuid() |
| client_id | uuid | FK → clients.id, on delete restrict, not null |
| merch_id | uuid | FK → merch.id, **on delete set null**, nullable |
| title | text | not null — frozen at purchase |
| amount_sgd | numeric(10,2) | not null — frozen at purchase |
| stripe_payment_intent_id | text | nullable (a free item never reaches Stripe), UNIQUE |
| created_at | timestamptz | not null, default now() |

Index on `(client_id, created_at)`. There is no fulfilment state: the row IS the purchase-history line the front desk hands the item over against. `title`/`amount_sgd` are frozen and `merch_id` goes null on delete so history reads as what was actually bought however the catalogue changes afterwards. The unique intent is what makes a second webhook delivery (or the confirmation page's `sync-session`) a no-op.

### 4c. Policy (singletons)

Both tables enforce single row at app layer. We use `id uuid PK` plus a `CHECK` that pins to a known sentinel value.

#### `global_policy` (§4)

cancel_cap_count int, cancel_cap_cycle_days int, class_window_hours int, pt_window_hours int, leave_carry_over_cap_days int (not null, default 14 — the studio-wide ceiling on unused **annual** days carrying into the next Leave Year; the only leave figure that is global), cross_location_rate_sgd numeric(10,2) (the Cross-Location Add-On's monthly rate — read once, at checkout, so repricing moves future purchases only; `spec-pre-launch-batch.md` §5), study_leave_cap int (not null, default 1, minimum 1 — the **Leave Cap**: the greatest number of instructors studio-wide who may be on study leave at once, counting study leave only; `spec-pre-launch-batch.md` §17. Who may not be away *with whom* is not a number and lives in `leave_conflicts`), updated_at, updated_by_staff_id (FK).

#### `pt_booking_config` (§6)

book_in_advance_days int, min_book_in_advance_days int (default 3, never above the max),
updated_at, updated_by_staff_id (FK).

### 4d. Packages

#### `class_packages` (admin catalogue per §5)

| Column | Type | Notes |
|---|---|---|
| id | uuid | PK |
| name | text | not null |
| description | text | nullable — short blurb rendered on the package card |
| kind | enum `class_package_kind` | `credit_bundle`, `unlimited`, `trial` |
| credits | int | nullable — required when kind in (`credit_bundle`, `trial`) |
| validity_days | int | nullable — optional when kind=`trial` (null = no expiry), required when kind=`credit_bundle` |
| duration_months | int | nullable — required when kind=`unlimited`; whole calendar months |
| price_sgd | numeric(10, 2) | not null |
| status | enum `package_status` | `active`, `archived` |
| archived_at | timestamptz | nullable |

**Indexes:** `(status, kind)`. A trial is `is_trial` on a row of either kind, not a kind (migration 0152 took `trial` out of the enum); several active trials are allowed at the catalogue level, and the once-per-type-per-Entity gate is enforced at purchase, not here.

**CHECK:** kind-specific column requirements (Postgres CHECK constraint):
- `credit_bundle` → credits NOT NULL, validity_days NOT NULL, duration_months NULL
- `unlimited` → credits NULL, validity_days NULL, duration_months NOT NULL
- `trial` → credits NOT NULL, validity_days NOT NULL, duration_months NULL

#### `pt_packages` (§6)

id, name, description (text, nullable), session_type enum (`1on1`, `2on1`), num_sessions int, validity_days int, instructor_bound boolean, price_sgd, status, archived_at.

`validity_days` is NOT NULL and `> 0` (`pt_packages_validity_days_positive`). The figure is frozen onto `client_packages.validity_days` at purchase and a PT package expires at **Activation** (staff scheduling its first session — not the request, since ADR 0011) plus this figure, through the same `activationExpiry` helper a Credit Bundle goes through (ADR 0004) — there is no global PT validity constant. Migration `0044` backfilled 365 (what that constant had been applying) onto every existing row before the NOT NULL landed.

`instructor_bound` is NOT NULL, default `false` (migration `0045`) — **Instructor-Bound**. When true, a member buying this package must choose one active instructor at checkout and the purchase lands carrying `client_packages.bound_instructor_id`; when false the member is asked nothing and a pick is refused. The flag is read at purchase and never copied onto the purchased row, so editing it moves future sales only. `instructorForPurchase` (`services/packages/purchase.ts`) is the pure rule — bound with no pick → `pt_bound_requires_instructor`, a pick on an unbound or non-PT package → `instructor_only_applies_to_bound_pt`, a pick outside the Tenant's active instructors with Manage PT sessions on → `instructor_not_active` — and both checkout and the grant call it, so a purchase refused at the grant was already refused before the member was charged.

#### `promotions` (`fe-client-features.md` §6.1, `admin-restructure.md` §5d, §19)

Polymorphic — a promotion belongs to exactly one parent (`class_package`, `pt_package`, or `workshop`). Best-price-wins is resolved at purchase time across all currently-windowed promotions on the parent; the winning row is frozen onto the resulting `client_packages.applied_promotion_id` / `bookings.applied_promotion_id`.

| Column | Type | Notes |
|---|---|---|
| id | uuid | PK |
| parent_type | enum `promotion_parent` | `class_package`, `pt_package`, `workshop` |
| parent_id | uuid | id of the parent row (FK enforced at app layer because the target table varies — `class_packages.id`, `pt_packages.id`, or `workshops.id`) |
| label | text | not null — short tag rendered on the package/workshop card (e.g. "Launch promo", "Member discount") |
| kind | enum `promotion_kind` | `percent` (e.g. 20% off), `special_price` (absolute SGD that overrides regular price) |
| percent_off | int | nullable — 1..99, required when kind=`percent` |
| special_price_sgd | numeric(10, 2) | nullable — required when kind=`special_price` |
| starts_at | timestamptz | not null |
| ends_at | timestamptz | not null, CHECK ends_at > starts_at |
| status | enum `promotion_status` | not null, default `'active'` — `active`, `archived` (manual disable independent of the time window) |
| sort_id | bigserial | tie-break for best-price-wins when two promotions yield identical effective prices — lowest `sort_id` wins (deterministic, per `fe-client-features.md` §6.1) |
| created_at, updated_at | timestamptz | not null |
| created_by_staff_id | uuid | FK → staff_users.id |

**Indexes:** `(parent_type, parent_id, status, starts_at, ends_at)` for the in-window lookup at purchase time, `(sort_id)` for the tie-break.

**CHECK:** kind-specific column presence (`percent` → percent_off NOT NULL; `special_price` → special_price_sgd NOT NULL).

**No price-vs-regular validation at write.** Admin may publish a promotion whose effective price is higher than the parent's regular — best-price-wins will simply ignore it at purchase. UI surfaces a warning but the DB does not reject.

**No `feature_flags.promo_codes_enabled` gate.** Promotions are launch-day functionality; the prior "deferred behind flag" note is dropped — see §4k.

#### `client_packages` (per-client purchased instances — the actual entitlement ledger)

| Column | Type | Notes |
|---|---|---|
| id | uuid | PK |
| client_id | uuid | FK → clients.id |
| kind | enum `client_package_kind` | `credit_bundle`, `unlimited`, `trial`, `pt` |
| source_class_package_id | uuid | FK → class_packages.id, nullable (set when kind in {credit_bundle, unlimited, trial}) |
| source_pt_package_id | uuid | FK → pt_packages.id, nullable (set when kind=`pt`) |
| applied_promotion_id | uuid | FK → promotions.id, nullable — set when a promotion resolved at purchase (best-price-wins, §4d Promotions). Frozen at purchase so a later change to the promotion row doesn't rewrite history. |
| applied_promo_code_id | uuid | FK → promo_codes.id, restrict, nullable — frozen the same way (`spec-pre-launch-batch.md` §9–§11). The identifier is frozen rather than the label, because staff may edit the label later; the money taken off is frozen on the redemption row, not here. |
| location_id | uuid | FK → locations.id, restrict — **the Home Location.** Required when kind=`unlimited`, null for every other kind (folded into `client_packages_kind_fields` below). |
| bound_instructor_id | uuid | FK → staff_users.id, restrict, nullable — **the Bound Instructor.** The one instructor this PT package's sessions are with; null means open to any of them. Only kind=`pt` may carry one (folded into `client_packages_kind_fields` below). The column IS the binding: the catalogue's `instructor_bound` flag is NOT copied here, so a package sold open can be bound later by filling this, and no second flag can go stale. `restrict` because a bound package outlives its instructor's archival — it stays bound and visibly so rather than silently reopening. |
| duration_months | int | nullable — the Unlimited Plan's Duration, frozen from the catalogue at purchase so a later catalogue edit can't lengthen a plan already sold. Required when kind=`unlimited`, null otherwise. |
| cross_location_paid_sgd | numeric(10, 2) | nullable, kind=`unlimited` only — null means the plan Covers its Home Location only; non-null is what the member paid for the Cross-Location Add-On, and the plan Covers both Locations. |
| list_price_sgd | numeric(10, 2) | not null, **including free purchases** — what the product was listed at before any Promotion or Promo Code, so a later catalogue change can't restate what a member was charged. Total discount is `list_price_sgd - amount_paid_sgd`, derived rather than stored a second time. |
| credits_or_sessions_remaining | int | nullable — null when kind=`unlimited` |
| expires_at | timestamptz | nullable — null means **Dormant** for an Unlimited Plan (waiting behind a plan still running); set for credit_bundle + unlimited-with-no-live-plan-in-front + trial (when validity_days set); null for pt and trial-without-expiry |
| purchased_at | timestamptz | not null |
| amount_paid_sgd | numeric(10, 2) | not null — effective price actually charged (may be 0 for admin-issued grants) |
| purchase_id | uuid | FK → `purchases`, **nullable** — the sale that bought the plan. Null for admin-issued grants (§16 manual issue) and free trial passes priced at 0 SGD, the same rows the payment intent it replaced (#92) was null for. A plan settled by more than one payment still has exactly one of these |
| active | boolean | not null, default true — the lever both the nightly expiry sweep and a Refund's Void pull; `false` means expired or refunded, and the payment row records which |

**`client_packages_kind_fields` CHECK** (`spec-pre-launch-batch.md` §1): `kind='unlimited'` requires `location_id` and `duration_months` NOT NULL; every other kind requires both NULL and `expires_at` NOT NULL. Extended in `0045`: `bound_instructor_id` must be NULL on every kind but `pt` — the column is the whole of what "bound" means, so a binding on any other kind would be one no rule in the domain knows how to read. Strict, no grandfathering — the backfill probe found zero Unlimited Plans in either database before this shipped.

**Indexes:** `(client_id, kind)`, `(client_id, expires_at)` for upcoming-expiry sweep, `(purchase_id) unique where not null` — one plan per sale, the index that decides a webhook-redelivery race — a **unique partial index `(client_id) WHERE kind='trial'`** — enforces the one-trial-per-client-ever invariant from `fe-client-features.md` §6.1 (a previously-purchased trial, active OR expired, blocks any further trial purchase; the purchase service catches the unique-violation and returns `409 trial_already_used`) . *(There used to be a unique partial index capping a client at one Activated Unlimited Plan, widened by ADR 0004 to one Activated package per Family with a PT sibling, plus a purchase-path cap of one Dormant plan. Migration 0093 dropped both indexes and the cap is gone: any number of packages may be Activated at once in either Family — `be/docs/adr/0010-several-packages-run-per-family.md`.)*

Promo Code tables (`promo_codes`, `promo_code_products`, `promo_code_redemptions`) live beside this table and are documented in full in `spec-pre-launch-batch.md` §9–§11 rather than repeated here — the model is the shipped one, not the used-count-plus-valid-from-window model an earlier draft of this document sketched.

### 4e. Schedule

**Lifecycle vs. event state.** Per §11, event state (`scheduled` → `ongoing` → `completed`) is time-derived. Admin-cancel is the only persisted state change. We therefore store only `lifecycle` (`active` / `cancelled`) on each schedule entity and **compute** event state at read time via `services/policy/event-state.ts`. This guarantees the timetable reflects reality immediately rather than waiting for a cron.

```
lifecycle = 'cancelled'                        → 'cancelled'
lifecycle = 'active' AND now < starts_at       → 'scheduled'
lifecycle = 'active' AND starts_at ≤ now ≤ ends_at → 'ongoing'
lifecycle = 'active' AND now > ends_at         → 'completed'
```

#### `classes` (class instances, §7b)

| Column | Type | Notes |
|---|---|---|
| id | uuid | PK |
| class_type_id | uuid | FK → class_types.id |
| instructor_id | uuid | FK → instructors.staff_user_id |
| location_id | uuid | FK → locations.id |
| starts_at | timestamptz | not null |
| ends_at | timestamptz | not null, CHECK ends_at > starts_at |
| capacity_online | int | not null, CHECK ≥ 0 — slots a client can self-book |
| capacity_waitlist | int | not null, default 0, CHECK ≥ 0 — how many members may stand in the class's line (`waitlist_entries`) once `capacity_online` is exhausted. Not a seat (`spec-waitlist.md` §1) |
| capacity_buffer | int | not null, default 0, CHECK ≥ 0 — reserve held back from self-booking (admin manual add / walk-in) |
| credit_cost | int | not null, CHECK ≥ 0 |
| package_rule_mode | enum `package_rule_mode` | not null, default `'all'` — the class's **Package rule** (`be/CONTEXT.md`): `all`, `only`, `except`; the packages named are rows of `class_rule_packages` |
| lifecycle | enum `lifecycle` | not null, default `'active'` — `active`, `cancelled` |
| cancelled_at | timestamptz | nullable |
| cancelled_by_staff_id | uuid | FK → staff_users.id, nullable |
| checkin_nag_sent_at | timestamptz | nullable — when the check-in nag went out (§5 `sendCheckInNags`); stamped as it is claimed, so it goes out once |
| created_at | timestamptz | not null |
| created_by_staff_id | uuid | FK → staff_users.id |

**Derived:** attendance capacity `= capacity_online + capacity_buffer` (`spec-waitlist.md` §1; the waitlist is not a seat). Computed at read time by `services/bookings/seats.ts`, never stored. CHECK that at least one of the three is > 0.

#### `class_rule_packages` / `class_series_rule_packages`

The catalogue class packages a class's (or a Class Series') Package rule names — the only ones it takes under `only`, the ones it refuses under `except`; empty under `all`. `(tenant_id, class_id | series_id, class_package_id)`, PK on the owner and package; the owner FK cascades, the `class_packages` FK restricts (a named package is archived, never deleted). Row-Level Security like every domain table (migration 0090). Written only by `services/schedule/package-rules.ts`; a series copies its rows onto every class it creates or extends.

#### `waitlist_entries`

A member's place in a class's line (`spec-waitlist.md` §3). Not a booking: it holds no seat and has spent nothing. Written only by `services/waitlist/`.

| Column | Type | Notes |
|---|---|---|
| tenant_id | uuid | not null; Row-Level Security like every domain table |
| id | uuid | PK |
| client_id | uuid | FK → clients.id |
| class_id | uuid | FK → classes.id |
| status | enum `waitlist_status` | not null, default `'waiting'` — `waiting`, `promoted`, `withdrawn` (the member left, or booked the class themselves), `removed` (staff removed them or booked them in, or the class was cancelled), `expired` (class started) |
| joined_at | timestamptz | not null; written as `clock_timestamp()` under the class lock, so the line's order is the order joins committed |
| resolved_at | timestamptz | when status left `waiting` |
| booking_id | uuid | FK → bookings.id; set exactly when `promoted` (CHECK) |
| resolved_by | text | `system`, `client`, or a staff id |
| classpass_reservation_id | text | nullable (migration 0154). Set on a **ClassPass waiting entry** (be/CONTEXT.md): a ClassPass booking that found the class full, written by `classPassBookClass` in `services/bookings/book.ts`. Promotion books it as a ClassPass booking with this reservation ID |

The line is `waiting` rows of one class ordered by `(joined_at, id)`; a position is counted at read time, never stored. A `waiting` row on a class that has started reads as expired before the sweep reaches it. **Indexes:** partial unique `(tenant_id, class_id, client_id) WHERE status = 'waiting'`; partial unique `(tenant_id, classpass_reservation_id) WHERE status = 'waiting' AND classpass_reservation_id IS NOT NULL`; `(tenant_id, class_id, status, joined_at)`; `(tenant_id, client_id, status)`.

**Indexes:** `(starts_at)` for timetable range queries, `(instructor_id, starts_at)`, `(location_id, starts_at)`, `(class_type_id)`, `(lifecycle, starts_at)`.

#### `workshops` (§7e, §19 — multi-day)

A workshop is the parent record. Day-level scheduling lives in `workshop_days`; pricing lives in `workshop_tiers`; a tier covers a subset of days via `workshop_tier_days`. Tier capacity is **derived**, never stored — it equals `min(day.capacity_online)` across the days the tier covers (`admin-restructure.md` §19c, `fe-client-features.md` §4.1).

| Column | Type | Notes |
|---|---|---|
| id | uuid | PK |
| name | text | not null |
| class_type_id | uuid | FK → class_types.id |
| cover_r2_key | text | nullable |
| description_html | text | rich text, sanitised on write |
| location_id | uuid | FK → locations.id, not null — workshops are workspace-scoped per `admin-restructure.md` §7e |
| lifecycle | enum `lifecycle` | not null, default `'active'` |
| cancelled_at, cancelled_by_staff_id | | nullable |
| created_at, created_by_staff_id | | not null |

No `starts_at` / `ends_at` on `workshops` directly — those are inferred from `workshop_days` (min/max). Removed from the parent so admin can add/remove days post-create without rewriting the parent envelope.

**Indexes:** `(location_id, lifecycle)`, `(lifecycle)`.

#### `workshop_days` (NEW — `admin-restructure.md` §19, `fe-client-features.md` §4.1)

One row per workshop session-day. The Schedule view auto-renders one tile per `workshop_days` row with a `Day N/M` chip per `admin-restructure.md` §7c. Capacity is decomposed identically to `classes`.

| Column | Type | Notes |
|---|---|---|
| id | uuid | PK |
| workshop_id | uuid | FK → workshops.id, on delete cascade |
| ord | int | not null — 1-based day index within the workshop |
| starts_at | timestamptz | not null |
| ends_at | timestamptz | not null, CHECK ends_at > starts_at |
| base_price_sgd | numeric(10, 2) | not null — informational reference for per-day pricing; actual purchase price comes from the selected tier |
| capacity_online | int | not null, CHECK ≥ 0 |
| capacity_waitlist | int | not null, default 0, CHECK ≥ 0 |
| capacity_buffer | int | not null, default 0, CHECK ≥ 0 |

**Indexes:** `(workshop_id, ord) unique`, `(starts_at)` for timetable range queries.

**CHECK:** `capacity_online + capacity_waitlist + capacity_buffer > 0`.

#### `workshop_images`

id, workshop_id (FK, on delete cascade), r2_key, ord (int).

#### `workshop_instructors` (M:N)

workshop_id, instructor_id, **PK** pair, both FKs, on delete cascade.

#### `workshop_tiers` (§19)

| Column | Type | Notes |
|---|---|---|
| id | uuid | PK |
| workshop_id | uuid | FK → workshops.id, on delete cascade |
| name | text | not null — e.g. "Full Event", "Day 1 only" |
| description | text | nullable |
| regular_price_sgd | numeric(10, 2) | not null |
| early_bird_price_sgd | numeric(10, 2) | nullable |
| early_bird_quota | int | nullable |
| early_bird_cutoff_at | timestamptz | nullable |
| ord | int | not null — display order |

**No `capacity` column** — tier capacity is derived at read time as `min(workshop_days.capacity_online)` across the tier's covered days (`workshop_tier_days` junction). See `lib/capacity.ts:getTierAvailability(tier_id)`.

**Indexes:** `(workshop_id, ord)`.

#### `workshop_tier_days` (NEW junction — `admin-restructure.md` §19)

Which days each tier grants access to. A "Full Event" tier covers all `workshop_days`; a "Day 1 only" tier covers just the first.

| Column | Type | Notes |
|---|---|---|
| workshop_tier_id | uuid | FK → workshop_tiers.id, on delete cascade |
| workshop_day_id | uuid | FK → workshop_days.id, on delete cascade |
| **PK** (workshop_tier_id, workshop_day_id) | | |

**Indexes:** `(workshop_day_id)` for reverse lookup (capacity recompute on day edit).

#### `pt_requests` (reshape — `admin-restructure.md` §9, `fe-client-features.md` §5.2)

Client-submitted intent to schedule a private session. Has no `location_id` (assigned only at scheduling). The system invariant is: **no `pt_sessions` row may exist without a matching `pt_requests` row** (FK `pt_sessions.pt_request_id`).

The simplified v1 flow has **no in-app back-and-forth** — all negotiation is on WhatsApp. Admin schedules (implicit approval) or cancels; no decline-with-note, no approval step. Instructor preference is NOT captured (admin assigns at schedule time, informed by `class_type_id`).

| Column | Type | Notes |
|---|---|---|
| id | uuid | PK |
| client_id | uuid | FK → clients.id — the submitting client |
| class_type_id | uuid | FK → class_types.id, not null — yoga style / focus area |
| session_type | enum `pt_session_type` | `1on1`, `2on1` |
| co_client_id | uuid | FK → clients.id, nullable — set for 2on1 when partner is already a member (resolved via /pt-sessions/partner-lookup at submit) |
| co_client_name | text | nullable — set for 2on1 when partner is not yet a member; admin creates the account before scheduling |
| co_client_email | text | nullable — same, for the not-yet-a-member case |
| message | text | nullable — free-form note from client |
| status | enum `pt_request_status` | not null, default `'pending'` — `pending`, `scheduled`, `cancelled_before_scheduled`, `cancelled_after_scheduled`, `attended` (mirrored from booking check-in) |
| expires_at | timestamptz | not null — `created_at + ttl` from `pt_booking_config` (sweep job, §5) |
| scheduled_pt_session_id | uuid | FK → pt_sessions.id, nullable, `ON DELETE restrict` (migration `0140`, #508) — set when status=`scheduled`. A session a request names is cancelled, never deleted |
| resolved_at, resolved_by_staff_id | | nullable — set on scheduled or either cancellation; staff id NULL for client-initiated / system (expiry) |
| cancel_source | `cancellation_source` | nullable — who cancelled it: `client`, `admin`, `instructor` or `system` (an expiry, a Complimentary Package's Remove). A pending request has no `cancellations` row, so this is how its reads tell a Remove — which names its admin in `resolved_by_staff_id` — from a staff cancel (#352, migration 0103). Null while live and on requests cancelled before it |
| created_at | timestamptz | not null |

**Indexes:** `(status, created_at desc)` — drives the `/admin/pt-requests` triage queue; `(client_id, status)` for client's own list; `(class_type_id)` for class-type filters; `(expires_at) WHERE status='pending'` for the expiry sweep.

**Workspace scope.** PT requests are workspace-agnostic per `admin-restructure.md` Overview — every admin sees the same triage queue regardless of the selected location.

#### `pt_request_slots` (1..N proposed slots per request)

Each row is one date+time-frame option the client put forward. Admin picks any one (or any negotiated alternative) at scheduling.

| Column | Type | Notes |
|---|---|---|
| id | uuid | PK |
| pt_request_id | uuid | FK → pt_requests.id, on delete cascade |
| proposed_date | date | not null |
| start_time | time | not null |
| end_time | time | not null, CHECK > start_time |

**Indexes:** `(pt_request_id)`.

#### `pt_sessions` (created when a PT request is scheduled by admin/instructor)

| Column | Type | Notes |
|---|---|---|
| id | uuid | PK |
| pt_request_id | uuid | FK → pt_requests.id, **not null, unique** — every session traces back to a request |
| instructor_id | uuid | FK → instructors.staff_user_id, not null |
| location_id | uuid | FK → locations.id, not null — assigned at scheduling time |
| starts_at, ends_at | timestamptz | not null, CHECK ends_at > starts_at — may differ from request's `preferred_*` after admin negotiation |
| session_type | enum `pt_session_type` | `1on1`, `2on1` — copied from request |
| capacity_online | int | not null, CHECK ≥ 0 — defaults from `session_type` (`1on1` → 1, `2on1` → 2) per `admin-restructure.md` §9 |
| capacity_waitlist | int | not null, default 0, CHECK ≥ 0 |
| capacity_buffer | int | not null, default 0, CHECK ≥ 0 |
| lifecycle | enum `lifecycle` | not null, default `'active'` — `active`, `cancelled`. PT sessions inherit the time-derived event state pattern (§4e header) since the request/decline/expire states are owned by `pt_requests`. |
| cancelled_at, cancelled_by_staff_id | | nullable |
| checkin_nag_sent_at | timestamptz | nullable — as `classes.checkin_nag_sent_at` |
| scheduled_at, scheduled_by_staff_id | | not null — who converted the request into a session |
| created_at | timestamptz | not null |

**Indexes:** `(instructor_id, starts_at)`, `(lifecycle, starts_at)`, `(pt_request_id) unique`.

#### `pt_session_clients` (M:N — supports 2-on-1)

pt_session_id, client_id, **PK** pair, FKs, on delete cascade.

#### `corporate_packages` (admin catalogue — surfaced to clients)

Corporate offerings (group/company sessions). Mirrors `pt_packages` shape but is purchased to **start a request**, not to grant credits.

id, name (text, not null), description (text, nullable), price_sgd (numeric(10,2), not null), status (enum `package_status` — `active`, `archived`), archived_at (nullable).

#### `corporate_requests` (request-driven flow — mirrors `pt_requests`, `admin-restructure.md` §9b)

Created automatically when a client buys a corporate package (no client form — negotiation happens over WhatsApp). The system invariant is: **a `corporate_sessions` row exists only by scheduling a `corporate_requests` row** (FK `corporate_sessions.corporate_request_id`).

Unlike `pt_requests`, the cancelled state is a **single** `cancelled` value (no before/after split), and there is **no `expires_at`** — a corporate request never auto-expires.

| Column | Type | Notes |
|---|---|---|
| id | uuid | PK |
| client_id | uuid | FK → clients.id, **on delete restrict** — the purchasing member |
| corporate_package_id | uuid | FK → corporate_packages.id, **on delete restrict** |
| status | enum `corporate_request_status` | not null, default `'pending'` — `pending`, `scheduled`, `cancelled`, `attended` |
| purchase_id | uuid | FK → purchases.id, **nullable**, on delete restrict — the Purchase that paid for it (migration `0110`), set by the webhook and by checkout's nothing-to-pay path. A full Refund of that Purchase cancels the request while it is `pending` (§14). At most one request per Purchase (migration `0137`): a second payment on it, or a second write at once, gets the request already made. Null on requests made before the link existed, and on a duplicate migration `0137` left without it (the request furthest along kept the Purchase). |
| message | text | nullable |
| scheduled_corporate_session_id | uuid | FK → corporate_sessions.id, **nullable** — set when status=`scheduled`. Deferred circular FK (see note below). |
| resolved_at | timestamptz | nullable — set on scheduled / cancelled / attended |
| resolved_by_staff_id | uuid | FK → staff_users.id, nullable |
| created_at | timestamptz | not null, default now() |

**Indexes:** `(status, created_at)` — drives the `/admin/corporate-requests` triage queue; `(client_id, status)` for the client's own list; `(tenant_id, purchase_id) unique where not null` — one request per Purchase.

#### `corporate_sessions` (created when a corporate request is scheduled by admin)

A scheduled corporate session. Carries a `corporate_request_id` back-reference so request and session stay in lockstep; `client_name` is derived from the linked request's member record (no freeform name — the old admin-direct-create path that took a freeform client name is removed).

| Column | Type | Notes |
|---|---|---|
| id | uuid | PK |
| corporate_request_id | uuid | FK → corporate_requests.id, **nullable** — deferred circular FK (see note). Set at scheduling. |
| main_instructor_id | uuid | FK → instructors.staff_user_id, not null |
| location_id | uuid | FK → locations.id, not null |
| room_id | uuid | FK → rooms.id, not null |
| client_name | text | not null — derived from the member record on the linked request |
| starts_at, ends_at | timestamptz | not null, CHECK ends_at > starts_at |
| lifecycle | enum `lifecycle` | not null, default `'active'` — `active`, `cancelled` (time-derived event state per §4e header) |
| cancelled_at, cancelled_by_staff_id | | nullable |
| scheduled_at, scheduled_by_staff_id | | not null |
| created_at | timestamptz | not null |

Supporting instructors are stored M:N (`corporate_session_instructors` — `corporate_session_id`, `instructor_id`, **PK** pair, FKs on delete cascade). Room + instructor conflicts are checked at schedule time, reusing the existing corporate-session create logic.

**Circular FK note.** `corporate_requests.scheduled_corporate_session_id` and `corporate_sessions.corporate_request_id` reference each other. Both are declared `DEFERRABLE INITIALLY DEFERRED` so the schedule transaction can insert the session, then update the request, within one tx. **Migration:** `0010_corporate_requests.sql`.

### 4f. Availability — REMOVED in v1

Per `admin-restructure.md` §8: the Availability system has been removed. PT scheduling now flows from client-submitted `pt_requests` (§4e), and the scheduling service simply checks for instructor conflicts against existing `classes`, `workshops` (via `workshop_days`), and confirmed `pt_sessions` at the moment of admin approval — no stored availability calendar.

The previously-specified `instructor_availability_recurring` and `instructor_availability_oneoff` tables are **dropped** during the reshape. The `routes/portal/admin/availability.ts` and `routes/portal/instructor/availability.ts` route files are removed; the `services/availability/*` folder is removed; conflict-checking lives in `services/pt-sessions/schedule.ts:checkInstructorConflict(instructor_id, starts_at, ends_at)`.

### 4g. Bookings, Cancellations, Check-ins

#### `bookings` — polymorphic (class | workshop | pt)

| Column | Type | Notes |
|---|---|---|
| id | uuid | PK |
| client_id | uuid | FK → clients.id |
| kind | enum `booking_kind` | `class`, `workshop`, `pt` |
| class_id | uuid | FK → classes.id, nullable — set when kind=`class` |
| workshop_id | uuid | FK → workshops.id, nullable — set when kind=`workshop` |
| workshop_tier_id | uuid | FK → workshop_tiers.id, nullable — set when kind=`workshop` |
| pt_session_id | uuid | FK → pt_sessions.id, nullable — set when kind=`pt` |
| client_package_id | uuid | FK → client_packages.id, nullable — null for workshops (paid via Stripe directly) |
| applied_promotion_id | uuid | FK → promotions.id, nullable — frozen at purchase when a workshop promotion resolved; null for class/PT bookings (where the promotion already froze onto the `client_packages` row used to book) |
| applied_promo_code_id | uuid | FK → promo_codes.id, restrict, nullable — same freeze as `client_packages.applied_promo_code_id`, for a workshop booking bought with a code |
| list_price_sgd | numeric(10, 2) | required for kind=`workshop`, null otherwise — the tier's price at purchase, frozen (`spec-pre-launch-batch.md` §15). Class and PT bookings are paid for by a package and their money stays on that row. |
| amount_paid_sgd | numeric(10, 2) | required for kind=`workshop`, null otherwise — what was actually charged, including 0 for a free tier or a comp grant read as a 100% discount |
| state | enum `booking_state` | `confirmed`, `cancelled`, `no_show` |
| credits_or_sessions_used | int | nullable — null for workshops + unlimited |
| refund_outcome | enum `refund_outcome` | `credit_returned`, `session_returned`, `stripe_refunded`, `forfeited`, `n_a` |
| check_in_state | enum `checkin_state` | `pending`, `attended`, `no_show`, `n_a` (workshops) |
| qr_token | text | unique, not null — encoded into QR |
| code | text | unique, not null — `RT-` + 6 Crockford-base32 chars (e.g. `RT-A4F2K9`); see §7 Per-booking codes for alphabet + lookup rules |
| purchase_id | uuid | FK → `purchases`, unique where not null — set only on a workshop booking, whose booking IS the purchase. Null for class and PT bookings, which a plan paid for (#92) |
| source | enum `booking_source` | `direct` (default, every booking made through ReserveToday) or `classpass` — a **ClassPass booking**: a class seat ClassPass paid for, with no package and 0 credits used (#408) |
| classpass_reservation_id | text | nullable — ClassPass's reservation ID, set exactly when `source` = `classpass`; unique per Tenant where not null (`bookings_classpass_reservation_unique`), so one reservation books once. CHECK `bookings_classpass_shape`: a ClassPass booking is a class booking with no `client_package_id` |
| booked_at | timestamptz | not null |
| cancelled_at | timestamptz | nullable |
| class_moved_at | timestamptz | nullable — when the studio changed the start time of the class under this confirmed booking. Set, the member may cancel free until the class starts and it does not count toward the cap; never cleared |

Workshop bookings cover **the tier**, not individual days. Per-day attendance / waitlist offerings are derived: the tier's `workshop_tier_days` rows enumerate which days the booking grants access to. Per-day capacity counts are computed by joining `bookings → workshop_tier_days` and counting confirmed rows whose tier covers that day. See `lib/capacity.ts:getWorkshopDayBookedCount(workshop_day_id)`.

**CHECK constraints (kind-specific FK presence):**
- kind=`class` → class_id NOT NULL, workshop_id NULL, pt_session_id NULL
- kind=`workshop` → workshop_id NOT NULL, workshop_tier_id NOT NULL, class_id NULL, pt_session_id NULL
- kind=`pt` → pt_session_id NOT NULL, class_id NULL, workshop_id NULL

**Indexes:**
- `(client_id, booked_at desc)` for "view own bookings"
- `(class_id, state)` for class roster + capacity count
- `(workshop_tier_id, state)` for tier capacity count + per-day count via join
- `(pt_session_id)` unique partial where kind=`pt` (one booking per PT session for 1-on-1; for 2-on-1 multiple bookings tied via pt_session_clients)
- `(qr_token) unique`, `(code) unique`
- `(check_in_state)` for "pending check-in" surfacing (§11)
- `(purchase_id) unique where not null`

#### `cancellations` (drives §4 cap calculation)

| Column | Type | Notes |
|---|---|---|
| id | uuid | PK |
| booking_id | uuid | FK → bookings.id |
| client_id | uuid | FK → clients.id (denormalised for query) |
| kind | enum | `class`, `pt` (workshops not represented; admin-cancel still logged but excluded) |
| source | enum | `client`, `admin`, `instructor`, `system` (a Void, a Remove, a Package rule change; #350), `classpass` (ClassPass's cancellation email for a ClassPass booking, refund outcome `n_a`; #412, migration 0125) — only `client` counts toward the cap |
| cancelled_by_staff_id | uuid | FK → staff_users.id; the staff member behind an `admin` / `instructor` cancel, null for `client`, `system` and rows before #350 |
| was_within_window, was_within_cap, refund_fired | boolean | not null |
| late_cancel | boolean | Whether it stands as a **Late cancel** (be/CONTEXT.md § Booking status); false once staff return the credit. Null on rows before migration 0167, read from the outcome instead |
| cancelled_at | timestamptz | not null |

**Indexes:** `(client_id, cancelled_at)` — primary query is "count where source='client' AND cancelled_at >= cycle_anchor."

#### `check_ins`

id, booking_id (FK), checked_in_at, checked_in_by_staff_id (FK), method enum (`qr`, `code`, `manual`).
**Indexes:** `(booking_id) unique` — at most one check-in per booking.

#### `booking_status_changes` (migration 0167)

A class or private session booking's **Status history**: one row for every change of its Status, whoever or whatever made it, written by `services/bookings/status-history.ts` in the same transaction as the change and never edited. `check_ins` loses a mark that is taken back, and `audit_log` holds only which route staff called.

tenant_id, id, booking_id (FK, `ON DELETE cascade` — the booking's own history), from_status and to_status enum `booking_status` (`booked`, `attended`, `no_show`, `late_cancel`, `cancelled`; `from_status` null on the row that made the booking), method enum `booking_change_method` (`qr`, `code`, `manual`, `client_app`, `system`), actor enum `booking_change_actor` (`client`, `staff`, `system`), acted_by_staff_id (FK nullable), created_at (`clock_timestamp()`).
**Indexes:** `(booking_id, created_at)`, and one per other FK. Row-Level Security like every Tenant-scoped table.

Nothing was backfilled. A booking from before it reads what its `check_ins`, `cancellations` and `credit_movements` rows still say, and no name where they give none; an imported visit's check-in names the studio's owner as a stand-in (mindbody-import), so it is not read as one.

#### `scan_refusals`

tenant_id, booking_id (PK, FK `ON DELETE cascade`), code (the refusal's error code), refused_at. The last time the desk refused a booking's QR or typed code, for the member's open QR (be-client § `/bookings/:id/attendance`). One row a booking, overwritten, so it never grows past the bookings; kept apart from the booking, which a refused scan leaves as it was. Row-Level Security like every Tenant-scoped table.

### 4i. Ledger

#### `manual_adjustments` (§16d)

id, client_id (FK), client_package_id (FK), delta (int, signed), reason (text, not null), acted_by_staff_id (FK), created_at.
**Indexes:** `(client_id, created_at desc)`, `(client_package_id)`.

**App-level invariant:** rejecting adjustment if it would drive `client_packages.credits_or_sessions_remaining` below zero. Enforced in service layer + DB trigger as defence-in-depth.

#### `credit_movements` (#353, migration 0103)

A package's **Credit history**: one row for every change to its balance, and for every forfeit that left it unchanged, written by the credit ledger (`services/packages/ledger.ts`) in the same transaction as the change. `manual_adjustments` stays the free-text audit beside it.

tenant_id, id, client_id (FK), client_package_id (FK, `ON DELETE cascade` — the package's own history), booking_id (FK nullable, `ON DELETE set null` — the booking it was for), cause enum `credit_movement_cause` (`opening`, `booked`, `returned`, `kept`, `no_show`, `expired`, `adjusted`, `pt_requested`, `pt_returned`), delta (int, signed — what this row did to the stored balance; 0 for `kept`, `no_show`, `expired`, `opening` and a staff edit that moves no credits), balance_after (int, nullable — the stored balance after it; null on an Unlimited Plan), actor enum `credit_movement_actor` (`member`, `staff`, `system`), acted_by_staff_id (FK nullable), note (text — a staff adjustment's reason; staff-only), created_at (`clock_timestamp()`, so two movements in one transaction keep their order).
**Indexes:** `(tenant_id, client_package_id, created_at)`, and one per FK. Row-Level Security like every Tenant-scoped table.

| Cause | Written by | Booking |
|---|---|---|
| `booked` (−n) | a class booking (member, staff, waitlist Promotion), a manual PT seat | yes |
| `returned` (+n) | a cancel that returns the credit or session — member in time, staff Return credit, a whole-class cancel, a Void / Remove / Package rule change (`system`), a scheduled PT session's cancel | yes |
| `kept` (0) | a Late cancel, an over-cap cancel, a staff Keep credit | yes |
| `no_show` (0) | staff marking a No-show, each time; the Credit history reads out only the one that stands | yes |
| `expired` (0) | the expiry sweep (nightly, or run early for one member on the booking path); `balance_after` is what the package still held | no |
| `adjusted` (±n or 0) | every staff edit on the profile, and a package staff add (`recordAdjustment`); `note` is its reason | no |
| `pt_requested` (−n) / `pt_returned` (+n) | a PT request's debit and the sessions a pending request returns (cancel or expiry); a PT type change | no |
| `opening` (0) | migration 0103, once, for every package a member held then | no |

Movements before migration 0103 are not invented: its `opening` row is where a package's history starts ("History from …"); a package bought later starts at its purchase. A Refund's Void deactivates a package without a movement (its future bookings' returns are recorded). Reads: `GET /me/packages/:id/credit-history` (be-client) and `GET /portal/admin/clients/:id/packages/:pid/credit-history` (be-portal), both through `services/packages/credit-history.ts`.

#### `audit_log`

id, actor_staff_id (FK, nullable for system events), actor_type enum (`staff`, `system`), action text (e.g. `class.cancelled`, `client.suspended`, `staff.archived`), target_table text, target_id uuid, payload jsonb, created_at.
**Indexes:** `(target_table, target_id, created_at desc)`, `(actor_staff_id, created_at desc)`, `(action, created_at desc)`.

UI surfacing is next phase (§19) but the table is populated this phase.

Rows are never deleted (prd §3.9, `docs/adr/0008-audit-rows-are-archived-not-deleted.md`). A member's permanent deletion anonymises the rows that named them (`services/clients/erase-audit-row.ts`); a studio's deletion moves its rows into `audit_log_archive`.

#### `audit_log_archive`

The audit trails of deleted studios: an `audit_log` row as it was, with `tenant_id` replaced by former_tenant_id, former_tenant_slug, former_tenant_name (plain values, no FK) and former_tenant_deleted_at. `actor_staff_id` has no FK. Platform data: no `tenant_id`, so no studio sweep reaches it; its own RLS (migration 0106) lets only a connection outside every Tenant context read it, only the deleted studio's own context insert into it, and nobody update or delete.
**Indexes:** `(former_tenant_id, created_at)`.

#### `stripe_payments`

id, payment_intent_id (text unique), amount_sgd, kind enum (`workshop`, `class_package`, `pt_package`, `corporate_package`, `merch`), client_id (FK), booking_id (FK, nullable), client_package_id (FK, nullable), status enum (`pending`, `succeeded`, `refunded`, `failed`), receipt_url (text, nullable — Stripe-hosted receipt; populated by `payment_intent.succeeded` webhook handler from `latest_charge.receipt_url`), method / card_brand / card_last4 / wallet (text, nullable — how it was paid, copied off the same charge's `payment_method_details` when the payment succeeds (#282); `method` is the provider's own type name, kept as text so a newly enabled method needs no code change; best-effort, so null means "not read"), provider enum (`stripe`; `paynow`, a PayNow Payment staff confirmed; `manual`, migration `0158`, a package staff added having taken the money themselves, whose `method` is the `card`, `paynow` or `cash` they picked — nothing may ask a provider about either of the last two), refunded_at (nullable), created_at.

**Payment method backfill.** Payments taken before #282 have no method. `npm run -s billing:backfill-methods [-- <studio-slug>]` (one-off, run where the database is, like `e2e:studio`) reads each succeeded or refunded payment with none from the account it was taken on, and skips — and counts — any on a provider account the studio no longer supplies.

**Offline method on `purchases`.** A Purchase with no payment behind it (a migrated sale) records how it was paid instead: `offline_method` enum (`cash`, `card`, `paynow`, `bank_transfer`, `other`), `offline_method_label` (the source system's own name for it) and `source_sale_id` (the source system's sale id). Null on every Purchase the platform took money for.

**Who sold a sale** (migration `0168`, #662; **Sold by** on screen, `processed_by` in the schema and the API). `processed_by` (enum `sale_processor`: `customer`, `staff`) and `processed_by_staff_id` (FK → staff_users, restrict) on `purchases`, and on `client_packages`, `bookings` and `merch_orders` for a sale that names no Purchase: an imported package or workshop place, and a free item a member ordered. `chosenProcessor` writes them together: a staff member is named exactly when one sold it. Both are nullable and nothing was backfilled, so a build from before them goes on inserting; the services are what require it of a Staff Sale. Null reads as the customer on a sale they made themselves, and as **Not set** on any other (`services/billing/sale-processor.ts`). When a Purchase is opened later for an imported sale (its Refund, or its member's deletion) the two are copied onto it.

**Lines on `purchases`** (migration `0111`, #382). `lines` jsonb, not null, default `[]`: what was in the sale, line by line, frozen when the Purchase opens and never recomputed. Each line is `{ description, quantity, listPriceSgd, discountSgd, discounts: [{ source: promotion | promo_code | early_bird | staff, id, label, amountSgd }], amountSgd }`, where `amountSgd = quantity × listPriceSgd − discountSgd` and the lines add up to `total_sgd`. A plan bought with a Cross-Location Add-On is two lines (the Add-On as its months at the studio's rate), and a plan line a discount took to zero stays as a line even though the provider is not sent one. Free sales that open a settled Purchase store their lines too, totalling 0.00. The checkout services build them beside the provider's lines (`services/billing/purchase-lines.ts`); `openPurchase` refuses lines that add up to anything but the total. Purchases opened before the column, and one the webhook opens for a session older than Purchases, have none. This is what a Receipt is built from.

**Bill to on `purchases`** (migration `0118`, #401). `bill_to` jsonb, nullable: `{ name, line1, line2, city, state, postcode, country }`, the member's chosen Billing details copied when the Purchase opens (`billToFor` in `services/billing-details`, passed through `createCheckoutSession` to `openPurchase`, and for a free sale through the checkout service to `openSettledPurchase`). Every member checkout names one (#402), except that a trial may name none (`billToForPackage` in `services/packages/checkout.ts`). A copy, not a foreign key, so editing or deleting the set later changes nothing, and a resumed part payment keeps it. Null only on such a trial, and where no member checkout opened the Purchase (every Purchase before #401, the legacy webhook fallback, imports). Emptied with the member on permanent deletion.

**Merch purchases.** A `kind='merch'` payment records the money and nothing else: no `client_packages` row and no booking — the delivered thing is the `merch_orders` row (§4b) and the item is handed over at the studio. `booking_id` and `client_package_id` stay NULL, so a refund of one unwinds to `stampRefunded` alone.

**Corporate purchases.** A `kind='corporate_package'` payment is recorded on `checkout.session.completed` like any other, but unlike `class_package` / `pt_package` it does **not** insert a `client_packages` row (corporate buys grant no credits — the resulting `corporate_requests` row is the entitlement). `client_package_id` stays NULL. See §4e `corporate_requests` and the webhook flow in §6b.

**Indexes:** `(payment_intent_id) unique`, `(client_id, created_at desc)`.

`receipt_url` is the provider's own receipt for the charge, kept on the row as evidence. The member's receipt is the studio's own **Receipt** below, not this link.

#### `receipts` (#380, migration 0112)

tenant_id (uuid not null, FK → tenants), id (uuid PK), purchase_id (uuid not null, FK → purchases.id restrict), client_id (uuid nullable, FK → clients.id restrict; nullable for permanent deletion only), number (integer not null), display_number (text not null — the prefix and the zero-padded sequence as issued, `R-000123`), issued_at (timestamptz not null, default now()), seller_name (text not null), seller_business_name (renamed from seller_legal_name by migration 0115), seller_registration_number, seller_address, seller_footer (text, nullable), seller_email (text, nullable — the studio's contact email, its reply-to address `tenant_settings.mail_reply_to` as of issue, read through `current_tenant_mail_identity()`; #403 / migration 0119), buyer_name, buyer_email (text, nullable), bill_to (jsonb, nullable — the Purchase's `bill_to` as of issue, #401 / migration 0118; null reads as the buyer's name and email under "Bill to"), kind (purchase_kind not null), lines (jsonb not null — the Purchase's lines, in the shape above), subtotal_sgd (numeric(10,2) — the sum of quantity × List Price), discount_sgd (numeric(10,2)), total_sgd (numeric(10,2) — the Purchase's frozen total), payments (jsonb not null, default `[]` — `{ method, cardBrand, cardLast4, wallet, amountSgd, paidAt }` for each succeeded or refunded payment, oldest first; empty for a $0 Purchase), refunded_at (timestamptz, nullable).

The studio's own record of one completed Purchase. **A snapshot, never recomputed**: the studio's display name (`tenant_settings.display_name`, else `tenants.name`), the member's name and email, the lines, totals and payments are copied on at issue, and nothing is joined back when it is read. A Purchase that opened before it had lines gets one line under its item name for the whole total. No tax line and nothing derived from the total. Written only by `issueReceipt(tx, tenantId, purchaseId)` (`services/receipts/issue.ts`), inside the transaction that settles the Purchase; idempotent per Purchase. Wired to every settle path (#385): the webhook, for every kind, once the payment that brings the Balance to zero is banked (so a Part Payment's Receipt lists every payment), and `openSettledPurchase`, which every free path opens its Purchase through. Never for a free package with no sale behind it, an Open or Abandoned Purchase, or a migrated one. **A Refund stamps it** (#392): `markPurchaseRefunded`, the write that flips the Purchase to `refunded` once every payment is back, calls `stampReceiptRefunded` in the same transaction, which sets `refunded_at` to that transaction's time where it is still null and changes nothing else, so a Purchase paid across two cards gets its one stamp when the second refund lands and a redelivered `charge.refunded` never moves the date. An Abandoned Purchase has no Receipt to stamp. **The backfill** (#394): `npm run -s receipts:backfill [-- <studio-slug>]` (`services/receipts/backfill-cli.ts`, one-off, run where the database is; when, in `deployment.md` § Receipts for sales made before Receipts) issues a Receipt through `issueReceipt` for every paid or refunded Purchase with none, except a migrated one (`source_sale_id`), in `coalesce(settled_at, created_at)` order, so its numbers continue the studio's sequence, each dated when its sale was paid (`issueReceipt`'s `issuedAt`). A refunded one is stamped with the latest `stripe_payments.refunded_at` of its payments. It sends no email. One transaction per studio, as `booking_app` in that studio's Tenant context. A second run issues nothing. **Business details (#391, migration 0113; #398, migration 0115)** are five `tenant_settings` columns the studio owns: `business_name` (text not null), `receipt_prefix` (text not null, default `R`), `receipt_registration_number`, `receipt_address`, `receipt_footer` (text, nullable). The **Business name** is the one name the studio trades under; it replaced `receipt_legal_name`, which migration 0115 carried into it (else the display name, else `tenants.name`, the Domain name) before dropping it. Its trigger `tenant_settings_business_name` fills a row written with no Business name the same way, so a restore through migration 0038's writer is never nameless. Set by the studio's admin (`PUT /portal/admin/settings/business-details`) or by the super portal at creation (`business_details` on `POST /platform/tenants`; a blank or absent Business name is the Domain name), checked by `cleanBusinessDetails` (`services/tenants/business-details.ts`): the Business name is required, trimmed, at most 200 characters. `issueReceipt` numbers the Receipt under the prefix as it stands (`display_number`, frozen) and copies the other four onto `seller_business_name`, `seller_registration_number`, `seller_address`, `seller_footer`, so a later edit, rename or prefix change reaches only the Receipts issued after it, and the sequence never restarts. They are printed on every Receipt, so `booking_app` holds SELECT on them as on the branding columns (`src/db/roles.ts`). The studio archive carries them beside migration 0038's settings reader, and a restore writes them back; an archive exported before they existed leaves the studio's own, and one exported before #398 has its Legal name (and each Receipt's) read as the Business name (`transfer-upgrade.ts`).

**Indexes:** `(tenant_id, purchase_id) unique` — one Receipt per Purchase, which is what makes a redelivery or the confirmation page's fallback find the one already issued; `(tenant_id, number) unique`, `(tenant_id, display_number) unique`, `(tenant_id, client_id, issued_at)`, and `purchase_id`, `client_id` for their foreign keys. Row-Level Security like every domain table (written in the migration as well as swept). Permanent deletion keeps the row with `client_id`, `buyer_name` and `buyer_email` emptied (`member-tables.ts`), and a member's data export carries their Receipts. In the studio archive, restored with the same numbers.

**One Receipt design.** Every place a Receipt is shown — the PDF, the confirmation email, the member's Receipt page in fe-client and the admin's in fe-portal — draws from one source in `services/receipts/`, since the three apps share no code. `document.ts:receiptDocument(receipt, studio)` (pure) decides what a Receipt says, in what order and in what words; `receiptStudio(receipt)` reads the studio's logo as of now, and its display name, the logo's alternative text. Everything else printed is as issued. Since #403 it is laid out as a business receipt (the Stripe-style reference spec #397 approved), top to bottom: the title "Receipt" with the studio's logo top right, or its Business name in the logo's place; the facts, Receipt number, Date paid (the day of the last payment; Issued on for a S$0.00 Receipt) and Registration only where the studio has a registration number; two columns, the studio (Business name, address a line each, contact email `seller_email`) and **Bill to** (the `bill_to` name, its address a line each with the country by name, and the member's email; where `bill_to` is null, the member's name and email); the headline `S$150.00 paid on 16 Sep 2026` with a PAID or REFUNDED marker and `Refunded on {date}`, or "No payment: nothing was due."; the lines (Description, Qty, Unit price, Amount at List Price × quantity, each discount under its line, a promo code as "Promo code {code}"); Subtotal, Discount when non-zero, Total and **Amount paid**; the **Payment history** (Payment method, Date, Amount paid; absent where nothing was paid); the studio's footer note; the platform's credit. No tax rows, no Tax column and no invoice number: a Receipt has neither. `theme.ts` holds the colours (`RECEIPT_COLORS`, the email palette's neutrals) and the platform credit. Two renderers only lay the document out: `pdf.ts` for paper and `html.ts` for screens. `receiptHtml` is the email's block, and `receiptHtmlPage` goes out as the `html` on `GET /me/receipts/:id` and `GET /portal/admin/receipts/:id`, which both apps frame (sandboxed, no script) instead of laying out fields, so a wording or style change is made once, here. Both renderers draw a sheet of A4 with 20 mm of margin and the footer at its foot: the PDF's pages, and on screen a sheet of 794 by 1123 px at every width, phones included, and longer where the lines run past a page; it prints as A4. Where the page is narrower than the sheet, both apps scale the whole sheet down to fit, as a PDF preview is, marking the page's body `data-framed` and reading the sheet's width from its `min-width` (`receipt-document.tsx`); nothing on it reflows. Unmarked, as in a tab opened before the apps did so, it narrows with its frame. Printing that page prints the sheet alone on one A4 page, made smaller where it is longer than a page. The email's block is a card with no page size; the page holds that same markup, and its own `<style>` makes the sheet of it. The HTML is table-based and inline-styled like the rest of the email (`mail/layout.ts`), escapes every value, and carries the platform's mark as styled boxes, since email clients drop SVG. The two columns are inline blocks, side by side where they fit and one under the other on a phone. The facts' and the totals' labels carry `data-text="label"`, so the email's plain text (`htmlToText`) reads `Receipt number: R-000123`, `Total: S$150.00` and `Amount paid: S$150.00`, and table cells are spaced so a Payment history row reads `Visa •••• 4242 16 Sep 2026 S$150.00`.

**The Receipt as a PDF (#386).** `receiptPdf(receipt): Promise<Buffer>` (`services/receipts/pdf.ts`) is the one renderer: the member's download (`GET /me/receipts/:id/pdf`), the admin's (#389) and the confirmation email's attachment (#387) all call it, and `receiptPdfFilename` names the file after the number (`R-000123.pdf`). Generated on request and **never stored**: there is no object in R2 to keep in step with a Receipt that cannot change. Drawn in-process with **PDFKit** (pure JavaScript, its standard Helvetica, nothing to install in the image), so there is no headless browser on the host. It prints the document **One Receipt design** describes, in that order (#403): "Receipt" with the logo or Business name top right, the facts, the studio and Bill to side by side, the headline with its PAID or REFUNDED marker and **Refunded on {date}**, the lines, the totals ending in Amount paid, the Payment history, the studio's footer note. The lines and the Payment history break across pages, each repeating its column headings on the page it continues on, so any number of lines or payments paginates rather than overflowing (INV-101). Column headings are set in sentence case and the markers unspaced, so the text a reader (or `unpdf`) copies out reads as the words printed; a name, an email or an address line that would not fit its column is set smaller rather than wrapped, so each stays one run of text. It is the studio's document, and the platform is credited, not the issuer: there is no band across the top (#403 removed it), only a footer on every page with the ReserveToday mark (drawn as vector shapes from `fe-client/public/brand/platform-mark.svg`, so a Receipt without a studio logo embeds no image), "Powered by ReserveToday · reservetoday.app", and "R-000123 · Page 1 of 2", so a page printed alone still names its Receipt. The PDF's Creator and Producer are ReserveToday. It lays out `receiptDocument` in `RECEIPT_COLORS`, the document and colours the HTML draws. One thing comes from `tenant_settings` as of render, not from the snapshot: the studio's logo. The name in its place, the seller block and the PDF's Author are the Business name as issued (`seller_business_name`, else `seller_name` on a Receipt issued before #398 that carried none). The PDF's creation date is the Receipt's `issued_at`, so one Receipt always gives the same bytes. **The logo can never fail the PDF** (`services/receipts/logo.ts`): it is fetched through `lib/outbound.ts` as vendor `logo` with a 3 s deadline, over https, from an address on the public internet and following no redirect (`APP_ENV=development` may also use http and its own local host), capped at 2 MB and, for a PNG, which PDFKit unpacks, 2 million pixels (4096 × 4096 for a JPEG, which it does not), and taken only as a PNG (its header, palette and every row checked first, since PDFKit decodes one in a callback nothing can catch) or a JPEG; anything else — no logo, a bad address, a refusal, a timeout, a page that is not an image, a larger picture — draws the name alone. An upload is held to the same check, so a logo over the limit that was stored before it stays on the apps and emails and is replaced by the name on the PDF until a smaller one is uploaded. Standard fonts carry Latin text only (WinAnsi): a name in another script prints imperfectly until a font is embedded.

#### `receipt_counters` (#380, migration 0112)

tenant_id (uuid PK, FK → tenants), next_number (integer not null, default 1). The studio's next Receipt number. `issueReceipt` makes the row on the studio's first Receipt, takes it `FOR UPDATE`, asks once more under the lock whether the Purchase already has a Receipt, and only then takes the number and adds one. So two settlements at once never share a number, a delivery that loses a race spends none, and one that rolls back hands its number back with everything else. Not a Postgres sequence: a sequence is not per Tenant and leaves a gap on every rollback. In the studio archive like every domain table, so a restored studio carries on numbering where it left off. Row-Level Security like every domain table.

#### `client_billing_details` (#399, migration 0116)

tenant_id (uuid not null, FK → tenants), id (uuid PK), client_id (uuid not null, FK → clients, restrict), name (text not null), line1 (text not null), line2 (text), city (text not null), state (text), postcode (text not null), country (text not null, default `'SG'`, ISO 3166-1 alpha-2), is_default (boolean not null, default false), created_at, updated_at. A member's **Billing details**: up to three name-and-address sets they keep at the studio. `services/billing-details/billing-details.ts` is the only writer: it holds the cap of three under a `FOR UPDATE` on the member's `clients` row, makes the first set the default, unsets the old default before setting a new one, and on deleting the default promotes the most recently added set left. Field rules (required, lengths — name, line 1 and line 2 at most 200, city and state 100, postcode 20 — and a country ISO 3166 names) are the service's, refused `400 invalid_request` with a sentence. **Indexes:** `client_id` for its foreign key, `(tenant_id, client_id, created_at)`, and a partial unique `(tenant_id, client_id) WHERE is_default` — never two defaults. Hard-deleted: a Purchase copies the set it is billed to. Deleted with the member on permanent deletion (`member-tables.ts`) and in their data export. Row-Level Security like every domain table.

#### `tenant_payment_credentials` (#100)

tenant_id (uuid PK, FK → tenants.id on delete cascade), provider (text, not null, default `'stripe'`), account_id (text, not null), secret_key_sealed (text, not null), webhook_secret_sealed (text, not null), webhook_endpoint_id (text, nullable — the endpoint the platform created on the studio's account, #294; null on rows saved before then), created_at, updated_at.

A studio's **own** payment-provider account: its credentials, so every call on that studio's behalf is made against that account rather than the platform's. Not Stripe Connect — there is no connected account and no `Stripe-Account` header; an account here is a *key*. See `be/docs/adr/0013-tenant-supplied-payment-credentials.md`.

**A Tenant with no row here takes no online payments** (#293, `be/docs/adr/0007-every-studio-sells-on-its-own-account.md`): its checkouts are refused `409 payments_not_configured` before a Purchase opens, and only $0 purchases — which never reach the provider — go through. There is no platform account to fall back to.

**Both secrets are sealed** (AES-256-GCM, `be/src/lib/secret-box.ts`) with `PAYMENT_CREDENTIALS_KEY` from the environment, so a database backup is not a set of live payment keys. `account_id` is deliberately *not* sealed: it names the account rather than opening it, and it is the only thing the super portal ever shows back. No route returns either secret, masked or otherwise.

**Two doors, and only two.** Writes run inside `withTenant`, under the same Row-Level Security policy every other tenant-scoped table carries (migration 0067). Reads go through the owner-owned `tenant_payment_credentials_for(tenant_id)` — because the callers have no Tenant context to open: a background job has no request, and a webhook cannot open one until it knows whose delivery it is holding. The super portal's list reads `tenant_payment_accounts()`, which returns tenant ids and account ids and no sealed value at all.

### 4j. Content

#### Email copy (no table)

**Every email is rendered from code when it is sent.** `services/notifications/email-copy.ts` holds the words, one entry per slug in `STUDIO_EMAILS` (`switches.ts`), so an email with no copy does not compile. Nothing is stored per studio: a wording change reaches every studio's next email with no data migration. The studio's name and logo (`tenantMailIdentity`) and its two apps' origins (`requireTenantUrl`, from its Slug) are read on each send, so a renamed studio needs nothing rewritten. An environment that configures no origin for an app makes the send throw rather than mail a dead or borrowed link.

**One structure.** An email is an `EmailSpec` (`services/notifications/render.ts`), plain text in named slots that are always drawn in one order: heading (what happened), greeting, at most one short line, the details box, the outcome in money or credits, one button, fine print. A second link exists only on the workshop and trial confirmations. The copy never writes markup, every value is escaped in the renderer, and an empty slot is not drawn. `services/mail/layout.test.ts` holds every email to it, the super portal's two included.

**One date format**, `services/notifications/email-dates.ts`, matching the member app: "Thu, 12 Jun, 4:00 pm" for a time, "Tue, 24 Nov 2026" for a day that can be months out, on the studio's clock.

What each email is given by its sender is `TEMPLATE_VARIABLES` (`variables.ts`), and `email-copy.test.ts` fails when the copy reads a name that is not listed or leaves a listed one unread. There is no `welcome`, `referral_credited`, `pt_session_declined`, `workshop_waitlist_promoted` or `classpass_overbooked`: nothing sends any of them.

#### `email_templates` (unused)

id, slug (text unique per Tenant), subject (text), body_html (text), updated_at, updated_by_staff_id (FK). The copy each studio was given when it was created, from before emails were rendered from code. **Nothing reads or writes it; dropping it is a later deploy** (migrations/README.md rule 0: the build before this one reads it, and must stay able to be rolled back to). After such a rollback a studio created since has no rows, and that older build cannot send its mail until the deploy rolls forward. When the table goes, `db/seed/email-copy.ts`, `db/seed/email-templates.ts` and the tests of the migrations that rewrote it (0105, 0108, 0109, 0114, 0117, 0138, 0139) go with it: the first two hold the old wording for those tests only.

**The booking and cancellation emails (#359).** Sent after the action commits, never able to undo or fail it: a send fault is a failed `email_log` row, and a failed read is reported (`shared/logger.ts`) and swallowed — the same contract as the purchase confirmations. Composed sentences live in `services/notifications/booking-email.ts` (pure), the reads and sends in `send-booking-email.ts`.

| Slug | Sent by | To | Says |
|---|---|---|---|
| `class_booking_confirmed` | `services/bookings/book.ts`, member or staff booking (a waitlist promotion sends `class_waitlist_promoted` instead; staff adding to a class that has started sends nothing); `services/waitlist/staff.ts`, staff's Add to class inside the Cancellation Window | the member | `credits_line`: the credits used and what remains, or that an Unlimited Plan covered it |
| `class_cancelled_credit_returned`, `pt_cancelled_session_returned` | `services/bookings/cancel.ts` (a member's own cancel whose refund fired), and a member leaving a manual session in time (`pt-sessions/manual.ts`) | the member | `refund_line`: what came back |
| `class_cancelled_forfeited`, `pt_cancelled_forfeited` | `services/bookings/cancel.ts` (a member's own cancel that spent something and kept it, in place of the returned email), a member leaving a manual session past the cap (`pt-sessions/manual.ts`), and a member cancelling their own scheduled request past the cap (`pt-sessions/cancel.ts`, in place of `pt_request_cancelled`, NTF-60) | the member | `reason_line`: `policy/evaluate-cancellation.ts:forfeitLine`, the window, the cap or both. A cancel that spent nothing (an Unlimited Plan) sends none |
| `pt_request_submitted` | `services/pt-sessions/request.ts`, after the request commits (`notifications/send-pt-request-email.ts`) | the requester | `starts_at`: every time the member proposed, as typed; `instructor_name` is "the studio", as a request names none |
| `pt_session_approved` | `services/pt-sessions/schedule.ts`, after the schedule commits | every member the session booked (the requester and a 2-on-1 partner) | the instructor, the Location, the time and a link to their bookings |
| `pt_request_expired` | `services/pt-sessions/cancel.ts:cancelPtRequest`, when `expireStaleSessions` ends a pending request (not a Remove, not a member's own cancel) | the requester | the times they had proposed; `refund_line`, the sessions the package took back (empty where a Refund had Voided it, which takes none) |
| `admin_cancel_class` | `services/bookings/cancel-class.ts`, admin or main-instructor cancel, and each unbooked class a series end cancels (`services/schedule/series.ts`) | every member booked, and every member still waiting in its line (spec-waitlist §6), once each | `refund_line`: the credits returned, or that the booking used none; to a waiting member, that their place in line took nothing from their package |
| `admin_cancel_pt` | `services/pt-sessions/cancel.ts` → `manual.ts`, staff cancelling a manual session | every member seated | `refund_line`: the session returned |
| `admin_cancel_workshop` | `services/workshops/cancel.ts` | every attendee | `amount_paid` in `sgdText` form; nothing is refunded automatically (#272), so it says the refund is being arranged |
| `pt_request_cancelled` | `services/pt-sessions/cancel.ts`, a member's request cancelled before or after scheduling by the member, an admin or the instructor (not an expiry or a Remove) | the requester, and a 2-on-1 partner | `session_line`, and `refund_line` only when sessions came back |
| `checkin_nag` | the `sendCheckInNags` job (§5) | the Instructor alone (their bell already lists it for Admins); every active Admin only when the Instructor is archived | the session, its date and the members still unmarked |
| `credit_expiry_reminder` | `services/packages/expire.ts:sendLapsingAlerts` | the member | `remaining_line`, composed with `notifications/purchase-email.ts:contentsLine` |

**What staff did to a booking, a payment or an account** is sent by `services/notifications/send-notices.ts`. All of these are on by default. The same file sends `purchase_refunded` for a refunded Purchase with no package behind it (`billing/refunds.ts`: a workshop place, Merch, a standalone Add-On, a corporate package). `pt_session_approved` also goes to members staff put on a session: a manual session, a member added to one, a partner joining on a type change.

| Slug | Sent by | To | Says |
|---|---|---|---|
| `booking_cancelled_by_studio` | `services/bookings/cancel.ts`, a staff cancel of one booking (`/bookings/:id/cancel`, source `admin` or `instructor`, #320); `services/pt-sessions/manual.ts`, a member staff take off a manual session, and the 2-on-1 partner whose place ends with the requester's booking on such a cancel or on a Refund | the member | the studio cancelled it, the class still runs, and whether the credits (sessions) were returned or kept, or that it used none; on a ClassPass booking, to ask ClassPass about its credits |
| `class_changed` | `services/schedule/classes.ts:updateClass`, an edit that moves `starts_at` or the Location | every member with a confirmed booking since before the edit, not a ClassPass booking, nor one the same edit promoted from the waitlist; and every member still in its waitlist, worded for a place in line (`waiting`; spec-waitlist §11) | the new time or place beside the old; the booking stands, and after a new time it is free to cancel until the class starts |
| `pt_session_changed` | `services/pt-sessions/schedule.ts:updatePtSession`, the same for a private session; nothing for one that had already started, unless it moves to a time still to come | every member who was on it and still is (a partner who left on a type change gets `booking_cancelled_by_studio`) | the same |
| `workshop_changed` | `services/workshops/tell-attendees.ts`, round every admin save of a workshop's days or Location | every holder of a ticket that covers a moved day still to come, or of any when the Location moved; one email per save | the new times and place beside the old |
| `complimentary_removed` | `services/packages/complimentary.ts`, a Remove that cancelled something (a 2-on-1 partner gets `booking_cancelled_by_studio`) | the member | the package, and each booking and pending request it cancelled |
| `paynow_payment_rejected` | `services/paynow/payments.ts:rejectPaynowPayment` | the paying member | staff's reason, the item and amount, and a link to the payment page |
| `paynow_confirmation_undone` | `services/paynow/undo.ts:undoPaynowConfirmation`, in place of `purchase_refunded` | the paying member | it was confirmed by mistake and is off their account while the studio checks again, the receipt they hold is no longer valid, and a link to the payment page |
| `client_email_changed_notice` | `services/clients/change-email.ts` | the old address (not a `.invalid` placeholder) | the new address; the old one no longer signs in |

#### `email_switches` (#467)

id, slug (text, unique per Tenant), enabled (bool). A studio's switch for one of its emails. **No row means the email's default**, `onByDefault` in the map below. The first change an admin makes writes the row; changing it back keeps it, so every `email_switch_changed` audit row about that email targets one id. It travels in a studio archive by the catalogue rule (it has a `tenant_id`).

Which emails exist, what each is called, who receives each and which are on by default is one map in code, `STUDIO_EMAILS` (`services/notifications/switches.ts`): 32 to members and 12 to staff, every slug some sender sends. The send path takes only those slugs (`StudioEmailSlug`), so a sender cannot ship an unclassified email, and `switches.test.ts` holds the list to the spec's. The admin API is `routes/portal/admin/emails.ts` (be-portal.md).

#### `email_log`

id, template_slug (text), recipient_email (text), recipient_user_id (uuid, nullable), recipient_user_kind enum (`client`, `staff`), subject_rendered (text), body_rendered (text), status enum (`queued`, `sent`, `failed`, `skipped` — an email the studio switched off, logged and never handed to the mailer — then Resend's webhook outcomes `delivery_delayed`, `delivered`, `bounced`, `complained`, `suppressed` — outcomes only move forward, and never onto a `skipped` row), smtp_message_id (text, nullable — the Resend email id the webhook matches on), smtp_response (text, nullable — last line of SMTP server response), error (text, nullable), queued_at, sent_at, outcome_at (nullable — when the webhook last moved status past `sent`).

**Indexes:** `(recipient_user_id, queued_at desc)`, `(status)`, `(template_slug, queued_at desc)`.

**Waivers are not being built** (#233), and the `waiver` and `waiver_signatures` tables are gone (#508, migration `0141`). `tenant_settings.waiver_text` is a different thing and is not touched.

#### `marketing_content` (singleton)

Drives admin-editable copy on the fe-client public pages (`/`, `/pricing`).

| Column | Type | Notes |
|---|---|---|
| id | uuid | PK |
| hero_heading | text | not null |
| hero_subheading | text | not null |
| pricing_blurb | text | nullable |
| testimonials | jsonb | array of `{ quote, author, location }` — validated by Zod at write |
| footer_text | text | nullable |
| updated_at | timestamptz | not null |
| updated_by_staff_id | uuid | FK → staff_users.id |

**Singleton:** enforced via a `CHECK (id = '00000000-0000-0000-0000-000000000001')` sentinel like `global_policy`. Read by `GET /api/v1/public/marketing` (no auth, cacheable). Edited at `PATCH /api/v1/portal/admin/marketing`.

### 4k. Operations

#### `feature_flags`

Lets us dark-launch deferred features (e.g. waitlist) and toggle non-critical surfaces without redeploying.

| Column | Type | Notes |
|---|---|---|
| key | text | PK — e.g. `waitlist_enabled` |
| enabled | boolean | not null, default `false` |
| updated_at | timestamptz | not null, default now() |
| updated_by_staff_id | uuid | FK → staff_users.id |

The prior `promo_codes_enabled` flag is **removed**. Promotions (per `fe-client-features.md` §6.1, `admin-restructure.md` §5d, §19) are launch-day functionality modelled directly in the `promotions` table (§4d). Promo Codes — the surface where a member types a code — are their own tables and their own service (`spec-pre-launch-batch.md` §9–§11, migration `0016`), and are a distinct mechanism from the `promotions` table rather than a variant of it.

**Read pattern:** `lib/feature-flags-cache.ts` loads all rows at boot into an in-memory map; admin toggle (`PATCH /api/v1/portal/admin/feature-flags/:key`) updates DB + invalidates cache (process-local — multi-instance deploys would need a pub/sub trigger, deferred).

**Subsumed tables (drop during reshape).** The existing `/be` scaffolding had `cancellation_requests` and `refund_requests` tables modelling an admin-approval workflow. These are not used in v1 — the spec's automated cancellation flow covers the same surface area without introducing an admin-resolution queue. Drop both tables when reshaping the schema.

### 4l. Inbox (§13)

**The admin Inbox is not being built** (#237): its routes are gone, no cancel writes to it (#434), and the `inbox_items` table and its `inbox_item_type` enum are dropped (#508, migration `0141`). PT request triage lives on its own page (`/admin/pt-requests`) backed by the `pt_requests` table (§4e). What staff are told is the bell's To do and Updates (`be/docs/adr/0015`; what it shows is `admin-restructure.md` §13).

---

## 5. Background Jobs

**v1 strategy:** `node-cron` for non-critical periodic jobs (in-process, no Redis dependency). The durable BullMQ queue is added when the Stripe refund flow goes live, since refund retries need durability across process restarts. Until then, refund automation runs synchronously inside the cancel-workshop request handler with explicit error logging.

### `node-cron` schedulers (in-process)

Every schedule is in `SCHEDULES` (`jobs/index.ts`). A tick that finds the same job's last run still going is skipped; a run is given up on after 15 minutes, with an error logged. No job emails anybody on staging, which holds a copy of the real studios.

| Job | Schedule | Handler |
|---|---|---|
| `email` send | Triggered (not scheduled) — invoked by any service through `services/notifications/send.ts` (`sendTemplatedEmail`, `emailEveryAdmin`, both ending in `deliver`), usually after commit | Render the copy with its variables → write `email_log` → `lib/mailer.ts` (Resend, through the send gate). An email the studio switched off (`email_switches`) is written `skipped` and never handed to the mailer. Failures are logged and surfaced in `email_log.status='failed'` with `error` from the provider's refusal |
| `sendCheckInNags` | Every 15 min, per Tenant (`jobs/index.ts`, `services/bookings/check-in-nag.ts`) | An active class or private session that ended at least 24 hours ago (and no more than 72 — older ones, which predate the job, are never nagged), with a roster row still undecided as the check-in desk counts it (`services/bookings/session-check-in.ts`), and no `checkin_nag_sent_at` yet. On a class, a row is undecided when its booking is `confirmed` or `no_show` and still `check_in_state='pending'`. On a private session, it is a member on the session whose seat (their confirmed booking, else their latest) is still `pending`, or who has no booking at all → stamp `checkin_nag_sent_at` (the claim, so each session is nagged once), then send `checkin_nag` to its Instructor alone (link: `/instructor/check-in`). Admins are not copied, since their bell lists the unfinished check-in; only when that Instructor is archived does it go to every active Admin instead (link: `/admin/check-in`). A failed send is a failed `email_log` row, not retried. |
| `credit-expiry` (`sendLapsingAlerts`) | Daily 08:00 in each Tenant's own `timezone` (`jobs/index.ts`) | Find the Tenant's active Credit Bundles and trials with credits left where `expires_at` between now+6.5d and now+7.5d → send `credit_expiry_reminder` email. The window is one day wide and the job runs once a day, so each package is reminded once. The renderer has no conditionals, so the kind branch happens in code: `remaining_line` is composed with `notifications/purchase-email.ts:contentsLine`, which says "2 classes" for a trial and "2 class credits" for a bundle. |
| `pt-request-expiry` (`expireStaleSessions`) | Every 5 min (`node-cron`) | Find `pt_requests WHERE status='pending' AND expires_at < now()` → each through `cancelPtRequest` as `source='system'`, `expired`: `status='cancelled_before_scheduled'`, `resolved_at=now()`, `resolved_by_staff_id=NULL`, the debit refunded, then, after commit, `pt_request_expired` to the requester. Stale requests must not linger in the admin queue. |
| `promotion-status` | Not a cron — **query-time derivation**. A `promotions` row is "active right now" iff `status='active' AND now() BETWEEN starts_at AND ends_at`. Computed in `services/promotions/resolve.ts:bestPriceFor(parent_type, parent_id)`. No background sweep needed; the windowed predicate is cheap given the `(parent_type, parent_id, status, starts_at, ends_at)` index. | — |
| Workshop admin-cancel | Triggered (not scheduled) by admin route | `services/workshops/cancel.ts:cancelWorkshop`: each confirmed booking on the workshop → `state='cancelled'`, `refund_outcome='n_a'`. Nobody is refunded automatically (#272): an Admin refunds a paid booking from the member's page. After commit, every attendee is emailed (NTF-10). No Inbox item is written. |
| Class waitlist promote | Triggered (not scheduled) — `services/bookings/cancel.ts` calls `services/waitlist/promote.ts:promoteFromWaitlist` inside the cancel transaction, under the class row lock, when a confirmed **online** seat is cancelled outside the Cancellation Window. Books the first member in line whose package can pay (same path as a member booking), skips the rest without dropping them, and sends `class_waitlist_promoted` after commit (`spec-waitlist.md` §5). | — |
| `expireWaitlists` | Every 5 min, per Tenant (`jobs/index.ts`) | `waitlist_entries` still `waiting` on a class whose `starts_at` has passed → `expired`. Reads already treat them so. |
| `completeEndedPtSessions` | Every 5 min, per Tenant | A `scheduled` PT request whose session has ended → `attended` (`services/pt-sessions/cancel.ts`). |
| `expirePackages` | Daily 01:00 in each Tenant's own `timezone` | Held packages past `expires_at` → `active=false`, each with an `expired` credit movement (`services/packages/expire.ts`). |
| `pruneStaffUpdates` | Daily 03:00 in each Tenant's own `timezone` | Staff Updates older than 90 days are deleted (`services/attention/updates.ts`). |
| `suspendEndedTerms` | Every 15 min, platform-wide | Active studios whose Term has ended → `suspended` (`services/tenants/term.ts`). Reads already treat them so. |
| `captureStripeFees` | Every 15 min, per Tenant | Payments through Stripe (`provider='stripe'`, succeeded or refunded) with no Stripe Fee yet, past ones included → `stripe_payments.fee_sgd`, read from PaymentIntent → `latest_charge` → `balance_transaction` on the studio's own account (`services/billing/stripe-fees.ts`). Newest first, at most 50 per studio a run, one call at a time with 200 ms between, no new call after 10 minutes; no transaction is held during a call. Recorded only from a balance transaction in SGD. Otherwise the fee stays null and `fee_next_try_at` says when to ask again: an hour when it is not there yet (a week once the payment is a day old) or Stripe did not answer, which also ends that studio's run; a week when it cannot be read (an account the studio no longer supplies, an intent Stripe does not know, another currency). A key Stripe refuses (401, 403) ends the studio's run at the first call and puts its other payments back a day. Saving the studio's Stripe credentials clears `fee_next_try_at` on every payment still without a fee, so they are asked for on the next run. `charge.updated` is not used: the studios' endpoints do not subscribe to it. Dispute fees are not recorded. |
| `releaseExpiredFormerSlugs` | Daily 03:00 UTC, platform-wide | Former Slugs past their redirect window are deleted (`services/tenants/former-slugs.ts`). Reads already ignore them. |
| Workshop waitlist promote | **Not built.** Workshops have no waitlist (`spec-waitlist.md` §12), and no template is seeded for it. When it is built, it becomes a triggered handler on booking-cancel that picks the oldest waitlist row for each affected day and offers it, with an email of its own. | — |

### BullMQ (added when refund durability is required)

| Queue | Trigger | Handler |
|---|---|---|
| `stripe-refund` | Workshop admin-cancel route enqueues one job per booking | Worker calls Stripe Refund API; idempotency key = booking_id. Replaces the synchronous v1 path. |

**No `flip-event-state` job.** Event state is computed at read time by `services/policy/event-state.ts`.
**No `cycle-reset` job.** Cancellation cap is computed dynamically in `services/policy/evaluate-cancellation.ts` from `cancellations` table filtered by `cancelled_at >= now() - cycle_days`.

Idempotency keys on `stripe-refund` jobs (booking_id) prevent double refund on retry.

---

## 6. External Integrations

### 6a. Auth (Better Auth, self-hosted)

See `docs/adr/0004-self-hosted-auth-with-better-auth.md` for the decision.

- **Three pools.** `client` (members, email + password, first password through a mailed link — `docs/adr/0005-member-passwords.md`), `staff` (studio portals, email + password + second factor), `platform` (the super portal). Each is its own Better Auth instance over its own tables (`db/schema/auth.ts`) on its own base path `/api/v1/auth/{pool}` — enforces §15b "staff and client spaces are independent." One `BETTER_AUTH_SECRET` signs all three.
- **Bearer, not cookies.** A session travels as `Authorization: Bearer <token>`, returned in the `set-auth-token` header and held per origin by the frontend.
- **The session carries its Tenant.** A `client` or `staff` session is stamped at sign-in with `claimed_tenant_id`; `clientAuth` / `staffAuth` refuse it at any other studio. The `staff` and `client` auth tables carry a `tenant_id` (defaulting to the Tenant context) and are fenced by Row-Level Security: the same email at two studios is two accounts (ADR 0006). The `platform` pool's do not.
- **Identity glue.** `clients.auth_user_id` and `staff_users.auth_user_id` (both `NOT NULL`) link our rows to pool users. We own profile + role + relationships; the pool owns credentials, sessions and 2FA.
- **No sign-up for staff, no webhooks.** A staff account exists because an invitation (`services/auth/invitations.ts`) or a seed wrote it, together with its `staff_users` row; the invitee sets a password through our own token link. A member's account and `clients` row are written together at registration (`services/clients/register.ts`).
- **Force-logout on archive** (§15c) — archiving deletes the person's sessions at that studio (`endStaffSessionsAt` / `endClientSessionsAt`); their login at any other studio is another account (ADR 0006), and stays signed in.
- **Pre-booking verification gate.** `fe-client-features.md` requires `phone_verified` AND `email_verified` before booking. Not built: the emailed-code sign-in already proves the email; phone verification has no source yet.

### 6b. Stripe

- **Payment Intents only** in v1 (no Checkout Sessions, no Subscriptions). Backend creates intent → returns `client_secret` → fe confirms with Stripe.js.
- **`payment_intent.succeeded` webhook** → `billing/grants.ts`:
  - kind=`class_package` or `pt_package` → insert `client_packages` row
  - kind=`workshop` → insert `bookings` row (workshop_id + workshop_tier_id + state=`confirmed`)
  - kind=`corporate_package` → insert **no** `client_packages` row; instead auto-create ONE `corporate_requests` row (status=`pending`, `client_id`, `corporate_package_id` from the intent metadata). The pending request is the entitlement; scheduling happens via the portal (`be-portal.md` §3f). The `checkout.session.completed` path carries the same effect for the corporate branch.
  - Always insert `stripe_payments` row with `status='succeeded'`
- **Workshop admin-cancel** (§7a) → enqueue one `stripe-refund` job per booking in workshop. Worker calls Stripe Refund API. `charge.refunded` webhook closes the loop.
- **Free workshops** (`workshop_tiers.regular_price_sgd = 0`, or a Promo Code that takes the tier to zero) skip Stripe entirely. Booking flow opens a settled S$0.00 `purchases` row (`kind='workshop'`, `status='paid'`) and inserts a `bookings` row with `kind='workshop'`, `state='confirmed'` and `purchase_id` pointing at it, so a free place is a Purchase like a paid one (#383); **no** `stripe_payments` row is created. The Purchase's S$0.00 Receipt is what its confirmation links and attaches (#387).
- **Idempotency.** Stripe's event IDs are deduplicated against `stripe_payments.payment_intent_id` (and a separate `stripe_webhook_events` table for raw event de-dupe — minor, can add later).
- **Each studio charges on its own account, and only there (#100, #293).** Every provider call goes through one Tenant-bound accessor, `stripeForTenant` (`be/src/lib/stripe.ts`), and `providerAccountForTenant` is the single place that answers which account it is on: the studio's own credentials (§4i `tenant_payment_credentials`), or `null` — no online payments, refused `payments_not_configured`. No Stripe key lives in the environment. The member app reads `GET /public/online-payments` before offering a paid buy button. **No statement descriptor suffix** is sent: the studio's own statement already carries its name, and the 22-character limit is measured against a prefix this platform cannot read. A Refund is made against the payment's own account (`stripeForProviderAccount`); a payment recorded against the platform's former account (`provider_account_id` null) is refused `payment_on_platform_account` and refunded from the Stripe dashboard. See `be/docs/adr/0007-every-studio-sells-on-its-own-account.md`.
- **Webhooks, one endpoint per studio.** `/api/v1/webhooks/stripe/{slug}` is a studio's own (the platform account's shared `/api/v1/webhooks/stripe` is gone, #293): its account signs with its own secret, so the studio has to be settled **before** the signature can be checked, and the URL is the only part of a delivery fixed before the body is read. Exactly one secret is tried — no fallback, no sweep of every studio — and the tenant the URL named is carried into the handler, which refuses any event whose body routes elsewhere (`refuseWrongTenant`). Every refusal on that endpoint is the same flat 400, so a URL cannot be used to enumerate which studios take their own money.
- **Stripe calls made under a row lock are deliberate.** A studio request is one transaction (`withTenant`, opened by `middleware/tenant.ts`), and so is a webhook delivery, so a `FOR UPDATE` taken in it is held across every provider call after it until commit. Five paths rely on this: `resumePurchaseCheckout` (`lockPurchase`, `billing/open-purchases.ts`) and `issueOpenPurchaseRefund` (`billing/refunds.ts`) hold the Purchase while they expire its open payment page and then create the next one or refund it, `holdPromoCode` (`packages/promo-redemption.ts`) holds the Promo Code while `endEarlierCheckouts` expires the member's earlier page for it, and a webhook delivery holds its Purchase from `purchaseForPayment` (`billing/webhook-handler.ts`) while it reads charges back and refunds a late payment (`returnLatePayment`), and a workshop checkout (`holdWorkshopAgainstTierRemoval`, `workshops/tiers.ts`) holds the workshop row `FOR KEY SHARE` from before it reads the tier until the request commits, across the provider's create-session call. Only writers that take that row `FOR UPDATE` wait, up to one Stripe round trip: a tier removal, a schedule save and a workshop cancel. Another member's checkout and an Admin's edit of the basics do not wait. The lock keeps each provider call and the row write that records it one step, so a second tap, tab or delivery waits and then acts on the first one's result, and one Purchase never gets two live payment pages, a discount paid twice, or a refund and a payment decided on each other's stale rows (RFD-23). The cost is a pooled connection and the locked row held for each Stripe round trip, and that cost is accepted.
- **A refund can arrive before the payment it returns is recorded.** `returnLatePayment` asks Stripe for the refund inside the delivery that records the payment, so `charge.refunded` can land before that delivery commits and find no payment row. When the charge's metadata names the studio whose endpoint received it, the handler throws `RefundAheadOfPayment` and the route answers 503 with a `warn` line, not an `error` line, so Stripe sends it again once the payment is there (RFD-26). A charge that names no studio, or another one, is still a silent 200.
- **A paid Trial Pass whose grant is refused is given back.** Eligibility is checked when checkout starts, so a member can open and pay two Trial Pass checkouts. The second grant is refused `trial_already_used`; the delivery records the payment, closes its Purchase Abandoned and returns every payment on it through `returnLatePayment`, with its Promo Code (PKG-43).
- **A paid workshop place whose tier was removed is given back the same way.** A tier is held while a sale on it can still be paid (`payableSalesOfWorkshopTier`), but a payment made inside that day can reach the studio after it, from a late delivery or the confirmation page's `sync-session`. The booking finds no tier (`workshop_tier_not_found`), and the delivery records the payment, closes the Purchase Abandoned and returns it, answering 200 so the provider stops retrying (WSP-27).
- **So is a paid workshop place whose workshop filled first.** No place is held while a member pays. Every path that books one holds the tier's `workshop_days` rows in id order (after the workshop row, `FOR KEY SHARE`) and counts the confirmed places under that lock, so two bookings for the last place take turns. A free registration that lost is refused `409 workshop_full`; a paid one is recorded, its Purchase closed Abandoned and everything paid on it returned, a Part Payment's cards included (WSP-43). The delivery that closes a refused sale emails the member that their money is back, once, after it commits (WSP-46). Nothing asks the provider anything while those rows are held (WSP-48), and a Promo Code's row is locked `FOR NO KEY UPDATE`, so a booking that names the code never waits for a checkout holding it (WSP-47). A PayNow Payment is refused to the staff member confirming it, with nothing recorded, as before.
- **Known gap, observed but not fixed by `spec-pre-launch-batch.md`:** if the payment provider's own automatic receipt emails are switched on in the dashboard, a paid purchase produces two emails — ours, the branded one carrying the QR code and the activation sentence, and theirs, a bare payment record. Confirm this setting is off before go-live; nothing in the code prevents it either way.

### 6c. Cloudflare R2

- S3-compatible. `@aws-sdk/client-s3` with R2 endpoint and credentials.
- **One bucket** (`R2_BUCKET_NAME`, optional in env like the rest of the storage settings), whose pictures are served by `R2_PUBLIC_URL`.
- **Supporting Documents are private.** They are read through short-lived signed URLs, are never served by the CDN, and their keys are not logged or returned.
- **Two upload flows.** Which one applies is a property of the caller, not of the bucket.
- **Imagery — server-side upload.** There is no presigned PUT; it was planned and never built. A merch photo (`POST /portal/admin/merch/:id/image`) and a **Profile picture** (`POST /me/photo` for a member, `POST /portal/profile/photo` for any staff member) are POSTed to the API as multipart, field `file`, through `routes/uploaded-file.ts`, and checked on the server: JPG, PNG or WebP, at most 5 MB, not empty, with `bodyLimit` answering `413` with a sentence first. The server does no image processing; the apps crop a picture square and shrink it to 512×512 before upload. Workshop cover and gallery keys are still sent as strings by an admin and checked by `assertOwnObjectKeys`.
  - **Profile pictures** (`services/profile-pictures/pictures.ts`, #471) live on `clients.photo_r2_key` and `staff_users.photo_r2_key`, set only by their owner: no route takes a key or a file for someone else, and an admin acting as a member or a colleague is refused. Every upload is a new key, `t/<tenant id>/avatars/<random uuid>.<ext>`, because the CDN caches what it serves and staging and production share the bucket, so a key is never overwritten or reused. The CDN serves these keys `public, max-age=86400` with no `immutable`, unlike every other key's year (`cdn/README.md`), so a removed or erased picture stops showing within a day. An upload is refused `422 image_storage_unavailable` before anything is stored when there is no bucket or no public host (`R2_PUBLIC_URL`). The row is swapped under a lock, and the replaced object is deleted after commit as a Supporting Document's is (`lib/r2.ts#deleteUnreferencedObject`): the first attempt is awaited, bounded by the storage deadline (8 s), and only the retries run off the request; a key outside the studio's own folder is never deleted. An upload whose save fails deletes the object it just stored. Removing a picture, and deleting a member's account, delete the object the same way. While `instructors.photo_r2_key` exists, a staff member's picture change writes the same key there too, for the build before #471, which reads it during a deploy and after a rollback; that ends when the column is dropped. Every read path serialises the key as `photo_url` (`publicObjectUrl`), never as a key. A studio archive carries the keys on the rows, so a restored studio shows the same pictures; an archive from before #471 has its instructors' photos moved onto their staff rows (`transfer-upgrade.ts`).
- **Supporting Documents — server-side upload (implemented).** The file is POSTed to the API as multipart, field `file` (`POST /portal/leave/:id/document`, the self-service mount both roles share since #315), and is accepted on a medical or study request and never on an annual one → Hono's `bodyLimit` refuses an oversized body before it is buffered at all → the service validates the declared content type and the *real* byte length against the allow-list (`image/jpeg`, `image/png`, `application/pdf`; 5 MB) → `lib/r2.ts#putObject` writes the object → the key is written to `leave_requests.supporting_document_r2_key` only once the object is safely in the bucket.
  - **Only a pending or approved request takes one** (`rules.checkRequestTakesDocument`). A rejected, withdrawn, cancelled or revoked request is refused `409 document_request_closed` with a sentence naming its status. The rule is checked before the upload and again after it: no row lock is held across the R2 call, so the row is locked (`FOR UPDATE`) only once the object is in the bucket, and its status read again. When a reject, withdraw, cancel or revoke committed during the upload, the new object is deleted and the upload is refused the same way.
  - **Each upload has a key of its own**, so a refused upload never writes over the file its request holds, even one of the same type. The row only ever points at a key its own upload committed. A second upload that is taken deletes the file it replaced once the request commits (`afterCommit`); a key from before the studio prefix is left in place. `lib/r2.ts#deleteObject` refuses any key outside the studio's `t/<tenant id>/` folder. The first delete attempt is awaited, bounded by the storage deadline (8 s); a delete the bucket fails is retried off the request (`OFF_REQUEST_RETRY`), and reported only if every try fails. So a hung bucket delays the reply by up to 8 s: for a replaced file the wait is in the `afterCommit` step the reply waits for (§7 After-commit work), and for a refused upload it happens while the request's row lock is held, so an admin's decision on that request can wait behind it.
  - **Why this one is not presigned.** Type and size are checked at a trust boundary the server controls rather than announced to a browser.
- **Supporting Document reads — signed GET.** `lib/r2.ts#signedObjectUrl` mints a 5-minute signed URL per request, generated on demand and never stored, after the service has decided the caller may see the row (the owning instructor, or any admin).

### 6d. Mail (Resend)

- **Transport.** `lib/mailer.ts` constructs one Resend client at boot from `RESEND_API_KEY`. One envelope address in the domain verified on Resend, the constant `noreply@reservetoday.app`, for members and staff alike. Every send passes through one in-process send gate (`lib/send-gate.ts`): paced under Resend's team rate limit, credential mail (codes, resets) ahead of everyday mail, bounded retries on rate-limit / 5xx / network failures, no retry on quota refusals, an idempotency key and `kind` / `template` / `tenant` tags on every message. A Tenant's display name and `Reply-To` are applied per send (`docs/md/mail-identity.md`). Under `NODE_ENV=test` a null transport accepts and discards every message.
- **Provider swap** is confined to the `MailTransport` interface in `lib/mailer.ts`; callers see `sendMail()` only.
- **Attachments.** A message can carry files: `sendTemplatedEmail` and `sendMail()` take an optional `attachments` list (filename, content type, bytes), the groundwork for the Receipt PDF on the purchase confirmations (#380). The Resend transport sends each as base64 `content` with its `filename` and `contentType`; the null transport's capture (`discardedMail`) keeps them as sent, so a test can read them back. A message with none carries no `attachments` field at all, so it reaches Resend exactly as before. `email_log` keeps the rendered subject and body, not the files.
- **The Receipt in an email (#387).** `withReceipt(input, receipt)` (`services/receipts/email.ts`) adds a Receipt to a templated send: `receipt_url` (the member's Receipt in the booking app) and `receipt_number` filled, the PDF attached, and the Receipt itself (`receiptHtml`, the one design every screen shows; see **One Receipt design** under the PDF) passed as `appendixHtml`, which the frame (`services/notifications/frame.ts`) draws under the copy. The block is system markup, escaped where it is built. The four purchase confirmations carry it, sent only by the delivery that issued the Receipt; the `purchase_receipt` email (#388) and the admin resend (#390) are to send through the same function. The resend (`services/receipts/resend.ts`) sends what `send-purchase-email.ts:purchaseEmail(tenantId, receipt)` composes, the one place that knows which email each kind of Purchase sends (`purchase_receipt` for Merch and a standalone Add-On), addressed to the member's current email; a free package carries no Purchase of its own, so a free package sale finds the package it granted from what every free sale has recorded since #169 (`packageGrantedBy`): the member's package of the product the sale's metadata names (`package_id`), with no Purchase and not complimentary, granted in the checkout's one transaction, so its `purchased_at` is the sale's `created_at`. A Receipt of any age, backfilled ones included, resends.
- **Server-side rendering**: the copy (`services/notifications/email-copy.ts`) fills one structure (`render.ts`), framed in the shared design with the studio's name and logo (`frame.ts`, `services/mail/layout.ts`). See § 4j Email copy. A variable the sender does not supply leaves its row or sentence out. The wording is not editable by a studio (#467).
- **Switches (#467).** A studio switches individual emails on or off (`email_switches`, `routes/portal/admin/emails.ts`). `send.ts` reads the switch for every studio email before it reads or renders anything, and `emailEveryAdmin` reads it once for all its admins: a switched-off email is filed `skipped` in `email_log` and never reaches `sendMail()`. Every email in `STUDIO_EMAILS` (`services/notifications/switches.ts`) can be switched, and many are off by default. The super portal's `platform_*` mail does not pass `deliver` and has no switch.
- **After commit.** Mail that announces a write is queued with `afterCommit` and sent once the request's (or job's, or delivery's) transaction has committed — §7 After-commit work.
- **Logging.** One `email_log` row per recipient per send. On send success, store Resend's email `id` in `smtp_message_id` (column name kept from the SMTP era; `smtp_response` is null for a message Resend took). On a refused send, store the error in `error` and set `status='failed'`. A switched-off email's row is `status='skipped'`, with no `sent_at` and an empty subject and body: nothing was rendered. So is one to an address on a reserved domain (`.invalid`, `.test`, `example.com`), where no mailbox can exist: the mailer holds it back, and `smtp_response` says so (NTF-83).
- **No bounce webhook.** Resend exposes `email.bounced` / `email.complained` webhooks; v1 does not consume them. Add as a route under `routes/webhooks/` later — out of scope for v1.
- **Testing.** Local dev uses `SMTP_HOST=localhost` + `mailpit` or `mailhog` running on port 1025; staging uses the production provider with a sandboxed sender domain.

---

## 7. Cross-Cutting

### Cancellation evaluation (§4)

`services/policy/evaluate-cancellation.ts` — pure function:

```
input:  { clientId, kind: 'class' | 'pt', sessionStartsAt, now }
reads:  cancellations (count where client_id=X AND source='client' AND cancelled_at >= now - cycle_days),
        global_policy
output: { allowed: true,            // always true per §4
          refund: 'full' | 'forfeit',
          reason: 'within_window_within_cap' | 'over_cap' | 'late' | 'late_and_over_cap' }
```

Used by `services/bookings/cancel.ts` (client path). Admin path bypasses this — always full refund.

**This is a credit/session refund, not a Refund.** The word means two different things in this codebase and the glossary (`be/CONTEXT.md` § Refunds) is binding: what this function returns is a cancelled booking's credit or session going back to a package that still exists. The money-back **Refund** below is a different action entirely.

### Purchase Refunds (§14)

`services/billing/refunds.ts` — a Refund voids the purchase it paid for, cancels every future booking on it, and hands any Promo Code redemption back. The full amount is the only amount the app returns, and there is no separate admin revoke. A **Part Refund** made on Stripe's dashboard is recorded and unwinds nothing (below).

`issueRefund()` is the portal button (`routes/portal/admin/clients.ts POST /clients/:id/packages/:packageId/refund`, admin, mandatory typed reason): it calls `stripe.refunds.create` and returns — nothing is unwound here. `unwindRefund()`, driven entirely by the `charge.refunded` webhook, does all of it: stamps `stripe_payments.status='refunded'`, sets `client_packages.active=false` (the same lever the nightly expiry sweep already pulls), cancels every future booking the purchase paid for through the existing cancel service (`source: 'system'`, so waitlist promotion comes free), and returns the redemption row to `refunded` (not deleted — the ledger is the only record of a buy-refund-buy loop). Because the dashboard route and the button route both resolve to the same webhook, **a refund issued from Stripe's own dashboard unwinds identically to one issued from the portal** — the two are indistinguishable by construction, and every step is a no-op on a second delivery. **An unwind that fails fails its delivery** and leaves nothing changed: the whole unwind is one transaction, run again from the start when Postgres aborts it for a deadlock, and when all four attempts are aborted (or any other error is thrown) the webhook answers `500` and everything rolls back. The provider redelivers, and the redelivery runs the unwind again, a no-op on whatever already completed (`db/index.ts:retryingTransaction`; RFD-35 to RFD-37).

Eligibility is a notice, not a gate: `refundStatesFor()` computes whether a purchase is **Untouched** (no booking on it attended or no-showed) and the portal shows a warning above the button when it is not, but the button stays clickable — the override is recorded on the audit row rather than blocked by the database.

Scope: class packages, PT packages and workshops. A refunded workshop payment cancels its booking via the payments ledger's existing booking link — `unwindRefund` branches on whether the payment row has a `bookingId` (workshop) or a `clientPackages` row (everything else); corporate creates neither, so a corporate payment refunded from the dashboard is recorded, and the Corporate Request its Purchase paid for (`corporate_requests.purchase_id`) is cancelled while still `pending`. A request already `scheduled` is left standing with its session — cancelling a session is the Admin's act — and the unwind reports it (`refund left a scheduled corporate request standing`) for them to cancel. 

**What has no package or booking of its own** — Merch, a corporate package, a Cross-Location Add-On bought on its own — is refunded from its line in the member's Payments list: `issueSaleRefund()`, `POST /clients/:id/purchases/:purchaseId/refund`, the same provider call aimed at the Purchase. A package or a workshop place is refused there (`purchase_not_refundable`), so it is only refunded where the admin is shown what was used. The unwind takes a refunded Add-On off its plan (`takeOffAddOn`), unless the plan was bought with one or another Add-On sale for it still stands. An Add-On bought with its plan goes back with the plan's Refund.

**A package paid for before the studio came to the platform** has no payment to return. `refundWithNoPayment()` runs the unwind at once and dates the Refund on the Purchase (`purchases.refunded_at`), where Finance already reads a migrated return. One imported with no Purchase (its old sale was not found) has one opened first (`openImportedPurchase`), shaped as an imported sale is. An imported workshop place is the same: a booking with an `amount_paid_sgd` above 0 and no `purchase_id`. Its Workshop cancelled, it is on Finance's attention list, the bell and the member's Workshop purchases like any unrefunded place, and `issueWorkshopRefund()` marks it refunded (`openImportedPlacePurchase`).

**Part Refunds** (`services/billing/part-refunds.ts`). A `charge.refunded` for less than the charge is recorded on `stripe_payments.part_refunds`, one `{ amount_sgd, at }` per time money went back, and touches nothing else. Stripe states the running total returned, so what is recorded is what that total has over the parts already there: a redelivery adds nothing, nor does an earlier event arriving late.

**Disputes** (`services/billing/disputes.ts`). `charge.dispute.created`, `.updated` and `.closed` keep `dispute_id`, `dispute_status`, `disputed_at` and `dispute_due_at` on the payment. While one is open, `packageHolds` (`services/packages/ledger.ts`) refuses the package it bought as `package_payment_disputed`, on every path that refuses `package_refund_in_progress`. A lost dispute sends no `charge.refunded`, so losing the whole payment runs `unwindRefundForTenant` and losing part records a Part Refund, with an audit row `payment_dispute_lost`. An event for a dispute already decided, or `created` arriving after `updated`, changes nothing. Endpoints made before these events joined the list need `npm run billing:sync-webhook-events` (`deployment.md`).

**Money that comes back** (`services/billing/failed-refunds.ts`). A refund the member's bank could not take (`charge.refund.updated`, status `failed` or `canceled`), or a dispute lost in full and later won, leaves the payment `succeeded` again with an entry in `stripe_payments.refund_reversals`. Finance lists both halves, each on its own day. What the return ended stays ended, and the bell's `refund_returned_to_studio` tells Admins until the payment is refunded again or dismissed as settled. A cancelled workshop place whose refund failed is back on the member's Workshop purchases card, to be refunded again. A `charge.refunded` dated before a failure is read against the charge's `amount_refunded` on its own day: the refund that failed since is taken off it (`failedSinceCents`), and any other in it is still recorded. A dispute won on a payment the studio had refunded itself brings nothing back; `payment_dispute_lost` says which losses took something. One lost in part and won after the rest was refunded leaves that Refund at its own amount and tells Admins the studio holds the part. The endpoints are pinned to API `2023-10-16`, where `refund.failed` and `refund.updated` do not cover a charge's refund; the handler takes them too.

**A workshop purchase has its own portal button, reusing the same path.** A workshop's booking IS the purchase, so it carries no `client_packages` row and — before this shipped — never appeared beside the package rows the button lived on. `issueWorkshopRefund()` (`services/billing/refunds.ts`) shares its provider call with `issueRefund()` and stops there, same as the package path; the already-workshop-aware `unwindRefund()` does the rest, so a workshop refund from the portal and one from the provider's dashboard stay indistinguishable by construction. The client detail page now lists workshop purchases as their own rows with the same button, dialog and attended notice as a package row.

The member is told with a new `purchase_refunded` slug, composed the same way the four purchase-confirmation emails are (`be-client.md` §4e) — the provider's own receipt says money moved; this one names the classes that were cancelled.

### After-commit work

**Mail announcing a write is sent only once that write has committed — through `afterCommit(fn)` (`be/src/db/index.ts`), never inline in a service.** So is the delete of a file the write let go of (a replaced Supporting Document, a replaced or forgotten Profile picture): the file goes only once nothing points at it. A studio request is ONE transaction: the tenant middleware wraps it in `withTenant` (`middleware/tenant.ts`), so a service's own `db.transaction` is only a savepoint inside it, and "after the service's transaction" is still before COMMIT. A send there holds the request's row locks (a class's `FOR UPDATE`) across the mail provider's call, and a database error on the mail path aborts the request's transaction under a write the route has already answered.

- `afterCommit(fn)` queues `fn` on the transaction the **outermost** `withTenant` opened: the request's, a scheduled job's per-Tenant step (`jobs/index.ts`), a Stripe delivery's (`services/billing/webhook-handler.ts`). It runs once that transaction commits, in the order registered, each in a Tenant context and transaction of its own.
- A rollback drops what was queued; so does a rolled-back savepoint (`db.transaction` inside a Tenant context) for what was queued inside it.
- A failure is reported (`after-commit work failed`) and goes no further: it never changes the response or undoes the write. The outermost `withTenant` awaits the work before returning, so a request answers once its mail is handed over, and once the first attempt at each file delete has finished (bounded by the storage deadline, 8 s; only the retries of a failed delete run in the background).
- Called outside any Tenant context it throws: there is no transaction to wait for, and that is a wiring bug.

Users today: the delete of the Supporting Document a later upload replaced (`services/leave/requests.ts`), the delete of a Profile picture that was replaced or forgotten (`services/profile-pictures/pictures.ts`), the booking confirmation, every cancellation email (member, admin, instructor, workshop, PT), every waitlist promotion email (from a cancel, a class's package-rule change and a staff add from the line) and the rule change's `class_rule_cancelled`, every purchase confirmation — paid ones from the Stripe delivery, free ones (a free Trial Pass, a purchase a discount took to zero, a free workshop tier, a free corporate package) from the request — the leave emails (the admins' submission email, and the applicant's approval, rejection or revocation email, `services/leave/requests.ts`), the platform-worded member notices (`services/notifications/send-notices.ts`: a staff cancel of one booking, a moved class, a PayNow payment not found, a member's changed email) and the check-in nag — whose claim stamps therefore commit before any nag is sent (`services/bookings/check-in-nag.ts`).

### Audit middleware

Mounted on `/api/v1/portal/*` with method in `(POST, PUT, PATCH, DELETE)`. Captures `(actor_staff_id, action_inferred_from_route, target_table, target_id, payload)` and inserts into `audit_log` after the route handler succeeds. A handler that changed something with a history of its own (each instructor's pay on a class it edited) adds rows for those with `auditAlso`. Services can also write directly for cron / webhook events (`actor_type='system'`).

### Event state (§11)

`services/policy/event-state.ts` — pure function over `(starts_at, ends_at, lifecycle, now)`. Called by every read endpoint that returns schedule entities. The fe never persists this; backend never stores this.

### Per-booking codes (§11)

On booking creation, `services/bookings/qr.ts:generateBookingCodes()` returns:
- `qr_token` — 32-byte URL-safe random; encoded into QR, not human-readable.
- `code` — `RT-` + **6 Crockford base32** characters (the prefix is the platform's, not a studio's; codes issued before the rename keep `YS-` and remain valid, since lookup matches the whole string) (alphabet: `0123456789ABCDEFGHJKMNPQRSTVWXYZ`, omitting `I`, `L`, `O`, `U` to prevent visual ambiguity). Uniqueness enforced via DB unique index. Stored uppercase; lookup uppercases input and treats `0`↔`O` and `1`↔`I/L` as the same char (defensive against manual entry typos).

Example: `RT-A4F2K9`. Collision probability over 10⁶ bookings on a 32⁶ ≈ 10⁹ space is ~5e-4; uniqueness retry loop handles the rare collision.

Both index into `bookings` directly — no "wrong session" possible.

A booking that must get the same codes every time it is written derives the bytes instead of drawing them at random, and spells the codes the one way through `qr.ts:bookingCodesFrom(tokenBytes, codeBytes)`. Only the Mindbody transform does this (`be/tools/mindbody/transform/schedule.ts`): both values are HMACs of the studio config's `secret`, so a rerun on the same reports writes the same archive byte for byte, and no report reveals a member's QR token. Its retry loop salts the code again and sees only the codes in the archive it is building, which is all there is — the transform imports into a Tenant that holds no bookings yet, and the DB unique index still backs it.

### Capacity enforcement

- **Class:** booked count = `count(bookings WHERE class_id = X AND state = 'confirmed')`. Enforced at book-time (service-layer transaction with `SELECT ... FOR UPDATE` on the class row).
- **Workshop tier:** booked count = `count(bookings WHERE workshop_tier_id = X AND state = 'confirmed')`. Same lock pattern on tier row.

### Timezone

Instants are stored UTC (`timestamptz`); plain dates (a Leave Request's days, a Class Series' dates, a PT request slot's date and time, the Term) are stored as the calendar day they name. Every date and time a person reads, and every day boundary a rule decides on, is on **the studio's own clock**: its IANA zone in `tenants.timezone`, fixed when the studio is created (`docs/adr/0009-every-date-is-on-the-studios-clock.md`).

`lib/studio-time.ts` is the one place instants turn into that clock and back. Every function takes the zone as an argument, and nothing has a default zone, a UTC fallback or a fixed offset; a service that needs the zone is handed it or reads it once through `tenantTimezone(tenantId)` (the cached Tenant row). It provides:

- `localDate(zone, instant)`: the calendar day an instant falls on, and so "today" from the app's clock;
- `instantAt(zone, date, 'HH:MM')`: the instant of a wall-clock time on a date;
- `dayWindow(zone, from, to?)`: a run of days as the half-open window from local midnight to the next local midnight;
- `plusCalendarDays`, `addDays`, `daysBetween`: calendar-day arithmetic ("N days ahead" counts days, not multiples of 24 hours);
- `zoneFormat(zone, locale, options)`: a formatter cached per zone, locale and layout.

Daylight saving is the zone's rules on that date, never a stored offset. A wall time in a spring-forward gap resolves one hour later; a wall time that occurs twice at fall-back resolves to the first occurrence; a day is 23 or 25 hours long on a transition day; the Half Day boundary is 13:00 wall time. A daily job that targets an hour a zone skips that day does not run that day (`jobs/local-time.ts`).

Leave (day and Half Day windows, clashes, the Leave Year, notice), the PT Book in advance window and slot times, Receipt filters, dates and CSVs, the Finance CSV, every email's dates and times, and Staff attention are all on this clock. The server process's own zone is no part of any of them (the tests run in `TZ=UTC`; production's `TZ` still reads `Asia/Kuala_Lumpur` until its own deploy).

### Referral conversion crediting

Per `fe-client-features.md`: when a referee makes their **first paid** booking (workshop) or package purchase, the referrer earns a S$20 credit. Implementation uses existing primitives plus a single dedupe column.

**Schema add (small):** `clients.referral_credit_granted_at timestamptz nullable` — non-null means we have already credited the referrer for this referee.

**Flow (`services/referrals.ts:onRefereeFirstPayment(refereeClientId)`)**, called from `services/billing/webhook-handler.ts` inside the same transaction as the package grant or workshop booking insert:

1. Load referee row. Skip if `referred_by_client_id IS NULL` (no referrer) or `referral_credit_granted_at IS NOT NULL` (already credited).
2. Pick the referrer's most recent active `client_packages` row (`kind in ('credit_bundle','unlimited')`, `expires_at > now()`). If none exists, insert a 90-day "referral credit" `client_packages` row with `kind='credit_bundle'`, `credits = 20 / standard_credit_value_sgd`, `amount_paid_sgd = 0`, `purchase_id = NULL`.
3. Insert `manual_adjustments` row: `client_id = referrer`, `client_package_id = chosen`, `delta = credits granted`, `reason = 'referral_conversion'`, `acted_by_staff_id = NULL`.
4. Update referee: `UPDATE clients SET referral_credit_granted_at = now() WHERE id = referee`.
5. Write `audit_log` row: `actor_type='system'`, `action='referral.converted'`, target = referrer's `clients.id`.
6. (Not built.) No email tells the referrer: the `referral_credited` template was retired with the welcome one, and nothing sends either. A referrer who is credited reads it in their balance.

**Idempotency:** the `referral_credit_granted_at` UPDATE in step 4 is inside the webhook transaction. On retry, step 1 short-circuits because the column is now non-null. No double-grant possible.

The "first paid" gate is implicit: the referee's first successful Stripe payment is the only event that runs this code, since steps 1–6 are guarded by `referral_credit_granted_at IS NULL`.

### Migrations

`drizzle-kit generate` → SQL committed to `db/migrations/` → `drizzle-kit migrate` on deploy. Migrations only add; a rename or drop is expand → backfill → contract across deploys — the rule and why are in `be/src/db/migrations/README.md` § Golden rules.

### Seed (`db/seed/`)

Run idempotently on fresh deployment:
- **policy.ts** — inserts singleton `global_policy` and `pt_booking_config` with sensible defaults

---

## 8. Phase Boundaries

**This phase (in scope):**
- All schema in §4 (including amendments: `clients.gender`/`dob`, `marketing_content`, `stripe_payments.receipt_url`, `feature_flags`, **`promotions`**, **`workshop_days`** + **`workshop_tier_days`**, **`pt_requests`** split out from `pt_sessions`, **`class_packages.kind='trial'`** + one-trial-per-client partial unique index, decomposed capacity on `classes` / `workshop_days` / `pt_sessions`).
- All routes in §2: `routes/portal/admin/*`, `routes/portal/instructor/*` (read-only views), `routes/client/*`, `routes/public/*`, `routes/webhooks/*`.
- All cron handlers in §5 (run via `node-cron`).
- Referral chain populated AND reward-grant logic wired (see §7 Referral conversion crediting).
- **Promotions** (admin-published, best-price-wins resolved at purchase) — see §4d `promotions`. **Promo Codes** (typed by the member, crossing products, capped) ship separately in migration `0016` — see `spec-pre-launch-batch.md` §9–§11.
- **Trials** as the `is_trial` tick on a class or PT package, with server-enforced once-per-type-per-Entity.
- **Multi-day workshops** with derived tier capacity and per-day waitlist scaffolding (workshop waitlist *promotion* remains deferred — `spec-waitlist.md` §12).
- **Class waitlist** (`spec-waitlist.md`, #152): `waitlist_entries`, join / leave / list under `/me/waitlist`, the catalogue's `waitlist` object, automatic promotion on an online-seat cancel outside the Cancellation Window with the `class_waitlist_promoted` email, the `expireWaitlists` sweep, and the studio switch `feature_flags.waitlist_enabled` (unset = off; joins refused, existing lines still promote).
- **Workspace scoping** — selected-location filter on all workspace-scoped portal reads.
- `audit_log` table populated; admin-facing read views deferred.

**Next phase (per `admin-restructure.md` §19):**
- Reports module — read-only aggregate queries over existing tables.
- Audit log surfacing UI — table populated this phase; read endpoints + admin views deferred.
- ~~Instructor self-service availability~~ — Availability system removed entirely in v1 (§4f); PT scheduling is conflict-checked at admin-approve time. If a stored availability calendar is reintroduced later, it lands as a new feature, not a reactivation.
- Dashboard — read-only metric aggregates.
- BullMQ + Redis for durable Stripe refund retries — `node-cron` handles non-critical jobs in v1; the refund queue lands when refund automation is fully wired.

**Out of scope for v1 (gated by `feature_flags` if needed):**
- ~~Typed promo codes at checkout.~~ **Superseded — Promo Codes ship.** See `spec-pre-launch-batch.md` §9–§11 and migration `0016`. The model built is **not** the one sketched here: there is no used-count on the code row (a second source of truth that drifts) and no valid-from window (a code does nothing until someone hands it out; `archived` covers "made, not yet running"). Three tables — `promo_codes`, `promo_code_products` (scope, no FK on `product_id`), `promo_code_redemptions` (the ledger, one row per member per code) — with the rules in `services/packages/promo-codes.ts` and admin CRUD in `services/packages/promo-code-admin.ts`. A Promo Code is typed and crosses products; a **Promotion** (§4d) applies itself to one product inside a window. The two are distinct mechanisms and `be/CONTEXT.md` § Discounts is the glossary. Redeeming a code at checkout is wired separately.
- ~~**Class waitlist.**~~ **Superseded — the class waitlist ships** (see "This phase" above and `spec-waitlist.md`). Promotion books the member directly rather than offering a time-bound claim, so `waitlist_entries` has no offer columns. Workshop and PT waitlists stay out of v1 (`spec-waitlist.md` §12).
- **WhatsApp / SMS / push notifications.** Email-only in v1.
- ~~**Multi-tenant SaaS surface.** This backend serves one studio exclusively; no tenant scoping.~~ **Superseded — multi-tenancy shipped.** `tenant_id` on all 66 domain tables, Row-Level Security as the fail-closed backstop, hostname-resolved Tenants, and no studio named anywhere in the repo. See `multi-tenancy-plan.md`, `spec-tenant-resolution.md` and `docs/adr/0002-shared-schema-row-level-security.md`. What is still out of scope is the **plan/billing** layer for studios.

---

## 9. Open Questions

1. **Postgres host** — Neon (branching), Supabase Postgres, RDS, or self-hosted?
2. **Redis host for BullMQ** — Upstash (serverless-friendly) or self-hosted?
3. **Deployment target** — Fly.io / Railway / Render are good fits for both HTTP + worker. Vercel is HTTP-only (no long-lived worker).
4. **Email rendering** — React Email (rich JSX templates) or plain HTML with `{{var}}` substitution? React Email is nicer DX but adds a build step.
5. **Stripe webhook event de-dupe** — add `stripe_webhook_events` table now, or rely on `stripe_payments.payment_intent_id` uniqueness?
