# Backend — Portal (`fe-portal`)

The staff-side backend surface. Implements the admin and instructor scopes of the staff app. Reads from `admin-restructure.md` for **behavior**; this doc maps that behavior onto routes, services, and database tables defined in `backend-architecture.md`.

- Spine: `backend-architecture.md` (stack, folder structure, full DB schema, integrations, jobs, shared cross-cutting).
- Behavior source of truth: `admin-restructure.md`.
- Sister doc: `be-client.md` (client surface).

---

## 1. Mount & Auth

```
/api/v1/portal/admin/*       — require staff session + role in {admin}
/api/v1/portal/instructor/*  — require staff session + role in {instructor, admin}
```

Both subtrees mount under `routes/portal/index.ts`, which applies a single `staffAuth` middleware (`middleware/staff-auth.ts`: reads a Better Auth `staff` pool bearer session, checks its Tenant claim is this studio, loads the `staff_users` row linked by `auth_user_id`, and resolves the caller's **Instructor Permissions** — every one for an admin, the `instructors.permissions` array for an instructor, read fresh on each request; `be/docs/adr/0011`). Role-specific gates live on the subtrees:

```ts
const portalRoutes = new Hono()
  .use('*', staffAuth, requireActiveStaff)
  .use('*', auditMiddleware)
  .route('/admin',      adminRoutes)        // .use('*', requireRole('admin'))
  .route('/instructor', instructorRoutes);  // .use('*', requireRole('instructor', 'admin'))
```

`requireActiveStaff` rejects any `staff_users.status` not equal to `'active'` (i.e. `pending` or `archived`). A member or platform session presented to `/portal/*` is a row the staff pool has never seen: 401 `invalid_token`. A staff session signed in at another studio is a row this studio's context cannot see, since logins are per studio (ADR 0006): 401 `invalid_token`. A session whose claim names another studio would be 403 `tenant_mismatch`, the belt to Row-Level Security's braces.

`auditMiddleware` writes one `audit_log` row per successful mutating request (`POST | PUT | PATCH | DELETE`). Idempotent reads do not audit.

### Profile picture — `routes/portal/profile.ts` (#471)

Any staff member, admin or instructor, sets their own picture here. No role gate: the row is always the caller's own (`staffUserId`), never one named in the request. Super portal operators have no picture.

| Method | Path | Effect |
|---|---|---|
| GET | `/auth/me` | The caller's own staff row, which the top bar reads, now with `photo_url` (null shows initials). |
| POST | `/profile/photo` | Multipart, field `file`: a JPG, PNG or WebP of at most 5 MB, which the browser has already cropped square and shrunk. `{ photo_url }`. Another type is `400 image_type_not_allowed`, an empty file `400 image_empty`, over 5 MB `400 image_too_large`, and a body past the limit `413 image_too_large`, each with a `message` sentence; a form with no file is `400 image_required`; no bucket or no public host for it (`R2_BUCKET_NAME` or `R2_PUBLIC_URL` unset) is `422 image_storage_unavailable`, before anything is stored. Stored at `t/<tenant id>/avatars/<random uuid>.<ext>`, a new key every upload; the replaced object is deleted after commit (`backend-architecture.md` §6c). |
| DELETE | `/profile/photo` | Clear the picture and delete its object. `{ photo_url: null }`. |

An admin acting as a colleague (`x-impersonate-staff-id`) is refused `403 forbidden` on both, with a `message`: there is no route by which anyone sets another person's picture. `photo_url` is returned wherever the portal shows a person: the customers list and detail, the check-in desk roster (and a scan's `member`), the PT and corporate request lists (`client.photo_url`), a class roster (`attendees[].client.photo_url`) and the staff list (`staff[].photo_url`).

### Workspace scoping & role gates

There are exactly two staff roles, **admin** and **instructor**, ranked admin > instructor. Every router under `/portal/admin/*` is gated `requireRole('admin')`: there is no higher staff role and no read-only admin mode, so admins write to Clients, Workshops and Rooms like every other surface. A 403 from a role gate carries `required: ['admin']`. (The **platform administrator** who signs in to the super portal and calls `/api/v1/platform/*` is not a staff role and never reaches these routes.)

