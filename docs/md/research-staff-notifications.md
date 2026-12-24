# Research: the staff portal's notifications

**Question.** Studio admins and instructors say the portal's notifications are too wordy, too many, and don't focus on what matters. What do first-party design systems and usability research say an in-app notification surface for staff should do, and what should we keep, cut, merge and rewrite?

**Answer.** The architecture is sound and matches the guidance: work items are derived from live rows and leave by themselves when the situation is fixed, news is stored per recipient with its own read state, and nobody is told about their own act (ADR 0015). The problems are in what we let into the bell and how it reads:

1. **Standing conditions sit in the bell as if they were tasks.** Six of the 24 kinds describe how the studio is set up ("Online payments aren't set up", "41 members have no email address") rather than something that happened. They never clear on their own, so the bubble never reaches zero, and a bubble that never reaches zero stops being read.
2. **The sentences are long.** Titles run 10 to 25 words and carry the date, the count, the reason and the instruction at once ("The refund of Mia's 10-class pack stopped part-way: 1 of 3 payments returned"). The detail line then restates the next step that the row's link already is, and four kinds print the age twice, once in the detail ("Asked 3 h ago") and once under it ("about 3 hours ago").
3. **One situation becomes many rows.** Check-in produces one row per session for 30 days, class series produce one row per series even when the whole timetable was created on the same day, and a cancelled workshop produces one row per paid place.
4. **The urgent row can be hidden.** Each group shows its five *oldest* rows. A free seat in a class that starts in two hours files under the same group as check-in rows from three weeks ago, sorts below them, and has no "See all" link to reach it.
5. **The red bubble counts news.** Unread Updates add to the same red number as work, so "Mia joined as instructor" carries the same weight as "a member is waiting for you to confirm their payment".
6. **Email repeats the bell.** Every admin is copied on every check-in reminder, and an instructor's cancellation and every leave request arrive both as email and in the bell.

The recommendation is to cut 7 kinds from the bell (they become passive status on the page that owns them), merge 6 into one aggregated line each, rewrite every title to six words or fewer with the object first, sort by deadline, and make the red bubble count only work. That takes a typical studio's bell from a standing 15 to 40 rows to a handful that each mean "do this".

Source: the code on `staging` at `43717464` (December 2026), and first-party guidance cited inline in § Best practice.

## What staff receive today

The portal has three channels, all built by the backend:

| Channel | What it is | Code |
|---|---|---|
| **Needs action** (bell, tab 1) | 24 derived kinds. An item exists exactly while its rule holds over live rows; nothing stores it | `be/src/services/attention/` (one provider per kind, listed in `registry.ts`) |
| **Updates** (bell, tab 2) | 9 stored event kinds, one row per recipient, read/unread, deleted after 90 days | `be/src/services/attention/updates.ts`, `session-update-copy.ts`, `session-updates.ts`, `session-assigned.ts` |
| **Staff email** | 7 operational emails plus account mail, each with a studio-wide switch unless locked | `be/src/services/notifications/switches.ts`, copy in `be/src/db/seed/email-copy.ts` |

Sidebar badges are a fourth, quieter surface: PT requests, Corporate requests, Leave, Check-in, ClassPass and PayNow carry a count read from the same summary (`by_group`). New ClassPass bookings count on the ClassPass badge only and never in the bell (`classpass-unconfirmed.ts`), which is the one place the code already treats something as too routine for the bell.

### The panel

`fe-portal/src/components/attention/attention-bell.tsx`, `attention-panel.tsx`, `attention-provider.tsx`, `fe-portal/src/lib/attention.ts`.

- **Bell and bubble.** In the top bar of both the admin and instructor shells. A red bubble shows `total` = open Needs-action items + unread Updates, hidden at 0, "99+" past 99, and an amber "!" when the first read fails. Aggregated lines count once.
- **Polling.** `GET /portal/attention/summary` on mount, every 60 s while the tab is visible, on focus, on every route change and on workspace switch. No push. The bubble counts every location; sidebar badges follow the active location.
- **Opening.** Only from the bell. A popover 26 rem wide under the bell from `lg`, a full-screen sheet below it. Escape, a press outside, or the close button shut it. It reads `GET /portal/attention` (5 rows per group) on open and again whenever the bubble's number changes while it is open.
- **Needs action tab** ("Needs action (12)"). Groups in fixed order: Studio account (pinned first when present), Classes & sessions, Requests, ClassPass, Payments & refunds, People & email. Each group has an uppercase label and its count, then up to 5 rows sorted **oldest first** across all its kinds, then "See all N" links per page. A row is a bold title, a muted detail line, a location chip when the studio has more than one location, and a relative age ("about 3 hours ago"). The whole row is a link that switches workspace to the item's location. Three kinds show **Dismiss**, which asks "Dismiss for every admin?" with Keep / Yes, dismiss. Empty state: "Nothing needs your attention".
- **Updates tab** ("Updates (3 new)"). Newest first, 20 per page with "Show older". Unread rows are bold with a dot. Opening one marks it read and follows its link. "Mark all as read" appears while any are unread. Empty state: "No updates yet".

### Needs action: the 24 kinds

"Admin" means every active admin of the studio sees the same item; an item resolves for everyone at once. Frequencies are estimates for a studio of about 100 members, 10 staff (2 admins, 8 instructors) and 30 classes a week, and say how many rows are typically **open at once**, which is what the bubble shows.

