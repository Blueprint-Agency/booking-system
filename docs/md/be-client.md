# Backend — Client (`fe-client`)

The client-side backend surface. Implements the `/me/*` scope of the client app plus the unauthenticated `/public/*` reads used by the marketing pages and registration flow. Reads from `fe-client-features.md` for **behavior**; this doc maps that behavior onto routes, services, and database tables defined in `backend-architecture.md`.

- Spine: `backend-architecture.md` (stack, folder structure, full DB schema, integrations, jobs, shared cross-cutting).
- Behavior source of truth: `fe-client-features.md`.
- Sister doc: `be-portal.md` (staff surface).

---

## 1. Mount & Auth

```
/api/v1/public/*  — unauthenticated
/api/v1/me/*      — require a member session + require-active + verification gate (booking endpoints only)
```

`/me/*` mounts under `routes/client/index.ts` with `clientAuth` (`middleware/client-auth.ts`): a Better Auth `client` pool bearer session whose Tenant claim is this studio, and the member's `clients` row at this studio, linked by `auth_user_id` (404 `client_not_found` otherwise — nothing is provisioned on a request). Any other token is 401 `invalid_token`. Staff and platform sessions are rows the client pool has never seen, so they are 401. `requireActiveClient` rejects `clients.status='suspended'` and blocked (`deleted_at`) members.

### Impersonation (#118)

A studio superadmin impersonates a member from the portal: `POST /api/v1/portal/admin/clients/:id/impersonate` (superadmin only; the lookup is scoped to the superadmin's studio, so another studio's member is 404; a blocked member is 422 `client_blocked`) opens a real `client` pool session for the member — `client_auth_sessions.impersonated_by` set to the superadmin's staff auth user, one hour, stamped with the studio's claim — and returns `{ token, grant, fe_client_url }`. `fe_client_url` is `{studio member app}/impersonate#token=…&grant=…`; the fragment keeps the token out of every server log.

The member app adopts the token as its session and sends the grant on every call as `X-Impersonation-Grant`. `client-impersonation.ts` checks it after the session: the two only work together — an impersonation session without a valid grant, or a grant on a session that is not an impersonation, is 401 `impersonation_grant_mismatch`; a grant whose subject is not the session's auth user is 401 `impersonation_subject_mismatch`, one minted at another studio 401 `impersonation_tenant_mismatch`; a match sets `impersonatedBy` (the superadmin's `staff_users.id`) and `impersonatedClientId`, and `audit_log` names both on every write. Stopping signs the session out through the client pool (`/api/v1/auth/client/sign-out`), so a sibling tab is 401 on its next request. Start and end are `auth_events` rows (`impersonation_started`, `impersonation_ended`), filed under the `staff` pool with the superadmin as actor and the member as subject.

On the pool itself an impersonation session may call `/get-session` and `/sign-out`, and nothing else: every other path is 403 `impersonation_forbidden`, because the member's password, name and other sessions are theirs. Reading it never extends it past its hour. And the grant is good only while its admin is an active admin of the studio: archiving them or making them an instructor ends the sessions they opened, and a grant they still hold is 401 `impersonation_grant_mismatch`.

### Maintenance

While the platform's **Maintenance mode** is on (be/CONTEXT.md § Maintenance mode), every `/api/v1/me/*` and `/api/v1/public/*` call and the `client` pool's own routes (`/api/v1/auth/client/*` — sign-in, sign-up codes, session reads) answer, before any auth or Tenant resolution:

```
503 Service Unavailable
Retry-After: 30
{ "error": "maintenance", "message": "<the platform's message>" }
```

No member, impersonation or studio is exempt. The one public route left open is `GET /public/tenants/by-slug/:slug`, which the proxy needs to render any page — the maintenance screen included. fe-client replaces the app with a full-page screen showing `message` and re-checks `GET /api/v1/public/maintenance` — `200 { "maintenance": false }` once it is off, the 503 above while it is on — about every 30 seconds, reloading into the app when it gets through. The switch is the super portal's (`be-portal.md` § Maintenance).

### Verification gate