**Instructor Permissions** (`be/CONTEXT.md` § Staff, `be/docs/adr/0011`). Within the instructor role, three switches an admin sets per person — `schedule_classes`, `take_pt_bookings`, `manage_rosters` — each gating a bundle of instructor routes with `requirePermission(key)` (`middleware/require-permission.ts`), applied per route beside the role gate in §4. A refusal is `403 forbidden_permission { required: '<key>' }`. The role gate runs first, so a non-staff caller sees the role refusals unchanged; the permission gate runs before the service, so it is answered before any ownership check (`not_main_instructor`, `not_your_session`). Admins hold every permission and are never refused by one. `GET /auth/me` returns `permissions: string[]` — the granted keys for an instructor, all three for an admin — so the portal learns them with the staff identity. Every existing and newly invited instructor has all three unless the invitation says otherwise. What is gated per route is in §4; all three are enforced: `schedule_classes` (#328), `take_pt_bookings` (#330) and `manage_rosters` (#331).

Per `admin-restructure.md` Overview, admin surfaces partition into three buckets, which differ only in how they filter by location:

| Bucket | Surfaces | Gate |
|---|---|---|
| **Global** | Locations, Rooms, Class Types, Class Packages, Workshops, PT Packages, Promotions, Promo Codes, Global Policy, Emails, Staff | `requireRole('admin')` on the entire router |
| **Workspace-scoped** | Schedule, Check-in | `requireRole('admin')`. Reads filter to the location the portal has selected as the active workspace; any active location may be selected. |
| **Workspace-agnostic** | PT Requests, Clients | `requireRole('admin')`. No location filter. |

**Location grants are retired.** There is no per-staff location allow-list: `granted_location_ids` is not set on invite, edit or invitation accept, and the column is dropped. An admin sees and writes to every active location; the workspace is a view filter, not a permission.

### Maintenance

While the platform's **Maintenance mode** is on (be/CONTEXT.md § Maintenance mode), every `/api/v1/portal/*` call, every `/api/v1/public/*` call the portal makes (the staff sign-in step included) and the `staff` pool's own routes (`/api/v1/auth/staff/*` — sign-in, session reads, password reset) answer, before any auth or Tenant resolution:

```
503 Service Unavailable
Retry-After: 30
{ "error": "maintenance", "message": "<the platform's message>" }
```

No staff role, impersonation or studio is exempt. fe-portal replaces a studio's portal with a full-page screen showing `message` and re-checks `GET /api/v1/public/maintenance` (`200 { "maintenance": false }` once it is off) about every 30 seconds, reloading into the portal when it gets through. The super portal is never closed: `/api/v1/platform/*` and `/api/v1/auth/platform/*` stay open, and the switch itself is there:

| Method | Path | Effect |
|---|---|---|
| GET | `/api/v1/platform/maintenance` | `{ enabled, message, updated_by, updated_at }` — `updated_by` is the operator's email, both null until anyone has switched it. Read fresh, not from the gate's cache. |
| PUT | `/api/v1/platform/maintenance` | `{ enabled: boolean, message?: string }` (message trimmed, 1–500 characters; omitted keeps the stored one). Records the operator and the time; takes effect in this process at once and in any other within a few seconds. A blank message is `400`. Like every platform route, `404` to anyone not on `PLATFORM_ADMIN_EMAIL`. |

### Super portal two-factor

Every operator has an authenticator app, and a session opens the super portal only if that session itself proved one. `requirePlatformAdmin` (`middleware/platform-admin.ts`) checks three things on every `/api/v1/platform/*` request: a `platform` pool session, its email on `PLATFORM_ADMIN_EMAIL`, and `platform_auth_sessions.second_factor = 'authenticator'` for an operator who has one enrolled. Failing either of the first two is `404 not_found`. Failing the third is

```
403 Forbidden
{ "error": "two_factor_setup_required", "next": "confirm_email" | "set_up" | "sign_in" }
```

`next` is the step this session is at. fe-portal shows it in place of whichever page heard the refusal (`lib/two-factor-setup.ts`, `components/platform/two-factor-setup.tsx`); on `sign_in` it signs the session out, since only a new sign-in can use the authenticator.

| Method | Path (`/api/v1/platform/two-factor`) | Effect |
|---|---|---|
| POST | `/setup/email-code` | Mails the operator a code. `{ sent: true }`. Only at `confirm_email`. From here on their password alone gives no session: sign-in asks for a mailed code until the setup is done. |
| POST | `/setup/email-code/confirm` | `{ code }`. The session moves to `set_up`. Knowing the password is therefore not enough to enrol a device. |
| POST | `/setup/authenticator` | `{ key, uri }`: a new setup key in base32, and the same as an `otpauth://` link. Only at `set_up`; it replaces any key shown before. |
| POST | `/setup/authenticator/confirm` | `{ code }`, the app's first. Two-factor is on, this session has it, and the operator's other sessions end. `{ backup_codes }`: ten, shown this once. |
| POST | `/backup-codes` | `{ code }`, a fresh one from the app. `{ backup_codes }`: ten new ones; the old stop working. Behind the whole gate. |

The `setup` routes skip only the third check. Called out of turn they answer the same `403` with the right `next`, or `409 two_factor_already_set_up`. A wrong code is `400 invalid_otp`, a spent or expired mailed one `400 otp_expired`, and after ten wrong codes in a row an operator waits fifteen minutes: `429 too_many_requests` with `retry_after` in seconds. That is the lock the pool keeps on codes at sign-in.

Signing in afterwards takes the password, then the app's code or a backup code, each of which works once. The mailed code is no longer offered, sent or accepted, "trust this device" is not honoured, and a password reset changes nothing here. The pool serves only what the super portal uses (`platformPoolDoor`, `services/auth/operator-two-factor.ts`); any other Better Auth path under `/api/v1/auth/platform` is `404`. `auth_events` records `two_factor_enrolled`, `code_failed`, `backup_code_used`, `backup_codes_regenerated` and `two_factor_reset`. A lost phone with no backup codes is `deployment.md` § the `platform` pool. Studio staff are the `staff` pool, where a second factor is optional.

---

## 2. Admin endpoints — `routes/portal/admin/*`

All endpoints are prefixed with `/api/v1/portal/admin`. Verbs and bodies are summarized; Zod schemas live next to each route file.

### `locations.ts`
| Method | Path | Body / params | Effect |
|---|---|---|---|
| GET | `/locations` | `?include_archived=true` | List `locations` |
| GET | `/locations/:id` | — | Detail |
| POST | `/locations` | `{ name, address, gmaps_url?, phone? }` — `gmaps_url` is a web link, kept as https (an http one is saved as https) | Insert |
| PATCH | `/locations/:id` | partial | Update |
| GET | `/locations/:id/live-unlimited-count` | — | `{ count }` — live Unlimited Plans whose Home Location is this one (§6's reading of live: active, and Dormant or unexpired). Informational: the archive confirmation names it, it never blocks. |
| POST | `/locations/:id/archive` | — | Set `archived_at = now()`. **Blocks** if any `classes` / `workshops` / `pt_sessions` reference this location AND have `lifecycle='active'` AND `ends_at > now()`. Returns `409 location_in_use` with the offending session list. |
| POST | `/locations/:id/unarchive` | — | Clear `archived_at` |

### `entities.ts`
The studio's Entities: what it sells packages under (`be/CONTEXT.md` § Entity). Admin only, like everything under `/admin`. `in_use.class_types` counts the Entity's live (not archived, not deleted) Class Types, sub-types included; the package counts are zero until packages carry an `entity_id`.
| Method | Path | Body / params | Effect |
|---|---|---|---|
| GET | `/entities` | `?include_archived=true` | `{ entities: [{ id, name, slug, position, archived_at, in_use: { class_types, class_packages, pt_packages, corporate_packages } }] }` in display order; live ones only unless asked |
| POST | `/entities` | `{ name, slug? }` | Insert, last in order. The slug is the one typed, else made from the name; `400 entity_slug_invalid` when it is not URL-safe or none can be made. |
| PATCH | `/entities/:id` | `{ name?, slug? }` | Rename and/or edit the slug; a rename leaves the slug alone. |
| PUT | `/entities/order` | `{ ids }` | Set the display order. `ids` must be every live Entity once, else `400 entity_order_invalid`. Returns the list. |
| POST | `/entities/:id/archive` | — | Set `archived_at`. `409 cannot_archive_last_entity` for the studio's last live Entity; `409 entity_in_use` with the counts for one that still holds Class Types or packages; `404 entity_not_found` for an unknown or already archived id. |

A name or slug another **live** Entity of the studio has, in any casing, is `409 entity_name_taken` / `entity_slug_taken`; an archived Entity gives both back.

### `rooms.ts`
Physical spaces, location-scoped. Building block under "Building Blocks" in fe-portal.
| Method | Path | Body / params | Effect |
|---|---|---|---|
| GET | `/rooms` | `?location_id=&include_archived=true` | List `rooms` (optionally filtered to one location) |
| GET | `/rooms/:id` | — | Detail |
| POST | `/rooms` | `{ location_id, name, capacity }` | Insert. `capacity` must be ≥ 1. |
| PATCH | `/rooms/:id` | `{ name?, capacity? }` | Update (location is immutable) |
| POST | `/rooms/:id/archive` | — | Set `archived_at`. **Blocks** with `409 room_in_use` if any active future `classes` / `workshop_days` / `pt_sessions` reference it. |
| POST | `/rooms/:id/unarchive` | — | Clear `archived_at` |

**Scheduling integration.** `room_id` is now a **required** field on the create/reschedule paths for classes (`schedule.ts → POST /schedule/classes`), workshop days (`workshops.ts → POST/PATCH /workshops/:id/days`), and PT sessions (`pt-sessions approve`). The service layer validates the room belongs to the session's location (`400 room_location_mismatch` / `400 room_archived` / `404 room_not_found`) and that it is clash-free — two active sessions can't share a room at overlapping times, checked across all four event kinds. The same check covers instructors: nobody on the roster, main or supporting, may already be booked in that window. Either way a clash returns `409 schedule_conflict` with `{ subject, subject_id, message, conflicts: [{ kind, id, starts_at, ends_at }] }`, where `message` is the admin-facing sentence naming who is taken and by what.

### `class-types.ts`
Same CRUD shape as locations. Archive is blocked if any non-archived `instructor_class_types` references the type, or any active future `classes` / `workshops` reference it.

Every Class Type belongs to an Entity (`entity_id`, in every read; stored on sub-types too). Rows from before Entities carry the studio's first one (migration 0145).

| Method | Path | Body / params | Effect |
|---|---|---|---|
| POST | `/class-types` | `{ name, description?, difficulty?, parent_id?, entity_id? }` | A top-level type takes `entity_id`, else the studio's first live Entity. A sub-type (`parent_id` set) takes its parent's; any `entity_id` on it is `400 class_type_entity_inherited`. Another studio's or an unknown Entity is `404 entity_not_found`, an archived one `409 entity_archived`. |
| PATCH | `/class-types/:id` | same, each optional | `entity_id` on a top-level type moves it, and every sub-type (archived ones too) in the same transaction. A reparent takes the new parent's Entity; a sub-type made top-level keeps its own. `entity_id` on a row that is or becomes a sub-type is `400 class_type_entity_inherited`. A move touches no `classes` or `bookings` row and cancels nothing. |
| GET | `/class-types/:id/entity-preview` | `?entity_id=` (required) | `{ upcoming_classes, bookings }`: the active classes that have not ended (app clock) of the type and its sub-types, and the confirmed class bookings on them; `0`/`0` for the Entity it is already in. Read-only. `400 class_type_entity_inherited` for a sub-type. |

The public (`/public/class-types`), instructor (`/portal/instructor/catalog/class-types`) lists, and a class's `class_type` in the member class card and detail, carry `entity_id` too.

### `instructors.ts`
| Method | Path | Effect |
|---|---|---|
| GET | `/instructors` | List with `?status=pending|active|archived`, from `staff_users`. Each row carries `photo_url`, the instructor's own Profile picture or null. |
| POST | `/instructors` | Create `staff_users` row (role=`instructor`, status=`pending`) + `instructors` row + `instructor_class_types` rows + auto-fires staff invitation (see §3a). It takes no photo: a picture is only ever set by its owner (#471). A bio past 2000 characters is `400 invalid_request` with a `message`, and nothing is written: the one bio limit, as on `PATCH /staff/:id` and the Instructor's own `PATCH /profile` (`services/auth/staff-bio.ts`). |
| POST | `/instructors/:id/resend-invite` | Re-issue invitation (§3a) — only if `status='pending'` |

### `policy.ts`
| Method | Path | Body | Effect |
|---|---|---|---|
| GET | `/policy` | — | `{ global_policy, pt_booking_config }` |
| PATCH | `/policy/global` | `{ cancel_cap_enabled, cancel_cap_count, cancel_cap_cycle_days, class_window_hours, pt_window_hours }`, each optional | Update singleton row. `cancel_cap_enabled` (#318) switches the Cancellation Cap; off, every in-time member cancel returns and the count and cycle are kept but unread. `GET /policy`'s `global_policy` carries it too |
| PATCH | `/policy/pt` | `{ book_in_advance_days?, min_book_in_advance_days? }` (either or both, 1..365) | Update singleton row. A minimum above the maximum, counting the stored value of whichever is omitted, is 400 `min_book_in_advance_after_max` |

### `class-packages.ts` (admin)
| Method | Path | Notes |
|---|---|---|
| GET | `/class-packages` | List with `?status`, `?kind=credit_bundle\|unlimited\|trial`, `?entity=<id>` (see Package Entities below). Default sort: trial first, then credit_bundle, then unlimited (matches fe-client `/packages` ordering). |
| POST | `/class-packages` | Insert `class_packages` row. CHECK constraint enforces kind-specific column requirements (credits + validity_days for `credit_bundle`; duration_months for `unlimited`; credits + validity_days for `trial`). |
| PATCH | `/class-packages/:id` | Edit name, description, status. Price changes apply to **future** purchases only — existing `client_packages` rows are immutable. An edit may carry the full `promotions` list; the package's fields and its Promotions save together or not at all (one savepoint, as `POST` does), and a Promotion that ends at or before its start is `400 invalid_request` with a sentence, on `POST` and `PATCH` of both package kinds. |
| POST | `/class-packages/:id/archive` | Soft delete; existing client_packages remain valid until `expires_at`. |

**Trial semantics.** A trial is no kind: it is `is_trial: true` on a Credit Bundle, Unlimited Plan or PT package, taken on create only — there is no separate route (`be/CONTEXT.md` § Trial). The once-per-type-per-Entity gate lives at purchase time (`be-client.md` §4e), in `grantPackage` (`services/packages/trial-standing.ts`) under the member's `clients` row lock — no index decides it (migration 0148 dropped `client_packages_trial_unique_per_client`). Admin **may** publish several active trials, but a single client can hold at most one of each Trial Type per Entity across all of them, whatever grants it (a sale, a $0 trial, a promo-zeroed sale, a Complimentary Package). A held package with no catalogue source (imported) counts against every Entity.

### `pt-packages.ts` (admin)
Same shape as class-packages, with PT-specific fields. Adds `description` column edits.

### Prices

Every price a studio sells at (class, private-session and corporate packages, a promotion's special price, merch, a workshop tier and its early bird, the Cross-Location Add-On rate) follows one rule, in `be/src/shared/sale-price.ts`: at most two decimals, and either S$0 or at least S$0.50, the least Stripe charges a card. Anything else is refused `400` with a sentence, never rounded. An edit may send back a lower price the row already has, so a row from before the rule stays editable; it may not move to another one.

### Package Entities (#556, spec #554)

Every catalogue package (Credit Bundle, Unlimited Plan, Trial, PT package, Corporate package) belongs to an Entity (`be/CONTEXT.md` § Entity). The column is `entity_id` on `class_packages`, `pt_packages` and `corporate_packages`; it is nullable in the database for this deploy (`migrations/README.md` rule 0) and always filled by the API. A package a member holds has no column of its own: it reads its Entity through `source_class_package_id` / `source_pt_package_id`, so a move takes it along.

- **Create** (`POST /class-packages`, `/pt-packages`, `/corporate-packages`): `entity_id` is optional: left out, the package takes the studio's first live Entity (by display order), as a top-level Class Type does, and is never stored with none. An `entity_id` that is not an id is `400 invalid_request` with a sentence; an id this studio does not have (another studio's included) is `404 entity_not_found`; an archived Entity is `409 entity_archived`.
- **Edit** (`PATCH .../:id`): `entity_id` is optional and moves the package; the same refusals apply, but only when it changes the Entity, so a package in an Entity since archived can still be edited. A move cancels no booking and touches no held package. An edit that names only the Entity is a field update on a Corporate package.
- **Unarchive** (and a status edit back to `active`): `409 entity_archived` when the package's Entity has since been archived; move it to a live Entity first.
- **List** (`GET /class-packages`, `/pt-packages`, `/corporate-packages`): optional `?entity=<id>`; every row carries `entity_id` and `entity: { id, name, slug }` (null on a row from before Entities that nothing has backfilled).
- **Move preview** (`GET /class-packages/:id/entity-preview?entity_id=`, same under `/pt-packages` and `/corporate-packages`): `{ members_holding: n }`, the distinct members with a live (`active`) holding of the package. Always `0` for a Corporate package, which no member holds as a package. A read; it refuses the same Entities the move does.
- **Services** (`createClassPackage`, `createPtPackage`, `createCorporatePackage`) take an optional `entityId` and default to the studio's first live Entity by display order, so callers that never name one (tests, the e2e studio) keep working. The routes never lean on the default.
- **Member and visitor reads** (`/public/packages`, `/public/corporate-packages`, `/me/class-packages`, `/me/pt-packages`, `/me/corporate-packages`) carry `entity_id` and `entity` on each package.
- `POST /entities/:id/archive` counts packages on sale (`status = 'active'`, not removed) toward `entity_in_use`; an archived or removed package does not hold its Entity.
- **Archive and restore**: `entity_id` travels in a studio's export and import; an archive taken before it puts its packages in the first live Entity (`services/tenants/transfer-upgrade.ts`). Migration `0145` backfilled the studios that existed. The Mindbody transform emits one "All classes" Entity and puts every package in it.

### `promotions.ts` (admin — `admin-restructure.md` §5d, §19, `fe-client-features.md` §6.1)

Promotions are nested under their parent (class package, PT package, or workshop). There is no top-level Promotions page in the admin nav — the editor lives inside the package/workshop dialog. The API mirrors that shape.

| Method | Path | Notes |
|---|---|---|
| GET | `/class-packages/:id/promotions` | List promotions on this class package (any status) |
| POST | `/class-packages/:id/promotions` | `{ label, kind: 'percent'\|'special_price', percent_off?, special_price_sgd?, starts_at, ends_at }`. CHECK enforces kind-specific column presence. |
| PATCH | `/class-packages/:id/promotions/:promotion_id` | Edit any field. **No retroactive effect** — already-purchased `client_packages.applied_promotion_id` rows are frozen. |
| POST | `/class-packages/:id/promotions/:promotion_id/archive` | Manual disable independent of time window |
| GET / POST / PATCH / DELETE | `/pt-packages/:id/promotions[/:promotion_id]` | Same shape on PT packages |
| GET / PUT | `/workshops/:id/promotions` | The workshop's active promotions, and the replace-the-set save (`{ promotions: [...] }`, as for the packages above). The editor saves them with the workshop's one `PATCH /workshops/:id`. |

**Best-price-wins is server-side at purchase.** Admin does not pick "the active" promotion — every windowed `status='active'` row is a candidate. See `services/promotions/resolve.ts:bestPriceFor(parent_type, parent_id)`.

**Validation warnings (non-blocking).** When a promotion's effective price is higher than the parent's regular price, the API returns `200` with a `warnings: ['promotion_higher_than_regular']` field so the fe surfaces it but allows the write — best-price-wins simply ignores the row at purchase.

### `promo-codes.ts` (admin — `spec-pre-launch-batch.md` §9–§11)

**Not nested, unlike `promotions.ts` above.** A Promotion belongs to exactly one product so its editor lives inside that product's dialog; a Promo Code crosses products and cannot, so it gets a top-level router and a page of its own under Packages. Rules live in `services/packages/promo-codes.ts` (pure — refusals returned, not thrown); the database half is `services/packages/promo-code-admin.ts`.

| Method | Path | Effect |
|---|---|---|
| GET | `/promo-codes` | List, `?status=active\|archived`. Each row carries `redemption_count` and `terms_frozen`. |
| GET | `/promo-codes/products` | The products a code may be scoped to. **Corporate packages are absent entirely** — not an unchecked box. Workshops appear at workshop level, never tier. |
| GET | `/promo-codes/:id` | One code with its scope rows |
| POST | `/promo-codes` | `{ code?, label, kind: 'percent'\|'amount', percent_off?, amount_off_sgd?, max_redemptions?, expires_at?, applies_to_all, products[] }`. Omit `code` and one is generated from `ABCDEFGHJKMNPQRSTUVWXYZ23456789` (8 chars, no `0`/`O`/`1`/`I`/`L`), retrying on the unique violation. Custom text is normalised (trimmed, upper-cased) and must match `^[A-Z0-9-]{3,24}$`. `max_redemptions` and `expires_at` are independently nullable — all four combinations are legal. |
| PATCH | `/promo-codes/:id` | Label, expiry, cap and product list are editable for the code's whole life. `code` / `kind` / `percent_off` / `amount_off_sgd` are accepted **only until the first Redemption**, then `409 promo_code_terms_frozen` — changing either rewrites terms a member has accepted. |
| POST | `/promo-codes/:id/archive` | Refuses new Redemptions and leaves held places to lapse. The row is never deleted. |
| POST | `/promo-codes/:id/unarchive` | Back to `active` |

**Two invariants the database cannot hold, enforced in the service.** `applies_to_all = true` means *no* scope rows (`400 promo_code_scope_conflict` / `promo_code_scope_empty`) — it spans rows. And `promo_code_products.product_id` carries no foreign key, exactly like `promotions.parent_id`, so existence is checked at write (`400 promo_code_product_not_found`).

### `schedule.ts` (workspace-scoped)
| Method | Path | Effect |
|---|---|---|
| GET | `/schedule` | Unified timetable: union of `classes`, `workshop_days` (one tile per day with `Day N/M` chip per `admin-restructure.md` §7c), `pt_sessions`; a cancelled class or private session is listed with `event_state: 'cancelled'` (#445). **Filtered to the active workspace location.** Query filters: `?instructor_id`, `?class_type_id`, `?from`, `?to`, `?type=class\|workshop\|pt`, and `?entity=<entity id>` (#563; an id here, where the member routes take a slug). Every class row carries `entity_id` (its Class Type's Entity, null on every other kind). `entity` narrows **classes only**: workshops, private sessions and corporate sessions stay in the answer under every Entity, unlike `class_type_id`, which hides workshops and corporate sessions. An id that is no Entity of the studio's (another studio's included) leaves no classes; an archived Entity's id still answers, from its past classes; a value that is not a UUID is `400`. Each row carries `event_state` computed at read time per `services/policy/event-state.ts`. `capacity` is **attendance capacity** (`capacity_online + capacity_buffer`; the waitlist is not a seat — `admin-restructure.md` §7d). Class rows add `attendance_capacity`, `online_used`, `buffer_used`, `overbook_used` and `attending` (every confirmed booking, also `booked_count`), and `waiting` (members in the class's live waitlist; the cell shows "+N waiting"); those six are `null` on every other kind. |
| GET | `/schedule/classes/:id` | Class detail. Carries `entity_id` (its Class Type's Entity; Admin read only, #563) and the same five seat fields, and each `attendees[]` row its `seat` (`online` \| `buffer` \| `overbook`), `source` (`direct` \| `classpass` — a ClassPass booking, #408, badged on the roster to Admins and Instructors) and `promoted_from_waitlist` (the booking is some `waitlist_entries.booking_id`), and `cancel_preview` — `{ credits, package_name, unlimited, late }` for the staff cancel dialog (#320; `late` = inside the class's effective window), null on a row that cannot be cancelled (no-show, attended); `services/bookings/staff-cancel-preview.ts`. `attendees[]` holds confirmed and no-show bookings only; **`cancelled_bookings[]`** (#352) holds the ones cancelled off the class, newest cancellation first — on a cancelled class, everyone who was booked: `{ booking_id, client: { id, name }, credits_used, cancelled_at, cancelled_by, cancelled_by_name, late, outcome, who_line, outcome_line }`, the shared cancellation summary as on `GET /clients/:id`. A cancelled booking is never checked in (`409 booking_cancelled`). Every count is `services/bookings/seats.ts`. The waitlist (spec-waitlist §10): `waiting`, `waitlist_enabled` (the studio switch — off, the line still lists and can be worked) and `waitlist[]` in queue order `(joined_at, id)`: `{ entry_id, position, client: { id, name }, joined_at, source, payment_status }`, where `source` is `member` or `classpass` (a **ClassPass waiting entry**, be/CONTEXT.md) and `payment_status` is `{ status: 'pending', package_name }` or `{ status: 'cannot_pay', reason }` — the member's **Default payer** (be/docs/adr/0010) worked out at read time, nothing written — or `{ status: 'classpass' }` on a ClassPass waiting entry, which needs no package. Add to class books a ClassPass waiting entry as a ClassPass booking (no package, no credits, New, no email). `services/waitlist/staff.ts:waitlistPanel`. |
| POST | `/schedule/classes/:id/waitlist` | Put a member in a full class's line from Add member's prompt (spec-waitlist §7). Body `{ client_id }`. The member's own join (`services/waitlist/entries.ts:join`) with the same refusals in the same order (`waitlist_disabled`, `waitlist_closed`, `already_booked`, `already_waitlisted`, `class_not_full`, `waitlist_full`, the package-selection codes), plus `404 client_not_found`. `201 { entry_id, position }`; the staff member is the audit record. |
| POST | `/schedule/classes/:id/waitlist/:entryId/promote` | **Add to class** (spec-waitlist §7). Body `{ overbook?: boolean }`. Books that waiting member whatever the Cancellation Window says: a free **online** seat, else a **buffer** seat, else an **overbook** seat when `overbook: true`. Paid for by the member's **Default payer** (be/docs/adr/0010); the entry becomes `promoted` with `booking_id` and `resolved_by` = the staff id. The `class_waitlist_promoted` email goes only while the class is still outside the window (its free-cancel promise holds). `201 { booking_id, seat, qr_token, code, paid_with: { client_package_id, name, kind } }` — `paid_with` names the package charged. Refusals: `409 class_full { waitlist_open, waiting, capacity_waitlist }`; the package-selection codes (the member stays `waiting`); `409 already_booked`; `400 class_already_started`; `404 class_not_found` / `waitlist_entry_not_found`. |
| DELETE | `/schedule/classes/:id/waitlist/:entryId` | **Remove** a waiting member: the entry becomes `removed`, `resolved_by` = the staff id; everyone behind moves up. `204`; `404 waitlist_entry_not_found` when it is no longer waiting. |
| GET | `/schedule/classes/:id/packages?client_id=` | The member's class packages read against this class (#333) — what Add member's **Pay with** select lists. `200 { default_client_package_id, packages: [{ id, name, kind, running, remaining, expires_at, activation_end_if_picked, location, eligible, reason }] }`: the member Book sheet's `my_packages` shape (`services/bookings/book.ts:staffPackagesForClass`), every live class-family package in default order, each `eligible` or with its `reason`, a Dormant one with the end date picking it would stamp; `default_client_package_id` is the **Default payer**. Read-only. `404 class_not_found` (not active, or another studio's) / `client_not_found` (another studio's member, or blocked). |
| POST | `/schedule/classes/:id/bookings` | Book a member onto the class (spec-waitlist §7). Body `{ client_id, overbook?: boolean, client_package_id?: uuid }`. The member's booking in every respect — package selection, debit, Activation, QR — except the seat: a free **online** seat first (even with members waiting), else a **buffer** seat while one is free, else an **overbook** seat when `overbook: true` — the same order as **Add to class** below. `client_package_id` is staff's pick of the member's packages (#333), under the member's own rule: it pays if it is Eligible, and is refused with its own reason if not, even when another package could pay; `404 client_package_not_found` when it is not one of the member's live class packages. Absent, the member's **Default payer** pays (be/docs/adr/0010) — running soonest-ending first, then Dormant with Unlimited Plans before credits. `201 { booking_id, seat, qr_token, code, paid_with: { client_package_id, name, kind } }` — `paid_with` names the package charged. Refusals: `409 class_full { waitlist_open, waiting, capacity_waitlist }` (online and buffer full and no overbook; with `waitlist_open` the portal offers "Add to waitlist" — `POST …/waitlist` below); `409 time_clash { client_id, client_name, clash }` — the member holds a booking whose time overlaps the class; the portal asks "Book anyway?" and retries with `allow_clash: true`, which admins and instructors may both send and the audit row records as `payload.detail.allow_clash` (`class-booking-lifecycle.md` §3.6). The same `time_clash` / `allow_clash` pair is on `POST …/waitlist`, `POST …/waitlist/:entryId/promote`, PT scheduling (`POST /pt-sessions/:id/schedule`, `POST /pt-sessions/manual`, `POST /pt-sessions/sessions/:id/members`, `PATCH /pt-sessions/sessions/:id` when it moves or gains a partner) and the instructor's own PT routes; `409 already_booked`; the package-selection codes `insufficient_credits` / `location_not_covered` / `plan_expires_before_class` / `not_accepted` / `package_refund_in_progress` (staff pressed Refund on it: be/CONTEXT.md § Refund); `400 class_already_started`; `404 class_not_found` / `client_not_found` (a member of another studio, or blocked). |
| POST | `/schedule/classes` | Create class instance. Body includes `capacity_online`, `capacity_waitlist`, `capacity_buffer` (the structured capacity per `admin-restructure.md` §7d) and optional `instructor_pay_sgd` (pay to the main instructor — see `payroll.ts`). `location_id` must be an active location. All three capacities 0 is `400 capacity_required` with a `message` to show, on this create, on the PATCH below, on a series preview or commit, and on the instructor's routes (#256). A `class_type_id` that is not one of this studio's class types (a well-formed id nobody has, or another studio's) is `404 class_type_not_found` on this create, on the PATCH below and on the instructor's create, and nothing is written; a class type the studio has deleted is refused alike, an archived one is not. |
| PATCH | `/schedule/classes/:id` | Edit (rejects if any confirmed bookings AND material change, e.g. moving start time more than 15 min). Lowering `capacity_online` below the **online** seats taken is `409 capacity_below_bookings { confirmed }`; buffer and overbook seats don't count against it. A class that has started is `409 class_ongoing` / `class_completed`, except an edit naming only instructors: `main_instructor_id`, `supporting_instructors` / `supporting_instructor_ids`, and `instructor_pay_sgd` or a row's `pay_sgd` for someone new to that place (the pay of someone who stays is set in Finance). It takes only an instructor of the studio, but asks nothing about clashes or leave: who taught is a fact, and two who swapped classes could not otherwise be put right. No member is emailed. Before or after the start, a new main instructor is Unpriced unless their pay is sent with them. An edit may not give an upcoming class a start that has already passed, booked or not — `400 starts_at_in_past` — since a started class can no longer be moved back and its Instructor Pay is owed (#246); nor an end at or before its start, whichever of the two the edit moves — `400 ends_at_must_be_after_starts_at`. A `class_type_id` that is not one of this studio's class types is `404 class_type_not_found`, before anything is written. |
| POST | `/schedule/classes/:id/cancel` | Admin cancellation — see §3b |
| GET | `/schedule/pt/:id` | Private session detail: time, type, instructor and pay, supporting instructors, Location, room, capacity, `pt_request_id` (what cancelling posts against), `origin` (`portal` for a manual session staff added, `member` for a request, null once the requester is deleted) and `clients[]`: `{ id, name, code, check_in_state, is_requester, package: { id, name, sessions_left } \| null }` — `package` is the one paying their seat as it stands now, and a member removed and added back is listed once, by their confirmed booking (#338). `services/schedule/detail.ts:getPtSessionDetail`, serialized by `routes/portal/pt-session-detail.ts`. `404 pt_session_not_found`. |
| POST | `/schedule/series/preview` | **Class Series** preview. Body: `class_type_id`, `main_instructor_id`, `instructor_pay_sgd`, `supporting_instructors: [{ instructor_id, pay_sgd }]`, `location_id`, `room_id`, `weekday` (ISO 1 = Mon … 7 = Sun), `start_time` / `end_time` (`HH:MM`, Tenant-local), capacity triple, `credit_cost`, `first_date` / `last_date` (`YYYY-MM-DD`, at most a year apart), `excluded_dates`. Returns `{ dates: [{ date, starts_at, ends_at, clashes }], clash_count }` — `clashes` are `schedule_conflict` payloads (room, instructor, leave). |
| POST | `/schedule/series` | Commit the same body: re-checks every date in one transaction and creates all classes (each with `series_id`) or none — `409 series_conflict { dates }`. Skipped dates are `excluded_dates`. `201 { series, class_ids }`. |
| GET | `/schedule/series/:id` | The series template, `last_date`, `excluded_dates`, `ended_from`. |
| POST | `/schedule/series/:id/extend/preview` | `{ last_date, excluded_dates? }` → the new dates after the current last date, with clashes. Dates that already have a class of the series are never offered. |
| POST | `/schedule/series/:id/extend` | Commit the extend, all or nothing. Safe to repeat. `409 series_ended` once ended. |
| POST | `/schedule/series/:id/end` | `{ from_date }` → cancels the series' unbooked classes from that date, each as `/schedule/classes/:id/cancel` cancels a class (its waitlist entries `removed`, and each member still waiting emailed `admin_cancel_class` after commit), and returns `{ ended_from, cancelled_class_ids, booked_classes: [{ class_id, starts_at, booked_count }] }` for the admin to cancel through `/schedule/classes/:id/cancel`. |
| POST | `/schedule/workshops/:id/cancel` | Admin cancellation of an entire workshop (all days, all tiers) . Nobody is refunded automatically (#272): an admin refunds each paid place, and the bell lists the unrefunded ones (`workshop_cancelled_unrefunded`) — see §3b. **No** workshop create/edit here; those live in `workshops.ts`. |
| GET | `/schedule/workshops/picker` | Lists workshops in the active workspace that have at least one future `workshop_day`. Powers the "+ Workshop" picker in the scheduler per `admin-restructure.md` §7c — selecting from this list **does not create anything**; it just navigates to the workshop's days. |

Series create (preview and commit) is also on the instructor schedule (§4); extend and end are admin only. Both mounts get the create routes, and the series wire shape, from `routes/portal/class-series.ts`, which states per surface what the body accepts and what is forced. The other routes the two schedules share are written once the same way, each mounted under the surface that calls it: the timetable read in `routes/portal/timetable-read.ts`, class create in `class-create.ts`, a member's packages and Add member in `class-booking.ts`, and the class detail in `class-detail.ts` (the Admin's detail and the Instructor's roster read, with the Admin-only fields marked). The Instructor mount lists each gated path with its Instructor Permission, before the module that serves it (§4).

**Cancellation Window** (`be/CONTEXT.md` § Cancellation Window). A class has no window of its own: every class is judged by the studio's class window on the Policy page (`global_policy.class_window_hours`), read at the time of the action. The per-class window of #313 was removed (its columns are unread, and dropped by a contract migration in a later deploy): class and series create/update no longer take `cancel_window_hours` (the key is ignored if sent), and class and series rows no longer return `cancel_window_hours` or `effective_cancel_window_hours`. _Transitional, until the contract migration drops the columns:_ the admin class detail still returns `cancel_window_hours: null`, and the member catalogue and class detail return `effective_cancel_window_hours` as the studio's window, so frontend bundles from before the change keep working through the deploy.

**Package rule** (#323, `be/CONTEXT.md` § Package rule). `POST /schedule/classes`, `PATCH /schedule/classes/:id`, `POST /schedule/series` and its preview, and the instructor's `POST /schedule/classes` and series take an optional `package_rule: { mode: 'all' | 'only' | 'except', package_ids: uuid[] }` naming exact catalogue class packages, archived ones included. Omitted on create is *accepts all*; on `PATCH`, unchanged. `only` with no packages is `400 package_rule_empty`; a package that is not one of this studio's class packages (a PT or corporate package, another studio's, an unknown id) is `400 package_rule_invalid_package` with the offending `package_ids`. `PATCH` with `preview: true` writes nothing and answers `{ would_cancel: n }` — the confirmed bookings on the class (never one already checked in) paid by a package the new rule refuses. Without it, the rule is saved and exactly those bookings are cancelled in the same transaction through the single-booking cancel with the studio-initiated reason `package_rule_changed`: refunded in full to the package that paid, the seat offered to the waitlist, not counted against the member's cancellations; each member is emailed `class_rule_cancelled` after commit. A series copies its rule onto every class it creates and every class an extend adds; editing one class's rule never reaches the series. `PUT /schedule/series/:id/package-rule` (admin, body `{ mode, package_ids }`) changes the series' own rule, which reaches only the classes it adds from then on; the classes it already made keep theirs, so it previews nothing and cancels nothing. Class rows (create, update, `GET /schedule/classes/:id`, the instructor's create and roster) and series rows return `package_rule: { mode, packages: [{ id, name, kind, archived }] }`. The picker's list: admins read `GET /class-packages`; instructors `GET /portal/instructor/catalog/class-packages` → `{ class_packages: [{ id, name, kind, status }] }`, archived included, no prices. Staff booking a member and staff promoting from the waitlist refuse `409 not_accepted` when the class accepts nothing the member holds; the waitlist panel's `payment_status.reason` can be `not_accepted`.

### `merch.ts` (global)

Studio goods the member pays for online and collects in person. No stock count, no location, no fulfilment state: the `merch_orders` row IS the purchase history line the front desk hands the item over against. Admins manage it like every other global surface.

| Method | Path | Effect |
|---|---|---|
| GET | `/merch` | List merch, title-ordered. `?include_archived=true` to include archived rows (the page shows both). |
| POST | `/merch` | `{ title, description?, price_sgd }`. Returns the row; the photo is a follow-up call. |
| PATCH | `/merch/:id` | Edit any of the above, plus `{ archived: boolean }` — archiving hides the item from `/public/merch` and refuses new checkouts. |
| POST | `/merch/:id/image` | Multipart, field name `file`. JPG/PNG/WebP, max 5MB — checked server-side after `bodyLimit` refuses an oversized body (400 `invalid_request` when the body is not `multipart/form-data`, 400 `image_required` when it carries no file, 413 `image_too_large`, 400 `image_type_not_allowed`, 400 `image_empty`, 422 `image_storage_unavailable` when R2 is unconfigured). Key is deterministic (`merch/<id>.<ext>`), so re-uploading replaces rather than orphans, and it is written only after the object is in the bucket. |
| DELETE | `/merch/:id` | Hard delete — nothing references a merch row (`merch_orders.merch_id` is `ON DELETE SET NULL`, and the order keeps its frozen `title`/`amount_sgd`). |

### `workshops.ts` (workspace-scoped — `admin-restructure.md` §19, `fe-client-features.md` §4.1)

Workshops are configured under Packages (not Schedule). Three-stage editor: **Basics → Days → Tiers**. Workshop's `location_id` is fixed at creation; admin sees only their workspace's workshops.

| Method | Path | Effect |
|---|---|---|
| GET | `/workshops` | List workshops in the active workspace (filtered to the selected location). `?status=active\|cancelled`, `?has_future_days=true`. |
| GET | `/workshops/:id` | Detail with `days[]`, `tiers[]`, `tier_days{}`, `images[]`, `instructors[]`, `promotions[]`. |
| POST | `/workshops` | `{ name, description_html?, location_id, main_instructor_id, main_instructor_pay_sgd?, supporting_instructors[]?, cover_r2_key?, image_r2_keys[]?, days[]?, tiers[]?, promotions[]? }`, with `days` and `tiers` as `PUT /workshops/:id/schedule` takes them and `promotions` as `PUT /workshops/:id/promotions` does. The workshop, its days, tiers and promotions are made in one transaction (`createWorkshopWithSchedule`), so any refusal leaves no workshop behind for a second save to duplicate. Returns the workshop row, 201. `location_id` must be an active location. `description_html` keeps text formatting and links alone (`p`, `br`, `strong`, `b`, `em`, `i`, `u`, `ul`, `ol`, `li`, `h2`–`h4`, `blockquote`, and `a` to an http, https or mailto address): any other tag goes and leaves its words, a block such as `div` or a table row as a paragraph of its own and `h1` as `h2`, and the words stay as typed (`&` is not respelled), cleaned on save and on every read (`services/workshops/description.ts`). |
| PATCH | `/workshops/:id` | The editor's save: every part of an edit in one request, all or nothing (`updateWorkshopWithSchedule`). The basics (`name?`, `location_id?`, `description_html?`, `cover_r2_key?`, `main_instructor_id?`, `main_instructor_pay_sgd?`, `supporting_instructors?` or the older bare `supporting_instructor_ids?`, `image_r2_keys?`) keep their meaning: an omitted field is left as it is, an omitted `pay_sgd` keeps the recorded pay, and an explicit `null` is Unpriced. It also takes `days` and `tiers`, as `PUT /workshops/:id/schedule` takes them, and `promotions`, as `PUT /workshops/:id/promotions` does; an omitted `promotions` leaves them as they are and an empty list archives them all. `days` and `tiers` come together or not at all: one without the other is refused 400 as an invalid body before anything is written. A body with neither, nor `promotions`, is a basics-only save as before. A save carrying them runs in one savepoint, in this order: the workshop row is held `FOR UPDATE` (404 `workshop_not_found`, 400 `workshop_cancelled`), every day's room is claimed at once, the basics and roster are written (an active Location, exactly one main instructor), then the days and tiers under every rule of the schedule save (409 `workshop_tier_has_bookings`, `workshop_tier_has_booking_history`, `workshop_tier_has_open_purchases`, `workshop_day_has_bookings`, `workshop_tier_required`, 400 `capacity_required`, 400 `invalid_workshop_day_ids`, a room clash, each day's room checked against the Location this save sets), then the promotions. A refusal anywhere leaves the workshop as it was and writes no Update for any instructor. A successful save tells each affected instructor once per change, in the Admin's name, and never tells the Admin about their own change (ADR 0015). Two saves of one workshop take turns, and a save waits for a member's checkout in progress on it. One request is one audit entry. Returns the workshop row, 200. `location_id` can be changed at any time, whatever days the workshop has. |
| POST | `/workshops/:id/cancel` | Admin. Same as `schedule.ts:POST /schedule/workshops/:id/cancel` — exposed here too so the cancel action is reachable from the workshops surface. |
| PUT | `/workshops/:id/schedule` | A save of only the workshop's days and tiers, in one transaction (`services/workshops/schedule.ts`); the editor sends them inside `PATCH /workshops/:id` instead, and both run the same day-and-tier operation. The Admin who saves is the actor on every day it moves. `{ days: [{ id?, ref, room_id, starts_at, ends_at, capacity_online, capacity_waitlist?, capacity_buffer? }], tiers: [{ id?, name, description?, regular_price_sgd, early_bird_price_sgd?, early_bird_quota?, early_bird_cutoff_at?, day_refs[] }] }`. A row with `id` is updated, one without is added, and a stored row left out is removed once the new tiers are written; `ord` is the list order. A tier names its days by their `ref`. Each part keeps the rules of the single-row routes below, and any refusal (409 `workshop_tier_has_bookings`, 409 `workshop_tier_has_booking_history`, 409 `workshop_tier_has_open_purchases`, 409 `workshop_day_has_bookings`, 409 `workshop_tier_required` when it would leave a workshop that has tiers with none, a room clash, 400 `invalid_workshop_day_ids` for an unknown `ref`) leaves every day and tier as it was. Returns `{ days, tiers }`. |
| **Days** | | |
| POST | `/workshops/:id/days` | `{ ord, starts_at, ends_at, base_price_sgd, capacity_online, capacity_waitlist, capacity_buffer }`. All three capacities 0 is `400 capacity_required` with a `message` to show, here, on the PATCH below and on the schedule save above. |
| PATCH | `/workshops/:id/days/:day_id` | Edit. Capacity reductions reject if `count(confirmed bookings via tier→day join) > new capacity_online`. |
| DELETE | `/workshops/:id/days/:day_id` | Reject if any confirmed booking covers this day (via any tier in `workshop_tier_days`). |
| **Tiers** | | |
| POST | `/workshops/:id/tiers` | `{ name, description?, regular_price_sgd, early_bird_price_sgd?, early_bird_quota?, early_bird_cutoff_at?, day_ids[], ord }`. Inserts `workshop_tiers` + `workshop_tier_days` junction rows in one tx. **No `capacity` field** — derived. |
| PATCH | `/workshops/:id/tiers/:tier_id` | Edit. Changing `day_ids` requires rewriting the `workshop_tier_days` rows; rejected if confirmed bookings exist on the tier AND a covered day is being removed. |
| DELETE | `/workshops/:id/tiers/:tier_id` | Reject if any confirmed booking references this tier (409 `workshop_tier_has_bookings`, with `bookings` and a `message`), if only cancelled or no-show bookings do (409 `workshop_tier_has_booking_history`, with `bookings` and a `message`: those bookings keep the tier as their record), if an open workshop Purchase names it that a member can still pay into, part-paid or opened within the last day while its payment page may still be live (409 `workshop_tier_has_open_purchases`, with `purchases` and a `message` saying an unpaid one clears within a day), or if it is the workshop's only tier (409 `workshop_tier_required`, with a `message`, #235). The tier id is compared in any case. The workshop editor shows the message. The workshop row is locked (`FOR UPDATE`) for the count and the delete, so two removals at once cannot leave it with none, and a workshop checkout holds the same row (`FOR KEY SHARE`) until its sale is recorded, so a removal and a checkout take turns. |

### `pt-requests.ts` (workspace-**scoped** — `admin-restructure.md` §9)

PT requests are the actionable entity. **No back-and-forth in app — all negotiation is on WhatsApp.** The portal exposes exactly two terminal actions: **schedule** (the implicit approval) and **cancel**. There is no decline-with-note path and no approve button.

PT requests carry a `location_id` chosen by the client at submission time, so the triage queue is **workspace-scoped** — the portal scopes the list to the staff's active workspace location, and any admin may select any active location.

The queue, schedule, cancel, Manual session, seat candidates and add and remove member routes are written once for the Admin and the Instructor in `routes/portal/pt-request-routes.ts`, which also holds the one PT Request serializer (`ptRequestJson`). It states per surface which body each route accepts, what is forced to the caller, and what the service is told about the actor; the Instructor's mount (§4) lists the **`take_pt_bookings`** gate on each path. Reading one request, editing a scheduled session and linking a partner are Admin only and stay in `routes/portal/admin/pt-sessions.ts`, after the shared routes so that `/seat-candidates` is never taken for a request id.

| Method | Path | Effect |
|---|---|---|
| GET | `/pt-requests` | Triage queue, **filtered to the active workspace location**. Default `?status=pending`, ordered `created_at desc`. Filters: `?status`, `?location_id`, `?class_type_id`, `?client_id`, `?session_type`, `?from`, `?to`. |
| GET | `/pt-requests/:id` | Detail incl. client profile snapshot, class type, all proposed slots (`pt_request_slots`), co-client (resolved `co_client_id` OR free-text `co_client_name + co_client_email`), message, expiry. |
| POST | `/pt-requests/:id/schedule` | Convert request → `pt_sessions` row. Body: `{ instructor_id, location_id, room_id, starts_at, ends_at, instructor_pay_sgd?, note?, allow_clash? }` (`note`, ≤500, is stored trimmed as `schedule_note` for the member to read; the portal offers it when the time is none of the proposed slots) (`instructor_pay_sgd` = pay to the instructor — see `payroll.ts`). The body carries no capacity. The session's `capacity_online` is 1 for a 1on1 and 2 for a 2on1, from the request's type. Calls `services/pt-sessions/schedule.ts:schedulePtRequest()` — see §3c. `location_id` must be an active location. **For 2on1 requests with no `co_client_id` yet** the call rejects with 409 — admin must create the partner's client first via the portal's Customers page (`/admin/customers`, API `/portal/admin/clients`), the FE then re-opens the schedule dialog with `co_client_id` resolved. A request whose debited package has been **Voided** is refused `409 package_voided { message }` ("Cancel the request instead"), whoever schedules it: the package is held first and judged under that lock, so a schedule that waited for a Refund's Void sees it, and the whole schedule rolls back (no session, no bookings, no Activation; the request stays pending, #499). One whose package is still being refunded is refused the same way, `409 package_refund_in_progress { message }`, as is one whose payment is disputed, `409 package_payment_disputed { message }`. After commit, the requester, and a 2on1 partner who holds a seat, are emailed `pt_session_approved` — the instructor, the Location, the time and a link to their bookings. Scheduling is the request's approval, so it is locked: sent whatever the studio's switch says (NTF-57, NTF-58). |
| POST | `/pt-requests/manual` | **Manual session** (#334) — a private session with no member request behind it (mounted at `/portal/admin/pt-sessions/manual`). Body: `{ session_type: '1on1'\|'2on1', instructor_id, location_id, room_id, starts_at, ends_at, instructor_pay_sgd?, members: [{ client_id, client_package_id? }], override? }`. `services/pt-sessions/manual.ts:createManualPtSession` writes a `pt_requests` row itself — `origin = 'portal'`, `created_by_staff_id` = the actor, client = first member, co-client = second, `status = 'scheduled'`, no slots, `expires_at` null, no `debited_client_package_id` — and schedules it into the session in the same transaction, so every session still has a request. `members`: one for a 1on1, up to two for a 2on1, never none (`400 invalid_request`; `409 already_booked` for a duplicate, the same member in another letter case included, `409 session_full` for too many). **Each attendee pays one session from their own package**, recorded on their booking (`client_package_id`, `credits_or_sessions_used = 1`); `client_package_id` names it, absent the PT Default payer pays (the session's type first, running before Dormant, soonest-ending first): the first package in that order the rule allows, so one that ends before the session is passed over as a class booking passes over a plan that ends before the class (#445). The pure rule `services/pt-sessions/seat.ts:mayPayForSeat` decides: refused `409 not_a_pt_package` / `package_expired` / `insufficient_pt_credit` / `package_not_consumable` / `package_refund_in_progress` / `package_payment_disputed` / `package_expires_before_session { expires_at, message }` (it ends before the session starts, or a Dormant one would by Activating now; with no package running until the start, the first one's end is named); warned `session_type_mismatch` and `bound_to_other_instructor` — `409 seat_needs_override { warnings, client_id, client_package_id }` unless `override: true`. Every refusal is tested before any warning, so a seat that would be refused is never first a `seat_needs_override`. Also `404 client_not_found` (an id this studio does not have, another studio's, or deleted; checked for every member before anything is written, so no request is left behind), `409 client_blocked`, `404 client_package_not_found`, and the room/instructor refusals of scheduling a request (`400 room_location_mismatch`, `409 schedule_conflict`). A Dormant package Activates on its seat (be/docs/adr/0011). The room and instructor are held under a transaction-scoped advisory lock and re-checked, so two creates of one slot make one session. `201 { pt_request }`, the request carrying `origin: 'portal'` and its `session`. Every request row now carries `origin` (`member` \| `portal`), and `expires_at` is null on a `portal` one. |
| POST | `/pt-requests/sessions/:id/members` | **Add a member to a manual session** (#337; mounted at `/portal/admin/pt-sessions/sessions/:id/members`, `:id` the `pt_sessions` id). Body: `{ client_id, client_package_id?, override? }`. `services/pt-sessions/manual.ts:addManualPtSessionMember` seats them exactly as the create does — one session from their own package, named or the PT Default payer, the same refusals and `409 seat_needs_override` warnings, a Dormant package Activated — and the request mirrors the roster (a second attendee becomes its co-client). A seat freed by a single-booking cancel can be filled again, by the same member or another: the session's attendee rows are brought back to who is booked, the request's client stays while booked, and the co-client is whoever else is (on a 1on1 whose member was cancelled, the new member becomes the client). Refused `404 pt_session_not_found` (another studio's), `409 session_cancelled`, `409 not_a_manual_session` (a member-origin session: its requester paid for the whole session, so a seat paid on its own has no place on it), `409 session_full` (a 1on1 with one attendee, a 2on1 with two), `409 already_booked`. The session row is locked, so two adds for the last seat are decided one after the other. `201 { booking: { id, client_id, client_package_id } }`. |
| GET | `/pt-requests/seat-candidates?client_id=&session_type=&instructor_id=&starts_at=` | **The packages a member could pay a seat with** (#337; mounted at `/portal/admin/pt-sessions/seat-candidates`). Takes the session's shape, not its id, so the form can ask before the session exists. `starts_at` (ISO, optional) is the chosen start: a package that ends before it is `eligible: false` with `reason: 'package_expires_before_session'`, a Dormant one also carrying the `activation_end_if_picked` that falls short (#445); without it only the shape is judged. `services/pt-sessions/manual.ts:listSeatCandidates`: every PT package the member holds, in the PT Default-payer order. `200 { default_client_package_id, packages: [{ id, name, session_type, sessions_left, expires_at, bound_instructor, eligible, reason, warnings, activation_end_if_picked }] }` — `eligible` with its `warnings` (`session_type_mismatch`, `bound_to_other_instructor`), or not with its `reason`; `activation_end_if_picked` the end date a seat would stamp on a Dormant one now; `default_client_package_id` the first eligible. Read-only. `404 client_not_found` (another studio's member, or deleted), `409 client_blocked` — refused as the add would be. |
| DELETE | `/pt-requests/sessions/:id/members/:clientId` | **Remove a member from a manual session** (#335; mounted at `/portal/admin/pt-sessions/sessions/:id/members/:clientId`). `services/pt-sessions/manual.ts:removeManualPtSessionMember` cancels that member's seat and returns its one session to their own package whatever the window (a staff cancel), records a `cancellations` row (`source` admin or instructor), and returns the package to Dormant if this session Activated it and the cancel is outside the PT window (be/docs/adr/0011). The others stay seated, the session stays active and its seat can be filled again; the attendee rows and the request's client / co-client follow who is booked. Refused `404 pt_session_not_found`, `409 session_cancelled`, `409 not_a_manual_session`, `404 booking_not_found` (not booked on it), `409 booking_attended` (checked in: attendance, not a refund), `409 session_ended` (its end has passed — its sessions were used) and `422 session_already_started` (under way, as the whole session's cancel is refused, #434). A seat paid by a Voided package returns nothing (`n_a`, #434). The request row is locked before the session, the order the cancel takes them in. It runs again when Postgres aborts it for a deadlock (§3b). `200 { refund_outcome, refunded_sessions }`. |
| POST | `/pt-requests/:id/cancel` | Admin cancel. Optional body `{ note? }` (≤500): the reason, stored trimmed as `cancel_note` in the same transaction and shown to the member; blank is none. Branches on current status: `pending` → `cancelled_before_scheduled` + refund (1 session for 1on1, 2 for 2on1) to the originating client package; `scheduled` → `cancelled_after_scheduled`, cascade-cancel the linked `pt_sessions` row + every booking on it (state='cancelled'), **full refund** (1 session for 1on1, 2 for 2on1) to the originating client package. The requester's booking takes `refund_outcome='session_returned'` and a 2on1 partner's takes `n_a`. The package returns to Dormant if this session Activated it, unless the cancel is inside the PT window. A requester's booking already cancelled on its own has settled its sessions, so nothing more comes back (`n_a`). After commit, emails the affected client(s): `pt_request_cancelled` on a member's request, `admin_cancel_pt` on a manual session (§3c.cancel). Idempotent — calling on an already-terminal request is a no-op, except an `attended` one, which staff are refused as below (#434). A scheduled session, member-origin or manual, is cancelled only before it starts: from `starts_at` on it is refused `422 session_already_started` and nothing moves — its sessions were used, held or no-showed (#241). Nothing returns to a Voided package: its booking takes `n_a`, and on a pending request the debit stays where it is (#434). **A `scheduled` request with no session** (`scheduled_pt_session_id` null, or naming a session that is gone) is cancelled by an Admin alone (#545): it ends `cancelled_after_scheduled`, and the debit goes back to the originating package exactly as a pending request's does (a `pt_admin_cancel_refund` movement with no booking, the Voided rule above), with no session, booking or `cancellations` row to settle and no Update for an instructor. Its `refund_outcome` (queue and the member's history) comes from that cancel's credit movement, since there is no booking to carry it: `session_returned` when the credit came back, `n_a` for a Voided package or a 2on1 partner. When the id is null but a `pt_sessions` row still names the request, the Admin's cancel finds it by `pt_request_id` and settles it as an ordinary scheduled session (and writes the id back). Cancelling it again is the no-op above. A member's, an Instructor's or any other system cancel of it (one without `endsSessionless`; no job reaches it, since the expiry job only cancels `pending` requests) stays `404 pt_session_not_found`; a Complimentary Remove ends it too (#549), as the system (`cancel_source = 'system'`, the Admin named as `resolved_by_staff_id`, no email), the credit going back to the package about to be removed, and a session that still names the request is cancelled the normal way, never left beside an ended request. **A manual session** (#335, `origin = 'portal'`) is settled seat by seat: every booking still confirmed gets its one session back on the package it was paid from (`refund_outcome = 'session_returned'`), one `cancellations` row each, and each package this session Activated returns to Dormant unless the cancel is inside the PT window. The cancel runs again when Postgres aborts it for a deadlock (§3b), and the emails and Updates it owes come from the attempt that commits only. |

**Changing a manual session's type** (#335). `PATCH /pt-requests/sessions/:id` with `session_type` on a manual session never goes through the request's debit: a 1on1 → 2on1 seats the partner (`co_client_id`, required — `400 partner_required`) on their own package exactly as adding a member does — `co_client_package_id` names it, absent the PT Default payer pays, the same refusals and `409 seat_needs_override` unless `override: true`; a 2on1 → 1on1 cancels whoever is not the request's client and returns their one session to their own package (and to Dormant if this session Activated it, in time), unless that package is Voided (`n_a`, #434). The other attendee's balance never moves, and their booking stays at `credits_or_sessions_used = 1`. Refused `409 session_ended` once the session is over, `409 booking_attended` for a leaving partner who was checked in, and `409 session_cancelled` for a session cancelled while the change waited on its lock. A 2on1 → 1on1 change is refused `422 session_already_started { message }` from the session's start (`now >= starts_at`), as a cancel is, with nothing written: the two refusals above keep their order, and this one covers the time between the start and the end (PT-163, #499). The same holds on a member-origin session, whose requester-pays change returns a session to the requester's package: it has no end check, so the refusal holds after the session ended and after the completion job marked the request `attended`. A `PATCH` carrying the session's current type is not a type change and is not refused, and 1on1 → 2on1 is unchanged. Whether a session goes back is read from the credit ledger under the package lock, so a Voided package takes nothing back (`n_a`). A member-origin session keeps the requester-pays change (PT-57..61).

Every row on both the list and the detail carries `bound_instructor` (`{ id, name }` or null) — the **Bound Instructor** of the package the request was debited from. The admin queue shows all requests with the binding visible; the schedule dialog pre-selects that instructor and allows an override.

### `pt-sessions.ts` — removed

Admin-side PT actions all flow through `/pt-requests/*`. Cancellation of a scheduled session goes via `POST /pt-requests/:id/cancel` (branches as documented above) so the request and session stay in lockstep. Listing scheduled `pt_sessions` for the schedule view is handled by `schedule.ts:listScheduleItems`.

### `corporate-requests.ts` (gated `requireRole('admin')`, like pt-requests)

Corporate moved from **admin-direct-create** (admin made a `corporate_sessions` row with a freeform client name on the schedule) to a **request-driven flow mirroring PT**. A member buys a corporate package; the Stripe webhook auto-creates ONE pending `corporate_requests` row (no client form — negotiation is on WhatsApp). The portal exposes **schedule** (the implicit approval — no approve/decline step), **cancel**, and **mark attended**.

The old "+ corporate" package dropdown and the `/admin/schedule/new/corporate` direct-create page are **removed**. Corporate sessions are now created **only** by scheduling a pending request (see §3f).

| Method | Path | Effect |
|---|---|---|
| GET | `/corporate-requests` | Triage queue. `?status=pending\|scheduled\|cancelled\|attended\|all` (default `pending`). |
| GET | `/corporate-requests/:id` | Detail. |
| POST | `/corporate-requests/:id/schedule` | Schedule the pending request → creates the `corporate_sessions` row (reuses the existing corporate-session create logic: room/instructor conflict checks), sets `corporate_request_id`, flips request to `scheduled`. Body: `{ main_instructor_id, supporting_instructor_ids?, location_id, room_id, starts_at, ends_at }` → 201. `location_id`, with or without a room, must be an open Location of the studio's own, else `400 invalid_location_id`. See §3f. |
| POST | `/corporate-requests/:id/cancel` | Cancel. `pending` → `cancelled`; `scheduled` → `cancelled` + cancels the linked `corporate_sessions` row. |
| POST | `/corporate-requests/:id/attended` | `scheduled` → `attended`. |

**Schedule errors:** `404 request_not_found` / `404 package_not_found`; `409 not_pending` / `409 schedule_conflict`; `422 package_archived`; `400 supporting_instructor_duplicates_main` / `400 invalid_instructor_id` / `400 bad_time_range`. The roster and conflict errors are the shared vocabulary all four event kinds return — see `services/schedule/roster.ts` and `services/schedule/occupancy.ts`.

**Request JSON shape** (GET responses):

```jsonc
{
  "id": "...",
  "status": "pending",
  "message": null,
  "created_at": "...",
  "resolved_at": null,
  "client":  { "id": "...", "name": "...", "email": "..." },
  "package": { "id": "...", "name": "..." },
  "session": null
  // when scheduled:
  // "session": { "id", "starts_at", "ends_at", "location_name", "instructor_name" }
}
```

### `bookings.ts`
| Method | Path | Effect |
|---|---|---|
| POST | `/bookings/:id/cancel` | Staff cancel of one member's class booking (#320). Body `{ credit: 'return' \| 'keep' }`, **required** (400 without it). `return` puts what the booking spent back to the package that paid (`credit_returned`); `keep` moves nothing (`forfeited`, a late cancel on the member's history); a booking that spent nothing is `n_a` either way. Never judged by the window or the cap, never counted toward the cap. Refused: `409 booking_attended`, `409 not_cancellable` (not confirmed), `400 workshop_cancel_unsupported`, and on a private session's booking `422 session_already_started` from its start, whichever way `credit` points, as its request's cancel is (#434). `{ refund_outcome, refund_fired }`. Served with the instructor's by one role-parameterised module, `routes/portal/booking-cancel.ts` — see §3b. |
| POST | `/bookings/:id/no-show` | Mark `state='no_show'`, `check_in_state='no_show'`, fire forfeit logic. Refused `409 booking_attended` for a member checked in (undo that first), `409 not_confirmed` for a booking cancelled or already a no-show, `422 session_not_started`. Undone by `POST /check-in/manual` with `attended: false`, which returns it to `confirmed` and `pending`, `refund_outcome` `n_a`, the credit still spent |

### `finance.ts` (gated `requireRole('admin')`)

Every **Money Event** in a period, money in and money out, with the studio's five figures over it. Replaces the admin `payroll.ts` surface; the instructor's own Teaching log (`portal/instructor/payroll.ts`) is unchanged. See `docs/md/spec-finance.md`, `be/docs/adr/0002-finance-replaces-payroll.md` and `be/docs/adr/0003-finance-reads-as-a-general-ledger.md`.

Every event carries a **Type** and a **Variant** — what it was, and which one of it — alongside the `kind` that says which source table it came from and whether it may be edited. The two axes do not map one-to-one: a `purchase` splits into Credit, Unlimited, Trial and PT Package, while a Workshop ticket and the instructor paid to teach that workshop share one Type across two kinds. Type is set by the query that read the row, never inferred from the row's other fields. The member who paid and the instructor being paid collapse into one `user_name` — a ledger has one counterparty per line, and which side of the studio they stand on is what Type says.

Money **in** is unioned from `client_packages` (purchases, plus a separate row per Cross-Location Add-On), `bookings` where `kind = 'workshop'`, `stripe_payments` where `kind = 'corporate_package'`, `merch_orders`, and `stripe_payments` with `status = 'refunded'` (as negative Refund rows). Money **out** is `services/payroll`'s existing five-source union, unchanged — Finance does not re-derive what "a completed session that owes pay" means.

Merch is read from **`merch_orders`**, not from `stripe_payments` where `kind = 'merch'`. The order row is the purchase: it exists for a free item too — which never reaches the payment provider and so has no payment row at all — and it keeps its own frozen copy of the title and amount, so renaming, repricing or deleting a catalogue item never rewrites what the member bought. A Merch Order takes no Promo Code and has no Location, so its discount is always zero and it reports as Unattributed. Merch refunds need no special handling: `unwindRefund` finds neither a package nor a booking behind the intent, stamps the payment `refunded`, and the generic refund query picks it up.

Corporate rows are read at `status IN ('succeeded', 'refunded')`, **not** `succeeded` alone. The refund webhook flips the status, so filtering to succeeded would drop the sale out of Gross while leaving its negative Refund row standing — Net wrong by twice the amount. Every other money-in source reads its own table and is immune; corporate is the only kind that reads the payment row itself.

Discount is **derived** as List Price minus amount paid, never read from `promo_code_redemptions.discount_sgd`: that row is absent on a comp grant and tells only part of the story when a Promotion and a Promo Code stack.

Dates are **accrual** — a purchase on its payment date, a Refund on its refund date, Instructor Pay on the session's date. There is no payout-run record and no cash-basis view.

Location attributes cleanly on the cost side (every class, PT session and workshop has one) and almost never on the money-in side (`client_packages.location_id` is the Home Location of an Unlimited Plan and null for everything else). Those rows report as **Unattributed**, which is a filter value rather than a null hole. A Refund takes its sale's Location.

Only Instructor Pay and Manual Entries are writable. There is deliberately no endpoint that edits a purchase or a Refund.

| Method | Path | Effect |
|---|---|---|
| GET | `/finance` | Every Money Event, newest first. Optional filters: `?side` (`sales`: what Gross adds up, so no Complimentary Package; `discounted`: the sales money came off; `refunds`; `pay`: Instructor Pay and Manual Entries), `?type` (one Type), `?q` (substring of the member's or instructor's name, or of what the row was for), `?location` (a Location id or the literal `unattributed`), `?entity` (an Entity id, a retired one included, or the literal `none` for rows filed under no Entity; another studio's id matches nothing), `?needs_pay=true`, `?from`, `?to`, plus `?instructor_id` and `?class_type_id`, which the portal no longer sends but the route still honours. An instructor or class-type filter is a question about teaching, so it excludes every money-in row. Response: `{ rows, totals, instructor_totals, unpriced_count, in_sgd, out_sgd, edited_pay }` where `totals` is `{ gross_sgd, discounts_sgd, refunds_sgd, instructor_pay_sgd, net_sgd }`, `in_sgd` what sales took and `out_sgd` Refunds with Instructor Pay, all over the WHOLE filtered range; `edited_pay`, on `side=pay` alone, names the rows with a recorded change. |
| GET | `/finance/attention` | What waits on an admin, as of now and studio-wide, whatever the period and Entity: `{ paynow: { count, amount_sgd }, cancelled_workshops: { count, amount_sgd, customer_count, workshops: [{ workshop_id, workshop_name, amount_sgd, places: [{ client_id, client_name, purchase_id, amount_sgd }] }] }, part_payments: { count, held_sgd } }`. The same rules as the pages that settle them; a place whose payment an admin chose to keep (staff attention) is not in it. |
| GET | `/finance/overview` | The period's headline figures. Takes `?from`, `?to` and `?entity` and **nothing else** — an overview narrowed to one instructor is not an overview, and a figure that moved because of a filter the reader has scrolled past reads as a fact. The Entity is the one exception: under it the money half is `getFinance` with the same `entity`, so the tiles equal the list's, `members.active` counts members holding a live package of that Entity (`none`: a live package with no source package, or one whose package names none), and `classes` counts only that Entity's Class Types (`none`: those naming none); `members.joined` and `held_on_open_purchases_sgd` stay studio-wide. Rows carry `entity_id` and `entity_name` (null: "No entity"). Response: `{ totals, unpriced_count, held_on_open_purchases_sgd, sales_count, sales_by_category, by_instructor, members, classes }`. `sales_by_category` regroups the same rows `/finance` returns (Classes / PT / Workshops / Corporate / Merch) so its gross sums to the Gross tile; `members` is `{ active, joined }` where `joined` is period-scoped and `active` is a stock read **today**, ignoring the range (`client_packages.active` has no history to date it back with — see ADR 0003); `classes` is attendance per class type with the same count over the equally-long, half-open window immediately before (`null` when the period is unbounded). |
| GET | `/finance/export` | The same read, same filters, as `text/csv`, with the columns in the order the screen shows them: date, time, user, type, variant, price, location, entity ("No entity" where a row has none), discount, promo code, money in, money out, refunded. Date and time are split and rendered in studio time so a spreadsheet can sort and group them. A projection of the rows above — not a second query. Like the Receipts export, it starts with a UTF-8 byte-order mark so Excel on Windows reads it (`shared/csv.ts`). |
| POST | `/finance/manual` | Create a Manual Entry. `{ instructor_id, amount_sgd, label, entry_date? }`. A negative `amount_sgd` is a deduction; no other pay may be negative. |
| DELETE | `/finance/manual/:id` | Remove a stray Manual Entry. |
| PATCH | `/finance/pay/:kind/:id` | `kind ∈ {class, pt, workshop, manual}`. Body `{ instructor_pay_sgd: number\|null, instructor_id?, expected_pay_sgd?: number\|null }` — sets or (with `null`) clears one instructor's pay on that session. `instructor_id` is required for workshops and needed wherever a session has supporting instructors. `expected_pay_sgd` is the amount the admin was looking at: when another is stored (and it is not already the one asked for), `409 pay_changed { current_pay_sgd }` and nothing is written; omitted, the write goes through. Answers `{ ok, instructor_pay_sgd, previous_pay_sgd }`, and its audit row records both under `detail.pay` with the instructor. |
| GET | `/finance/pay/:kind/:id/history` | That row's recorded changes, newest first: `{ changes: [{ event: added\|changed, at, by, from_sgd, to_sgd }] }`. `?instructor_id` names whose, on a session that pays several. Read from the audit log (`services/payroll/history.ts`); another studio's row answers none. |

**Instructor Pay is optional** when scheduling (`be/docs/adr/0008-instructor-pay-is-optional-when-scheduling.md`). The admin create routes — `POST /schedule/classes`, `POST /schedule/series` (main and each supporting instructor), `POST /pt-requests/:id/schedule`, `POST /workshops` (main and each supporting instructor) — take pay as optional and nullable, and a roster arrival with no pay is stored `null` by `services/schedule/roster.replaceRoster`. Blank is **Unpriced**, never S$0; an explicit `0` is a price. The instructor equivalents never take pay at all — an instructor must never see pay rates.

Unpriced sessions are therefore ordinary. They are priced through Finance's `?needs_pay=true` filter, and Net says so while any remain.

### `receipts.ts` (gated `requireRole('admin')` — #389, spec #380)

Every **Receipt** in the studio, read exactly as it was issued: nothing is joined from the catalogue, the member or the settings. One Receipt reads and downloads exactly as the member sees it at `/me/receipts/:id` — the two route files share their shapes, the Receipt's HTML and the PDF (`routes/receipt-views.ts`, `services/receipts/html.ts`, `services/receipts/pdf.ts`). Instructors are refused every route `403 forbidden_role` (`authorization-matrix.test.ts`). A Receipt is never edited, voided or deleted; the one write here is a resend.

| Method | Path | Effect |
|---|---|---|
| GET | `/receipts` | Every Receipt in the studio, newest first (`issued_at`, then number), paginated (`?page`, `?page_size` ≤ 100, default 20). Filters: `?q` (part of the receipt number, or of the buyer's name or email as the Receipt names them, any case), `?from` / `?to` (studio days, `YYYY-MM-DD`), `?kind` (a Purchase kind: `class_package`, `pt_package`, `workshop`, `merch`, `cross_location_add_on`, `corporate_package`), `?status=issued\|refunded`. Anything else is 400. Answers `{ receipts, total, page, page_size }`, each row `{ id, number, item, kind, issued_at, total_sgd, status, client_id, buyer_name, buyer_email }` — `client_id`, `buyer_name` and `buyer_email` empty once the member was permanently deleted. |
| GET | `/receipts/:id` | One Receipt, whole: the member's `GET /me/receipts/:id` payload (`be-client.md`), its `html` included, which the portal's Receipt page frames as the member's page does. Another studio's is `404 receipt_not_found`, as for an id that names nothing. |
| GET | `/receipts/:id/pdf` | The same Receipt as `application/pdf`, saved as `R-000123.pdf`: the member's PDF, byte for byte. `404 receipt_not_found` as above. |
| GET | `/receipts/export.csv` | The list as a file for the bookkeeper (#390): `text/csv`, saved as `receipts.csv`, one row per Receipt the same `?q`, `?from` / `?to`, `?kind` and `?status` keep, every page of them, newest first. Columns `number, date, member, email, kind, item, total_sgd, status, bill_to_name, bill_to_address`: the date the studio day it was issued, the member and email as the Receipt names them (empty once permanently deleted), the kind as the portal names it (`Class package`, `Private sessions`, …), and the Receipt's Bill to (#401) as its name and its address on one line, the lines the Receipt prints joined by commas (both empty where the Purchase chose no Billing details, and once the member is permanently deleted). A cell a spreadsheet would run as a formula (`=`, `+`, `-`, `@` first) starts with `'` (`services/receipts/csv.ts`). |
| POST | `/receipts/:id/resend` | Sends the Receipt again (#390), in the email its purchase sent (package, trial pass, workshop or corporate confirmation, or `purchase_receipt` for Merch and a standalone Cross-Location Add-On; `send-purchase-email.ts:purchaseEmail`), with the receipt block and the PDF, to the member's **current** email, not the one on the Receipt. Answers `{ sent_to }`. Writes exactly one `audit_log` row, `receipt_resent`, and the audit middleware's request row is not written besides (`auditFiled`; staff actor, `target_table = 'clients'`, the member; payload `{ receipt_id, receipt_number, sent_to }`), erased with the rest when the member is permanently deleted. `409 receipt_member_deleted` once the member has been permanently deleted, nothing sent; `409 receipt_email_unavailable` when what the purchase granted (the package, the workshop place, the Corporate Request) is no longer there to compose its email from; `404 receipt_not_found` as above. |

### `check-in.ts`
| Method | Path | Effect |
|---|---|---|
| GET | `/check-in` | Today's (studio timezone) active classes and PT sessions, plus tomorrow's first ones once their Check-in Window has opened, each with `check_in_opens_at` and its roster (`booking_id, client_id, name, code, state, check_in_state, method, checked_in_at`; cancelled bookings left out). Optional `?location_id=` |
| POST | `/check-in/scan` | Exactly one of `{ qr_token }` or `{ code }` (case-insensitive). The code alone names the booking — no `session_id`. Inserts the `check_ins` row with `method` `qr`/`code` and sets `check_in_state='attended'`. Idempotent: an already-attended booking answers `outcome: 'already_checked_in'` and writes nothing. Refusals: 404 `booking_not_found` (unknown, or another studio's), 409 `booking_cancelled` / `session_cancelled`, 422 `check_in_not_open` (before the Check-in Window, or another day) / `check_in_closed` (the session's day has passed), 403 `not_your_session` (instructor) |
| POST | `/check-in/manual` | `{ booking_id, attended }` — manual tick and undo. Opens with the Check-in Window (`global_policy.check_in_opens_minutes_before`), never closes. A no-show (`/bookings/:id/no-show`) still waits for the start time |

### `clients.ts`

Every endpoint below requires `requireRole('admin')`, reads and writes alike — there is no read-only admin mode on Clients.

| Method | Path | Role | Effect |
|---|---|---|---|
| GET | `/clients` | admin | **Paged** directory for the portal's Customers page (`/admin/customers`). Query: `q` (name, email or phone, case-insensitive substring), `filter` (`active` \| `trials` \| `blocked` \| `no_email` \| `bouncing`; absent = all; under `bouncing`, the members in the bell's row, each row's `email_problem` is `{ status, at }`, null under any other), `include_deleted=true` (show blocked members under "all"), `status` (`active` \| `suspended`), `sort` (`joined` = newest first, default \| `name`), `entity` (an Entity id, optional; only read with `filter=trials`, ignored under any other; not a UUID is 400), `page` (1-based, default 1), `page_size` (1–200, default 50; over 200 is 400). Search, filter and sort run in Postgres across every member, never over the page. Returns `{ clients, total, page, page_size, funnel }` — `total` counts every match across pages. Each row carries the trial funnel facts — `trial_started_at` (first trial purchase, `null` = never bought one), `attended` (classes turned up to on the trial) and `converted` (paid for anything that isn't another trial, comps excluded) — read for the page's rows only. `funnel` is `{ trials, attended, converted }` over every member the `trials` filter matches, and `null` under any other filter. **Under `entity`** (#565) the same three facts are read for that Entity's trials: the filter keeps members with a trial whose catalogue package is in it (a trial with no catalogue package is in no Entity), `trial_started_at` and `attended` look at those trials only, and `converted` means paid for a non-trial, non-comp class or private package of that Entity (be/CONTEXT.md § Converted). An id that is not this studio's matches nobody. Rows and tiles come from one set of SQL fragments, so they cannot disagree. `services/clients/manage.ts:listClientsPage`. |
| POST | `/clients` | admin | **Add customer.** Body `{ name, email, phone, gender?, send_invite? }` — `gender` one of `female` \| `male` \| `non_binary` \| `prefer_not_to_say`; `send_invite` defaults to `true`. Writes the `client` pool's auth user (no password) and the `clients` row together, then mails the `client_invite` unless `send_invite` is `false`. 409 `email_in_use` for an address already a member here. The phone is held to the profile edit's rule below (`services/clients/phone.ts`): 400 `phone_required` / `invalid_request` with a `message` the form shows, and no member is added. `201` with the member row. `services/clients/manage.ts:createClient`. |
| GET | `/clients/:id` | admin | Everything the customer detail page shows, in one read. The member row (`id, name, email, phone, status, joined_at, suspended_at, deleted_at, deleted_by_staff_id`) plus `gender`, `dob`, `referred_by: { id, name } \| null`. **`packages`** — current packages (running, then Dormant, soonest-ending first) and **`past_packages`** — expired, used up or ended, newest first; both from `listClientPackages` split by `splitWallet`, same shape, each carrying `standing` (`running` \| `dormant` \| `expired` \| `used_up` \| `ended`, `validity.ts:packageStanding`) and `paid_online` (a Purchase stands behind it — false on a comp, a $0 trial, and every package a migration imports with `purchase_id` null), and `voided` (its Purchase was Refunded, whatever `standing` says: the portal offers no edit on it), `paid_elsewhere` (paid for before the studio came to the platform: its Refund is recorded, never sent to Stripe) and `payment_disputed`. **`upcoming_bookings`** (still confirmed, from now, soonest first) and **`past_bookings`** (held: started before now and not cancelled — attended, no-show or never ticked — newest first, capped at 50) — classes, PT and workshops in one shape: `{ booking_id, kind, title, tier_name, session_type, starts_at, ends_at, location, instructor, state, check_in_state, refund_outcome, credits_used, package_name, code, source, booked_at, cancelled_at, cancel_preview }` (`source` `direct` \| `classpass` — a ClassPass booking, badged in the portal, with no package; `services/bookings/member-history.ts`; `cancel_preview` as on the class roster, null where no cancel is offered). **`cancelled_bookings`** (#352) — every cancelled class (trial included), private session and workshop, whatever its start time, from the moment it is cancelled, newest cancellation first, capped at 50; corporate stays on the corporate requests page. The same shape plus `pt_request_id` and the shared cancellation summary (`services/bookings/cancellation-summary.ts`, the one the member's Cancelled tab reads): `cancelled_at`, `cancelled_by` (`member` \| `staff` \| `automatic` — a Void, a Remove, a Package rule change, a request's expiry \| `studio` — a cancel recorded before #350, naming nobody), `cancelled_by_name` (the staff member, when `staff`), `late`, and `outcome` (`credit_returned` — a private session's session counts as its credit \| `credit_kept_late` \| `credit_kept_over_cap` \| `credit_kept` \| `refunded` — a workshop's money \| `nothing_to_return`), and the two lines the portal shows as sent: `who_line` (`Member`, the staff member's name, `Automatic` or `Studio`) and `outcome_line` — the member's own outcome line but for whose cap and card it is (`Cancelled over their cap · credit not returned`, `Refunded to their card`). A private-session request withdrawn or expired while pending never had a booking: it is listed with `booking_id` and `code` null and `pt_request_id` set; who is its recorded `cancel_source`, so one a Complimentary Package's Remove cancelled is `automatic`, not the admin who removed it. A workshop place has no `cancellations` row: one cancelled with its Workshop names the staff member who cancelled the Workshop, one cancelled by a Refund's unwind is `automatic`. **`attendance`** `{ attended, no_shows, late_cancels, first_attended_at, last_attended_at }` over every booking ever; the two dates (First visit and Last visit in the portal) are when the class or private session was held, or the check-in for a workshop, and null before any visit; `late_cancels` counts class cancels with `refund_outcome` `forfeited` only — a private session's kept session is not a Late cancel. **`payments`** — payments through the provider, newest 50, and any older one whose sale is refunded only from here: `{ id, item_name, kind, amount_sgd, status, purchase_status, receipt_id, receipt_url, refunded_at, refund_processing, part_refunded_sgd, dispute, sale_refund, created_at }` (`services/billing/member-payments.ts`); `part_refunded_sgd` is what went back in Part Refunds (null for none), `dispute` is `open`, `lost` or null, and `sale_refund` `{ purchase_id, purchase_kind, amount_sgd, payment_count, by_hand }` is what `…/purchases/:id/refund` would return for Merch, a corporate package or a separate Add-On, null on anything else; `receipt_id` is the studio's Receipt for the Purchase the payment went towards (`GET /receipts/:id`, #389), null while that Purchase is part-paid, and the portal links to it; `receipt_url`, the provider's receipt for the one charge, stays for now. Plus `adjustments`, `workshop_purchases` and `open_purchases` as before. 404 `client_not_found` for another studio's member, checked before anything else is read. Admin views are workspace-agnostic — Clients is global. |
| DELETE | `/clients/:id` | admin | **Block** — sets `deleted_at` and ends the member's sessions at this studio; the client pool refuses their next sign-in here (`client_blocked`). Nothing is erased; bookings/packages/ledger are preserved. Logs `user_blocked`. |
| POST | `/clients/:id/restore` | admin | **Unblock** — clears `deleted_at`, which is all it takes to sign in again. Logs `user_unblocked`. |
| PUT | `/clients/:id/booking-ban` | admin | **Booking ban** — `{ days, reason? }`, `days` a whole number 1–365. The member cannot book for themselves until that many calendar days from now; banning again replaces what was left. They keep their account, their bookings and their place in any waitlist. Returns the member row, whose `booking_ban` is `{ until, reason }` while a ban runs and null otherwise (on every member row, `GET /clients/:id` included). 409 `client_blocked`. Audited as `client_booking_banned`. |
| DELETE | `/clients/:id/booking-ban` | admin | Lifts the ban now. With no ban running it changes and records nothing. Audited as `client_booking_ban_lifted`. |
| GET | `/clients/:id/sessions` | admin | The member's live sessions **at this studio** (#119): `{ sessions: [{ id, signed_in_at, last_seen_at, expires_at, ip, user_agent, impersonated }] }`, newest first. `last_seen_at` moves when the session is refreshed, about once a day. 404 `client_not_found` for another studio's member. |
| POST | `/clients/:id/sessions/revoke` | admin | **Sign out everywhere** — ends every session the member holds at this studio, on every device; their next request is 401. Another studio's sessions for the same person are left alone. `{ revoked: n }`. Logs `sessions_revoked`. |
| POST | `/clients/:id/send-set-password` | admin | **Send set-password link** (#173) — mails the member the same single-use link their own sign-in sends, landing on this studio's member app. `{ sent: true }`. 409 `client_blocked`; 429 `too_many_requests`. Logs `invitation_resent`. |
| GET | `/clients/:id/export` | admin | **Download data** (#143) — everything this studio holds about the member, for an access request: a zip in the studio archive's format, `manifest.json` (`kind: 'member'`, the member, per-table counts) plus `tables/<name>.json`. The tables and the columns that name a member are `MEMBER_TABLES` (`services/clients/member-tables.ts`), the list member deletion also reads; a guard test fails on a schema column that names a member and is not in it. Includes a blocked member. Logs `member_data_exported`. 404 `client_not_found` for another studio's member. |
| DELETE | `/clients/:id/permanently` | admin | **Delete permanently** (#144) — on the member's request; blocking stays the reversible option. Every row `MEMBER_TABLES` finds for them is deleted, except the studio's accounts (payments and refunds, package sales, Promo Code uses, merch sales), which stay with the member's identity removed, and the audit rows that named them, which stay anonymised (`docs/adr/0008-audit-rows-are-archived-not-deleted.md`); each table's `erase` steps say which. Ends their sessions at this studio. Their sign-in account is deleted only when no other studio still has a member row for it, and the response does not say which happened. `{ deleted: true }`. Logs `member_deleted` with **no subject**; the audit row records the route pattern, not the id. A second delete, or another studio's member, is 404 `client_not_found`. What is kept, why, and for how long: [`member-data-retention.md`](member-data-retention.md). |

There is no separate suspend/unsuspend surface — blocking is the single mechanism. `requireActiveClient` rejects a blocked client on `deleted_at` as well as `status`.

Block, unblock and sign-out are **per studio**: a login is one studio's own (ADR 0006), and the same person at another studio has another login, which these never touch. Each act writes an `auth_events` row filed under `staff`, with the acting staff member's auth user as actor and the member's client auth user as subject.
| GET | `/clients/:id/packages/:client_package_id/credit-history` | admin | The package's **Credit history** (#353), the profile's per-package history (admin-restructure §15d): the member's `GET /me/packages/:id/credit-history` shape, each movement adding `staff_name` and `note` (a staff adjustment's reason). A package not this member's, or not this studio's, is 404 `client_package_not_found`. Every edit below writes its Credit movement beside its `manual_adjustments` row, and every one refuses a Voided package (its Purchase Refunded, be/CONTEXT.md § Void) with 409 `package_voided`, writing nothing. |
| POST | `/clients/:id/credits/adjust` | admin | `{ client_package_id, delta, reason }` — manual credit adjust. Valid for `kind in ('credit_bundle', 'unlimited', 'trial')`. See §3d. |
| POST | `/clients/:id/sessions/adjust` | admin | Same shape, for PT session balance (`kind='pt'`) |
| POST | `/clients/:id/packages/:client_package_id/expiry` | admin | `{ expires_at, reason }` — edit expiry on `client_packages` (per `admin-restructure.md` §16 "Edit expiry" action, applies to `credit_bundle`, `unlimited`, `trial`). A **null `expires_at` returns the plan to Dormant** (spec-pre-launch-batch.md §8) — the escape hatch the one-way activation rule depends on — and is accepted for **every kind** (ADR 0004 — every package starts Dormant). Giving a Dormant package a date is an Activation by hand, accepted while other packages of the same Family are running — both then run (be/docs/adr/0010; `family_already_activated` is retired). A date before the start of a confirmed class booking or a scheduled PT session the package pays for, still to come, is refused `409 expiry_before_paid_booking { earliest_expires_at, message }`: the latest such start is the earliest date allowed, and the message names it; a cancelled booking or session no longer counts (#445). The package row is locked first, so a booking made meanwhile is seen (PKG-49 pins the lock with two requests). A null `expires_at` is refused `409 expiry_before_paid_booking` when a booking the package pays for (the same set) starts after the date a fresh Activation now would give it, now plus its frozen length (`validity_days`, or the Duration in months for an Unlimited Plan): `earliest_expires_at` is the latest such start and the message says that, returned to Dormant, the package could end before it (PKG-48, #499). Otherwise a blank expiry is accepted: any later Activation counts from its own moment, so it cannot strand a booking within that reach. Writes a `manual_adjustments` row with `delta=0` and the reason note, which renders a null expiry as "Dormant". |
| POST | `/clients/:id/packages/:client_package_id/cross-location` | admin | `{ paid_sgd: number \| null, reason }` — attach (amount) or remove (`null`) the **Cross-Location Add-On** on one Unlimited Plan (spec-pre-launch-batch.md §5). 400 `cross_location_requires_unlimited` for every other kind. Writes a `manual_adjustments` row with `delta=0` and the reason, exactly as the expiry edit does. |
| POST | `/clients/:id/packages/:client_package_id/location` | admin | `{ location_id, reason }` — move a member's **Home Location** (spec-pre-launch-batch.md §7), the correction for a studio picked wrong at checkout. Moves the member's Activated plan **and** any Dormant renewal in one transaction, so the two can never disagree and re-open the two-Activated-plans hole §6 closes. **Bookings are untouched**, including bookings at the Location being left. 400 `home_location_requires_unlimited` for every other kind, 400 `home_location_unchanged`, 400 `home_location_plan_not_live` on a plan that has already ended, 404 `location_not_found`, 400 `location_archived`. Writes one `manual_adjustments` row per plan moved, `delta=0`, naming both Locations and the reason. |
| POST | `/clients/:id/packages/:client_package_id/bound-instructor` | admin | `{ instructor_id: uuid \| null, reason }` — bind a purchased PT Package to an instructor, move it to another, or clear it back to open (`null`) (#110, spec #107 §33-§37). 400 `bound_instructor_requires_pt` for every other kind, 400 `instructor_not_active` for a staff id that is not an active instructor of the Tenant, 400 `bound_instructor_unchanged` for a no-op. **Sessions already scheduled are untouched** — the binding decides who may pick up future requests. Writes a `manual_adjustments` row with `delta=0` naming the before and after instructors and the reason, exactly as the expiry edit does. The instructor being moved *away* from is named even when archived, and is not required to be active: a package bound to a leaver stays bound until an admin rebinds it. |
| POST | `/clients/:id/packages` | admin | `{ request_id: uuid, package_kind: 'class' \| 'pt', package_id, price_sgd, total_sgd, payment_method: 'card' \| 'paynow' \| 'gift', note?, location_id?, cross_location?, instructor_id? }` — add a package as a **Staff Sale** (`services/packages/staff-sale.ts`). Nothing is charged: card and PayNow say how the studio was already paid. Opens a Purchase with `request_id` as its id, so the same request sent twice is one sale, and settles it the way a confirmed PayNow Payment is: a `stripe_payments` row with `provider='manual'` and the `method`, the grant, the Receipt and the confirmation email. `price_sgd` is the package's own price, to at most the cent and with no S$0.50 minimum; the Cross-Location Add-On is charged on top at the studio's rate. `total_sgd` is what the form showed for the whole sale, which is what staff took: a sale that no longer comes to it (the Add-On's rate or the plan's months changed while the form was open) is refused. A **gift** must be `price_sgd` 0, makes the Add-On free, writes no payment row and sets `complimentary=true`, which keeps it out of **Gross** and the member out of **Converted**; its Receipt is S$0.00. `note` is required for a gift and for any price that is not the catalogue's. Kept on the member's `manual_adjustments` ledger (`delta=0`) and in `audit_log` as `package_added` with the catalogue price, the price, the method and the note. 400 `reason_required`, 400 `invalid_price` (a gift with a price, or nothing to pay by card or PayNow), 400 `class_package_not_active` / `pt_package_not_active`, 400 `unlimited_requires_location`, 404 `location_not_found`, 400 `pt_bound_requires_instructor`, 409 `trial_already_used`, 409 `client_blocked`, 409 `conflict` (`request_id` belongs to another sale, or, with a `message`: it was already answered and the form has changed since, or `total_sgd` is out of date). `201 { client_package_id }`. The package is taken back by `…/refund`: a card or PayNow one answers `by_hand: true`, a gift returns no money (`covered_payment_count: 0`), and both are Voided at once. |
| POST | `/clients/:id/purchases/:purchase_id/refund` | admin | `{ reason }` — **Refund** Merch, a corporate package or a Cross-Location Add-On bought on its own (`services/billing/refunds.ts:issueSaleRefund`), offered on the payment's `sale_refund` in `GET /clients/:id`. Calls Stripe and returns; `charge.refunded` does the rest. 404 `purchase_not_found` for another member's, 400 `purchase_not_refundable` for a package, a workshop place or anything never paid, 409 `already_refunded` / `refund_processing`. `{ refunded, complete, requested_count, covered_payment_count, by_hand }`. |
| POST | `/clients/:id/packages/:client_package_id/remove` | admin | `{ reason }` — **Remove** a Complimentary Package with no sale behind it (`purchase_id` null: given before gifts were sales, or imported) (#176). There is no sale to refund, so this is not a Refund: it cancels every class or session it paid for that has not been held (a `scheduled` private-session request that names no session is ended too, #549), clears those bookings' link to it, and deletes the package row; the reason is written to `audit_log` as `complimentary_package_removed`. Allowed only while the package is **Untouched** — 409 `package_touched` once a class it paid for was attended, no-showed or has already started, 409 `package_has_live_bookings` when a booking on it would not cancel, 400 `not_complimentary` on a purchase, a gift included. A Remove is one unit: when it is refused or fails it leaves nothing changed, and no cancel it made stands. It runs again when Postgres aborts it, and answers `500` when Postgres aborts all four attempts. `{ removed: true, cancelled_bookings: n }`. |
| POST | `/clients/:id/email` | admin | `{ email }` — change the member's email (#176). Trimmed and lower-cased; updates `clients.email` and replaces this studio's login for the member: `clients.auth_user_id` is re-linked to a login for the new address at this studio (through `ensureAuthUser`), and the old login is deleted with its password and sessions, in one transaction (ADR 0006). The new login has no password, so the member's first sign-in there mails them the set-password link (#173). The same person's login at another studio is untouched. 409 `email_in_use` when another member of this studio uses it, 400 `email_unchanged`. Audited as `client_email_changed` with the old and new address, and `sessions_revoked` in `auth_events`. **No email is sent by the change itself.** |
| PATCH | `/clients/:id/profile` | admin | `{ name?, phone?, gender? }`, at least one — edit the member's profile (#281, `services/clients/edit-profile.ts`). Name 1–160 and phone 1–40, both trimmed, as at create and registration. A phone must read as a phone number: an optional leading `+`, then digits grouped by spaces, hyphens or brackets, 7 to 15 digits in all (#257); anything else is 400 `invalid_request` with the message "A phone number is 7 to 15 digits, optionally starting with +.". `gender` is `female` / `male` / `non_binary` / `prefer_not_to_say`, or null to clear it. 400 `name_required` / `phone_required` for a blank value and 400 `invalid_request` otherwise, each with a `message`; 409 `client_blocked` for a blocked member; 404 `client_not_found` for another studio's. Audited as `client_profile_edited` with `{ from, to }` holding only the fields that changed; a save that changes nothing writes no such entry. Returns the client row, with `gender`. |

### `staff.ts` (admin)
| Method | Path | Effect |
|---|---|---|
| GET | `/staff` | List staff_users + open invitations. Each row carries `role` (`admin \| instructor`); there is no seeded or main admin, so rows carry no seeded flag and no `granted_location_ids`. Each row also carries `pending_email` — `{ email, sent_at, expires_at, expired }` for an Unverified address awaiting its confirmation link, else null — as do the rows `PATCH /staff/:id`, `/archive` and `/unarchive` return. Each row also carries `permissions` — the instructor's granted **Instructor Permissions** (`string[]`, `be/docs/adr/0011`), `null` on an admin, whom they never gate — as do the rows the writes return. |
| POST | `/staff/invite` | `{ email, role?: 'admin' \| 'instructor', permissions?: string[] }`, role default `admin`. `permissions` is the instructor's grant from their first sign-in, written onto the instructors row the invitation makes; omitted means all three. Stated on an admin invitation it is 400 `permissions_require_instructor` and nothing is invited. No location grants are set. See §3a. |
| POST | `/staff/invitations/:id/revoke` | Set `status='revoked'`. Re-invite requires fresh row. |
| PATCH | `/staff/:id` | Edit a staff profile (name, contact, bio, languages, Assigned Days and this Leave Year's Remaining — for any staff member, admins included, #315) and `role`. A bio past 2000 characters is `400 invalid_request` with a `message`, unless it is the bio already stored, as on the Instructor's own `PATCH /profile`. Rank is admin > instructor: editing someone who outranks you is 403 `outranked_staff_edit_forbidden`, and a patch carrying `role` from a non-admin is 403 `privilege_fields_admin_only`. Changing your own role is refused. **Last-admin guard:** changing the role of the studio's only active admin (role `admin`, status `active`, not soft-deleted) away from `admin` is 409 `cannot_demote_last_admin`; the count and the write run in one transaction. **Instructor Permissions:** an optional `permissions` array of the three keys, the whole grant, replacing what is stored; a duplicate key fails validation (400). On a staff member whose role is `admin` once the patch's own role change is applied — an admin, or an instructor being promoted in the same request — it is 400 `permissions_require_instructor` and nothing is written. A role change to `instructor` makes the instructors row with the default, all three; a change to `admin` leaves the row and its permissions in place, so a demotion later restores them. |
| POST | `/staff/:id/email` | Start a sign-in email change for anyone the admin may edit, themselves included: `{ email }` → saves the address as Unverified and mails a confirmation link (`{studio portal}/confirm-email?token=…`, 24 hours) to it; answers `{ pending_email: { email, sent_at, expires_at, expired }, resend_after_seconds }`. Nothing on the account changes yet. The same address again is the resend; a new link, for any address, replaces the old. 409 `email_in_use` (another staff member's login at this studio), 400 `email_unchanged`, 400 `email_placeholder_not_allowed` (`.invalid`), 409 `staff_archived`, 429 `too_many_requests` inside 30 s of the last link, 503 `email_send_failed` (nothing is saved). |
| DELETE | `/staff/:id/email` | Revoke the Unverified address: its link stops working and `pending_email` goes null. The 30-second resend wait still holds. 204. |
| POST | `/staff/:id/archive` | **Block** a staff member: status `archived`, and their sessions at this studio end. Archiving yourself is refused. **Last-admin guard:** archiving the studio's only active admin is 409 `cannot_archive_last_admin`, counted and written in one transaction. Logs `user_blocked`; `/staff/:id/unarchive` logs `user_unblocked`. |
| DELETE | `/staff/:id` | Soft-delete. Requires the row to be archived first (400 `staff_not_archived`), so the last-admin guard on archive already covers it — no separate check. |
| GET | `/staff/:id/sessions` | The staff member's live sessions at this studio, same shape as `/clients/:id/sessions` (`impersonated` always false). 404 `staff_not_found` for another studio's staff. |
| POST | `/staff/:id/sessions/revoke` | **Sign out everywhere** at this studio; their next request is 401. Any admin may sign out any staff member, including another admin or themselves; the last-admin guard does not apply (the admin can sign in again). `{ revoked: n }`. Logs `sessions_revoked`. |
| POST | `/staff/:id/resend-invitation` | Re-mails the set-password link: the pending invitation when there is one (as `/staff/invitations/:id/resend`), otherwise Better Auth's reset link on the studio's portal, which sets a first password as readily as it replaces one. `{ sent: 'invitation' \| 'set_password' }`. 409 `staff_archived`. Logs `invitation_resent`, as does `/staff/invitations/:id/resend`. |

### `emails.ts`
The studio's emails and their switches (#467, admin-restructure §16). Studio admins only; instructors `403 forbidden_role`. The list is `STUDIO_EMAILS` (`services/notifications/switches.ts`): every email some code sends for a studio, each with its plain-language name, `member` or `staff`, locked or switchable. The switch state is `email_switches` (no row is on). There is no template editor: the old `/notifications` stub routes are deleted.

| Method | Path | Effect |
|---|---|---|
| GET | `/emails` | `{ member: Email[], staff: Email[] }`, `Email` = `{ slug, name, audience, locked, enabled }`, `name` being how the portal lists it ("Class booking confirmed"). A locked email always reads `enabled: true`. |
| PATCH | `/emails/:slug` | `{ enabled: bool }` → the `Email`. Writes an `email_switch_changed` audit row (`{ slug, from, to }`, target `email_switches`) when the state changes; a PATCH to the state it already has writes none. `404 email_not_found` for a slug the studio does not send; `409 email_locked` with a `message` sentence for a locked one. |

### `marketing.ts`
| Method | Path | Effect |
|---|---|---|
| GET | `/marketing` | Singleton row |
| PATCH | `/marketing` | `{ hero_heading, hero_subheading, pricing_blurb?, testimonials?, footer_text? }`. Drives `/api/v1/public/marketing` reads. |

### `feature-flags.ts`
| Method | Path | Effect |
|---|---|---|
| GET | `/feature-flags` | List rows. A key with no row is off. Known keys: `waitlist_enabled` (class waitlists, spec-waitlist §8 — members can join a full class's line; off, joins are refused and existing lines still promote and can be worked). The portal sets it on the Global Policy page. |
| PATCH | `/feature-flags/:key` | `{ enabled: bool }`. Updates DB + invalidates `lib/feature-flags-cache.ts` (process-local). Multi-instance deployments require pub/sub trigger — deferred. |

### `settings.ts`
The studio's own settings (studio admins; instructors `403 forbidden_role`). Today the **Business details** (#391, #398), `tenant_settings` columns the studio owns: the Business name it trades under and what its Receipts carry, copied onto each Receipt as it is issued, so a save reaches only the Receipts issued afterwards.

| Method | Path | Effect |
|---|---|---|
| GET | `/settings/business-details` | `{ business_details: { business_name, display_name, prefix, registration_number, address, footer }, next_number, next_sequence }`. `display_name` is the everyday name the studio's apps and emails use; `business_name` the formal one on its Receipts and card charges. `next_number` (`R-000124`) is the number the next Receipt takes: the saved prefix and the studio's next sequence, which a prefix change never restarts. `next_sequence` is the sequence alone, for the form's live preview. |
| PUT | `/settings/business-details` | The same six fields, replacing what is there; answers as GET. An absent `display_name` leaves the studio's as it is; a blank or null one is refused ("A display name is required." / "The display name is at most 200 characters."). Trimmed; a blank or absent detail is none, a blank prefix is `R`. The Business name is required and ≤ 200 characters ("A business name is required." / "The business name is at most 200 characters."). A prefix is up to 10 letters or digits with hyphens only between them; registration number ≤ 50, address ≤ 500, footer ≤ 1000 characters. Anything else is `400 invalid_request` with a `message` naming the field. |
| GET | `/settings/logo` | `{ logo_url }`: the studio's logo (`tenant_settings.logo_url`), or null for none. Both apps, its emails and its Receipts draw it in place of the studio's initials or name. |
| POST | `/settings/logo` | Multipart field `file`: a PNG or JPG of at most 2MB, a PNG of at most 2 million pixels (2000 × 1000, say) and a JPG of at most 4096 × 4096, the two formats a Receipt PDF can draw. Stored in R2 under a new key each time; the old file stays, because emails already sent point at it. Answers as GET. Refusals carry a `message`: `image_required`, `image_type_not_allowed` (also a picture that can't be read), `image_empty`, `image_too_large`, `image_storage_unavailable`. |
| DELETE | `/settings/logo` | Takes the logo down. Answers `{ logo_url: null }`. |

The super portal sets the same fields when it creates a studio: `POST /api/v1/platform/tenants` takes an optional `business_details` object of this shape, refused by the same rule before anything is written, except that a blank or absent Business name or Display name is the studio's Domain name (`name`). A studio restored from an archive takes the archive's details; an archive exported before they existed leaves the studio's own. Afterwards the operator reads and saves them for any studio at `GET` / `PUT /api/v1/platform/tenants/:id/business-details`, with the same shape, answer and refusals as the studio's own routes; an unknown studio is `404 not_found`.

`POST /api/v1/platform/tenants` also requires the studio's `timezone` (#506), an IANA zone the super portal's form picks from `Intl.supportedValuesOf('timeZone')`, starting on the operator's own browser zone. One that is missing, blank or null is `400 timezone_required`. Anything else that is not a zone is `400 timezone_invalid`: a value that is not text, a bare offset such as `+08:00`, an old short id such as `AET`, `IST` or `PST` (only an `Area/Location` name or exactly `UTC` is a zone), a name the runtime does not know, or one that Postgres's `pg_timezone_names` does not list. Either way nothing is written. What is stored is the trimmed name under the zone list's own spelling and its current tz-database name (`asia/singapore` is `Asia/Singapore`, `Asia/Calcutta` is `Asia/Kolkata`), because Debian's Postgres does not know the old link names. The zone is fixed at creation: no route changes it afterwards. An archive restore writes into a studio that already exists, so it keeps that studio's zone, and an archive taken on another zone is refused `409 archive_timezone_mismatch`, naming both zones, before anything is written.

### `classpass.ts` (gated `requireRole('admin')` — #407)
The ClassPass page (#409): the studio's **ClassPass address**, the switch for its ClassPass import, the code or confirmation link Gmail sends a new forwarding address, what has arrived at the address, and the facts its setup guide ticks on. Instructors are refused `403 forbidden_role` (`authorization-matrix.test.ts`). The settings row is made, with a random token and the import off, the first time the page is read.

| Method | Path | Body / params | Effect |
|---|---|---|---|
| GET | `/classpass` | — | `{ address, enabled, gmail_confirmation_code, gmail_confirmation_link, gmail_confirmation_at, last_received_at, counts: { imported, waitlisted, cancelled, noop, ignored, refused, unparsed, review }, overbooked: [{ booking_id, class_id, class_name, starts_at, client_name }], setup }`. `gmail_confirmation_code` is the code in Gmail's older forwarding confirmation; `gmail_confirmation_link` the confirmation link Gmail's newer one carries instead (only a `https://mail-settings.google.com/mail/vf-…` link, from the text or html, is kept); a newer confirmation replaces both. `setup` is what the page's setup guide ticks on, worked out on every answer from the studio's own rows in a few aggregate queries, nothing stored: `{ enabled, gmail_confirmation_received` (a code or a link has arrived for the current address)`, gmail_confirmation_at, first_classpass_email_at` (the first email from ClassPass's sender, of any kind — booking, cancellation, Daily Roster, marketing — whose outcome isn't `refused`; Gmail's confirmation doesn't count)`, location_mappings` (how many ClassPass location mappings)`, unmapped_location_reviews` (open review items with reason `unmapped_location`)`, first_classpass_booking_at` (the earliest `booked_at` of a ClassPass booking, cancelled since or not)` }`. `address` is `<token>@<CLASSPASS_INBOUND_DOMAIN>`, or null where the deployment has no inbound domain. `counts` is every email kept for the studio, by outcome. `overbooked` is the ClassPass bookings holding an Overbook seat on a class that hasn't ended (#411), soonest first: the import no longer overbooks (a full class makes a ClassPass waiting entry), so this lists only seats taken before that. `roster_check: { differences: [{ difference, location_id, class_id, class_name, starts_at, member_name, booking_id, roster_received_at }], unchecked: [{ location_name, received_at }] }` is the ClassPass Daily Roster check (#415, `services/classpass/roster.ts`), worked out on each read from the trusted rosters received in the last week; nothing is stored for it and nothing is booked or cancelled. `difference` is `on_classpass_not_on_roster` (a member the roster names with no ClassPass booking on the class; `booking_id` null) or `on_roster_not_on_classpass` (a ClassPass booking, booked before the roster was sent, that it doesn't list). A ClassPass booking cancelled after a roster was sent counts as held for that roster. Where two rosters list a class, the later one counts; names match ignoring case and spacing; `class_id` is null when no class at the mapped Location and time is the one listed. `unchecked` is the latest roster per listing with no ClassPass location mapping. |
| PATCH | `/classpass` | `{ enabled: boolean }` | Switches the import on or off; answers as GET without `roster_check`, which only GET works out. Switching on places nothing already kept: what arrived while it was off waits in ClassPass review as `import_off`. |
| POST | `/classpass/address/regenerate` | — | A new random token, and the Gmail code and confirmation link cleared; answers as PATCH. The old address belongs to no studio from then on, and mail to it is dropped. |
| GET | `/classpass/locations` | — | `{ mappings: [{ id, location_name, location_id, location: { name, archived_at }, created_at, updated_at }] }`, by name: the studio's ClassPass location mappings (#410). `location_name` is stored normalised (`normaliseClassPassLocation`, `services/classpass/location-name.ts`: lower case, single spaces, every dash `-` with a space either side). |
| POST | `/classpass/locations` | `{ location_name, location_id }` | `201` with the mapping. Adding or changing a mapping (`services/classpass/locations.ts`) runs the import again on the open ClassPass review booking items from that name, as mapping from a review item does, except those kept while the import was off. `409 classpass_mapping_exists` when the normalised name is already mapped; `400 location_archived`; `404 location_not_found` for a deleted, unknown or other studio's Location; `400 classpass_location_name_required` when nothing is left of the name. |
| PATCH | `/classpass/locations/:id` | `{ location_name?, location_id? }` | Changes either, with the same refusals; renaming to its own name respelt is no clash. `404 classpass_mapping_not_found`. |
| DELETE | `/classpass/locations/:id` | — | `204`. `404 classpass_mapping_not_found`. |
| GET | `/classpass/review` | `?location_id` | With `location_id`, only the items at that location: those whose ClassPass location maps to it, and those with no live location of their own (unmapped, unnamed, or mapped to one since archived), which are at every location (`services/classpass/location-scope.ts`). `{ items: [{ id, kind, received_at, subject, outcome, reason, reservation_id, class_name, location_name, starts_at, member_name, member_email, text, html, booking_id, resolved_at, resolved_by_staff_id, mapped_location }] }`, oldest first (`mapped_location` is `{ id, name }`, the studio Location the item's ClassPass location maps to, or null when unmapped): the open **ClassPass review** items (#413) — kept emails with outcome `review` or `unparsed` and no `resolved_at`. `kind` is `booking`, or `cancellation` for one kept while the import was off. `reason` adds `import_off` (a trusted booking or cancellation received with the import off) and `import_error` (placing it threw; the error is logged). `services/classpass/review.ts`. |
| POST | `/classpass/review/:id/book` | `{ class_id }` | Books the item's member into that class through the ClassPass booking path (`placeClassPassBooking` with the class given): the member found by email or created with no phone and no invitation, the email's reservation ID kept, the time the class's. Needs only the reservation ID and the member's name and email from the email. Closes the item in the Admin's name, and confirms the booking it made in their name too (it is never New); answers the item, `outcome` `imported`. A full class (no Online or Buffer seat) puts the member in its line as a ClassPass waiting entry instead: the item closes with `outcome` `waitlisted`, `booking_id` null, and nothing is confirmed. `409 classpass_reservation_taken` also when the reservation is already a live ClassPass waiting entry. `400 classpass_review_not_booking` for a cancellation; `400 classpass_review_incomplete` when the email didn't name the reservation and member; `409 classpass_reservation_taken` when the reservation is already a booking here; `409 already_booked` when the member is on the class; `409 classpass_client_deleted`; `404 class_not_found` for a cancelled or another studio's class; `409 classpass_review_resolved` for a closed item; `404 classpass_review_not_found`. |
| POST | `/classpass/review/:id/dismiss` | — | Closes the item in the Admin's name and books nothing; answers the item. `409 classpass_review_resolved`, `404 classpass_review_not_found`. |
| GET | `/classpass/review/dismissed` | `?location_id&page&page_size` (25, max 100) | `{ items, total, page, page_size }`: the dismissed items (outcome still `review` or `unparsed`, with a `resolved_at`), latest dismissed first, narrowed by `location_id` as the open list is. Each is a review item plus `dismissed_by` (the Admin's name, null when their account is gone) and `cancelled_on_classpass` (a trusted cancellation for its reservation has arrived). |
| POST | `/classpass/review/:id/restore` | — | Undoes a dismissal: the item is open again, then the import runs on it once more, so it may come back booked (`imported`), `waitlisted` or `noop`, closed in the Admin's name. The import doesn't run while it is off, for an `import_off` item, for a cancellation, or once the item's start has passed. Answers the item as it now stands. `409 classpass_review_not_dismissed`; `409 classpass_review_cancelled` when the member has cancelled the reservation on ClassPass; `404 classpass_review_not_found`. |
| POST | `/classpass/review/:id/location` | `{ location_id }` | Maps the item's location, as ClassPass wrote it, to that Location (the refusals of `POST /classpass/locations`, but a mapping of that name to that same Location already there is used as it is), then runs the import again on every open item from that location (normalised alike): each that now places is booked and closed in the Admin's name, one whose reservation ClassPass has cancelled is closed unbooked (`outcome` `noop`, `resolved_by_staff_id` null), the rest stay open with their new reason. `{ mapping, items }` — the mapping, and each item it re-ran as it now stands. |
| GET | `/classpass/bookings?range=upcoming\|past` | `?location_id` | With `location_id`, only those on classes at that location. `{ bookings: [{ kind, id, booking_id, reservation_id, client: { id, name, email }, class: { id, name, starts_at, ends_at, location_name }, state, check_in_state, seat, booked_at, confirmed_at, confirmed_by, waitlist }] }`: the studio's ClassPass bookings (`source` `classpass`), cancelled ones included, and its **ClassPass waiting entries** that never became one, at most 500 together. A booking row is `kind: 'booking'`, `id` = `booking_id`, `waitlist: null`. A waitlist row is `kind: 'waitlist'`, `id` the entry's, `booking_id`, `state`, `check_in_state`, `seat`, `booked_at`, `confirmed_at` and `confirmed_by` null, and `waitlist: { status, position }` — `status` `waiting` \| `expired` (also a `waiting` entry whose class has started) \| `removed` \| `withdrawn`, `position` its 1-based place in the class's live line while `waiting`, else null; a promoted entry is listed only as its booking. `upcoming` (the default) is those on classes that haven't ended (waitlist rows: still `waiting`), soonest first; `past` those on classes that ended in the last 7 days (waitlist rows: any not promoted), latest first. `confirmed_at` is null while the booking is **New** — on the roster, but no Admin has confirmed seeing it; `confirmed_by` is that Admin's name, null too for bookings confirmed by migration 0153's backfill. `services/classpass/bookings.ts`. |
| POST | `/classpass/bookings/confirm` | `{ booking_ids: uuid[] }` (1–500) | Confirms each named ClassPass booking not yet confirmed, in the Admin's name; anything else named (a direct booking, one already confirmed, another studio's) is left as it is, so a repeat is harmless. `{ confirmed }`, how many it confirmed. New bookings — live, unconfirmed, on a class that hasn't ended — count on the `classpass` sidebar badge (`by_group.classpass`) through a badge-only counter (`services/attention/classpass-unconfirmed.ts`), never in `needs_action` or the panel. With the summary's `location_id` that badge counts the New bookings and open review items at that location, as the page lists them. |

The mail itself arrives at `POST /api/v1/webhooks/resend` as Resend's `email.received`, behind the same Svix signature check as the delivery outcomes. The handler reads the token from the envelope recipient (`received_for`, then `to`) on the inbound domain, finds the studio through `tenant_for_classpass_token` (migration 0122), fetches the message from Resend, and hands it to `receiveClassPassEmail` (`services/classpass/receive.ts`) in that studio's Tenant context. Mail to no studio's address is acknowledged and dropped.

### `paynow.ts` (gated `requireRole('admin')`)
PayNow paid to the studio's own QR (be/docs/adr/0016): the payments an Admin confirms, and the studio's settings for it.

| Method | Path | Body / params | Effect |
|---|---|---|---|
| GET | `/paynow/payments` | — | `{ pending, decided }`: submitted payments, longest waiting first, and, newest first, the last 50 confirmed or not received and the last 50 cancelled by the member after they said they paid. The same `pending` rows are `paynow_pending` on `GET /clients/:id`, count on the `paynow` sidebar badge and are `paynow_pending` items in the bell. |
| POST | `/paynow/payments/:id/confirm` | — | Records the payment (`stripe_payments.provider = 'paynow'`), grants the Purchase on its frozen terms, issues the Receipt and emails the member. Also takes one marked not received, or cancelled by the member after they said they paid. `409 paynow_payment_not_pending` when already decided. A grant that cannot be made (`workshop_full`, `already_booked`, `trial_already_used`, `workshop_tier_not_found`, `cross_location_already_added`, or `cross_location_plan_not_live` for an Add-On whose plan was refunded or undone since) is a 409 whose `message` says what to do, and records nothing. One not received or cancelled gave its Promo Code back, so it is refused the same way (`promo_code_invalid`) when the member has since used the code, or said they paid with it, on another sale; a newer checkout with the code that is still unpaid is ended (`checkout_session_busy` when its Stripe page can't be). |
| POST | `/paynow/payments/:id/reject` | `{ reason }` | Not received: grants nothing, frees a held Promo Code, and shows the member the reason. |
| POST | `/paynow/payments/:id/undo` | — | Takes back a confirmation made by mistake. The sale it recorded is closed as a refunded one is (payment, Receipt, what it granted), and the payment moves to a new open Purchase on the same terms and price, keeps its Promo Code, and is `submitted` again: in `pending`, to confirm or reject. The member is emailed `paynow_confirmation_undone`, not a refund. `409 paynow_payment_not_pending` when it isn't confirmed, `409 already_refunded`, and `409 paynow_undo_refused` with what to do instead for an Add-On, or once it is in use: a live booking or PT request, a credit kept or a balance staff changed, an Add-On paid or being paid for, a corporate session scheduled. |
| POST | `/paynow/payments/:id/refund` | `{ reason }` | Records money the studio has sent back, and unwinds the sale. For Merch, Add-Ons and corporate packages; a package or workshop place is refunded from the member's page, where `refund_by_hand` says the same. |
| GET, PUT | `/paynow/settings` | `{ enabled, whatsapp_number, whatsapp_message }` | The switch, the number and the message (`{package}`, `{price}`, `{name}`; blank is the default wording). `400 paynow_incomplete` when switched on without a QR or a number. Every reply also carries `card_payments`: whether the studio's Stripe account is connected. |
| POST | `/paynow/settings/qr` | multipart `file` | The QR picture: JPG, PNG or WebP, up to 5 MB, stored under a new key each time. |

### `/portal/attention` (both staff roles; mounted beside `/portal/leave`, not under `/admin`)
The bell (be/docs/adr/0015; what it shows: `admin-restructure.md` §13). What each caller is owed is decided per kind from their role and permissions.

| Method | Path | Body / params | Effect |
|---|---|---|---|
| GET | `/attention/summary` | `?location_id` | `{ needs_action, unread_updates, total, by_group }`. `needs_action` is the To do rows; `total` is the red number, the same; `unread_updates` is the dot. `by_group` is the sidebar badges (`pt_requests`, `corporate_requests`, `leave`, `check_in`, `classpass`, `paynow`, `part_payments`), for that location (every location without one, as the instructor portal asks), counting every situation where a row can stand for several. |
| GET | `/attention` | `?limit_per_group` (1–50, default 5), `?updates_before` | The panel. `needs_action.groups`: `today` first, uncut, then each group, every kind shown once before any twice. An item has `title`, `detail`, `href`, `location`, `shows_age`, `lines` and `dismiss_label`. `updates` is a page of 20 with `next_cursor`. |
| GET | `/attention/lines` | `?kind`, `?subject` | `{ count, items }`: what a row with `lines` stands for, 50 at most; the query is the two halves of the row's id. `404` when nothing is behind it for this caller. |
| POST | `/attention/dismissals` | `{ kind, subject_id }` | Admins. Hides the item for every admin; audited. `422 not_dismissable`; `404` when it isn't open. |
| POST | `/attention/dismissals/undo` | `{ kind, subject_id }` | Admins. Takes back the caller's own dismissal within five minutes; audited. `404` otherwise. |
| POST | `/attention/updates/:id/read`, `/attention/updates/read-all` | — | Marks the caller's own Update read, with the rest of its burst; or all of them. |

---

## 3. Portal-driven business flows

### 3a. Staff invitation flow

Triggered from: `POST /staff/invite` (admin) or auto-fired during `POST /instructors`.

Invitation-only in fact (#115): there is no staff sign-up, and nothing links a stranger's account to a row by address.

```
services/auth/invitations.ts:inviteAdmin / catalog/instructors.ts:createInstructor
  ↓  one transaction (writePendingStaff)
1. Find or create the `staff` pool auth user for the address (no password)
2. Insert staff_users row: { email, role, status='pending', auth_user_id }
3. Insert staff_invitations row: { email, role, token, expires_at = now + 7d, status='pending', invited_by_staff_id, staff_user_id }
  ↓  after commit
4. Mail 'admin_invite' | 'instructor_invite' with invite_url = {studio portal}/signup?invite_email=…&invite_token=… (redacted in email_log)
```

When the invitee opens the link (`fe-portal` `/signup`, on the inviting studio's hostname):
- `GET /public/staff-invitation?token=` → status, email, role, `password_set`.
- `POST /public/staff-invitation/accept { token, password, first_name, last_name }` sets the first password (only if the account has none — a token never replaces one), sets `staff_users.status='active'`, and marks the invitation accepted. The page then signs in with that password.
- Resend (`/staff/invitations/:id/resend`) re-mails the same link with a fresh 7-day expiry. Revoke before acceptance deletes the pending staff row (and with it the invitation) and the auth user if it never had a password.
- Archiving a staff member deletes their Better Auth sessions **at that studio** (`endStaffSessionsAt`); their login at any other studio they work at is another account (ADR 0006), and stays signed in. Archiving someone who has not accepted yet closes their invitation too: the link reads `revoked`, accepting it is 409 `invitation_revoked`, and resending it is 409 `staff_archived`, until an admin unarchives them, which puts them back to `pending` with the invitation open again.
- **A set-password link goes only to current staff.** The pool's own reset (`POST /api/v1/auth/staff/request-password-reset`) answers 200 for any address, and `mailStaffPasswordReset` mails it only if its login has a `staff_users` row here that is neither archived nor deleted. An address nobody invited has no login and is mailed nothing, and `/api/v1/auth/staff/sign-up/email` is switched off.
- **A staff email change is confirmed here too** (`fe-portal` `/confirm-email`, on the studio's hostname, from the link `POST /staff/:id/email` mailed). `GET /public/staff-email-change?token=` → `{ status: 'valid'|'expired'|'invalid', email }`. `POST /public/staff-email-change/confirm { token }` → `{ email }`: moves `staff_users.email` and the same `staff` pool login (password, second factor and sessions kept), and a pending invitation's address, with a new invitation token. Mails a notice to the old address unless it is a placeholder. 400 `email_change_link_expired`, 400 `email_change_link_invalid` (used, replaced, revoked or never issued — or the admin who sent it has since been blocked, deleted or made an instructor, since nobody signs in to confirm), 409 `email_in_use`, 409 `staff_archived`. Audit `staff_email_changed` `{ from, to }`, with the admin who sent the link as actor.
- **A password reset accepts a pending invitation.** A reset on a studio's portal (`POST /api/v1/auth/staff/reset-password`) where the person is still `pending` with an unexpired invitation marks it accepted and the row `active` (`acceptInvitationOnPasswordReset`) — the reset link proved the same inbox. An expired or revoked invitation is not overturned.

The portal's sign-in form asks for the email first, as the super portal's does:
- `POST /public/staff/sign-in-step { email }` → `{ next: 'password' }` when the address has a staff password **at this studio** and has no live invitation here; 404 `account_not_found` when it is not current staff here (never invited, archived or deleted), with nothing mailed; else `{ next: 'link_sent' }`. For `link_sent` a set-password link (Better Auth's reset, landing on this portal's `/login`) is mailed if the address is active staff here with no password, or pending here with an unexpired invitation; a lapsed invitation is mailed nothing until an admin resends it. The portal's "Forgot password" asks this step first, so it says the same. Logins are per studio (ADR 0006): a password at another studio is that studio's and is never asked for here, so the pending case is what lets someone already staff elsewhere in as this studio's first admin. The step is budgeted per address, and per email at each studio (429 `too_many_requests`); links are budgeted per email at each studio too, and a spent link budget still answers `link_sent`, since the links already mailed are in the inbox. The pool's own per-address link limit, shared by a whole studio's wifi, is answered 403 `password_link_refused`: nothing was mailed. So are the limits on mail to one inbox and on anonymous mail for the whole platform (be-client §4f).

Passwords offered for one email are limited at each studio: 20 in 10 minutes from one address and 60 from all of them together, then 429 until the window ends. So nobody at one address can keep someone else from signing in. A password that is accepted gives the attempts back. The super portal's pool is the same, per operator. A set-password link asked for by "Forgot password" or an admin's resend counts towards three per email in 15 minutes; a resend over that is 403 `password_link_refused`. Setting a password through a link signs that person out everywhere at the studio. An invitation, a resend or an email change to an inbox that has had 20 sign-in emails in the hour is 429 `too_many_requests`, and nothing is written.

A studio's *first* admin, invited from the super portal (at provisioning, or later through `POST /api/v1/platform/tenants/:id/admin`), goes through this same flow: `writePendingStaff` writes the auth user, the pending row and the invitation inside the provisioning transaction, with `invited_by_staff_id` null — nobody on the studio's staff did the inviting — and the mail, signed by the studio, goes after the commit. A mail that fails is logged and the invitation can be resent from the staff list.

### 3b. Cancellation paths — staff vs. client

Both paths pass through `services/bookings/cancel.ts`. The branch is on the `source` parameter: `client`, or a staff cancel of one booking (#320) — `admin` on any booking, `instructor` on a class the caller may work (`assertMayWorkClass`, the waitlist's rule; `403 not_your_session` otherwise, and on any non-class booking).

| Step | Client path (`source='client'`) | Staff path (`source='admin'` \| `'instructor'`) |
|---|---|---|
| 1. Policy evaluation | Calls `services/policy/evaluate-cancellation.ts` — produces `{ refund: 'full' \| 'forfeit', reason }` based on cap + window | **Bypassed** — the staff member's `credit` choice decides |
| 2. Refund decision | `refund='full'` → return credit (class) or session (PT) to `client_packages.credits_or_sessions_remaining`. `refund='forfeit'` → no return; booking still marked cancelled. | `credit='return'` → return credit/session (ledger reason `{source}_cancellation_refund`). `credit='keep'` → no ledger movement, `forfeited`. Nothing spent (Unlimited, Voided) → `n_a` either way (`settleCancel`). |
| 3. Booking update | `state='cancelled'`, `refund_outcome` set per outcome | Same |
| 4. Cancellation row | Insert `cancellations` row with `source='client'`, `was_within_window`, `was_within_cap`, `refund_fired` | Insert `cancellations` row with `source='admin'` or `'instructor'` (excluded from cap calc), `was_within_window` recorded truthfully against the class's effective window, `was_within_cap=true` |
| 5. Email | After commit: `class_cancelled_credit_returned` / `pt_cancelled_session_returned` to the member when the refund fired (NTF-09). When a member's cancel kept the credit or session instead, `class_cancelled_forfeited` / `pt_cancelled_forfeited` tell them why, in place of the returned email and only when something was spent and kept (an Unlimited Plan's late cancel spent nothing, so sends none): the `reason_line` is `policy/evaluate-cancellation.ts:forfeitLine`, naming the window, the cap or both. A staff cancel sends neither, and a member's own cancel of a scheduled PT Request past the cap sends `pt_cancelled_forfeited` to the requester in place of `pt_request_cancelled` (NTF-52, NTF-53, NTF-60). | None for a staff cancel of one booking (#320). A whole-session cancel sends, after commit, to every member booked: `admin_cancel_class` (`/schedule/classes/:id/cancel`, admin or main instructor, with the credits returned; also to each member still waiting in the class's line, saying their place cost nothing, spec-waitlist §6), `admin_cancel_pt` (a staff cancel of a manual session, with the session returned), `admin_cancel_workshop` (with the amount paid); a member's PT Request cancelled by staff sends `pt_request_cancelled` (NTF-10, NTF-11; §3c.cancel) |

A booking cancel on either path, a whole-class cancel (`/schedule/classes/:id/cancel`), a Package rule change, a Complimentary Remove, a Refund's unwind, a PT request cancel (from the member, an Admin, an Instructor, the expiry job or a Remove, a manual session's whole-session cancel and a member's own seat included) and staff removing one member from a manual session run again from the start when Postgres aborts them for a deadlock (40P01) or a serialization failure (40001), up to four attempts (`db/index.ts:retryingTransaction`, #439, #497). Each retry's log line names the operation that ran again. An aborted attempt sends no email and writes no Update: a PT cancel gathers the emails it owes inside the attempt and registers them after commit from the attempt that returns. A PT request cancel that finds the request already terminal, because a Refund's unwind cancelled it first, answers 200 `noop`. When all four attempts are aborted the last attempt's error goes out as a `500`; a refusal (`403`, `404`, `409`, `422`) is never retried.

**A Voided package takes nothing back, whatever order things run in** (#499). Every cancel that returns a session or credit (a booking cancel, a whole-class cancel, a PT request cancel pending or scheduled, a manual seat's cancel, the 2on1 → 1on1 change) asks the credit ledger, which reads the Voided state after it holds the package row, never before. On a Voided package the ledger moves nothing, writes no Credit movement and no audit row, and says so: the cancel is settled `refund_outcome='n_a'`, `refund_fired=false`, with zero sessions or credits returned and no returned-credit email. A Refund's Void holds the package row while it ends the package, used up or not, and marks the Purchase refunded last, so a cancel that waits for it sees the package Voided and one that ran first lands before the Void. The Dormant reversal reads the same state under the row it locks and leaves a Voided package as it is. A Void's own cancels may still say so up front.

**Lock order of a Complimentary Remove and a Refund's unwind** (#447). Before its first cancel, each pass locks every PT request, PT session, class and booking it will cancel, each kind in id order (`services/bookings/lock-for-cancel.ts:lockForCancel`), and only then the package: the unwind's Void, or the Remove's first cancel that pays it back. A booking cancel takes the class, or the request and then the session, then the booking and then the packages, so a member's cancel of one of those bookings and the pass take turns at the first row they share (RFD-24, PKG-42). The unwind takes its Purchase and payment rows before all of these (RFD-23). Ending a Class Series (`/schedule/series/:id/end`) locks the series' future classes in id order too, so it takes turns with either pass (SCH-42). Every statement of a retried attempt runs on the attempt's own savepoint, not only `lockForCancel`'s: inside a savepoint the services' shared `db` handle points at it (`db/index.ts:savepoint`), so a deadlock Postgres breaks anywhere in the attempt starts it over instead of failing the request (RFD-35, RFD-37). The PT request cancel keeps its own order (request, session, bookings, the member's row, then packages), so a member's cancel of the session that Activated a package can meet a Refund's unwind of it, which holds the Purchase and waits for the request: Postgres aborts one of the two and the cancel or the unwind runs again (RFD-38).

#### Workshop admin-cancel — nobody is refunded automatically

`POST /schedule/workshops/:id/cancel`:

```
services/workshops/cancel.ts:cancelWorkshop(workshop_id, actor_staff_id)
  ↓
tx start
1. Update workshops.lifecycle='cancelled', cancelled_at, cancelled_by_staff_id
2. SELECT bookings WHERE workshop_id=X AND state='confirmed' FOR UPDATE
3. For each booking:
   - Set state='cancelled', refund_outcome='n_a', cancelled_at. No Stripe refund is issued:
     nobody is refunded automatically (#272). An admin refunds each paid place from the
     member's Workshop purchases card, and until then the place shows in the bell as
     `workshop_cancelled_unrefunded` (dismissable by an admin who decides not to refund).
tx commit
4. 'admin_cancel_workshop' email to each attendee, after commit and best-effort (NTF-10):
   { client_name, workshop_name, amount_paid, workshops_url } — amount_paid in the shared money
   form (sgdText, "S$120.00"). As built, nothing is refunded automatically (#272: bookings are
   marked refund_outcome='n_a' and each refund is the admin's, from the member's page), so the
   email states what they paid and that the refund is being arranged.
```

When the admin later refunds a place, the Stripe webhook `charge.refunded` arrives separately and updates `stripe_payments.status='refunded'`, `refunded_at`.

### 3c. PT session scheduling (from a PT Request)

Triggered from `POST /pt-requests/:id/schedule` (admin or instructor).

**Credit accounting:** sessions are debited **at submit time** in `services/pt-sessions/request.ts:submitPtRequest` (1 session for 1on1, 2 for 2on1). The schedule path below does NOT touch credit balances — it just materialises the session. Cancellation, not scheduling, is the surface that returns credits (see §3c.cancel below).

```
services/pt-sessions/schedule.ts:schedulePtRequest({
  pt_request_id, instructor_id, location_id, room_id, starts_at, ends_at, actor_staff_id,
  actor_is_admin, instructor_pay_sgd?, note?, allow_clash?
})
  ↓
tx start
1. SELECT pt_requests FOR UPDATE WHERE id=X AND status='pending'
   → else 409 request_not_pending
2. For 2on1 requests: pt_requests.co_client_id MUST be NOT NULL
   → else 409 partner_account_required (admin must create the partner via /admin/customers first)
2b. Bound Instructor check: services/pt-sessions/binding.ts:maySchedulePtRequest, against the
   debited client_packages row's bound_instructor_id. Admin → always allowed. Unbound package
   → allowed for anyone. Instructor on a package bound to them → allowed.
   → else 403 pt_request_bound_to_other_instructor
   The admin route passes actor_is_admin=true and the service does NOT force the bound
   instructor onto the session — the dialog pre-selects them and the admin may override for
   that one session. The instructor route forces instructor_id = self, so the rule refuses
   a bound-to-other request there.
3. Conflict check: no class, workshop_day, pt_session or corporate_session the instructor is
   ON — main or supporting — overlaps [starts_at, ends_at]
   → if conflict: 409 schedule_conflict
4. Room check: services/schedule/room-conflicts.ts (assertRoomInLocation), then the room and
   the instructor are locked and checked together (services/schedule/occupancy.ts
   assertAvailable), so a second schedule of either waits and then sees this one
5. Location check: location_id is an active location of this studio (no per-staff grants)
6. Insert pt_sessions row: pt_request_id=X, instructor_id, location_id, room_id, starts_at, ends_at,
   session_type (copied from request), capacity_online (1 for 1on1, 2 for 2on1, set from the
   session type and never by the caller),
   lifecycle='active', scheduled_at=now(), scheduled_by_staff_id=actor_staff_id
7. Insert pt_session_clients rows: requesting client + co_client (if 2on1)
8. Insert bookings row(s): kind='pt', pt_session_id=new id, state='confirmed',
   credits_or_sessions_used=1 per client (recorded on the booking for audit; the debit
   itself already happened on submit and is not re-applied here); generate qr_token + code
8b. Activation (be/docs/adr/0011): SELECT the debited client_packages row FOR UPDATE. The
   session must start by the package's expiry, or, while it is Dormant, by the expiry it
   would get by Activating now (now() + validity_days); a start at that instant is allowed
   (#444) → else 409 package_expires_before_session { expires_at, message }, and nothing is
   written. If it is Dormant (the request left it so), stamp expires_at = now() +
   validity_days and activated_by_pt_session_id = new id. A package already running keeps
   its date. A manual session's seat (`POST /pt-requests/manual`, `…/sessions/:id/members`)
   runs the same step, and `PATCH /pt-sessions/sessions/:id` moving a session to a new
   start holds every package paying a seat on it to the same rule.
9. Update pt_requests: status='scheduled', scheduled_pt_session_id=new id,
   resolved_at=now(), resolved_by_staff_id=actor_staff_id
10. enqueueEmail('pt_session_scheduled', client.email, { instructor_name, starts_at, location, room, qr_url })
    (and to partner if 2on1)
tx commit
```

#### 3c.cancel — Cancellation (`services/pt-sessions/cancel.ts:cancelPtRequest`)

Single entry point for both client cancel (`/me/pt-sessions/:id/cancel`) and admin cancel (`/pt-requests/:id/cancel`), and for the instructor's, the expiry job's and a Complimentary Remove's. It runs in a retrying transaction (§3b): the `tx start` below is one attempt. Branches on current `pt_requests.status`:

```
tx start
SELECT pt_requests FOR UPDATE WHERE id=X

CASE status
  WHEN 'pending':
    1. Update pt_requests SET status='cancelled_before_scheduled',
                              resolved_at=now(), resolved_by_staff_id=actor (NULL for system/client)
    2. REFUND: increment client_packages.credits_or_sessions_remaining
       — 1 for 1on1, 2 for 2on1 — against the originating package, unless it is
       Voided (#434), which the ledger finds out under the package lock (#499).
    3. (email after commit — see below)

  WHEN 'scheduled' with no session (no scheduled_pt_session_id, or its session is gone), actor is an admin (#545)
       or a Complimentary Remove (#549):
    1. Update pt_requests SET status='cancelled_after_scheduled', resolved_at=now(),
                              resolved_by_staff_id=actor, cancel_source='admin' (a Remove: 'system')
    2. REFUND as the 'pending' branch does (Voided package: nothing returns). No pt_session,
       booking or cancellations row is touched. A Remove emails no one, as its other cancels.
       Any other actor → 404 pt_session_not_found.

  WHEN 'scheduled', or 'attended' and the actor is an admin or instructor:
    0. Admin or instructor, and now >= pt_sessions.starts_at → 422 session_already_started,
       nothing written (#241, #434). An 'attended' session has ended, so it is always
       refused here. The member is refused at their PT window, earlier.
    1. Update pt_requests SET status='cancelled_after_scheduled', resolved_at=now()
    2. Update pt_sessions SET lifecycle='cancelled', cancelled_at=now(),
                              cancelled_by_staff_id=actor (NULL for client/system)
    3. UPDATE every booking on the session: state='cancelled', cancelled_at=now(), and on the
       requester's booking refund_outcome='session_returned' when the sessions go back to the
       package, 'forfeited' when they are kept, or 'n_a' when the package is Voided; a 2-on-1
       partner's seat is 'n_a'
    4. INSERT cancellations rows (kind='pt', source=client|admin|instructor|system,
       cancelled_by_staff_id=actor for admin|instructor (NULL otherwise),
       was_within_window, was_within_cap, refund_fired)

  WHEN other (already terminal, or 'attended' for the member or the system):
    no-op (idempotent)
END

tx commit
emails (after commit, best-effort; a failed send is logged and the cancel stands)
```

**The emails** (#359; gathered in the transaction, sent once it commits, so a refused or rolled-back cancel mails nobody):

- A member's request (NTF-11), cancelled by the member, an admin or the instructor: `pt_request_cancelled` to the requester and, after scheduling, to a 2-on-1 partner whose seat went with it — one email for both branches (admin-restructure §9e). `session_line` names a scheduled session by instructor and time and a pending one as "Your private session request"; `refund_line` ("2 sessions have been returned to your package.") is there only when sessions came back, so the partner, who paid nothing, gets none. An expiry or a Remove (`source='system'`) sends nothing.
- A manual session cancelled by staff (NTF-10): `admin_cancel_pt` to every member seated, with the session returned to each. A member leaving their own seat in time: `pt_cancelled_session_returned`, or `pt_cancelled_forfeited` when the cap kept the session (NTF-53).

A **manual session** (`pt_requests.origin = 'portal'`, #335) has no debit on its request, so its scheduled branch is `services/pt-sessions/manual.ts:cancelManualSessionInTx`, settled per booking: a staff cancel (admin, or the session's instructor) cancels every seat, each refunded to its own package; a member — the request's client or co-client — cancels **only their own seat**, refused inside the PT window (`422 cancellation_window_passed`) and refunded by the shared cap outside it, and the session goes on for whoever is left (`status: 'seat_cancelled'`) or is cancelled with its last attendee (`cancelled_after_scheduled`). Either way, a package the session Activated returns to Dormant unless the cancel was late (be/docs/adr/0011).

**Who cancelled** (#350). The `cancellations` row names its source truthfully: `client` for the member, `admin` from the admin route, `instructor` from the instructor route (`/pt-requests/:id/cancel`, consistent with an instructor removing a member from a manual session), each staff source with `cancelled_by_staff_id`; and `system` for a cancel the studio's machinery makes — a Complimentary Package's Remove (`source='system'`, the admin still named on the request and the ledger) — naming no staff member. Every source but `client` settles as a staff cancel. Rows written before #350 carry no staff id and are read as the studio's.

**A PT booking cancelled on its own** (`services/bookings/cancel.ts`: a Refund's Void, a Remove, a single-booking staff or member cancel) settles its request and session too (`services/pt-sessions/manual.ts:settleSessionAfterBookingCancel`, #350). On a member's request the requester's booking pays for the whole session, so it going ends the request `cancelled_after_scheduled` and cancels the session and any partner seat (`n_a`); a partner's seat going leaves it on. On a manual session the request follows who is still booked, and the last seat going ends both — unless a staff member cancelled it, who frees the seat to fill again, as removing a member does. Either way the session is never left scheduled with nobody paying, nor completed as attended once its time passes.

Expiry path (`pt-request-expiry` cron): pending requests past `expires_at` go through the same `'pending'` branch above with `source='system'` and `actor=NULL`, ending up `cancelled_before_scheduled` + credits refunded. After commit the requester alone is emailed `pt_request_expired` (NTF-59), with the times they had proposed and, when the package took the debit back, the sessions returned (none for a package a Refund has Voided); it is the studio's machinery ending the request, so it is locked, and a 2-on-1 partner is not mailed. A member's own cancel of a pending request sends `pt_request_cancelled` instead, and a Remove (also `source='system'`) sends nothing.

**Activation reversal** (be/docs/adr/0011). A pending request's cancel or expiry refunds to a package that is still Dormant — nothing was Activated. In the `'scheduled'` branch, and in the single-booking cancel of the requester's paying seat, if the package's `activated_by_pt_session_id` is this session and the cancel is not late (not inside the PT cancellation window — only staff can cancel there), the package's `expires_at` and `activated_by_pt_session_id` are cleared in the same transaction and a zero-delta `manual_adjustments` row with reason `pt_activation_reversed` is written (actor = the staff member, or NULL for a member). The balance the cancel returned or kept is unaffected. A later session's cancel, a late cancel, a Voided package, and a package whose expiry staff have set by hand (which clears the pointer) never reverse.

**Invariant:** `pt_sessions.pt_request_id` is `NOT NULL UNIQUE`. There is no path that creates a `pt_sessions` row without going through the schedule service.

### 3d. Manual credit / session adjustments

`POST /clients/:id/credits/adjust` and `/sessions/adjust`:

```
services/packages/adjust.ts:adjust({ client_id, client_package_id, delta, reason, acted_by_staff_id })
  ↓
1. SELECT client_packages FOR UPDATE WHERE id=X AND client_id=Y
2. new_balance = credits_or_sessions_remaining + delta
3. If new_balance < 0: 422 negative_balance — adjust would leave a negative credit count
4. Update client_packages.credits_or_sessions_remaining = new_balance
5. Insert manual_adjustments row: { client_id, client_package_id, delta, reason, acted_by_staff_id }
6. audit_log: action='client.credit_adjusted', payload contains delta + new balance
```

The negative-balance check is enforced in service AND as a DB CHECK — defence in depth (per §4i Ledger).

### 3e. Marketing edit

Trivial: `PATCH /marketing` updates the singleton; the public read endpoint (`GET /api/v1/public/marketing`) serves it directly with HTTP cache headers (`Cache-Control: public, max-age=60`). No CDN purge — 60-second propagation is acceptable for marketing copy.

### 3f. Corporate request scheduling (from a corporate request)

Triggered from `POST /corporate-requests/:id/schedule`. Reuses the existing corporate-session create logic — same room/instructor conflict checks as any scheduled session.

```
services/corporate/schedule.ts:scheduleCorporateRequest({
  corporate_request_id, main_instructor_id, supporting_instructor_ids?,
  location_id, room_id, starts_at, ends_at, actor_staff_id
})
  ↓
tx start  (FKs are DEFERRABLE INITIALLY DEFERRED — the circular request↔session refs settle at commit)
1. SELECT corporate_requests FOR UPDATE WHERE id=X
   → else 404 request_not_found; if status != 'pending' → 409 not_pending
2. Load corporate_packages → 404 package_not_found; if status='archived' → 422 package_archived
3. Validate body: ends_at > starts_at → else 400 bad_time_range;
   main_instructor_id ∉ supporting_instructor_ids → else 400 supporting_instructor_duplicates_main
   (enforced by the roster module at write time, in the transaction)
4. Conflict checks (reused corporate-session create logic) — both are 409 schedule_conflict:
   - room clash across classes / workshop_days / pt_sessions / corporate_sessions
   - instructor (main + supporting) overlap, across the same four kinds
5. Insert corporate_sessions: corporate_request_id=X, main_instructor_id, location_id, room_id,
   client_name (derived from the request's member record), starts_at, ends_at,
   lifecycle='active', scheduled_at=now(), scheduled_by_staff_id=actor
   + corporate_session_instructors rows for each supporting instructor
6. Update corporate_requests: status='scheduled', scheduled_corporate_session_id=new id,
   resolved_at=now(), resolved_by_staff_id=actor
tx commit  → 201
```

**Cancel** (`/corporate-requests/:id/cancel`): `pending` → `cancelled`; `scheduled` → `cancelled` + the linked `corporate_sessions` row is cancelled (`lifecycle='cancelled'`). **Mark attended** (`/corporate-requests/:id/attended`): `scheduled` → `attended`. Both set `resolved_at` / `resolved_by_staff_id`. There is no approve/decline — scheduling is the implicit approval.

---

## 4. Instructor endpoints — `routes/portal/instructor/*`

Scoped to the authenticated instructor. `staffAuth` loads `staff_users` and resolves the caller's Instructor Permissions onto the Hono context (`staffPermissions`); the instructor's id is the staff user id.

**Gates.** Every route here is behind `requireRole('instructor', 'admin')`. The routes marked **`schedule_classes`** below are also behind `requirePermission('schedule_classes')` (§1 Workspace scoping & role gates; `be/docs/adr/0011`): an instructor without that Instructor Permission is refused `403 forbidden_permission { required: 'schedule_classes' }` before the body is read and before any ownership check, and a class they made while they had it stays on the timetable. Every route in `pt-requests.ts` is likewise behind `requirePermission('take_pt_bookings')`. The routes marked **`manage_rosters`** — member search, booking a member in, the three waitlist routes and the booking cancel — are behind `requirePermission('manage_rosters')`. The waitlist and booking-cancel routes come from factories shared with the admin mount (`class-waitlist.ts`, `booking-cancel.ts`), so that gate is registered where the instructor subtree mounts them, ahead of them, never inside the factory; the admin mounts are ungated by it. Nothing else here is gated by a permission: the timetable, the roster read, check-in, the catalogue pick lists, payroll and the profile are what an instructor needs to teach. An admin is never refused by a permission.

### `schedule.ts`
| Method | Path | Effect |
|---|---|---|
| GET | `/schedule` | All `classes` + `pt_sessions` + `workshops` where the instructor is assigned, with `event_state` computed. A cancelled class or private session stays listed with `event_state: 'cancelled'` (#445). Class rows carry `entity_id`. The one filter it honours besides the caller is `?entity=<entity id>` (#563), as the admin read: classes only, workshops and the rest stay. |
| GET | `/schedule/studio` | The studio's whole timetable for the Full studio schedule (admin-restructure §7g): every instructor's classes, private sessions, workshops and corporate sessions, with booked counts and waiting — the admin `GET /schedule` read and its `instructor_id` / `class_type_id` / `location_id` / `entity` filters, without `series_id`. Rosters stay on `/sessions/*`, the caller's own only. No Instructor Permission. |
| POST | `/schedule/classes` | **`schedule_classes`.** Create a class. The admin body without `main_instructor_id`, supporting instructors or `instructor_pay_sgd`: the caller is forced as main instructor, nobody supports, and pay is `null` (Unpriced). Those fields, if sent, are ignored. |
| POST | `/schedule/series/preview` | **`schedule_classes`.** **Class Series** preview — the admin contract (§2 `schedule.ts`) with the same forcing as a single class: the caller is the main instructor, no supporting instructors, pay `null`. Location and room come from the body. `main_instructor_id`, `instructor_pay_sgd` and `supporting_instructors`, if sent, are ignored. |
| POST | `/schedule/series` | **`schedule_classes`.** Commit the same body, all or nothing: `201 { series, class_ids }`, `409 series_conflict { dates }`. There is no instructor extend or end: those are admin only (`403` on the admin routes). |
| POST | `/schedule/classes/:id/cancel` | **`schedule_classes`.** Cancel a class the caller is the **main** instructor of, `{ reason }` required — the admin cancel (§3b) with `source='instructor'`, so every member is refunded the same way. `403 not_main_instructor` on anyone else's class (judged after the permission). An admin may still cancel the class from `/admin/schedule/classes/:id/cancel` whatever the instructor's permissions. |
| GET | `/schedule/classes/:id/packages?client_id=` | **`manage_rosters`.** The admin route's read of the member's class packages for the class (#333), on a class the caller is the **main** instructor of. Another instructor's class is `403 not_your_session`. |
| POST | `/schedule/classes/:id/bookings` | **`manage_rosters`.** Book a member onto a class the caller is the **main** instructor of — the admin route's booking, into a free **online** seat, else a **buffer** seat, `client_package_id` included (#333). `overbook` in the body is ignored: an instructor never overbooks, so a full room (online and buffer) is `409 class_full`. Another instructor's class is `403 not_your_session`. |
| POST | `/schedule/classes/:id/waitlist` | **`manage_rosters`.** The admin route's staff join, on a class the caller is the main instructor of. `403 not_your_session` otherwise. |
| POST | `/schedule/classes/:id/waitlist/:entryId/promote` | **`manage_rosters`.** The admin route's **Add to class**, on the caller's own class: online seat, else buffer, else `409 class_full`. `overbook` in the body is ignored. |
| DELETE | `/schedule/classes/:id/waitlist/:entryId` | **`manage_rosters`.** The admin route's **Remove**, on the caller's own class; `resolved_by` = the instructor's staff id. |

### `roster.ts`
| Method | Path | Effect |
|---|---|---|
| GET | `/sessions/class/:id/roster` | A class the caller is the main instructor of: the admin class detail's seat fields, roster (`attendees[].seat`, `promoted_from_waitlist` and `cancel_preview` included), `cancelled_bookings[]` and waitlist (`waiting`, `waitlist_enabled`, `waitlist[]`), without pay, series or scheduling provenance. `403 not_your_session` otherwise. `services/schedule/detail.ts:getOwnClassDetail`. |
| GET | `/sessions/pt/:id/roster` | A private session the caller runs (#338): the admin's `/schedule/pt/:id` read — `origin`, `clients[]` with each seat's `package` — without pay or supporting instructors. `403 not_your_session` otherwise. `services/schedule/detail.ts:getOwnPtSessionDetail`. Ungated, like the class roster read: seeing who is coming is teaching, not a permission. |
| GET | `/clients?q=` | **`manage_rosters`.** Members of the studio matching `q` (name, email or phone; 1–100 chars), for Add member: `{ clients: [{ id, name, email }] }`, at most 10, blocked members left out. |

### `bookings.ts`
| Method | Path | Effect |
|---|---|---|
| POST | `/bookings/:id/cancel` | **`manage_rosters`.** The admin route's staff cancel (§2 `bookings.ts`, §3b), body `{ credit: 'return' \| 'keep' }` required, on a class the caller leads; `403 not_your_session` on anyone else's class and on a private session's booking (cancelled as a PT request instead). Recorded `source='instructor'`. |
| POST | `/bookings/:id/no-show` | The admin route's no-show (§2 `bookings.ts`), on a class the caller leads, with the same refusals; `403 not_your_session` on anyone else's class, a private session or a workshop, which stay an Admin's. Ungated, like check-in. Undone by `POST /check-in/manual`. |

### `catalog.ts`
| Method | Path | Effect |
|---|---|---|
| GET | `/catalog/class-types`, `/catalog/rooms` | The scheduling forms' pick lists, archived rows left out. |
| GET | `/catalog/instructors` | `{ instructors: [{ id, name, status, archived_at }] }` — every instructor of the studio, archived included, names only (no email, phone or pay): the Full studio schedule's names and Instructor filter. |
| GET | `/catalog/entities` | `{ entities: [{ id, name, slug, position }] }` — the studio's live Entities in order, for the schedule's Entity filter (#563). No usage counts; archived ones left out. An Instructor never calls the admin list. |
| GET | `/catalog/features` | `{ waitlist_enabled }` — the studio switch, so the capacity fields can label the Waitlist input "(waitlists are off)" (spec-waitlist §8). |

### `check-in.ts`
| Method | Path | Effect |
|---|---|---|
| GET | `/check-in` | Same as admin, listing only the sessions the caller teaches |
| POST | `/check-in/scan` | Same as admin scan, but service-layer guard enforces ownership |
| POST | `/check-in/manual` | Same |

### `pt-requests.ts`
| Method | Path | Effect |
|---|---|---|
| POST | `/pt-requests/sessions/:id/members` | **`take_pt_bookings`.** Same as the admin add-member (#337), on a manual session the caller runs; another instructor's session is `403 not_your_session`, and a member bound to another instructor is `403 bound_to_other_instructor` whatever `override` says. |
| DELETE | `/pt-requests/sessions/:id/members/:clientId` | **`take_pt_bookings`.** Same as the admin remove-member (#335), on a manual session the caller runs; another instructor's session is `403 not_your_session`. The cancellation is recorded with `source = 'instructor'`. |
| GET | `/pt-requests/seat-candidates?client_id=&session_type=&starts_at=` | **`take_pt_bookings`.** Same as the admin read (#337), `starts_at` included, without `instructor_id`: read against a session the caller runs, so a package bound to another instructor is `eligible: false` with `reason: 'bound_to_other_instructor'`, not a warning. |
| GET | `/pt-requests` | **`take_pt_bookings`**, like every route in this file: the read is gated as well as the writes, since the queue names the member behind every unbound request. A PT session an admin schedules for an instructor without it is still on their timetable and check-in desk. Pending PT requests this instructor may act on (workspace-agnostic): those debited from an unbound package, plus those bound to them. A request bound to a different instructor is not theirs to pick up, so it is filtered out. Each row carries `bound_instructor` (`{ id, name }` or null) — on this surface a non-null value always means "bound to you". |
| POST | `/pt-requests/:id/schedule` | **`take_pt_bookings`.** Same shape as the admin route — `services/pt-sessions/schedule.ts:schedulePtRequest()`. The service forces `instructor_id = ctx.instructor_id` on this surface. |
| POST | `/pt-requests/:id/cancel` | **`take_pt_bookings`.** Same shape as admin cancel, optional `{ note? }` included — branches on current status per §3c.cancel. |
| POST | `/pt-requests/manual` | **`take_pt_bookings`.** Same as the admin manual session (#334) without `instructor_id` or `instructor_pay_sgd`: the session's instructor is always the caller, its pay is `null` (Unpriced, as an Instructor's classes are; an Admin prices it later from Finance) and `instructor_pay_sgd`, if sent, is ignored (PT-180); a member whose package is bound to another instructor is `403 bound_to_other_instructor` whatever `override` says — never a warning. |

### ~~`availability.ts`~~ — REMOVED

Per `admin-restructure.md` §8, the Availability system is gone. Conflict checks happen at PT session scheduling time against `classes`, `workshop_days`, and confirmed `pt_sessions` for the instructor — no stored availability calendar.

### `profile.ts`
| Method | Path | Effect |
|---|---|---|
| GET | `/profile` | Own profile from `staff_users`: `{ id, name, email, role, status, bio, phone, photo_url }`. `photo_url` is the public URL of their Profile picture, or null; no object key is returned. |
| PATCH | `/profile` | Update bio, phone override. The picture is not set here: it is `POST /portal/profile/photo` (§1, Profile picture), the route every staff member shares. Eligible class types not editable — that's an admin operation. A bio past 2000 characters or a phone past 40 is `400 invalid_request` with a `message` naming the field and its limit (#256). The bio limit is the one every bio write holds (`PATCH /staff/:id`, `POST /instructors`); a bio already stored past it saves when it is sent back unchanged, so the rest of the profile still saves. |

---

## 5. What lives in the spine, not here

These belong to `backend-architecture.md` and are referenced from the portal flows above without redefinition:

- **DB schema** — every table referenced (clients, staff_users, bookings, etc.) is defined in spine §3.
- **Audit middleware behavior** — spine §6.
- **Booking code + QR token generation** — spine §6 (`services/bookings/qr.ts`).
- **Event state computation** — spine §6 (`services/policy/event-state.ts`).
- **Cancellation evaluation algorithm** — spine §6 (`services/policy/evaluate-cancellation.ts`); the portal staff path bypasses it (see §3b).
- **Stripe webhook handlers + receipt URL population** — spine §4 (External integrations).
- **SMTP transport** — spine §4.
- **Background job schedulers** (`sendCheckInNags`, `credit-expiry`) — spine §5. The check-in nag mails a session's Instructor alone once its check-in has been pending 24 hours past its end, or every active Admin instead when that Instructor is archived; each link opens the recipient's own check-in desk.
- **Migrations + seed** — spine §7.

---

## 6. Open portal-side questions

1. **Multi-instance feature-flag invalidation.** v1 toggles update the local cache only. If we deploy >1 HTTP instance behind a load balancer, toggles will be inconsistent for up to one boot cycle per instance. Acceptable for v1 (single-instance) — revisit when scaling out.
2. **Workshop refund failure recovery.** v1 inline-retry-3x is best-effort. A manual reconciliation report listing `bookings WHERE refund_outcome='stripe_refunded' AND no corresponding stripe_payments.refunded_at within 24h` is a useful add — deferred to phase 2 reports module.
3. **Audit-log surfacing UI.** Spine writes to `audit_log`; admin read views are deferred (`admin-restructure.md` §19).
