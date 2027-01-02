# Booking System

A **multi-tenant** booking & management platform for yoga studios. One deployment of each app serves every studio; a studio is a **Tenant** — a row in `tenants`, never its own infrastructure — and every domain row carries a `tenant_id`.

**No studio is named anywhere in this repo, and none may be.** A studio's name, premises, branding and copy are rows it owns, written when it is created or restored through the super portal — not constants, not seed data, not comments. The only studios that appear in the code are the two invented fixtures the isolation tests run against (`northwind` and `acme`, in `be/src/db/seed/provisioning.ts`), which exist so that a missing `WHERE tenant_id = ?` has something to be visibly wrong about. If you are about to write a real studio's name into a file, the thing you actually want is a `tenants` / `tenant_settings` row.

## Tenancy

- **Shared schema, row scoping, Row-Level Security.** One Postgres database. `tenant_id` on all 66 domain tables, `NOT NULL` with no default. One more table carries it nullable: the sign-in audit log `auth_events`, whose null rows are the super portal's (`PLATFORM_ROWS` in `be/src/db/roles.ts`). The nine `staff` / `client` auth pool tables carry it too, `NOT NULL` but defaulting to the Tenant context, because Better Auth writes them itself: logins are per studio (`docs/adr/0006-per-studio-logins.md`). Postgres policies are the fail-closed backstop for a query that forgets to scope: `ensureTenantIsolation` (`be/src/db/roles.ts`) re-applies them to every table with a `tenant_id` on each migrate, so a new table is covered without a policy migration of its own. See `docs/adr/0002-shared-schema-row-level-security.md`.
- **The app must not connect as the table owner.** Postgres exempts superusers and owners from RLS, so the server connects as the non-owning `booking_app` role via `DATABASE_APP_URL`. `DATABASE_URL` (the owner) is for migrations and seeds only.
- **Tenant context is transaction-local.** `withTenant` (`be/src/db/index.ts`) sets `app.tenant_id` per transaction — session scope would ride a pooled connection into the next request.
- **The API's own hostname carries no Tenant.** The frontends read the slug from their hostname and send `X-Tenant-Slug`; the backend corroborates it against the browser `Origin` or the Tenant claim on the caller's session. See `docs/md/spec-tenant-resolution.md`.
- Domain glossary for these terms: `be/CONTEXT.md` § Tenancy. Plan and status: `docs/md/multi-tenancy-plan.md`.

## Structure

| Dir | What | Stack |
|---|---|---|
| `fe-client/` | Member-facing booking app, port 3000, hits `/api/v1/{me,public}/*` | Next.js App Router + Tailwind + shadcn/ui |
| `fe-portal/` | Staff app (admin + instructor), port 3001, hits `/api/v1/portal/{admin,instructor}/*` | same |
| `be/` | Backend | Hono (NOT Express) + Drizzle + Postgres + Better Auth (self-hosted, 3 pools) + Stripe + R2 + Resend (mail) |
| `cdn/` | Edge proxy fronting the R2 bucket at `cdn.reservetoday.app` | Vercel edge function (no framework) |
| `docs/md/` | Canonical specs | — |

BE layout: routes split by audience (`routes/portal/{admin,instructor}/`, `routes/client/`, `routes/public/`, `routes/webhooks/`), services by feature (`services/<feature>/`). Background jobs: `node-cron`.

## Spec docs (`docs/md/`)

`prd.md` (product requirements) · `fe-client-features.md` (source of truth for fe-client) · `admin-restructure.md` (source of truth for fe-portal) · `backend-architecture.md` (BE spine — stack, folders, DB schema, integrations, jobs) · `be-portal.md` / `be-client.md` (route surfaces) · `deployment.md` (Vercel + VPS deploy, envs, CORS, auth, CI settings) · `observability-runbook.md` (the host, logs, and reading a studio's production data for a support complaint) · `load-test-results.md` (how much load the host takes, and how to measure it again) · `performance-results.md` (what was slow in each app, before and after, and the benchmark) · `testing.md` (suites, and naming a test with its `test-scenarios.md` Scenario Inventory ID).

## Conventions

- Keep `fe-client/`, `fe-portal/`, and `be/` fully decoupled — no shared dependencies.
- No business logic in route files — routes do `auth → zod parse → call service → format response`. Domain rules live in `services/*` so admin and client paths can't drift.
- Schema changes go through PR review by both backend devs (single `drizzle.config.ts`, single migration history).
- Do not commit `.env` files or secrets. Adding/renaming a BE env var means updating `.github/workflows/deploy-be.yml`, `be/.env.example`, and `be/src/env.ts` together (see `docs/md/deployment.md`); a new `NEXT_PUBLIC_*` also has to be set in the Vercel dashboard.
- Docs go in `docs/md/` (markdown) or `docs/html/` (static). `docs/archive/` holds research notes and specs that have shipped or been superseded: history, not the current rules, so read the code or `docs/md/` over it. Two exceptions: the **domain glossary** for a context lives at `<context>/CONTEXT.md` (indexed by root `CONTEXT-MAP.md`), and **ADRs** live at `<context>/docs/adr/NNNN-slug.md` (root `docs/adr/` if the decision spans all three apps).
- **Production releases**: turn maintenance mode on only when the `main` run's `deploy` job starts, never while its tests run, and off once the new version is live and checked. A release that leaves `be/` alone needs none (`docs/md/deployment.md` § Maintenance mode around a deploy).
- **Commit messages**: no `Co-Authored-By: Claude …` trailers, no `🤖 Generated with Claude Code` lines.

## Testing

**Tests verify behaviour.** A failing test means the code is wrong until a human says the spec changed. So:

- **Never special-case inputs.** No branch that recognises a test's values (`if (email === 'member@northwind.test')`), no hard-coded return shaped to one assertion. Fix the general behaviour.
- **Never weaken a test to make it pass.** No skipping, loosening an assertion, rewriting an expected value to match what the code does, catching the error it checks for, or deleting the test. If you believe a test is wrong, stop and say so.

CI backs this up (`docs/md/test-guardrails.md`): it runs every suite on each PR, in the merge queue and on each push, and fails on a skipped test. A deleted test is caught in review, as any other diff.

**While working, run only what the change touches:** the test files for the code you changed, a typecheck (`npx tsc --noEmit`), and the frontend `npm run check` where a frontend changed. **Before a direct push to `staging` or `main`, run the full backend suite** (`npm run check` in `be/`: ~6 minutes in CI, longer on a laptop): on Node 22 with the checkout's own test database, a green full run predicts CI's `test` job (`docs/md/testing.md` § Matching CI locally). `make preflight` runs that and the rest of CI's checks for the apps you changed.

**Migrations only add.** A new migration that drops, renames or deletes fails CI unless it says why nothing running needs what it takes away (`be/src/db/migrations/README.md`, rule 0).

## Agent skills

### Issue tracker

Issues live in GitHub Issues on `Blueprint-Agency/booking-system`, driven via the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

The five canonical roles, used verbatim: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Multi-context — root `CONTEXT-MAP.md` indexes the contexts. Only `be/CONTEXT.md` exists so far; the frontends have none. See `docs/agents/domain.md`.
