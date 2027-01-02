# fe-client — Feature Breakdown

A reference for the **business logic** and **user journey** behind every client-facing feature in `fe-client/`. Written for an agent that will plan the admin-side counterpart in `fe-portal/`. Where state on the client is read-only, the admin app is where it's *written* — every "Where admin comes in" callout flags the data the admin must manage.

**Scope.** A 2-app suite — `fe-client` (member-facing booking app) and `fe-portal` (staff-facing back office) — serving **every** studio on the platform from one deployment of each. Everything below describes what one studio's members see; which studio a request is about is resolved from the hostname (`spec-tenant-resolution.md`).

> **Superseded on tenancy.** This paragraph used to read "a dedicated suite for one studio… not a multi-tenant SaaS… studio data lives as a single set of values". All of that is now false: studio-specific data (locations, branding, copy, policies, products) is per-Tenant, owned and edited by that studio's own admins, and fenced by Row-Level Security. The feature descriptions themselves still hold.

A studio has as many Locations as it has — one, several, or none yet. No rule anywhere may assume a particular number.

---

## 0. Cross-cutting concepts

These show up in many features. Understanding them up front makes the rest read more cleanly.

### 0.1 Credit system (group classes)

- **Credit** = currency for **group classes only**. Earned by purchasing a Bundle, or held implicitly by an Unlimited package.
- ~~A user can hold a Bundle **OR** Unlimited at a time, **never both** at the same time.~~ Superseded: a member may hold, and have running, any number of Credit Bundles, Unlimited Plans and a Trial at once, and picks which one pays when they book (§3.1; `be/docs/adr/0010-several-packages-run-per-family.md`).
- A class booking deducts **1 credit** at the moment of confirmation.
- Cancelling before the class's window returns the credit while the member is under the cancellation cap (or always, with the cap switched off), and loses it once they are over; inside the window the cancel is a **late cancellation** and the credit is kept; once the class starts it cannot be cancelled (§0.6).
- Workshops do **not** consume credits — they're paid directly per workshop.

### 0.2 Session entitlement (private training)

- **Sessions** = a separate currency for **private training only**.
- Held by VIP packages (1-on-1 / 2-on-1).
- Sessions are deducted **when a PT request is submitted** (1 for 1-on-1, 2 for 2-on-1), so two requests can't spend the same session; scheduling deducts nothing more. A request that expires or is cancelled before it is scheduled gives them back. The package's clock starts only once a session is scheduled (`be/docs/adr/0011-pt-activates-on-scheduling.md`).
- PT bookings are **request-driven** — clients submit preferred slots, the studio triages and schedules. There is no public instructor-availability calendar in v1.

### 0.3 Locations

- The studio has **2 locations**. Locations are a separate entity (not a label).
- Sessions, instructors, and class schedules are scoped to a `locationId`.
- Packages and credits are **cross-location** (1 credit works at either studio).
- The `Classes` page filters by location via a pill toggle (per-page, not global nav).

### 0.4 Booking states (covers all booking types)

| State | Meaning |
|---|---|
| `confirmed` | Class/workshop seat held; private session approved by studio |
| `pending` | Private-session request awaiting studio response (≤12h SLA) |
| `cancelled` | User or admin cancelled |
| `attended` | Client checked in (QR scanned) |
| `late` | Checked in after start |
| `no-show` | Did not check in within window |

### 0.5 Per-booking QR

- Every confirmed booking generates a **QR per session** (not a generic per-user QR).
- Format: `RT-BOOKING-{bookingId}-{sessionId}`.
- Front-desk scans → marks attendance → updates `attended`/`late`.

### 0.6 Cancellation policy (set in admin)

The studio sets a class window, a PT window, and a **cap**: how many cancellations a member may make per cycle and still get the credit back (class and PT share one count). The cap can be switched off on the Policy page; then every cancel made in time returns, and nothing a member sees mentions a cap. Every class follows the studio's class window; no class carries its own.

A member can cancel a **class** until it starts (`422 class_started` after). The class's **window** decides whether the credit comes back: inside it the cancel is a **late cancellation** — it goes through, the credit is kept, and it counts toward the cap (#318). A scheduled **PT session** is different: its window is a deadline, and inside it the server refuses (`422 cancellation_window_passed`) and the member has to contact the studio.

| Booking type | Cancelled in time, under the cap (or cap off) | Cancelled in time, over the cap | Inside the window | After the start |
|---|---|---|---|---|
| Class (credit-paid) | Credit returned | Cancelled, credit lost | Late cancellation, credit lost | Refused |
| Class (Unlimited) | Place freed, nothing to return | Place freed, nothing to return | Late cancellation, place freed | Refused |
| Class the studio moved to another start time after it was booked | As in time | As in time | As in time | Refused |
| Private (pending) | Sessions returned | Sessions returned | Sessions returned | — |
| Private (scheduled) | Session returned | Cancelled, session lost | Refused | Refused |

Workshops are not cancelled by members (non-refundable). Every member cancel is recorded and counts toward the cap — Unlimited ones and late ones included, a class the studio moved excepted (`be/CONTEXT.md` § Moved class) — and they are recorded with the cap off too, so switching it back on counts the ones already in the cycle.

fe-client reads the numbers from `GET /public/cancellation-policy` — none are compiled in — and states them on the schedule before a member books, in the cancel dialogs, and in the PT footnote. Each upcoming class booking carries `cancel_deadline` and says "Cancel by {time} to avoid a late cancellation." (or "Cancelling now is a late cancellation."); one with `class_moved` says instead, on its card, its overlay and in its cancel dialog, "The studio changed the time, so you can cancel free until it starts." Cancel is offered on every confirmed booking until the class starts. The class cancel dialog reads the booking's `cancel_preview` from `GET /me/bookings/:id` when it opens — the server's own answer, cap included — and warns "This is a late cancellation — your credit won't be returned." when it applies. Member-facing copy never says "refund" for a credit or session coming back; a refund is money. Copy lives in `fe-client/src/lib/cancellation-copy.ts`.

Reschedule is implemented as cancel + rebook — re-evaluated against policy.

### 0.7 The studio's clock

Every date and time in the member app is read on **the studio's time zone** (`tenants.timezone`), never the member's device and never a fixed Singapore offset: a class at 6:00 pm is 6:00 pm to a member on holiday in another zone, because the room opens at the studio's 6:00 pm. The zone arrives with the slug lookup the proxy already makes, through the brand object the root layout provides (`useStudioZone`), and every screen formats and counts through one module that takes it as an argument (`fe-client/src/lib/studio-time.ts`).

- **A day** is the half-open window from the studio's midnight to the next midnight, so 23 or 25 hours long on a daylight-saving change. The schedule opens at the studio's midnight and groups classes under the studio's days.
- **"N days ahead"** (the private-session Book in advance window) counts calendar days of the studio, not multiples of 24 hours.
- **What the server stamps, the app mirrors.** A package's end is the server's UTC arithmetic — its validity in 24-hour days from the moment it starts, and the Add-On's months as UTC calendar months — so across a daylight-saving change an end sits an hour off the studio's wall clock. The PT picker's "Runs until" and the Add-On's part-month sentence follow the server's rule, not the studio's calendar, so they never contradict what the server will accept or charge.
- **No studio, no clock.** Outside a studio (the bare root domain) there is no zone and reading one is an error, never UTC; a zone this browser does not know shows a notice in place of the app rather than a blank screen.
- **A wall time** the member picks for a private session (date and start time) is the studio's wall clock. One in a spring-forward gap lands an hour later; one that occurs twice takes its first occurrence.
- **A plain date** (a proposed session day) names a day, not a moment, and is shown as that day whatever the zone.

---

## 1. Authentication & onboarding

### 1.1 Register `/register`

