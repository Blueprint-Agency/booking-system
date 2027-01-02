# Deployment

Both frontends ship to Vercel (one Vercel project each, Root Directory pointed at the subfolder); the backend ships to a self-hosted VPS via GitHub Actions.

| App | Target | How it deploys |
|---|---|---|
| `fe-client/` | Vercel project `booking-system` (Root Directory = `fe-client/`) | `main` → `https://{slug}.reservetoday.app` (wildcard `*.reservetoday.app`); `staging` → `https://{slug}.dev.reservetoday.app` (wildcard `*.dev.reservetoday.app`). Env vars: `NEXT_PUBLIC_API_URL`, `NEXT_PUBLIC_ROOT_DOMAIN` — set **twice**, once per scope (Production / Preview). `NEXT_PUBLIC_FARO_COLLECTOR_URL` (Grafana Faro collector for browser errors and Web Vitals) is optional; unset, the app sends no telemetry. Members sign in through the backend's Better Auth `client` pool, and so does a studio admin impersonating one, so nothing auth-related is set here. |
| `fe-portal/` | Vercel project `booking-system-admin` (Root Directory = `fe-portal/`) | `main` → `https://{slug}.portal.reservetoday.app` (wildcard `*.portal.reservetoday.app`); `staging` → `https://{slug}.portal.dev.reservetoday.app`. Same env shape as fe-client, with its own `NEXT_PUBLIC_ROOT_DOMAIN` (the `portal.` one) and its own `NEXT_PUBLIC_FARO_COLLECTOR_URL`. Staff and the super portal sign in through the backend's `staff` / `platform` pools, so nothing auth-related is set here either. |
| `cdn/` | Vercel project `booking-cdn` (Root Directory = `cdn/`) | Edge proxy fronting the R2 bucket at `https://cdn.reservetoday.app`. One env var, `R2_ORIGIN`, the bucket's `pub-<hash>.r2.dev` URL. No DNS record needed — the zone's `*` ALIAS already resolves the name. **Not Git-connected**: deployed with `vercel deploy --prod` from `cdn/`, not on push. |
| `be/` | bpvps2 (Docker) | Auto-deploy on push to `staging` **or** `main` (paths-filtered to `be/**`), **only after the backend test suite passes** — see [Tests gate the backend deploy](#tests-gate-the-backend-deploy). `.github/workflows/deploy-be.yml` builds the image, pushes to Docker Hub (`blueprintagency/booking-be`), SSHes to bpvps2 over Tailscale, writes `.env.booking-be` from the branch's GitHub Environment, and runs migrate/seed + `docker compose up -d`. |

**Deploy branch & environments:** two live environments, one per branch.

| | `staging` branch | `main` branch |
|---|---|---|
| Backend | `booking-staging` stack on bpvps2 → `https://api.dev.reservetoday.app` | `booking-prod` stack on bpvps2 → `https://api.reservetoday.app` |
| GitHub Environment | `staging` (lowercase) | `Production` (capital P) |
| Image tag | `blueprintagency/booking-be:staging` | `…:latest` |
| fe-client | `https://{slug}.dev.reservetoday.app` | `https://{slug}.reservetoday.app` |
| fe-portal | `https://{slug}.portal.dev.reservetoday.app` | `https://{slug}.portal.reservetoday.app` |
| Super portal | `https://admin.portal.dev.reservetoday.app` | `https://admin.portal.reservetoday.app` |
| Vercel target | **preview** (branch-pinned domain) | **production** |
| `FRONTEND_URLS` | `https://*.dev.reservetoday.app,https://*.portal.dev.reservetoday.app` | `https://*.reservetoday.app,https://*.portal.reservetoday.app` |
| Auth | the staging backend's own three Better Auth pools (`/api/v1/auth/{client,staff,platform}`) | the production backend's own three pools — separate databases, so separate users and sessions |
| `APP_ENV` / `NEXT_PUBLIC_APP_ENV` | `staging` | `production` |

> **Every pre-tenancy hostname is gone.** The table above is now the whole list: nothing outside
> it answers on `reservetoday.app`. Three rows were deleted from the Vercel projects, and each is
> named here because a 404 with no explanation is how someone rediscovers a URL we retired on
> purpose:
>
> | Removed | Was | Use instead |
> |---|---|---|
> | `portal.{slug}.reservetoday.app` | 301 → `{slug}.portal.…` | `{slug}.portal.reservetoday.app` |
> | `staging-portal.{slug}.reservetoday.app` | live, `staging` branch | `{slug}.portal.dev.reservetoday.app` |
> | `staging.{slug}.reservetoday.app` | live, `staging` branch | `{slug}.dev.reservetoday.app` |
>
> (Each existed for exactly one studio, since they predate wildcards; `{slug}` above stands for
> that studio's own label.)
>
> The two `staging-*` rows were the worse of the three. They were branch-assigned domains from the
> pre-tenancy scheme, so they served the **staging** build — staging auth, dev API — from a
> hostname that reads as production. A bookmark to one looked like the live studio and was not.
>
> `portal.{slug}.…` had been a 301 rather than a live host, added when the portal URL flipped.
> The redirect went too: a redirect is still a hostname to keep, certify and explain, and the flip
> is old enough that a 404 is the more honest answer.
>
> Nothing was needed on the backend for any of it. A removal only stops Vercel
> answering for a name; `FRONTEND_URLS` and every link the backend
> builds already named the `{slug}.[portal.][dev.]reservetoday.app` forms and nothing else.
>
> The first studio's own `{slug}.portal.reservetoday.app` row went with them. It had been attached explicitly only
> because Vercel refuses to redirect to a host the project does not own; once the redirect was
> deleted the row was a per-Tenant domain sitting in a project that is supposed to have none.
> `*.portal.reservetoday.app` covers it, exactly as it covers every other studio — verified live
> after the removal.
>
> **Every studio is served by a wildcard row**, which is the invariant worth naming:
> **provisioning a studio adds no Vercel domain.** The one row that is not a wildcard is the bare
> `reservetoday.app` on `booking-system`, which a wildcard does not cover and the platform's own
> product page needs (see "fe-client's bare host is the product page" below). The super portal is covered by the same
> `*.portal.…` wildcard as the studios — `admin` is simply a label the app recognises
> (`isSuperPortalHost`), not a hostname Vercel knows about.
>
> | Project | Rows |
> |---|---|
> | `booking-system` | `reservetoday.app` · `*.reservetoday.app` · `*.dev.reservetoday.app` (branch `staging`) |
> | `booking-system-admin` | `*.portal.reservetoday.app` · `*.portal.dev.reservetoday.app` (branch `staging`) |
> | `booking-cdn` | `cdn.reservetoday.app` |
>
> **`staging.reservetoday.app` is not a legacy hostname** and was left alone. It matches no project
> domain of its own; `staging` is in `NON_TENANT_LABELS` (`fe-client/src/lib/tenant-host.ts`,
> mirroring `be/src/services/tenants/slug.ts`), so the client wildcard serves it the same
> no-Tenant page it serves `www.` and `app.`. An unknown slug still 404s.

> **The backend staging host is `api.dev.reservetoday.app`.** It used to be
> `api.staging.reservetoday.app`, which disagreed with the `dev` label both frontends settled on.
> `BOOKING_FQDN` in `deploy-be.yml` names `api.dev`, the `api.dev` A record exists in Vercel DNS
> (`rec_990affe97080aea4f5e03e33` → `187.127.207.82`), and `NEXT_PUBLIC_API_URL` on the **Preview**
> scope of both Vercel projects already reads `https://api.dev.reservetoday.app`. Nothing points at
> the old name any more, so the next staging deploy is the moment it stops being served.
>
> **`BOOKING_FQDN_ALIAS` is gone.** The Traefik rule is now a single
> ``Host(`${BOOKING_FQDN}`)``. The alias was the second hostname in that rule, so a rename could
> overlap — the new name serving a valid certificate before anything was repointed at it, the old
> name still answering until nothing called it — and the `api.staging` → `api.dev` rename it
> existed for is finished. Both stacks had been carrying it set equal to `BOOKING_FQDN`, so the
> rule read ``Host(x) || Host(x)``.
>
> It was removed rather than left idle because idle was not free: the variable was **required**
> whether or not a rename was in flight, since an unset one renders ``Host(``)``, which Traefik
> rejects — the router then vanishes while TLS still terminates, so the failure presents as a 404
> rather than an outage. A mechanism that breaks the API when someone tidies away a duplicate line
> is worse than writing the second `Host()` again on the day it is next needed. When that day
> comes: ``Host(a) || Host(b)``, never ``Host(a, b)`` — Traefik v3's matcher takes exactly one
> parameter and rejects the list form.
>
> The `api.staging` A record is gone from Vercel DNS too — the zone holds `api` and `api.dev` and
> nothing else beginning `api`. The name still *resolves*, because the apex `*` ALIAS answers for
> anything unclaimed, but it resolves to Vercel and 404s rather than reaching the backend. Nothing
> to do; noted so the next person does not go looking for a record to delete.

### Tests gate the backend deploy

`deploy-be.yml` runs the suite as a `test-shard` matrix and a `test` job that needs every slice of
it before `deploy`, and `deploy` declares `needs: test`. A red backend suite means no image is built
and neither stack is touched.

- **What runs.** `npm run check` (`be/scripts/check.mjs`), the command a local run uses: the whole
  backend suite (`be/src/**/*.test.ts`, `be/tools/**/*.test.ts` and `be/scripts/**/*.test.mjs`)
  against a throwaway `postgres:16` service container — as six slices (`SHARD=i/6`) in parallel
  jobs, each with a container of its own, since the harness locks its database for a whole run
  (`testing.md` § Shards in CI). The job sets only `TEST_DATABASE_URL` and `SHARD`; the rest of the
  environment comes from `be/src/test/environment.ts`, locally and in CI alike.
- **No durability.** That container runs with `fsync`, `synchronous_commit` and `full_page_writes`
  off, safe for a database the job throws away ([Non-Durable Settings](https://www.postgresql.org/docs/16/non-durability.html)).
- **Serially, in one process, within a slice** (`--experimental-test-isolation=none`, with
  `--import ./src/test/environment.ts`). The suite is green serially and flaky in parallel on one
  database: the RLS coverage test's probe table races the transfer test's table count. Serial is
  the gate; the parallelism is between slices on separate databases, never between files on one.
  One process means the app is imported and the test database set up once per slice instead of
  once per file. What that asks of a test file is in `testing.md` § Running the backend tests.
- **Skips fail the job.** `npm run check` refuses to start without `TEST_DATABASE_URL`, so the
  integration tests cannot skip themselves for want of a database, and every slice fails unless its
  TAP summary reads `# skipped 0`, so a `test.skip` cannot pass as a pass either.
- **Stateless.** The job tests the commit in front of it and nothing else: it records no count and
  reuses no earlier run's result. Every push runs the whole suite, whether or not a pull request
  already tested the same tree; run in slices, that costs less than the bookkeeping that skipped it.
- **A newer push to a pull request cancels its older run**, whole (the workflow-level `concurrency`).
  The organization runs 20 jobs at a time and a pull request takes about 12, so a stale run makes
  every other one queue. Pushes, the merge queue and dispatches are never cancelled by it.
- **One workflow per pull request.** `deploy-be.yml` is the only workflow a PR triggers, on every
  PR whatever it touches. It calls `test-guardrails.yml` (`guardrails`) and `e2e-local.yml`
  (`journeys-pr`) as jobs; its `changes` job still decides which app checks a PR needs. The same
  `journeys-pr` runs on every push too, and both deploys need it (§ Browser journeys gate both
  deploys).
- **Two ways in.** A direct push to `staging` or `main` is gated by the push's own run: run the full
  `npm run check` locally first (`testing.md` § Matching CI locally). A pull request runs every
  check and never deploys; with the merge queue on, the queue (`merge_group`) runs every check
  again, unfiltered, on the commit that will land, and the push the merge makes then tests and
  deploys. The queue is a branch-protection setting, not part of the workflow: its required checks
  are `test`, `guardrails / scripts` and `guardrails / e2e`.
- **Coverage is reported, not gated,** nightly and off this job: `be-coverage.yml`
  (`test-guardrails.md` § Coverage report).
- **Pull requests** into `staging` or `main` run the same tests and never deploy. A push that only
  touches a frontend does not run the backend tests or deploy (a `changes` job filters by path).
  A manual `workflow_dispatch` always runs the tests, then deploys.
- **Same Node as the image.** Each `test-shard` job runs on the Node major `be/Dockerfile` ships (22)
  and fails at once if the two drift apart — bump both together.
- **Error catalogues match.** Before installing, each `test-shard` job runs `scripts/check-error-codes.mjs`
  (and its unit test): the backend's `ERROR_CODES` (`be/src/shared/error-codes.ts`) and the copy in
  each frontend (`src/lib/error-codes.ts`) must list the same codes, or it names what is missing or
  extra and fails. The `fe-client` / `fe-portal` jobs run the same check, so a frontend-only change
  to its copy is caught too.
- **Schema drift gates it too.** A `drift` job, which `deploy` also needs, migrates an empty
  `postgres:16` from nothing and then runs `npm run db:generate`, which must answer *"No schema
  changes, nothing to migrate"* and leave `be/src/db/migrations/` untouched. A schema edit committed
  without its migration fails here. The job reads that line rather than the exit code: drizzle-kit
  exits 0 both when it writes a migration and when it crashes wanting to ask about a rename. Fix
  it on the branch with `npm run db:generate` in `be/` — `be/src/db/migrations/README.md`.

**Frontend checks gate production, and only production.** The same workflow runs `npm run check` in
`fe-client/` and `fe-portal/` when their paths change. Vercel builds the frontends itself. Previews
and staging go live as soon as they are built, whatever the checks say, so look at them before
merging. A production build waits for `production-ready` (next section).

### What only a production deploy checks

Everything above runs for a pull request, for staging and for production. These run **once, at the
production deploy**, so none of them slows development down. The figures are from when they were built.

| Check | When | What it stops | Adds |
|---|---|---|---|
| **The previous release on the new schema** (`previous-release`) | the deploy migrates | A migration that breaks the build it replaces, which serves on the new schema until the new server takes over, and again after a rollback | A few minutes, to that deploy alone: three of its six slices run at a time, so that pull requests are not left waiting for a runner |
| **Migration rehearsal** (a step of `deploy`) | the deploy migrates | A migration that fails on real rows, or takes over 3 minutes over them. It runs on the snapshot the deploy has just taken, restored into a throwaway Postgres on the host with no network, so it proves the backup restores too | About 30 seconds |
| **Check after going live** (`be/src/live-check/`) | always | An API that is up but not answering: health, what the open studios' first pages read (20 studios at most), and that what must be refused is. It only reads. It names no studio, as the log is public | About 5 seconds, 2 minutes at most |
| **Never an older build** (a step of `deploy`) | always | A run that finishes late, or a re-run of an old one, putting its older backend over a newer one | A few seconds |
| **`production-ready`** | every push to `main` that runs the workflow (one that touches only docs does not) | A frontend going live with red checks, or before the backend it calls. A push that does not deploy the backend is held until production runs that commit's: if the push before it failed or was rolled back, this one's frontend waits too | A production frontend goes live when the backend has deployed, about 6 minutes after the push. A frontend-only push waits for the journeys, about 4 |

**A deploy that fails the check after going live rolls itself back**, to `PREVIOUS_IMAGE_TAG`, and
the job fails, which is what tells whoever pushed. The database stays migrated: the previous release
has already passed its tests on that schema, unless a migration said it would not
(`breaks-previous-release`, `be/src/db/migrations/README.md`). So does a deploy, to either stack, whose new server never
becomes healthy. Every call is tried four times before it counts as failed. The check also runs
just before the switch, against the old server, and what is wrong already is not held against the
deploy: a studio created with no admin has no policy yet, so its classes answer 404. To run the check by hand,
at any time:

```bash
ssh bp-bpvps2 docker exec booking-be-prod npm run -s live-check
```

The websites are not part of it: they are Vercel's, and Grafana checks them all the time
([`observability-runbook.md`](./observability-runbook.md)).

**A failed rehearsal** changes nothing in production. What it printed can quote a member's
row, so it stays on the host, in `/root/stacks/booking-prod/rehearsal.log`. Delete it once read.

**How Vercel waits.** Both projects have `production-ready` as a Deployment Check (Project Settings →
Deployment Checks, targets: production). The build starts at the push as before, and is held back from
the production domains until the check is green.

- **Red or cancelled:** the site stays on the build before it. Fix it, or re-run the failed jobs. While
  it is red, later pushes that touch only a frontend are red too, as they include it.
- **A newer push went live first:** a re-run of the older one is refused, as it would go backwards. If
  the newer push did not touch the frontend, the older push's build is the newest there is and still
  waiting: promote it as below.
- **It cannot wait:** open the deployment in Vercel and choose **Force Promote**.
- **Renaming the `production-ready` job** means changing the check in both projects too, or no
  frontend goes live.

**Migrations are also read on every pull request.** `scripts/check-migrations.mjs`, in the
`guardrails / scripts` job, refuses a new migration that drops, renames or deletes something, unless
it says why that is safe (`be/src/db/migrations/README.md`, rule 0). It reads files, so it takes no time.

> **The two backend deploys cannot run at the same time, and the workflow now enforces it.**
> Both stacks live on bpvps2 and share one Docker daemon, therefore one containerd content store.
> Two `docker compose up` runs pulling at once collide there with
> `unable to lease content: lease does not exist: not found`. The failure is nastier than it looks:
> the explicit `docker pull` succeeds and compose's own re-pull is what dies, so the job fails
> **after migrations have already run** — leaving the stack on its old image against a migrated
> database. It stays healthy and serves the previous build, which is why nobody notices from the
> outside.
>
> This bit twice on 2026-09-06, both times with the `main` run starting ~40 seconds behind the
> `staging` one, because merging to `staging` and then fast-forwarding `main` fires both within a
> minute. The `concurrency.group` in `deploy-be.yml` is therefore **not** keyed on the branch —
> `booking-be-deploy-bpvps2`, with `cancel-in-progress: false`, so the second deploy waits rather
> than racing. Queueing is the fix, not the cost.
>
> **Only one deploy can wait at a time.** GitHub keeps a single pending run per concurrency group.
> `cancel-in-progress: false` protects the deploy that is *running*, not the one that is waiting:
> if a third deploy queues while one runs and one waits, the waiting one is **cancelled** and the
> newest takes its place, whatever branch either is on. So a `staging` push can cancel a waiting
> `main` deploy, and production quietly stays on the old build. A cancelled deploy does not come
> back by itself — **re-run it** (Actions → the cancelled run → *Re-run all jobs*), unless a newer one
> has gone to production since, which already includes it. After a burst of
> pushes, check that the latest `main` run's `deploy` job actually finished.
>
> If you ever see that error anyway: re-run the failed job once the other one has finished, and
> **check the running image against the tag** before assuming it recovered —
> `docker inspect booking-be-prod --format '{{.Image}}'` against
> `docker image inspect blueprintagency/booking-be:latest --format '{{.Id}}'`. A healthy container
> is not evidence of a current one.

### The backend image

`be/Dockerfile`, built and pushed by the `deploy` job. Everything in it runs as the image's
unprivileged `node` user: the server, the migrate and seed step and the one-off commands. The app's
files belong to root, and nothing writes outside `/tmp` and that user's home. Three things keep a
deploy short, most of which is spent on the VPS:

- **Layers are reused from the last deploy.** Runners start with no Docker cache, so the build reads
  the `:staging` and `:latest` images' (`cache-from`, with `cache-to: type=inline` storing what a
  later build needs inside the image). While `package.json`, its lockfile and the base image are unchanged,
  the `node_modules` layer is the same one, so it is neither pushed again nor pulled again by the VPS.
- **Compiled sources ship in the image.** The Dockerfile loads the app once, so tsx's compiled copies
  are there when a container starts, rather than compiled by the smoke test and again by the live
  server. It loads it in the test run's environment (`be/src/test/environment.ts`), which names no
  database or real service.
- **`be/.dockerignore` leaves out what no container reads**: tests, `tools/`, and drizzle's schema
  snapshots (50+ MB; only `db:generate` uses them).

### Browser journeys gate both deploys

The journeys in `e2e/` (Playwright; its own `package.json`, sharing nothing with the apps) run in a
real browser against a stack that lives and dies inside the CI runner: a Postgres service, the
backend, the production builds of both frontends, and a Stripe stub played by the test process
(`e2e-local.yml`, #207; the stack and the stub are described in `docs/md/e2e-journeys.md`). Among
them, the golden paths (#145): a member buys a plan with a test card on the stubbed Checkout and
books a class; an admin creates a class and the instructor sees it on their schedule; a member
cancels inside the window and the credit comes back.

`deploy-be.yml` calls that workflow as its `journeys-pr` job on **every** event — pull request,
merge queue, and a push to `staging` or `main` — and `deploy` needs it on both branches: **red
journeys mean neither backend deploy starts.** One job, one stack, the same journeys for a PR, for
staging and for production.

- **No retries.** The journeys change their studio as they go, so a second attempt meets a different
  studio. For a blip, re-run the workflow — it makes a fresh stack and studio.
- **A skipped journey fails the run** (`docs/md/test-guardrails.md`).
- **The studio is the run's own** — `e2e-<run>`, made by the backend's `e2e:studio` command
  (`be/src/e2e/`) in the runner's database and gone with it. The command also works on a deployed
  stack (and production refuses it outright), which is how the journeys are run by hand against
  one, below.
- **Run locally** on the local stack: `docs/md/e2e-journeys.md` § The local stack. Against a
  deployed or `make dev` stack instead, with the backend and both frontends up:

  ```bash
  cd e2e && npm ci && npx playwright install chromium
  E2E_STUDIO_CMD="npm --prefix ../be run -s e2e:studio --" npx playwright test
  ```

  `E2E_KEEP_STUDIO=1` leaves the studio in place to look at afterwards.
- **Vercel waits for them in production only**, through `production-ready` (§ What only a production
  deploy checks). A staging frontend goes live as soon as it is built.

**Production additionally waits for staging.** On a `main` push (or dispatch) `deploy` also needs
the `on-staging` job: it waits for any staging deploy still in flight, then reads the staging
stack's `IMAGE_TAG` over SSH and **fails unless staging runs this commit's backend** (that sha has
the same `be/` as the commit being deployed). Green journeys in the runner say the commit works;
this says it has already been deployed, migrated and smoke-tested once, on staging. A commit that
skipped `staging`, or whose staging deploy failed and left the old image serving, is refused:
deploy it to staging first, then re-run.

> **Why not run the journeys against staging itself?** Until October 2026 the production gate was
> `e2e.yml`: the same journeys, in a throwaway studio on the deployed staging stack. It failed about
> one `main` push in five — `Test timeout of 120000ms exceeded`, `waiting for getByLabel('Email')`,
> `element(s) not found` — on staging's network, Vercel builds and DNS, never on anything the commit
> had changed, and each failure meant a re-run and a production deploy an hour late. The in-runner
> run had been green on the same commits. Since the paid journey could no longer run on a deployed
> stack anyway (a studio pays on its own Stripe account, #293, and the gate's studio had none), the
> staging run covered *less* than the in-runner one, less reliably. It is gone; `on-staging` keeps
> the one thing it proved that the runner cannot: that staging is running the commit.

### Staging matches production — the parity checklist

Compared item by item on **2026-09-17**, from the GitHub environments, the Vercel projects and the
two running stacks on bpvps2. Re-run it when an environment is added or a vendor mode changes. Every
row either matches or says why it deliberately does not.

| Item | Staging | Production | Verdict |
|---|---|---|---|
| GitHub env **variable** names | `FRONTEND_URLS`, `PLATFORM_ADMIN_EMAIL`, `PORT`, `STRIPE_STATEMENT_DESCRIPTOR_PREFIX` | same four | Match. **After #293 deploys:** delete `STRIPE_STATEMENT_DESCRIPTOR_PREFIX` from both — nothing reads it. |
| GitHub env **secret** names | `BETTER_AUTH_SECRET`, `DB_APP_PASSWORD`, `DB_NAME`, `DB_PASSWORD`, `DB_USER`, `IMPERSONATION_SECRET`, `R2_*` ×5, `RESEND_API_KEY`, `RESEND_WEBHOOK_SECRET`, `SENTRY_DSN`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` | same sixteen | Match. **Gap:** `SENTRY_DSN` is dead in both since Sentry was removed — delete from both. **After #293 deploys:** delete `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` from both — nothing reads them — and confirm `PAYMENT_CREDENTIALS_KEY` is set in both, which the deploy now requires. |
| Vercel `booking-system` env names | Preview: `NEXT_PUBLIC_API_URL`, `NEXT_PUBLIC_ROOT_DOMAIN`, `NEXT_PUBLIC_APP_ENV`, `NEXT_PUBLIC_FARO_COLLECTOR_URL` (branch `staging`) | Production: same four | Match. `NEXT_PUBLIC_APP_ENV` is **live** — Faro tags every browser event with it, and it is the only thing separating staging from production inside the one Faro app. The dead `NEXT_PUBLIC_SENTRY_DSN` and `CLERK_*` entries noted here previously are gone — verified 2026-09-20, each scope now holds exactly these four. |
| Vercel `booking-system-admin` env names | Preview: the same four | Production: the same four | Match, same note on `NEXT_PUBLIC_APP_ENV`. The dead `NEXT_PUBLIC_SENTRY_DSN` and `CLERK_*` entries noted here previously are gone — verified 2026-09-20, each scope now holds exactly these four. |
| Frontend Node (Vercel) | 24.x | 24.x (same project) | Match |
| Backend image and Node | `blueprintagency/booking-be:<sha>`, Node 22.23.2 | Node 22.23.2 | Match — one Dockerfile, both built by `deploy-be.yml`. |
| Backend `.env.booking-be` key names | the current schema (`FRONTEND_URLS`, `PLATFORM_ADMIN_EMAIL`, `BETTER_AUTH_*`, …) | **stale** — still `TENANT_ORIGIN_PATTERNS`, `PLATFORM_ADMIN_EMAILS`, `ENABLE_JOBS`, `MAIL_FROM_*`, `SUPERADMIN_EMAIL`, `CLERK_*`, running image tag `latest` | **Gap, closes itself:** production has not been deployed since these renames. The next `main` deploy rewrites the file from GitHub and runs the sha. Check the key names again after it. |
| Postgres | `postgres:16-alpine`, 16.14 | `postgres:16-alpine`, 16.14 | Match |
| Role the app connects as | `booking_app` via `DATABASE_APP_URL`, `NOSUPERUSER NOBYPASSRLS` | same | Match — migrations and seeds as the owner in both. |
| CDN | `cdn.reservetoday.app` → one R2 bucket (`R2_PUBLIC_URL`) | the same host and bucket | Deliberate: one shared bucket for both (`cdn/README.md`). Keys are UUID-based so they do not collide, but deleting an object on staging deletes it for production too. The journeys upload nothing. |
| Stripe mode | test (`sk_test_…`) | **test** (`sk_test_…`) | Match today. **Deliberate difference from cutover:** production moves to a live key (and its own webhook secret) when members start paying; staging stays test forever — the journeys pay with a test card. |
| Mail sender | `noreply@reservetoday.app`, "ReserveToday" | same | Match — constants in `be/src/lib/mailer.ts`, not env. One Resend account and verified domain for both. |
| `TZ` | `Asia/Kuala_Lumpur` | `Asia/Kuala_Lumpur` | Match |
| `APP_ENV` | `staging` | `production` | Deliberate — it is the environment's name. |
| `FRONTEND_URLS`, `BETTER_AUTH_URL`, API host | `*.dev.` / `*.portal.dev.`, `api.dev.reservetoday.app` | `*.` / `*.portal.`, `api.reservetoday.app` | Deliberate — separate hostnames per environment. |
| Database contents | real studios and members until cutover, plus the Mindbody dry-run import as realistic data | real | Deliberate. No generated data goes into staging; the journeys' `e2e-` studios are removed after every run. The Mindbody dry run lands with #130. |
| Backend deploy gates | tests, drift, browser journeys (in the runner) | the same, plus **`on-staging`** (staging must already run this commit's backend) and § What only a production deploy checks | Deliberate — production is the second stack to get a commit, never the first. |

### Every production deploy snapshots the database before it migrates

Immediately before `db:migrate`, a deploy of `main` runs the host's backup job —
`docker exec backup /app/bin/backup.sh booking-prod` — and **stops before migrating** unless that
snapshot succeeded. The snapshot is encrypted and in R2, so a migration that breaks data is
reversible:

```bash
ssh bp-bpvps2
docker exec backup restic snapshots --tag booking-prod    # the one just before the bad deploy
docker exec backup /app/bin/restore-live.sh booking-prod <id> --confirm booking-prod
```

**Staging is not backed up**, by decision: a migration or an import that breaks its data cannot be
undone, and the data is imported again. The backup job, how long a snapshot is kept, the restore
command and what it does are the infrastructure repo's
[`docs/backup-restore.md`](https://github.com/Blueprint-Agency/infrastructure/blob/main/docs/backup-restore.md).
A deploy failing with `Pre-migration snapshot FAILED (backup.sh exit 2)` most often met the
nightly backup (03:30 KL) mid-run: re-run it.

### Maintenance mode around a deploy

A deploy whose minute of old-build-against-new-schema, or whose frontend and backend landing a few
minutes apart, would hurt studios mid-booking can close every studio first. **Maintenance mode** is
one switch in the super portal (`admin.portal.reservetoday.app`, or `admin.portal.dev.…` for
staging), at the top of the Studios page, with an editable message (be/CONTEXT.md § Maintenance
mode):

1. Merge, with maintenance **off**, and watch the run. Production keeps serving the old version
   through every test, about six minutes, and a failed test never closes a studio.
2. **When the run's `deploy` job starts**, turn it on in that environment's super portal: every test
   has passed by then, and building the image (about 40 seconds) comes before anything changes.
   Within a few seconds every studio's member app and portal show the message and nothing else;
   every tenant-facing API call answers `503 maintenance`.
3. **Once the new version is live**, turn it off: the smoke test passed, `booking-be` is healthy on
   the new sha, and both Vercel deployments have succeeded. On production Vercel holds the websites
   until `production-ready` is green, so they follow the backend by seconds. Look at the live site
   first. Open member apps and portals re-check about every 30 seconds and come back by themselves.

That is three to four minutes closed. A release that changes only the websites needs none.

**If the migrate step fails with `deadlock detected`, re-run the deploy.** Migrations released together run
in one transaction, so `0170` and `0171` can deadlock with a staff member changing a payment at that moment.
Postgres undoes the whole migration, nothing has changed, and the old version keeps serving.

While it is on, the super portal and its sign-in, `/health` and `/api/v1/healthz`, the Stripe and
Resend webhooks (payments taken before the switch still land) and the cron jobs keep running. There
is no bypass for staff or anyone else on a studio's hostname — test on staging, not behind the
switch.

**It only works once a backend containing it is live.** The switch, the gate and the
`platform_settings` table (migration 0104) arrive with the backend deploy that ships them, so the
deploy that introduces maintenance mode cannot be wrapped in it, and neither can a rollback to an
image older than it. The frontends' maintenance screen likewise appears only once their builds
contain it.

### Receipts for sales made before Receipts (one-off)

Sales made before Receipts existed (#380) have none until the backfill issues them (#394). Run it
**once per environment**, staging first, then production, **once the backend deploy carrying the
Receipts migrations (0112, 0113) has finished**:

```bash
ssh bp-bpvps2
cd /root/stacks/booking-staging          # booking-prod for production
docker compose run --rm -T booking-be npm run -s receipts:backfill                   # every studio
docker compose run --rm -T booking-be npm run -s receipts:backfill -- <studio-slug>  # or one
```

It prints one line per studio, `{"issued":n,"refunded":m}`. What it does:

- One Receipt for every Purchase paid in full (paid, or paid and since refunded) that has none, in
  the order the sales were paid (`settled_at`, falling back to `created_at`), each dated when its sale
  was paid. A refunded one is stamped **Refunded on** the day the last of its money went back.
  Migrated Purchases (`source_sale_id`), Open and Abandoned ones get none.
- Numbers continue the studio's sequence. Run before the studio's first live Receipt, its earliest
  sale is number 1. Run after, the backfilled Receipts take the numbers after those already issued,
  and nothing already issued is renumbered or changed.
- **No email.** Members are not told about the backfilled Receipts. They appear under
  Account → Receipts.
- Each studio is one transaction, as the application role in that studio's Tenant context. A sale
  settling during the run waits for it and takes the next number. No maintenance window needed.
- Safe to run again. A second run issues nothing and prints `{"issued":0,"refunded":0}`.

**Set each studio's Business details first** (portal Settings → Business details, or the super
portal). The backfill copies the studio's name, prefix and details onto each Receipt as they stand
when it runs, the same as a live sale. Receipts are never rewritten, so details set later reach only
later Receipts.

### The Finance as-sold release: migrations 0163 and 0164 (one-off)

**Deploy it at a quiet hour**, to staging and to production. Three reasons:

- 0163 alters `client_packages`, `purchases` and `stripe_payments`, and they stay locked until 0164's
  backfill has finished: the migrator runs everything pending in one transaction. Requests that read
  them wait that long.
- It waits at most 5 seconds for each lock. **Timed out, the deploy stops there**: every migration
  in that run is undone, the step exits non-zero before the smoke test and the swap, and the old
  server goes on serving the old schema. Nothing retries it. Run the deploy again.
- The old server serves on for a minute or so after the backfill. An Add-On staff attach, correct or
  remove in that minute, between the migration and the swap, is written the old way and **is not
  backfilled**. Ask the studios to leave Add-Ons alone until the deploy is done.

**Never run 0164 again by hand**, for those edits or anything else. Run twice on the same rows it changes
nothing, but it reads history as the old server wrote it, and the new server writes sales of its own. An
Add-On edited in that minute is for a developer to put right, plan by plan.

### New Stripe events on endpoints that already exist (one-off)

A studio's webhook endpoint is made with the events the handler acts on that day
(`PROVIDER_WEBHOOK_EVENTS`). When a deploy adds to the list — the `charge.dispute.*` events with
migration 0159, `charge.refund.updated` with 0164 — run this **once per environment**, staging
first, **after its backend deploy and both Vercel builds have finished**, so every screen has words
for what the new events do. **No deploy does it.** Until then Stripe does not send those events: a
disputed payment changes nothing here, and a refund that failed goes on reading as refunded:

```bash
ssh bp-bpvps2
cd /root/stacks/booking-staging          # booking-prod for production
docker compose run --rm -T booking-be npm run -s billing:sync-webhook-events
```

It prints one line per studio: `updated`, `unchanged`, or `none` for a studio with no Stripe account.
Each endpoint and its signing secret are kept, and only its event list grows. Safe to run again.

### Rolling back the backend

A deploy that is not well when it goes live rolls itself back (§ What only a production deploy
checks). This is for what shows up later.

> Rolling back at 2am because something alerted? Start at
> [`observability-runbook.md`](./observability-runbook.md) — which channel the
> alert came from, which Grafana query shows you why, and the first five
> commands (this rollback is the fourth).

The deploy still pushes two tags — the floating `staging` / `latest` and the commit sha — but the
stack runs **the sha**. After the new image passes its smoke test, the deploy writes it into the
stack's `.env` as `IMAGE_TAG`, and moves the sha that was there to `PREVIOUS_IMAGE_TAG`. The deploy
log prints both. So rolling the code back is one edit:

```bash
ssh bp-bpvps2
cd /root/stacks/booking-staging          # booking-prod for production
grep IMAGE_TAG .env                      # IMAGE_TAG=<bad sha>  PREVIOUS_IMAGE_TAG=<good sha>
# swap the two values
sed -i -e 's/^IMAGE_TAG=/SWAP_IMAGE_TAG=/' -e 's/^PREVIOUS_IMAGE_TAG=/IMAGE_TAG=/' \
       -e 's/^SWAP_IMAGE_TAG=/PREVIOUS_IMAGE_TAG=/' .env
docker compose up -d
docker compose ps                        # booking-be healthy, on the good sha
```

Rolling forward again is the same swap. So is the next normal deploy, which writes its own sha and
keeps whatever was running as `PREVIOUS_IMAGE_TAG`.

- **This moves the code, never the data.** The rolled-back image runs against the database the
  bad deploy already migrated. That is safe only because migrations only add (the golden rule in
  `be/src/db/migrations/README.md`): an older build ignores a column it does not know. If the
  migration itself broke data, the way back is the pre-migrate snapshot above
  (`restore-live.sh`), not this.
- **The first deploy after this change** records the floating tag the stack was on (`staging` or
  `latest`) as `PREVIOUS_IMAGE_TAG`. On Docker Hub that tag already names the new build, so a
  rollback to it lands on the old image only until anything re-pulls — do not count on it. There is
  a real way back from the second deploy on.
- A re-run of the same commit leaves `PREVIOUS_IMAGE_TAG` alone; a deploy that fails before the
  smoke test passes does not touch either value.

> **Every staging/production URL is a real domain — do not test against `*.vercel.app`.**
> The generated aliases still exist and still resolve, but the backend's CORS allowlist contains
> only the exact origins and the Tenant wildcard patterns above, so a `.vercel.app` alias fails
> every API call. The trap is
> `booking-system-admin-git-main-….vercel.app`: it reads like a dev URL but `-git-main-` is the
> **production** build, so it fails on CORS against the production API. Vercel truncates the
> staging alias to `booking-system-adm-git-40d5d8-…` (63-char DNS label limit), which is why it
> looks nothing like a staging URL.

## `NEXT_PUBLIC_ROOT_DOMAIN` — tenant resolution

Both frontends work out which Tenant a request is for from the hostname alone. There is one rule
and it is the same everywhere: **`NEXT_PUBLIC_ROOT_DOMAIN` is everything after the Tenant slug, and
the slug is the hostname minus that suffix.** Environments differ only in the value of the
variable, so a Host-parsing bug cannot appear in production alone. The extraction is a pure
function (`src/lib/tenant-host.ts`, unit-tested in both apps) and `proxy.ts` is a thin wrapper over
it.

| | fe-client | fe-portal |
|---|---|---|
| Local (`.env.local`) | `localhost:3000` | `portal.localhost:3001` |
| Staging (Vercel → Preview) | `dev.reservetoday.app` | `portal.dev.reservetoday.app` |
| Production (Vercel → Production) | `reservetoday.app` | `portal.reservetoday.app` |

It is a `NEXT_PUBLIC_*` var, so per the repo convention it **must also be set in the Vercel project
dashboard** — once per scope, Production and Preview — or the deployed build falls back to the
local default and resolves nothing. It is inlined at build time: changing it needs a redeploy, not
a restart.

> **Check which backend a deployed page actually calls — the Preview scope has been wrong
> before** (it once signed staging in against production auth). Sign-in goes to
> `NEXT_PUBLIC_API_URL`, so on the **Preview** scope of both projects it must read
> `https://api.dev.reservetoday.app`; a staging page whose sign-in request goes to
> `api.reservetoday.app` is using production accounts.

Notes:

- The port is stripped from both sides of the comparison, so a dev server on another port still
  resolves Tenants.
- Locally, `*.localhost` reaches loopback in Chrome, Edge and Firefox with **no hosts-file entry**,
  multi-level names included — `acme.localhost:3000` and `acme.portal.localhost:3001` just work.
  Safari does not do this; Safari users add `127.0.0.1 acme.localhost` or use `lvh.me`.
- **Browse a studio's subdomain, not the bare host.** `northwind.localhost:3000` and
  `northwind.portal.localhost:3001` (the seeded fixture studios are `northwind` and `acme`),
  never `localhost:3000` / `localhost:3001` — the bare host is
  the root domain, so it names no Tenant and the API answers `400 tenant_required`
  (`docs/md/spec-tenant-resolution.md` § Resolve).
- **fe-client's bare host is the product page.** On the root domain and `www.` on it, `/` renders
  `fe-client/src/app/platform-site/` and every other page redirects there
  (`platformSiteRoute`, `fe-client/src/lib/tenant-host.ts`). It calls no API. Locally it is
  `localhost:3000`, on staging `www.dev.reservetoday.app`. A Vercel wildcard does not cover the
  bare domain, so `reservetoday.app` must be its own domain on the `booking-system` project;
  without that row it answers `DEPLOYMENT_NOT_FOUND`, while `www.reservetoday.app` works.
- The proxy resolves the slug against the backend's public route
  (`GET /api/v1/public/tenants/by-slug/:slug`) — never the database, since the frontends reach `be`
  over HTTP only. An unknown slug is a bare 404 that names nothing; a backend outage is a 503 (with
  a stale cached Tenant preferred over either).
- The proxy also **deletes every inbound `x-tenant-*` header** before setting its own, on every
  path, so Tenant context cannot be forged by a caller.

`NODE_ENV` stays `production` on any server/build, incl. Vercel previews (build flag — enables optimizations + JSON logging); the backend's environment NAME lives in `APP_ENV`.

> **Live studios are on `booking-prod`.** Each was imported there through the super portal
> (`tenant_imports`), and its members book on `{slug}.reservetoday.app`. `booking-staging` still
> holds an older copy of the same studios, so a member complaint is read on prod
> (`observability-runbook.md` § Reading a studio's data).

> **Each frontend's `vercel.json` sets the function region and nothing else.** `"regions": ["sin1"]`
> renders pages in Singapore, the Vercel region nearest the backend in Kuala Lumpur; without it they
> render in Vercel's default, Washington DC (`iad1`). The file overrides the dashboard's setting. To
> check a deployment, read its `x-vercel-id` header: the second label is the region that rendered.
>
> Do not add a `git.deploymentEnabled` block. Vercel's defaults already give `main` → production and
> every other branch → preview; one existed only while `main` was intentionally dead, and re-adding
> it silently disables a branch.

> The BE Traefik router matches a **full** hostname (`BOOKING_FQDN`), not `${BOOKING_HOST}.${BASE_DOMAIN}` —
> bpvps2's host-wide `BASE_DOMAIN` is `teeko.ai` and cannot express `reservetoday.app`. The compose
> lives in the infra repo at `vps/bpvps2/stacks/booking/docker-compose.yml`.

**CORS:** the BE allowlist is assembled from one env var, and the same list also backs the public-route `Origin` check and the auth pools' trusted origins — see `docs/md/spec-tenant-resolution.md`. If they disagreed, one would become the hole in the other two.

- `FRONTEND_URLS` (**required**, `vars.FRONTEND_URLS`) — comma-separated tenant subdomain origins. **A tenant is created by inserting a row**, so its origin cannot be listed in advance; this is the pattern that admits a studio which did not exist when the backend was deployed. The `*` must be the **leftmost** label and covers **exactly one** label — the same boundary the certificates enforce (RFC 6125), so `a.b.reservetoday.app` is unserveable in production and is not allowlisted either. An exact origin (no `*`) is accepted too, for a host that names no tenant — e.g. the bare local `http://localhost:3000` — or any extra origin an environment needs to pin.
  - staging: `https://*.dev.reservetoday.app,https://*.portal.dev.reservetoday.app`
  - production: `https://*.reservetoday.app,https://*.portal.reservetoday.app`
  - It is also read **backwards** (`be/src/services/tenants/urls.ts`): a slug plus an app gives back the origin serving that studio, which is the base of every invitation link, member login link, account link and Stripe redirect the backend builds. That is why the link handed out and the origin the backend trusts cannot drift apart.
- `PORTAL_ORIGIN` and `CLIENT_ORIGIN` are **gone**. They were one value each for the whole platform, so they could only ever name one studio's two apps — and everything built from them (staff invite links, member login links, Stripe redirects) pointed at the first studio whichever studio the code was acting for. The wildcards already cover those two hostnames; an environment that genuinely needs an extra exact origin adds it to `FRONTEND_URLS`.

> ⚠️ **The allowlist is shared, so a wildcard in it widens auth too.** Adding something like `https://*.vercel.app` to `FRONTEND_URLS` for preview URLs does not affect CORS alone: it also makes every Vercel preview host a trusted origin for sign-in and password-reset redirects, and — since the list is read backwards for link bases — a candidate origin to mail people. Add preview hosts only if that tradeoff is understood.

**Auth:** self-hosted Better Auth, three pools on separate tables — `client` (members), `staff` (studio portals), `platform` (the super portal) — at `/api/v1/auth/{pool}`. Sessions are bearer tokens, and a studio-pool session carries the Tenant it signed in on. Two backend env vars: `BETTER_AUTH_SECRET` (environment secret, ≥32 chars; signs sessions and encrypts 2FA secrets for all three pools, so rotating it signs everyone out) and `BETTER_AUTH_URL` (derived in the workflow as `https://$BOOKING_FQDN`, the base of every link the pools mail). The frontends set nothing. See `docs/adr/0004-self-hosted-auth-with-better-auth.md`.

**The super portal signs in through the `platform` pool.** fe-portal picks the pool by hostname (`fe-portal/src/lib/auth-pool.ts`): `admin.portal.…` signs in on `/api/v1/auth/platform`, every `{slug}.portal.…` on `/api/v1/auth/staff`. The two pools are separate user tables, so a studio staff member's email and password are refused at the super portal with no session issued, and `PLATFORM_ADMIN_EMAIL` stays the second gate on the session's email. Sessions are bearer tokens kept in each hostname's own `localStorage`, so the super portal and every studio portal hold separate sessions in one browser, and signing out of one leaves the others. There is nothing to configure on fe-portal for it; `npm run db:seed` creates each `PLATFORM_ADMIN_EMAIL` address in the platform pool without a password. The super portal's sign-in asks for the email first (`POST /api/v1/platform/sign-in/step`); an operator with no password yet is mailed the set-password link right there, and signs in once it is set.

**Every super portal operator has an authenticator app.** Nobody is refused for lacking one: a sign-in without it opens the setup and nothing else, and every other platform route answers `403 two_factor_setup_required` until it is done (`be-portal.md` § Super portal two-factor). There is nothing to configure. To add an operator:

1. Set the `PLATFORM_ADMIN_EMAIL` secret in that environment's settings to every operator's address, theirs included, and deploy the backend. GitHub does not show a secret's old value; the current list is in the stack's `.env.booking-be` on the host. The deploy's seed creates their account.
2. They open the super portal, enter their email, and set a password from the link mailed to them.
3. They sign in, and the page leads on by itself: a code to their email, a QR code to scan with their authenticator app (or a key to type), one code from the app, then ten backup codes, shown once. They should keep those somewhere other than the phone.

Staging and production are separate accounts, so each is set up once. From then on they sign in with the password and the app's code, or a backup code. New backup codes are under **Two-factor** in the super portal, for a code from the app. A password reset leaves two-factor as it is.

**An operator who lost their phone** signs in with a backup code. With no backup code left, clear their two-factor on the server, once you are sure the request is theirs (ask them in person or on a call, not by email):

```bash
ssh bp-bpvps2
cd /root/stacks/booking-staging          # booking-prod for production
docker compose run --rm -T booking-be node --import tsx src/services/auth/operator-two-factor-reset-cli.ts <operator-email>
```

It removes that operator's authenticator, backup codes and open sessions, writes a `two_factor_reset` row to `auth_events`, and prints how many sessions ended. Their password stays. At their next sign-in they set up again as in step 3, which needs their email inbox too. It runs as the application role, so it needs no `DATABASE_URL`, and is safe to run twice.

> **Retiring Clerk (#121) — once per environment, staging first.**
>
> 1. **No user import is needed.** #120 settled on a fresh database per environment, so there are
>    no Clerk-era rows to carry across: migration 0052 finds no `clients` or `staff_users` row
>    lacking `auth_user_id` and passes, and 0053 drops `clerk_user_id` and the two `tenants`
>    organization columns. The import script is gone from the tree — it lives in git history at
>    commit `517af28` (`npm run auth:import-clerk`), kept for the record in case an environment is
>    ever restored from a Clerk-era dump instead.
> 2. **Take a database backup** before the deploy.
> 3. **Deploy at a quiet time.** The migrate step runs before the container swap, so for the
>    minute or so until the new container is up the old server still selects the dropped columns
>    and errors.
> 4. **Then clean up outside the repo:** delete every `CLERK_*` secret from both GitHub
>    Environments (`CLERK_STAFF_PUBLISHABLE_KEY`, `CLERK_STAFF_SECRET_KEY`,
>    `CLERK_STAFF_WEBHOOK_SECRET`, `CLERK_STAFF_AUTHORIZED_PARTIES`, `CLERK_CLIENT_PUBLISHABLE_KEY`,
>    `CLERK_CLIENT_SECRET_KEY`, `CLERK_CLIENT_WEBHOOK_SECRET`, `CLERK_PLATFORM_PUBLISHABLE_KEY`,
>    `CLERK_PLATFORM_SECRET_KEY`) — moving any `CLERK_STAFF_AUTHORIZED_PARTIES` value into
>    `FRONTEND_URLS` first; delete `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` and
>    `CLERK_SECRET_KEY` from the fe-client Vercel project, and `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY`,
>    `CLERK_SECRET_KEY`, `NEXT_PUBLIC_CLERK_PLATFORM_PUBLISHABLE_KEY` and
>    `CLERK_PLATFORM_SECRET_KEY` (and `CLERK_ENCRYPTION_KEY`, if still there) from fe-portal, both
>    scopes; remove the webhook endpoints and applications in the vendor dashboard; and remove
>    its DNS records (`clerk`, `accounts`, `clkmail`, `clk._domainkey`, `clk2._domainkey` under the
>    apex, `.portal` and `.admin.portal`). **Keep the explicit `admin.portal` CNAME to Vercel** —
>    harmless on its own, and removing it before those records are gone would hide the super
>    portal behind the rule below.

> **Adding a record under a host a wildcard currently serves breaks that host — pin it in the same
> change.** RFC 4592: a wildcard does not reach past a node that exists, and creating
> `x.foo.example` makes `foo.example` exist as an empty non-terminal even though nothing was
> written at it. This zone has been bitten three times: `*.portal.reservetoday.app` broke the
> moment records were added under `portal`; `*.dev` and `*.portal.dev` had to be explicit because
> `api.dev` already made `dev` a node; and records under `admin.portal` did the same to the super
> portal until an explicit `admin.portal` CNAME to Vercel went in first. Treat it as a rule, not a
> surprise: any record under a wildcard-served host needs that host pinned explicitly first.

> **`R2_PUBLIC_URL` is a CDN hostname, never a `pub-….r2.dev` URL.** `cdn.reservetoday.app` can no
> longer be an R2 custom domain — R2 binds one through the Cloudflare proxy, which needs the zone
> on Cloudflare nameservers, and this zone moved to Vercel. The `cdn/` project fronts the bucket
> from Vercel's edge instead and keeps `r2.dev` as a private origin; see `cdn/README.md` and
> `docs/adr/0001-reservetoday-app-on-vercel-nameservers.md`.
>
> Every asset-URL builder — `be/src/lib/r2.ts`, `services/schedule/client-catalog.ts`,
> `services/workshops/catalog.ts` — returns `null` when `R2_PUBLIC_URL` is unset, so a missing
> value costs you every image with no error anywhere. The `Production` GitHub Environment held no
> `R2_*` secrets at all until this was wired up, which is exactly how it went unnoticed.

**GitHub repo settings driving `deploy-be.yml`** (see the comment block at the top of the workflow for the canonical list). The workflow job runs in the GitHub Environment named by the branch (`staging` / `Production`), so repo/environment settings can override organization-level settings with the same name. Shared deploy settings should live under the **Blueprint-Agency organization** and grant access to `booking-system`.
- `org vars`: `BPVPS2_TAILSCALE_HOST`, `DOCKERHUB_USERNAME`
- `env vars` (set in **both** Environments): `PORT`, `FRONTEND_URLS`, `LOG_LEVEL` (optional; blank = `info`), `TRUST_CF_CONNECTING_IP` (optional; blank = off; see [What the backend refuses under load](#what-the-backend-refuses-under-load) before setting it), `CLASSPASS_INBOUND_DOMAIN` (optional; the domain Resend receives studios' forwarded ClassPass email on, #409 — it needs Resend's MX record, the Resend webhook subscribed to `email.received`, and a `RESEND_API_KEY` allowed to read received email; blank = no studio is shown a ClassPass address)
- `org secrets`: `TS_OAUTH_CLIENT_ID`, `TS_OAUTH_SECRET`
- `repo/env secrets`: `PLATFORM_ADMIN_EMAIL` and `CLASSPASS_TEST_SENDERS` (secrets because they are people's addresses, and a variable's value is printed in the public deploy log; the second is optional, **staging only**: testers' addresses whose DKIM-signed mail the ClassPass import reads as ClassPass's, so it can be tried by mailing a copied ClassPass email to a studio's address — the backend ignores it in production), `DB_USER`, `DB_PASSWORD`, `DB_NAME`, `DB_APP_PASSWORD`, `DOCKERHUB_TOKEN`, `SSH_PRIVATE_KEY`, `IMPERSONATION_SECRET` (≥32 chars), `BETTER_AUTH_SECRET` (≥32 chars — required in **both** Environments; the backend fails Zod validation at boot without it), `RESEND_API_KEY`, `RESEND_WEBHOOK_SECRET` (the `whsec_…` signing secret of the Resend webhook pointed at `/api/v1/webhooks/resend`; unset, that route answers "not configured"), `R2_*` (×5 — required in **both** Environments; see the `R2_PUBLIC_URL` note above), `PAYMENT_CREDENTIALS_KEY` (required — see below). There is no platform Stripe key: `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` and `STRIPE_STATEMENT_DESCRIPTOR_PREFIX` are gone (#293).
- `NODE_ENV` (always `production`), `APP_ENV`, `ENV_NAME`, `STACK_DIR`, `BOOKING_FQDN` and `IMAGE_TAG` are derived from the branch in the workflow's `env:` block, not from repo settings. `BETTER_AUTH_URL` is derived too, as `https://$BOOKING_FQDN`. The workflow's `IMAGE_TAG` is the floating tag it pushes (`staging` / `latest`); the stack's own `.env` on the host gets the commit sha instead — see [Rolling back the backend](#rolling-back-the-backend).
- The background cron jobs (`be/src/jobs/index.ts`) start with the server. Without them, pending PT requests never expire and members' session credits are never auto-refunded. Every server process runs them, so run one backend instance per database. The one exception is the deploy's smoke-test container, which runs beside the live server on the live database: the workflow starts it with `RUN_JOBS=false`. Never put `RUN_JOBS` in a stack's `.env.booking-be`.
- **Staging sends no scheduled mail.** It holds a copy of the real studios, so no email a job sets off leaves it: not the expiry reminder, the check-in nag, nor the notice that a private session request lapsed (`services/notifications/scheduled-mail.ts`, on `APP_ENV=staging`). The jobs still run. Mail set off by what someone does on staging still goes out.

**Two database connections, and why.** `DATABASE_URL` is the owner role (`DB_USER`) and is used for migrations and seeds only. The running server connects with `DATABASE_APP_URL`, built from `DB_APP_PASSWORD` for the `booking_app` role that `npm run db:migrate` provisions (`be/src/db/roles.ts`). This is not cosmetic: Postgres exempts superusers and table owners from Row-Level Security, so pointing the server at `DATABASE_URL` would leave the tenant policies (migration 0033) enforcing nothing while every request still succeeded. The server asks Postgres which role it is before it listens, and exits if that role is a superuser, has `BYPASSRLS`, or owns a table; the deploy's smoke test therefore stops such a deploy before the live container is touched. **`DB_APP_PASSWORD` must be set as an environment secret in BOTH `staging` and `Production` before the first deploy carrying this change** — without it the backend fails Zod validation at boot, which is the intended failure for a missing security control. The reasoning is recorded in `docs/adr/0002-shared-schema-row-level-security.md`.

**The owner's login is not the server's to hold.** `.env.booking-be`, which every backend container reads, has a placeholder for `DATABASE_URL` that names no database. The deploy hands the real one to the migrate and seed container alone, from its own shell (`docker compose run -e DATABASE_URL …`). The one-off commands on this page that run as the application role (`receipts:backfill`, `billing:sync-webhook-events`, `billing:backfill-methods`) need nothing extra. One that runs as the owner (`db:migrate`, `db:seed`, `e2e:studio`) is given the login for that run:

```bash
cd /root/stacks/booking-staging
( . ./.env.booking-db
  export DATABASE_URL="postgres://$POSTGRES_USER:$POSTGRES_PASSWORD@db-booking:5432/$POSTGRES_DB"
  docker compose run --rm -T -e DATABASE_URL booking-be npm run -s e2e:studio -- sweep )
```

The placeholder line, rather than no line, is for rolling back: an image from before the server stopped asking for `DATABASE_URL` refuses to boot without one. It can go once no such image is anyone's `PREVIOUS_IMAGE_TAG`.

**Outbound mail leaves on the platform's domain, and it must be one Resend has verified.** Every tenant's transactional mail is sent through Resend as `reservetoday.app`, wearing that tenant's display name and its own `Reply-To` — a tenant's *own* domain on the `From` line would fail that domain's SPF and DKIM, because Resend is not authorised there. One envelope address for members and staff alike, `noreply@reservetoday.app`, and the platform name `ReserveToday` — both constants in `be/src/lib/mailer.ts`, not env, so there is no mail identity to set per Environment. Every send goes through one paced queue that puts sign-in codes first and alerts on quota (`mail_quota_exhausted`, `mail_quota_daily_high`, `mail_quota_monthly_high` in the logs). The decision, the send gate and the upgrade path are in `docs/md/mail-identity.md`. **After deploying #153, delete the `MAIL_FROM_EMAIL`, `MAIL_FROM_PORTAL_EMAIL` and `MAIL_FROM_NAME` variables from both GitHub Environments** — nothing reads them.

**`PAYMENT_CREDENTIALS_KEY` seals a studio's own payment credentials.** Every studio charges on **its own** payment-provider account, and only there (#100, #293; `be/docs/adr/0013-tenant-supplied-payment-credentials.md`, `be/docs/adr/0007-every-studio-sells-on-its-own-account.md`): it supplies its secret key, the platform creates the studio's webhook endpoint on that account with it (#294), the super portal stores the key and the endpoint's signing secret encrypted, and every call on that studio's behalf is made against that account. This variable is the encryption key — base64, exactly 32 bytes, `openssl rand -base64 32`.

It is **required in both Environments**; the deploy refuses to proceed without it. Unset, the super portal answers `503 secret_storage_unavailable` rather than storing anything in the clear, so no studio can be given credentials — and **a studio with no credentials takes no online payments at all**: its checkouts are refused `payments_not_configured` and the member app shows "This studio isn't taking online payments yet." in place of a paid buy button ($0 purchases still go through). What it must not be is *changed*: rotating it orphans every stored credential, and each studio's have to be entered again — there is deliberately no second key to fall back to.

A studio's charges carry **no statement descriptor suffix**: its own account's statement already carries its name, set in that account's Stripe settings.

**Onboarding a studio is one field (#294).** In the super portal, open the studio's payment account and paste its Stripe **secret key** — nothing else. Saving it:

1. checks the key's mode against the environment — production accepts `sk_live_…` or `sk_test_…` (or their restricted `rk_live_…` / `rk_test_…` forms — a test key lets a studio be tried end to end with test cards before it takes real money, and the form warns that no real money will be taken), staging and development only `sk_test_…` / `rk_test_…`; a key of the wrong mode is refused before it reaches the provider and nothing is stored;
2. asks Stripe which account the key opens — that account id is what the super portal shows back;
3. **creates the webhook endpoint on the studio's own account**, at **`https://api.<root domain>/api/v1/webhooks/stripe/{slug}`**, subscribed to exactly the events in `PROVIDER_WEBHOOK_EVENTS` (`services/billing/provider-setup.ts`), pinned to the API version the backend reads;
4. stores the key and the endpoint's signing secret sealed, with the endpoint's id.

**Then switch off the provider's own receipt emails on the studio's account (#387).** In the studio's Stripe dashboard, Settings → Business → Customer emails, turn off **Successful payments**. The platform mails the member the studio's own Receipt in the purchase confirmation; left on, every paid purchase also sends the provider's receipt, so the member gets two. This is a manual step: the platform does not change the account's email settings from code. Check it before the studio's first live sale.

The URL is the studio's own because its account signs with its own secret and the URL is what selects which secret to verify against. It is built from `BETTER_AUTH_URL`, not the request, and is always `https://` off development, since behind the TLS-terminating proxy the request arrives as `http` (#276). An endpoint already at that URL on the account (one made by hand before #294) is replaced, not duplicated; endpoints at other URLs are left alone.

**Replacing a key** creates and stores the new endpoint first, then deletes the old one, so there is never a window with no working endpoint. **Removing credentials** ("Stop online payments") deletes the studio's endpoint on its account. Both deletions are best effort: if Stripe cannot be reached the credentials change still happens, and the log line `payment webhook endpoint not deleted` names the `accountId` and `webhookEndpointId` to delete by hand in the studio's Stripe dashboard. A save that fails after the endpoint was created deletes it again, so a retry never leaves two.

**A restricted key** must have the **Webhook Endpoints: Write** permission; without it the form says so, `400 provider_key_lacks_webhook_permission`, and nothing is created or stored. A standard secret key always can. To record what Stripe charged for each payment (`captureStripeFees`) it also needs three read permissions, named in [Stripe's permissions reference](https://docs.stripe.com/keys/permissions-reference): `payment_intent_read`, `charge_read` and `balance_read` (the one that covers `/v1/balance_transactions`); write access to the first two includes reading. Saving does not check these. Without them payments work as before, no fee is recorded, and the log line `Stripe refused the studio's key: its payment fees cannot be read` names the `accountId`. After the permission is added in Stripe, the fees start to fill in within a day; saving the credentials here again asks for them within 15 minutes. Saved keys still can't be viewed, only replaced. There is no shared endpoint any more — `/api/v1/webhooks/stripe` went with the platform account (#293).

**Rolling out #293 (the platform account stops being used).** Before the deploy: confirm production has no payments recorded against the platform account (`stripe_payments.provider_account_id IS NULL` — the platform's live account was never activated, so there should be none; staging's are test payments and may be abandoned), and enter each selling studio's own credentials **first** — the moment it ships, a studio without them stops taking online payments. After the deploy: delete `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` and `STRIPE_STATEMENT_DESCRIPTOR_PREFIX` from both GitHub Environments, and delete the platform account's webhook endpoints in the Stripe dashboard. A payment still recorded against the platform account is refused a Refund in the app (`payment_on_platform_account`) and has to be refunded from the Stripe dashboard.


**Env changes must update `.github/workflows/deploy-be.yml`** whenever a BE env var is added, renamed, or removed. The workflow's required-settings comment block AND the `echo "FOO=..."` lines that write `.env.booking-be` must both match `be/src/env.ts` exactly, save the three no deployment sets: `DEV_MAIL_ALLOWLIST`, which only a developer's machine reads ([`mail-identity.md`](./mail-identity.md)), and `RUN_JOBS` and `STRIPE_API_URL` (listed below) — and `be/.env.example` should reflect the same shape, and the [Secret rotation](#secret-rotation) table should gain its row. Forgetting any of these makes prod boot fail Zod validation or silently miss a value. Same rule applies to fe-client/fe-portal env: if you add a `NEXT_PUBLIC_*` var, remember it also has to be set in the Vercel project dashboard.

### Secret rotation

Every value the three apps and their deploy read. No values here — only where each lives and what
it costs to change. "GH env" is the branch's GitHub Environment (`staging` / `Production`, set in
both); "GH org" is the Blueprint-Agency organization; "host `.env`" is `.env.booking-be` on bpvps2,
which the deploy **rewrites from GitHub on every run** — so a backend secret is rotated in GitHub
and takes effect on the next deploy, never by editing the host file (it would be overwritten).

The general order for a key issued by a vendor: create the new key, set it, redeploy, check, *then*
revoke the old one. Both keys work in between, so nothing breaks. The rows that cannot overlap say so.

**Secrets**

| Variable | Used by | Lives in | Rotated by | How often | What breaks while it rotates |
|---|---|---|---|---|---|
| `BETTER_AUTH_SECRET` | be | GH env → host `.env` | Backend dev | On suspected leak only | It signs every session and encrypts staff/platform authenticator-app (TOTP) secrets. **No overlap:** every member, staff and super-portal session is signed out, and authenticator apps enrolled under the old secret stop verifying. Studio staff fall back to the emailed code and re-enrol. **Super portal operators have no such fallback, and their backup codes stop too:** clear each operator's two-factor with the lost-phone command (§ the `platform` pool, above) right after the deploy, and they set up again at their next sign-in. Rehearse on `staging` first. |
| `IMPERSONATION_SECRET` | be | GH env → host `.env` | Backend dev | On suspected leak only | Signs impersonation grants (`be/src/lib/impersonation-grant.ts`). No overlap: an impersonation in progress ends; start it again. |
| `DB_PASSWORD` (+ `DB_USER`, `DB_NAME`) | the deploy's migrate and seed step (`DATABASE_URL`), Postgres container | GH env → host `.env` | Backend dev | Yearly, and on leak | The deploy also writes it as the container's `POSTGRES_PASSWORD`, but Postgres reads that only when its data volume is first created — so changing the secret alone breaks the next deploy's migrate step. `ALTER ROLE … PASSWORD` in the running database first, then update the secret and deploy. |
| `DB_APP_PASSWORD` | be (`DATABASE_APP_URL`, the `booking_app` role) | GH env → host `.env` | Backend dev | Yearly, and on leak | The deploy's migrate step re-sets the role's password (`be/src/db/roles.ts`) just before the new container starts, so the old container loses new connections for the seconds in between. |
| `PAYMENT_CREDENTIALS_KEY` | be | GH env → host `.env` | Backend dev | Never, short of a leak | **No overlap and no second key:** rotating it orphans every studio's stored payment credentials, so every studio stops taking online payments until its credentials are entered again in the super portal. A studio's own Stripe keys are rotated by entering new ones there, not here. |
| `RESEND_API_KEY` | be | GH env → host `.env` | Backend dev | Yearly, and on leak | New key first. If the old one is revoked before the deploy, every mail — sign-in codes included — fails, so nobody can sign in. |
| `RESEND_WEBHOOK_SECRET` | be (`/api/v1/webhooks/resend`) | GH env → host `.env` | Backend dev | On suspected leak only | **No overlap:** Resend has one signing secret per webhook. Between rolling it in Resend and the deploy, deliveries fail verification and are retried by Resend, so bounce and complaint outcomes arrive late, not lost. Mail still sends. |
| `R2_ACCESS_KEY_ID` / `R2_SECRET_ACCESS_KEY` | be | GH env → host `.env` | Backend dev (Cloudflare admin) | Yearly, and on leak | New token first. Revoked early, uploads fail; images already on the CDN keep loading. |
| `R2_ACCOUNT_ID` / `R2_BUCKET_NAME` / `R2_PUBLIC_URL` | be | GH env → host `.env` | — | Not rotated (identifiers) | Kept as secrets, but not credentials. Changing them moves where images are read from. |
| `DOCKERHUB_TOKEN` | deploy | GH repo | Backend dev | Yearly, and on leak | Deploys fail at image push until updated. The running app is untouched. |
| `SSH_PRIVATE_KEY` | deploy | GH repo | Backend dev (bpvps2 admin) | Yearly, and when someone with access leaves | Add the new public key to `deploy@bpvps2` before removing the old one, or deploys fail at SSH. |
| `TS_OAUTH_CLIENT_ID` / `TS_OAUTH_SECRET` | deploy | GH org | Org admin (Tailscale) | Yearly, and on leak | Deploys of every repo using them fail to join the tailnet. The running app is untouched. |
| `CF_DNS_API_TOKEN` | Traefik (shared, bpvps2) | host `.env` only — the deploy leaves it untouched | bpvps2 admin | Yearly, and on leak | Certificate issuance and renewal (DNS challenge) fail. Live certificates keep working until they expire, so there are weeks of slack. |
| `TRAEFIK_DASHBOARD_AUTH` | Traefik (shared, bpvps2) | host `.env` only | bpvps2 admin | When someone with access leaves | Dashboard login only. Needs the Traefik container restarted. |
| `R2_ORIGIN` | cdn | Vercel (`booking-cdn`) | Frontend dev | Not rotated (a URL) | Changing it points the CDN at another bucket; needs `vercel deploy --prod` from `cdn/`. |

**Configuration, not secrets** — not rotated, listed so the table covers the whole env schema
(`be/src/env.ts`) and both frontends' public values:

- be, GH env vars: `PORT`, `FRONTEND_URLS`, `LOG_LEVEL`, `TRUST_CF_CONNECTING_IP`, `CLASSPASS_INBOUND_DOMAIN`.
- be, derived in the workflow: `NODE_ENV`, `APP_ENV`, `BETTER_AUTH_URL`, and `DATABASE_APP_URL` (built from the DB secrets above). `DATABASE_URL` is built from them too, for the migrate and seed step only; the server's env file holds a placeholder.
- be, smoke-test container only: `RUN_JOBS=false` (see the background cron jobs above); a stack's env file never holds it.
- be, never deployed: `STRIPE_API_URL` — deliberately not written by the deploy. It points the pull-request journeys at a Stripe stub (`docs/md/e2e-journeys.md`); a deployment reaches Stripe itself, and production refuses it at boot.
- fe-client and fe-portal, Vercel: `NEXT_PUBLIC_API_URL`, `NEXT_PUBLIC_ROOT_DOMAIN`, `NEXT_PUBLIC_APP_ENV`, `NEXT_PUBLIC_FARO_COLLECTOR_URL` (optional). `NEXT_PUBLIC_API_URL` and `NEXT_PUBLIC_FARO_COLLECTOR_URL` also feed the CSP — see below.
- Deploy, GH org vars: `BPVPS2_TAILSCALE_HOST`, `DOCKERHUB_USERNAME`.

### What the backend refuses under load

Limits are per process, in memory, and a restart forgives everyone; one backend process serves
every studio. The numbers, each with its reason, are constants in the files named.

- **Bodies** (`be/src/middleware/request-body.ts`). Read whole before the request takes a database
  connection. Ordinary bodies and webhooks: 1 MB, 20 seconds. A photo or a document: its route's own
  limit, two minutes. Too large is `413`, too slow `408`. Only the studio archive import may take
  longer: an hour, behind the super portal's gate. What all of them hold in memory is limited too,
  together and per address, with uploads counted apart from the rest: past it, `429`. A small
  ordinary body is refused only for its own address's part.
- **Rates** (`be/src/middleware/rate-limit.ts`). Every path has a loose budget per address, spent
  before any sign-in is read, and each signed-in person has one after it, with smaller ones for PDFs,
  exports, searches, uploads and partner lookups. Refused with `429 rate_limited`. The slug lookup,
  which the frontends' servers make from a few shared addresses, has a budget for names that are
  studios' and a smaller one for any other, and answers repeats of both from memory.
- **Connections** (`be/src/middleware/admission.ts`). Of the pool's 20, studio requests run on at most
  16 and one studio's on at most 12. The rest wait up to 5 seconds, then get a `503`. The health
  check, the webhooks, the super portal and the jobs do not queue there.

Every `429` and `503` carries `Retry-After`.

**Whose address.** `be/src/lib/client-address.ts` decides, for every limiter: the last entry of
`X-Forwarded-For`, the one Traefik adds. So the API must stay behind a proxy that writes that header
itself. Behind a CDN proxy that entry would be the CDN's own address, the same for everybody. For
Cloudflare, set the GitHub environment variable `TRUST_CF_CONNECTING_IP` to `true` and callers are
counted by `CF-Connecting-IP`, **but only after the host's firewall admits nobody except Cloudflare**:
anyone who can connect directly can write that header.

**In the logs** (`be/src/shared/flood-log.ts`). The first 10 refusals of a minute are ordinary access
lines, the rest are counted, and the minute ends with one `requests_refused` line of totals. The 100th
refusal in a minute writes one `warn` line, `code: "request_flood"`, repeated each minute the flood
lasts. That code is the one to alert on; `mostRefusedTenantId` on it names the studio, when one is.

### Security headers

Both frontends send the same hardening headers on every response, from `headers()` in their
`next.config.ts` (policy in `src/lib/security-headers.ts`, one copy per app): HSTS (two years,
subdomains), `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`,
`X-Frame-Options: DENY`, a `Permissions-Policy` that turns off camera, microphone, geolocation and
payment (except the portal's `camera=(self)`, for the check-in desk's QR scanner), and an **enforced**
Content-Security-Policy.

The CSP admits what the pages actually load: scripts, styles and fonts from their own origin; fetches
to the API origin, read from `NEXT_PUBLIC_API_URL` at **build** time — so changing it needs a Vercel
redeploy anyway; images from any `https:` host, because a studio's logo is a URL the studio owns.
Stripe needs no entry: checkout is a full-page redirect to Stripe's hosted page, and nothing loads
Stripe.js. Nothing frames the apps and they frame nothing. When `NEXT_PUBLIC_FARO_COLLECTOR_URL` is
set, its origin is admitted to `connect-src` too, also at build time.

**A second, stricter policy is sent beside it, reported and not enforced.** The two are alike but for
inline script: the enforced one allows `'unsafe-inline'`, and `Content-Security-Policy-Report-Only`
allows only a script carrying the request's nonce. `proxy.ts` makes the nonce (`requestPolicy` in
`src/lib/security-headers.ts`) and puts the policy on the request, where Next reads the nonce for its
own scripts, and on the response. The rules that keep it working:

- An inline script we write takes the nonce. In fe-client that is the `x-nonce` request header
  (`app/layout.tsx`, `app/stop-impersonating/route.ts`); the portal writes none.
- A nonce needs a page rendered per request. Every page is: both root layouts read `headers()`. A
  page made static, or cached with its HTML, would carry a stale nonce or none.
- The `matcher` in `proxy.ts` skips `_next` and any path ending in a file extension, so those answers
  carry the enforced policy alone. That includes the 404 page for a missing file, whose inline
  scripts have no nonce. Enforcing the nonce policy therefore means sending it from `proxy.ts` and
  keeping the one in `next.config.ts` off the paths the proxy covers: a browser applies every policy
  it is sent, and a skipped path must still get one.
- No report endpoint is set. A violation shows in the browser's console and, where
  `NEXT_PUBLIC_FARO_COLLECTOR_URL` is set, reaches Faro as a `securitypolicyviolation` event. A
  browser extension's own inline script causes one too.

**A credential in a link does not stay in the address bar or reach telemetry.** The pages a mailed
link opens keep its token in the tab's `sessionStorage` (`src/lib/link-token.ts`), and
`src/lib/telemetry-redaction.ts` removes token, grant, code and similar values from every URL on an
event.

The member app's image optimizer (`/_next/image`) fetches only from the hosts in
`fe-client/src/lib/image-hosts.ts`: the platform's CDN and the stock photos. A studio photo hosted
elsewhere is loaded by the browser from its own address, not through the optimizer.
