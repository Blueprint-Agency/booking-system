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

**Finance for a whole year was no faster** (1.6 s before, 1.7 s after, in an earlier run). It returned
the whole period, 18 MB for a year. Fixed since: [Finance, January 2027](#finance-january-2027).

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

### Connections and jobs, January 2027

Measured as the app's own role on a Mac, Postgres 16 held to one core and 1 GB, over an invented studio
of 12,300 classes, 90,000 class bookings and 5,000 private sessions beside four small ones. "Five years"
is the same studio with five times the history. 67 kinds of request, 40 of each, got the old code's answer.

| | Before | After |
|---|---|---|
| A quiet studio's staff page, 5 calls at once: typical (three rounds) | 57–67 ms | 42–46 ms |
| The same, slowest 5% | 129–176 ms | 96–97 ms |
| Postgres's CPU for 300 such pages | 14.9–18.4 s | 11.7–12.9 s |
| Trials filter and bell together, on new connections | 142 ms | 87 ms |
| A member's page on the day their session is extended, typical call | 50 ms | 14 ms |
| Pages read by the admin bell, one year / five | 10,719 / 48,207 | 6,896 / 26,675 |
| Pages read by the instructor bell, one year / five | 615 / 2,151 | 236 / 260 |
| Job that closes ended private sessions, every studio, five years | 43 ms | 4 ms |
| Job that expires waitlists, every studio, five years | 93 ms | 7 ms |

1. **The driver replaced every database connection after 30 to 60 minutes**, and the next request on it
   planned everything from nothing. They are kept for a day, and closed after 15 minutes unused. In the quiet
   studio above, the old code's connections were closed at the rate the driver does for about 2 to 3 requests
   a minute; with none closed it was as fast as the new. The one used last is used next, so that few hold
   the memory (`be/src/db/index.ts`).
2. **Postgres compiled plans it guessed would be expensive**, which cost 50 ms and saved nothing. Off.
3. **A page's calls queued behind one another to extend the same session.** For staff and members one
   extends it and the rest go on.
4. **Two jobs read every session and class there has ever been** to find the few still open.
5. **All ten jobs began in the same second.** They begin four seconds apart.

**Memory:** a connection that has seen every page holds about 40 MB and levels off there. Twenty of them
would be 800 MB of the container's 1 GB, and one busy minute left about 16 warm (560–640 MB), which is why
the unused ones are closed after 15 minutes. Six busy at once held 235 MB in all after 3,700 requests.
**Leave Postgres's plan compiling (`jit`) off:** with it on, a warm connection holds about 49 MB.

**Tried and dropped:** sparing new connections Postgres's list of types (1 to 2 ms each, and they are rare
now), and reading the bouncing addresses another way (fewer pages with one year of mail, as many with five).

`BENCH_YEARS=5` seeds and measures the longer history; `run.ts cold` and `run.ts jobs` measure new
connections and the jobs.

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
  when a pointer, finger or focus rests on its link (`fe-portal/src/components/ui/link.tsx`).
- The session and the staff member were read one after the other. They go out together.
- Finance read its whole ledger again at every letter typed.

**Slightly worse:** the slowest click response on next week, by about 56 ms, and blocking time on the
Staff page and on the way from Schedule to Customers.

## Finance, January 2027

Old and new code in turns, on a Mac that other work kept busy, over an invented studio of a real one's
size: 3,700 members, 12,300 classes, 5,000 private sessions, 96,000 bookings, 6,200 packages, and every
kind of sale and Refund. "Opening Report" is what the page asks for first. 1,258 answers were compared
with the old code's, byte for byte, and all are the same: every filter and order over a month, a quarter
and a year, and some of them over 19 more periods. The first 100 rows were the top of the whole list,
under the same figures, in all 972 compared.

| Request | Queries | Pages read | Alone | On a new connection | Node's CPU | Sent |
|---|---|---|---|---|---|---|
| Summary, a month | 43 → 25 | 17,964 → 13,540 | 67 → 42 ms | 129 → 83 ms | 33 → 24 ms | 4 KB |
| Summary, a year | 43 → 25 | 60,316 → 53,301 | 323 → 228 ms | 342 → 261 ms | 287 → 249 ms | 1 KB |
| Opening Report, a month | 45 → 43 | 21,612 → 17,696 | 190 → 126 ms | 227 → 217 ms | 93 → 52 ms | 214 → 11 KB |
| Opening Report, a year | 45 → 43 | 63,956 → 60,046 | 561 → 391 ms | 741 → 374 ms | 609 → 397 ms | 2,580 → 11 KB |

Six at a time, a month: Summary's p50 went from 219 to 163 ms and its p95 from 273 to 221; opening
Report from 290 to 207 and from 498 to 341.

Time until the figures show, production build, CPU slowed four times, 40 ms latency, 10 Mbps, eight rounds:

| | Before | After | Rounds won |
|---|---|---|---|
| Report, a year | 5.8 s | 3.3 s | 8 of 8 |
| Report, a month | 2.1 s | 1.5 s | 8 of 8 |
| Summary, a year | 2.7 s | 2.4 s | 4 of 8 |
| Summary, a month | 1.4 s | 1.5 s | 6 of 8 |

**Summary is not shown to be faster on the page:** its request is, and the rest of the wait is the
portal starting up.