> **As built (#117, #173):** Register takes first name, last name, email, phone, gender (Female / Male / Prefer not to say) and a password (8 characters or more, typed twice and matched on the page), emails a 6-digit code, and the code proves the email before the account and the studio's member record are created together (`POST /public/members/register`, `be-client.md` §4f). Login is email first, then the password, or "check your email" when the address has no password yet and a set-password link goes out (§1.4). The fuller journey below (phone OTP, T&C, referral, Google) is not built yet.

**Business logic**
- Required fields: First name, phone, email, password (≥8), confirm password, T&C accepted.
- Optional: gender, DOB, referral code (auto-prefilled from `?ref=` link).
- Account is created in a **half-verified** state — both phone OTP and email link must be verified before the first booking is allowed. Bookings/checkout pages should block unverified users.
- Referral code, if valid, links the new user to the referrer's record so the referrer earns credit upon the referee's first paid booking (see §13.5).

**User journey**
1. User lands on `/register` (often from a referral link with `?ref=YS8472`).
2. Fills form. Inline "Send OTP" on the phone field triggers a phone OTP send.
3. Submit → account created → routed to `/verify-phone`.
4. Enters 6-digit OTP → routed to `/verify-email`.
5. Email OTP entry (6-digit) with 30s resend cooldown.
6. On both verified → home (or back to the page they came from via `?next=`).

**Where admin comes in**
- Admin needs to view accounts in any state (unverified / phone-verified / fully verified).
- Admin should be able to **manually verify** a user (waive OTP) for support cases.
- Admin must be able to inspect the **referral chain** that produced an account.

### 1.2 Verify Phone `/verify-phone` & Verify Email `/verify-email`

**Business logic**
- 6-digit numeric OTP.
- Resend has a cooldown timer (30s).
- Used for both registration and password reset (phone only).

**User journey**
- 6 single-digit inputs auto-advance focus on type and back-focus on backspace.
- "Resend code" disabled until cooldown elapses.

**Where admin comes in**
- Admin can resend or override OTP for stuck users.
- Admin sees verification timestamps on the user record.

### 1.3 Login `/login`

**Business logic**
- Email → a 6-digit code emailed to it (#117). An address with no member record at this studio is sent to register; a member the studio has blocked is refused.
- "Remember me" extends session.
- `?next=` query string preserves intended destination after login (e.g., from a CTA on Classes).

**User journey**
1. Email + password → submit.
2. On success → redirect to `next` or home.
3. Errors render inline; form keeps state.
4. Google sign-in button is present (treated as same identity as email when emails match).

**Where admin comes in**
- Admin needs an "impersonate user" path (already done in `fe-portal`).
- Admin needs to disable login (suspend account).

### 1.4 Forgot / Reset Password `/forgot-password`, `/reset-password`

> **As built (#173):** "Forgot password?" on the password step mails a set-password link, and so does the email step when the address has no password yet. An address with no account at this studio is not sent to "check your email": the email step says there is no account here and links to registration (`account_not_found`). The link is single use and lasts 30 minutes. It lands on `/set-password`, and setting the password signs the member in. The profile page (`/account/profile`) has a "change password" card: current password plus the new one. See `be-client.md` §4f.

**Business logic**
- Step 1: phone number → send OTP.
- Step 2: enter OTP → enter new password + confirm with strength indicator.
- On success, redirect to `/login`.

**User journey**
- Two-step linear flow with a "Back" affordance from step 2.

**Where admin comes in**
- Admin can trigger a password reset email/SMS on behalf of a user.

### 1.5 Waiver

**Not being built** (product decision, 2026-10-24; #233 closed as not planned). There is no `/waiver` page; a member is never asked to sign a waiver, and nothing is gated on one.

---

## 2. Marketing & landing

### 2.1 Home `/`

**Business logic**
- Public, unauthenticated marketing page. No data dependencies beyond static studio content.
- Sections (in order):
  1. **Hero** — eyebrow, rotating headline word ("Classes / Workshops / Private Sessions / Packages"), subhead, primary CTA → `/classes`, secondary → `/packages`.
  2. **Locations** — both studios with address, photo, hours.
  3. **FeatureGrid** — 6 feature tiles (Easy booking, Class packages, Private sessions, Workshops, QR check-in, Referral rewards).
  4. **FeatureDeepDive** sections — paired blocks for classes and packages (image + bullets + CTA).
  5. **ShowcaseGrid** — workshops/specialties imagery.
  6. **Testimonial**.
  7. **CtaBanner** at bottom.

**User journey**
- Anonymous visitor scrolls; CTAs hand off into `/classes` or `/packages` for browse, or `/login` / `/register` for first-time users.

**Where admin comes in**
- Hero copy, locations content, feature tiles, testimonials, CTA banner are all editable from admin. The admin app should expose a **Marketing / Site Content** surface where a studio's own staff can update copy and imagery without a code deploy.

### 2.2 Pricing `/pricing`

**Business logic**
- Public-facing summary of bundle / unlimited / private package tiers (read-only browse before signup).
- Mirrors the catalogue but with marketing framing — no Buy CTA without auth.

**User journey**
- Visitor reads tiers → "View packages" CTA → routed to `/packages` (which requires auth to actually purchase).

_As built:_ there is no separate pricing page: `/pricing` redirects (308) to `/packages` (`fe-client/next.config.ts`), so the tiers a visitor reads are the catalogue itself, browsable signed out. Purchase opens the sign-in gate and starts no checkout until the visitor has signed in (CAT-02).

**Where admin comes in**
- Pricing tiers are published from the same Products catalogue admin manages.

---

## 3. Classes (group)

### 3.1 Browse `/classes`

**Business logic**
- Schedule is generated from **session templates** by location/instructor, materialised as concrete sessions for the selected week.
- Filters: location (one at a time — no "All"), level, instructor (optional). Filters are **per-page**, not global nav.
- Each session has: category tag, title, instructor, start time + tz, duration, and whether a seat is free (`has_seats`).
- **Seat counts are the studio's, never the member's.** No page of the member app says how many seats a class has, how many are taken or left, or how many members wait for one — no "N spots left", no "3 left" nudge, no "N waiting". The member catalogue does not send them (`be-client.md` § Waitlist shape); a member sees only Book / Full / the waitlist's state, and their own place in line. Staff see every count in the portal. Hiding them keeps members from comparing classes and Locations by how full they are.
- **No dollar price shown** — credits only. (A user without a Bundle/Unlimited can still book a single class via the **One-time Pass** under `/packages`, which acts as the drop-in path.)

**Layout & controls**
- _As built:_ a signed-in member's next booking leads the schedule as the same ticket "Your bookings" opens with (§8.1, `ComingUp`), Cancel included; a cancel there re-reads the feed.
- _As built:_ the studio's rules on cancelling, no-shows and purchases sit under the filters in a **"Studio policy" notice framed in the studio's accent** (blue by default), collapsed to its title with a chevron — a tap opens it — one short line each, led by a bold label (`classPolicyPoints`): **Cancelling** (at least 2 hours before class): you get your credit back. **Late cancellation** (under 2 hours before class): you may lose the credit. **Limit**: 3 cancellations every 30 days. Past that, you lose the credit even if you cancel early. **No-show**: you may lose the credit. **Purchases**: the studio's own rule on refunds and transfers, `tenant_settings.copy->>'policy.purchases'` (plain text), with no line when unset. The window stated is the studio's class window (`class_window_hours` from `GET /cancellation-policy`), the one every class is judged by. A cancel dialog whose credit comes back names it ("You're cancelling at least 4 hours before class, so you'll get your 1 credit back."). The Book sheet keeps the full sentence (`classBookingPolicy`). The cancel dialog frames its notice amber whenever the credit will stay spent — late, or over the cap — and names the cap.
- _As built:_ each row is time · class and instructor · location · cost · action; the instructor's name sits beside their Profile picture, or alone when they have none: no screen shows an instructor's initials (`photoOnly`, `components/ui/avatar.tsx`). From `md` up the location and the cost are columns of their own, so they line up down the day whatever the instructor's name. Every **Book Now** (row, class detail, Book sheet's "Book class", workshop "Book now") wears the studio accent (`BTN_BOOK`).
- The schedule shows the next **10 days** (today and the nine after it), grouped by day. Past classes and days with no classes are left out.
- The days are an **accordion, at most one open**. The soonest day with classes opens by default; each collapsed day shows its label ("Today", "Tomorrow", or the weekday, with the date) and its class count. Tapping a collapsed day opens it and closes the one that was open; tapping the open day closes it, leaving none open. Days slide open and shut (no slide with reduced motion). The open day's header stays pinned under the top bar while its classes scroll.
- After a day opens, the page scrolls so its first class sits a quarter of the way down the screen (or as near as the foot of the page allows). After the open day is closed, if its header is above the screen, the page scrolls it back to just under the top bar.
- **Entity filter** (#562, spec #554 "Entities"). In a studio with **two or more non-archived Entities**, a dropdown (Yoga, Pilates) comes first in the filter row, beside Location and Instructor, in the studio's order, with **no "All"**: one Entity is always chosen, and the schedule shows only its classes (`GET /public/classes?entity=<slug>`; sub-types follow their parent's Entity). A first visit opens on the studio's first Entity; after that, on the member's last pick, remembered in this hostname's `localStorage` (`rt.client.schedule-entity`, a slug; reads and writes are wrapped, so with storage unavailable the page renders and opens on the first Entity). A remembered Entity that has since been archived falls back to the first. Choosing another Entity clears the instructor pick. A studio with one Entity shows no such filter and the page is as before. The schedule waits for the Entities and the remembered pick before it reads classes, so it never shows one Entity and then jumps. A class sent here to book (`?book=<id>`) opens on that class's own Entity. The empty day list reads "No {Entity} classes scheduled yet". Workshops are not on the schedule (they are the Workshops page) and are not filtered by an Entity. Pure rules and the remembered pick: `fe-client/src/lib/entities.ts` (CAT-27..29).
- Filter row above the schedule: location select and instructor select. _As built:_ the schedule is **one Location's at a time**: the location select has no "All locations" option, because two studios' classes side by side read as repeats and were booked at the wrong one. It opens on the Location a signed-in member's Unlimited Plans are all homed at when none carries the Cross-Location Add-On (the only studio those plans pay at), and on the first Location otherwise; the feed waits for the member's plans rather than show one studio and jump to another. The filter row pins under the top bar once the page scrolls past it, as the filter rows on Workshops, the packages shop, My bookings and My packages do, and the open day's header pins beneath it. If a filter leaves the open day empty, the soonest remaining day opens. The instructor select lists everyone teaching in the window whichever instructor is picked, so the member can switch straight to another: the schedule is read for the picked location only and narrowed to the picked instructor on the page, and the select lists every main instructor in that read.

**Per-row layout (one class)**
- Thumbnail · category tag (e.g., `YOGA`) · title · instructor · start time + tz · duration.
- **Credit info line** (dynamic per user state):
  - On Bundle: *"1 credit required · You have X credits left"*
  - On Unlimited: *"1 credit required · You have unlimited credits"*
  - Logged in but no/exhausted package: *"1 credit required · No credits available"*
  - Logged out: *"Log in to see your credit balance"*
- Right side: action button (states below).

**Button states (per row)** — first match wins; the waitlist rows are `spec-waitlist.md` §9, read from each class's `has_seats` and `waitlist { enabled, open, my_entry }`.
| User state | Button |
|---|---|
| Already booked by user | "Booked" (link → `/account/classes`). A booked class never shows a waitlist control. |
| In this class's line (`waitlist.my_entry`) while a spot is free (`has_seats`; nobody is moved in automatically inside the Cancellation Window) | The free spot's own button, "Book Now" as below, and under the row *"A spot is free, but you're not booked in: you're #N on the waitlist."* with "Leave waitlist". My bookings says the same on the waitlisted card, with "Book this spot" |
| In this class's line (`waitlist.my_entry`), full | "On waitlist · #N" with a secondary "Leave" → confirm dialog → toast *"Left the waitlist."*; the row then reads "Join waitlist" if the line is still open, else "Full" |
| Booked into another class, private session or workshop day that overlaps this one (`clash`), and the class would otherwise offer Book or Join waitlist | "Clashes · {its start time}" (muted; the row dims) — a tap opens the class detail. Under the row: *"You're booked into {title} at {time} ({Location}), which overlaps this class. Cancel that booking to book this one."* and a **My bookings** link. One body, one class at a time: no travel time is added, and back-to-back is allowed (`class-booking-lifecycle.md` §3.6). A booking or join refused `time_clash` since the schedule was read shows the same, titled "Time clash"; a booking made from the row re-reads the schedule so the classes it now overlaps show it |
| Logged out, seat available | "Book Now" → `/login?next=/booking/confirmation?sessionId=...`. _As built:_ `/login?next=/?book={class id}` (`lib/book-return.ts`): after signing in the member lands on the schedule with that class's day open and its Book sheet up — or the "You need a package" popup, as the tap would have opened (CAT-06) |
| Logged in, has credits, seat available | "Book Now" (sage, filled) → the **Book sheet** *"Book {class}?"* (date, time, location, instructor, the package picker below, and the cancellation policy) → "Book class" books it with the picked package, "Not now" closes it; nothing is spent until "Book class" |
| Logged in, no credits / exhausted | Grey "Book Now" → popup *"You need a package to book this class"* → "Buy a Package" CTA → `/packages` |
| Online seats full + `waitlist.open` (studio switch on, before the Cancellation Window, room in the line) | "Join waitlist" (warning, outlined). Joining debits nothing; the row becomes "On waitlist · #N" without a reload |
| Online seats full, waitlist off / closed / full | "Full" (muted, disabled) |
| Class started/ended | "Ended" (disabled) |

**The Book sheet is the package picker** (`be/docs/adr/0010-several-packages-run-per-family.md`). A member may have several class packages running at once — Credit Bundles, Unlimited Plans, the Trial — and chooses which one pays. The sheet reads `GET /me/classes/:id` for the class it opened (the class list stays cheap and anonymous) and lists the member's class packages as a radio list, in the server's default order:

- **Pre-selected: the Default payer** (`default_client_package_id`) — a running package before a Dormant one, the soonest-ending running one first; with nothing running, an Unlimited Plan before credits. Booking stays one tap.
- Each row: the package's name, what it has left (credits, or "Unlimited"), and its end date if running.
- **Ineligible packages are shown greyed and cannot be picked**, each with its reason:

  | `reason` | Row says |
  |---|---|
  | `not_accepted` | "Not accepted for this class" — the class's **Package rule** does not take it (be/CONTEXT.md § Package rule) |
  | `package_refund_in_progress` | "Being refunded" — the studio pressed Refund on it (be/CONTEXT.md § Refund) |
  | `package_payment_disputed` | "On hold: payment disputed" — the member's bank wants its payment back (be/CONTEXT.md § Dispute) |
  | `location_not_covered` | "Covers {Location} only", with the Cross-Location Add-On link beside it (§7) |
  | `plan_expires_before_class` | "Ends before this class" |
  | `insufficient_credits` | "Not enough credits" |

- **Picking a Dormant package** adds "Starts today, runs until {date}" (`activation_end_if_picked`) — picking it starts its clock at this booking, beside whatever else is running.
- The cost line reads from the picked package ("Uses 1 credit" / "Covered by your plan").
- "Book class" sends `{ class_id, client_package_id }`; the response's `paid_with` names the package that paid. A refusal for the picked package (a stale sheet) shows that reason's copy. With nothing Eligible the sheet has nothing to pick and the row's own blocked state applies (the "You need a package" popup, or the Location nudge in §7).
- **A booked class is celebrated.** On success the sheet gives way to a small celebration (`components/booking/booked-celebration.tsx`): a confetti burst (none under reduced motion), **"You're booked!"**, one light-hearted nudge to remember the class (picked at random from a few, each ending on the calendar), the class, date, time, location and instructor, and "Paid with {package}" when the member had packages to choose between (this replaced the "Booked with {package}." toast). Its actions: **Add to Google Calendar** — Google's prefilled new-event page (`calendar.google.com/calendar/render?action=TEMPLATE…`, times in UTC) in a new tab, where the member presses Save; no Google sign-in or calendar permission is asked of the app; then **Done**. The event is titled "{class} at {studio}", its place is the Location's name and street address (the text Google searches, so the address is what pins the studio), and its description carries a "Directions:" line with the Location's map link (`gmaps_url`, when set) and links back to My Bookings. The "Approved!" celebration's event (§11.2) does the same; an off-site corporate session's place is its venue text, with no directions line. Helpers: `lib/add-to-calendar.ts`.

There is no other way to choose: the old "use N credits" shortcut on a blocked row is gone (§7), and `use_credits` is no longer accepted by the server.

**Package rules.** A class may accept only some packages, or all but some (be/CONTEXT.md § Package rule). The class list carries only a boolean `restricted`, and a restricted row shows a small **"Some packages"** hint; which ones is on the class detail. A package the class does not take is greyed on the Book sheet with "Not accepted for this class", and a booking refused `409 not_accepted` (a stale sheet, or nothing the member holds is accepted) says the same in the member's words.

**Class detail overlay.** Tapping anywhere on a class row opens the class's detail — the row's own Book / Join waitlist button still acts directly and does not open it. A wide panel from `sm`, a full-height sheet on phones; rendered on `document.body`, focus-trapped, closing on Escape and on the backdrop, and fitting 360px with its own scroll. It reads `GET /public/classes/:id` signed out and `GET /me/classes/:id` signed in, for the class opened only, and shows:

- the class type and its description; the date, start, end and length;
- the instructor and every supporting instructor, each with their Profile picture, if they have one;
- the Location with its address and a map link, and the room;
- the credit cost, and **Availability**: "Available", or, full, "Full · waitlist open", "Full · waitlist closed" or "Full" (`lib/class-detail.ts` `seatsLine`) — never a count;
- the effective Cancellation Window;
- the packages accepted: **"All group packages"**, **"Only: …"** or **"All except: …"**, naming each;
- signed in, the member's own class packages, each ticked or with the reason it cannot pay (the Book sheet's reasons above); signed out, a prompt to sign in to see which of theirs can pay.

Its **Book** button opens the same Book sheet as the row's. A class the member is already booked into, or waiting for, opens with that state.

A waitlist is never offered while a seat is free — the member books it. Refused joins, in the member's words:

| Code | Member sees |
|---|---|
| `waitlist_closed` | "This class starts within N hours, so the waitlist has closed." (N from the refusal's `window_hours`) |
| `waitlist_full` | "The waitlist for this class is full." |
| `waitlist_disabled` | "This studio isn't taking waitlist sign-ups right now." |
| `class_not_full` | "A spot just opened in this class — you can book it now." (the row is re-read and offers Book Now) |
| `already_waitlisted` / `already_booked` | Nothing to explain: the row is re-read and shows the member's place or "Booked" |
| `insufficient_credits` | The "You need a package" popup, as for booking |
| `location_not_covered` / `plan_expires_before_class` / `not_accepted` / `package_refund_in_progress` / `package_payment_disputed` | The booking's own copy for the same refusal |
| anything else | The generic "Something went wrong. Please try again." dialog |

**My Bookings** (`/account/classes`) lists the member's places in line in a **Waitlisted** group above Upcoming — class, instructor, location, time, "#N in line" and "Leave waitlist" (confirm dialog, then the banner *"Left the waitlist."*). Read from `GET /me/waitlist` in the same load as the bookings. When a seat opens the member is booked automatically and the class moves to Upcoming (`spec-waitlist.md` §5).

**User journey**
1. User opens `/classes`, defaults to the next 10 days at the first location.
2. Scrolls/clicks day on the date strip → list of classes for that day.
3. Optionally narrows with location/instructor/level filters.
4. Clicks **Book Now** on a row → routed to `/booking/confirmation?sessionId=...`.
5. If unverified, intercepted → routed through the OTP gate first, then back via `?next=`.

**Where admin comes in**
- Admin builds session templates (recurring patterns), generates instances, manages cancellations/substitutions.
- Admin sets capacity, waitlist toggle, level, category, instructor, location per template.
- Admin can override an individual instance (sub instructor, change room, cancel a single date).

### 3.2 Booking confirmation `/booking/confirmation`

**Business logic**
- This is a **pre-confirmation reserve step** (not a success page) for class bookings — confirms session details, shows credit balance, lets user pick which package the credit is drawn from (if multiple), and exposes the cancellation window. *(Not built as a page: the class's details are the class detail overlay and the package choice the Book sheet's picker, both in §3.1 — BKG-06.)*
- For workshop purchases and package buys, this page acts as the success endpoint after `/checkout` completes.
- Requires auth + verified user.

**User journey (class flow)**
1. Lands on page with session summary (title, instructor, time, location).
2. Sees credit balance and package selector if user has more than one active package.
3. Reads the cancellation policy ("Cancel up to Xh before — credit returned").
4. Clicks **Reserve Now** → seat held, credit deducted.
5. Success dialog: *"Your booking is confirmed! Please arrive at least 10 minutes before class."* → CTA "I will attend on time" → routes to `/account/classes`.

**Where admin comes in**
- Admin sets the studio's cancellation window; every class follows it (a class has no window of its own). The confirm sheet uses the studio's `class_window_hours`, and the booking cards their `cancel_deadline` (#318).
- Admin sees who reserved and credit-source per booking (audit trail).

---

## 4. Workshops

**Members only.** Signed out, `/workshops` and `/workshops/[id]` show nothing about any workshop — no name, date, price or instructor — only a "Sign up to see workshops" panel with **Sign up** and **Log in**, each returning to the page after (`?next=`). The API has no signed-out workshop read (`be-client.md` §2), so the page makes no request until there is a session: the point is that a studio's programme can't be lifted without an account.

### 4.1 Browse `/workshops`

**Business logic**
- Workshops are one or multi-day events with finite capacity. Each workshop has:
  - A list of **days** (`WorkshopDay[]`) — each day has its own date, time window, capacity, and base price.
  - A list of **tiers** (`WorkshopTier[]`) — each tier names a name (e.g. "Full Event", "Day 1 only"), an explicit set of `day_ids` it grants access to, a regular price, and optional early-bird price + cutoff.
- **Tier capacity is derived** as the *minimum capacity across the days it covers* — a tier can never sell more than the smallest constituent day's room. The server is the authority. As for classes (§3.1), the member is never told a count: a tier with no room reads as full, and the catalogue sends no day's capacities. _As built (#371):_ each tier in `GET /me/workshops/:id` carries `has_room`, true only while every day it covers has a seat left — the same rule the purchase gate refuses `409 workshop_full` by (`services/workshops/book.ts` `tierHasRoom`). No place is held while a member pays: if the last one goes first, their payment is returned in full and nothing is booked.
- Workshops are **paid directly** — credits cannot be used. The card carries a clarification note: *"Direct payment only — credits cannot be used."*
- Status: upcoming / fully enrolled / ended.
- Free workshops (price 0) use **"Register"** copy and skip checkout entirely — go directly to a confirmation success page.
- A **waitlist** per `WorkshopDay` is **not built**: workshops have no waitlist to join, queue or promote from (`spec-waitlist.md` §12), and a full workshop reads "Fully Enrolled". The capacity columns exist (`waitlist + online_booking + buffer`, see admin spec) and nothing reads the waitlist one.
- Promotions on workshops follow the same best-price-wins resolution as packages (§6.1).

**List layout**
- An **ended** workshop is left off the list: there is nothing left to book. The location chips list only locations with a workshop still to come.
- The rest is grouped: **Happening now** (started, not yet over), then one group per **month** of start date in studio time ("This month", then "October", with the year only when it differs), then **Dates to be announced**.
- The groups are an accordion, **at most one open**, behaving exactly as the class schedule's days (§3.1), scrolling included. The first group opens by default, each collapsed group shows its workshop count, and tapping the open group closes it. If a location filter empties the open group, the first remaining group opens.

**User journey**
1. List rendered as **expandable accordion cards**. Card header shows title, instructor, level badge (colour-coded), date, *"From S$X"* on the collapsed view. No seat count (§3.1).
2. Tapping the header expands the card inline → bio, full description, all pricing tiers as individual rows.
3. Each tier row has its own **"Purchase"** button that preselects the tier via `/workshops/[id]?package=N`.

**Button states**
| State | Label |
|---|---|
| Available, paid | "Purchase" |
| Available, free | "Register" |
| Full | "Fully Enrolled" (disabled) |
| Past | "Workshop Ended" (disabled) |
| Cancelled | "Workshop Cancelled" (disabled), on the detail page: the list leaves it out |

**Waitlist enrollment UX** — _not built._ A workshop has no "Join waitlist" button, no waitlist toast, and no email or in-app offer when a seat frees (`spec-waitlist.md` §12); a full workshop is "Fully Enrolled".

### 4.2 Workshop detail `/workshops/[id]`

**Business logic**
- Acts as the pre-purchase confirmation page. Shows workshop details, the day schedule (one row per `WorkshopDay`), all available tiers (each with the `day_ids` it covers rendered as date chips), and the terms note ("Direct payment only — credits cannot be used").
- _As built:_ the dates under the title always carry the year (on the studio's clock, `formatWorkshopDates`): one day "Fri, 5 Mar 2027"; consecutive days date to date, "Fri, 5 – Sun, 7 Mar 2027"; days with gaps as their runs, "Sat, 15 – Sun, 16 Aug · Sat, 22 – Sun, 23 Aug 2026". The list's cards read start to end the same way.
- Honors `?tier=...` from the list page to preselect a tier.
- The selected tier renders its effective price (regular or early-bird, plus any active promotion via best-price-wins) and the derived seats-left count (`min` of constituent days' availability).
- Submit → `/checkout` with workshop + tier in cart.

**User journey**
- Review preselected tier → optionally change to a different tier (e.g. drop from "Full event" to "Day 1 only") → "Purchase" → `/checkout`.
- Free workshops skip checkout: tap "Register" → success page with the booking code + add-to-calendar.

**Where admin comes in**
- Admin (superadmin) creates workshops from the Schedule's "+ Workshop" and edits them from the workshop's Schedule page, via the three-stage editor (Basics → Days → Tiers). Workspace-scoped — each workshop is pinned to one `location_id`.
- Admin sets per-day capacity (`waitlist + online_booking + buffer`), base price, and time window. Tier capacity is derived, never edited directly.
- Admin sees rosters per day and can manually add / remove attendees.

---

## 5. Private sessions (1-on-1 / 2-on-1)

### 5.1 Landing `/private-sessions`

**Business logic**
- Lists instructors who offer private sessions for browse / context only — there is no per-instructor "available slot" calendar in v1. Booking is **request-driven**: the client submits a request, the studio negotiates over WhatsApp, then schedules.
- Each instructor card shows: photo, name, specialties, bio, locations they serve. Cards are **informational only** — instructor is NOT carried into the request form. The client doesn't pick an instructor; the studio assigns one when scheduling.
- Page exposes the user's **PT credit balance cards** (1-on-1 sessions remaining, 2-on-1 sessions remaining) so they know what they can spend before requesting.
- The primary CTA on this page is **"Request a Private Session"** — opens the PT request form (§5.2).

**Layout**
- Top of page: PT balance cards (one per format, with expiry dates) and a "Buy more" CTA → `/packages`.
- Primary CTA: "Request a Private Session".
- 2-column grid (1 col mobile) of instructor cards (informational only — clicking opens a profile preview, not the form).

### 5.2 Submit PT request `/private-sessions/request`

**Business logic — minimal form, no back-and-forth in app**

The form deliberately collects **only what the studio needs to start the WhatsApp conversation**. Everything beyond that — instructor, room, final time — is settled out-of-app and recorded by the admin at scheduling time.

Fields, in order:
1. **Location** — dropdown of the studio's active locations (from `/public/locations`), required. Routes the request to the right workspace queue in the portal; the studio defaults the scheduled session to this location (and can still change it at scheduling time).
2. **Session type** — 1-on-1 or 2-on-1. Gated by which PT package(s) the client owns; if they hold only one type, that option is auto-selected and the radio is hidden.
3. **Preferred class type** — **Any** (the default) or **Selected**. Choosing Selected opens an overlay (a bottom sheet on a phone, a dialog from `sm` up) listing the active class types; the pick shows under the toggle with a "Change" button. Any sends no `class_type_id`. Helps the admin pick an instructor.
4. **Proposed slots** — 1..N rows of `{ date, start_time }`: a start time only, no end — the session's length is settled when the studio schedules it. Date picked via calendar within the studio's **Book in advance** window: at least its minimum (3 days by default) and at most its maximum days after today, on the studio's calendar (`GET /public/pt-booking-config`), counted in calendar days of the studio's time zone whatever zone the member's device is in. A light-blue notice over the times states it, e.g. "Choose dates 3 to 7 days from today (Wed 1 Oct – Sun 5 Oct)", and the picker is capped to match; the form checks each date itself in those words rather than the browser's validation bubble, and the server refuses either side (`slot_date_too_soon`, `slot_date_too_far`), read back as the same rule. The picker also stops at the day the furthest-running PT package of the session type ends — its expiry, or for a Dormant one its length from now — and a time after that end is named before sending ("no package of yours runs past 9:00 am on Tue 24 Nov"); the server refuses one as `package_expires_before_session` and its sentence is shown (#444). Start time from a list on the hour and half hour (`00` / `30`). "Add another slot" button below the last row. Multiple slots maximise the chance the studio can schedule one of them.
5. **Note** — optional free-form message to the studio.

The studio can write back on the request: when it schedules a time none of the proposed slots, its **note** shows on the booking under "A different time from the ones you proposed"; when it cancels, its **reason** shows under "Why the studio cancelled". Both attendees of a 2-on-1 see them.
6. **Partner (2-on-1 only)** — email field with exact-match autocomplete against existing members:
   - If the typed email matches a member → row collapses to "Partner: {name}" with the resolved `co_client_id`.
   - If no match → a name field reveals and the client types the partner's full name; the request stores `co_client_email + co_client_name`, the admin creates the partner's account before scheduling.

**On submit**
- Creates a `PtRequest` with `status = "pending"`.
- **Debits the client's PT package immediately**: 1 session for 1-on-1, 2 sessions for 2-on-1 (one per attendee). Cancellation before the studio schedules refunds those sessions; cancellation after schedules forfeits them (v1).
- If the client has no PT-session entitlement for the selected format, the submit button is disabled with a "Buy a PT package first" link to `/packages` — the form does **not** allow optimistic submission without credits.
- No payment is taken at this step (credits already paid for).
- `location_id` is set from the client's selection — it routes the request to that location's workspace queue in the portal and pre-fills the scheduling dialog (admin can still change it).

**User journey**
1. From `/private-sessions`, tap "Request a Private Session".
2. Fill the form: location, session type, preferred class type, one or more proposed start times, optional note, partner (if 2-on-1).
3. **Send request · N sessions** checks the form, then opens the **request sheet** — the PT request's Book sheet (§3.1), where nothing is debited yet (`components/private-sessions/confirm-pt-request-sheet.tsx`). The form itself has no package field. *"Request a {1-on-1 \| 2-on-1} session?"* states the Location, preferred class type (or "Any class type"), the partner and each proposed time, then **Pay with**: every PT package of that session type as a radio list, each with its sessions left and its clock ("starts when your first session is scheduled" while Dormant, else "until {date}"), and "Sessions with {instructor}" beside the instructor's Profile picture (if they have one) on a bound one. The first that can pay starts ticked; one with fewer sessions than the request needs is greyed with *"Only N sessions left — this request needs M"*, and one that runs out before the last proposed time with *"Runs until {time} on {date}, before one of your times"*. With a preferred class type picked, a package sold under another Entity is greyed with *"Not for the class type you picked — choose another class type, or Any"* (a package or class type with no Entity rules none out; the server refuses the mismatch as `class_type_not_in_entity`). The cost line reads "Uses N sessions from {package}". With none able to pay, the sheet says so and offers **See packages**. **Send request** submits with the picked package; a refusal shows inside the sheet. A member with no PT package of that type at all still gets the "Buy a private session package" prompt on the form. Helpers: `lib/pt-package-picker.ts`.
4. Sent → the **"Request sent!"** celebration (as §3.1's, without a calendar — there is no time yet): a light line about hearing back on WhatsApp, and what was asked for, when and where. **Done** goes to `/account/private-sessions`, the new request in the **Pending** group.
5. Studio takes over on WhatsApp, then schedules in `/admin/pt-requests` → the member's app shows the **"Approved!"** celebration with the final time, place and instructor and Add to Google Calendar (§11.2), and the row moves to **Booked** on `/account/private-sessions`. _(No approval email is sent yet.)_
6. If the studio can't accommodate any proposed slot and the WhatsApp negotiation fails, either side can **cancel** the request from their UI. While `pending`, cancel refunds credits.

**Where admin comes in**
- **`/admin/pt-requests`** triage page is the single surface — see admin-restructure.md §9.
- The system enforces the invariant: **no `PtSession` exists without a backing `PtRequest`** in v1.
- Instructor profile pages on the staff side manage bio, Profile picture (the instructor's own upload; an admin cannot set it), and eligible class types (no `available` flag, no availability slots — the surface was removed).

---

## 6. Packages

### 6.1 Packages `/packages`

**By Entity (#561).** A studio with two or more Entities that have packages on sale shows one Entity's packages at a time: the side rail's **Packages** item opens into one link per such Entity, in the studio's order, each at `/packages/<entity-slug>`; the page is titled with the Entity it shows (Yoga, not Packages), and on a phone that title is itself a dropdown of the same Entities, so it holds any number of them (the bottom bar keeps its one Packages tab). An Entity with nothing on sale is left out. Each Entity page is the page below, showing only that Entity's packages (Group, Private and Corporate alike), and its hash deep links (`#trial`, `#unlimited`, `#1on1`, …) work on it. `/packages` and a slug naming no Entity with packages open on the first Entity, in place. A studio with one such Entity (or whose Entities cannot be read) sees exactly the page below, every package unfiltered, with no menu. Signing in from a card returns to the Entity's own page.

**Business logic**
- **Trials live with their own kind** (be/CONTEXT.md § Trial). A trial is a Credit Bundle, Unlimited, 1-on-1 or 2-on-1 package with the studio's trial box ticked, so there is no Trial tab: each trial is a card in its own kind's tab, ahead of the rest, with a **Trial** badge (in place of Promo) and the accent border. It is bought like any card of its kind (an Unlimited trial picks its Home studio, a bound PT trial its instructor, on the review page), after the studio's trial terms when it has any. **One per member per Trial Type per Entity, ever**, enforced server-side: a previous trial of that type in that Entity (active or expired) makes the button "Not eligible"; any other package of that type held there makes it "New members only" — so a Pilates group regular may still buy the Pilates 1-on-1 trial. Each card reads `entitlements.trial_by_entity_type[entity_id][type]` (`GET /me/class-packages`; `group`, `1on1`, `2on1`), and a closed trial puts one note above its tab's cards, naming the Entity when the page shows trials of more than one. `#trial` opens the first tab holding a trial.
- Four-section catalogue:
  1. ~~**Trial Pass**~~ Superseded by the trial tick above: an intro pack is now a Credit Bundle trial (e.g. 3 classes / 30 days / S$30), in the Credit bundles tab.
  2. **Credit Bundles** — N credits, validity in days, fixed SGD price. Examples: Bundle of 10 (S$300 / 90d), Bundle of 20 (S$550 / 180d), Bundle of 30/50/100.
  3. **Unlimited** — duration-based (1 / 3 / 6 months) at a fixed price; lets the holder book unlimited group classes **at one Home Location, chosen at checkout** (§7) — never both, unless the plan also carries a paid Cross-Location Add-On. The card reads "Covers one studio — you choose at checkout," not "Valid across both locations."
  4. **VIP Private Sessions** — 1-on-1 or 2-on-1 packs with a session count.
- **Where a package works.** A Trial Pass or Credit Bundle card carries a "Covers" row under its validity line holding one map-pin **All locations** chip — the same pill an Unlimited plan uses for its Locations, and the same wording at a studio with one Location. The Account's active packages card shows it in the same row where an Unlimited plan lists its Locations. _As built:_ the shop's Unlimited card carries one **One home studio, chosen at checkout** chip in that row, and a PT card an **All locations** chip (it replaced the "Any location" feature line), so every card answers "where?" in the same place.
- **How long it lasts.** The line under the headline reads **"Use within N days of your first class"** (PT: "…of your first session"; an Unlimited card: "Starts at your first class"). N is the studio's own `validity_days`, printed as stored — to show 60 rather than 59, the studio edits the package's validity in the portal.
- A user holding a Bundle cannot purchase Unlimited (and vice versa) until the existing one expires or is exhausted. UI flags this and blocks purchase with copy. Trial Pass and VIP are independent and can co-exist with any other holding.
- ~~Trial sits at the top of the page above the Credits / Unlimited toggle.~~ Each trial sits first in its own kind's tab (above). VIP sits as an independent fourth section.
- Who may buy a trial, and what happens if they turn out not to qualify, is **studio policy** and so studio data: `tenant_settings.copy->>'trial.terms'` (plain text). When set, it shows in an acknowledgement dialog when the member buys any trial, before checkout, whose checkbox reads `trial.acknowledgement` (a neutral "I have read and accept these terms." when unset). When `trial.terms` is unset there is no notice and no dialog.

**Promotions (best-price-wins)**
- Any package may carry one or more **promotions** configured in admin (percent off or explicit special price, with start/end windows).
- At purchase time the system evaluates every promotion whose window contains `now` and applies the one yielding the lowest effective price (deterministic tie-break on lowest promotion id).
- The card surface shows: original price (struck through if a promo is active) + effective price + promo pill (label, e.g. "May Day -25%"). Tooltip lists all active promos for transparency.

**Promo Codes are a separate mechanism, typed at checkout, not shown on the catalogue.** A Promotion applies itself and needs no input; a **Promo Code** must be typed and is entered on the review step (§7), which is why the catalogue cards never show a code field. The two stack — a code takes its cut of the price a Promotion has already reduced. See `be/CONTEXT.md` § Discounts for the exact vocabulary; never call a code a "promo", "coupon" or "discount code" in copy.

**User journey**
1. User reviews tiers. **Highlight badge** marks the recommended bundle (e.g., "Best value" on Bundle of 20). Each card shows credit count / session count, validity in days, price (with best-promo applied if any), and any "pending purchase" indicator.
2. Click **Buy Now** on a card → routed to a confirmation step (`/checkout/confirmation` or inline review) showing package name, credits/sessions, validity, original + effective price + applied promo label, and any conflict warning (e.g. "Trial Pass already used" or "You already have an active Unlimited").
3. Click **Confirm Purchase** → `/checkout`.
4. On success → `/booking/confirmation` (success variant) and entitlement appears in `/account` (My Packages section, grouped per studio). _As built:_ the page says only what the sync answered (`lib/checkout-return.ts`). A Purchase the studio refunded reads "This purchase has been refunded", and one closed with nothing granted reads "We couldn't complete this purchase", each saying nothing was added to the account and the payment goes back the way the member paid (card or PayNow), never "You're all set!" or a Receipt link. The not-completed page offers to buy it again only "If you still need it", because a member who already holds a Trial Pass cannot.

**Where admin comes in**
- Admin manages the **Products catalogue** — trial pass, bundle definitions, unlimited durations, VIP packs, pricing, validity, highlight flags, archive/un-archive.
- Admin (superadmin) configures **promotions** nested inside each package (percent or special-price, with windows).
- The server enforces the **one-trial-per-client-per-Entity** rule at the purchase endpoint.
- Admin needs reporting on package sales (revenue mix, conversion).
- Admin (superadmin) can grant/issue a package manually (e.g., promo, refund replacement) and can edit expiry / set balance on a client's active packages via the kebab menu.

### 6.2 Corporate `/corporate`

**Business logic**
- Corporate packages (company / group sessions) are surfaced to clients as their own catalogue — a dedicated **"Corporate"** nav item and `/corporate` catalog page (previously these were admin-only). There is also a public read for unauthenticated browse.
- Each card shows name, description, and price. Corporate is **paid directly via Stripe** — no credits, no promotions.
- Buying a corporate package is **request-driven**, mirroring private sessions: there is **no client form**. On purchase, the system auto-creates a single **pending corporate request**; all negotiation (date, time, venue, headcount) happens over **WhatsApp** with the studio.

**User journey**
1. User browses `/corporate`, taps **Buy** on a package → normal Stripe checkout (`/checkout`).
2. On success → a pending corporate request is created; the user lands on `/account/corporate` (§8.8) with a WhatsApp contact button (number the studio's own `tenant_settings.copy->>'contact.whatsapp'`).
3. Studio negotiates on WhatsApp, then schedules → the request flips to **Scheduled** (date/time, location, instructor shown), and the member's app shows the **"Approved!"** celebration with Add to Google Calendar (§11.2). After the session, it moves to **done** (attended). Either side can end up at **Cancelled**.

_As built (#374):_ the catalogue is the **Corporate** tab of `/packages` (`/packages#corporate`). **Buy** goes to `/checkout?package=<id>&kind=corporate`, which shows the package at its price with no Promo Code field and no Part Payment, and pays by card or, where the studio offers it, PayNow (`POST /me/checkout/package` with `package_kind: 'corporate'`). The confirmed payment makes the one pending request; there is no request form and no free way to send one. The member lands on their corporate bookings (`/account/bookings?type=corporate`, where `/account/corporate` redirects) with the **"Request sent!"** celebration (§5.2 step 4) naming the package, and the studio's WhatsApp button when the studio has set a number. A paid return waits for the checkout sync first: a Purchase it says was refunded or abandoned made no request, so the page shows the confirmation page's refunded or not-completed words instead of the celebration and the WhatsApp button (`corporateLanding` in `lib/corporate-return.ts`). A corporate package priced at zero skips the checkout's payment and lands there the same way.

**Where admin comes in**
- Admin (superadmin) manages corporate packages under Packages.
- Admin handles requests on the **Corporate Requests** portal page and schedules them from the Schedule's "+ Corporate" picker — see `admin-restructure.md` §9b.

---

## 6b. Merch `/merch`

**Business logic**
- Grid of the studio's merch (`GET /public/merch`): photo, title, description, price. Signed-in or not — merch is priced the same for everyone, so there is no authenticated variant of the list.
- A **notice sits above the grid**: merch is paid for online and **handed over physically at the studio**. Nothing is shipped. The same sentence repeats on the confirmation page and in `/account/merch`, because it is the one thing a member could otherwise get wrong.
- **Buy** goes straight to Stripe — one item, no quantity, no Promo Code, and **no `/checkout` review step**: there is nothing to review. Unauthenticated taps hit the auth gate first (context "buy merch"), returning to `/merch` after sign-in.
- An item the studio priced at 0 skips Stripe and writes the order immediately, same as a free workshop.
- Archived items simply stop appearing; a checkout against one is refused (`400 merch_not_available`).

**User journey**
- Sidebar → Merch → reads the collect-in-person notice → Buy → Stripe → confirmation ("we'll hand it over at the studio") → `/account/merch`.

**Where admin comes in**
- Admin or superadmin adds items (title, description, price, photo) under Packages → Merch in the portal — see `be-portal.md` §`merch.ts`. There is no stock count and no fulfilment state: the front desk works off the member's purchase history.

---

## 7. Checkout `/checkout`

**Business logic — the review step is live, and every paid purchase routes through it.**

The dead `/checkout` page from the earlier spec is gone. `/checkout` is now a real review step, and it is the **only** surface in the member app with a code input anywhere — a Promo Code can be scoped to any product, so the picker's page and the code's page have to be the same page. A package or workshop tier priced above zero keeps its existing auth gate (login modal, return-to-page) and then pushes here; at zero it keeps the old post-and-grant, so a Promotion that drives a package to $0 falls into the free branch for free — the branch is decided by price, not by kind. The Trial card never used the buy button and is untouched. _As built:_ the gate's Log in returns a signed-out buyer straight to this review step for the item they tapped (`components/checkout/buy-button.tsx`, PAY-01); merch and a $0 item, which have no review step, return to the page they were bought from.

**A studio that takes no online payments** (#293) — one that has not supplied its own payment account — shows "This studio isn't taking online payments yet." in place of every paid buy button and of the Pay button here, read from `GET /public/online-payments`. A $0 item keeps its button: it never reaches the payment provider. If the read is slow or fails the buttons stay, and the server's `payments_not_configured` refusal reads as the same sentence (`fe-client/src/lib/online-payments-rule.ts`).

**What the page carries, top to bottom** — rows marked *(unlimited)* render only when the item being bought is an Unlimited Plan:

1. **Order summary** — item, validity / event date, price.
2. **Home studio** *(unlimited)* — two radios, one per Location, address shown on each, **no pre-selected default**. Pay stays disabled and reads "Choose your home studio to continue" until one is picked. ~~**A renewal** — bought while the member already holds a live Unlimited Plan — replaces the radios with a locked row: "Your renewal continues at Harbour Studio. Ask us if you need to move it." A member may only renew at their existing plan's Home Location.~~ Superseded by `be/docs/adr/0010-several-packages-run-per-family.md`: a member holding a live plan may buy another at any Location, including one homed elsewhere, so a renewal gets the same radios; there is no cap on how many plans a member holds. Moving an existing plan's Home Location is still a portal-only, admin-audited action.
3. **Cross-Location Add-On** *(unlimited; only where the studio has another open Location and a rate above zero, and the server refuses it otherwise)* — a checkbox block, **disabled until a studio is picked**, showing the rate even while disabled so it advertises rather than reads as broken. Live, it names the other studio and shows the arithmetic — months (rounded up) × rate = total — and closes with "Expires with the plan it's attached to." Greyed copy is always a precondition, never "Unavailable": the three disabled reasons are *no studio picked yet*, *this plan already carries one*, and *nothing to attach to* (no Unlimited Plan held at all, worded away from "nothing chosen yet" and routed to the plans). A Dormant plan's Add-On prices at its full stored Duration with no remainder wording; an Activated plan's remainder sentence comes **before** the arithmetic — "Your plan runs to 26 Nov 2026 — 3 months, 10 days left. Part months are charged as whole months, so that's 4." — so the surprising part is answered before the number that provokes it.
4. **Promo code** — a text input, case- and whitespace-insensitive. A code is checked against the specific item being bought, so a green tick is never contradicted by a refusal seconds later. Five distinct outcomes, four of them specific:

   | Case | Member sees |
   |---|---|
   | Expired | "This code has expired" |
   | Cap reached | "This code has been fully claimed" |
   | Already redeemed by this member | "You've already used this code" |
   | Out of scope | "This code doesn't apply to *{product name}*" |
   | Unknown or archived | "We don't recognise that code" |

   Unknown and archived deliberately share one message so the field can't be used to fish for valid codes. **Checkout refuses a bad code outright** — a mistyped or expired code can never silently fall through to a full-price charge while the screen still shows it as accepted, which is the live defect this closes.
5. **Breakdown** — the Add-On is its own line, never folded into the plan; a Promo Code discounts the plan line only and can never touch the Add-On, which is a rate on Global Policy rather than a discountable product.
6. **Home studio, restated** *(unlimited)* — "Your home studio is Harbour Studio for the next 6 months." directly above Pay, so the member passes the irreversible choice twice before money moves.
7. **Pay.** A discount that takes the total to $0 skips the payment step entirely and grants immediately, the same free path packages and free workshop tiers already use.

**Your instructor** *(Instructor-Bound PT package)* — the instructors the studio offers for private sessions (Manage PT sessions on) as radios (`GET /public/instructors`), each with their Profile picture (if they have one), name and bio; Pay stays disabled and reads "Choose your instructor to continue" until one is picked. With nobody offered, the picker's place says that no instructor is taking private sessions right now and to contact the studio, and Pay reads "No instructor available right now". One switched off while the page is open is refused in words, and the picker drops them.

**Two entry points for a standalone Add-On purchase** against a plan the member already holds — no new Unlimited purchase involved: the nudge on a blocked class (below), and the plan card on the account page. Same review page, entered with the target plan's id instead of a catalogue item.

**The blocked class is a nudge, not an ad.** On `/classes`, a class outside a member's plan coverage is shown, not hidden — the row dims, takes a "Not in your plan" lock chip where the Book button was, and carries one line under a hairline: "Your plan covers **Harbour Studio** only. [Add Parkside Studio for $30/month]". The link is weighted below the class itself — a louder treatment was tried and rejected because this state repeats on every wrong-Location class in the week's schedule, and at that density an accent border and a filled button read as an ad break. Coverage is read across **every** plan the member holds (`entitlements.unlimited_plans`), not one; a member who also holds credits, or a second plan homed at that Location, pays with it by picking it on the Book sheet (§3.1). *(The "· or [use 1 credit]" link that used to follow is gone with `use_credits` — `be/docs/adr/0010-several-packages-run-per-family.md`.)* A blocked class never silently spends a credit.

**One confirmation email per completed purchase, off by default** (§11.3; the member reads the Receipt in the app), a package staff add for the member included, gift or paid. Merch and an Add-On bought on its own grant no package, so their email is the Receipt itself (#388):

| Purchase | Slug |
|---|---|
| Paid class / PT package | `package_purchase_confirmed` |
| Paid workshop | `workshop_purchase_confirmed` |
| Paid corporate package | `corporate_purchase_confirmed` |
| Group trial (Credit Bundle or Unlimited), paid or free | `trial_pass_purchase_confirmed` |
| PT trial, paid or free | `package_purchase_confirmed` |
| Free workshop tier | `workshop_purchase_confirmed` |
| Merch, paid or free | `purchase_receipt` |
| Standalone Cross-Location Add-On | `purchase_receipt` |

Every purchase succeeds even if the email fails to send — the send is a fire-and-forget step after the entitlement is already granted. An Unlimited Plan's confirmation reads "Valid 6 months from your first class — your plan activates when you make your first booking" only when the purchase is actually Dormant — which, since every purchase lands Dormant (`be/docs/adr/0004-every-package-activates-on-first-booking.md`), is every purchase, whatever else the member holds; the dated "Expires {date}" line is left for a row that already has an expiry — see `be-client.md` §4e for the exact branch. The receipt link never points nowhere: a paid purchase links to the Stripe receipt, a free one falls back to the account page.

- Two-column layout on the payment step: **order summary** (left) — item, qty, subtotal, GST line, promo line, total; **payment form** (right) — card number, expiry, CVC, name on card, "Pay S$XX".
- Failure → inline error, retry without losing form state.
- **Card or PayNow.** Stripe's page takes cards only, with Link hidden. The review step (and the Merch sheet and the Add-On page) says **How to pay**: Card, PayNow by the studio's own QR (be/docs/adr/0016), or both, as the studio takes. With PayNow off it still shows, with Card alone. A Part Payment is by card only. PayNow goes to `/checkout/paynow/[id]`: the QR, the exact price, **I've made the payment**, and **Cancel payment**. Saying so grants nothing. The page then says **Waiting for the studio to confirm**, with a button that opens WhatsApp to the studio's number with its message filled in, and **Cancel request**. Either cancel asks first, and says to keep it if the money was already sent. The payment shows on `/account` and My packages, three to a page with when it was started or sent, as **Not paid yet**, **Pending confirmation** until staff confirm it, or **Payment not found** with their reason. The first two can be cancelled from the list as well.

**User journey**
1. User arrives from a Buy Now (packages) or Purchase (workshops) flow, or from an Add-On nudge on a blocked class / a plan card.
2. **Review step** (this page, above) → Pay.
3. **Payment step**: enters card details (mocked) → "Pay S$XX". Skipped entirely when a Promo Code takes the total to $0.
4. Loading state → success → confirmation page with QR (bookings) or receipt link. The confirmation email is off by default (§11.3).

**Where admin comes in**
- Admin sees every transaction — package purchases and workshop purchases both have their own row on the client detail page — and issues a Refund from either, always the full amount, always the same operation whether triggered from the portal button or from the payment provider's own dashboard (`backend-architecture.md` § Purchase Refunds). Refunding cancels every future booking the purchase paid for and hands any Promo Code back to the member and the code's pool; classes already attended stand as history.
- Admin manages payment provider settings (PayNow/GrabPay/Card per Phase 1 differentiator), tax (GST), receipt branding.
- Admin answers disputes (chargebacks) in Stripe. While one is open the package it is about can't book anything new: the member's card for it reads "On hold: payment disputed", and a booking says to contact the studio. A Part Refund is only ever made in Stripe, so there is nothing to calculate here (`backend-architecture.md` § Purchase Refunds).

---

## 8. Account portal `/account/*`

The account section is a sticky sidebar (desktop, from `lg`) listing **My bookings** (`/account/bookings`), **My activity** (`/account/practice`), **My packages** (`/account/packages`), **Merch**, **Receipts** (`/account/receipts`, §8.6), **Profile & security**, **General settings**, then a red **Sign out**; the member's card at its top opens `/account`. All sub-pages share an `AccountShell`.

### 8.0 Account home `/account` (as built)

No greeting: the page opens on unfinished purchases (#93) and the checkout-cancelled banner (#274), then **Up next** only: the one ticket of the old "Coming up" below — the same component the schedule shows above its feed (`ComingUp`), with **Show my QR** (on a workshop, its booking code instead) and a red **Cancel**. Below `lg` the **My account** menu follows it: the member's card (→ Profile), My bookings, My practice, My packages, Merch, Receipts, Billing details, Profile & security, General settings, and a red **Sign out**. Every section page heads itself with "‹ Account" back to it below `lg`.

### 8.0a The booking QR while it is open (as built)

Both QR views (**Show my QR** on the Up next ticket, full screen; the QR badge on a booking card, a dialog) show the desk's result by themselves, without a reload (`lib/qr-attendance.ts`, `lib/use-attendance-watch.ts`, `GET /me/bookings/:id/attendance`).

- **Attended**: the QR gives way to a green tick, "Attended", the class and its time, "Marked at 1:22 pm. Enjoy your class." and **Done**. The same when staff mark them by hand, and when the QR is opened, or scanned again, after they were marked: never an error. Closing it reads the lists behind again, so the ticket and the card say Attended.
- **Not marked**: a red cross, "Not marked", why in the member's words, "Please speak to the front desk." and **Show my QR again**. The reasons: "Attendance opens at 1:00 pm." (with the day when that is not today), "The day of this class has passed.", "This booking was cancelled.", "This class was cancelled.", and for anything else "We couldn't mark your attendance from that scan." ("session" for a private one).
- Only a result that arrives while the QR is open counts: an old refusal never shows on opening, and after **Show my QR again** only a newer one does.
- The result is announced to a screen reader, its animation is still under reduced motion, and the phone vibrates briefly where it can.
- The result keeps up with the desk while it is open: **Not marked** turns to Attended when staff mark the member after all, or to the newer reason when they are refused again; **Attended** gives way to the QR if the mark is taken back.
- The phone asks every 2.5 seconds for the first 30, every 3 up to 3 minutes, every 10 up to 10 minutes, then stops, and every 10 while Attended shows; not while the page is hidden or the phone offline (it asks at once on return). A read unanswered after 8 seconds is given up. A failed or refused read backs off and changes nothing on screen: the QR stays up and scannable.

### 8.1 My bookings `/account/bookings` (as built)

Every booking and request the member holds, in one list (`lib/my-bookings.ts`, tested in `my-bookings.test.ts`):

- **Filters**, as the packages shop reads, centred: **Upcoming / Ongoing / Past / Cancelled** as the pill tabs with counts, then the booking type — **All / Classes / Private / Workshops / Corporate** — as words on a hairline under them (`SubTabs`). `?type=` (`class`, `pt`, `workshop`, `corporate`) and `?when=` (`upcoming`, `ongoing`, `past`, `cancelled`) open it filtered; with no `when` it opens on Ongoing while something is running, else on Upcoming. An empty tab reads "No upcoming …", "No … in progress", "No past …" or "No cancelled …" (`No cancelled bookings` on All).
- **Placing**: a class is Upcoming until it starts, Ongoing while it runs, Past once it ends. **Past holds only what was held** — attended, a No-show, or a class held and never ticked. A **cancelled class is on Cancelled from the moment it is cancelled**, whatever its time, newest cancellation first (`GET /me/bookings/cancelled`, #349) — so a Late cancel is there exactly when the member goes looking for it. A Waitlist leave is not a cancellation and is never on Cancelled. A **pending PT or corporate request is Upcoming** (it can still be cancelled); a scheduled one follows its session; attended (with the No-show label only when staff marked it) is Past. A workshop with no dates yet is Upcoming. **Every kind follows the class (#351):** a cancelled or expired PT request, a seat the member left on a manual 2on1, a cancelled workshop place and a cancelled corporate request are on Cancelled at once, never Past, sorted with the classes by when each was cancelled. The kind filters (Private, Workshops, Corporate) narrow Cancelled and its count as they narrow every tab.
- **The other kinds' cancelled cards** (#351) say the same three things — when, who, and one outcome line — worded by the backend's cancellation summary and sent as `who_line` / `outcome_line` (the card shows them as sent, so member and staff cannot word one cancel two ways), who said once per card: **Private session** — `Session returned`, `Cancelled over your cap · session not returned`, a withdrawn request `Request cancelled · session returned`, one that expired unscheduled `Request expired · session returned` (its when line "Expired · …", its label "Expired"), the studio's `Cancelled by the studio · session returned` with the studio's note under it, and to a 2on1 partner, who paid nothing, `Cancelled by the host` / `Cancelled by the studio` / `Request expired`. **Workshop** — `Refunded to your card` (the money went back, `stripe_refunded`; its when line "Cancelled by the studio · …") or `Cancelled by the studio · any refund is arranged by the studio`. **Corporate request** — `Cancelled by the studio`, with the date.
- **A cancelled class's card** (#349) carries three facts from the backend's one cancellation summary (`be/src/services/bookings/cancellation-summary.ts`), worded there too and sent as `who_line` / `outcome_line`: **when** it was cancelled ("You cancelled · 3 Oct 2026 · 10:15", or "Cancelled · …" when the studio did), **who** cancelled, and **one outcome line** — `Late cancel · credit not returned`, `Credit returned` (`2 credits returned` when it spent more than one), `Cancelled over your cap · credit not returned`, `Nothing to return` (an Unlimited Plan, or a Voided package; `Late cancel · nothing to return` when late), and for the studio's — a whole-class cancel, a Staff cancel, a Void, a Package rule change — `Cancelled by the studio · credit returned` / `· credit not returned` / `· nothing to return`. A credit is returned or not returned, never refunded, and never "kept" (members read that as theirs to keep). A trial booking is a class booking and reads the same.
- **Status labels**: a held class reads "Attended" when attended and **"No-show" only when staff marked the member absent** (`check_in_state = no_show`); otherwise a past class carries no label, as before. A held **private session** reads the same way, by the member's own booking's check-in (`ptStanding` in `lib/my-bookings.ts`): "Attended" only when ticked, "No-show" only when staff marked them absent, and no label when never ticked — never "Attended" because the request turned `attended` when its session ended.
- **One card for every kind** (`booking-cards.tsx`): date stub, the name with a status tag on its right, the time, then instructor / location / room / partner / tier on one quiet line, which starts with the kind for anything but a class, the QR where there is one (never on a workshop, which is not checked in), and the booking code with the action in the footer. Every cancel is **red** (`BTN_CANCEL`): Cancel on a class, Cancel request / Cancel on a PT request, Leave waitlist.
- **Tapping a card**: a class opens its detail (`BookedClassOverlay`), dressed as the schedule's class detail — the class type's description, instructor and any supporting ones, the Location with its address and map link, the room — with the member's own booking in place of seats and packages: where they stand ("You're booked into this class", "You attended this class", "You cancelled this booking" — or "The studio cancelled this booking" for a whole-class cancel, a Staff cancel, a Void or a Package rule change — "Marked as a no-show"), a cancelled booking's outcome line and cancel time, what paid ("Unlimited" or the credits used), the cancel deadline and a red **Cancel booking** while it can be cancelled, and the attendance code while it is live. The class is read from `GET /public/classes/:id`, which serves one that has already run. A workshop card opens the workshop's page; a PT or corporate card, which already shows everything there is, opens nothing.
- **Waitlisted** places sit above the Upcoming list (All or Classes).
- The old per-kind pages — `/account/classes`, `/account/private-sessions`, `/account/workshops`, `/account/corporate` — redirect here with their filter set (`?submitted=1` from a PT request becomes the "Your request is in" banner).

### 8.1a My packages `/account/packages` (as built)

Every package the member has bought, each marked **Active**, **Not started** (Dormant until its first booking) or, once run out, **Expired** / **Used up**, or **Refunded** when its purchase was (`voided` on the read). Tabs **Current** (the default: Active and Not started) / **Active** / **Not started** / **Ended**, with counts, centred. Each card leads with the package's name and a small status tag. Current ones then show the balance on one line ("9 credits left", "Unlimited classes"), and under it when it expires and what it Covers (an Unlimited plan its Home Location and any Add-On; a bundle, trial or PT package "All locations"), its Bound Instructor if it has one, and the Add-On offer where it applies. Ended ones come from the same `GET /me/packages` read (the rows `active` is false for, or whose expiry has passed), shown dimmed, with why it ended in place of the balance.

**Credit history (#353).** Every card but an Unlimited plan's (it has no balance) ends in a **Credit history** disclosure, read when opened (`GET /me/packages/:id/credit-history`): where the package's credits or sessions went, newest first — the date, the class (or "Private session"), what happened ("Booked · -1", "Returned · +1", "Late cancel · credit not returned", "Over the cancellation limit · credit not returned", "Cancelled by the studio · credit not returned", "No-show · credit not returned", "Expired · -3", "Adjusted by the studio · +2", "Session requested · -1", "Request cancelled · +1") and how many were left after it (an expired package shows 0 left). A staff member's name and reason are never shown here. Nothing before the record began is invented. With no movement to list, a package held since before the record began (`starts_partway`) reads "This record starts on <date>. Any earlier activity on this package isn't listed here."; an unused one reads "Nothing has moved on this package yet."

### 8.1-old Dashboard `/account` (superseded by §8.1 / §8.1a above)

**Business logic**
- Summary / hub view that consolidates:
  - **My Packages** card group (per studio): bundle credits with a CreditRing visual + expiry; unlimited with an "Unlimited" badge + expiry; PT sessions remaining per format (1-on-1 / 2-on-1) + expiry. Expired packages render greyed with an "Expired" badge. **Every running package is listed**, not one per kind — a member may have several running at once in either Family (`be/docs/adr/0010-several-packages-run-per-family.md`), and each clock is shown.
  - **Membership** card (per studio): plan name, status badge (Active / Expired), package expiry. **No "Cancel Membership" button** — replaced with **"Contact Sales Team"** → WhatsApp deep link (`wa.me/65...`).
  - **Expiry banner** appears at t-30 / 15 / 7 / 1 days / 12h / 2h before package end. Banner only renders if the chosen milestone is shorter than the package's full duration (avoids absurd "expires in 30 days" on a 1-day pass).
  - **Coming up**: only the one booking the member walks into next — a class, a PT session or a workshop, whichever starts first (a running one first) — as a ticket coloured by kind: class in the studio accent, PT gold, workshop green. It carries **Show my QR** and a red **Cancel** where the member may still cancel (a class until it starts; a PT session they requested, outside the PT window; never a workshop). Nothing after it is listed here; **Your classes** links to My Classes.
  - **Your packages**: every package the member holds, each marked **Active** or **Not started** (Dormant until its first booking), so a package that has not begun never reads as active. There is no summed balance (no "Class credits" / "PT sessions" tiles) and no "Your practice" attendance card — both were removed as not useful here. The attendance figures now have their own page, My practice (§8.1c).
  - Quick links to other account sections (My Classes / Workshops / Private Sessions / Receipts / Referral / Profile).
- Cards are grouped by studio (header with studio name + logo) so a member of both locations sees their entitlements split cleanly.
- If user has no active package: empty state with **"Explore Classes"** CTA → `/classes` and **"View packages"** CTA → `/packages`.

**User journey**
- Lands here after login. Glances at credits + upcoming sessions. Taps an upcoming booking → expanded view with QR + cancel/reschedule. Taps "Contact Sales Team" on membership → WhatsApp deep link with a prefilled message.

**Where admin comes in**
- Admin needs to issue / extend / pause / cancel memberships from a user-detail page (already partly built — D.4 commit).
- Admin sees the same expiry milestones to drive comms (auto reminders).

### 8.1c My activity `/account/practice` (as built, #340 / #341 / #342; once "My practice")

What the member attended in a week, month or year, from `GET /me/bookings/attendance?period=week|month|year[&on=YYYY-MM-DD]` (be-client §3). A **session** is a group class or a private session the member was marked attended at — imported history included; workshops are left out of the headline and the chart (the backend counts them by their first day, not by day) and shown only as a part of What you practised; no-shows, cancellations and sessions not yet ticked never show. Words and layout are `lib/practice.ts` (tested in `practice.test.ts`); the read is `lib/use-practice.ts`. A period is **current** while there is no later one to step to (`has_next`).

- **Placing**: in the account sidebar and the mobile account menu right after My bookings — "My activity". The page has the "‹ Account" back link below `lg`.
- **Title**: "My activity", with no line under it (the lifetime total is not shown).
- **One card height**: the chart's card keeps one height across Week, Month and Year — the head (count or empty line) holds a fixed height, and the chart area is sized to a six-week month, the tallest it gets, with the week's and year's columns stretching to fill it and the legend at its foot — so switching period never makes the card jump.
- **Period switch**: **Week / Month / Year** (the account's segmented tabs), opening on Month. Switching period goes to the current one.
- **Stepper**: ‹ and › either side of the period's dates — "28 Sep – 4 Oct" ("21 – 27 Sep" inside one month, "29 Dec 2025 – 4 Jan 2026" across a year end), "September 2026", "2026". ‹ asks for the day before the period opens, › for the day after it closes; each is disabled where the backend says there is nothing (`has_previous`: never before the year of the first attended session; `has_next`: never past the current period). While the next period loads the last one stays up, dimmed, with both steps disabled.
- **Headline**: at the top of the chart's card, "13 sessions" — the number large in the app's own type, not the period (the stepper names it) — and the comparison across from it: "3 more than August" — "than last week" (a past week: "than the week before"), "than August", "than 2025"; "Same as …", "… fewer than …". There is no classes / private sessions split: What you practised shows it.
- **The chart**, in the studio accent: solid for attended, dashed for a session booked and not checked in — still to come, or run without a check-in (a legend says Attended, and Booked when there is any):
  - **Week**: Monday to Sunday, a rounded column per day filled from its foot with the day's sessions on a shared scale (at least three), a dashed cap for what is booked, the count on top, today's weekday in bold ink, days after today with nothing booked faded. A column with sessions opens that day, as a month's tile does (below).
  - **Month**: a calendar, Monday first, a tile per day — solid for a day attended, dashed for one with only a booking, a dot per session under the date (up to three), faint for a day that passed with nothing, blank after today; today's date in bold (no ring, no dot). A tile with sessions opens that day in an overlay held mid-screen at every width (as is the class detail it opens): its classes and private sessions as My bookings' own cards (§8.1) — the ones the tile counted: a class or private session attended then, or booked and not checked in (a no-show is neither) — each opening its detail and cancellable there as on My bookings; "Tap a day to see its sessions" sits under the legend. A cancel from a day reads the month again.
  - **Year**: a rounded column per month on one shared scale, the count on top; months not yet reached keep a faded track and initial, never drawn as zero.
  - Its text equivalent is the figure caption: "13 sessions attended in September 2026, and 1 booked.", "… in the week of 28 Sep – 4 Oct …", "… in 2026." On load the columns grow up, the month's tiles settle in one after another, What you practised's bars run out and the headline counts up; with reduced motion they are simply there.
- **Three figures**, each number large with its unit small after it: Time on the mat ("13h 45m"), **Days practised** — the days in the period with a session attended, not sessions and not what is only booked ("11 days"; a year, bucketed by month, reads **Months practised**, "9 months") — and **Total attended** — every session attended in the period, group classes, private sessions and workshops alike ("15 sessions"; the headline and chart leave workshops out, this counts them). Not shown before the first session ever.
- **What you practised**: the period's sessions as one bar split into parts (`practiceSplit`), each a share of the period's total — the (up to three) most-attended class types in shades of the studio accent, **Other classes** for the rest of the classes, palest, **Private sessions** in the PT gold and **Workshops** in the workshop green — then a row per part with its count and percent ("Ashtanga Led  1 · 33%"). There is no separate workshop line. Equal parts read as equal shares. The bar runs out from the left on load.
- **Empty period**: "No sessions in September yet." / "No sessions this week yet." / "No sessions in 2026 yet." — without "yet" for a period that has passed ("No sessions in August.") — with **Book a class**, in the chart card's head. **Book your next class** closes a period that has sessions; both go to the schedule.
- **Loading**: through `useCachedResource`, keyed by member, period and day, so a revisit draws at once and re-reads quietly, a slow reply for a period the member has moved off never replaces the one on screen, and a reply that lands after sign-out or for another member is dropped. The page holds under the page loader until its first read. A failed read shows "Couldn't load your practice." with Try again.

### 8.1b My Merch `/account/merch`

**Business logic**
- Purchase history for merch (`GET /me/merch-orders`), newest first: title, amount paid, purchase date. Read-only — collection is arranged at the front desk, not in-app.
- Items the studio sold or gave at the desk are listed with the rest. One refunded reads **Refunded**; a gift taken back reads **Cancelled by the studio**, as no money went back.
- `title` and `amount_sgd` are frozen at purchase, so renaming or repricing an item never rewrites what a member sees they bought.
- Empty state → "Browse merch" CTA to `/merch`.

**Where admin comes in**
- The front desk hands the item over against this list on the member's next visit.

### 8.2 Profile `/account/profile`

**Business logic**
- Editable: first name, phone (with re-verify if changed), gender, DOB.
- Read-only: email (lock icon — change requires support).
- Password change requires current password.
- Save → patches user record, returns success toast.

**User journey**
- Linear form with three sections (Personal info / Saved cards / Password).
- Errors inline, submit disabled until dirty.

**Where admin comes in**
- Admin can edit any of these fields on a user (including email override) for support cases. Not the Profile picture: only the member sets it.

**Phone (as built).** A phone on file is read-only, like the email. A member with none (ClassPass and an import may give none) gets the sign-up form's phone input instead, held to the same check, and the save sends `phone` only when they typed one; once saved it is read-only too. Rules in `lib/profile-phone.ts`.

**Saved cards (as built, #522).** A **Saved cards** card sits between Personal info and Password (`components/account/saved-cards-card.tsx`), listing the cards the member kept while paying, each as brand, last four and expiry (*Expired 04/26* in red once past; a card is good to the end of its month), read fresh on every visit from `GET /me/cards` and never cached. There is no add-a-card button: a card is kept at checkout. **Remove** opens a question in the card's own row, not a browser dialog: *"Remove this card?"* with **Keep card** (focused first) and **Remove card**, which sends `DELETE /me/cards/:id`; the card leaves the list at once, the list is read again quietly, focus moves to the next card's **Remove** (or to the *Saved cards* heading when none is left) and a polite status line says *"Visa ending 4242 removed."*. The confirming button is named by its visible words, **Remove card**. A card another device already removed (`404 card_not_found`) counts as removed. A remove that fails re-reads the list quietly so the rows match the server, keeps the card, and says *"Couldn't remove Visa ending 4242. It's still saved. Please try again."* once that read confirms the card is there, or *"It may still be saved."* when the read failed too; a refusal's own sentence (e.g. the studio takes no card payments) replaces *Please try again*. An admin impersonating the member sees the cards with no **Remove**, and the line *"Only the member can remove their saved cards."*: the API refuses them (`403 forbidden`) anyway. A network the app has no name for is spoken from the provider's code (*Cartes bancaires*), and the provider's `unknown` reads as *Card*. While the read loads the card says *"Loading your cards…"*; *"You don't have any saved cards."* is said only once the read succeeded and returned none. A read that failed says *"Couldn't load your saved cards."* with **Try again**, never the empty line (§9.3). Rules in `lib/saved-cards.ts`, the read and remove in `lib/use-saved-cards.ts`.

**Profile picture (as built, #472).** A card above Personal info shows the member's picture, or their initials when they have none, with **Upload picture** (**Replace picture** once they have one) and **Remove** (`components/account/profile-picture-card.tsx`). The picked file opens a crop dialog: the picture in a square box under a circle mask, dragged (or moved with the arrow keys) and zoomed (up to 4×) inside it, never past its edges. **Save picture** draws the square onto a canvas at 512×512 and uploads it (`POST /me/photo`, field `file`): a PNG or WebP stays one, anything else becomes a JPG, so the file sent is always a type the server takes (`lib/square-crop.ts`, `lib/avatar-image.ts`). A file the browser cannot read is refused before upload with *"We couldn't read that picture. Choose a JPG, PNG or WebP."*; an upload the server refuses shows its own sentence. **Remove** sends `DELETE /me/photo`. Either way the top bar and the account header redraw from the answer at once: each upload has a new URL, so no cached old picture shows. An admin impersonating the member sees the picture with no Upload or Remove, and the line *"Only the member can change their own picture."*: the API refuses them anyway.

### 8.2a General settings `/account/settings` (as built)

How the app looks for the member: **Theme** (Light, Dark) and **Text size** (Small, the size the app was designed at, Medium, Large). A pick applies at once, with no Save button, and is saved to the member's account (`PATCH /me/display-prefs`), so every device they sign in on follows it: the profile read after sign-in adopts the account's choice (`lib/auth.ts`). A copy is kept in this hostname's `localStorage` so a reload paints in the member's choice before any fetch (`lib/display-prefs.ts`). A save that fails says so and leaves the change on this device, owed to the account: the next profile read sends it up rather than overwriting it. Saves go one at a time, each carrying both fields, so the last pick is the last write.

### 8.3 My Classes `/account/classes`

> **As built:** a filter of Your bookings (§8.1); the URL redirects to `/account/bookings?type=class`.

**Business logic**
- Tabs: **Upcoming** / **Ongoing** / **Past** / **Cancelled** (#349).
- Upcoming row: class title, instructor, date/time, location, QR action, cancel/reschedule actions (gated by cancellation policy).
- Past row: only classes held — status badge Attended, or No-show when staff marked the member absent.
- A class's detail says what it was **Paid with**: its credits, "Unlimited" or "ClassPass". With no package recorded, as on an imported visit, the line is left out, and the cancel dialog says there is no credit to return.
- Cancelled row: every cancelled class from the moment it is cancelled, newest cancellation first, with when, who (`You` / `The studio`) and the outcome line (§8.1).

**User journey**
- Default tab is Upcoming; user reviews, taps QR for the session, or cancels.
- A cancel — late, in time, over the cap, or the studio's — is on Cancelled at once with where the credit went.

**Where admin comes in**
- Admin sees this same data per user, plus can override attendance status (mark attended retroactively, void no-show fee).

### 8.4 My Workshops `/account/workshops`

> **As built:** a filter of Your bookings (§8.1); the URL redirects to `/account/bookings?type=workshop`.

**Business logic**
- Same Upcoming / Ongoing / Past / Cancelled split, scoped to workshops.
- A cancelled workshop place is on Cancelled from the moment the studio cancels it (#351), with when and whether the money went back: `Refunded to your card` once refunded (`refund_outcome = stripe_refunded`), or `Refunded by the studio` where the studio had taken the money itself, `Cancelled by the studio · the place was free` for a gift, else `Cancelled by the studio · any refund is arranged by the studio`. A member does not cancel a workshop place in the app.

**Where admin comes in**
- Admin manages refunds and roster. Can move attendees between dates.

### 8.5 My Private Sessions `/account/private-sessions`

> **As built:** a filter of Your bookings (§8.1); the URL redirects to `/account/bookings?type=pt`. Pending requests list under Upcoming, cancelled and expired ones under Cancelled (#351).

**Business logic**
- Groupings visible to the user: **Pending** (awaiting studio, on Upcoming), **Booked** (scheduled, Upcoming or Ongoing), **Past** (attended), **Cancelled** (both `cancelled_before_scheduled` — withdrawn, cancelled by the studio, or expired — and `cancelled_after_scheduled`, and a seat the member left on a manual 2on1).
- **Pending row** — shows class type, session type, all proposed slots, partner (if 2on1, with "pending invite" badge if the partner isn't yet a member), and a **"Cancel request"** button. Cancelling while pending returns the sessions.
- **Booked row** — final date/time, location, instructor (assigned by studio), partner, QR + per-booking code, and a **"Cancel"** button until the studio's PT window. A cancel in time returns the session while the member is under the Cancellation Cap; over it the session is kept; inside the window the server refuses (the confirm prompt says which, `ptCancelPrompt`).
- **Past row** — same fields plus check-in outcome (attended / no-show, the latter only when staff marked it).
- **Cancelled row** — read-only, dim, with when and who ("You cancelled · …", or "Cancelled · …" / "Expired · …") and one outcome line (§8.1): `Session returned`, `Cancelled over your cap · session not returned`, `Request cancelled · session returned`, `Request expired · session returned`, `Cancelled by the studio · session returned` (with the studio's note), and to a 2on1 partner `Cancelled by the host`. A session is returned or kept, never refunded. A member who leaves a manual 2on1 keeps their seat here, though the session goes on for the other attendee.

**Where admin comes in**
- Admin's `/admin/pt-requests` is the counterpart — see admin-restructure.md §9.

### 8.6 Receipts `/account/receipts` (as built, #384)

The studio's own **Receipt** for each completed purchase (be/CONTEXT.md § Money), read from `GET /me/receipts` and `GET /me/receipts/:id` (be-client § `receipts.ts`). Words and money formats are `lib/receipts.ts` (tested in `receipts.test.ts`).

**Business logic**
- **Placing**: in the account sidebar and the mobile account menu after Merch — "Receipts". The page has the "‹ Account" back link below `lg`.
- **List**, newest first, 20 to a page with Newer / Older: for each, what it was for, its number (`R-000123`), the day it was issued, its total and its status (**Issued**, or **Refunded** in red). Each row opens the Receipt.
- **Date filter**: From and To dates (studio days, both inclusive, either may be left empty); an end before the start is refused on the page and not sent. "Clear dates" removes both.
- **Empty state**: "No receipts yet" with a Browse packages link; with dates picked, "No receipts in these dates".
- **Detail** `/account/receipts/[id]`: the Receipt is the `html` the backend draws (`components/receipts/receipt-document.tsx` frames it, sandboxed, with no script), the one design the PDF, the confirmation email and the studio portal share, so this page lays nothing out itself: the studio (with its logo, Business name, registration number and address where the studio has set them) beside the number; the amount paid with a **PAID** or **REFUNDED** chip and how it was paid (`Paid by Apple Pay · Visa •••• 4242 on 9 Oct 2026`, **Refunded on {date}** once refunded, or "No payment: nothing was due."); Issued to, Issued on and Paid with; each line with its Qty, Unit price (List Price) and Amount, each discount (Promotion, or "Promo code {code}") under its line; Subtotal, Discount, **Total paid**; the studio's footer note; "Powered by ReserveToday". Under it, **Download PDF** saves the same Receipt as `R-000123.pdf` (`GET /me/receipts/:id/pdf`, fetched with the member's session, #386); while it is fetched the button reads "Preparing PDF…", and a failure says so under the button and leaves the page as it was. Amounts are always to the cent, `S$150.00`, the form the confirmation emails use. Another member's Receipt, or one at another studio, reads "We couldn't find that receipt on your account".
- **No tax line, no GST**: the total is exactly what the member was charged. A Receipt is never edited or voided, and nothing on it changes when a package is renamed or the member changes their name.
- **The confirmation page links to it**: after a paid package, the "Your purchase" panel carries **View receipt R-000123** once the payment is confirmed.
- Every purchase has one once it is paid in full, a free one included (S$0.00, no payments); a part-paid one has none until its last payment. A package staff add has one too, a gift's at S$0.00; a free package with no sale behind it (given before gifts were sales, or imported) has none.

**User journey**
- Pay for a package → "View receipt" on the confirmation → the Receipt → Download PDF. Later: Account → Receipts → pick the dates → open one.

**Where admin comes in**
- Admin sees every Receipt in the studio, can open and download one, and exports the list (#389, #390). There is no void and no editing of a Receipt.

### 8.6a Billing details `/account/billing-details` (as built, #399)

The names and addresses the member's Receipts are made out to: up to **three** sets, each a free-text name (their own, or a company's) and an address of line 1, line 2 (optional), city, state (optional), postcode and country (Singapore unless they pick another). In the account nav after Receipts.

- Each set is a card: the name, the address one line per component with the country by name, a **Default** chip on the default, and **Edit**, **Make default** (not on the default) and **Delete** (asks to confirm inline).
- **Add** opens a sheet (`BillingDetailsSheet`, the same one checkout uses, #401); on the first set the name starts as the member's own. With three saved, Add is gone and the page says to edit or delete one. A refusal shows the backend's own sentence.
- The first set becomes the default; deleting the default hands it to the most recently added set left — the page reads the list back after every change rather than deciding.
- Endpoints: be-client §3 `/me/billing-details`.
- **At checkout (#401):** the review page (package and workshop) and the standalone Add-On page show a **Bill to** picker (`BillingDetailsPicker`): the sets as radio rows with the default selected, **Edit** on each and **Add another** while under three, both in the same sheet. A member with none gets the add sheet at once; on save the set is selected and the page, with every choice on it, is as they left it. Pay stays disabled ("Add your billing details to continue") until a set is chosen, and the checkout sends it as `billing_details_id`. A corporate package's review page shows it too (#402). A trial's does not, free or paid, unless the Cross-Location Add-On is ticked with it (`asksBillTo`).
- **Without a review page (#402):** every purchase but a trial is billed to Billing details, free ones included, so the paths that buy straight from their button ask first, in a **Billing details** sheet over the page (`BillToSheet`, the same picker): Merch's **Buy**, a S$0 package, workshop place or corporate package's button (`BuyButton`'s direct path). The default is selected; a member with none gets the add sheet at once, and on save the set is selected and they confirm the very item they were buying ("Confirm your free purchase" or "Continue to payment"). A refusal for a missing or no-longer-saved set reads as a sentence (`checkoutErrorMessage`). A free trial opens no sheet: its button buys at once, after the studio's trial terms when it has some, or goes to the review page where there is a Home studio or an instructor to pick.

### 8.7 Referral `/account/referral`

**Business logic**
- Unique 6-digit alphanumeric referral code per user (e.g., `YS8472`), rendered prominently in mono font with a copy button.
- Shareable link: `booked4u.com/r/{CODE}` with a separate copy button (and WhatsApp share intent).
- Stats: total referrals, converted (referee made first paid booking).
- History table: referee first name, registered date, status (`Registered` / `Converted`).
- Reward: **S$20 credit** to referrer when referee converts.

**User journey**
- User copies code or link → shares → referees register with code → on first paid booking, referrer gets S$20 credit applied.

**Where admin comes in**
- Admin sees the global referral graph: who referred whom, attribution status, payout (credit issuance) audit.
- Admin sets the reward amount; can blacklist abusive codes; can manually mark a conversion.

### 8.8 My Corporate `/account/corporate`

> **As built:** a filter of Your bookings (§8.1); the URL redirects to `/account/bookings?type=corporate`.

**Business logic**
- Lists the user's corporate requests, one card per request, with a status that the FE reflects back from the backend:
  - **Pending** — request created on purchase; shows a **WhatsApp contact** button (deep link to the studio's own `tenant_settings.copy->>'contact.whatsapp'`) so the user can start the conversation. No in-app form.
  - **Scheduled** — shows final date/time, location, and assigned instructor.
  - **Attended** — rendered as "done".
  - **Cancelled** — read-only, dim, on the Cancelled tab from the moment the studio cancels it (#351): "Cancelled · <date>" and `Cancelled by the studio` (`cancelled_at` on `GET /me/corporate-requests`).
- No client-side cancel/reschedule in v1 — corporate is handled out-of-app over WhatsApp.

**Where admin comes in**
- Admin's **Corporate Requests** page (`admin-restructure.md` §9b) is the counterpart — schedule / cancel / mark attended.

---

## 9. Layout & navigation (cross-cutting)

### 9.1 Top nav

- **Unauthenticated**: Logo | Classes | Workshops | Private Sessions | Packages | Corporate | Login button.
- **Authenticated**: Logo | Classes | Workshops | Private Sessions | Packages | Corporate | My Bookings | Avatar dropdown (Account, My QR, Logout).
- Mobile: hamburger drawer with the same items.
- Sticky top, transparent on landing hero, solid on scroll/interior pages.
- No credit balance in the top bar: the avatar alone, which opens `/account`, where each package shows its own balance. The avatar is the member's Profile picture, or their initials when they have none or it will not load (`lib/avatar.ts`); the account header draws the same.

### 9.2 Footer

- None. The member app has no footer: every page ends where its content does.

**Where admin comes in**
- Logo, favicon, and brand colours live under Settings → Branding in fe-portal.

### 9.3 Paused studio and refused sessions (as built, #250)

- **Paused page.** While the studio is suspended (by the super portal, or because its Term has ended), every page of its address shows only the studio's logo or name and "This studio is closed right now", with a line saying nothing on the member's account has changed and a "Check again" button that reloads. No balance, timetable, Book Now, Sign up or login is drawn. The root layout decides it from the status the slug lookup reports (`lib/brand.ts` `isStudioPaused`), so the first paint is already the paused page; any `403 tenant_suspended` answer later in the visit swaps the app for it too (`components/studio-gate.tsx`, `lib/studio-refusal.ts`). The copy names no studio. The backend refuses the studio's whole member surface meanwhile (multi-tenancy-plan § Suspension).
- **Another studio's session.** A `403 tenant_mismatch` answer forgets this address's token and shows "You were signed in at a different studio", with Sign in (`/login`) and Browse classes. Another studio's token is normally answered `401 invalid_token` (TEN-43), which signs the member out as any expired session does.
- **A failed load is not data.** A read that fails with nothing to show is never drawn as 0 credits or an empty list (`lib/failed-read.ts`): a refusal answered elsewhere (session expiry, the two above, maintenance) keeps it loading, only a read that opts in reads a `404` as not found (today the workshop detail alone, which draws "Workshop not found" with "All workshops"; a `404` anywhere else is a failure), and any other failure shows the app's error page (`app/error.tsx`). Four places need more than that, because the page can stand without the read or the read is only an option:
  - **An unknown session.** If the app cannot find out whether this browser is signed in (the session read failed with anything but a `401`, and the browser holds a session token), every page that draws from who is signed in shows the error page, never the sign-in page, Log in, Sign up or a signed-out version of itself. Try again asks the backend about the session first and shows the member signed in, as they were, once it answers. A browser with no token is signed out; so is a session the backend refuses (`401`); the paused, other-studio and maintenance pages keep their own. Better Auth keeps the last session through a failed re-read, so only a visit's first read can be unknown, and the token is never cleared (`lib/member-session-view.ts`, `lib/member-auth.ts`). The telemetry identification in the root layout draws nothing and does not throw.
  - **Partial bookings.** My bookings, a day of My activity and Up next read upcoming classes (essential: a failure is the error page) apart from past classes, private sessions, workshops, corporate requests and the waitlist. What loaded is drawn, with one line above it naming the kinds that did not ("Couldn't load your private sessions and workshops.") and Try again, which re-reads them in place. While any is missing the per-phase counts and every empty state are withheld, so a filter for a missing kind shows the line, never "nothing here" (`lib/booking-gaps.ts`). Up next draws the soonest booking that loaded with "Some of your bookings couldn't be checked, so this may not be your next one." (on the timetable's ticket too), and with nothing to draw says "Couldn't load what's next." and never "Nothing booked yet."
  - **Part Payment.** A failed read of the studio's checkout options is a third answer, apart from on and off: wherever Part Payment would be offered (checkout, and an Open Purchase on Account, My packages and the confirmation page) the page says it couldn't check whether this payment can be split, with Try again. Part Payment is never offered then, and the whole Balance can still be paid. The Corporate tab of Packages likewise says "Couldn't load corporate packages." with Try again, never "No corporate packages on offer right now."
  - **Partner lookup and booking window.** A failed partner lookup on a 2-on-1 request says "Couldn't check that email." with Try again, and the request is refused ("Check your partner's email again.") until a lookup answers; "Not a member yet" is shown only when the studio said so. An email the backend refuses as badly formed (a `400`) is not a failed lookup: it says "Please enter a valid email." with no Try again, and the request is refused ("Enter a valid email for your partner.") until the email is corrected. The private session booking window is a studio rule read like the cancellation policy, so a failed read is the page's error state, not a form that states no limit.

### 9.4 Dropdowns (as built)

Every dropdown in the member app is a `Select` (`components/ui/select.tsx`), which draws its own list; `npm run check` fails on a native `<select>` (`native-selects.test.ts`), and a phone field's country picker is one of ours too (`PhoneCountrySelect`). The list opens under its trigger, or over it near the foot of the screen, and is never cut off by a sheet or a scrolling panel. Escape, or a press on a sheet's backdrop, closes the list and leaves the sheet. A list of 10 options or more (countries, half-hour times) has a search box, which on a phone waits to be tapped. Rows are 44px on a phone. Pure rules: `lib/select-list.ts` (ACC-70).

---

## 10. Admin-side surface map (derived)

For every fe-client feature above, admin must own at least the **write side** of the corresponding state. The mapping below should drive the next agent's plan for `fe-portal` gaps:

| Client surface | Admin counterpart (fe-portal) |
|---|---|
| Register / verify | Users list, user detail (verify, suspend, impersonate) |
| Classes browse | Session templates, schedule generator, single-instance overrides, capacity, waitlist toggles |
| Booking confirmation | Cancellation policy editor; booking audit log |
| Workshops browse / detail | Workshop CRUD + tiers + waitlist + roster |
| Private sessions request | PT request triage (`/admin/pt-requests`); `ScheduleFromRequestDialog` for converting to a `PtSession` (no public availability calendar) |
| Packages | Products catalogue — Trial Pass, bundles, unlimited, VIP — with nested promotions (best-price-wins); manual grants + expiry edits + set-balance via client kebab |
| Checkout | Transactions, refunds, payment provider settings, tax/GST |
| Account dashboard | Membership ops on user profile (extend / pause / cancel / contact) |
| Account profile | User detail editor |
| My Classes / Workshops / Private Sessions | Per-user booking history; attendance overrides |
| Receipts | Every Receipt in the studio; open, download, CSV; receipt details and prefix (no void, no editing) |
| Referral | Referral graph, attribution audit, reward config |
| Layout / branding | Studio settings: branding, locations, marketing copy, footer |
| Notifications & messages | Per-email on/off switches (admin API only, no page), send audit log |
| Cross-cutting | Reports, feature flags |

Anything in the right column without strong representation in `fe-portal` today is a candidate for the next planning pass.

---

## 11. Notifications & messages (client-facing)

These are the in-app and channel touchpoints triggered by booking and payment events. The client renders banners, dialogs, and toasts; admin owns the templates and recipient logic.

### 11.1 In-session UI feedback (immediate, optimistic)

| Trigger | Surface | Copy |
|---|---|---|
| Class reserved | Modal dialog | "Your booking is confirmed! Please arrive at least 10 minutes before class." + CTA "I will attend on time" |
| Class cancelled by user (in time, under the cap) | Banner | "Booking cancelled · 1 credit returned." |
| Class cancelled by user (in time, over the cap) | Banner | "Booking cancelled · the credit wasn't returned, because you've used up your cancellations this cycle." |
| Class cancelled by user (inside the window — a late cancellation) | Banner | "Booking cancelled · a late cancellation, so the credit wasn't returned." |
| Class cancel refused (the class has started) | Banner | "This class has already started, so it can no longer be cancelled." |
| Workshop purchased | Confirmation page | "You're registered for [workshop]." The receipt is under Account → Receipts. |
| Package purchased | Confirmation page | "[Package name] is now active. Start booking from /classes." |
| Private session requested | Confirmation page | "Your request is pending. We will update you within 12 hours." |
| Class waitlist join | Toast | "Class is full — you're #N on the waitlist. We'll book you in and email you if a seat opens." No email is sent on join; this toast and My Bookings are the only feedback. |
| Class waitlist left | Toast (class row) / Banner (My Bookings) | "Left the waitlist." |
| Workshop waitlist join | Toast | "You're on the waitlist. We'll notify you if a seat opens." _(workshop waitlists are not built — `spec-waitlist.md` §12)_ |
| Verification successful | Toast | "Email verified ✓" / "Phone verified ✓" |
| Payment failed | Inline error in checkout | "Payment failed. [reason]. Please try again." |

### 11.2 Out-of-session events (push to email / WhatsApp / in-app inbox)

Several of these emails are off by default (§11.3): booking confirmations, purchase receipts and expiry reminders among them. The member then gets no email for that event and reads it in the app.

| Event | Channel(s) | Notes |
|---|---|---|
| Booking confirmation (any) | Email | Includes per-booking QR link |
| Workshop purchase receipt | Email | PDF invoice attached or linked |
| Private-session request approved/rejected | Email + in-app | Approval includes QR; rejection may include alt-time suggestion. _Built: the in-app approval only (below); no email is sent yet._ |
| PT or Corporate Request approved (scheduled by the studio) | In-app celebration | The member's app shows **"Approved!"** once per request: a confetti burst, a light-hearted nudge to remember, the session's title, date, time, place and instructor, **Add to Google Calendar**, then **Done** (`components/approvals/approval-celebration.tsx`). Read from `GET /me/approvals` on every page a signed-in member opens, when the tab comes back into view, and every minute while it is visible, so a member online when the studio schedules sees it within a minute, and one who was away sees it on their next visit, on whichever device. Done (or closing it) sends `POST /me/approvals/{pt\|corporate}/:id/seen`, and it is not shown again. Only the requester's own (not a 2on1 partner's, nor a manual session staff made) and only a session still active and yet to start; one cancelled or already past is dropped. An admin impersonating the member sees it without clearing it. The flag is `approval_unseen` on `pt_requests` / `corporate_requests`, set by scheduling. |
| Promoted from a class waitlist | Email (`class_waitlist_promoted`) | "You're in — [class]": a seat opened and the member has been booked, with the credit used and the time they can cancel free until. No claim step — promotion books them (`spec-waitlist.md` §5, §11). |
| Workshop waitlist seat available | Email + in-app | Time-bound CTA to claim _(not built — `spec-waitlist.md` §12)_ |
| Class cancelled by studio | Email + in-app | Credit auto-returned, banner on dashboard |
| Membership / package expiry milestones | Email + in-app banner | t-30/15/7/1d/12h/2h gated by package length (see §8.1) |
| Referral converted | In-app toast on next visit | "[Referee] just joined — S$20 credit added to your account" |
| Password reset request | SMS (OTP) + email | OTP entry on reset flow |

### 11.3 Where admin comes in

- The wording of each email is the studio's seeded copy; nobody edits it (#467).
- Every email can be switched on or off for the whole studio, through the admin API only (`admin-restructure.md` §16, which lists each one's default). Booking and own-cancel confirmations, purchase confirmations, receipts and the expiry reminder are off by default; sign-in and account mail, refunds, and what the studio or the system did to a member's booking are on.
- A member has no email settings, now or later.
- A switched-off email is not sent and is logged `skipped` in the studio's email log (`email_log`), beside what was sent, to whom, when and with what result, so support can answer "I never got the email".
- A member who needs a Receipt opens it under Account → Receipts; an admin can download its PDF from the studio's Receipts list.

---

## 12. Quick rules-of-thumb for the next planner

- **Credits vs sessions are different currencies** — never let admin tooling accidentally let a private-session pack pay for a group class, or vice versa.
- **Bundle and Unlimited are mutually exclusive at the user level** — admin issuance flow must enforce this.
- **A trial is one-per-client per Trial Type per Entity, ever** — server-enforced at purchase. A previous trial of the same type (group, 1-on-1 or 2-on-1) in the same Entity (active or expired) blocks new purchases of that type there; another type, or another Entity, is still open.
- **PT bookings are request-driven** — clients submit preferred slots, the studio schedules. No public instructor availability calendar in v1. Session deduction happens on submit, not when the studio schedules (§0.2). Invariant: no `PtSession` exists without a backing `PtRequest`.
- **Workshop tier capacity is derived** — `min(day capacity for day in tier.day_ids)`. Never store or trust a tier-level capacity number on the client; ask the server.
- **Promotions use best-price-wins** — when multiple promotions are active on a package or workshop, the lowest effective price wins (deterministic tie-break on lowest id).
- **Workshops never use credits** — admin should not even render a credit-source selector in their tooling.
- **Per-booking QR, not per-user QR** — front-desk app and any admin scan tooling must read the booking-level token.
- **"Contact Sales Team" replaces "Cancel Membership"** — cancellation is a high-touch flow handled out-of-app via WhatsApp; the admin side needs a queue for these inbound conversations.
- **Cancellation windows live in admin settings** — there is one source of truth; client surfaces just render whatever admin sets.
- **Multi-location is real** — every entity that has a location must store it; per-page filters should not silently include other locations.