`fe-client-features.md` §Auth requires `phone_verified` AND `email_verified` before any booking action. **Not built.** A member signs in only by a code mailed to their address, so every session already proves the email; phone verification has no source yet, and when it gets one it belongs on the `client` pool user, not in `clients`. When built, it applies to `bookings.ts`, `pt-sessions.ts`, `purchases.ts` only — profile reads and waiver sign must not require it (otherwise users couldn't progress past half-verified state).

---

## 2. Public endpoints — `routes/public/*`

Unauthenticated. Cache-friendly (HTTP `Cache-Control: public, max-age=60` where applicable).

### `catalog.ts`
| Method | Path | Effect |
|---|---|---|
| GET | `/locations` | List active locations |
| GET | `/entities` | The studio's live (non-archived) Entities in its order: `{ entities: [{ id, name, slug, has_live_packages }] }`; `has_live_packages` is true while a class, PT or corporate package in it is active and not removed. The member schedule's Entity buttons (#562) and the Packages menu (#561: only Entities with live packages are offered) read it. |
| GET | `/classes` | List `classes` rows where `lifecycle='active'` AND `starts_at >= now()`. Filters: `?location_id`, `?class_type_id`, `?level` (the class type's difficulty: `general`, `beginner`, `intermediate`, `advanced`), `?from`, `?to`, `?instructor_id`, `?entity=<slug>` (an Entity's slug, any casing; a slug that names no live Entity of the studio, another studio's or an archived one's lists nothing; max 60 characters). Each card's `class_type` carries its `difficulty`, and the card carries `entity: { id, name, slug }` (the Entity of its Class Type, `null` only for a type with none). `/classes/:id` and `/me/classes`, `/me/classes/:id` carry the same `entity`. Workshops are not filtered by an Entity: `/me/workshops` ignores one (#562). Includes `event_state` and `has_seats` (an online seat is free), computed at read. **No seat count is sent**: not `capacity_online`, not a booked count, not seats left — they are the studio's (`fe-client-features.md` §3.1). |
| GET | `/classes/:id` | Detail incl. instructor mini-profile, location, `has_seats` (no counts) |
| — | ~~`/workshops`~~, ~~`/workshops/:id`~~ | **No public workshop read.** Workshops are members-only so a studio's programme, pricing and instructors can't be scraped without an account: signed out they `404`, and a member reads them from `/me/workshops` and `/me/workshops/:id` (same shapes as below). |
| GET | `/packages` | List active class_packages + pt_packages. Each row carries resolved promotion fields. **Trial Pass first, then credit bundles, then unlimited, then PT** (matches fe-client `/packages` ordering per `fe-client-features.md` §6.1). Every package carries `entity: { id, name, slug }`. `?entity=<slug>` (any casing) narrows both lists to that Entity; a slug naming no live Entity of the studio (unknown, archived, another studio's) answers `200` with empty lists, and one over 60 characters `400`. The member app's "land on the first Entity" fallback is its own rule. |
| GET | `/corporate-packages` | List active `corporate_packages`. Shape: `{ corporate_packages: [{ id, entity, name, description, price_sgd, status }] }`, with the same `?entity=<slug>` filter. Same shape as the authenticated `/me/corporate-packages`. |
| GET | `/cancellation-policy` | The studio's cancellation rules as `global_policy` holds them: `{ class_window_hours, pt_window_hours, cancel_cap_enabled, cancel_cap_count, cancel_cap_cycle_days }` — with `cancel_cap_enabled` false the count and cycle are not applied and the member app says nothing of a cap (#318). The same row `evaluateCancellation` judges a cancel by, so what fe-client states and what the server enforces cannot drift. Not cached — a changed window reaches members on their next page load. `class_window_hours` is the window every class is judged by; no class carries its own. |
| GET | `/online-payments` | Whether this studio takes card payments online: `{ online_payments }`, false until it has supplied its own payment account (#293). fe-client shows "This studio isn't taking online payments yet." in place of a paid buy button when false; a $0 purchase keeps its button. The same lookup a charge makes. Not cached. |
| GET | `/merch` | List merch items where `archived_at IS NULL`, title-ordered. Shape: `{ merch: [{ id, title, description, price_sgd, image_url, archived_at }] }` — `image_url` is the unsigned R2 public URL (null when unset or storage unconfigured). Browse-only and priced the same for everyone, so there is no authenticated variant. |

**Promotion resolution shape** — every package and every workshop tier in `/packages`, `/workshops`, `/classes` responses includes:

```jsonc
{
  "regular_price_sgd": "49.00",
  "effective_price_sgd": "39.00",
  "applied_promotion": {
    "id": "...",
    "label": "Launch promo",
    "kind": "special_price"
  },
  "available_promotions": [ /* all currently-windowed active promotions for context, may exceed 1 */ ]
}
```

Resolution is server-side via `services/promotions/resolve.ts:bestPriceFor(parent_type, parent_id)` — best-price-wins, deterministic tie-break on lowest `sort_id` (`fe-client-features.md` §6.1). The client never recomputes prices.

**Cancellation Window** — one for every class: the studio's `class_window_hours` from `GET /cancellation-policy`, read when the member acts (`be/CONTEXT.md` § Cancellation Window). A class carries no window of its own; the per-class window of #313 and its `effective_cancel_window_hours` field were removed. Booking rows carry `cancel_deadline` (below).

**Instructor pictures** (#471) — a class's `instructor` and `supporting_instructors[]`, a workshop detail's `instructors[]`, every row of `/instructors` (the PT checkout picker) and a PT package's `bound_instructor` on `/me/packages` (private sessions) each carry `photo_url`: the instructor's own Profile picture as a public URL, or null for initials. A picture is public, whoever reads it.

**Package rule** (`be/CONTEXT.md` § Package rule) — every class in `/classes` and `/me/classes` carries only `restricted: boolean` (its rule is not *accepts all*), so a row can say "Some packages". `/classes/:id` and the authenticated `/me/classes/:id` carry the rule itself: `package_rule: { mode: 'all' | 'only' | 'except', packages: [{ id, name, kind, archived }] }`, the packages named Unlimited Plans first, then Credit Bundles, then Trials, each by name. Booking with a package the rule refuses, or with nothing it accepts, is `409 not_accepted`; so is joining the waitlist.

**Waitlist shape** — every class in `/classes`, `/classes/:id` and the authenticated `/me/classes` carries its line (`spec-waitlist.md` §9):

```jsonc
"waitlist": {
  "enabled": true,        // the studio's `waitlist_enabled` feature flag; unset is off
  "open": true,           // enabled, class active, before the Cancellation Window, room in the line
  "my_entry": { "id": "…", "position": 2 } // the signed-in member's own place; always null on the public route
}
```

**Clash** — every class in the authenticated `/me/classes`, and `/me/classes/:id`, carries `clash`: the member's own confirmed booking whose time overlaps the class (`{ booking_id, kind: 'class' | 'pt' | 'workshop', title, starts_at, ends_at, location_name }`), else `null`. The member app shows such a class as "Clashes · {time}" instead of Book or Join waitlist. The public routes carry no `clash`.

The line's length and cap are not sent: like seat counts, they are for staff (`fe-client-features.md` §3.1). The member app offers "Join waitlist" when `has_seats` is false and `open`, and shows "On waitlist · #N" when `my_entry` is set and no seat is free; `GET /me/waitlist` carries `has_seats` on each entry for the same reason. A member's booking of a full class is refused `409 class_full { waitlist_open }` — the staff routes' refusal also carries `waiting` and `capacity_waitlist`.

### `marketing.ts`
| Method | Path | Effect |
|---|---|---|
| GET | `/marketing` | The studio's own `marketing_content` row (one per Tenant): `{ hero_heading, hero_subheading, pricing_blurb, testimonials, footer_text }` — not who saved it or when. A studio that never saved any answers `200` with every field `null`, so the member app's footer reads it once like any other studio's rather than failing on every page |

### `tenants.ts`
| Method | Path | Effect |
|---|---|---|
| GET | `/tenants/by-slug/:slug` | Resolve a subdomain slug to the tenant's identity + display settings: `{ tenant: { id, slug, name, timezone, status }, settings: { display_name, logo_url, favicon_url, og_image_url, tagline, theme, copy } }`. Unauthenticated and cacheable (`Cache-Control: public, max-age=60, stale-while-revalidate=300`) because it sits on **every** request path — the frontend proxies call it for each incoming Host header, since the three apps stay decoupled and the frontends may not query the database. Unknown, archived and malformed slugs all return the standard `404 { "error": "not_found" }`, byte for byte, so the response cannot be used to enumerate tenants. Mail-from identity and waiver text are deliberately not in the payload. |

### `referral.ts`
| Method | Path | Effect |
|---|---|---|
| GET | `/referral/by-code/:code` | Resolve referral code at registration. Returns `{ valid: bool, referrer_name?: string }`. Used by fe-client `/register` to confirm the entered code; on success, the new client is registered with `referred_by_client_id` set to the resolved referrer. |

---

## 3. Authenticated client endpoints — `routes/client/*`

All endpoints prefixed with `/api/v1/me`.

### `me.ts`
| Method | Path | Effect |
|---|---|---|
| GET | `/` | Own profile: `{ name, email, phone, gender, photo_url, dob, joined_at, status, booking_banned_until, display_prefs: { theme, font_size } }`. `booking_banned_until` is when the member's Booking ban ends, null when they have none; the reason is staff's and is not sent. A null `display_prefs` field is one the member has not chosen. `photo_url` is the member's Profile picture, or null for initials. |
| POST | `/photo` | The member's own Profile picture (#471). Multipart, field `file`: a JPG, PNG or WebP of at most 5 MB, cropped square and shrunk by the browser. `{ photo_url }`. Another type is `400 image_type_not_allowed`, an empty file `400 image_empty`, over 5 MB `400 image_too_large`, a body past the limit `413 image_too_large`, each with a `message`. A deployment with no bucket or no public host for it (`R2_BUCKET_NAME` or `R2_PUBLIC_URL` unset) is `422 image_storage_unavailable`, before anything is stored. A new key every upload, `t/<tenant id>/avatars/<random uuid>.<ext>`; the replaced object is deleted after commit. An admin acting as the member is refused `403 forbidden`. |
| DELETE | `/photo` | Clear the picture and delete its object: `{ photo_url: null }`. Refused to an admin acting as the member, as above. Deleting the member's account deletes the object too. |
| PATCH | `/` | Update `name`, `phone`, `gender`, `dob`. The password is changed through the auth pool (§4f), not here, and changing the email is not offered. |
| PATCH | `/display-prefs` | General settings (fe-client §8.2a): `{ theme?: 'light' \| 'dark', font_size?: 'small' \| 'medium' \| 'large' }`, at least one; a field left out keeps its value. Stored on `clients.theme` / `clients.font_size`, not audited. Returns the profile. |
| GET | `/packages` | List `client_packages` for this client with each linked source (class_packages or pt_packages) and the `applied_promotion` frozen at purchase (if any). Each row carries `cross_location_paid_sgd` — null means the plan Covers its Home Location only — and `refund_in_progress`, true while the studio is refunding it and it can pay for nothing new (be/CONTEXT.md § Refund), and `payment_disputed`, the same while the member's bank is disputing its payment (§ Dispute), and `voided`, true once its purchase was refunded (§ Void). The `entitlements` block also carries `unlimited_plan_id` (the plan a **Cross-Location Add-On** would attach to), `unlimited_covers_both` (it already carries one) and `cross_location_rate_sgd` (the Global Policy rate right now), which is what the member surfaces quote the Add-On at. A member may hold several plans at once (be/docs/adr/0010), so the block also carries `unlimited_plans: [{ id, location, covers_both, running }]` — every live plan — and `class_family_running` / `pt_family_running` mean "any package of that Family is running". The same fields appear on `/me/class-packages`, where the schedule's blocked-class nudge reads them. |
| GET | `/packages/:id/credit-history` | One of the member's own packages' **Credit history** (#353): `{ history_from, starts_partway, movements: [{ id, at, cause, delta, balance_after, actor, booking: { id, kind, title, starts_at, cancelled_late } \| null, package_changed }] }`, newest first. `package_changed` is true on a `returned` or `booked` an Admin's **Package change** made: the class moved to or from another of the member's packages. `starts_partway` is true when the package has an `opening` row: it was held before `history_from`, and what came earlier is not listed. `cause` is `booked` / `returned` / `kept` / `no_show` / `expired` / `adjusted` / `pt_requested` / `pt_returned`; `actor` is `member` / `staff` / `system`. No staff name or note. Another member's package, or another studio's, is 404 `client_package_not_found`. See backend-architecture §4i `credit_movements`. |
| GET | `/cards` | The member's **Saved Cards** (#185): `{ cards: [{ id, brand, last4, exp_month, exp_year }] }`, read live from the payment provider for the `payment_customers` row matching `(tenant, client, current Payment Account)`. Never a card number — the brand, last four and expiry are the whole of what this platform sees. A member who has saved none, or who is not a Provider Customer yet, gets `{ cards: [] }`: an empty list is the honest answer and not an error. |
| DELETE | `/cards/:id` | Detach one Saved Card, so it is no longer offered. `:id` is a provider payment-method id (`pm_…`), not a uuid. The service fetches the method and compares its Customer with **this** member's before detaching anything — a card that is not theirs, and an id that does not exist, both answer 404 `card_not_found`, so the route cannot be used to ask whether a given card exists at this studio. A studio that has supplied no payment credentials of its own (#293) answers 409 `payments_not_configured`, as its checkout does, without asking any provider. An admin acting as the member is refused `403 forbidden` ("Only the member can remove their saved cards."), before any provider is asked; listing is allowed. Detached, not deleted: the provider keeps its record against the payments already made with it, which Refunds still need. |
| GET | `/billing-details` | The member's **Billing details** (#399): `{ billing_details: [{ id, name, line1, line2, city, state, postcode, country, is_default, created_at, updated_at }] }`, oldest first; `line2` and `state` may be null, `country` is ISO 3166-1 alpha-2. At most three; one is the default while there are any. |
| GET | `/billing-details/:id` | One of the member's own sets: `{ billing_details: {…} }`. Another member's, or another studio's, is 404 `billing_details_not_found` — as it is for every route below. |
| POST | `/billing-details` | Add a set: `{ name, line1, line2?, city, state?, postcode, country? }` (country defaults to `SG`). 201 `{ billing_details: {…} }`. The member's first set becomes the default. A fourth is 409 `billing_details_limit` with a `message` telling them to edit or delete one; a missing, blank or over-long field, or a country that is not one, is 400 `invalid_request` with a `message` sentence. |
| PATCH | `/billing-details/:id` | Edit a set: any of the fields above; one left out keeps its value, and `line2` / `state` sent blank or null are cleared. Same refusals. |
| DELETE | `/billing-details/:id` | Delete a set (a hard delete; Purchases keep their own copy). `{ deleted: true }`. Deleting the default makes the most recently added set left the default. |
| POST | `/billing-details/:id/default` | Make a set the default, unsetting the old one. `{ billing_details: {…} }`. |
| GET | `/packages/eligibility` | `{ trial_used: bool, holds_active_bundle: bool, holds_active_unlimited: bool }` — drives fe-client `/packages` gating per `fe-client-features.md` §6.1. `trial_used` is `true` if any `client_packages WHERE client_id=me AND kind='trial'` exists (active or expired). `holds_active_bundle` / `holds_active_unlimited` derive the "Bundle excludes Unlimited and vice versa" rule. Cheap query — call on every `/packages` page load. |
| GET | `/corporate-packages` | List active `corporate_packages`: `{ corporate_packages: [{ id, entity, name, description, price_sgd, status }] }`. `GET /class-packages`, `/pt-packages` and this read each carry `entity` per package and take `?entity=<slug>` as the public reads do (#561; `/class-packages` still returns the member's `entitlements` for an unmatched slug). Powers the fe-client Corporate catalog (`fe-client-features.md` §6.2). |
| GET | `/corporate-requests` | The client's own corporate requests: `{ corporate_requests: [{ id, status, package: { id, name }, created_at, cancelled_at, session: null \| { starts_at, ends_at, location_name, instructor_name } }] }`. `session` is populated when `status='scheduled'`. `cancelled_at` is when the studio cancelled it (the request's `resolved_at`), null unless `status='cancelled'` (#351) — only the studio cancels one, pending or scheduled — with the shared summary's `who_line` and `outcome_line` (`Cancelled by the studio`), null otherwise. Drives the corporate cards on My bookings. |
| GET | `/workshop-bookings` | The client's own workshop places, any state: `{ workshop_bookings: [{ id, workshop_id, workshop_name, tier_id, tier_name, state, check_in_state, booked_at, cancelled_at, refund_outcome, code, qr_token, location: null \| { id, name, address }, starts_at, ends_at, amount_paid_sgd }] }`. `starts_at` / `ends_at` are the booked tier's first and last day (null before it has dates); `amount_paid_sgd` is what the place cost, frozen on the booking. A cancelled place (`state='cancelled'`, only the studio cancels one) carries `cancelled_at` and `refund_outcome`: `stripe_refunded` once its money went back to the card, else `n_a` (the studio arranges any refund) — and, on a cancelled place, the shared summary's `who_line` and `outcome_line` (`Refunded to your card`, `Refunded by the studio` where it took the money itself, `Cancelled by the studio · the place was free` for a gift, `Cancelled by the studio · any refund is arranged by the studio`), which the Cancelled tab shows as sent (#351). Service: `services/workshops/my-bookings.ts`. (Mounted from `catalog.ts`.) |

### `catalog.ts` (authenticated browse)
Same shape as `routes/public/catalog.ts` but adds:
- `?include_my_bookings=true` — joins to indicate which sessions the client already booked.
- `GET /classes/:id` — one class, signed in (be/docs/adr/0010): the public class detail plus `default_client_package_id` (the **Default payer**, or null when nothing is Eligible) and `my_packages: [{ id, name, kind, running, remaining, expires_at, activation_end_if_picked, location, eligible, reason }]` — every live class package of the member, classified against this class in default order (running soonest-ending first, then Dormant with Unlimited Plans before credit kinds, each in purchase order). `remaining` is null on an Unlimited Plan; `activation_end_if_picked` is the expiry a Dormant package would be stamped with if picked now (null on a running one); `location` is `{ id, name }` on an Unlimited Plan, else null; `reason` is null when `eligible`, else `not_accepted` / `package_refund_in_progress` / `package_payment_disputed` / `location_not_covered` / `plan_expires_before_class` / `insufficient_credits`. Only packages of the class's Entity are listed (a Pilates package is not offered for a Yoga class). What the Book sheet's package picker lists. The class payload, here and on the public detail and both class lists, carries `entity: { id, name, slug }` (null for a Class Type with no Entity), the Entity the Book sheet's "buy a package" link names. A class that is not active is `404 class_not_found`. The class list stays anonymous and unchanged; packages are read only for the class opened. Service: `services/bookings/book.ts:memberPackagesForClass`.
- `GET /instructors` — who a member may choose for an Instructor-Bound PT package: the active instructors with Manage PT sessions on (`be/docs/adr/0019`), `{ id, name, bio, photo_url }`. Only the checkout picker reads it. `POST /me/checkout/package` checks the pick against the same list and refuses anyone else `400 instructor_not_active` before the provider is asked; a payment already in progress is granted with the instructor picked, whatever has changed since. **No stored availability calendar** — the PT Request form (§4d below) lets clients submit any preferred slot; admin schedules and resolves conflicts at approve time.

### `bookings.ts` (verification gate applies)
| Method | Path | Effect |
|---|---|---|
| GET | `/bookings/upcoming` | `bookings WHERE client_id=me AND state <> 'cancelled' AND session.starts_at >= now()`, joined to session detail; one staff marked a no-show before the class is among them. Every booking row (here, `/past`, `/cancelled` and `/:id`) carries `cancel_deadline`: the instant the class Cancellation Window opens, `starts_at − class_window_hours`, read now; a cancel after it is a Late cancel (#318). `class_moved` is true when the studio changed the class's start time under this booking (`be/CONTEXT.md` § Moved class): `cancel_deadline` is then `starts_at`. The list rows also carry `source` (`direct` \| `classpass`): a ClassPass booking offers no Cancel, as `DELETE /bookings/:id` refuses it |
| GET | `/bookings/past` | `bookings WHERE client_id=me AND session.starts_at < now() AND state <> 'cancelled'` — what was held: attended, no-show, or started and never ticked, each with its `state` and `check_in_state` (fe-client-features §8.3). A cancelled booking is never here (#349) |
| GET | `/bookings/cancelled` | The member's cancelled class bookings (`state='cancelled'`), **any start time**, newest cancellation first (#349). Each is a booking row as above plus the **cancellation summary** (`services/bookings/cancellation-summary.ts`, built from the booking's `refund_outcome` and credits spent and its `cancellations` row, so member and staff reads cannot drift): `cancelled_at` (the `cancellations` row's, else the booking's), `cancelled_by: 'member' \| 'studio'` (`member` only for `source='client'`; a staff cancel, a whole-class cancel, a Void, a Package rule change or no row at all is `studio`), `late` (a member's cancel inside the window — a Late cancel; never true for the studio's) and `outcome: 'credit_returned' \| 'credit_kept_late' \| 'credit_kept_over_cap' \| 'credit_kept' \| 'nothing_to_return'` (`nothing_to_return` when the outcome is `n_a` or nothing was spent; `credit_kept` is a staff Keep credit), and the card's two lines as the summary words them, which the app shows as sent: `who_line` (`You cancelled` \| `Cancelled`) and `outcome_line` (`Late cancel · credit not returned`, `Cancelled over your cap · credit not returned`, `Cancelled by the studio · credit returned`…) — staff read the same outcome line, of "their cap" (#352). Service: `listCancelledClassBookings` in `services/bookings/list.ts` |
| GET | `/bookings/attendance` | `?period=week\|month\|quarter\|year\|all` (default `month`) `&on=YYYY-MM-DD` (optional, default today) — the practice summary behind **My practice** (#317, #340, #342; fe-client-features §8.1c). `{ period, from, to, has_previous, has_next, attended, attended_classes, attended_pt, attended_workshops, previous_attended, buckets: [{ starts_on, attended, booked }], sessions?: [{ kind: 'class'\|'pt', name, starts_at, status: 'attended'\|'booked' }], minutes, streak_weeks, usual_slot: { weekday, hour } \| null, top_class_types: [{ name, attended }], lifetime: { attended, since }, last_attended_at }`. A **session** is a `kind='class'` or `kind='pt'` booking with `check_in_state='attended'` — from `bookings`, not `check_ins`, so imported history counts; a class booking takes its class's times, a PT booking its PT session's. `attended` = `attended_classes` + `attended_pt`. Workshops count only in `attended_workshops` (attended, by the workshop's first day); no-shows, cancellations and pending check-ins never count as attended; corporate sessions are not bookings. Grouped by the session's start on the Tenant's own calendar, now from the shared clock. Each period is the one containing the day `on` (today when not given): `week`: Monday to Sunday **by day**; `month`: the calendar month **by day**; `quarter`: the month and the two before, in Monday weeks; `year`: the calendar year by month; `all`: by year from the first attended session. An `on` past the end of the period containing today is refused `422 period_in_future`; one before 1 January of the year of the member's first attended session (this year when there is none) `422 period_before_first_year`; one that is not a date `400`. `has_previous` says the day before `from` is not before that year, `has_next` that `to` is before today (both false for `all`); a client steps by asking for the day before `from` or after `to`. The first bucket is clipped to the period's first day; `from`/`to`, `starts_on` and `lifetime.since` are plain dates, `to` inclusive. A bucket's `booked` is the confirmed class bookings and scheduled PT sessions (booking `confirmed`, class / PT session `active`) in it not checked in (`check_in_state='pending'`) — still to come, or started and never ticked (nothing marks a no-show but staff), so a past period can carry them too. `sessions` is sent for `week` alone: every session in it attended or booked (as `booked` is), oldest first, `name` the class type's or "Private session". `previous_attended` is the equal-length period before (the week before, last month, the three months before, last year), `null` for `all`. `minutes` sums `ends_at − starts_at` of the period's attended sessions. `streak_weeks`, for a period containing today, is the current run of consecutive Monday weeks with an attended session, ending this week, or last week while this week has none yet (0 when neither has one); for a period that has ended, the longest such run inside it, counting only its own days (a run across a year end counts whole within a period that spans it). `usual_slot` is the most attended (ISO weekday, Monday 1; start hour 0–23) pair in the period, `null` under 3 sessions, a tie to the earliest weekday then hour. `top_class_types` is at most 3, classes only, most attended first, then by name. `lifetime` is every session ever attended and the day of the first (`since` null when none). `last_attended_at` is the start of the most recent attended session in any period. Service: `services/bookings/attendance.ts`, calendar `attendance-periods.ts` |
| GET | `/bookings/:id/attendance` | What the member's open QR asks every few seconds (fe-client-features §8.0a). One of their own class or PT bookings, `?since=<ISO instant>` optional. `{ state: 'pending'\|'attended'\|'no_show'\|'n_a', marked_at, now, refused: null \| { reason, at, opens_at? } }`. `marked_at` is the check-in's own moment, null while not attended and on an imported visit; `now` is this read's moment on the server's clock, which the next `since` is told from. `refused` is the latest refused **scan** (never a manual tick) strictly newer than `since`, and null with no `since`, once attended, and for a workshop. `reason` is the member's word for it: `not_open` (with `opens_at`, worked out at read time), `closed`, `booking_cancelled`, `session_cancelled` or `other`; the desk's other reasons (an Instructor scanning a class they do not teach) reach the member as `other`. Nothing else is sent: no staff, no method, no other member. Another member's booking, or another studio's, is `404 booking_not_found`. One read by primary key (`bookings`, `check_ins`, `scan_refusals`). Its calls count in the signed-in per-address budget but may fill only `scanResultPerAddress` (1,200 a minute) of it, so phones at the door cannot refuse the desk's calls (`middleware/rate-limit.ts`). Service: `services/bookings/scan-result.ts` |
| GET | `/bookings/:id` | Detail incl. `qr_token` + `code`. The app draws the QR from the token itself; there is no server-rendered QR image (#192). Also `cancel_preview: { late, credit_back, credits, unlimited } \| null` (#318): what `DELETE /bookings/:id` would do now — the same evaluation and settlement, without writing. `null` when the member could not cancel it now (not confirmed, attended, or the class has started). `package_ended: true` is added, here and on the DELETE's answer, when the credit goes back to a package that has ended (the studio moved the class past its end) and so can't be used; the emails and `outcome_line` say it too. Service: `services/bookings/cancel-preview.ts` |
| POST | `/bookings/class` | `{ class_id, client_package_id? }`, strict — see §4a class booking flow. `client_package_id` is the package the member picked on the Book sheet; absent, the **Default payer** pays (be/docs/adr/0010). A picked package that is not one of the member's live class packages is `404 client_package_not_found`; one that is Ineligible is refused with its own reason. `use_credits` is gone: a body still carrying it (or any other unknown key) is `400`. `201 { booking_id, qr_token, code, paid_with: { client_package_id, name, kind } }`. A member already booked into a class, private session or workshop day that overlaps this class is refused `409 time_clash { client_id, client_name, clash: { booking_id, kind, title, starts_at, ends_at, location_name } }`, nothing debited — one body, one class at a time; back-to-back is allowed (`class-booking-lifecycle.md` §3.6). The same refusal meets a waitlist join, and a workshop checkout (`POST /checkout/workshop`) whose tier covers an overlapping day, before any payment. A member under a **Booking ban** is refused `409 booking_banned { banned_until }` here, on a waitlist join, on `POST /pt-sessions/request` and on a workshop checkout. |
| POST | `/bookings/workshop` | `{ workshop_id, workshop_tier_id }` — initiates Stripe checkout; see §4b |
| DELETE | `/bookings/:id` | Self-cancel — see §4c |

### `waitlist.ts` (class waitlist, `spec-waitlist.md` §4, §6)
| Method | Path | Effect |
|---|---|---|
| GET | `/waitlist` | The member's live places in line, soonest class first: `{ entries: [{ id, class_id, name, instructor, location, starts_at, ends_at, joined_at, position }] }`. An entry on a class that has started is not listed. |
| POST | `/waitlist/classes/:classId` | Join a full class's line → `201 { entry_id, position }`. No credit is debited and no package activated; the package is chosen again at promotion. Refusals, in this order, under the class row lock: `409 waitlist_disabled` (studio flag off) · `404 class_not_found` · `409 waitlist_closed { window_hours }` (the class starts within the Cancellation Window) · `409 already_booked` · `409 already_waitlisted` · `409 class_not_full` (a seat is free — book it) · `409 waitlist_full` · `409` with the booking's package-selection reason (`insufficient_credits`, `location_not_covered`, `plan_expires_before_class`, `package_refund_in_progress`). |
| DELETE | `/waitlist/:entryId` | Leave the line → `204`, entry `withdrawn`. Not a cancellation: no `cancellations` row, no inbox item, nothing against the cap. `404 waitlist_entry_not_found` for an entry that is not the member's, not waiting, or on a class that has started. |

**Promotion** is not a route: `cancelBooking` runs it (§4c step 10). Booking a class by hand while waiting on it (`POST /bookings/class`) closes the member's entry as `withdrawn`.

### `approvals.ts` (the member's "approved" celebration, `fe-client-features.md` §11.2)
| Method | Path | Effect |
|---|---|---|
| GET | `/approvals` | The member's PT and Corporate Requests the studio has scheduled and the member has yet to see, soonest session first: `{ approvals: [{ kind: 'pt'\|'corporate', id, title, session_type: '1on1'\|'2on1'\|null, starts_at, ends_at, location_name, location_address, location_gmaps_url, instructor_name, approved_at }] }`. `id` is the request's. Only the requester's own (not a 2on1 partner's; a manual session is never listed), and only while its session is active and has not started. `title` is the PT request's class type (else "Private session") or the corporate package's name; an off-site corporate session's `location_name` is its venue text, with no address or map link. Read by the app on every page and every minute while visible. |
| POST | `/approvals/:kind/:id/seen` | The member has seen it: clears `approval_unseen` on the request → `204`. Idempotent; a request that is not the caller's is left unchanged (still `204`). `400` for a `kind` other than `pt` / `corporate` or a non-uuid `id`. While an admin impersonates the member it clears nothing. |

`approval_unseen` (migration 0098, on `pt_requests` and `corporate_requests`) is set by `schedulePtRequest` / `scheduleCorporateRequest` and defaults false, so rows that existed before it, and archives taken before it, never celebrate.

### `pt-sessions.ts` (verification gate applies)

Per `admin-restructure.md` §9 and `fe-client-features.md` §5.2, the client-facing entity is the **PT Request**. The route file is named `pt-sessions.ts` because requests and their scheduled sessions are paired 1:1 and the FE renders them together; the URL space is `/me/pt-sessions/*`.

| Method | Path | Effect |
|---|---|---|
| GET | `/pt-sessions` | List PT requests the caller is on — either as the requester **or** as the 2on1 partner (`co_client_id`), any status. Each row carries `role: 'requester'\|'partner'` and `host_name` (the requester's name, for partner cards); the linked `pt_sessions` row when `status='scheduled'` (final date/time/location/room/instructor + the **caller's own** booking/qr/code) so the FE renders one card per request without a follow-up call. `can_cancel` says whether cancelling it is the caller's to do, the PT window aside: their own live request, or on a manual session either member's own seat. A partner's row on a member's request is read-only (enforced in `cancel.ts`), and an app that predates `can_cancel` goes by `role`. `message` is the requester's alone: null for anyone else. A member who held a seat on a manual session and left it — or was removed — still gets that request, as `role: 'requester'` and `status: 'cancelled_after_scheduled'` with their own booking, though the request now names whoever is still booked (#351). A cancelled or expired row says how it ended (#351): `refund_outcome` (`session_returned` / `forfeited` / `n_a`; `n_a` to a partner, who paid nothing), `cancelled_at`, `cancelled_by: 'member' \| 'studio' \| 'host' \| null` and `expired`. Unscheduled, these come from the request: a staff cancel records its staff member (`studio`); one resolved by nobody once `expires_at` had passed `expired: true`, `cancelled_by: null`; otherwise the requester withdrew it (`member`, or `host` to the partner). Scheduled, they come from the `cancellations` row on the caller's own booking, else the requester's, read through `cancellation-summary.ts` — `source='client'` is the member who cancelled (`member` when that is the caller, `host` to a partner), anything else `studio`. Unscheduled, who comes from the request's `cancel_source` (a Complimentary Package's Remove is `system`: the studio's, not the member's); before it was recorded, from its resolver. Each also carries the summary's `who_line` and `outcome_line`, worded for the member from the session(s) the booking spent ("Request cancelled · session returned", "Cancelled by the host"). All null / false while the request is live. Service: `listClientPtRequests` in `services/pt-sessions/list.ts`. |
| GET | `/pt-sessions/:id` | Detail |
| GET | `/pt-sessions/partner-lookup?email=<email>` | Exact-match email lookup for 2on1 partner autocomplete. Returns `{ found: false }` OR `{ found: true, client_id, name }`. Used by the request form — leaks nothing beyond presence + display name. |
| POST | `/pt-sessions/request` | Submit. Body: `{ class_type_id?, location_id, session_type: '1on1'\|'2on1', client_package_id, slots: [{ proposed_date, start_time }, ...], message?, partner?: { kind: 'existing', co_client_id } \| { kind: 'new', name, email } }`. `location_id` is the studio the client wants the session at (required; powers the portal's workspace-scoped triage queue). See §4d. **Debits the source package immediately** — 1 session for 1on1, 2 for 2on1. 422 `insufficient_pt_sessions` if balance < required. 422 `partner_required` if 2on1 without `partner`. |
| POST | `/pt-sessions/:id/cancel` | Cancel own request. Branches on current status — `pending` → `cancelled_before_scheduled` + refund; `scheduled` → `cancelled_after_scheduled` (the session returned in time under the Cancellation Cap, kept over it, refused `422 cancellation_window_passed` inside the PT window; cascades through linked `pt_sessions` + bookings, or on a manual session cancels only the caller's seat). Calls into the same `services/pt-sessions/cancel.ts:cancelPtRequest` the admin route uses, with `source='client'`. Idempotent on terminal states. Runs again when Postgres aborts it for a deadlock (for instance against a Refund of the package), as the booking cancel's step list does; a request the Refund already cancelled answers `200` `noop`. |

### `purchases.ts` (verification gate applies)
| Method | Path | Effect |
|---|---|---|
| POST | `/checkout/package` | `{ package_kind: 'class' \| 'pt' \| 'corporate', package_id, promo_code?, location_id? }` — creates Stripe checkout, returns `{ url }`. `location_id` is the Home Location the member picked on the review page: **required** for `class_packages.kind='unlimited'` (400 `unlimited_requires_location`), refused for every other kind (400 `location_only_applies_to_unlimited`). A member may hold any number of Unlimited Plans, homed at any Locations — a second plan, a renewal at another Location, a third live plan are all sold and land Dormant (be/docs/adr/0010 retired `unlimited_renewal_location_mismatch` and `unlimited_limit_reached`). The same rules run again in the grant; running them here is what stops a member being charged for a purchase the webhook would refuse. It rides the intent metadata as `location_id` so the webhook can freeze it onto `client_packages`. **Server resolves the best-price-wins promotion and the intent amount is derived from `effective_price_sgd`** — client-supplied price is never trusted. For `class_packages.kind='trial'`: pre-check per Entity (the trial's own): 409 `trial_already_used` if the client ever held a trial in that Entity, 409 `trial_not_eligible` if they ever held any package of it. `GET /me/class-packages` carries `entitlements.trial_by_entity: { [entity_id]: { trial_used, trial_eligible } }` for each live Entity, beside the studio-wide `trial_used` / `trial_eligible`. The intent metadata carries `applied_promotion_id` so the webhook can freeze it onto `client_packages`. **`package_kind='corporate'`** is paid by card or PayNow at the package's `price_sgd`, with no Promotion and no Promo Code: its body is `{ package_kind, package_id, save_card?, payment_method? }` and nothing else — a `promo_code`, `part_payment_sgd`, `location_id`, `instructor_id` or `cross_location_add_on` is a 400, never ignored. `404 corporate_package_not_found` for another studio's or a deleted package, `400 corporate_package_not_active` for an archived one. The session is cards only and returns to `/account/bookings?type=corporate&submitted=corporate&package_id=…&session_id=…`. On success the webhook records a `stripe_payments` row (kind `corporate_package`) and auto-creates ONE pending `corporate_requests` row — it does **not** insert a `client_packages` row (no credits; the request is the entitlement). A package priced at zero makes the request at once and answers `201 { outcome: 'granted', corporate_request_id, free: true }`. There is no other way to make a Corporate Request: the free `POST /me/corporate-requests` form was removed (#374). See § Corporate branch. |
| — | `billing_details_id` on checkout | **Bill to** (#401, #402). Every member purchase endpoint takes a required `billing_details_id`, except for a trial: `/checkout/package` (class, PT and corporate, S$0 ones included; optional for a trial, free or paid, group or private, unless `cross_location_add_on` is bought with it, and a trial naming none has a null `bill_to`, its Receipt billing the member by name and email), `/checkout/workshop` (paid and free places), `/checkout/merch` (paid and free) and `/checkout/cross-location` (not its `/quote`). It is one of the member's own Billing details, resolved before anything is opened or claimed, its name and address copied onto the Purchase (`purchases.bill_to`) and from there onto the Receipt, which shows it under "Bill to" with the member's email. Another member's set, or one that does not exist, is 404 `billing_details_not_found`, nothing opened. Resuming an Open Purchase (`/purchases/:id/resume`) takes none: it keeps the Bill to the Purchase was opened with. Absent on anything else, the request is 400 `billing_details_required` (with a sentence in `message`), before anything is opened, claimed or granted, so an older app cannot open a Purchase that bills no one (#402). A free sale settled on the spot copies it as a paid one does, so its S$0.00 Receipt shows Bill to too. |
| POST | `/checkout/cross-location/quote` | `{ client_package_id }` — prices the **Cross-Location Add-On** against a plan the member already holds (§5). Returns `{ client_package_id, months, rate_sgd, price_sgd }`: months is the plan's whole months remaining with part months rounded up, or its full stored Duration while Dormant, and the rate is read from Global Policy at this moment. 400 `cross_location_requires_unlimited`, 400 `cross_location_plan_not_live`, 409 `cross_location_already_added` — one Add-On per plan, never two. 400 `cross_location_nothing_to_charge` with a sentence when the studio has no other open Location for it to cover; buying it with a new plan is refused the same way. |
| POST | `/checkout/cross-location` | `{ client_package_id }` — the same refusals, then its own Stripe session carrying `kind='cross_location_add_on'` and `client_package_id` in the metadata; the webhook fills `client_packages.cross_location_paid_sgd` on the named plan. Bought **with** a plan instead, it rides `/checkout/package` as `cross_location_add_on: true` — one session, two line items, `amount_sgd` (plan) plus `cross_location_sgd` (Add-On) equalling the charge. A Promo Code discounts the plan line only: the Add-On is a Global Policy rate, not a product. |
| POST | `/checkout/workshop` | `{ workshop_id, workshop_tier_id }` — same. Server resolves the workshop's best-price-wins promotion plus tier-level early-bird (early_bird wins over regular, then promotion further reduces if applicable — see §4b for the ordering). Free workshops (effective_price = 0) **bypass Stripe entirely** and route through `/workshops/:id/register` semantics inline. |
| POST | `/workshops/:id/register` | `{ workshop_tier_id }` — explicit free-workshop registration endpoint. Returns 409 if the resolved effective price is non-zero (client must use `/checkout/workshop`). Inserts a `bookings` row with `kind='workshop'`, `state='confirmed'`, `purchase_id=NULL` directly. Convenience: idempotent on `(client_id, workshop_tier_id)` — re-call returns the existing booking instead of erroring. |
| POST | `/checkout/merch` | `{ merch_id }` — one item, no Promo Code and no review page: creates a Stripe checkout and returns `{ url }`. 404 `merch_not_found`, 400 `merch_not_available` (archived). A merch item priced at 0 bypasses Stripe and returns `{ outcome: 'granted', order_id, free: true }` with the order already written. The intent metadata carries `kind='merch'`, `merch_id`, `merch_title` and `amount_sgd`; the webhook records a `stripe_payments` row (kind `merch`) plus one `merch_orders` row, idempotent on the payment intent. Nothing is granted and nothing is booked — merch is handed over physically at the studio, which is what the fe-client notice says. |
| GET | `/merch-orders` | This client's merch purchase history, newest first. Shape: `{ orders: [{ id, merch_id, title, amount_sgd, purchased_at, refunded, gift }] }`. `refunded` is true once the sale's money went back, or a gift was taken back: nothing is left to collect. `gift` is true on one the studio gave free (`be/CONTEXT.md` § Gift). `title` and `amount_sgd` are frozen at purchase and `merch_id` goes null if the catalogue row is deleted, so history reads as what was actually bought. |
| — | `payment_method` on checkout | `'card'` (the default when absent) or `'paynow'`, on every `/checkout/*` purchase. A card answers `{ url }`, a Stripe session that takes cards only and hides Link (Stripe's wallet, which asks an enrolled email for a code first); the card's bank may still ask for 3-D Secure. PayNow opens the Purchase and a **PayNow Payment** (be/docs/adr/0016) and answers `{ outcome: 'paynow', paynow_payment_id }`; it needs no Payment Account. `409 paynow_not_available` when the studio does not offer it, `400 paynow_card_only` with `part_payment_sgd`. `GET /checkout/options` says `paynow.enabled`, and the public `/online-payments` says `paynow` beside `online_payments` (cards). |
| GET | `/paynow` | `{ payments: [{ id, kind, item_name, amount_sgd, status, submitted_at, reject_reason, replaced, created_at }] }`: submitted ones, unpaid ones from the last day, and ones marked not received in the last 14 days. `replaced` is true on a payment a newer checkout with the same Promo Code cancelled, rather than the member. |
| GET | `/paynow/:id` | One payment, with `qr_url` while it is `awaiting` and `whatsapp: { number, message }`, the message filled in from the studio's own template. `404 paynow_payment_not_found` for anyone else's. |
| POST | `/paynow/:id/submit` | "I've made the payment": `awaiting` → `submitted`, and nothing else. No grant and no payment row. A repeat is harmless; `409 paynow_payment_not_pending` once it was cancelled or marked not received. Never refused over a Promo Code: the member submits after the money has left, so it is accepted even when the capped code it was priced with ran out after its 31-minute hold lapsed, and the code may then go one over its cap. |
| POST | `/paynow/:id/cancel` | The member cancels a payment staff have not decided: `awaiting` or `submitted` → `cancelled`. Frees a held Promo Code and leaves the member's list and staff's. Staff can still confirm one that was submitted, if the money turns up; one never submitted never reaches them. A repeat is harmless; `409 paynow_payment_not_pending` once staff have decided. |

### `receipts.ts` (#384)
The member's own **Receipts**: the studio's record of each completed Purchase, read exactly as it was issued (backend-architecture § `receipts`). Replaces the `invoices` stub, which answered 501.

| Method | Path | Effect |
|---|---|---|
| GET | `/receipts` | This member's Receipts at this studio, newest first. Query: `?from=YYYY-MM-DD&to=YYYY-MM-DD` (studio days, both inclusive, either optional; anything else is a 400), `?page` (default 1), `?page_size` (default 20, max 100). Shape: `{ receipts: [{ id, number, item, issued_at, total_sgd, status }], total, page, page_size }`. `number` is the display number as issued (`R-000123`); `item` is what it was for in one phrase (the first line, `+ n more` for the rest); `status` is `issued`, or `refunded` from the moment a Refund of its whole Purchase lands (#392: every payment back; the figures never change, and `/receipts/:id`'s `refunded_at` is that moment). |
| GET | `/receipts/:id` | One Receipt, whole: `{ id, number, kind, issued_at, status, refunded_at, seller: { name, business_name, registration_number, address, footer }, buyer: { name, email }, lines: [{ description, quantity, list_price_sgd, discount_sgd, discounts: [{ source, label, amount_sgd }], amount_sgd }], subtotal_sgd, discount_sgd, total_sgd, payments: [{ method, card_brand, card_last4, wallet, amount_sgd, paid_at }], html }`. Every value is the snapshot taken at issue, so a renamed package or a member's new name does not change it. `html` is the Receipt drawn as a page of its own (`services/receipts/html.ts:receiptHtmlPage`), the same markup the confirmation email carries and the PDF lays out, with the studio's display name and logo as of now: the app frames it rather than laying the fields out, so the Receipt reads alike everywhere. Every value in it is escaped and it runs no script. Another member's Receipt, another studio's, and an id that names nothing are all `404 receipt_not_found`. |
| GET | `/receipts/:id/pdf` | The same Receipt as a PDF (#386): `200 application/pdf`, `Content-Disposition: attachment; filename="R-000123.pdf"` (the number, exposed to the browser), `Cache-Control: private, no-store`. Rendered on request from the snapshot by the one renderer the admin download and the email attachment share (backend-architecture § `receipts`), never stored, so the same Receipt always gives the same document. Shows the studio's display name and logo as of render (a logo that cannot be fetched leaves the name alone, and never fails the download), the number and date, the member, the lines, discount, total and payments, "No payment: nothing was due" on a S$0.00 Receipt, and **Refunded on {date}** once refunded, with "Powered by ReserveToday" and the page count in every page's footer. The same `404 receipt_not_found` as `/receipts/:id` for anything not the member's own. |

Every kind of Purchase gets its Receipt the moment it is paid in full (#385): a class package (bundle, Unlimited Plan with its Add-On as a second line, trial pass), a PT package, a workshop place, Merch, a standalone Cross-Location Add-On and a corporate package, when the settling payment arrives through the webhook or the confirmation fallback; and every free path (a $0 trial, a fully discounted plan, a free workshop place, free Merch, a $0 corporate package) at once, a S$0.00 Receipt with `payments: []`. A Part Payment has none while the Purchase is Open; the payment that settles it issues one listing every payment. A package staff add is a sale and gets one too, a gift's at S$0.00. A free package with no sale behind it, an Abandoned Purchase and a migrated Purchase never get one. `POST /checkout/sync-session` answers with `receipt: { id, number }` for the session's Purchase once it has one, else `null`, which is how the confirmation page links to it.

`POST /checkout/sync-session` `{ session_id }` records a paid session the webhook has not delivered yet, then answers `{ status, purchase, receipt }` from where the session's Purchase (the one its metadata names, else the one its payment was recorded against) stands now (`services/billing/checkout-outcome.ts`), so a reloaded confirmation page is told the truth about an old payment. `status` is `granted` (the Purchase is paid and delivered; `receipt` as above), `owing` (the payment counted towards a Balance still outstanding; `purchase` is that Open Purchase, as `GET /purchases` lists it), `refunded` (the studio refunded the Purchase), `abandoned` (the Purchase was closed with nothing granted: the payment reached a sale already closed, or the provider had already given it back, and the money goes back to the member) or `pending` (the provider has not marked the session paid, or nothing is owed or granted on its Purchase yet). `purchase` is null unless `owing`, and `receipt` null unless `granted`.

### `referral.ts`
| Method | Path | Effect |
|---|---|---|
| GET | `/referral` | Own referral code (deterministic — derived from `clients.id`, e.g. base32 of first 5 bytes) + conversion stats (count of clients with `referred_by_client_id=me` AND `referral_credit_granted_at NOT NULL`) + total credits earned via `manual_adjustments WHERE reason='referral_conversion' AND client_id=me` |

---

## 4. Client-driven business flows

### 4a. Class booking flow

`POST /me/bookings/class`:

```
services/bookings/book.ts:bookClass({ client_id, class_id, client_package_id? })
  ↓
tx start
1. SELECT class FOR UPDATE (lock for capacity check)
   - lifecycle='active', starts_at > now() + 0  (no past bookings)
2. SELECT bookings count WHERE class_id=X AND state='confirmed' → if >= class.capacity: 409 class_full
3. Sweep the member's own expired-but-still-active rows (services/packages/activation.ts),
   then SELECT client_packages FOR UPDATE WHERE client_id=me AND active
   → services/packages/selection.ts:selectPackage (pure; be/docs/adr/0010)
   - CLASSIFY every live class package (bundle + Unlimited + trial; any number may
     be running at once): Eligible, or the first reason it is not —
       package_refund_in_progress staff pressed Refund on its Purchase; read after the
                                  rows are held (be/CONTEXT.md § Refund)
       location_not_covered       an Unlimited Plan that does not Cover the class's
                                  Location (Home Location, or any with the Add-On)
       plan_expires_before_class  running: expires_at < class start;
                                  Dormant: now + duration_months / validity_days
                                  < class start (prospective test)
       insufficient_credits       a credit kind with remaining < credit_cost
   - CHOOSE: client_package_id if sent — not one of the member's live class
     packages → 404 client_package_not_found; Ineligible → 409 with its reason.
     Otherwise the Default payer: the first Eligible package in default order —
     running soonest-ending first, then Dormant with Unlimited before credit
     kinds, each in purchase order. Nothing Eligible → 409 with the reason of the
     first package in default order (none held → insufficient_credits).
4. Insert bookings row: kind='class', class_id, client_package_id, state='confirmed',
   credits_or_sessions_used = (credit_bundle ? credit_cost : NULL),
   refund_outcome='n_a', check_in_state='pending'
5. Generate qr_token + code via services/bookings/qr.ts
6. If credit_bundle: UPDATE client_packages SET credits_or_sessions_remaining -= credit_cost
6b. Activation (§3, ADR 0004): if the chosen package was Dormant, UPDATE client_packages
   SET expires_at = booking moment + duration_months (Unlimited) or + validity_days
   (every other kind). One-way — no cancellation un-stamps it. Other packages of the
   family may be running beside it (ADR 0010); nothing refuses a second.
tx commit
7. 'class_booking_confirmed' email to the member (after commit, best-effort — a failed send is
   logged and the booking stands; NTF-08): { client_name, class_name, date, instructor_name,
   location, qr_url, code, credits_line }. credits_line is one composed sentence
   (services/notifications/booking-email.ts): "This booking used 2 credits from Ten Pack, and
   8 credits remain on it." — or, on an Unlimited Plan, "Booked on your Unlimited Plan, so no
   credits were used."

Returns { booking_id, qr_token, code, paid_with: { client_package_id, name, kind } }
```

### 4b. Workshop booking flow (paid + free paths)

`POST /me/bookings/workshop` initiates **always** through `purchases.ts:POST /checkout/workshop` because workshop purchases go through Stripe (or skip for free).

#### Paid workshop

```
services/billing/create-intent.ts:workshopIntent({ client_id, workshop_id, workshop_tier_id })
  ↓
1. SELECT workshop_tiers FOR UPDATE; JOIN workshop_tier_days → workshop_days
   - workshops.lifecycle='active'; AT LEAST ONE covered workshop_day has starts_at > now()
2. Price resolution (in order):
   a. base = regular_price_sgd
   b. early_bird applies if (early_bird_quota set
        AND count(confirmed bookings on tier) < early_bird_quota
        AND now() < early_bird_cutoff_at): base = early_bird_price_sgd
   c. promotion = services/promotions/resolve.ts:bestPriceFor('workshop', workshop_id)
      — applies on top of base, best-price-wins; deterministic tie-break on lowest sort_id
   d. effective_price = min(base, promotion_effective_price) if promotion exists else base
3. If effective_price = 0: skip Stripe, jump to free-path below
4. Capacity check — derived tier capacity = min(day.capacity_online for day in tier.day_ids).
   tier_seats_left = capacity - count(confirmed bookings on tier).
   If tier_seats_left <= 0: 409 tier_full
   (Also rejects if any single covered day is already at capacity_online via the per-day join —
    tier capacity is min(), but a same-day overlap with another tier could still saturate.)
5. Stripe.paymentIntents.create({
     amount: effective_price * 100,
     currency: 'sgd',
     metadata: { kind: 'workshop', client_id, workshop_id, workshop_tier_id,
                 applied_promotion_id: promotion?.id ?? null,
                 list_price_sgd }
     — the tier's regular price as checkout showed it, frozen here because the tier is admin-editable.
     The Purchase keeps the same metadata, and the webhook books from the Purchase's copy.
   })
6. Insert stripe_payments row: status='pending', kind='workshop', client_id, payment_intent_id
   (booking_id stays null until success — created in webhook)
7. Return { client_secret, effective_price_sgd, applied_promotion }
```

The webhook (on `payment_intent.succeeded`) inserts the `bookings` row with `applied_promotion_id` copied from the intent metadata — freezing the promotion onto the booking so retroactive promotion edits don't rewrite history.

The webhook (`services/billing/webhook-handler.ts` on `payment_intent.succeeded`):

```
tx start
1. SELECT stripe_payments WHERE payment_intent_id=X FOR UPDATE
   - If status='succeeded': webhook is a retry, no-op (idempotent)
2. Insert bookings row: kind='workshop', workshop_id, workshop_tier_id, state='confirmed',
   client_package_id=NULL, refund_outcome='n_a', check_in_state='pending',
   purchase_id=P            — the sale; a Refund routes on it, not on the intent (#92),
   list_price_sgd = purchase.metadata.list_price_sgd — the List Price checkout showed, whether the sale
   was paid in one go or across a Part Payment, and whatever an Admin did to the tier since.
   (A Purchase from before checkout recorded one carries none, and is booked at the tier's price as it
   stands, with an info log line. A List Price that is present but not an amount of dollars to the cent
   is corrupt: the delivery fails and books nothing, so the provider redelivers it, and an error line
   names the Purchase. The tier must still exist: a payment landing on a removed tier is given back, WSP-27.)
3. Generate qr_token + code
4. Update stripe_payments: status='succeeded', receipt_url = paymentIntent.charges.data[0].receipt_url (the provider's, kept as evidence)
5. issueReceipt; enqueueEmail('workshop_purchase_confirmed', client.email, { workshop_name, date, booking_url, code, amount_paid, receipt_url }) — the member's Receipt, from the delivery that issued it (§13)
6. If client.referred_by_client_id IS NOT NULL AND client.referral_credit_granted_at IS NULL:
   call services/referrals.ts:onRefereeFirstPayment(client_id) — see spine §6 (referral conversion)
tx commit
```

#### Free workshop

When `effective_price = 0`, we skip Stripe entirely:

```
tx start
1. Capacity check (same as above)
2. Insert bookings row: kind='workshop', workshop_id, workshop_tier_id, state='confirmed',
   purchase_id=NULL, refund_outcome='n_a', check_in_state='pending'
3. Generate qr_token + code
4. enqueueEmail('workshop_purchase_confirmed', { ..., amount_paid='S$0.00', receipt_url=<the member's S$0.00 Receipt> })
tx commit
```

Free workshops do not insert a `stripe_payments` row. Since #383 the place opens a settled Purchase (`openSettledPurchase`), which issues its S$0.00 Receipt; the confirmation carries it (§13, #387).

### 4c. Self-cancellation flow

`DELETE /me/bookings/:id` (also reused for `DELETE /me/pt-sessions/:id` post-confirm):

```
services/bookings/cancel.ts:cancel({ booking_id, source: 'client' })
  ↓
tx start
0. Lock what the booking is for, before the booking, as every writer of its seats does (#439):
   kind='class': the class FOR UPDATE; kind='pt': the session's pt_request, then the pt_session
1. SELECT booking FOR UPDATE WHERE id=X AND client_id=me AND state='confirmed'
   a booking with source='classpass' → 409 classpass_booking_cancel_on_classpass
   (the member cancels it on ClassPass, whose email cancels it here; staff still can)
2. session = the class or pt_session locked in 0
3. evaluation = services/policy/evaluate-cancellation({
     clientId: me, kind: booking.kind,
     sessionStartsAt: session.starts_at,
     now(), classMoved: booking.class_moved_at is set
   })
   → { refund: 'full' | 'forfeit', reason, wasWithinWindow, wasWithinCap }
   - kind='class' AND now() >= starts_at: 422 class_started (the evaluation throws it)
   - kind='pt' AND inside the PT window (or started): 422 cancellation_window_passed { window_hours }
   A class cancel inside its window is NOT refused: it is a Late cancel (#318) —
   refund='forfeit', wasWithinWindow=false. In time, refund='full' while under the
   cap, or always when cancel_cap_enabled is false. With classMoved, refund='full'
   whatever the window and the cap say (reason='class_moved').
3b. kind='class' AND booking.seat='online' AND the class would promote (step 10): lock the head
   of the line's time, then the booking's package and every package of the head's, in id order,
   before any package is written — so two cancels that each promote the other take turns (#439).
   Only the head: a member further back is locked if step 10 reaches them, as on any booking
4. Settle (services/bookings/refund-outcome.ts:settleCancel — the preview's settlement too):
   - refund='full', something spent, a package to return it to: credits_or_sessions_used
     go back; refund_outcome='credit_returned' | 'session_returned'
   - nothing spent (Unlimited) on a refund='full' or a late cancel: refund_outcome='n_a'
   - otherwise: refund_outcome='forfeited'
   - kind='workshop': self-cancel of workshop NOT allowed in v1 (only admin can cancel a workshop and trigger refund). Return 400 workshop_cancel_unsupported.
6. UPDATE booking: state='cancelled', cancelled_at, refund_outcome
7. INSERT cancellations: source='client', was_within_window, was_within_cap, refund_fired (boolean per outcome), kind
9. (no email inside the transaction — see 12)
10. kind='class' AND booking.seat='online': services/waitlist/promote.ts:promoteFromWaitlist(tx, class_id, now)
    — outside the Cancellation Window only; fills free online seats from the line in (joined_at, id)
    order through the same booking path as POST /bookings/class; a member whose package cannot pay
    stays `waiting`. A buffer or overbook seat promotes nobody.
tx commit
   Postgres aborting 0-10 for a deadlock (40P01) or a serialization failure (40001) runs them again
   from 0, up to four attempts (db/index.ts:retryingTransaction): an Admin act that holds this
   booking's package can reach the same head further on (#439). An aborted attempt sends nothing.
11. 'class_waitlist_promoted' email to each promoted member (after commit, best-effort)
12. refund fired (an in-time cancel that returned what the booking used): 'class_cancelled_credit_returned'
    (class) or 'pt_cancelled_session_returned' (private session) to the member, after commit and
    best-effort, with a composed refund_line ("2 credits have been returned to your package.") — NTF-09.
    A cancel that kept what the booking spent (a late or over-cap one) sends
    'class_cancelled_forfeited' / 'pt_cancelled_forfeited' instead, with a `reason_line` from
    `policy/evaluate-cancellation.ts:forfeitLine` naming the window, the cap or both — NTF-52, NTF-53.
    One that spent nothing (an Unlimited Plan) has nothing to keep and sends neither.
```

`POST /pt-sessions/:id/cancel` emails `pt_request_cancelled` to the requester (and to a 2-on-1 partner whose seat went with it) after commit — the same email before and after scheduling, its `refund_line` present only when sessions came back (NTF-11). Leaving a manual session in time sends `pt_cancelled_session_returned`, or `pt_cancelled_forfeited` when the cap kept the session (NTF-53). A scheduled member request cancelled by its own member past the cap sends the requester `pt_cancelled_forfeited` instead, naming the cap, and not also `pt_request_cancelled`; a 2-on-1 partner, who kept nothing, still gets `pt_request_cancelled` (NTF-60).

Every cancel of a class booking goes through this service — admin single-cancel, and the Refund and complimentary-removal unwinds (`packageVoided`) — so each promotes the same way. Those two unwinds lock every PT request, session, class and booking they will cancel, each kind in id order, before the package (be-portal §3b), so a member's cancel of one of those bookings at the same moment waits at its class or request, or the unwind waits for it (RFD-24, PKG-42).

**Where a cancel shows.** Whatever its kind, the member reads a cancellation on My bookings' Cancelled tab the moment it is made, with when, who and the outcome (fe-client-features §8.1): a class from `GET /me/bookings/cancelled` (#349); a PT request or seat, a workshop place and a corporate request from `GET /me/pt-sessions`, `/me/workshop-bookings` and `/me/corporate-requests`, each carrying `cancelled_at` and its outcome (#351). None of them is on Past.

The cap evaluation (step 3) is the load-bearing call. It reads `cancellations WHERE client_id=me AND source='client' AND cancelled_at >= now() - cycle_days` and counts — late cancels included, since every member cancel writes its row, but not a cancel of a booking whose class the studio moved (`bookings.class_moved_at` set). With `global_policy.cancel_cap_enabled` false every cancel is within the cap; the rows are still written, so switching it back on counts the ones already in the cycle. The admin path (`be-portal.md` §3b) bypasses this — admins always get full refund and admin cancellations are excluded from cap by the `source='admin'` filter.

### 4d. PT Request submission

`POST /me/pt-sessions/request`:

```
services/pt-sessions/request.ts:submitPtRequest({
  client_id, class_type_id?, location_id, session_type, client_package_id,
  // class_type_id: the preferred class type; null/omitted = "any"
  slots: [{ proposed_date, start_time }, ...],             // 1..N; start on :00 or :30 in the app
                                                           // (end_time still accepted from older apps)
  message?,
  partner?: { kind: 'existing', co_client_id }            // 2on1, partner is a member
           | { kind: 'new', name, email }                  // 2on1, partner is not yet a member
})
  ↓
tx start
1. Validate class_type_id, when given, exists and is active. Validate location_id exists and is not archived.
   Each must be this studio's own (TEN-12): another studio's id is refused exactly as a missing
   one is, 404 class_type_not_found / location_not_found, and so is an existing partner's
   co_client_id that is not a member here, 404 partner_client_not_found. Nothing is written or
   debited. (A foreign key cannot say this: its reference check skips Row-Level Security.)
   Then the class type must be in the paying package's Entity (be/CONTEXT.md § Entity): 409
   class_type_not_in_entity when both have one and they differ. A request naming no class type, a
   package with no Entity and a class type with no Entity are all accepted. The member app picks the
   class type first and greys PT packages of other Entities in its Pay with list; `/me/packages`
   carries each package's `entity_id` and `/public/class-types` each type's.
2. Validate slots[]: 1..N rows; end_time, where sent, > start_time; each proposed_date in
   [today + min_book_in_advance_days, today + book_in_advance_days] (the studio's calendar
   days on its own clock, `pt_booking_config`, read on the app clock). Sooner is refused 400
   slot_date_too_soon { min_book_in_advance_days }; later, 400 slot_date_too_far
   { book_in_advance_days }. A studio with no config row reads as the seeded
   defaults (DEFAULT_PT_BOOKING_CONFIG: 3 and 7).
   GET /public/pt-booking-config returns both bounds, so the form can state them.
3. Validate session_type:
   '1on1' → partner MUST be omitted.
   '2on1' → partner REQUIRED. If kind='existing', co_client_id MUST be a different active client.
            If kind='new', email MUST NOT match any existing client (otherwise the FE should have
            collapsed to 'existing' via /partner-lookup; reject 422 partner_should_be_existing).
4. Sweep the member's expired-but-active rows, then SELECT client_packages FOR UPDATE
   WHERE id=client_package_id AND client_id=ctx.client_id.
   Required: kind='pt', not expired, session_type matches, credits_or_sessions_remaining >=
   (1 for 1on1, 2 for 2on1) → else 422 insufficient_pt_sessions.
   Every slot must start (its date and start_time, a wall-clock time at the studio) by the package's expires_at,
   or, on a Dormant package, by the expiry it would get if staff scheduled the request now
   (now + validity_days); a slot starting at that instant is accepted (#444)
   → else 409 package_expires_before_session { expires_at, message }, nothing debited.
   A Dormant pick is accepted whether or not another PT package is running (ADR 0010:
   any number of PT packages may run at once; pt_package_not_current is retired), and
   it STAYS Dormant: the request debits it but starts no clock. Staff scheduling the
   session Activates it — expires_at = scheduling moment + validity_days — and
   cancelling that session in time returns it to Dormant (be/docs/adr/0011).
5. DEBIT the package: credits_or_sessions_remaining -= (1 for 1on1, 2 for 2on1).
   The debit is recorded against pt_requests.id via the manual_adjustments shape with
   reason='pt_request_submit' so cancellation can reverse it precisely.
   A package being refunded is refused here → 409 package_refund_in_progress, nothing written.
6. Insert pt_requests row: status='pending', class_type_id, location_id, session_type,
   co_client_id | co_client_name + co_client_email (depending on partner.kind),
   message, expires_at = now() + pt_request_ttl (see spine §5), or the package's own
   expires_at if that comes first (a Dormant package has none).
7. Insert pt_request_slots rows for each entry in slots[].
8. After commit: 'pt_request_submitted' to the requester alone (a switchable email; NTF-55,
   NTF-56), best-effort. A request names no instructor, so its `instructor_name` reads "the
   studio", and `starts_at` is every time the member proposed ("Thu, 8 Oct 2026, 9:00 am or …"),
   as typed. A 2-on-1 partner is not mailed: they have not been asked and may have no account.
9. (Not built.) A heads-up email to the studio's inbox, so the WhatsApp follow-up can start
   without polling /admin/pt-requests. Admins read the queue.
tx commit
```

The request becomes a `pt_sessions` row only when admin (or instructor) schedules it via `be-portal.md` §3c. **No back-and-forth in app**: all date/time negotiation, partner clarification, and instructor matching happens on WhatsApp out-of-band; the admin records the final outcome by scheduling or cancelling.

Pending requests past `expires_at` are swept by the `pt-request-expiry` cron (every 5 min) — it routes through the same `services/pt-sessions/cancel.ts:cancelPtRequest` `'pending'` branch with `source='system'`, refunding the debit.

Admin sees pending requests on `/admin/pt-requests`.

### 4e. Package purchase flow

The dead `/checkout` page is live: every paid purchase — class/PT package, workshop tier, standalone Cross-Location Add-On — routes through the review step (`fe-client-features.md` §7) before Stripe. Routes live in `routes/client/purchases.ts`.

`POST /me/checkout/validate-promo` — `{ code, package_kind + package_id | workshop_id + workshop_tier_id }`. A **preview, not a claim**: the code's place is claimed when checkout actually starts, not here. `services/packages/promo-redemption.ts:previewPromoCode()` normalises the code (trim, upper-case), matches it against the named product (the product travels with the code because the endpoint can't answer the scope case otherwise), and returns `{ valid: true, promo_code_id, discount_sgd, effective_price_sgd }` or `{ valid: false, reason }` — always `200`, never a thrown error, with the same one of six reasons checkout itself refuses on (`promo-codes.ts`: expired, cap reached, already redeemed, out of scope, `below_minimum` when the code would leave the product at S$0.01 to S$0.49, unknown-or-archived — the last two share one message on purpose).

`POST /me/checkout/package` — `{ package_kind, package_id, promo_code?, location_id?, instructor_id?, cross_location_add_on? }`:

```
services/packages/purchase.ts
  ↓
1. Load class_packages or pt_packages, validate status='active'
2. Eligibility gates (mirror /me/packages/eligibility):
   - class_packages.kind='trial' → reject 409 trial_already_used if the client ever held a trial in the
     trial's Entity (active OR expired), and 409 trial_not_eligible if they ever held any package of it
     (`assertTrialEligible`, before any charge). Held packages with no catalogue source count against
     every Entity. `grantPackage` repeats the first rule for every path that grants a trial, under the
     client's `clients` row lock (`FOR NO KEY UPDATE`), because no unique index backs it any more.
   - class_packages.kind='unlimited' → assertPurchasableLocation(): location_id is REQUIRED
     (409 unlimited_requires_location). Nothing else: a member may hold any number of plans,
     homed at any Locations, running or Dormant (be/docs/adr/0010 retired
     unlimited_limit_reached and unlimited_renewal_location_mismatch, and supersedes
     `spec-pre-launch-batch.md` §6)
   - pt_packages.instructor_bound=true → resolveBoundInstructor(): instructor_id is REQUIRED
     (400 pt_bound_requires_instructor) and must be an active instructor of this Tenant
     (400 instructor_not_active). On an unbound PT package, and on every class package,
     an instructor_id is refused rather than ignored (400 instructor_only_applies_to_bound_pt).
     `instructorForPurchase()` is the pure rule and `resolveBoundInstructor()` the one place it
     meets the roster; the grant calls the same function for the id it stores, so this run is
     purely what stops a member paying for a purchase the webhook would refuse.
   (a Credit Bundle and an Unlimited Plan may now be held together — the old mutual-exclusion gate this
    section described is gone, superseded by user story 25's "spend a credit outside my plan's coverage
    instead of being blocked"; PT is independent of all three)
3. Promotion resolution — unchanged: services/promotions/resolve.ts:bestPriceFor(...), best-price-wins.
4. Promo Code: if promo_code is present, holdPromoCode() locks the code row, counts used slots
   (`status='consumed' OR held_until > now()`), and upserts a `held` redemption row
   (`held_until = now() + 30min` when the code is capped — otherwise the standard 24h session applies).
   A bad code refuses the whole checkout with 400 promo_code_invalid — never a silent full-price charge.
   effective_price = promotion price, minus the code's discount, floored at zero.
5. Cross-Location Add-On, if cross_location_add_on=true: priceCrossLocationForNewPlan() prices at the plan's
   full stored Duration × the Global Policy rate (a Dormant plan has no partial month to round). Carried as
   its own metadata field and its own money — never inside the plan's price, never discounted by the code.
6. If effective_price = 0 (a $0 trial, or a code/promotion that drives any package to zero):
   skip Stripe, grantPackage() directly (carrying instructor_id, which has no session metadata to ride),
   redemption row (if any) written straight to `consumed`,
   send the purchase confirmation synchronously (§13, below) — the free path this batch added.
7. Stripe.paymentIntents.create({
     amount: (effective_price + cross_location_sgd) * 100,
     currency: 'sgd',
     metadata: { kind: package_kind === 'class' ? 'class_package' : 'pt_package',
                 client_id, package_id, location_id, instructor_id, cross_location_sgd,
                 applied_promotion_id, applied_promo_code_id,
                 credits_or_sessions, validity_days, duration_months, list_price_sgd }
     — the last four are the sale's terms as checkout showed them (`services/packages/sold-terms.ts`),
     frozen here because the catalogue row is admin-editable. The Purchase keeps the same metadata,
     and the webhook grants from the Purchase's copy, so a Part Payment's Balance is granted on them too.
   }, { expires_at: matches the redemption hold when the code is capped, else the standard 24h })
8. Insert stripe_payments: status='pending', kind, client_id, payment_intent_id
9. Return { client_secret, effective_price_sgd, applied_promotion, applied_promo_code }
```

`POST /me/checkout/cross-location/quote` and `POST /me/checkout/cross-location` — the **standalone** Add-On purchase against a plan the member already holds, entered from the account page or a blocked-class nudge (`fe-client-features.md` §7). The quote reads `quoteCrossLocationAddOn()` (months remaining, rounded up, × the Global Policy rate — the remainder sentence renders from this before the arithmetic); the purchase mints its own Stripe session tagged `kind: 'cross_location_add_on'` in metadata rather than reusing the plan's payment-intent column, which the plan's own purchase already owns. Refused with `409 cross_location_already_added` when the target plan already carries one, `400 cross_location_plan_not_live` when it's not the member's own live plan, and `400 cross_location_requires_unlimited` when the target isn't an Unlimited Plan at all.

Webhook on success (`services/billing/webhook-handler.ts`):

```
tx start
1. SELECT stripe_payments FOR UPDATE WHERE payment_intent_id=X
   - If status='succeeded': retry, no-op
2. Insert client_packages: kind matches source package's kind (credit_bundle | unlimited | trial | pt),
   source_class_package_id or source_pt_package_id,
   applied_promotion_id / applied_promo_code_id = intent.metadata (frozen — later edits won't rewrite),
   location_id = intent.metadata.location_id (unlimited only),
   duration_months = purchase.metadata.duration_months, frozen (unlimited only),
   cross_location_paid_sgd = intent.metadata.cross_location_sgd (unlimited only, nullable),
   credits_or_sessions_remaining = purchase.metadata.credits_or_sessions (NULL for unlimited),
   validity_days = purchase.metadata.validity_days, frozen (every kind but unlimited),
   list_price_sgd = purchase.metadata.list_price_sgd
   (A Purchase from before checkout froze these terms carries no credits_or_sessions, validity_days or
    duration_months, and is granted from the catalogue row as it stands, with an info log line. Terms
    that are incomplete or malformed for the package's kind are refused, not granted: the delivery fails
    and grants nothing, so the provider redelivers it, and an error line names the Purchase, the package
    and the key at fault, for a human to repair the record by hand.)
   expires_at = NULL on every kind — every purchase lands Dormant and Activates on the
                first booking it pays for (be/docs/adr/0004), whatever else the member
                holds or has running (be/docs/adr/0010),
   purchased_at = now(),
   amount_paid_sgd = stripe_payments.amount_sgd,
   purchase_id = P
   (Trial unique partial index catches any race — if a concurrent purchase already inserted a trial
    for this client, this INSERT raises 23505 and the webhook handler logs it then no-ops.)

   A standalone Cross-Location Add-On payment (metadata kind='cross_location_add_on') takes a different
   branch: it loads the named plan and writes cross_location_paid_sgd onto the EXISTING row rather than
   inserting a new one. Two concurrent standalone Add-On sessions against the same plan can both reach
   this branch, since the check for "does it already carry one" happens at checkout, before either payment
   lands. The loser bought nothing, so it is given back by itself: its Purchase closes Abandoned and the
   provider is asked for the refund in the same delivery (`returnRefusedSale`), as for a second Trial Pass.
3. Redemption row, if any, flips 'held' → 'consumed' (stamped time + payment intent) — the hold and the
   payment session share an expiry, so a member who has paid can never be told afterwards the code ran out.
4. Update stripe_payments: status='succeeded', client_package_id, receipt_url (payment intent retrieved with
   the latest charge expanded — the completed-session event itself carries no charge object)
5. enqueueEmail — the purchase confirmation (§13, below), fired only when this insert actually created the
   row (`created: boolean` returned by the grant, not a webhook-retry guard — the two payment-intent unique
   indexes are the real lock)
6. Referral conversion check (same as workshop §4b)
tx commit
```

#### Purchase confirmation emails (§13)

Every completed purchase sends, an admin's comp grant deliberately does not:

| Path | Slug | Condition |
|---|---|---|
| Paid class / PT package | branches on granted `kind` → `package_purchase_confirmed` | the delivery that issued the Receipt, after it commits |
| Paid workshop | `workshop_purchase_confirmed` | the delivery that issued the Receipt, after it commits |
| Paid corporate package | `corporate_purchase_confirmed` | the delivery that made the Corporate Request and issued its Receipt, after it commits (§ Corporate branch) |
| $0 trial pass | `trial_pass_purchase_confirmed` | always |
| $0 corporate package | `corporate_purchase_confirmed` | always, from checkout's nothing-to-pay path, at S$0.00 |
| $0 workshop tier | `workshop_purchase_confirmed` | always — this closed a real gap: a free workshop booking produced a QR and a date and no email at all before this batch |
| Paid Merch | `purchase_receipt` | the delivery that issued the Receipt, after it commits (#388) |
| $0 Merch | `purchase_receipt` | always, from checkout's nothing-to-pay path, at S$0.00 (#388) |
| Standalone Cross-Location Add-On | `purchase_receipt` | the delivery that issued the Receipt, after it commits (#388). An Add-On bought with its plan is a line on the plan's Receipt and sends only `package_purchase_confirmed` |
| Admin comp grant | — | **never** — a comp grant is not a purchase, and announcing an admin's action to someone who did not ask is the wrong default |

The slug is decided by the granted package's **kind**, not by which code path granted it — a *priced* trial still goes through Stripe and the webhook, so branching on the path would send it the paid-package copy. `services/notifications/purchase-email.ts:composePurchaseEmail()` builds two whole composed sentences per send (the renderer is substitution-only with no conditionals, so a fragment-shaped variable produces a wrong sentence for some kind):

- `contents_line` — "Unlimited classes" · "10 class credits" · "5 private sessions" · "3 classes" (trial, which counts classes rather than credits — a first-timer has never heard of a credit).
- `validity_line` — **reads `isDormant`, not the package kind.** A Dormant purchase gets "Valid {Duration or validity} from your first class — your package activates when you make your first booking," reading the frozen `duration_months` or `validity_days`; a row that already has an expiry prints "Expires {date}". Since every purchase lands Dormant (be/docs/adr/0004) — whatever else the member holds, since several may run at once (be/docs/adr/0010) — a purchase email is the Dormant sentence in practice. *(This used to read that only an Unlimited Plan bought behind a live plan was Dormant, and one bought with nothing in front carried a real end date; both halves predate ADR 0004.)* This is a deliberate deviation from an earlier reading of the spec that branched on package kind alone; the shipped code branches on `isDormant` because the promise "activates on your first booking" would otherwise be printed on a plan that had already started.

`amount_paid` is on all three purchase templates (package, trial pass, workshop): the confirmation is the member's receipt (#370). It is the figure with its currency, "S$120.00", the form every member-facing amount takes (`shared/money.ts:sgdText`; every studio sells in SGD), read off the sale: the Purchase's `amount_paid_sgd` — the plan plus any Cross-Location Add-On bought with it, after any Promotion or Promo Code — and, on a free purchase that has no Purchase, the package's or workshop place's own `amount_paid_sgd`, so a free one prints "S$0.00". Never the catalogue price.

**Each of the four confirmations carries the purchase's Receipt (#387)**, so one purchase is still one email:

- `receipt_url` is the member's Receipt in their own studio's booking app (`/account/receipts/{id}`), for a paid purchase and a free one alike. It replaces both the provider's receipt link (still stored on `stripe_payments.receipt_url`, as evidence) and the old account-page fallback. It is never empty: only a grant no Receipt was issued for (none on any live path) links the account page, or for a corporate package the member's corporate bookings, with the same neutral anchor text — an escaped empty string in an href is a visible link to nowhere.
- `receipt_number` (`R-000123`) is filled on every send that carries a Receipt, for a studio's own wording. It is in the allow-list of `purchase_receipt`, whose default copy shows it in its details table; the four confirmations' default copy does not show it, so their allow-lists do not list it.
- **The Receipt itself** goes in the email frame under the studio's own body, not in a variable, because the renderer escapes every variable. It is the one Receipt design (`services/receipts/html.ts`), the same markup the member's and the admin's Receipt pages frame: the studio and the number, the amount paid with a PAID or REFUNDED chip and how it was paid ("Paid by Visa •••• 4242 on 9 Oct 2026", or "No payment: nothing was due."), Issued to, Issued on and Paid with, the lines at List Price × quantity with each discount under its line, Subtotal, Discount and Total paid, the studio's note, and "Powered by ReserveToday". A line under it names the attached PDF. The studio's template is unchanged and needs no editing for it to appear.
- **The Receipt's PDF is attached**, named after its number (`R-000123.pdf`), rendered by the same `receiptPdf` as the download.

The email is sent only by the delivery that issued the Receipt (`issueReceipt` answers `issued`), after it commits, so a redelivery, or the confirmation page's fallback racing the webhook, sends nothing more. `services/receipts/email.ts:withReceipt(input, receipt)` adds all four to a templated send; the `purchase_receipt` email (#388) and an admin's resend (#390) send through it too.

**`purchase_receipt` (#388)** is the email for the two sales that grant no package and book no place, so have no confirmation to carry their Receipt: Merch, paid or free, and a standalone Cross-Location Add-On. One template serves both, so its copy says only what was bought (`item_name`: the Receipt's own phrase for it, the item or its first line "+ N more") and what it cost (`amount_paid`, read off the Receipt's total), with `receipt_url` linking the Receipt; the block and PDF come under it as on the four above. It is sent only with a Receipt (`notifications/send-purchase-email.ts:sendPurchaseReceiptEmail`), by the same rule: once, from the delivery that issued the Receipt, after it commits; reported and swallowed on failure, the order, the Add-On and the Receipt standing. Studios created before it got the default wording from migration 0114, which adds the row where a studio has none and touches no existing one.

The helper (`services/notifications/send-purchase-email.ts`) wraps its entire body in try/catch: `sendTemplatedEmail` throws on an unknown slug, and thrown from inside a webhook after the grant already committed, the delivery is lost permanently while the purchase looks fine. Swallowing here is what makes the `issued` flag a safe guard against double-sending on a provider retry: a failed send is reported, and the Purchase, the grant and the Receipt stand.

#### Corporate branch (`package_kind='corporate'`)

Corporate is **paid, no promotions**, and grants no credits. `packageIntent` loads `corporate_packages` (status must be `active`), charges `price_sgd`, and tags the intent metadata `kind='corporate_package'`. The webhook diverges from the class/PT grant above:

```
tx start
1. SELECT stripe_payments FOR UPDATE WHERE payment_intent_id=X — retry no-op if succeeded
2. Insert NO client_packages row (corporate buys grant no credits)
3. Insert corporate_requests: status='pending', client_id, corporate_package_id (from metadata),
   message=NULL  — this pending request is the entitlement; scheduling happens in the portal
4. Update stripe_payments: status='succeeded', kind='corporate_package', receipt_url
tx commit
5. send the corporate_purchase_confirmed email — once, from the delivery that made the request
```

_As built (#374):_ `services/corporate/checkout.ts` (`beginCorporateCheckout`) prices the sale and `services/billing/webhook-handler.ts` has the branch; the request is made by `createCorporateRequest` (`services/corporate/requests.ts`) with no venue and no note. Step 1 is the payment row locked `FOR UPDATE` after its insert, so two deliveries of one intent at once (the webhook and the confirmation fallback `POST /checkout/sync-session`) make one request between them; a redelivery finds the payment `succeeded` and stops. A delivery naming another studio's member is refused (`webhook_tenant_mismatch`), as for every kind. Step 5 (#359, NTF-03) runs after the delivery's transaction commits, so a delivery that rolls back mails no one and its retry sends instead; a redelivery stopped at step 1 sends nothing. `sendCorporatePurchaseEmail` (`services/notifications/send-purchase-email.ts`) fills the studio's `corporate_purchase_confirmed` template with `client_name`, `package_name`, `amount_paid` (the sale's figure in the shared money form, `sgdText`: "S$480.00") and `receipt_url` (the member's Receipt, #387), carries the Receipt block and PDF, and says the studio will be in touch to arrange the date, time and venue. A failed send is reported and swallowed: the request and the payment stand. A package priced at zero (`201 granted`, no webhook) is confirmed from checkout with the same template, `amount_paid` "S$0.00" read off its zero-total Purchase and `receipt_url` its S$0.00 Receipt. Each request names its Purchase (`purchase_id`, migration 0110), so a full Refund of a paid one cancels the request while it is pending (backend-architecture §14). Studios created before the template existed get it from migration 0109.

The client then tracks the request on `/account/corporate` (`fe-client-features.md` §8.8); the studio schedules it via `be-portal.md` §3f.

### 4f. Registration flow

Members sign in with email and password through the Better Auth `client` pool (#173, `docs/adr/0005-member-passwords.md`). The emailed one-time code only proves an address at sign-up. No webhook and no provisioning on first request: the account and the studio's row are written together.

1. fe-client `/register` collects `{ first_name, last_name, email, phone, gender, password }` (password 8–128 characters, confirmed on the page; gender optional to the API, any `client_gender` value, stored on the `clients` row) and asks the pool for a code: `POST /api/v1/auth/client/email-otp/send-verification-otp` `{ email, type: 'sign-in' }`.
2. It sends the code with the details to **`POST /api/v1/public/members/register`** `{ email, otp, first_name, last_name, phone, gender?, password }` (`services/clients/register.ts`):
   - The phone is held to the rule every member phone is (`services/clients/phone.ts`, as at Add customer and the profile edits): trimmed, 1–40 characters, an optional leading `+`, then digits grouped by spaces, hyphens or brackets, 7 to 15 digits in all. Anything else is 400 `phone_required` / `invalid_request` with a `message` the page shows, before the code is checked, so it costs no attempt.
   - 409 `already_member` if this studio already has a `clients` row for the address — sign in instead.
   - The code is checked; a wrong one is 400 `invalid_otp` / `otp_expired` (403 `too_many_attempts`) and writes nothing but the attempt.
   - Then, in one savepoint: this studio's `client_auth_users` row (a member of another studio has a separate login there, untouched — ADR 0006), its password (replacing any — the code just proved the email), the `clients` row with `auth_user_id`, the code spent, and the session — signed in through the pool's own `/sign-in/email`, so it meets the same origin check, rate limits, audit row and Tenant stamp as any sign-in.
   - Answers `{ token }` (also in `set-auth-token`): the member is signed in at this studio.
3. An existing member signs in in two steps:
   - **`POST /api/v1/public/members/sign-in-step`** `{ email }` → `{ next: 'password' }` when the address has a password, else `{ next: 'link_sent' }`. For `link_sent` a set-password link is mailed (nothing to a blocked member, who meets `client_blocked` at sign-in). An address that is no member of this studio is 404 `account_not_found`, and nothing is mailed.
   - With a password: `POST /api/v1/auth/client/sign-in/email` `{ email, password }`. A wrong one is 401 `INVALID_EMAIL_OR_PASSWORD` and a `sign_in_failed` Auth event. A member this studio has blocked is refused, 403 `client_blocked` (the pool's session hook reads `clients.deleted_at` at the resolved Tenant).
4. The link (`password_reset` template, single use, 30 minutes) opens `/api/v1/auth/client/reset-password/:token`, which redirects to the member app's `/set-password?token=`. That GET names no studio, so it looks nothing up: it checks the `callbackURL` is one of our frontends (else 403 `origin_not_allowed`, no redirect) and hands the token over (#230). The token is judged by the POST that follows. That page sends **`POST /api/v1/public/members/set-password`** `{ token, password }` → `{ token }`: the password is set and the member signed in at this studio. 400 `invalid_token` (used or expired) / `password_too_short` / `password_too_long`; 403 `client_blocked`.
5. "Forgot password": **`POST /api/v1/public/members/password-link`** `{ email }` → `{ next: 'link_sent' }`, the same link; 404 `account_not_found` as above. Both ask the pool for the link before looking for the member, so its per-address and per-email link budgets bound how often either can be asked who is a member (the staff email step still answers the same for any address).
6. Change password: `POST /api/v1/auth/client/change-password` `{ currentPassword, newPassword }` (the pool's own). Refused to an impersonated session, 403 `impersonation_forbidden`. It leaves the member's other devices signed in; setting a password through the link signs every device out.

Code requests, link requests and password attempts are limited per address, and per email at each studio (`services/auth/rate-limit.ts`); over budget is 429. A password that is accepted gives the email's attempts back. The pool's `/sign-in/email-otp`, `/email-otp/check-verification-otp` and `/list-sessions` and the email-OTP plugin's own password-reset and email-change endpoints are disabled.

**What a caller nobody has signed in may set off in total** (`services/auth/anonymous-gate.ts`), each over-limit answer a 429:

| Limit | Figure | Why |
|---|---|---|
| Codes to one email at one studio | 10 an hour | room to ask again while an inbox is slow; bounds the guesses at one email to 30 an hour |
| Mail to one inbox, every kind, studio and pool together | 12 an hour from anonymous callers, 20 in all | the difference is kept for a second factor or an admin's invitation |
| Codes from one address / at one studio | 45 / 60 a day | a class of thirty on the studio's wifi, half of them asking twice |
| Accounts made from one address / at one studio | 40 / 60 a day | the same class and its latecomers; counted once the code has checked out |
| Sign-up codes, whole platform | 60 an hour, 70 a day | 60% and 70% of the mail plan's 100 a day |
| Codes and links, whole platform | 70 an hour, 85 a day | links go only to people with an account, so they outlast the codes; the rest of the plan is for mail that is never refused here |

The platform figures are shares of `MAIL_PLAN_PER_DAY`, which must match the plan (`DAILY_QUOTA` in `lib/send-gate.ts`). Reaching the platform's or a studio's limit writes one `anonymous_limit_reached` warning. All counts are in the process's memory, so a restart starts them again. A bot check, if one is added, goes in `admitAnonymous`, which every anonymous code, link and registration passes first.

An admin adding a member (`POST /portal/admin/clients`) writes the same two rows in one transaction, with no password; the member's first sign-in mails them the link, and an admin can send it from the member detail (`POST /portal/admin/clients/:id/send-set-password`). Blocking deletes the member's sessions **at that studio only** and restoring lets them sign in again — a block is one studio's decision, and the same person's login at another studio is another account (ADR 0006), untouched.

### 4h. What one signed-in member may do in a day

Beside the request budgets a minute (`middleware/rate-limit.ts`, `middleware/checkout-rate-limit.ts`). Each is a 429; the last four carry `too_many_requests` and a sentence.

| Limit | Figure | Why |
|---|---|---|
| Payment pages opened, a resumed purchase included | 10 a minute (checkout's budget) | each is a call to the provider |
| Saved cards read or removed | 30 a minute, a budget of their own | the profile and the checkout page read them once a visit |
| Classes booked and cancelled by the member within a day | 20 | more than a fortnight of daily classes rearranged; each pair mails twice. Asked before a booking, never before a cancel, and cancelling earlier bookings counts for nothing (`services/bookings/change-of-mind.ts`) |
| Private sessions asked for and withdrawn within a day | 10 | the same, and each asks staff to arrange one. One staff had already scheduled does not count: the cancellation cap judges that |
| Promo Codes refused | 20 a day | failures only; in the process's memory, for at most 20,000 members, so a restart starts it again (`services/packages/promo-attempts.ts`) |
| PayNow Payments waiting on staff | 5 at once | each keeps its Promo Code's place up to 14 days on the member's word; asked at checkout and at "I've paid", where a refused one stays open to claim later |

A private session request suggests at most 10 times (`400`).

### 4g. Referral conversion (cross-link)

The trigger and idempotency live with the client app because the **referee** is a client. The credited party (referrer) is also a client. The implementation is documented in spine §6 ("Referral conversion crediting") — both webhook-driven flows (workshop purchase, package purchase) call `services/referrals.ts:onRefereeFirstPayment(client_id)` at the end of their commit.

Endpoints exposing the result on the client side:
- `GET /me/referral` — own code + conversion stats (above).
- `GET /api/v1/public/referral/by-code/:code` — resolve at registration (above).

The portal does not expose referral endpoints in v1; admin sees referral chain on the client profile page (`be-portal.md` §2 → `clients.ts:GET /clients/:id`).

---

## 5. What lives in the spine, not here

These belong to `backend-architecture.md` and are referenced from the client flows above without redefinition:

- **DB schema** — every table (clients, bookings, client_packages, etc.) is defined in spine §3.
- **Booking code + QR token generation** — spine §6 (`services/bookings/qr.ts`).
- **Event state computation** — spine §6.
- **Cancellation evaluation algorithm** — spine §6 (`services/policy/evaluate-cancellation.ts`); the client path calls it (see §4c).
- **Stripe Payment Intents + receipt URL population** — spine §4 (External integrations).
- **SMTP transport + template rendering** — spine §4.
- **Referral conversion idempotency mechanic** — spine §6.
- **Background job schedulers** (`credit-expiry` reminders fire to clients, but the schedule lives in the spine).
- **Migrations + seed** — spine §7.

---

## 6. Open client-side questions

1. **Workshop self-cancel.** v1 disallows; only admin can cancel a workshop. If we later want clients to self-cancel a workshop registration with policy-driven Stripe refund, add a path through `services/bookings/cancel.ts` that decides `refund: 'stripe_refund' | 'forfeit'` based on a workshop-specific window.
2. **Half-verified UX.** The verification gate returns `403 verification_required` with `{ missing: { email: bool, phone: bool }}` — fe-client decides which CTA to surface. Confirm fe-client expects this exact shape.
3. **Referral code format.** Currently proposed as base32 of first 5 bytes of `clients.id` — collision-free (uuid is the source) and short enough to type. Confirm with fe-client.
4. **PT session edit.** v1 has no edit on a `status='pending'` PT request — client must cancel + re-request. Adding edit is straightforward (PATCH on pending) but deferred.