| Kind | Who | Rule (when it shows) | Title as rendered | Detail as rendered | Link | Dismiss | Open at once |
|---|---|---|---|---|---|---|---|
| `pt_request_pending` | Admin; instructor with Take PT bookings (own and unbound) | PT request pending | "Mia Tan asked for a 1-on-1 Hatha session" | "Asked 3 h ago · expires Tue 28 Oct, 7:00 pm" (or partner needs an account) | PT requests, row opened | no | 1–5 |
| `corporate_request_pending` | Admin | Corporate package bought, session not scheduled | "Mia Tan bought Team Wellness 4: schedule the session" | "Bought 2 d ago" | Corporate requests | no | 0–2 |
| `corporate_session_unmarked` | Admin | Corporate session ended, not marked attended | "Mark Team Wellness 4 for Mia Tan as attended" | "The session was on Tue 28 Oct, 7:00 pm" | Corporate requests | no | 0–2 |
| `corporate_refunded_still_scheduled` | Admin | Purchase refunded, session still booked | "Mia Tan's Team Wellness 4 was refunded, but its session on Tue 28 Oct is still booked" | "Cancel the session" | Corporate requests | no | rare |
| `leave_request_pending` | Admin (not their own unless sole admin) | Leave pending | "Jo Lim asked for annual leave, 18 Aug to 20 Aug" | "3 days · starts in 12 days · clashes with Sam's leave" | Leave | no | 0–3 |
| `check_in_unfinished` | Admin (all); instructor (own) | Session ended over 1 h ago, under 30 days ago, with any roster row neither checked in nor no-show | "Finish check-in for Vinyasa on Tue 28 Oct" | "2 of 14 people not marked · 7:00 pm · Main studio" | Check-in desk on that session | no | **5–60**: one per session, any unmarked no-show keeps it open |
| `waitlist_seat_free` | Admin (all); instructor (own classes) | Inside the cancellation window, online seat free, someone waiting | "Vinyasa on Tue 28 Oct, 7:00 pm has 1 free seat and 3 people waiting" | "The waitlist doesn't fill seats this close to class. Add someone from the waitlist" | Class page | no | 0–3, time-critical |
| `series_ending` | Admin | Series' last date within 14 days, not ended | "The Vinyasa series on Tuesdays at 7:00 pm runs out after Tue 28 Oct" | "Extend it to keep classes on the timetable" | Last class of the series | no | 0, then **up to one per series at once** (a timetable created on one day ends on one day) |
| `series_ended_class_kept` | Admin | Series ended, a later class still has bookings | "Vinyasa on Tue 28 Oct, 7:00 pm is after the end of its series but still has 3 bookings" | "Cancel it, or dismiss to keep it" | Class page | yes | rare |
| `classpass_review` | Admin | ClassPass email the import couldn't place (8 reasons) | e.g. "No class matches Mia Tan's ClassPass booking for Tue 28 Oct, 7:00 pm"; "ClassPass location "X" isn't linked to one of your locations" | "Received 3 h ago · book, map or dismiss it" | ClassPass page, row opened | no (dismissed on the page) | 0–5; an unmapped location makes one per email |
| `classpass_overbooked` | Admin | Upcoming class with ClassPass bookings in an overbook seat | "Vinyasa on Tue 28 Oct, 7:00 pm is over capacity: ClassPass booked 1 more person than it has seats" | "Expect 21 people" | Class page | no | rare |
| `instructor_pay_missing` | Admin | Any completed session since the 1st of last month with no pay rate (one line) | "12 completed sessions have no instructor pay" | "Since 1 Nov. Set pay so Finance is right" | Finance, Needs pay | no | **permanent** for a studio that doesn't run payroll here |
| `paynow_pending` | Admin | Member says they paid by PayNow, not confirmed | "Mia Tan paid S$120.00 by PayNow for 10-class pack: confirm it arrived" | "Sent 2 h ago" | PayNow, row opened | no | 0–5 |
| `part_payment_silent` | Admin | Part-paid, no payment in 14 days | "Mia Tan has paid S$40 of S$120 for Teacher Training and stopped paying" | "Last payment Mon 3 Nov, 2:14 pm. Refund it, or dismiss to keep waiting" | Purchases | yes | rare |
| `refund_incomplete` | Admin | Multi-payment refund stopped part-way | "The refund of Mia Tan's 10-class pack stopped part-way: 1 of 3 payments returned" | "Press Refund again to return the rest" | Customer, purchase | no | rare |
| `refund_unconfirmed` | Admin | Stripe hasn't confirmed a refund after a day | "Stripe hasn't confirmed Mia Tan's S$120 refund after a day" | "Check it in Stripe; refund again if it didn't go through" | Customer, purchase | no | rare |
| `workshop_cancelled_unrefunded` | Admin | Paid place in a cancelled workshop not refunded | "Mia Tan paid S$80 for Sunday Intensive, which was cancelled, and hasn't been refunded" | "Refund it from their page, or dismiss to keep the payment" | Customer, purchase | yes | **one per paid place** when a workshop is cancelled |
| `staff_invitation_expired` | Admin | Staff invitation past expiry | "Jo Lim's invitation to join as instructor expired" | "Expired Mon 3 Nov. Resend or revoke it" | Staff | no | rare, persistent |
| `staff_email_change_expired` | Admin | Sign-in email change link lapsed | "Jo Lim's email change to jo@new.example was never confirmed" | "The link expired Mon 3 Nov. Resend or cancel it" | Staff | no | rare, persistent |
| `staff_without_email` | Admin | Active staff on a placeholder address | "Jo Lim has no email address, so they can't sign in" | "Add one from Staff" | Staff | no | persistent |
| `members_without_email` | Admin | Any member on a placeholder address (one line) | "41 members have no email address" | "They can't sign in or get receipts" | Customers, filtered | no | **permanent** after a migration |
| `email_bouncing` | Admin | Person's latest mail outcome in 30 days bounced, complained or suppressed | "Emails to Mia Tan aren't being delivered" | "mia@example.com bounced on Mon 3 Nov. Check the address with them" | Customer or Staff | no | 1–5, each for up to 30 days |
| `studio_term_ending` | Admin | Studio's term ends within 14 days | "Your studio's term with ReserveToday ends on 25 Jun 2031" | "After that, members and staff can't use the apps. Contact ReserveToday to renew" | none | no | 14 days a term |
| `payments_not_configured` | Admin | Studio has no Stripe account connected | "Online payments aren't set up" | "Members can't buy or be refunded until ReserveToday connects your Stripe account" | none | no | **permanent** for a PayNow-only studio (ADR 0016) |

