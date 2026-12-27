# Load test results

How much load the backend's host takes, measured, and how to measure it again.

**Last run:** 2026-12-27, on the version that is live from that day (backend image `d6250041`).

## 1. The answer

The host has **one CPU core, and that core is the limit**. Memory never was: about 2 GB stayed free throughout.

| | Comfortable | Ceiling | Past the ceiling |
|---|---|---|---|
| Members active at once | 35 | **about 50** | At 75 a typical page takes 3 s, at 100 it takes 6–7 s |
| Read requests | 35 a second | **about 45 a second** | Tops out near 65 a second |
| Logins | 5 a second | **about 6 a second** | They queue: at 8 a second each takes about 5 s |
| Package purchases | 5 a second | **about 6 a second** | They queue: at 10 a second, 6–7 a second finish |

- **An active member** opens a page, reads for 5–9 seconds and opens another. A page is seven requests.
- **Nothing failed**, even at 100 members. Past the ceiling the app is slow, not broken.
- **The rows share the core, so they do not add up.** Each was measured alone. With 50 members reading, 2 purchases a second took 6–10 s each.
- **The production-readiness target is 100 members and 10 staff** ([`spec-production-readiness.md`](./spec-production-readiness.md)). One core carries about half the members of that target. Real use on the day of the test was about a dozen members a day.

Two limits can be reached before the CPU's, and no server size changes them:

- **Members sharing one wifi share its rate limits**: 10 sign-ins a minute, and 100 public and 300 signed-in requests a minute (`be/src/services/auth/rate-limit.ts`, `be/src/app.ts`).
- **Sign-up needs an emailed code**, and the mail plan sends 100 emails a day for every studio together ([`email-deliverability-runbook.md`](./email-deliverability-runbook.md)).

## 2. The host

`bpvps2`: Hostinger KVM 1 in Kuala Lumpur, 1 vCPU (AMD EPYC 9354P), 4 GB of memory, 48 GB of disk. It runs both backends (production and staging), both databases, Traefik, the log and metrics collectors and the backup job. Those keep the core about 12% busy at rest. The frontends are on Vercel and were not load-tested: Vercel allows that only by arrangement.

## 3. The numbers

Two rounds, the same day. "Slowest 5%" is the 95th percentile: one page in twenty takes at least that long. Where two figures are given, they are the lowest and highest seen.

### Members reading

| Active at once | Typical page | Slowest 5% | Requests a second | Core busy |
|---|---|---|---|---|
| 25 | 0.24–0.37 s | 0.8–1.4 s | 25 | 56–62% |
| 35 | 0.33–0.42 s | 1.4 s | 35 | 68–75% |
| 50 (four runs) | 0.62–1.13 s | 2.0–3.9 s | 45–48 | 81–88% |
| 75 | 2.8–3.6 s | 6.0–10.1 s | 56–58 | 96–99% |
| 100 | 5.9–7.0 s | 11.0–13.8 s | 61–65 | 98–99% |

At 50 and above, the API used about 40–50% of the core and its database 22–28%.

### Everything else

| Load | Typical time | Slowest 5% | Outcome |
|---|---|---|---|
| 5 logins a second | 0.25 s | 1.8–2.4 s | all signed in |
| 8 logins a second | 4.6–5.2 s | 6.9–7.1 s | all signed in |
| 5 purchases a second | checkout 0.9–1.0 s, confirmation 1.5–1.6 s | 1.1–1.8 s, 2.0–3.4 s | all granted |
| 10 purchases a second | checkout 1.7 s, confirmation 3.5–4.4 s | 2.4–3.4 s, 4.2–6.0 s | all that started were granted; up to 12 of 151 never started |
| 44 members book one class within a second | 1.6–2.5 s | 3.0 s | all booked |
| 100 members book one class within a second | 5.0–8.5 s | 6.0–9.8 s | all booked |
| 50 members reading, 2 purchases a second | page 1.7–3.7 s, checkout 1.8–2.9 s, confirmation 4.4–6.7 s | 5.5–7.5 s, 3.9–5.1 s, 7.3–9.4 s | all granted |

The second round's raw output is in [`load-test-results/2026-12-27.txt`](./load-test-results/2026-12-27.txt). In the first round, the logins, purchases and booking rushes were sent from a PC through a shared network relay, so its slowest-5% figure for the 44-member rush measured the relay and is left out. An extra run of the last row through that relay had 2 of 79 purchases time out while connecting; the host had dropped no connection, and both runs on the host itself had none.

Production's own health check answered within 0.32 s throughout, and neither the API under test nor production logged an error.

### Before and after the freeze fix (#602)

The test found that ten payment confirmations at once stopped the API for good: each held a database connection while waiting for a second one, and there were ten. Nothing recovered it but a restart.

| Load | Before (image `8b1b2e25`) | After |
|---|---|---|
| 5 purchases a second | froze, twice out of twice | all granted |
| 10 purchases a second | froze | all that started were granted |
| 50 members reading, 2 purchases a second | froze | all granted |
| 25 members reading | 0.46 s, slowest 5% 4.9 s | 0.35 s, slowest 5% 1.2 s |
| 50 members reading | 1.13 s, slowest 5% 3.9 s | 1.16 s, slowest 5% 4.1 s |

The two reading rows were both sent through the relay, so they compare with each other and not with the tables above. The fix removed the freeze and **did not raise the ceiling**.

## 4. What this does not cover

- **Staff.** Nobody was using the portal during the runs.
- **Sign-up**, cancelling, waitlists, workshops and private sessions.
- **Traefik and TLS.** k6 spoke to the API directly.
- **The real Stripe and Resend.** A stand-in answered for Stripe in about 0.4 s, and no mail was sent.
- **Long runs.** Each lasted under a minute, so a slow leak would not show.
- **Members' own networks**, which add their travel time to every figure here.

Two things make the figures slightly pessimistic for production: the stack under test had a lower CPU priority than production has, and k6 took 2–5% of the same core.

## 5. Running it again

Run it after changing the host, or after a change meant to make the API faster or that adds queries to every request. The scripts are in `scripts/load-test/`. They build a separate stack beside production, with its own network, database and generated secrets, and fill it with 3,500 invented members and 88,000 bookings. They never touch the staging or production databases.

**It does share production's CPU.** The stack has a low CPU priority and memory caps, and pauses itself if production's health check takes over 3 seconds three times in a row or free memory falls below 250 MB. Still, pick a quiet hour, and don't run it during a deploy.

```bash
ssh bp-bpvps2 mkdir load-test
scp scripts/load-test/* bp-bpvps2:load-test/
ssh bp-bpvps2
cd load-test

bash stack.sh up                          # about a minute; tests the image production runs
bash run.sh warm 15 MODE=users N=10       # the first requests after a start are slow: ignore this one
bash run.sh u50 40 MODE=users N=50        # label, seconds, load
bash run.sh login5 20 MODE=login N=5
bash run.sh buy5 20 MODE=buy N=5
bash run.sh rush100 12 MODE=rush N=100 CLASS=0      # a new CLASS (0 to 39) for each rush
bash run.sh mix 40 MODE=users+buy N=2 VUS=50
bash stack.sh swap <image>                # another version of the API, on the same data

bash stack.sh down
cd .. && rm -r load-test
```

One at a time: two runs together measure each other. Read `page_ms med` and `p95` first, then `failed_steps`, then `host: busy`. Figures move by about a third between identical runs, and more past the ceiling, so repeat a run before believing a small difference. Copy `results/` off the host before removing the folder, and add the new round to this page.
