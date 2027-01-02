# Backend

The domain. Every rule in the platform lives here — booking, credits, scheduling, payments, and instructor leave. The two frontends render what this context decides; they never decide anything themselves.

## Language

> Throughout the entries below, **"the studio"** means *the Tenant the request is about* — never
> the platform, and never one particular business. Every figure, catalogue, roster and total is
> a figure for one Tenant; there is no platform-wide view of any of them, because the application
> role cannot read across Tenants at all. No real studio is named here, or anywhere in the repo.

### Tenancy

**Tenant**:
One studio business on the platform, and one row in `tenants`. Creating a Tenant is that insert — never infrastructure — and its subdomains resolve the moment the row exists. Tenant #1 (id `10000000-…-0001`) is a *position*, not a business: migration 0027 backfilled every row that predated tenancy to it, so on any given deployment it is whichever studio that database already held. Which one that is appears nowhere in the code.
_Avoid_: account, org, workspace, customer, client (a Client is a member — see below)

**Domain name**:
The label the platform knows a Tenant by: `tenants.name`, which the super portal's create form and studio list call "Domain name". Internal: members do not see it on any business document, and the studio cannot change it. Not the hostname, which is the Slug.
_Avoid_: studio name (ambiguous), tenant name

**Business name**:
The formal name a studio trades under: `tenant_settings.business_name`, a row the studio owns. The super portal sets it when it creates the studio (the Domain name when the operator leaves it blank), and the studio's admin changes it on its **Business details** page, as the operator can from the super portal's studio list. Never blank, at most 200 characters. It names the studio as seller on every Receipt issued while it stands; a rename reaches only the Receipts issued after it. It is also the charge description on a member's card statement, so the statement and the Receipt name the same business. It replaced the Receipt's separate *Legal name* (migration 0115), which a studio that had one now trades under. Emails do not use it: they use the **Display name**.
_Avoid_: legal name, company name, studio name