Two defects surfaced while reading the rules:

- **An instructor sees free-seat rows they can't act on.** `waitlist_seat_free.appliesTo` admits every instructor, but adding from the waitlist needs the Manage rosters permission (`routes/portal/instructor/schedule.ts`: `/classes/:id/waitlist/*` is behind `requirePermission('manage_rosters')`).
- **Oldest-first starves the urgent.** `attentionPanel` (`index.ts`) merges a group's kinds, sorts by `occurredAt` ascending and keeps 5. In Classes & sessions, check-in rows date from when the session ended (up to 30 days back) and `series_ending` dates from 14 days before the last class, so a `waitlist_seat_free` row (dated when the waitlist closed, hours ago) sorts last and is cut. Its `seeAllHref` is null, so no "See all" link leads to it either.

The timestamps also mislead: `instructor_pay_missing` is dated `now`, so it always reads "less than a minute ago"; `series_ending` reads "14 days ago" on the day it first appears; `classpass_overbooked` is dated at the class start and reads "in 3 days".

### Updates: the 9 kinds

| Kind | Who | When written | Title as rendered | Detail | Link | Typical volume |
|---|---|---|---|---|---|---|
| `session_assigned` | Instructor added by someone else | Class, PT, workshop or corporate session created or assigned; one per series | "Sam Lee scheduled you to teach Vinyasa every Tuesday at 7:00 pm from Tue 28 Oct as a supporting instructor" | none | Session or schedule | Bursts at timetable setup (one per series per instructor), then 1–5 a week for cover |
| `session_changed` | Instructors on the session, not the actor | Moved, room/location/end changed, handed over, removed, main instructor changed | "Sam Lee moved Vinyasa from Tue 28 Oct, 7:00 pm to Wed 29 Oct, 7:00 pm"; "Sam Lee changed the room, location or end time of Vinyasa on Tue 28 Oct, 7:00 pm" | none | Session or day | 1–5 a week |
| `session_cancelled_by_admin` | Instructors on it | Admin cancelled a class, workshop or PT session | "Sam Lee cancelled Vinyasa on Tue 28 Oct, 7:00 pm, which you were teaching" | none | Session | a few a month |
| `pt_session_cancelled_by_member` | The PT session's instructor | Member cancelled or left | "Mia Tan cancelled their private session with you on Tue 28 Oct, 7:00 pm" | none | PT session | a few a month |
| `class_cancelled_by_instructor` | Every admin | Instructor cancelled their own class | "Jo Lim cancelled Vinyasa on Tue 28 Oct, 7:00 pm" | "“Unwell” · 4 bookings refunded" | Class | a few a month |
| `pt_session_cancelled_by_instructor` | Every admin but the instructor | Instructor cancelled a PT session | "Jo Lim cancelled the private session with Mia Tan on Tue 28 Oct, 7:00 pm" | none | PT session | rare |
| `leave_decided` | The applicant | Leave approved, declined or revoked | "Your annual leave, 18 Aug 2026 – 20 Aug 2026, was approved" (stray comma after the range) | Decline: "“reason” · Sam Lee" | My leave / Leave | 1–3 a month |
| `staff_joined` | Every admin but the joiner | Invitation accepted | "Jo Lim joined as instructor" | none | Staff | rare |
| `permissions_changed` | The instructor | Admin switched a permission | "Sam Lee changed what you can do: you can now take PT bookings and no longer manage rosters" | none | Profile | rare |

### Staff email

| Slug | To | Subject | Body in brief | Duplicates in-app |
|---|---|---|---|---|
| `checkin_nag` | The instructor **and every admin** | "Check-in is still open for Vinyasa" | Two paragraphs: which session, who taught, how many unmarked; "Attendance drives credits and payroll, so it needs to be right. It takes a moment…" | `check_in_unfinished` (from 1 h after the session; the email goes at 24 h). With 2 admins that is 3 emails per unfinished session |
| `instructor_cancel_class` | Every admin | "Jo Lim cancelled Vinyasa" | Who, what, reason, how many refunded | `class_cancelled_by_instructor` Update |
| `leave_request_submitted` | Every admin | "Jo Lim requested annual leave — 18 Aug – 20 Aug" | Days, dates, cap warning, reason; "Approve or reject" | `leave_request_pending` item |
| `leave_approved` / `leave_rejected` / `leave_revoked` | The applicant | "Your leave on … is approved" etc. | Two to three sentences | `leave_decided` Update |
| `classpass_overbooked` | (every admin) | "A ClassPass booking overbooked Vinyasa" | Two paragraphs | `classpass_overbooked` item. **No sender calls this slug**: it is in the catalogue and the Emails page, but nothing sends it |
| Account mail: `staff_two_factor_code`, `staff_password_reset`, `admin_invite`, `instructor_invite`, `staff_email_change_link`, `staff_email_changed_notice` | The person | | Transactional, locked | none |

