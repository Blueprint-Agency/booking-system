# Performance results

What the speed work of 2026-12-27 changed, measured before and after, and how to measure it again.
How much load the server takes is a separate question: [`load-test-results.md`](./load-test-results.md).

**How to read the numbers.** Everything was measured on one busy Windows PC, alternating the old and
new code. Compare before with after in a row; do not read a figure as what a member or staff member
waits in production. Request, query and byte counts are exact. Times move by a third or more between
runs. The local database is slower to reach than production's, which flatters the backend's gains.

## Backend

One invented studio of 5,000 members, 8,500 classes and 92,000 bookings beside four small ones.
Typical response (p50), 8 requests at a time, or 2 where marked †. Six alternated rounds.

| Request | Before | After | Requests a second |
|---|---|---|---|
| Member schedule, 7 days | 173 ms | 88 ms | 43 → 77 |
| Member past bookings | 46 ms | 26 ms | 165 → 284 |
| Admin schedule, 7 days | 136 ms | 87 ms | 57 → 90 |
| Admin receipts | 56 ms | 25 ms | 133 → 293 |
| Admin bell † | 416 ms | 50 ms | 3.5 → 32 |
| Admin Trials filter † | 309 ms | 72 ms | 5.2 → 22 |
| Admin Finance, a month † | 387 ms | 196 ms | 4.5 → 9.7 |
| Admin staff list † | 472 ms | 22 ms | 3.4 → 78 |
| Super portal studios | 24 ms | 12 ms | 298 → 631 |
| Public slug lookup | 3.6 ms | 3.5 ms | 2,049 → 2,138 |

**Finance for a whole year is no faster** (1.6 s before, 1.7 s after, in an earlier run). It returns
the whole period, 18 MB for a year; paging it is the fix.

What was slow, and what was done:

1. **Every query was planned from nothing and took two round trips.** Statements inside a transaction
   are now kept prepared (`be/src/db/prepared.ts`).
2. **Indexes on a status column did nothing for the app.** Behind Row-Level Security, Postgres will not
   look an enum up in an index. Migration `0160` puts the status in the index's `WHERE` instead. The
   query has to spell the status out in its text, not send it as a parameter, to use one.
3. **The staff list ran six queries a person** and waited on each person's leave lock. It is one
   batched read, and locks only for a leave year nobody has opened.
4. **The bell, Finance and Trials read the studio's whole history** for a handful of rows.
5. **A session check was two reads on every request.** It is one, and every refusal, expiry and renewal
   still goes to Better Auth.
6. **JSON and CSV went out uncompressed.** Reads of 4 KB or more are gzipped
   (`be/src/middleware/compress.ts`). The auth routes are left alone.

**Cost:** a warm database connection holds about 34 MB, up from 24.5 MB, so roughly 200 MB more with
all 20 open.

Flamegraphs of the backend under load, taken before the review fixes (open in a browser):
[member before](./performance-results/member-before.svg), [member after](./performance-results/member-after.svg),
[admin before](./performance-results/admin-before.svg), [admin after](./performance-results/admin-after.svg).

## Member app

Production build, a phone-sized Chromium at 150 ms latency and 1.6 Mbps. Every page loads about 37 KB
(13–14%) less JavaScript. The page was ready sooner in 60 of 84 paired loads with the CPU slowed four
times, and in 29 of 36 at full speed. Two pages timed again on the reviewed code, CPU slowed four times:

| Signed in, content visible | Before | After | Rounds won |
|---|---|---|---|
| Schedule | 6.9 s | 5.6 s | 4 of 5 |
| Packages | 4.4 s | 4.2 s | 4 of 5 |

- Error monitoring (Faro) loaded before the app did. It now comes 5 s after the page, or at the first error.
- A page's reads waited for its scripts. They are sent as the page opens (`fe-client/src/lib/early-reads.ts`);
  keep the list there in step with the pages. `next dev` warns when it is not.
- The signed-in schedule and packages pages were drawn twice.

**Not shown to be faster:** signed-in checkout and bookings. **Slower:** with the backend hanging, the
error message can take about 30 s instead of 15.

## Staff portal

Production build, Chromium with the CPU slowed four times, 40 ms latency, 10 Mbps, 614 members and 512
classes. Every page loads about 35 KB less JavaScript, Customers 85 KB less. Five rounds:

| Page ready | Before | After | Rounds won | Requests |
|---|---|---|---|---|
| Schedule | 4.5 s | 3.5 s | 4 of 5 | 127 → 49 |
| Customers | 3.5 s | 2.5 s | 5 of 5 | 66 → 45 |
| Packages | 3.4 s | 2.8 s | 4 of 5 | 56 → 55 |
| Staff | 3.2 s | 2.8 s | 4 of 5 | 49 → 48 |
| Finance | 3.2 s | 3.5 s | 2 of 5 | 60 → 60 |
| Instructor schedule | 3.0 s | 3.1 s | 2 of 5 | 54 → 41 |

Finance and the instructor schedule won 6 and 5 of 6 further rounds on a quieter machine, so they are
probably faster and not proven. Typing a name in Finance search makes 2 requests instead of 22; moving
to the next week makes 2 instead of 66.

- Every link on screen fetched its page ahead, and opening it fetched it again. A page is now fetched
  when a pointer, finger or focus rests on its link (`fe-portal/src/components/ui/link.tsx`). The menus
  still fetch their loading frame on sight, so a click there answers at once.
- The session and the staff member were read one after the other. They go out together.
- Finance read its whole ledger again at every letter typed.

**Slightly worse:** the slowest click response on next week, by about 56 ms, and blocking time on the
Staff page and on the way from Schedule to Customers.

## CI and deploys

| | Before | After |
|---|---|---|
| Checks on a pull request (before: median of 20 runs; after: the first green run) | 314 s | 205 s |
| What the server downloads for a deploy | 71.2 MB | 2.8 MB |
| Backend image | 622 MB | 491 MB |
| Backend container start | 19–21 s | 5–11 s |
| Backend `tsc --noEmit`, repeated | 48 s | 6–10 s |

The test shards are cut by how long each file takes (`testing.md` § Shards in CI), and a newer push to a
pull request cancels its older run.

## Found and left

- Paging Finance, the only fix for a long period.
- Marking Postgres's enum comparison leakproof would let ordinary indexes work behind Row-Level
  Security. It changes a security-related system function, so it needs a decision of its own.
- `start_interval: 1s` on the backend's health check, in the infrastructure repo: the first check waits
  15 s on every deploy.
- The host's ceiling (`load-test-results.md`) has not been measured again since this work.

## Measuring again

The backend's benchmark is `be/tools/bench/`: fill a database with `seed.ts`, then use `run.ts`; the top
of each file says how. It refuses any database not named `reservetoday-perf-*`. Judge a change by queries and pages read first,
then by times, and always against the old code in the same run.