**Display name**:
The everyday name a studio is known by: `tenant_settings.display_name`. Its member app and portal show it, and every email the studio sends goes out under it: the From name (on mail to members; mail to the studio's own staff is From **ReserveToday**, the platform whose portal they work in), the studio named in the email's frame, and in its subject and body, where the name is read when the email is sent, so a rename reaches the next email (#400, migration 0120). Set when the studio is created (the Domain name when left blank) and changed beside the Business name on **Business details**. Never blank once saved, at most 200 characters; a studio with none (an old archive) is called by its Domain name.
_Avoid_: brand name, studio name

**Business details**:
What a studio's business documents say about it, set together on one page: its Business name and Display name, registration number, address, a footer note, and the prefix its Receipt numbers carry. Formerly *receipt details*. See `services/tenants/business-details.ts`.
_Avoid_: receipt details, receipt settings

**Slug**:
A Tenant's leftmost DNS label, and the only thing the frontends can read a Tenant from — the API's own hostname never carries one. Validated as a hostname label and checked against the reserved list (`admin`, `api`, `portal`, `www`, `dev`, `staging`, `app`, `mail`, `clerk`, `assets`) at creation, because a Tenant that took the slug `admin` would take over the super portal's hostname. See `services/tenants/slug.ts`.

A platform administrator can **rename** a Slug from the super portal (`services/tenants/rename.ts`); a studio's own admins cannot. The new Slug passes the creation rules and must be neither a Tenant's current Slug nor another Tenant's live **Former slug** — a Tenant's *own* Former slug is free to it, so it can be renamed straight back with no wait. The rename moves `tenants.slug`, records the old one (plus a lasting `tenant.slug_renamed` entry in the studio's `audit_log`, naming the platform administrator), and rewrites stored email template bodies from the old addresses to the new — one transaction. Links built at send time already read the Slug by id. Sessions carry the Tenant id, not the Slug, so they stay valid, but their tokens live on the old host: members and staff sign in once at the new address.
_Avoid_: subdomain, handle, tenant name

**Studio's clock**:
The IANA time zone a Tenant keeps in `tenants.timezone`, picked when the studio is created and not changed after: the one clock every date and time about that studio is read on. A calendar day, a wall-clock time, "today", "N days ahead", a day boundary, a Leave Year, a Receipt's date and every date or time in an email are the studio's, whoever is looking and wherever their device is (`lib/studio-time.ts`, `docs/adr/0009-every-date-is-on-the-studios-clock.md`). Daylight saving is the zone's rules on that date: a day is 23 or 25 hours on a transition day, a wall time in a spring-forward gap lands one hour later, and a wall time that occurs twice at fall-back is its first occurrence. Stored instants keep their moment and stored plain dates keep their day. The server process's own zone is no part of it.
_Avoid_: server time, UTC time, Singapore time, local time

**Former slug**:
A Slug a Tenant was renamed away from, kept in `former_slugs` for 90 days with who renamed it, when, and to what. Inside that window it is a redirect and nothing more: the public tenant-by-slug lookup answers it with the Tenant's *current* Slug and both frontends' proxies send a permanent redirect to the same path and query there; the API's Tenant resolution never accepts it, so nothing authenticated runs on an old host; and no *other* Tenant may be created on it or renamed to it. The Tenant it belongs to may take it back at any time, which deletes the row (the address is current again) and starts a Former slug for the one it leaves. Afterwards it counts for nothing, and the nightly release deletes the row. Platform data like `tenants` — it names its Tenant as `renamed_tenant_id`, so it has no `tenant_id`, no policy, and no place in the studio archive. See `services/tenants/former-slugs.ts`.
_Avoid_: alias, old slug (in code), redirect slug

**Term**:
The stretch of time a Tenant has paid for: `tenants.term_start_date` and `tenants.term_end_date`, calendar dates on the Tenant's own clock (`timezone`). The start defaults to the day the Tenant was provisioned (migration 0072 backfilled existing Tenants from `created_at`); the operator may move it. The operator picks a duration of 3, 6 or 12 months and the end is computed and stored — the duration is not. The end date is the *first day not paid for*. A null end is an open-ended Term, which every Tenant that predates Terms has until the operator sets one. From the end date on, an active Tenant is **effectively suspended** (`effectiveStatus`, `services/tenants/term-dates.ts`) everywhere a status decides anything — the suspension gate and the public slug lookup — and the 15-minute sweep (`suspendEndedTerms`) writes `suspended` onto the row. Reactivating a Tenant whose Term has ended is refused (`tenant_term_ended`) until the Term is extended; extending does not reactivate on its own. See `services/tenants/term.ts`.
_Avoid_: subscription, plan, contract, licence (and *Package*, which is a member's)

**Tenant deletion**:
Removing a Tenant and everything it owns, from the super portal (`services/tenants/delete.ts`). Only from `suspended` (or `archived`) — never `active` (`tenant_not_suspended`) — and only when the operator repeats the Tenant's current Slug (`confirmation_mismatch`). One transaction, as the **Application role** inside the Tenant's own context: first its `audit_log` rows are copied into the **Audit archive**, then every table with a `tenant_id` (found in the catalogue, children first — its `auth_events` rows included), then its own logins in the `staff` and `client` pools (sessions, credentials, second factors and verifications before the users; they are the Tenant's alone since `docs/adr/0006-per-studio-logins.md`), `tenant_settings`, then the `tenants` row, which cascades its Former slugs and its payment credentials. After the commit, its uploads under `t/<tenant id>/`. Not undone by anything; the archive export is the way back. The route's log line is the record of the act itself. Distinct from *suspending* (reversible, retains every row) and from a member's permanent deletion (one person at one Tenant).
_Avoid_: archive (a status, which retains data), purge, remove tenant

**Audit archive**:
The audit trails of deleted Tenants, in `audit_log_archive` (`docs/adr/0008-audit-rows-are-archived-not-deleted.md`). **Tenant deletion** moves a Tenant's `audit_log` rows here in its own transaction, each as it was, with the Tenant named by value (`former_tenant_id`, `former_tenant_slug`, `former_tenant_name`, `former_tenant_deleted_at`) rather than by `tenant_id`, so no studio sweep reaches it. Platform data: readable only outside every Tenant context (the super portal), written only from the deleted Tenant's own context, never edited or deleted. Audit rows are never deleted; a member's permanent deletion anonymises the rows that named them instead (`member-data-retention.md`).
_Avoid_: studio archive (the export file), archived Tenant (a status)

**New from archive**:
Making a Tenant and restoring a studio archive into it in one step, from the super portal's Studios page. The form reads the name, Slug and zone out of the zip's `manifest.json` in the browser (`fe-portal/src/lib/studio-archive.ts`), creates the Tenant with no first admin, then starts an ordinary restore job; the API has no route of its own for it. The zone is always the archive's, and so is the Slug of an archive built outside the platform (`ensureAccounts`), because the import refuses any other. A restore that fails leaves the empty, suspended Tenant, and is tried again from its row. Imports run one at a time across the platform (`services/tenants/import-jobs.ts`): a second waits for the first.
_Avoid_: clone, import studio

**Replace from archive**:
Writing a studio archive over a Tenant that already has rows, from the super portal (#339; `importTenant` with `mode: 'replace'` in `services/tenants/transfer.ts`). The operator repeats the Tenant's current Slug (`confirmation_mismatch`), from any status. One transaction: every studio table is emptied children first, then the archive is written exactly as a **restore** would write it (ids kept when the archive was built for this Tenant, else renumbered). Logins in the `staff` and `client` pools follow the archive's people: each archive `clients` / `staff_users` row is linked to the login the Tenant already has for its email, so that person's password, second factor and open sessions carry on; a newcomer gets a login with no password; and every other login at the Tenant — with or without a password — is deleted with its sessions, credentials, second factor and verifications. What the archive cannot supply is kept: `tenant_settings`, payment credentials, PayNow settings (the QR with them), the ClassPass address, the `tenants` row (Slug, name, status, Term) and Former slugs. It never opens a suspended Tenant. Recorded in the Tenant's own `audit_log` (`tenant.replaced_from_archive`, a `system` actor with the operator's email). Not a merge: rows made since the archive was built are gone. A **restore** (the default mode) still refuses a Tenant with rows.

**Export with passwords**:
A studio archive exported from the super portal with **Include passwords** ticked (`?include=passwords` on the export; `readPasswords` in `services/tenants/transfer.ts`). Beside the tables it carries `logins/passwords.json`: the credential hash of each login a `clients` / `staff_users` row names, by email, per pool, exactly as the pool stored it. Nothing else a login holds travels: second factors are sealed with the platform's own secret, and sessions and verifications are one environment's. On a **restore** or a **Replace from archive**, each of the archive's people whose login has no password takes the archive's hash, so they sign in with the password they had where the archive came from; a login that already has a password keeps it. The export is recorded in the source Tenant's `audit_log` (`tenant.exported_with_passwords`) and the import in the target's (`tenant.passwords_imported`), both by a `system` actor naming the operator. A manifest that promises passwords the zip does not hold, in full, is refused as unreadable. Off unless asked: a routine export carries none, and its filename says `-with-passwords` when it does.
_Avoid_: credentials export, login migration
_Avoid_: re-import, overwrite, reset

**`tenant_id`**:
The column on all 66 domain tables recording which Tenant a row belongs to — including pure join tables, because Row-Level Security needs a column on every table to key a policy on. `NOT NULL`, with **no default**: an insert that does not name its Tenant fails loudly rather than filing somebody else's row under the first Tenant. Every non-unique index leads with it. (The tenant-#1 default that made the migrate batches safe was scaffolding, and migration 0032 dropped it along with the seed pass that used to claim unclaimed rows.) The one nullable `tenant_id` outside those is `auth_events`, whose null rows are **Platform rows**. The nine `staff` and `client` auth pool tables carry one too (migration 0076, `docs/adr/0006-per-studio-logins.md`): `NOT NULL`, but **defaulting to the Tenant context**, because Better Auth writes those rows itself and cannot be told a Tenant; outside a context the default is null and the insert still fails.

**Tenant context**:
The Tenant a request is about — held in two places at once, and they are set together.

In the *application*, it is resolved once by `middleware/tenant.ts` and read in a route with `tenantId(c)`. It arrives as the `X-Tenant-Slug` header — the API's own hostname carries no Tenant, so the caller has to say — or, when the header is absent, as the tenant label in the browser's `Origin`. A request naming neither is refused `tenant_required`. Services never read it themselves: it is passed in, so a query that forgot to scope is a compile error rather than a leak.

In the *database*, it is `app.tenant_id`, written **transaction-locally** by `withTenant` (`db/index.ts`) and read back by every policy. Transaction-locally because session scope would ride a pooled connection into the next request. The same middleware opens it, so there is no state in which policies are live and no value is set. A caller with no request — a cron job, a test reaching past HTTP — has to open one for itself; `db/index.ts` and `jobs/index.ts` are the two places that do.
_Avoid_: current tenant, tenant scope, request tenant

**Tenant claim**:
What `X-Tenant-Slug` is: a statement by the caller, never a fact. The proxies set it, and a proxy is one forged header away from being impersonated, so every request is resolved from it and then **corroborated** by a second, independent statement — the browser's `Origin`, which under the subdomain scheme contains the Tenant, and on authenticated routes the **Session claim**, on a row the caller cannot edit. Disagreement is a 403; corroboration that names no Tenant (a server-side call sends no `Origin` at all) refuses nothing, because absence is not evidence. See `docs/md/spec-tenant-resolution.md`.
_Avoid_: trusted header, tenant header

**Session claim**:
The Tenant a Better Auth session was signed in on, written onto the session row (`claimed_tenant_id`) at sign-in from the Tenant the hostname resolved to. Unlike a **Tenant claim** it is a fact, not a statement: the row is ours and the token naming it is signed. `services/tenants/session-claim.ts` decides, and both studio middlewares ask (`staffAuth`, `clientAuth`): a session whose claim is not the resolved Tenant, or that carries none, is refused 403. Since logins are per studio (`docs/adr/0006-per-studio-logins.md`) the session row also carries the Tenant as `tenant_id`, which the claim always equals, so Row-Level Security already hides a studio-A session from studio B (401 `invalid_token`); the claim check stays as the belt to those braces. A staff member of two studios has a login and sessions at each. `platform` sessions carry no claim; the super portal has no Tenant. A member blocked at a studio is refused a session there and nowhere else. It is the only authenticated Tenant statement — see `docs/adr/0004-self-hosted-auth-with-better-auth.md`.
_Avoid_: org claim

**Auth event**:
One row in `auth_events`: a sign-in, sign-out, failed sign-in (a refused password), code sent, code failed (a refused one-time code or second factor), or impersonation start or end, with the pool, the actor's auth user id, the subject for impersonation, the client address and user agent. Written from each pool's Better Auth hooks (`services/auth/auth-events.ts`), in the request's own transaction. Never the address tried, a password or a code: a failed sign-in for an address with no account names no actor. A studio pool's event is filed under the Tenant whose context is open; a `platform` event under none — the one **Platform row**. An impersonation is filed under `staff`: the acting **Admin**'s staff auth user is the actor, the member's client auth user the subject. Its start is written by `openImpersonationSession` (`services/auth/better-auth.ts`), which opens the session outside any endpoint; its end by the hook, when that session is signed out. A staff member's act on someone else's account from their detail view — `sessions_revoked`, `user_blocked`, `user_unblocked`, `invitation_resent`, `member_data_exported` — has the same shape: filed under `staff`, the acting staff member as actor, the member or staff member acted on as subject (`recordStaffAct`, `services/auth/staff-acts.ts`). `member_deleted` is the one staff act with **no subject**: the member is permanently deleted, and the row that records it must not name them (`docs/md/member-data-retention.md`). A super portal operator's own two-factor adds `two_factor_enrolled`, `backup_code_used`, `backup_codes_regenerated` and `two_factor_reset`; the last is run on the server, so it has a subject and no actor.
_Avoid_: login log; bare "audit log" when `audit_log` (staff actions on domain rows) could be meant — say "sign-in audit log"

**Platform row**:
A row with a null `tenant_id` in a table that allows one — `auth_events` only, named in `PLATFORM_ROWS` (`db/roles.ts`). Its policy matches with `IS NOT DISTINCT FROM`, so inside a Tenant context a query sees that Tenant's rows and nothing else, and outside every context — where the super portal runs — only the platform's.

**Maintenance mode**:
One switch for the whole platform, set from the super portal with an editable message (default "Maintenance in progress. We'll be back shortly."), recording who last changed it and when. While it is on, every tenant-facing request — `/api/v1/me/*`, `/api/v1/public/*`, `/api/v1/portal/*`, and the `client` and `staff` pools' sign-in and sign-up — is answered `503 { error: "maintenance", message }` with `Retry-After`, with no bypass for anyone at any studio; both frontends then show only a maintenance screen until a re-check (`GET /api/v1/public/maintenance`) gets through. Still open: the super portal and its sign-in (it is how the switch goes off), the health checks, the payment and mail webhooks (a payment must still land), CORS preflight, and the slug lookup the frontends' proxies make for every page. Cron jobs keep running. Each process reads the switch at most once every few seconds (`MAINTENANCE_CACHE_MS`), so turning it on or off takes effect within that. Stored in `platform_settings`, the platform's one row of its own (`docs/adr/0007-platform-settings.md`). Not per studio: that is **Suspension**. Used around a deploy — `docs/md/deployment.md` § Maintenance mode.
_Avoid_: downtime mode, read-only mode (nothing is readable), maintenance window (a time, not the switch)

**Application role** (`booking_app`):
The Postgres role the running server connects as, provisioned by `db/roles.ts` and reached through `DATABASE_APP_URL`. It owns no tables and is neither superuser nor `BYPASSRLS`, which is the *only* reason the policies apply — Postgres exempts superusers unconditionally and owners unless the table is `FORCE`d, so a server connected as the owner in `DATABASE_URL` would pass every test while enforcing nothing. Migrations and seeds still run as the owner, which is how they write across Tenants.

`tenant_settings` is the one Tenant-scoped table with no policy, because slug resolution reads it to *establish* the context a policy would key on. Column privileges stand in: the role may read the branding a studio publishes (`TenantDisplaySettings` in `services/tenants/tenants.ts`) and nothing else, so the mail-from identity and waiver text are unreadable across Tenants. The grant is by name, so a column added later is invisible until someone declares it public.
_Avoid_: db user, service account

**Tenant routing**:
Answering "whose is this?" for a caller that arrives with no Tenant at all — a webhook, which hits one endpoint on a hostname carrying none. Something in the *signed body* is the routing key, and looking it up is a cross-Tenant read the application role cannot make, so it goes through an owner-owned `SECURITY DEFINER` function (migration 0034) that returns Tenant ids and nothing else. Everything after runs inside `withTenant`. Narrow steps, deliberately, rather than a standing exemption.

The payment provider's webhook routes off the payment intent. The mail provider's webhook needs no lookup: the send path stamped the Tenant id on the message as a tag, the event carries it back under the provider's signature, and `withTenant` on that id lets RLS confine the update to that Tenant's `email_log`. An event that names no Tenant is a logged no-op — never a default.
_Avoid_: webhook tenant, tenant lookup

**Per-Tenant identity**:
`clients` and `staff_users` are unique on `(tenant_id, auth_user_id)` and `(tenant_id, email)`, not on either column alone (migrations 0035 and 0047). `auth_user_id` is `NOT NULL` (0052): every row is linked to a pool user by whatever wrote it. The platform-wide version was the same sentence as "nobody may belong to two studios" — a case the spec wants to work — and it failed at sign-up as a duplicate-key error. One person, two studios, two independent records, one at each.

**Log context**:
The ids every log line carries without the caller passing them — an `AsyncLocalStorage` store in `shared/logger.ts` that the root Pino logger reads on every line through its `mixin`, so a service logging with the plain `logger` still writes whose request it was. The middlewares and job wrappers fill it in as they learn things: `requestId` (`middleware/request-id.ts`), `tenantId` once the **Tenant context** resolves (`middleware/tenant.ts`, and the per-Tenant job wrapper, per step), `actorId` and `pool` once authenticated, `impersonatedBy` under an impersonation grant, `job` in a cron wrapper, `webhook` in a webhook route. The names are **fixed** — Grafana alert rules key on them — and listed in that file's header. `tenantId` is an **id only, never a slug or a name**: a studio's name must not reach the log stream, Grafana or a Discord alert. The one id that leaves the building is `requestId`, echoed in the `x-request-id` header and in every 500 body, so a member or support can quote it and the whole request can be pulled back out of Loki. On-call use of all of this is `docs/md/observability-runbook.md`.
_Avoid_: trace id, correlation id, MDC, request scope

### Staff

**Staff role**:
What a staff member of one Tenant may do in that studio's portal — exactly two, **Admin** and **Instructor**, and nothing else (`staff_role` in Postgres). Ranked Admin above Instructor: nobody may edit a staff member who outranks them, and only an Admin may change anyone's role. A role is per Tenant, like the `staff_users` row it sits on. Within the Instructor role, an **Instructor Permission** narrows what one person may do; it is not a role. See `docs/adr/0006-two-staff-roles.md` and `docs/adr/0012-instructor-permissions.md`.
_Avoid_: owner, main admin, permission level

**Admin**:
A staff member who runs the studio: its catalogue, locations, policy, notifications and feature flags; its staff, including other Admins; its members, read and write; and **Impersonation**. Sees every active location of the studio — there are no per-location grants. The first staff member of a Tenant created or restored from the super portal is an Admin.
_Avoid_: studio owner, manager

**Instructor**:
A staff member who teaches. Reaches the instructor surfaces only and is refused every admin-only surface. Applies for leave as an Admin does, and is the only role that Leave Conflicts and the Leave Cap apply to. What they may do beyond teaching is their **Instructor Permissions**.
_Avoid_: teacher, coach, trainer

**Instructor Permission**:
One of a fixed, small set of switches an Admin sets per Instructor, each granting a job-shaped bundle of actions: **Schedule classes** (`schedule_classes` — create a class, preview and create a Class Series, cancel a class they lead) and **Manage PT sessions** (`take_pt_bookings` — the pending PT Request queue, scheduling a request to themselves, cancelling a PT session they lead, and **being given PT at all**: only an active Instructor with it on can be chosen by a member for an Instructor-Bound PT Package, or by an Admin for one or for a private session; what they were already given stays theirs). Stored as an enum array on the `instructors` profile row. A new Instructor starts with Schedule classes on and Manage PT sessions **off**, until an Admin decides otherwise. Never gates an Admin, who resolves to all of them; never a role. Resolved on every request, so a change is felt on the Instructor's next request. A third value, `manage_rosters`, is no switch any more: every Instructor holds it, whatever is stored or sent. Everything an Instructor needs to teach — their own timetable, working the roster and Waitlist of a class they lead, check-in, marking a no-show on a class or private session they lead, their leave, teaching log and profile — is role membership, not a permission. The backend refuses `403 forbidden_permission`; the portal hides. See `be/docs/adr/0012-instructor-permissions.md` and `be/docs/adr/0019-two-instructor-permissions-and-who-takes-pt.md`.
_Avoid_: role, access level, capability, grant (the leave word), per-feature toggle

**Joined date**:
The day a staff member joined the studio (`staff_users.joined_on`), as an Admin set it. Unset, it reads as the day they accepted their invitation, which is a different fact and is never rewritten by it: `accepted_at` says whether and when the account came alive. A label on the Staff page; no rule reads it.
_Avoid_: start date, accepted date, hire date

**Attention item**:
Work waiting on a particular staff member, shown in the portal bell's To do tab and counted in its red number. It is something that arose and can be finished, not how the studio is set up. One item can stand for several situations of a kind ("12 sessions need attendance marked"): it counts once, and opens a list of them. It is derived on read from the studio's live rows: no table holds the list, an item exists exactly while its predicate holds, and it disappears by itself when someone resolves the situation, so it has no read state. Its identity is its kind plus its subject (`pt_request_pending:<pt request id>`). Each kind is one provider in `services/attention/` — a count, a list and whether it is dismissable — filtered by the caller's role, Instructor Permissions and locations; its title and detail are written in the backend in the studio's timezone. Served at `/api/v1/portal/attention`. See `be/docs/adr/0015-staff-attention-is-derived-updates-are-per-recipient.md`.
_Avoid_: inbox, alert, notification (in this codebase "notification" means email)

**Update**:
Something that happened which a staff member should know but need not act on ("Leave approved: 18–20 Aug"), shown in the bell's Updates tab. Unlike an Attention item it is stored, written in the same transaction as the act, one row per recipient with a snapshot payload, and never for the staff member who did the act; until the recipient reads it, it shows as a dot on the bell, never in its number, and it is deleted after 90 days. Arrives with the `staff_updates` table. See ADR 0015.
_Avoid_: inbox item, alert, notification

**Dismissal**:
An admin's studio-wide decision that a dismissable Attention item (one where doing nothing is a legitimate answer) should stop counting. One row per kind and subject, not per person, so it clears the item for every admin; audited with the dismissing admin's name. That admin can undo it for a few minutes; after that it stands. Arrives with the first dismissable kind. See ADR 0015.
_Avoid_: read, mute, snooze

**Last-admin guard**:
The rule that a studio always keeps one active Admin. Archiving a staff member, or changing their role away from Admin, is refused when they are the studio's only active Admin — role Admin, status active, not soft-deleted. The count and the write share one transaction, so two concurrent removals cannot both pass. Deleting needs an already-archived row, so it needs no check of its own; signing someone out is not guarded, because they can sign back in. Separately, nobody may change their own role or archive themselves.
_Avoid_: owner lock

**Impersonation**:
An Admin signing in as one of the studio's members, to see what they see. It opens a `client` pool session on the member's behalf, carrying a signed grant that names the acting staff member, and is recorded as an **Auth event** under `staff` at start and end. It never needs the member's password, and an impersonated session can touch nothing of the member's login: on the pool it may only read itself and sign out. It lasts an hour at most, and ends sooner if the Admin is archived or stops being one.
_Avoid_: act-as, masquerade, login-as

**Member sign-in**:
Email first, then the password (#173). The email step (`POST /public/members/sign-in-step`) answers `password` when the address has a password **at this studio** in the `client` pool, `link_sent` for any other member of this studio, and `account_not_found` for an address that is no member here. For `link_sent`, a **Set-password link** is mailed, except to a blocked member. Unlike the staff email step, the member step does say who is a member; the link budgets per address and per email bound how often it can be asked. Sign-up takes name, email, phone and password, and the account is written only once the emailed 6-digit code proves the email. The code does nothing else: it signs nobody in, and a code requested at one studio is not found at another. One account per email **per studio**, so a member of two studios has two logins and two passwords, and nothing done at one reaches the other (`docs/adr/0006-per-studio-logins.md`). See `docs/adr/0005-member-passwords.md`, which supersedes the member half of ADR 0004.
_Avoid_: login code, magic link, OTP sign-in

**Set-password link**:
A single-use, 30-minute link that sets a member's password. It sets a first password as readily as it replaces a forgotten one: an imported or admin-added member has an account with no password, and their first sign-in sends them one. It is Better Auth's own reset on the `client` pool. It is mailed with the studio's `password_reset` template, and only to a member of the studio that asked (`mailClientPasswordReset`). Opening it lands on the member app's `/set-password`, and setting the password signs the member in with that studio's **Session claim**. It is sent by the email step, by "forgot password", and by an Admin from the member's detail view. The Admin's send is filed as `invitation_resent`, the Auth event kind for a re-mailed set-password link to anyone. It is the studio's own: another studio does not find it at all, and it is honoured only where its owner is an unblocked member. Opening it from an inbox names no studio, so that step looks nothing up: it checks the link lands on one of our frontends and hands the token to the page, whose request is where the token is judged. Requests are limited per address, and per email at each studio.
_Avoid_: reset link (when it is a member's first password)

**Platform administrator**:
The operator of the super portal, signed in through the `platform` pool and named by `PLATFORM_ADMIN_EMAIL`. Not a staff member of any Tenant, holds no **Staff role**, and has no row in `staff_users` — creating or restoring a studio is the platform administrator's; running one is its Admins'. Never confused with an Admin: an Admin's powers stop at their own studio, and a platform administrator's start outside every studio.
_Avoid_: root, platform owner, bare "admin" (which is the studio role)

### Packages and locations

**Location**:
One of a Tenant's physical premises. Locations belong to the Tenant, not to the platform, and a Tenant has as many as it has — one, two, a dozen, or none yet. A class runs at exactly one Location, and no rule anywhere may assume a particular number.
_Avoid_: branch, studio, venue, outlet, site

**Unlimited Plan**:
A purchased plan that pays for any class at its Home Location, as often as the member likes, until it expires. Distinct from a Credit Bundle, which pays per class.
_Avoid_: membership, subscription, unlimited package

**Credit Bundle**:
A purchased balance of credits, each booking deducting the class's cost. Location-agnostic — credits work at any of the Tenant's Locations.
_Avoid_: pack, class pack, points

**Home Location**:
The one Location an Unlimited Plan covers, chosen by the member at purchase. Only an Unlimited Plan has one; no other kind of plan carries a Location.
_Avoid_: home branch, primary location, base studio

**Cross-Location Add-On**:
A paid extension to one Unlimited Plan that makes it Cover every one of the Tenant's Locations, not just its Home Location — it is a flag on the plan, not a second Location on it (`covers` in `services/packages/selection.ts`). Named for the two-Location studio it was written for; a Tenant with three Locations gets all three from one Add-On. Priced per month of the plan it extends, rounded up to a whole month. It belongs to that one plan, not to the member: it expires with the plan, waits Dormant with the plan, and a member holding two plans buys one per plan.
_Avoid_: cross-branch top-up, second branch unlock, upgrade, dual-location pass

**Covers**:
The relation between a plan and a Location — the plan permits a free booking there. An Unlimited Plan covers its Home Location; it also covers every other Location of that Tenant while it carries a Cross-Location Add-On. It never covers a Location of another Tenant — a plan sold by one studio is not a candidate for a class at another, which is enforced at the one place credits are chosen to be spent (`services/bookings/book.ts`).
_Avoid_: includes, allows, valid at

**Duration**:
How long an Unlimited Plan runs, counted in whole calendar months. A 6-month plan Activated on 15 January ends on 15 July, not 180 days later. Where a month has no matching day the end date falls on the last day of that month — 31 August plus 6 months ends 28 February.
_Avoid_: length, term, validity, duration days

**Dormant**:
A package that is paid for but whose clock has not started. **Every** package is Dormant from purchase — Credit Bundle, Unlimited Plan, trial and PT package alike — and stays so until its **Activation**. A member may hold any number of Dormant packages, beside any number of running ones; a Dormant package stays Dormant until a booking it pays for — one the member picks it for, or one it is the **Default payer** of — however long that is. A PT package can be Dormant and debited at once: a pending session request has taken its session, but nothing is on the calendar yet (ADR 0011). A PT package also comes **back** to Dormant when the session that Activated it is cancelled in time. A null `expires_at` means Dormant and nothing else. Contrast **Activated** — clock running, end date fixed. (Before ADR 0004 only an Unlimited Plan bought behind another could be Dormant; everything else started its clock at purchase. Under ADR 0004 Dormant packages queued behind the running one; since ADR 0010 they do not queue.)
_Avoid_: pending, inactive, unused, scheduled, queued

**Activation**:
The moment a Dormant package starts its clock: the first booking it pays for — a confirmed class booking for the class family; for a PT package, staff **scheduling** its first session, not the member's request for one (ADR 0011: the request debits the session and leaves the package Dormant). It may happen while other packages of the same Family are running (ADR 0010): a member who picks a Dormant package on the Book sheet Activates it there and then, and is shown the end date it will get before confirming. The end date is fixed at that moment: one Duration forward for an Unlimited Plan, `validity_days` forward for every other kind, both frozen onto the purchase, counted from the booking or scheduling moment and never from the class or session date. Nothing it pays for may start after that end date (#444 for PT): a PT session's start is judged against its package's expiry, or, while the package is Dormant, against the expiry it would get by Activating at that moment — `now` plus its length, so a member proposing a time and staff scheduling or moving one are held to the same instant, and a start exactly at it is allowed (`package_expires_before_session`). A member who stops attending keeps the package waiting and loses none of it. A class-family Activation never reverses on its own; only staff can return a package to Dormant, or give a Dormant one a date by hand. A **Package change** onto a Dormant package Activates it, from the moment of the change. A PT package's does, once: it records the session that Activated it (`activated_by_pt_session_id`), and cancelling **that** session other than late — not inside the PT cancellation window, which only staff can do — returns the package to Dormant, with a `pt_activation_reversed` ledger row; a later session's cancel never does, nor one after staff have set the date by hand. A spent package whose credits come back — a cancelled class, an admin top-up — is running again on its old end date, not re-Activated.
_Avoid_: start, redemption, kick-off, going live

**Family**:
The two groups a member's packages fall into, by what they pay for and so by what kind of booking Activates them. The **class family** is Credit Bundle, Unlimited Plan and trial — they pay for classes, and a confirmed class booking Activates one. The **PT family** is PT packages alone — they pay for private sessions; a session request debits one, and staff scheduling that session Activates it (ADR 0011). A Family puts **no limit on how many run**: any number of packages in either Family may be Activated at once (ADR 0010), and for a class the member picks which one pays, or the **Default payer** does. A package has **ended** when it expires, is spent to zero, or is refunded. (ADR 0004 let one package per Family run at a time, enforced by two partial unique indexes on `client_packages`; migration 0093 dropped them.)
_Avoid_: category, group, pool, type (which means the catalogue kind)

**Entity**:
A line of practice a studio sells packages for, named by the studio: Yoga, Pilates. Every Class Type belongs to one, and so does every catalogue package: Credit Bundle, Unlimited Plan, PT package and Corporate package, a **Trial** among them. A package pays only for classes and private sessions whose Class Type is in its own Entity, so a Pilates bundle never pays for a Yoga class. A sub-type always shares its parent's Entity: it stores it (`class_types.entity_id` on every row), takes it from its parent when made or reparented, refuses one of its own, and follows its parent when the parent moves. A move shows the admin the upcoming classes and confirmed bookings it reaches first. A **Trial** is judged inside its Entity (see there). A package or Class Type moved to another Entity takes the packages members already hold with it, and cancels nothing already booked. Members browse packages one Entity at a time. A studio always has at least one Entity, and a studio with only one sees no difference. Distinct from **Family** (what a package pays for: classes or private sessions) and **Sale Category** (how the owner groups revenue).
_Avoid_: discipline, category, group, line, programme, vertical

**Trial**:
A catalogue package with the trial box ticked: a Credit Bundle, an Unlimited Plan, a PT 1on1 or a PT 2on1 package that is a first taste rather than a kind of its own (`is_trial` on `class_packages` and `pt_packages`, set when the package is made and never edited, and frozen onto `client_packages` at purchase). Its **Trial Type** is what it is a first taste of: **group** (a Credit Bundle or Unlimited trial), **1on1** or **2on1**. A trial is for a member new to its type in its Entity: a member may buy one trial of each type per Entity, ever, and not once they have held any package of that type there — so a Pilates group regular may still buy the Pilates 1on1 trial, and a Yoga member any Pilates trial. A held package with no catalogue package behind it (imported) counts against every Entity, and an imported PT package against both PT types. Being new is a condition of buying only: an Admin may comp a trial to anyone who has not held one of its type there. The studio's trial terms (`trial.terms`) are accepted before any trial is bought, and a group trial's purchase sends the welcome email (a PT trial's, the package email, which names its sessions). Members find each trial among the packages of its own kind, first, with a Trial badge. (There is no `trial` kind: a Credit Bundle trial is a `credit_bundle` with the trial box ticked. Migration 0151 folded the older `trial` rows across and 0152 took the value out of the enums; an archive taken before then is restored the same way.)
_Avoid_: trial pass (the old name, when only a credit pack could be one), intro package, starter

**Eligible**:
A package that can pay for a given class, read one package at a time (`classifyPackages` in `services/packages/selection.ts`): a live class-family package **of the class's Entity** (a package of another Entity is dropped before anything else is read, so it is never listed, never the Default payer and never a reason; one with no Entity on either side, such as a package bought as nothing in the catalogue, is kept) that the class's **Package rule** accepts, that Covers the class's Location (an Unlimited Plan; credit kinds work anywhere), is still valid when the class starts — its expiry if running, `now` plus its length if Dormant, because picking it would Activate it now — and, for a credit kind, holds at least the class's credit cost — and that is not being refunded (§ Refund). A package that is not Eligible carries the **first** reason it fails, in this order: `not_accepted`, `package_refund_in_progress`, `location_not_covered`, `plan_expires_before_class`, `insufficient_credits`. Eligibility is about one class; the same package can be Eligible for one row of the schedule and not the next. One exception to "live": when staff add a member to a class that has **already started**, a package bought before the class and still valid at its start is read too though it has **expired since** (`expiredSince`), by the same test and with the same reasons. Paying neither reactivates nor extends it, and a cancel returns the credit to it as to any expired package. One that had expired by the class, was **Voided** or is spent is still not read. Members booking for themselves, classes to come and the waitlist read live packages only.
_Avoid_: valid, usable, available, applicable

**Default payer**:
The package that pays for a class booking when nobody picks one: the first **Eligible** package in **default order** — running packages soonest-ending first, then Dormant ones, Unlimited Plans before credit kinds, each in the order bought. It is what the Book sheet pre-selects, and what pays on every path with nobody there to choose: automatic Promotion from the waitlist, staff booking a member without picking a package (staff may pick one as the member would, #333), staff Add to class from the waitlist, the waitlist join's "could they pay?" check, the waitlist panel's "would pay with", and an old client sending no package. A running package always comes before a Dormant one, so the Default payer never starts a clock while one that can pay is already running. On a staff add to a class that has started, a package expired since comes after both. When nothing is Eligible the refusal is the reason of the first package in default order that the class's Package rule accepts — what is wrong with it is what the member can fix — and `not_accepted` only when the rule accepts none of them; a member holding nothing, or nothing of the class's Entity, is `insufficient_credits`, and a pick of a package of another Entity is `404 client_package_not_found`, as for another member's. A member who picks a package overrides it — even when the Default payer is also Eligible.

For a seat on a **Manual session** the PT family has its own order: packages of the session's type first, running before Dormant, running ones soonest-ending first, then in the order bought.
_Avoid_: preferred package, auto package, primary package, current package

**Package change**:
An Admin moving one class booking from the package that paid for it to another of the member's (`services/bookings/package-change.ts`): exactly what the booking was charged goes back to the old package, the class is charged to the new one, both through the credit ledger, and the reason, both packages, their balances before and after and the Admin are kept in the audit log (`booking_package_changed`). Nothing else about the booking moves: not its seat, its attendance or its check-in, so one marked attended or a **No-show** is changed like any other, and a No-show then forfeits the new package's credit instead. The new package must be able to pay for the class by booking's own test (**Eligible**), read as of the class: one that was valid when the class started may pay though it has **expired** since, and one bought after the class may too. A class credits paid for costs the new package the same number; one booked free stays free, one **Brought back** with no credit taken costs what it was last charged, and one an **Unlimited Plan** paid for, which was charged nothing, costs what the class costs now. A **Dormant** package chosen is Activated, counted from the change; the old one keeps its dates and never goes back to Dormant, even where this was its only class. A credit going back to an expired package can't be used until staff extend it, and the Admin is told so first. Refused: a class that started more than 30 of the studio's calendar days ago (those are put right on the customer page), a cancelled booking or class, a Late cancel included, a ClassPass booking, a booking with no package recorded (nobody knows what paid for it, so charging one could charge the member twice), and a package, old or new, that was refunded or is being refunded. Class bookings only. Instructors never.
_Avoid_: swap, transfer, reassign, re-book, switch payer

**Manual session**:
A private session staff put on the calendar with no member request behind it — agreed over the phone or at the front desk (#334). It still has a request: the portal writes one itself (`origin = 'portal'`, no slots, no expiry) and schedules it at once, so every session keeps a request behind it. It is paid **per seat**: each attendee pays one session from their own package, whatever the session's type, recorded on their own booking. A package of the other type, or (for an Admin) one bound to another instructor, may pay only once staff say **Add anyway**; an Instructor is refused another coach's client. Contrast a request session, whose requester's package pays for the whole session at submit. Staff may record either kind after its time has passed, once they confirm it: a package running on the session's day pays, even one ended since, and an Admin can cancel one recorded by mistake (pt-session-lifecycle §3.6).

**Instructor-Bound**:
A property of a PT Package **in the catalogue**: buying it means choosing one instructor, and the purchase lands tied to them. An admin turns it on per package; it is off by default. It is a question asked at checkout and nothing else — it is never copied onto what the member buys, so turning it on or off moves future sales only and cannot reach a package already sold. A PT Package that is not Instructor-Bound asks the member nothing and is open to any instructor.
_Avoid_: dedicated, assigned, exclusive, locked, instructor-specific

**Bound Instructor**:
The one instructor a **purchased** PT Package's sessions are with. It is a single nullable column on the purchased row, and it IS the binding: "bound" means exactly that the column is filled, which is why a package sold open can be bound later without a second flag going stale. Only a PT Package can have one. It must be an active instructor of the Tenant with Manage PT sessions on (§ Instructor Permission) at the moment it is set; a Bound Instructor later archived or switched off stays bound and visibly so, rather than the package silently reopening. An admin sets, changes or clears it at any time from the member's profile, with a reason and a ledger row; the change reaches future scheduling only and never moves a session already on the calendar.
_Avoid_: owner, assigned instructor, coach, trainer, preferred instructor

**Credit movement**:
One entry in a package's **Credit history** (`credit_movements`, #353): a change to its balance — booked, returned, a staff adjustment, a PT request's debit or the sessions it returns — or a forfeit that left it unchanged so the booking stays traceable — a **Late cancel**, an over-cap cancel, a **Staff cancel**'s Keep credit, a **No-show** — or an expiry. Each names the package, the booking it was for when there is one, its cause, who made it (the member, a named staff member, or the system) and the balance after. Written only by the credit ledger (`services/packages/ledger.ts`), in the same transaction as the change, so the newest balance after is always the package's. It starts at migration 0103: nothing earlier is invented, and a package held then carries an `opening` row the history reads "History from" — a package bought later starts at its purchase. A No-show is written each time one is marked and never removed; the history shows the one that stands, once, and none after staff take it back or check the member in. A **Package change** is a `returned` on the old package and a `booked` on the new, marked as a change (`package_changed`) so neither reads as a cancel or a new booking; its No-show, if any, moves to the new package's history with the credit. A credit a cancel kept can be returned later (**Booking status**): its `kept` row stays and a `returned` one follows it, and nothing that asks whether a package was used counts the forfeit any more (`forfeitStandsSql`). Where the booking was **Brought back** instead, nothing was forfeited and the history leaves the `kept` row out. The member reads it on My packages; staff on the profile, with the staff member's name and reason. `manual_adjustments` is still written beside it as the staff edits' free-text audit.
_Avoid_: transaction, ledger entry, adjustment (for a movement no staff made), refund (a credit is returned, never refunded)

### Merch

**Merch**:
A physical item the studio sells — a mat, a prop, apparel. It has a Title, a Description, a Price and a photo, and nothing else: no stock count, no Location, no expiry. It is not a product a member is *entitled* to anything by, which is why it grants no credits and books no session.
_Avoid_: product, SKU, inventory, stock item, store item, merchandise line

**Merch Order**:
One member's purchase of one Merch item, paid for online or to the studio in a **Staff Sale**, and **collected in person**. The order row is the receipt the front desk hands the item over against — there is no shipping, no fulfilment state and nothing to mark done. It keeps its own copy of the Title and the amount paid, so renaming, repricing or deleting the item never rewrites what the member bought.
_Avoid_: cart, basket, shipment, delivery, fulfilment, sale

### Discounts

**List Price**:
What a product cost on the day it was bought, before any Promotion or Promo Code. Recorded on the purchase itself and never rewritten, so a later change to the catalogue cannot restate what a member was charged last year. List Price minus Promotion minus Promo Code is the amount paid.
_Avoid_: original price, full price, RRP, catalogue price, price

**Promotion**:
A price cut the studio publishes on one product. It applies itself at purchase while its window is open, and the member types nothing. It may take the price to S$0, or leave at least S$0.50, the least a card can be charged; one that would leave less is refused when it is saved, as is a price change that would make it so. Contrast a **Promo Code**, which the member must type.
_Avoid_: promo, sale, offer, deal, discount

**Promo Code**:
A price cut the member must type at checkout to receive. One code reaches across products, and it may be capped in total and is always capped at one use per member. Its text is unique **per Tenant**, not across the platform: two studios each running a code called SUMMER is normal, and a member typing it always gets their own studio's terms. A code that would leave a product at S$0.01 to S$0.49 is refused for that product, when it is typed and at checkout. Contrast a **Promotion**, which applies itself.
_Avoid_: promo, coupon, voucher, discount code

**Redemption**:
One member's single use of one Promo Code. It is Held when their checkout begins and Consumed when their payment succeeds. A member never holds two on the same code.
_Avoid_: use, usage, claim, application

**Hold**:
The claim a Redemption places on a Promo Code while a checkout is in progress. It occupies one of the code's places, and it lapses by itself when the checkout is abandoned. Nothing releases it by hand. A member's second checkout on the same code — another tab, or coming back — takes their Hold over, and the earlier checkout's payment page is expired first, so a code discounts one paid sale per member however many pages were opened; one already paid is refused as "already used". A **PayNow Payment** is the one sale a lapsed Hold never costs the member: they press "I've made the payment" after the money has left, so it is always accepted at the discounted price, and the place is kept while staff look for the money. If the code's last place went to someone else meanwhile, the code goes one over its cap. So it may when staff confirm a payment late, one they had marked not received or the member had cancelled: its place was given back, and someone else may have taken it since.
_Avoid_: reservation, lock, pending, soft-booked

### Refunds

**Refund**:
Money returned to a member for one Purchase, always the whole of it. Every payment the Purchase holds is returned — one that reaches it after the Refund too — so a Purchase paid across two cards is refunded across both; that is still one Refund, because the Purchase is the thing being unwound. Money going back in a piece is a **Part Refund**, which is not one of these. It never describes a credit going back to a wallet either: a cancelled booking returns a credit or a session, and calling that a refund confuses money with entitlement. A Refund of a sale made before the studio came to the platform (migrated with its return, or marked refunded here since) has no payment behind it: the studio gives the money back itself, and its Purchase carries the day. An imported package whose old sale was not found came with no Purchase, so its Refund makes one, dated when it was sold; so does an imported workshop place that was paid for, which is owed its money when its Workshop is cancelled just as a place sold here is. A Refund of a Cross-Location Add-On bought on its own takes it off the plan, and bookings already made at other Locations stand.

From the moment staff press Refund, the package it bought is **being refunded**: it pays for nothing new — no class booking, Promotion, waitlist join, PT request, scheduling or seat — and is refused `package_refund_in_progress`, though the Void comes only once every payment is back. That holds while a payment on its Purchase was asked for and is either back already or still in flight (`refundUnderwaySql` in `services/billing/balance.ts`), so a Refund that stopped part-way goes on blocking until staff finish it, and an ask the provider has not confirmed within a day stops blocking, as it stops withholding the Refund button. A payment returned from the provider's dashboard with no ask here, and a Refund of a separately bought Cross-Location Add-On, block nothing. What the package already paid for stands until the Void, and a cancel still returns its credit.
_Avoid_: refund a credit, reimbursement, chargeback, revoke

**Part Refund**:
Less than the whole of a payment gone back to the member. The app never makes one: a studio makes it on the provider's own dashboard, or a **Dispute** is lost for part of the payment. It is money and nothing else, so the package keeps running, its bookings stand, and Finance lists it as money out on its own day. A Refund afterwards returns what is left. When the parts add up to the whole payment, that is a Refund. Contrast **Part Payment**, which is money coming in a piece at a time.
_Avoid_: partial refund, goodwill refund, adjustment

**Dispute**:
A member's bank asking for a card payment back on their word, over the studio's head. The studio answers in the provider's dashboard by a deadline, never here. While one is open the package the payment bought pays for nothing new (`package_payment_disputed`), exactly as one being refunded does, and what it already paid for stands; the bell tells Admins until the studio has answered. Won or withdrawn, the hold comes off. Lost, the bank has already given the member the money: a loss of the whole payment does what a Refund does, Void and all, and a loss of part is a Part Refund. The bank may still turn a loss into a win: the studio has the money again from that day, the package stays Voided, and the bell asks an Admin to settle it with the member. A Refund the member's bank could not take comes back the same way.
_Avoid_: chargeback, claim, complaint, inquiry

**Void**:
What a Refund does to the purchase it paid for — the entitlement ends at that moment and every booking on it that has not yet happened is cancelled, one staff marked a **No-show** or attended before its time included (`services/bookings/early-marks.ts`). Those cancels are the studio's machinery, not a person's: their `cancellations` rows carry `source` `system` and name no staff member (#350). A private session's booking takes its PT request and session with it, as cancelling the request would — the request ends `cancelled_after_scheduled`, the session is cancelled once no seat is left, and neither is later completed as attended. A pending request it paid for can't be scheduled (`package_voided`; cancelling or expiring it returns nothing). A Voided package stays ended: a booking the Void left standing (its class already running, or attended) and cancelled later returns no credit to it (`n_a`), and no staff edit changes it: its balance, expiry, Cross-Location Add-On, Home Location and Bound Instructor are refused (`package_voided`). Contrast **Expired**, the clock running out, and **Dormant**, the clock not yet started. Only a Refund voids, or a Dispute lost for the whole payment; nothing else does.
_Avoid_: cancel, revoke, deactivate, reverse, nullify

**Untouched**:
The property that makes a purchase refundable without a warning: no class it paid for has been attended or no-showed. A booked class that has not yet been held leaves a purchase Untouched, because refunding simply cancels it. A no-show does not — the class ran and the seat was held. A purchase that is no longer Untouched can still be refunded, but only by an admin who has been told and chosen to anyway.
_Avoid_: unused, unconsumed, clean, fresh, pristine

**Staff Sale**:
A catalogue package, a Merch item, or a place in a workshop (upcoming or ended), an admin adds from the member's page, at the price they type and paid the way they say: by card on the studio's own machine, by PayNow, in cash, by bank transfer, or as a **Gift**. The studio has already taken the money, so nothing is charged and the payment is recorded as taken by hand. It is a sale like any other: a Purchase, a Receipt in the member's account, a line in Finance, a package that lands Dormant and obeys the one-trial rule. The catalogue price stays its List Price, so a lower price reads as a discount; a higher one becomes the List Price, so money off is never negative. The admin also says who **Sold** it. A price that is not the catalogue's needs a note, and the note, the prices, the method, who sold it and the admin are kept in the audit log. A Refund of one is given back by hand, as a PayNow Payment's is. One added by mistake and taken back unused does not count as the member's trial, in the one-trial rule or in the **Trial Funnel**; a class that ran, marked or not, or a credit a late cancel kept is use. Merch is sold one item at a time, as a Merch Order. A workshop place is sold by tier and booked at once, under the rules of the member's own purchase: not cancelled, room left, one place each. A member cannot buy a place on an ended workshop; staff can add one, to record who came, and no confirmation is emailed for days already over. Its catalogue price is the one in force at that moment, early bird or Promotion included. Staff may sell one over a time clash once warned, and to a member under a **Booking ban**, and never past the workshop's capacity.
_Avoid_: manual package, manual sale, offline purchase, issued package

**Gift**:
A Staff Sale at S$0, always with a note, and the only thing a Staff Sale at S$0 can be. It has a Purchase and a S$0.00 Receipt with no payments, and Finance shows its method as Gift. It is a **Complimentary Package**, so it is in no Finance total and makes nobody Converted. Taking one back is a Refund with no money in it: the package is Voided and the Receipt, kept, is stamped refunded. A workshop place can be a Gift too. It is no package, so its Purchase is what says it is one (`services/billing/gift-sale.ts`); it is in no Finance total either, and taking it back ends the place. So can a Merch item, which its Purchase marks in the same way; taking it back leaves the Merch Order in the member's history, reading cancelled. A free tier a member registers for themselves, or a free item they order, is not a Gift, and is not refunded.
_Avoid_: comp, freebie, giveaway, promo package, free grant

**Complimentary Package**:
A package a member holds at no charge that was never sold to them at a price: a Gift, or one with no sale behind it (given before Gifts were sales, or brought over by an import). It is a package in every other respect: it lands Dormant, obeys the Family and one-trial rules, and freezes its validity and its List Price. What makes it one is stated on the row, never inferred from "paid nothing" (a $0 catalogue item and a fully discounted sale are paid nothing too): Finance lists it at 0 with its List Price and counts it in **no** total, and it never makes a member **Converted**. A Gift is refunded; one with no sale behind it is **Removed**, and only while it is **Untouched**.
_Avoid_: comp, freebie, giveaway, promo package, free grant

**Remove** (a Complimentary Package):
Taking back a Complimentary Package that has no sale behind it: the package row goes, and every class it paid for that has not been held is cancelled — a `system` cancel, as a Void's is (#350). A private session request it paid for is ended the same way, a `scheduled` one that names no session included (#549). Only ever one of those, and only while Untouched — a purchase, a Gift included, is Refunded, and one a member has already used is corrected with a balance or expiry edit instead.
_Avoid_: revoke, delete, cancel, withdraw, claw back

### Money

**Purchase**:
One sale, and the thing that owns its money: who bought, what kind of thing they bought, what it costs, and how much has been paid. Every sale opens one — a plan, a workshop, Merch, a standalone Cross-Location Add-On — and a sale paid in full at the first attempt, which is every sale the platform takes today, is simply a Purchase that closes immediately. Its price is frozen when it opens and never recomputed, so what a member owes cannot rise while they are settling it. Nothing it bought is granted until its Balance reaches zero. A payment is not a Purchase: it is evidence of part of one. A sale made before the studio came to the platform, migrated, is a Purchase too, closed on the day it was sold with no payment behind it: it keeps the old system's sale number and how it was paid, records nothing paid here because no payment row stands behind it, and is counted in Finance once, through the package it bought.
_Avoid_: order, transaction, cart, checkout, payment, sale record

**Balance**:
What a Purchase still owes — its total less what has actually been paid, never below zero. Recomputed from the payment rows every time one lands, never added to, because a running total is exactly what a provider redelivery would increment twice. Zero is the only state in which anything is granted. It is not a member's wallet or a store credit; nothing on this platform holds a balance in the member's favour.
_Avoid_: outstanding amount, due, owing, credit, wallet, arrears

**Part Payment**:
Paying one Purchase with more than one card, in amounts the member chooses, because only they know what each of their cards will take. A declined attempt captures nothing and moves nothing, so a wrong guess costs a retry rather than a sale. Every Part Payment is a payment; not every payment is a Part Payment — a sale settled in one go is neither split nor partial. It is never a deposit, an instalment plan or a payment schedule: there are no dates and no debt, only a Balance the member clears when they choose.
_Avoid_: split payment, instalment, deposit, partial payment, payment plan, down payment

**Open Purchase**:
A Purchase with a Balance still outstanding, and so with nothing granted against it: no plan, no credits, no workshop place. It does not expire — it closes when it is paid in full, or when the studio refunds it — and paying it in full grants what was sold, on the credits or sessions, validity or Duration and List Price checkout showed, even if the studio has since edited or archived the package or archived the instructor it is bound to (one opened before checkout froze those terms is granted on the package as it stands when it is paid), and a paid workshop place is recorded at the List Price checkout showed, whatever the studio has since done to the tier's price — unless the workshop has filled or been cancelled, its tier has gone or the member already holds a place in it, when everything paid is returned instead, no place being held meanwhile (terms that are present but incomplete or malformed are refused rather than granted, and the payment waits at the provider until the record is repaired); until then the member returns to it from their account page whenever they like and a fresh checkout session is minted for whatever is still owed. Only a Purchase something has been paid into is returned to this way; one opened at checkout and never paid towards is started again, because the Promo Code Hold that priced it has lapsed. One card of it given back from the payment provider's dashboard, while another payment is still held, is not a Refund of it: that card counts for nothing towards the Balance and the member can still pay what is owed — unlike an admin's refund of it, after which they cannot. What has been paid into one is money the studio is holding, and it is reported as that and never as revenue: a Purchase enters the finance figures once, at its frozen total, at the moment it closes. It is not an unpaid invoice and not a debt; nobody is chasing the member for it.
_Avoid_: pending purchase, unpaid order, outstanding invoice, abandoned cart, arrears

**Abandoned Purchase**:
An Open Purchase an admin has closed by giving back everything paid into it. The member part-paid, never came back, and the studio was left holding money against nothing delivered; refunding it returns every payment the Purchase holds and ends the sale. The member's open payment page for it is ended first, and from the moment the refund is asked for they cannot pay into it again; a payment that still lands on it afterwards is given back as part of the same refund. It is not a Refund and is deliberately not counted as one: a Refund reverses revenue, and an Open Purchase was never revenue, so subtracting it from Net would understate the month. Nothing is Voided and no booking is cancelled, because nothing was ever granted. Nothing becomes Abandoned on its own — Purchases that have been silent for a long time are raised in the portal for a person to decide, and never swept.
_Avoid_: cancelled purchase, written off, lapsed, expired purchase, partial refund, credited back

**Receipt**:
The studio's own record of one completed Purchase, issued the moment its Balance reaches zero — one per Purchase, ever, however many times the provider says it was paid. It carries a number of the studio's own (`R-000123`: a prefix and a sequence per studio with no gaps), the studio's name and its **Business details** (its Business name, registration number, address and footer note as the studio has set them, with the prefix), the studio's contact email (its reply-to address), the member's name and email, its **Bill to** where the Purchase has one, what was bought line by line, anything a Promotion or Promo Code took off, the total paid and every payment that paid it. All of it is copied onto the Receipt when it is issued and never recomputed, so a renamed package or a member's new name never rewrites one. It shows exactly what the member was charged: no tax line, no GST, nothing added to or derived from the total. Never edited, voided or deleted; a Refund only stamps it refunded. A Complimentary Package with no sale behind it, an Open Purchase, an Abandoned Purchase and a migrated Purchase have none. Not the payment provider's receipt, which is one per charge and is not the studio's document.
_Avoid_: invoice, tax invoice, bill, statement, payment receipt

**Billing details**:
One of a member's saved name-and-address sets that a Purchase is billed to (`client_billing_details`, #399): a name — their own, or a company's, as free text — and a postal address of line 1, line 2, city, state, postcode and country (two letters, Singapore when not given). A member keeps at most **three** at a studio, held by the service under a lock on the member's row, and **one** of them is the default while they have any: their first becomes it, making another the default unsets the old one, and deleting the default hands it to the most recently added set left. They are the member's own at one studio, as their login is: another member's set, or one saved at another studio, is not found. Managed from the member's account. Kept here, never at the payment provider. A Purchase copies the set it is billed to, so editing or deleting one never changes what was already bought, and deleting is a hard delete.
_Avoid_: billing address (it is a name too), billing profile, address book, invoice details

**Bill to**:
The Billing details a Purchase was opened with, as copied onto it (`purchases.bill_to`, #401) and from it onto its Receipt (`receipts.bill_to`): the name and the address, never a reference to the set, so editing or deleting the set afterwards changes nothing already bought or issued. The member picks the set at checkout, and every member purchase needs one, free ones included (#402), except a **trial**, free or paid, group or private, which may name none (one bought with the Cross-Location Add-On still needs it); a part-paid Purchase resumed later keeps the Bill to it was opened with. A Receipt shows it under "Bill to" with the member's email. A trial that named none, and a Purchase no member checkout opened — every one before #401, a backfilled Receipt's, the legacy webhook fallback's, an import's — has no Bill to, and its Receipt's "Bill to" shows the member's name and email alone.
_Avoid_: billing address, invoice to, sold to, customer

**Payment Account**:
A studio's own account with the payment provider, opened by the studio itself, that its members' payments are created directly on. Money lands in the studio's balance, the studio's name appears on the statement, and the studio's balance carries its own Refunds and chargebacks. The studio hands the platform the credentials to it, and every call on that studio's behalf — a checkout, a refund, a receipt lookup — is made against that account with them. There is no platform account in the middle: the account *is* the studio's, so it is not a connected account, a sub-account or anything the platform operator can create on a studio's behalf. A Tenant that has supplied no credentials takes **no online payments**: its checkouts are refused (`payments_not_configured`) and only $0 purchases, which never reach the provider, go through. There is no platform account to fall back to (`docs/adr/0007-every-studio-sells-on-its-own-account.md`).
_Avoid_: connected account, merchant account, sub-account, Stripe account, seller account, payout account

**PayNow Payment**:
A checkout the member pays by scanning the studio's own PayNow QR, so the money goes straight into the studio's bank account and no provider sees it. The member says they have paid (`submitted`, shown as "Pending confirmation"), which grants nothing: the Purchase stays open until an Admin finds the money and confirms it, and that confirmation is what records the payment and grants what was bought. An Admin who cannot find it marks it not received, with a reason the member sees. Until an Admin decides, the member can cancel it, whether or not they said they paid; an Admin can still confirm one they said they paid if the money turns up. An Admin can undo a confirmation made by mistake while the member has used none of what it granted: that sale is closed as refunded, and the PayNow Payment waits on staff again under a new Purchase. It needs no Payment Account, has no Account of Record, and is always the whole price, never a Part Payment. Its Refund is money the studio sends back itself, which the app only records. PayNow is never offered on Stripe's page (`docs/adr/0016-paynow-is-paid-to-the-studio-and-confirmed-by-staff.md`).
_Avoid_: manual payment, offline payment, bank transfer, PayNow claim

**Payment Credentials**:
The secret key and webhook signing secret of a studio's Payment Account, held by the platform on that studio's behalf. The studio supplies only the key; the platform creates the webhook endpoint on its account with it and keeps the signing secret Stripe returns. Stored encrypted, never logged, never returned by any route, and never present in an error or an exception report — so after they are set, the only facts anyone can learn about them are that they exist and which account they name. Only the super portal can set or replace them, and nothing anywhere can read them back. They are not a login and not a Tenant's identity: they open one studio's money and nothing else.
_Avoid_: API keys, Stripe keys, secrets, tokens

**Account of Record**:
The Payment Account a particular payment was taken on, recorded on the payment itself and never afterwards changed. It answers a different question from "which account does this studio sell on?" — the same answer until a studio is moved, and a different one forever after, because no provider will hand a payment intent from one account to another. A studio that moves therefore keeps its history on the account it sold on before, readable and reportable here indefinitely, and a single Purchase can hold payments with two different Accounts of Record — one card before the move, one after. Every provider call about an existing payment — a Refund above all — is made against its Account of Record, not against the studio's current credentials. A payment whose Account of Record is the platform operator's former account (recorded as none) cannot be returned through the app — the app holds no key for it — and is refunded from the Stripe dashboard instead (`payment_on_platform_account`); nor can one whose Account of Record the studio has since replaced (`payment_on_replaced_account`). Either refuses the whole Refund before any payment goes back.
_Avoid_: original account, old account, source account, charge account

**Stripe Fee**:
What Stripe kept of one payment that went through it, tax on the fee included, as Stripe's own balance transaction states it: read, never worked out from a rate. It is there up to an hour after the payment, and a payment without one is "not recorded", which is not the same as a fee of S$0.00. Some never get one: a payment on an account the studio no longer supplies, or one Stripe settled in another currency. Stripe keeps it when the payment is refunded, so a Refund leaves it as it is. Money that did not go through Stripe has none, and what Stripe charges for a Dispute is not part of it.
_Avoid_: processing fee, transaction fee, commission, platform fee

**Saved Card**:
A card a member chose to keep while paying, so a later Purchase — or the second instalment of a Part Payment — is picked from a list instead of typed out again. Kept by the payment provider, never by this platform, which holds only a brand, the last four digits and an expiry so a member can tell their own cards apart. Saved only when the member ticks the box: a card is never kept because somebody did not notice one. It is always picked by the member on the provider's own page, with them watching; nothing here can charge one on its own, so it is not a card on file, a stored payment method for billing, or anything that could produce a charge the member did not start. Removing one stops it being offered again and touches no payment already made with it.
_Avoid_: card on file, stored card, payment method on file, token, vaulted card

**Provider Customer**:
A member as the payment provider knows them, and the thing a Saved Card is actually saved against — which is why an email address alone could never keep one. It belongs to a Payment Account and means nothing on any other, so a member has one per account their studio has sold on: a studio that moves leaves its members' old Customers behind exactly as it leaves its payments behind, and the first checkout on the new account makes each member a Customer there. It is not a member's account, their login, or anything they ever see a name for. It is deleted outright, at the provider, when a member is permanently deleted — the studio's payments are its accounts and stay, but the person does not.
_Avoid_: Stripe customer, billing account, payment profile, member record

**Money Event**:
One thing that moved money, or that owes money, on the day it happened. A purchase, a Refund, a session's Instructor Pay, or a Manual Entry. Every figure the studio reports is a sum over Money Events; there is no separate stored total. Each is filed under an **Entity** (or under none), read live from the current catalogue rather than stored on the event: a package sale by its package, a Refund by what its Purchase bought, a corporate sale by its corporate package, Class pay by the class's Class Type, PT session pay by its request's Class Type else the package that paid; workshops, merch and manual entries are in none.
_Avoid_: transaction, ledger entry, line item, record

**Type**:
What a Money Event was, in the studio's own words — Credit, Unlimited, Trial, PT Package, Add-on, Workshop, Corporate, Merch, Class, PT Session, Manual, Refund. A different axis from the event's `kind`, which says which table the row came from and whether an admin may edit it: two kinds can share a Type (a Workshop ticket sold and the instructor paid to teach it), and one kind splits across several (a purchase is a Credit, an Unlimited, a Trial or a PT Package). Trial means a group **Trial**, a Credit Bundle or Unlimited one, filed under Classes; a PT trial is a PT Package, so it files under Personal training. Carried on the event, because only the query that read the row knows it.
_Avoid_: category, product type, kind

**Counterparty**:
The one person a Money Event is with — the member who paid, or the instructor being paid. One per event, never both: which side of the studio they stand on is what Type says, so the two never need their own columns. Called `party` on the event, `user_name` on the wire, and shown as **User**.
_Avoid_: client, customer, payee, recipient, both parties

**Sold by**:
Called `processed_by` in the code, the API and the database, which keep the older name. Who a sale is credited to: the customer, or one staff member. A sale the customer made themselves (by card, by PayNow in the app, or a free item) is theirs without anybody saying so, and reads **Self-purchase**, not their name again; a picker offers it as "Self-purchase (customer)". Staff adding a **Staff Sale** must choose, and nothing is chosen for them. A sale staff added before they were asked, or one imported, is **Not set**, which means nobody recorded it, not that nobody did it. An admin may correct any of them, to its customer or to anyone who works or has worked at the studio, and never back to Not set; each change is in the audit log. A Refund goes by its sale. Instructor pay is not sold: a class, a private session or a workshop was **Taught by** its instructor, and extra pay or a deduction says **Instructor**. Where sales and pay share a column or a filter, as in Report and its export, it is **Staff**. It is not who typed the sale in, which the audit log keeps and the export has as **Recorded by**, nor who checked the money of a PayNow sale had arrived, which its details show as **PayNow confirmed by**: whoever confirmed the PayNow Payment, or, for PayNow taken at the desk, whoever recorded the sale.
_Avoid_: conducted by, processed by, added by, seller, cashier, handled by

**Variant**:
Which one of the Type — "Bundle of 10", the workshop's name, the merch item's title, the class's name. Null where the Type is the whole story: a Refund (which names what it returned apart, `refund_of`), a Cross-Location Add-On.
_Avoid_: description, label, item, product name, SKU

**Sale Category**:
What the studio sells, grouped as an owner groups it: Classes, Personal training, Workshops, Corporate, Merch. Coarser than Type on purpose — Credit, Unlimited, Trial and the Add-On are four products and one question. Only money-in events have one.
_Avoid_: revenue stream, segment, product line, bucket

**Instructor Pay**:
What one instructor is owed for one session they taught, main or supporting. It belongs to the session's date, not to the date the studio hands over the money — the platform does not know when that happens. An Admin can change who taught a class after it has started or ended, the one part of a started class that can still be edited, and what is owed is then owed to the new person: at the amount sent with them, else Unpriced.
_Avoid_: salary, wage, payroll, fee, rate

**Manual Entry**:
An amount owed to an instructor that no session accounts for — a bonus, a correction, a one-off — or, below zero, a deduction for what they were overpaid. It carries its own date and its own words, and it totals exactly like Instructor Pay.
_Avoid_: adjustment, bonus, ad-hoc pay, override

**Unpriced**:
A session whose Instructor Pay has not been decided. It is not pay of zero, so it is excluded from every total and counted separately — a total that quietly treated it as free would understate what the studio owes.
_Avoid_: unset, empty, zero, null, missing pay

**Unattributed**:
A Money Event the platform cannot place at a Location, because nothing about it records one. Every class pack, PT pack and trial is bought without a Location; only an Unlimited Plan carries its Home Location. Naming the gap keeps it visible instead of silently dropping the money from a Location's figures.
_Avoid_: unknown, other, global, studio-wide, n/a

**Gross**:
The sum of List Price across every purchase in a period, before any Promotion or Promo Code. What the studio would have taken at catalogue prices.
_Avoid_: revenue, sales, turnover, top line

**Revenue**:
What the studio kept of its sales in a period: Gross, less the money taken off by Promotions and Promo Codes, less Refunds. Less Instructor Pay it is Net. The same figure is split by what was sold, and by whether the money went **through Stripe** or not, which is who took the payment and not the name of the method: PayNow can be either.
_Avoid_: income, takings, turnover, collected

**Net**:
Gross, less the money taken off by Promotions and Promo Codes, less Refunds, less Instructor Pay. It is not profit — it excludes rent, wages other than instructors', and what the payment provider keeps.
_Avoid_: profit, margin, bottom line, earnings, take-home

**Profit**:
Revenue less Expenses, which are Instructor Pay and Stripe Fees: every cost the platform knows, and never rent, salaries or anything else the studio pays. The word staff read, always with a line saying what is not in it. Net is the same before Stripe Fees.
_Avoid_: earnings, margin, take-home, bottom line

### The trial funnel

Three questions about the same person, read on Customers rather than on Finance: it is a question about a client, not about a period.

**Trial Funnel**:
Of the members who bought a **Trial** of any type: how many attended, and how many went on to pay. Lives behind the Customers page's Trials filter and is counted from the rows that filter shows.
_Avoid_: trial report, conversion funnel, trial pipeline, leads

**Trial Attendance**:
Classes a member attended **on their trial** — bookings paid for by the trial package itself. Attendance on any later package is somebody else's number: a member who skipped their trial and came back months later on a bundle turned up zero times, and zero is the follow-up signal.
_Avoid_: attendance, visits, check-ins, sessions used

**Converted**:
A member who has paid for a package that is not another trial — ever, not "after the trial". A second trial is not a conversion, a comped grant is not a conversion (nothing was paid), and someone who bought a bundle before trying a new class is already converted. Read for one Entity, it asks the same question inside that Entity: a member who paid for a Yoga bundle and then took a Pilates trial is not converted in Pilates until they pay for a Pilates package.
_Avoid_: upgraded, retained, activated, signed up, won

### Schedule

**Class Series**:
A weekly repeating class, defined once — Class Type, weekday, start and end time in the Tenant's own timezone, instructors and their pay, Location, Room, capacity, credit cost, a first and a last date, and dates to leave out — that creates an ordinary class for every week in its range. A class created by a series is a class in every respect: it is booked, edited, cancelled and restaffed on its own, and changing one never changes the others. The series only records where the class came from and makes more of them: it is **extended** to a later last date (never creating a second class on a date it already has) and **ended** from a date (its unbooked classes from then on are cancelled; booked ones are left for the admin to cancel, which refunds). Both creating and extending are previewed first — every date with its clash result — and commit all or nothing. An Admin or an Instructor creates one; an Instructor's is always their own — they are its main instructor, with no supporting instructors and Instructor Pay left Unpriced for an Admin to set. Extending and ending are Admin only.
_Avoid_: recurring class, repeating event, template, schedule rule, recurrence

**Online Seat** / **Buffer Seat**:
A class's two kinds of seat (`bookings.seat`, counted only by `services/bookings/seats.ts`). An Online Seat is one of `capacity_online`, taken by a member booking themselves, by a Promotion, or by staff booking a member while one is free — even with members waiting; a staff booking in an Online Seat is an ordinary one, and cancelling it frees an Online Seat that promotes as usual. A Buffer Seat is one of `capacity_buffer`, filled only by staff booking a member once every Online Seat is taken — the studio's reserve for a full class. Staff "Add member" and the Waitlist's "Add to class" take seats in the same order: Online, then Buffer, then (admin only) Overbook. **Attendance Capacity** is their sum — the most people the roster holds. An **Overbook** is an admin's booking past both. A **No-show** keeps the seat they were booked in: it was held for them, so it still counts. The waitlist is not a seat.
_Avoid_: max capacity, total capacity, spots (outside the member app, where `spots_left` means free Online Seats)

**Recorded after the fact**:
Staff adding what already happened: a class created after it ended (they say yes to "this is in the past"; a Class Series cannot), a corporate session scheduled for a past time, a member added to a class, from its waitlist or not, or a workshop place sold once the workshop is over. It is the same thing as any other, with the same money, seats, clashes and pay, and nobody is sent a "you're booked", reminder or assignment notice for it. A class recorded by mistake can be cancelled by an Admin once nobody is on it; any other ended class cannot. Members can never book, join or buy in the past.
_Avoid_: backfill, backdated booking

**Cancellation Window**:
How many hours before a class starts a member's cancel stops returning the credit — a cancel inside it is a **Late cancel** — the class's Waitlist closes, and Promotion stops. `cancel_deadline` on a member's booking is the instant it opens (the class's start on a **Moved class**'s). There is one for every class: the studio's class window on Global Policy (`class_window_hours`, `services/policy/cancel-window.ts`). A class or Class Series carries none of its own (a per-class one, #313, was removed; its `cancel_window_hours` columns are unread and dropped in a later deploy). It is read when the member acts, not when they booked, so an edited window applies to bookings already made. PT sessions have one studio-wide window of their own, never per session.
_Avoid_: cancellation deadline, notice period, cutoff, booking window

**Late cancel**:
A member's cancel of a class inside its Cancellation Window, before the class starts (#318). It goes through — the place is freed — but the credit is kept (`refund_outcome` `forfeited`, or `n_a` when an Unlimited Plan spent nothing), it is recorded with `was_within_window` false, and it counts toward the Cancellation Cap. Once the class has started a member cannot cancel at all (`class_started`). A PT session has no late cancel: inside its window the member is refused. The admin member profile's "Late cancels" count is every booking whose **Booking status** is Late cancel, so it takes in over-cap cancels and a staff cancel's Keep credit too, and an Unlimited Plan's late cancel, which had no credit to keep: a private session's kept session is not counted (#352), nor is one whose credit staff have returned since (`cancellations.late_cancel` false), which the member then reads as "Credit returned". Returning it changes nothing else about the cancel: it is still the member's own and still counts toward the cap. One staff **Brought back** is no cancel any more, and counts toward neither. The member sees it on their **Cancelled** tab the moment it is made, reading "Late cancel · credit kept" (#349); a staff cancel is never shown to the member as their Late cancel.
_Avoid_: late cancellation fee, no-show (a no-show never cancelled)

**Moved class**:
A class whose **start time** the studio changed. Every booking confirmed at that moment (`bookings.class_moved_at`, stamped by `updateClass`) is free for its member to cancel until the class starts: the credit comes back inside the Cancellation Window and past the Cancellation Cap, the cancel is not a Late cancel, and it does not count toward the cap. It stays free however small the move and even if the class is moved back. A new Location, room, instructor or end time alone does not do it, and nor does a booking or a Promotion made after the move: that member accepted the new time. `was_within_window` is still recorded truthfully, an Unlimited Plan's outcome is still `n_a`, and staff cancels are unchanged. Classes only: not private sessions, workshops or ClassPass bookings.
_Avoid_: rescheduled booking, free-cancel flag

**Cancelled tab**:
The member's list of every booking they hold that was cancelled, from the moment it is cancelled, whatever the session time, newest cancellation first — a class (`GET /me/bookings/cancelled`, #349), a private session request or a seat the member left, a workshop place, a corporate request (#351). A PT request that **expired** unscheduled is on it too, cancelled by nobody. Past holds only what was held — attended, or a **No-show** (staff marked the member absent). Every cancelled card says **when** it was cancelled, **who** cancelled — the member (`You`) or **the studio**, which is every cancel that is not the member's own: a Staff cancel, a whole-class cancel, a Void, a Package rule change — and **one outcome line**, all three from one **cancellation summary** (`services/bookings/cancellation-summary.ts`) so member and staff reads cannot word one cancel two ways. Staff read the same summary on the admin member profile's own Cancelled tab and a class roster's Cancelled section (#352), where "the studio" is split further: the named staff member, or **Automatic** — the studio's machinery (`source` `system`: a Void, a Remove, a Package rule change, a PT request's expiry). A Waitlist leave is not a cancellation and is never on it.
_Avoid_: cancelled history, cancellation log (for the member's tab)

**Staff cancel**:
A staff member cancelling one member's class booking from the portal (#320): an admin on any class, an instructor on a class they lead. The staff member always chooses — **Return credit** (back to the package that paid) or **Keep credit** (`forfeited`, recorded as a late cancel) — and neither the Cancellation Window nor the Cap decides for them. From the attendance table the two are the **Booking statuses** Cancelled and Late cancel, and a marked booking can go straight to either, its mark taken back in the same step; any other cancel of an attended booking is refused (`booking_attended`). It never counts toward the member's Cancellation Cap; its `cancellations` row (`source` `admin` or `instructor`, and `cancelled_by_staff_id` naming who) still records whether it came inside the window. A booking that spent nothing is `n_a` either way. The same holds for every cancel a staff member makes (#350): a whole-class cancel records each booking's real `was_within_window`, and an instructor cancelling a PT session they run is recorded as `instructor`, as removing a member from one is. A cancel the studio's machinery makes — a **Void**, a **Remove**, a **Package rule** change — is not a staff cancel: `source` `system`, no staff member named. Rows written before #350 name nobody and are read as the studio's.
_Avoid_: force-cancel, admin override

**Cancellation Cap**:
How many of a member's own cancellations in a rolling cycle return the credit or session — `cancel_cap_count` per `cancel_cap_cycle_days` on Global Policy, one count shared by classes and PT, Late cancels included; staff cancels, no-shows and a member's cancel of a **Moved class** never count. An in-time cancel past it goes through with the credit kept. The studio can switch it off (`cancel_cap_enabled`); then every in-time cancel returns. Cancels are recorded either way, so switching it back on counts the ones already inside the cycle. A new studio starts with it on at 10 per 30 days.
_Avoid_: cancellation allowance, free cancels, cancel limit

**Booking ban**:
A number of days, 1 to 365, for which an Admin stops a member booking for themselves (`services/clients/booking-ban.ts`): a class, a class's Waitlist, a private session request and a workshop place are each refused `booking_banned`. The member keeps their account — they sign in, cancel what they hold and may buy a package — and staff may still book them. Bookings already made stand; a place in a Waitlist is kept, and a Promotion passes over it until the ban ends. It ends by itself, or when an Admin lifts it; banning again counts the new days from now. The reason an Admin notes is for staff: the member app never shows it, though it is in a member's data export with the rest of their record. Nothing bans a member automatically. It is not a **block**, which ends the member's sign-in altogether, and a ClassPass booking is ClassPass's, so a ban does not refuse one.
_Avoid_: suspension, freeze, pause, block, blacklist

**Package rule**:
Which catalogue class packages may pay for a class (`services/schedule/package-rules.ts`): **accepts all** — the default, and what every existing and imported class has — **only these**, or **all except these**, naming exact catalogue Unlimited Plans, Credit Bundles and Trials, archived ones included so a package members still hold can be named. Never a kind ("all Unlimited Plans") and never a Class Type default. Its mode is on the class row and the packages it names are rows of `class_rule_packages`; a Class Series carries one as a template (`class_series_rule_packages`) and copies it onto every class it creates, extends included, as it copies the Cancellation Window — editing one class's rule never reaches back. "Only these" naming nothing is refused (`package_rule_empty`), as is naming a PT or corporate package or another Tenant's (`package_rule_invalid_package`). Admins and Instructors set it on the classes they schedule, Admins also on the class editor. A package the rule refuses is not **Eligible** (`not_accepted`), on every path that chooses a payer. **Changing** the rule on a class that has bookings cancels the bookings paid by a package it no longer accepts — only those, and never one already checked in — through the single-booking cancel with the studio-initiated reason `package_rule_changed`, recorded as a `system` cancel naming no staff member: the credits go back, the seat is offered to the Waitlist, it does not count against the member's cancellations, and the member is emailed `class_rule_cancelled`. Staff see how many first (`preview`).
_Avoid_: package restriction, allowed packages, whitelist, blacklist, eligibility rule

**Waitlist**:
The ordered line of members waiting for an Online Seat on one full class (`waitlist_entries`, `services/waitlist/`), capped at the class's `capacity_waitlist`. Order is join time; a position is counted, never stored. Joining costs nothing — it only checks the member could pay — and is refused once the class is inside its Cancellation Window. Leaving is not a cancellation. The line is **open** when the studio's `waitlist_enabled` switch is on, the class is active and outside the window, and the line has room. Classes only; workshops and PT sessions have none in v1.
_Avoid_: queue entry as a booking, waitlisted booking, standby

**Promotion** (waitlist):
Booking the head of a class's Waitlist into a freed Online Seat, automatically, inside the cancel that freed it or the edit that added it (a class's online seats raised) — only outside the Cancellation Window, so the promoted member can always still cancel free. The **Default payer** is chosen at that moment, exactly as for a booking nobody picked a package for; a member with nothing **Eligible** is skipped and stays in line. The promoted booking is an ordinary booking. A freed Buffer or Overbook seat never promotes. Not to be confused with a **Promotion** in § Discounts (a price offer).
_Avoid_: offer, claim, auto-book

**ClassPass booking**:
A class booking ClassPass sold and paid for (`bookings.source` `classpass`, #407), recorded on the studio's own class so the door works from one roster. Every other booking is `direct`. It carries ClassPass's reservation ID, unique within the Tenant, so one reservation books once. It is made by the booking path's ClassPass payer (`classPassBookClass`, `services/bookings/book.ts`): no package pays, no credit is spent, no Credit movement or Purchase is written and no finance figure moves. It takes seats in the staff order — Online, then Buffer — and never an Overbook seat: past both, the member goes into the class's line as a **ClassPass waiting entry**. (ClassPass bookings holding an Overbook seat from before that rule are still flagged in the bell, linked to the class.) It is recorded on a class that has already started, booked over a clashing booking of the member's, withdraws the member's waiting Waitlist entry for that class (as their own booking of it does, `settleWaitingOnBooking`), and sends the member nothing. Staff cancel it like any other, with no credit to choose about (`n_a`). Admins and Instructors see a ClassPass badge on it on the roster, and Admins on the member's profile. Admins see every one on the ClassPass page's Bookings tab, upcoming or from the last week.
_Avoid_: aggregator booking, external booking, partner booking

**ClassPass waiting entry**:
A ClassPass booking that found its class full, waiting in the class's line instead (`waitlist_entries.classpass_reservation_id` set, unique among live entries in a Tenant; the email's outcome is `waitlisted`). ClassPass already promised the member a spot, so none of the line's join rules apply to it — the studio switch, the Cancellation Window, the line's size, a package, a clash — and nobody is emailed. It sits in the line in arrival order like any entry and staff work it from the class page's waitlist panel (`source: classpass`, payment status `classpass`). When it gets a seat — automatic promotion or staff's Add to class — it becomes a ClassPass booking with its reservation ID: no package, no credits, New, and no promotion email. ClassPass's cancellation for its reservation withdraws it. Once it has left the line, a repeat of its booking email does not queue it again; only an Admin booking it from ClassPass review does. The ClassPass page lists it among the ClassPass bookings as a waitlist row until it is promoted (then its booking is listed instead).
_Avoid_: ClassPass overbooking, ClassPass waitlist booking

**New ClassPass booking**:
A live ClassPass booking, on a class that hasn't ended, that no Admin has confirmed yet (`bookings.classpass_confirmed_at` null). It is already on the roster with its seat held; confirming only records that an Admin has seen it (`classpass_confirmed_at`, `classpass_confirmed_by_staff_id`, `services/classpass/bookings.ts`), and books, cancels or sends nothing. One an Admin books from ClassPass review is confirmed by them as they book it; one the import places, by itself or when an Admin maps a location, starts New. New bookings count on the ClassPass sidebar badge and never in the bell.
_Avoid_: pending ClassPass booking, unapproved booking (nothing waits on the confirm)

### ClassPass import

**ClassPass address**:
A studio's private inbound email address, `<token>@<CLASSPASS_INBOUND_DOMAIN>`, that the studio's Gmail forwards ClassPass's emails to (#409). The token is random, never the Slug, and is the only thing that names the studio: the Resend webhook finds the Tenant from it (`tenant_for_classpass_token`, migration 0122), so it is unique across the platform. An Admin can regenerate it, after which the old address belongs to no studio and mail to it is dropped; a studio restored from an archive gets a new one. Every email that reaches it is kept with its outcome (`classpass_inbound_emails`), once per Message-ID. Only mail whose From holds one address, `noreply@info.classpass.com`, with a passing DKIM verdict (which Resend gives only for that address's own domain) is trusted; anything else is kept as `refused`. Gmail's own forwarding confirmation is not imported: its code is shown on the ClassPass page.
_Avoid_: inbound address, forwarding email, ClassPass inbox

**ClassPass location mapping**:
A studio's own row saying which of its Locations a name ClassPass writes in its emails means (`classpass_location_mappings`, #410), written by an Admin on the ClassPass page; nothing is seeded. ClassPass spells one location more than one way (`<Studio>-<Location>`, `<Studio> - <Location>`, an en dash, a name cut short to `<Studio> -`), so the name is stored normalised — lower case, single spaces, every dash `-` with a space either side (`normaliseClassPassLocation`, `services/classpass/location-name.ts`) — and is unique per studio in that form; the import normalises an email's name the same way to find it. A mapping names a live Location of the studio's own: an archived, deleted or other studio's Location is refused.
_Avoid_: location alias, ClassPass venue

**ClassPass review**:
The ClassPass booking emails the import could not place, listed on the ClassPass page until an Admin closes each one (#413). An item is open while its kept email's outcome is `review` or `unparsed` and it has no `resolved_at`; it carries its reason (`unparsed`, `unmapped_location`, `no_class`, `ambiguous_class`, `class_cancelled`, `client_deleted`, `already_booked`), what was read from the email, and the email itself. An Admin closes it by **booking it into a class** they pick — the same ClassPass booking path the import takes (`placeClassPassBooking`), the member found by email or created, the reservation ID kept, a reservation already booked refused — by **dismissing** it, which books nothing, or, for an unmapped location, by mapping that location from the item, which saves the ClassPass location mapping and runs the import again on every open item from that location: those that now place are booked and closed, the rest stay open with their new reason. Creating a class (one, or a Class Series, or extending one) runs the import again the same way on the open items whose location maps to its Location and that name a start of one of the classes made, on the studio's clock, once the creation has committed, closing those that now place in the creator's name; not while the import is off. A reservation the member cancelled on ClassPass is never booked by either: its cancellation email closes the open item (`noop`, resolved by nobody), and running the import again closes, unbooked, an item whose cancellation had already arrived. An Admin picking a class for it still books it. Booking an item into a full class makes a ClassPass waiting entry and closes it `waitlisted`. Closing records who and when (`resolved_by_staff_id`, `resolved_at`). A dismissed item keeps its outcome and can be **restored**: it is open again, and the import runs on it once more; not one the member has since cancelled on ClassPass. An item is at the live Location its ClassPass location maps to, and at every Location when it has none.
_Avoid_: ClassPass inbox, failed imports, exceptions queue

**ClassPass roster check**:
The comparison of ClassPass's `ClassPass Daily Roster` email — per listing, each upcoming class with the names of the members coming, with no year, emails or reservation IDs — against the ClassPass bookings held on those classes at the mapped Location (#415, `services/classpass/roster.ts`). It shows each difference on the ClassPass page, "On ClassPass, not on roster" or "On roster, not on ClassPass", and changes nothing: a roster never books or cancels. Worked out whenever the page is read, from the last week's rosters, so a booking email that arrives after the roster settles its difference.
_Avoid_: roster sync, roster import

### Check-in

**Check-in**:
Marking a member `attended` on a class or PT session they booked (`services/bookings/check-in.ts`). Three ways in, one set of rules: front desk **scans** the QR in the member's app, **types** the booking code printed under it (`RT-XXXXXX`, any case), or **ticks** the roster by hand. The code alone names the member and the session, so there is no wrong session to pick. Idempotent: a second scan answers "already checked in" and writes nothing, and the first scan stays the record (`check_ins.method`). A code from another Tenant is simply not found. An Instructor checks in their own sessions only. Workshops are not checked in. A scan refused for a booking that was found is kept as that booking's **Scan refusal** (`scan_refusals`, the latest only), so the member's open QR can say so.
_Avoid_: attendance marking, sign-in, arrival

**Check-in Window**:
How early check-in opens — the Tenant's `check_in_opens_minutes_before` on its policy row, so a member who arrives ten minutes early is ticked at the door. The Check-in desk lists a session from the moment its window opens, even one that starts after the Tenant's midnight. A scan also closes with the session's own day in the Tenant's timezone; a manual tick never closes, because cleaning up a roster afterwards is what it is for. It bounds the scan and the older tick alone: on the attendance table staff may choose Attended or No-show at any time, and the window only says when Attended stops asking first (**Booking status**).
_Avoid_: grace period, early check-in, arrival window

**Booking status**:
The one word the attendance table shows for a class or private session booking, and what staff may change it to now (`services/bookings/status.ts`, the studio owner's design, January 2027): **Booked** (held, and nobody has marked it), **Attended**, **No-show**, **Late cancel**, **Cancelled**. It is read from what the booking holds and never stored on it. Late cancel is any class cancel that kept the credit — the member's **Late cancel** or over-cap cancel, or a **Staff cancel**'s Keep credit — and a late cancel that had none to keep (an Unlimited Plan); every other cancel is Cancelled, and a private session's always is. On a class staff may change any to any other, at any time; one service decides what each change does and the portals only word it. Late cancel and Cancelled are a Staff cancel that keeps or returns the credit, and a Late cancel made Cancelled returns its credit once. A cancelled booking made Booked, Attended or a No-show is **Brought back**. A ClassPass booking is never a Late cancel, a private session is cancelled from its own page and never brought back, a cancelled class's bookings stay as they are (but for returning a Late cancel's credit), and a workshop place has no status.
_Avoid_: attendance state, check-in status, booking state (`bookings.state` is one of the facts it is read from)

**Brought back**:
A cancelled class booking, Cancelled or a Late cancel, that staff made Booked, Attended or a No-show again (`services/bookings/bring-back.ts`). It is the same booking, with its code, its QR and its **Status history**. It takes a place as any staff booking does, an Overbook seat only by an Admin who was told, and never beside another booking the member holds on the class. A credit its cancel returned is taken again from the package that paid, a `booked` **Credit movement** naming the staff member; one a Late cancel kept is not taken twice. A package that covered the class and has ended since still gives it. Where the package can't pay (ended before the class, **Voided**, too few credits, on hold, or none recorded) it comes back all the same and spends nothing (`credits_or_sessions_used` 0), so a later cancel returns nothing; brought back again once the package can pay, it is charged then, and moved to another package (**Package change**) it costs what it was last charged. A blocked member's is brought back only once the class has started. Its `cancellations` row goes, and with it the cancel's count toward the Cancellation Cap and the profile's late cancels; who cancelled it stays in the Status history. A Cancelled booking made a Late cancel is charged the same way and is not brought back: it takes no place and keeps its `cancellations` row.
_Avoid_: restored, reinstated, rebooked (a new booking), uncancelled

**Status history**:
Every change of a booking's status, in order (`booking_status_changes`, `services/bookings/status-history.ts`): from what to what, how (**QR scan**, **Booking code**, **Manual**, **Client app**, **System**), who (the client, a named staff member, or the system) and when. Written in the same transaction as the change by every path that makes one — a scan, staff by hand, the member's cancel, a whole-class cancel, a **Void**, a class moved to a time its early marks do not hold for, a waitlist **Promotion**, a ClassPass email — and never edited. It goes with the booking when the member is deleted. Nothing was written for earlier bookings: theirs is read from their check-in, cancellation and **Credit movements**, and where those name nobody it names nobody, an imported visit included. It does not replace the **Credit history**, which is a package's.
_Avoid_: audit log (`audit_log` records which route staff called), activity, timeline

### Staff leave

**Leave Request**:
A staff member's application to be absent for one or more dates, of one Leave Type. It belongs to the person, not their role: an Admin files one exactly as an Instructor does, and an Instructor promoted to Admin keeps every request and balance they had. Any Admin decides any request, their own included.
_Avoid_: leave, absence, time off, holiday

**Leave Type**:
Annual, medical or study. The three are entirely separate — days never move between them, and each has its own Assigned Days on the staff member's profile.
_Avoid_: leave category, leave kind, study leave allowance

**Leave Year**:
The calendar year a Leave Request counts against, fixed at submission from its first date. Recorded on the request so that changing a number later cannot rewrite a past year.
_Avoid_: leave period, entitlement year

**Assigned Days**:
The yearly figure set on a staff member's own profile, one per Leave Type — 14 annual, 14 medical, 7 study by default, changeable per person, Admins included. It is the input to next year's Pool, not the Pool itself.
_Avoid_: allowance, entitlement, quota, allocation

**Carried Days**:
Unused annual days moved into the following Leave Year, capped by a studio-wide limit. Only annual leave carries; medical and study days are use-it-or-lose-it.
_Avoid_: rollover, accrual, carry-forward, banked days

**Pool**:
Assigned Days plus Carried Days, for one staff member, one Leave Type, one Leave Year. The number leave is drawn from, fixed for the year once the year begins. An admin can move it; the only other thing that does is last year's pending annual leave being rejected or withdrawn after the year began, which gives back what would have carried.
_Avoid_: allowance, entitlement, grant, balance, budget

**Committed**:
Days on Leave Requests that are pending or approved. Both count — a pending request has already drawn down the Pool. There is deliberately no separate held or reserved state.
_Avoid_: held, reserved, on hold, provisional, soft-booked

**Taken**:
Days on approved Leave Requests only. What a staff member has actually used, as distinct from Committed.
_Avoid_: used, consumed

**Remaining**:
Pool minus Committed — what a staff member can still apply for. It can go negative when a Pool is lowered below what is already Committed, and it is shown negative rather than hidden.
_Avoid_: balance, available, left, unused

**Half Day**:
Morning or afternoon, costing 0.5 days, permitted only on a Leave Request covering a single date. The boundary is 13:00 on the studio's clock.
_Avoid_: partial day, AM/PM leave

**Supporting Document**:
One optional file a staff member attaches to a medical or study Leave Request — never to an annual one, which has nothing to evidence. JPG, PNG or PDF up to 5MB, handed back to admins and to the person who filed it through a short-lived signed link to storage; the CDN never serves one (backend-architecture.md §6c). One request holds one; a second upload replaces the first. Only a pending or approved request takes one: once a request is rejected, withdrawn, cancelled or revoked, an upload is refused, though a document already attached can still be opened.
_Avoid_: medical certificate, MC, attachment, proof

**Occupying**:
The property that makes an instructor unschedulable on a date. Pending and approved Leave Requests both occupy; everything else does not. Medical leave may be filed over sessions the instructor already holds: those stay theirs until an admin finds a substitute, and only new ones are refused. Leave occupies a person, never a room.
_Avoid_: blocking, unavailable, busy

**Leave Conflict**:
Two instructors an admin has declared cannot be away at the same time. Instructors only: an Admin is never in a pair, and a pair naming someone since promoted to Admin stays stored but refuses nothing. Unordered — naming them either way round is the same declaration, and the database enforces that rather than trusting a caller to normalise. It counts every Leave Type, because the point of the pair is cover and the studio has lost that instructor whatever the reason. It grants nothing and takes nothing away, and it is never retroactive: declaring a pair refuses their next overlapping request and leaves approved leave exactly where it is.
_Avoid_: cover group, pairing, no-overlap rule, blackout

**Leave Cap**:
The greatest number of instructors who may be on **study** leave at the same moment. The studio sets it. It is measured as a peak across instants, not a headcount over dates, so leave that never coincides never reaches it. It counts study leave only, across every instructor — counting all leave would make study leave nearly unobtainable. An Admin's leave neither counts toward it nor is refused by it, and an archived instructor's does not count either. Medical leave counts toward it and is never refused by it. Who may not be away *with whom* is not a headcount and is not this: that is a Leave Conflict.
_Avoid_: limit, quota, threshold, max concurrent leave

**Cover Group** — _removed 2026-08-17_:
Was one flat, studio-wide ticked set of instructors who covered each other. **Replaced by Leave Conflict**, which names specific pairs instead of one anonymous set. Do not use the term for new work; it survives here only so that a reader who meets it in an old commit or issue can find out what became of it. The survey behind the decision, including the option that was recommended and not taken, is `docs/archive/research-cover-group-ux.md`.

**Cover Group Leave Cap** — _removed 2026-08-17_:
Was the greatest number of Cover Group members who could be away at once, counting every Leave Type. **Removed with the Cover Group and not replaced**: a Leave Conflict is a pair, so "at most 2 of these 6 away at once" is deliberately no longer sayable. Leave Cap now means the Study Leave cap alone.

### The four ways a Leave Request ends

Each belongs to exactly one actor and one starting status. They are not interchangeable.

**Withdraw**:
The instructor abandons their own request while it is still pending.
_Avoid_: cancel, delete, retract

**Cancel**:
The instructor gives back their own approved leave, before it starts.
_Avoid_: withdraw, revoke

**Reject**:
An admin refuses a pending request. A reason is mandatory and is emailed to the instructor.
_Avoid_: decline, deny, revoke

**Revoke**:
An admin takes back leave they already approved, before it starts. Once leave has started it is permanent — there is no path that un-approves lived days.
_Avoid_: unapprove, cancel, reject, reverse