Every staff email switch is per studio, not per person: an admin cannot stop their own copies without stopping everyone's.

### What a typical admin's bell holds

Putting the frequencies together for the 2-admin studio above, with average check-in discipline (instructors tick people in but rarely mark no-shows):

- **Standing, never clears:** members without email, instructor pay missing, payments not set up (if PayNow-only). 2–3 rows.
- **Check-in backlog:** 30 classes a week, any unmarked no-show keeps a session open for 30 days. 20–60 rows, shown 5 at a time.
- **Real work:** 1–5 PT requests, 0–5 PayNow payments, 0–3 leave requests, 0–5 ClassPass reviews, 0–3 free seats.
- **Updates:** a few cancellations and joins a week, all in the same red number.

So the bubble sits somewhere between 25 and 75 and the panel's first screen is mostly check-in rows and standing conditions. That is the "too many" complaint.

## Best practice

From first-party design systems, product documentation and Nielsen Norman Group research, read in December 2026. Material Design's own badge and notification pages render client-side and could not be read; Google's Android and Flutter documentation stand in for them. Short quotes are as fetched; most points are paraphrased.

### What earns a place in the bell

- **Three kinds of message, three treatments.** NN/g separates *indicators* (contextual, passive, need no action), *notifications* (system events not caused by the user's own action) and *validations*. For an indicator it asks whether the information "would be missed if it weren't provided". Action-required notifications are urgent and may be intrusive; passive ones should be less so. (https://www.nngroup.com/articles/indicators-validations-notifications/)
- **Only what matters, only what helps the recipient.** NN/g: notifications are for critical and urgent content that directly benefits the user. (https://www.nngroup.com/articles/transactional-notifications/) Carbon: "Only send notifications where necessary." (https://carbondesignsystem.com/patterns/notification-pattern/)
- **Inside the app, a state change is shown in place.** Apple: when people are already in the app, show a change discoverably but not distractingly, by incrementing a badge or inserting the new data into the current view. Mail just adds the message to the list. (https://developer.apple.com/design/human-interface-guidelines/notifications)
- **Something about the page you're on belongs on that page.** GOV.UK reserves the notification banner for something that affects the user in particular and is not about the task on the page; task information goes in the page content. (https://design-system.service.gov.uk/components/notification-banner/)

*For us:* the setup conditions (`payments_not_configured`, `members_without_email`, `staff_without_email`, `staff_email_change_expired`, `instructor_pay_missing`) are indicators. They belong on Settings, Customers, Staff and Finance, which already show them, not in the bell.

### Every notification leads somewhere

- **Each one needs a next step.** Carbon: "Always give users next steps when action is needed", with one action of two words or fewer, and a notification centre where past items can be revisited and acted on. (https://carbondesignsystem.com/patterns/notification-pattern/, https://carbondesignsystem.com/components/notification/usage/) Shopify: "Always tell merchants what happened and offer a path forward." (https://shopify.dev/docs/apps/design/user-experience/alerts)
- **What happened, what to do, by when.** NN/g: a good alert answers those three; "Person detected at front door" beats "Motion detected". (https://www.nngroup.com/articles/smart-home-notifications/)
- **Tapping opens the right place.** Android: every notification should open an appropriate screen when tapped. (https://developer.android.com/develop/ui/compose/notifications) Apple: avoid an action that merely opens the app. (Apple, above)

*For us:* every kept row links to the exact record, opened, which is already true. The instruction in the detail line ("Press Refund again…", "Add one from Staff") repeats the link and can go.

### Relevance to the recipient

- **Say why someone got it, and let them filter by why.** GitHub labels each notification with a reason (assigned, review requested, mentioned, state change and others) and lets the inbox filter on it. Participating (you are assigned, asked or mentioned) is on by default; watching everything is opt-in. (https://docs.github.com/en/subscriptions-and-notifications/concepts/about-notifications, https://docs.github.com/en/subscriptions-and-notifications/reference/inbox-filters, https://docs.github.com/en/subscriptions-and-notifications/get-started/configuring-notifications)
- **Work blocking others first.** GitHub's triage tutorial orders the inbox by "Who am I blocking?": review requests, then direct mentions, then team mentions, then CI. (https://docs.github.com/en/subscriptions-and-notifications/tutorials/customizing-a-workflow-for-triaging-your-notifications) Linear's Inbox splits notifications needing attention from other updates. (https://linear.app/docs/inbox)
- **Irrelevant content** is NN/g's push mistake #4. (https://www.nngroup.com/articles/push-notification/)

*For us:* a member waiting on staff (PayNow, a PT request, a free seat with people waiting) is "someone I'm blocking" and leads. An instructor without Manage rosters should not get free-seat rows.

### Batching and grouping

- **Update, don't repeat; summarise a burst.** Android: update an existing notification rather than issuing a new one, and group several under a summary. The system groups four or more by itself. (https://developer.android.com/develop/ui/compose/notifications) NN/g's push mistake #3 is bursts: send fewer, more meaningful notifications, and fold more than five into one. (https://www.nngroup.com/articles/push-notification/)
- **Group by source or urgency.** Carbon: panel items in chronological order, grouped by source or urgency. (https://carbondesignsystem.com/patterns/notification-pattern/)
- **Digests are the recipient's choice.** Apple lets people take a summary at times they choose (https://developer.apple.com/design/human-interface-guidelines/managing-notifications); Slack bundles away-from-desk email every 15 minutes or hour (https://slack.com/help/articles/360025446073-Guide-to-mobile-notifications).
- **Combine related messages; show only the highest priority if they don't combine.** (GOV.UK banner, above)

*For us:* check-in, series ending, workshop refunds and member bounces each fold to one line, as `instructor_pay_missing` and `members_without_email` already do. Assignment bursts fold on read.

### Priority

- **A visible hierarchy, used consistently.** NN/g: "If all alerts look the same, users will struggle to prioritize them." (https://www.nngroup.com/articles/smart-home-notifications/) Carbon has four statuses (informational, success, warning, error) and reserves high contrast for urgent messages. (https://carbondesignsystem.com/patterns/notification-pattern/)
- **Urgency means now.** Apple's Time Sensitive level is for events happening now or within an hour, and people shouldn't feel a high urgency level interrupt them with low-priority information. (https://developer.apple.com/design/human-interface-guidelines/managing-notifications) Shopify: make critical banners red, and use them sparingly. (https://shopify.dev/docs/apps/design/user-experience/alerts)

*For us:* a **Today** section for deadlines within 24 hours, and a red bubble only for work. News gets a quieter dot.

### Read, unread and done

- **Done is not read.** GitHub's inbox has a read/unread toggle and a separate **Done**, which "removes the notification from your inbox" (kept 3 months, findable with `is:done`), plus **Saved** for later. (https://docs.github.com/en/subscriptions-and-notifications/how-tos/viewing-and-triaging-notifications/managing-notifications-from-your-inbox) Linear offers read/unread, delete and snooze. (https://linear.app/docs/inbox) Slack's Activity view has read state plus a Cleared filter. (https://slack.com/help/articles/19693583638803-Get-your-work-done-from-the-Activity-view)

*For us:* our split already matches this. A derived item is "done" when the situation is resolved, so it needs no read state; an Update is read once. Dismissal is the one manual Done, and only for kinds where doing nothing is a legitimate answer.

### Badge

- **Count what is unread or needs action, and clear it on engagement.** Apple: "Use a badge only to show people how many unread notifications they have", and update it as soon as people open them. (https://developer.apple.com/design/human-interface-guidelines/notifications) NN/g: a badge is a dot for "something new" or a number for an item count, and clears when the user views the item. (https://www.nngroup.com/articles/ui-elements-glossary/, https://www.nngroup.com/articles/indicators-validations-notifications/)
- **Dot versus number; cap the number.** Google's Material badge shows a count up to a maximum and then "max+" (999+ by default), and hides at zero. (https://api.flutter.dev/flutter/material/Badge/Badge.count.html, https://developer.android.com/develop/ui/compose/components/badges)

*For us:* a number for work, a dot for unread news. Standing conditions that never clear must not be in the number, or it never reaches zero and stops meaning anything.

### Copy

- **Short title, most important fact first, no repetition.** Carbon: the title is short and carries the most important piece of information, has no closing period, and the body does not repeat or paraphrase it. (https://carbondesignsystem.com/components/notification/usage/) NN/g: put the key information first. (https://www.nngroup.com/articles/transactional-notifications/) Shopify: toasts three words or fewer, no jargon. (https://shopify.dev/docs/apps/design/user-experience/alerts)
- **Frequent messages are the plainest.** Atlassian: messages that appear more often should be more concise and less delightful. (https://atlassian.design/foundations/content/designing-messages/empty-state) No exclamation marks; sentence case everywhere. (https://atlassian.design/foundations/content/language-and-grammar)
- **Plain English.** GOV.UK: sentence case; check any sentence over 25 words; active voice. (https://guidance.publishing.service.gov.uk/writing-to-gov-uk-standards/style-guides/a-to-z-style-guide/) "Avoid using headings for single-line notifications that do not need them." (GOV.UK banner, above)
- **Relative time, then a date.** Atlassian: "just now", "x minutes ago", "x hours ago", "yesterday", "x days ago", and a date after 7 days, with the exact time in a tooltip. (https://atlassian.design/foundations/content/date-time) Carbon: show timestamps on all of a kind of notification or on none. (https://carbondesignsystem.com/components/notification/usage/)

*For us:* our titles fail on length (10 to 25 words), on order (the instruction or the actor often comes before the object) and on repetition (the detail restates the age or the action).

### Duplicates and expiry

- **One notification per thing.** Apple: avoid multiple notifications for the same thing, even if someone hasn't responded, or people turn them all off. (https://developer.apple.com/design/human-interface-guidelines/notifications) Carbon: don't resend a notification users haven't acted on. (https://carbondesignsystem.com/patterns/notification-pattern/)
- **Expire when resolved.** NN/g: alerts should expire automatically once the issue is resolved or acknowledged, and ongoing conditions need thresholds so they don't alert continuously. (https://www.nngroup.com/articles/smart-home-notifications/)

*For us:* derived items already expire on resolution, which is the hard part and is right. The duplication is across channels: the check-in reminder by email to every admin on top of the bell.

### Email and in-app

- **Pick a channel per kind and let people opt out per channel.** NN/g: email for long detail, push for non-urgent, SMS for crucial and time-sensitive, and let users opt out of a channel. (https://www.nngroup.com/articles/transactional-notifications/) GitHub routes each kind to web, email or both, per user. (https://docs.github.com/en/subscriptions-and-notifications/get-started/configuring-notifications) Slack emails only when you are inactive. (https://slack.com/help/articles/360025446073-Guide-to-mobile-notifications) Linear's other channels link back to the Inbox item. (https://linear.app/docs/inbox)

*For us:* email the person who must act when they may be away from the portal (instructor check-in, leave decisions to the applicant, leave requests to admins). Don't copy everyone else.

### Preferences

- **Recipients control their notifications, by type, in the app.** Apple: let people manage notification settings in the app. (https://developer.apple.com/design/human-interface-guidelines/managing-notifications) Android channels let people turn off one type without losing the rest. (https://developer.android.com/develop/ui/compose/notifications) Carbon: give users control over notification preferences. (https://carbondesignsystem.com/patterns/notification-pattern/)
- **Defaults matter most.** NN/g: users rarely change settings, so ship good defaults, and hard-to-disable notifications are push mistake #5. (https://www.nngroup.com/articles/push-notification/)

*For us:* our email switches are per studio, so one admin cannot opt out of their own copies. Good defaults (this document) come first; per-person preferences are an open question.

### Alert fatigue

- NN/g: too many irrelevant alerts cause a "cry wolf" effect where critical alerts are missed; the fix is to filter for significance. (https://www.nngroup.com/articles/smart-home-notifications/)
- GOV.UK on its own banner: people often miss them, and using them too often makes it worse. (https://design-system.service.gov.uk/components/notification-banner/)
- Carbon: frequent interruptions reduce productivity and cause alert fatigue. (https://carbondesignsystem.com/patterns/notification-pattern/)

The owner's complaint is this effect: a bubble of 40 with mostly check-in and setup rows teaches staff to ignore the one PayNow payment a member is waiting on.

## Recommendation

### The rules we adopt

1. **The bell is for work and for news about your own schedule. Nothing else.** A standing condition of the studio's setup is shown where that setup lives (the page, a banner, a checklist), not in the bell.
2. **One situation, one row.** A backlog of the same kind collapses to one line with a count that links to the page that lists it.
3. **Title: the object and the change, six words or fewer, no instruction.** The row's link is the action. Detail: the one fact needed to decide (when, how much, who), on one line. No "Press…", "Check…", "so Finance is right".
4. **Order by urgency.** A row with a deadline sorts by deadline; a queue sorts oldest first; time-critical rows go above everything.
5. **The red bubble counts work only.** Unread Updates show as a dot on the bell and a count on their tab, not in the red number.
6. **One channel per situation.** If the bell already holds it, email only the person who has to act, and only when they may not be in the portal (instructors, leave decisions).
7. **The age is shown once**, in the row's meta line, and only when it means something.

### Every current notification

**Needs action**

| Kind | Verdict | Why | Proposed title | Proposed detail | Action |
|---|---|---|---|---|---|
| `pt_request_pending` | Rewrite | Core work; title too long, age printed twice | "PT request: Mia Tan" | "1-on-1 Hatha · expires Tue 28 Oct" | PT requests, row opened |
| `corporate_request_pending` | Rewrite | Work; title carries the instruction | "Corporate session to schedule" | "Mia Tan · Team Wellness 4" | Corporate requests |
| `corporate_session_unmarked` | Rewrite | Work | "Corporate attendance to mark" | "Mia Tan · Tue 28 Oct" | Corporate requests |
| `corporate_refunded_still_scheduled` | Rewrite | Work, rare; 18-word title | "Refunded session still booked" | "Mia Tan · Team Wellness 4 · Tue 28 Oct" | Corporate requests |
| `leave_request_pending` | Rewrite | Core work | "Leave request: Jo Lim" | "Annual · 18–20 Aug · clashes with Sam" (timing only when it starts within 7 days) | Leave, row opened |
| `check_in_unfinished` | **Merge** | The largest source of noise: one row per session for 30 days. Instructors: one line for their own; admins: one line for the studio | Instructor: "3 classes need check-in"; admin: "12 sessions need check-in" (one session: "Check-in open: Vinyasa") | "Oldest Tue 28 Oct" | Check-in desk, filtered to unfinished |
| `waitlist_seat_free` | Rewrite, fix audience | The most time-critical kind; must sort first; instructors without Manage rosters can't act | "Free seat, 3 waiting" | "Vinyasa · today 7:00 pm" | Class page, waitlist |
| `series_ending` | **Merge** | A timetable made in one day ends in one day: one line, not one per series | "4 class series end soon" (one: "Series ends: Vinyasa Tue") | "First on 28 Oct" | Schedule, series list |
| `series_ended_class_kept` | Rewrite | Rare decision with a legitimate "do nothing" | "Booked class after series end" | "Vinyasa · Tue 28 Oct · 3 booked" | Class page; dismiss labelled **Keep class** |
| `classpass_review` | Rewrite; merge `unmapped_location` per location | Work; per-reason titles are sentences | "ClassPass: no matching class" / "ClassPass: several classes match" / "ClassPass: location not linked" / "ClassPass: email unreadable" … | "Mia Tan · Tue 28 Oct, 7:00 pm" (unmapped: "“Studio – Annex” · 4 bookings") | ClassPass, row opened |
| `classpass_overbooked` | Rewrite | Time-critical, rare | "Vinyasa overbooked by 1" | "Tue 28 Oct, 7:00 pm · expect 21" | Class page |
| `instructor_pay_missing` | **Cut** | A standing backlog, permanent for studios that don't pay instructors here. Finance already has Needs pay | — | — | Finance keeps its Needs pay filter and banner |
| `paynow_pending` | Rewrite | A member is waiting on staff: highest-value work | "PayNow to confirm: Mia Tan" | "S$120 · 10-class pack" | PayNow, row opened |
| `part_payment_silent` | Rewrite | Rare decision | "Mia Tan stopped paying" | "S$40 of S$120 · Teacher Training" | Purchases; dismiss labelled **Keep waiting** |
| `refund_incomplete` | Rewrite | Money stuck, rare | "Refund stopped part-way" | "Mia Tan · 1 of 3 payments back" | Customer, purchase |
| `refund_unconfirmed` | Rewrite | Money unconfirmed, rare | "Refund not confirmed by Stripe" | "Mia Tan · S$120 · 1 day" | Customer, purchase |
| `workshop_cancelled_unrefunded` | **Merge** per workshop | One cancellation makes one row per paid place | "Refunds owed: Sunday Intensive" | "6 places · S$480" | Workshop's attendee list (refund or keep per place there) |
| `staff_invitation_expired` | Rewrite | Rare, actionable | "Invitation expired: Jo Lim" | "Instructor · 3 Nov" | Staff, invitation |
| `staff_email_change_expired` | **Cut** | An admin started it; the staff dialog already shows "Link expired" | — | — | Staff page status (exists) |
| `staff_without_email` | **Cut** | Standing condition, usually deliberate (staff who don't use the portal) | — | — | Staff page status |
| `members_without_email` | **Cut** | Standing backlog, permanent after a migration | — | — | Customers "No email" filter (exists) |
| `email_bouncing` | **Merge**, staff kept separate | Per-member rows linger 30 days and can't be dismissed. A staff member's bounce stops their sign-in codes, so it stays a row of its own | Members: "3 member emails bouncing"; staff: "Jo Lim's email is bouncing" | Members: "Latest mia@example.com"; staff: "jo@example.com · 3 Nov" | Customers filtered to bouncing (new filter); Staff |
| `studio_term_ending` | Rewrite, keep pinned | Rare and serious; only ReserveToday can act | "Studio plan ends 25 Jun" | "Contact ReserveToday to renew" | none |
| `payments_not_configured` | **Cut** | A PayNow-only studio is a supported setup (ADR 0016), so this is permanent noise for it | — | — | Settings › Payments status, and the studio's setup checklist |

**Updates**

| Kind | Verdict | Why | Proposed title | Proposed detail |
|---|---|---|---|---|
| `session_assigned` | Rewrite, batch | News about your own schedule. A burst from one admin (timetable setup) collapses to one row | "New class: Vinyasa" / series: "New weekly class: Vinyasa" / burst: "6 classes added to your schedule" | "Tue 28 Oct, 7:00 pm · Sam Lee" / "Tuesdays 7:00 pm from 28 Oct" / "By Sam Lee" ("supporting" appended when so) |
| `session_changed` | Rewrite | News about your own schedule | moved: "Class moved: Vinyasa"; changed: "Class details changed: Vinyasa"; handed over or removed: "Removed from Vinyasa"; instructor changed: "New lead: Vinyasa" | "Now Wed 29 Oct, 7:00 pm (was Tue)" / "Tue 28 Oct · room, location or end time" / "Tue 28 Oct · now Jo Lim" / "Jo Lim · Tue 28 Oct" |
| `session_cancelled_by_admin` | Rewrite | News about your own schedule | "Class cancelled: Vinyasa" (PT: "PT session cancelled") | "Tue 28 Oct, 7:00 pm · Sam Lee" |
| `pt_session_cancelled_by_member` | Rewrite | News about your own schedule | "PT session cancelled" | "Mia Tan · Tue 28 Oct, 7:00 pm" |
| `class_cancelled_by_instructor` | Rewrite | Admins may need cover or to follow up | "Class cancelled: Vinyasa" | "Jo Lim · Tue 28 Oct · 4 refunded · “Unwell”" |
| `pt_session_cancelled_by_instructor` | Rewrite | Same | "PT session cancelled" | "Jo Lim with Mia Tan · Tue 28 Oct" |
| `leave_decided` | Rewrite | News about your own leave | "Leave approved: 18–20 Aug" / "Leave declined: 18–20 Aug" / "Leave cancelled: 18–20 Aug" | Declined: "“reason” · Sam Lee"; cancelled: "By Sam Lee" |
| `staff_joined` | **Cut** | Low value: the admin who invited them sees it on Staff; no one needs to act | — | — |
| `permissions_changed` | Rewrite | Changes what the instructor can do | "Your permissions changed" | "Can now take PT bookings · can't manage rosters" |

**Email**

| Slug | Verdict | Change |
|---|---|---|
| `checkin_nag` | Rewrite | Send to the instructor only; stop copying every admin (the admin's bell and Check-in badge already hold it). Shorten to one sentence and the button |
| `instructor_cancel_class` | Keep, switch off by default | Admins are told in the bell; leave the switch for studios that want email |
| `leave_request_submitted` | Keep | A decision with a deadline; admins may not be in the portal. Shorten the subject to "Leave request: Jo Lim, 18–20 Aug" |
| `leave_approved` / `leave_rejected` / `leave_revoked` | Keep | Instructors plan off-portal. Drop "Hi {{name}}," and the closing advice lines |
| `classpass_overbooked` | **Cut** | No sender exists; remove the slug from `STUDIO_EMAILS`, `send.ts`, `variables.ts` and the seed so the Emails page stops listing an email that never goes |
| Account mail | Keep | Transactional |

**Net:** Needs action goes from 24 kinds to 17, and the four kinds that made many rows each (check-in, series, workshop refunds, member bounces) make one. Updates go from 9 kinds to 8, with assignment bursts collapsed. Staff email loses one dead slug and the admin copies of the check-in reminder.

### The panel after the change

- **Tabs.** Keep the two: **To do** (renamed from "Needs action": shorter, and it says what the list is) and **Updates**.
- **Order.** A **Today** section on top holds anything with a deadline in the next 24 hours (free seats, overbooked classes, PT requests about to expire, leave starting tomorrow), soonest first. Below it, the existing area groups, each sorted by deadline then oldest first. Every kind with open items gets at least one row in its group before any kind gets a second, so no kind is starved.
- **Row.** Title (semibold, one line, ≤ 6 words plus a name), detail (muted, one line, truncated with the full text in `title`), meta line with the location chip (multi-location studios) and one time: a deadline when there is one ("starts in 3 h", "expires Tue"), otherwise the age for queues ("3 h ago", a date after 7 days, the exact time on hover). Aggregated lines and studio-account rows carry no time, and the rule is per kind, so every row of a kind looks alike.
- **Badge.** The red number is the number of To do rows (aggregated lines count once). Unread Updates alone show a small dot with no number. "99+" stays. Screen-reader label: "Notifications, 4 to do, 2 new updates".
- **Actions.** The row is the link. Dismiss is labelled by what it means (**Keep class**, **Keep waiting**), happens at once, and offers **Undo** in a toast for a few seconds instead of the inline "Dismiss for every admin?" confirm. That needs ADR 0015's "it is not undone" relaxed to "undoable for a few seconds"; the ClassPass page already lets a dismissal be undone.
- **Empty states.** To do: "You're all caught up." Updates: "No updates."
- **Updates.** Same read-on-open and "Mark all as read". Collapse a burst of the same kind from the same actor within 10 minutes into one row on read. Keep 90-day retention.
- **Passive status moves to its page.** Finance's Needs pay filter (exists), Customers' No email filter (exists) and a new Bouncing filter, the Staff page's Unverified / Link expired / No email markers (exist), and a Payments status on Settings for the studio without Stripe.

### Where the change goes

| Change | Files |
|---|---|
| Cut kinds | `be/src/services/attention/registry.ts`, `types.ts` (`AttentionKind`), delete the providers' exports from `instructor-pay-missing.ts`, `staff-logins.ts` (two), `email-delivery.ts` (`membersWithoutEmail`), `studio-account.ts` (`paymentsNotConfigured`) |
| Copy | each provider's `title` / `detail` in `be/src/services/attention/*.ts`; Updates in `updates.ts` (`compose`) and `session-update-copy.ts`; `format.ts` for a short range ("18–20 Aug") and deadline phrasing |
| Aggregation | `check-in-unfinished.ts`, `series-follow-ups.ts` (`seriesEnding`), `refunds.ts` (`workshopCancelledUnrefunded`), `email-delivery.ts` (`emailBouncing` members), `classpass-review.ts` (unmapped location): `count` returns 1 per line, `list` one row, as `instructorPayMissing` and `membersWithoutEmail` already do |
| Audience fix | `waitlist-seat-free.ts`: `appliesTo` requires `manage_rosters` for instructors |
| Ordering, Today section, fair share | `be/src/services/attention/index.ts` (`attentionPanel`, `byOldestThenSoonest`); `ATTENTION_GROUPS` in `types.ts` |
| Badge counts work only | `attentionSummary` in `index.ts` (keep `unread_updates` separate); `fe-portal/src/lib/attention.ts` (`bubbleText`, `bellLabel`, `needsActionTabLabel`); `attention-bell.tsx` (dot) |
| Panel UI | `fe-portal/src/components/attention/attention-panel.tsx` (tab label, row meta, single timestamp, dismiss with undo, empty states) |
| Update bursts | `listUpdates` in `updates.ts` |
| Email | `be/src/services/bookings/check-in-nag.ts` (drop `emailEveryAdmin`); `be/src/db/seed/email-copy.ts` (shorter bodies and subjects); `be/src/services/notifications/switches.ts`, `send.ts`, `variables.ts` (remove `classpass_overbooked`); a migration only if the seeded rows or switch defaults must change for existing studios |
| Passive status | Customers Bouncing filter (`be/src/services/clients/manage.ts` and its route, fe-portal customers page); Settings payments status |
| Docs | ADR 0015 (badge rule, undoable dismissal), `be/CONTEXT.md` § Staff, `docs/md/admin-restructure.md` (bell section), `docs/md/test-scenarios.md` |

The backend suites `be/src/test/attention*.test.ts` assert today's titles, details and counts. Every copy and count change above is a spec change: the tests change with it, under review, and not to make code pass (root `CLAUDE.md` § Testing). This document is the proposal for that review.

## Open questions

- **Check-in discipline.** Is an unmarked no-show really work? If studios treat "not checked in" as "didn't come", the desk could mark the rest no-show automatically at some point after class, and `check_in_unfinished` would mostly disappear on its own. That is a product decision about credits and payroll, not a notification one.
- **Per-person email preferences.** Staff email switches are per studio. Should an admin be able to mute their own copies of, say, leave requests? GitHub and Apple both put this choice with the recipient.
- **Studio plan ending: bell or banner?** It is account-wide and rare. A banner across the admin portal for its 14 days may suit it better than a bell row.
- **Instructors and the To do tab.** With check-in aggregated and free seats gated on Manage rosters, many instructors will have an empty To do tab most days. Should their bell open on Updates when To do is empty?
