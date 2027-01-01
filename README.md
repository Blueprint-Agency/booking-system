# ReserveToday

Booking and management software for yoga studios. Members book and pay online; staff run the schedule, attendance, packages and pay from one portal.

**[reservetoday.app](https://reservetoday.app)** · [Releases](https://github.com/Blueprint-Agency/booking-system/releases)

## What it does

- **Booking:** classes, workshops, private sessions and waitlists
- **Packages:** credits, unlimited plans, trials and promo codes
- **Payments:** cards through Stripe, and PayNow
- **Attendance:** QR scanning, and a status with its history for every booking
- **Team:** instructor pay, leave and permissions
- **Many studios:** each has its own address, branding, members and logins

## How it is built

| Folder | What it is | Stack | Local port |
|---|---|---|---|
| `fe-client/` | Member app | Next.js, Tailwind | 3000 |
| `fe-portal/` | Staff portal, and the super portal that manages studios | Next.js, Tailwind | 3001 |
| `be/` | API and background jobs | Hono, Drizzle, Postgres | 4000 |
| `cdn/` | Serves uploaded images | Vercel edge function | |
| `e2e/` | Browser tests | Playwright | |
| `docs/` | Specs, decisions and runbooks | | |

One deployment serves every studio. A studio is a row in the database, called a **Tenant**, and Postgres row-level security keeps each one's data apart. Adding a studio never needs a deploy.

## Run it locally

You need Node.js 22, Docker and `make` (WSL or Git Bash on Windows).

```bash
cp be/.env.example be/.env   # then fill it in
make init                    # install, start Postgres, migrate, seed, build
make dev                     # start all three apps
```

The seed creates no studios. Create one from the super portal.

| Command | What it does |
|---|---|
| `make dev` | Start all three apps |
| `make preflight` | Run CI's checks on the apps you changed |
| `make migrate` | Apply database migrations |
| `make generate` | Create a migration from a schema change |
| `make studio` | Browse the local database |
| `make up` / `make down` | Start or stop Postgres, keeping its data |
| `make reset` | **Delete** the local database |

## Ship a change

```text
branch ─> PR to staging ─> test on staging ─> release PR to main ─> production ─> tag and release notes
```

1. Branch from `staging`, and open a PR back to it. CI must pass.
2. Merging to `staging` updates the staging site. Try the change there.
3. A release PR takes `staging` to `main`. Merging it updates production.
4. Once the live site is checked, tag that commit (`v1.2.0`) and publish its release notes.

Commits and PR titles follow [Conventional Commits](https://www.conventionalcommits.org), with who is affected in brackets: `fix(staff): keep the scanner open after a refused scan`.

## Rules worth knowing

- **Never name a real studio in this repo.** Its name, branding and copy are its own rows. Tests use two invented ones, `northwind` and `acme`.
- **Never commit secrets** or `.env` files.
- **Migrations only add.** See [`be/src/db/migrations/README.md`](be/src/db/migrations/README.md).
- **Never weaken a test to make it pass.**

## Docs

| Read this | For |
|---|---|
| [`prd.md`](docs/md/prd.md) | What the product should do |
| [`fe-client-features.md`](docs/md/fe-client-features.md) | The member app |
| [`admin-restructure.md`](docs/md/admin-restructure.md) | The staff portal |
| [`backend-architecture.md`](docs/md/backend-architecture.md) | The backend, database and integrations |
| [`testing.md`](docs/md/testing.md) | Running and writing tests |
| [`deployment.md`](docs/md/deployment.md) | Deploying, rolling back and maintenance mode |
| [`docs/adr/`](docs/adr) | Why things are the way they are |

## Licence

Copyright © Blueprint Agency. All rights reserved.