- Summary read what only a listed row says (names, Locations, who sold it) and threw it away. It now
  reads the same rows by the same rules without those (`getFinanceFigures`).
- Some thirty reads were asked one after another. Those that need nothing of each other go together.
- Report was sent every row to show 25: 23 MB of JSON for a year, 1.9 MB for a month. It opens on the
  first 100, with the count and figures of all of them, and reads the rest past those.
- To mark the pay that was changed, Report read the whole audit log. Migration `0170` indexes only those rows.

**Tried and dropped:** an index of the payments with a part refund. It read fewer pages in no less time; one
read in place of two did better.

**Unchanged:** saving an amount still reads every row again, so that each stays where it was.

## Opening a staff portal page, January 2027

Production build on a Mac shared with other work, 5,000 members and 20 classes a day, 40 ms latency and
10 Mbps, full-speed CPU. "Returning" is a browser that holds the portal's scripts, as most are. Time
until the page stops changing, median of three alternated rounds:

| Page | First visit | Returning | Requests to the backend |
|---|---|---|---|
| Schedule | 501 → 504 ms | 208 → 189 ms | 7 → 6 |
| Attendance | 533 → 502 ms | 249 → 130 ms | 5 → 4 |
| Customers | 575 → 460 ms | 240 → 141 ms | 6 → 4 |
| One customer | 553 → 506 ms | 265 → 193 ms | 6 → 5 |
| One class | 592 → 528 ms | 285 → 185 ms | 10 → 9 |
| ClassPass | 572 → 527 ms | 432 → 189 ms | 9 → 9 |
| Finance | 520 → 461 ms | 220 → 175 ms | 7 → 6 |
| Receipts | 463 → 412 ms | 194 → 124 ms | 5 → 4 |

On a phone-sized screen with the CPU slowed four times, 100 ms and 4 Mbps, on a busier machine (four
rounds for the pages, two for the taps):

| Phone | Before | After | Rounds won |
|---|---|---|---|
| Schedule, first visit | 1,877 ms | 1,547 ms | 3 of 4 |
| Customers, first visit | 1,641 ms | 1,286 ms | 4 of 4 |
| One customer, first visit | 1,621 ms | 1,494 ms | 2 of 4 |
| Receipts, first visit | 1,540 ms | 1,560 ms | 3 of 4 |
| Instructor schedule, first visit | 1,593 ms | 1,416 ms | 4 of 4 |
| Customers, returning | 752 ms | 545 ms | 4 of 4 |
| Tap Attendance in the menu | 618 ms | 299 ms | 2 of 2 |
| Tap Receipts in the menu | 626 ms | 198 ms | 2 of 2 |
| Tap Class packages in the menu | 878 ms | 191 ms | 2 of 2 |

- Every page waited for its scripts, then for the staff member, and only then asked for its own data.
  The document now sends all three at once, and a followed link sends the next page's reads with the
  click (`fe-portal/src/lib/early-reads.ts`). Keep `page-reads.ts` beside it in step with the pages: a
  journey opens every page listed there and fails on a read nobody used or one asked twice
  (`e2e/journeys/early-reads.spec.ts`). Neither it nor the warning in `next dev`, which names an unused
  read of a first load only, notices a read that could be listed and is not. Nothing is kept: each answer
  is used once, by the page it was asked for, and a write, a sign-out or a change of location drops what
  is left. What a click asked for is used for two seconds at most; a page that took longer asks again.
  What the document asked for is used for up to 15 seconds, so a change somebody else makes while a slow
  first visit is still loading its scripts is missed until the page next reads. That is accepted.
- The menu fetched each page's loading frame. React holds a frame it has shown for 300 ms, so the page
  waited however soon it was there. The menu now fetches whole pages, once the page in front is done.
- The bell's counts, the slowest of the shell's reads, went out beside the page's own. They wait for it.
- Every page read the full list of locations, and Customers the Entities, and did not use them.

**The cost:** on a large screen the menu fetches about 90–170 KB of other pages' scripts after a first
visit's page is up, once per deploy, and a phone about 30–70 KB; a browser set to save data fetches none.
The number of page requests to Vercel is unchanged. **Not shown to be faster:** Schedule on a first desktop visit, PT requests on one, typing in
a search and Back. Next week may be some 10 ms slower; it makes the same one request. CPU profiles show no hot spot: React, the browser and the network share
the time.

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

- Finance's pay (`services/payroll/list.ts`): supporting pay looks up each class of the period in turn, 23,000
  of the 53,000 pages a year's Summary reads, and its six reads still go one after another.
- Finance's Report asks for the summary's figures beside its list, for how many sessions need an amount.
  The list could say so itself.
- Marking Postgres's enum comparison leakproof would let ordinary indexes work behind Row-Level
  Security. It changes a security-related system function, so it needs a decision of its own.
- `start_interval: 1s` on the backend's health check, in the infrastructure repo: the first check waits
  15 s on every deploy.
- The host's ceiling (`load-test-results.md`) has not been measured again since this work.

## Measuring again

The backend's benchmark is `be/tools/bench/`: fill a database with `seed.ts`, then use `run.ts`; the top
of each file says how. It refuses any database not named `reservetoday-perf-*`. Judge a change by queries and pages read first,
then by times, and always against the old code in the same run.
