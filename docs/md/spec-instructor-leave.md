# Spec — Instructor leave, and instructor-initiated class cancellation

Two features that only make sense together: instructors can apply for leave, and instructors can cancel their own classes. The second exists because the first hard-blocks a leave request that clashes with an assignment, and without a cancel action the instructor has no way to clear the clash himself.

Status: ready for agent. Source: grilling session 2026-08-10.

> **Partly superseded (2026-08-12).** The flat studio-wide allowance this spec was built
> on is gone. The yearly figure is now **Assigned Days**, per instructor, and leave is
> drawn from a stored per-year **Pool** — Assigned plus **Carried Days** — with unused
> annual days carrying into the next Leave Year. `docs/md/spec-instructor-leave-pools.md`
> and `be/docs/adr/0001-per-instructor-leave-pools-with-carry-over.md` are the authority
> on that half, and `be/CONTEXT.md` is binding on the vocabulary: *allowance*,
> *entitlement* and *balance* are retired words. The affected sections below have been
> corrected and cross-reference rather than restate. Everything else here — the clash
> rule, half days, certificates, instructor-initiated cancellation — is unchanged.
>
> **Further superseded (2026-08-17).** Two more things this spec was built on are gone.
> Leave is no longer two types — a third, **study**, has shipped, deliberately the least
> exceptional of the three (below). And leave is no longer refused purely on the
> requesting instructor's own clashes: a **Leave Cap** and a **Leave Conflict** now refuse a
> request on what the rest of the *studio* is doing at the same instant, regardless of
> whether it clashes with anything the applicant is personally teaching. The medical
> certificate is also renamed **Supporting Document** throughout — `be/CONTEXT.md` is
> binding on both. `docs/md/spec-pre-launch-batch.md` §16–§17 is the authority on the
> detail; what follows is only enough that this document is not misleading read on its
> own.
>
> **Further superseded (2026-09-26, #315).** Leave is no longer instructors only. It
> belongs to a **staff member**: an admin files leave exactly as an instructor does,
> holds the same Assigned Days and Pools, and appears in the same queue, where any admin
> decides any request, their own included. Requests and Pools reference `staff_users`,
> and the Assigned Days live there. **Leave Conflicts and the Leave Cap stay
> instructor-only**, because they protect teaching cover. The self-service routes are
> one mount for both roles, `/api/v1/portal/leave`. `be/docs/adr/0009-leave-belongs-to-a-staff-member.md`
> is the authority. The sections below are corrected where they said otherwise.

> **Further superseded (2026-12-30, owner's decision): medical leave is not refused for
> sessions still held.** Annual and study leave keep the clash rule below. Medical leave is
> filed, and approved, over sessions already in the instructor's name. See "Medical leave
> over sessions still held" for what happens to them.

## Problem Statement

Instructors have no way to tell the studio, inside the system, that they will be away.

An instructor who needs a day off tells an admin over WhatsApp. Nothing records it. The admin who schedules next month's timetable has no idea, assigns that instructor to a class on a day he already said he was away, and the collision surfaces days later — or on the morning itself, when nobody turns up to teach. There is no record of how many days anyone has taken, so "have you used your leave already?" is answered from memory.

The morning-of case is worse. An instructor who wakes up ill has nothing he can do in the portal at all: he cannot mark himself away, and he cannot cancel the class he is about to miss — the entire instructor surface is *view my schedule* and *create a class*. Only an admin can cancel a class, so a sick instructor at 6am is dependent on an admin being awake and reachable.

Meanwhile the system already knows how to answer "is this instructor busy" — it refuses to double-book one — but "on leave" is not one of the ways it understands an instructor can be unavailable.

## Solution

Instructors apply for leave in the portal. Two types, annual and medical, each drawn from that instructor's own **Pool** of days for the Leave Year. An admin approves or rejects. Approved leave is not a note on a calendar — it makes the instructor genuinely unavailable, enforced by the same rule that already stops an instructor being booked into two places at once, so every scheduling screen refuses him for those dates without any screen having to know that leave exists.

The guarantee runs both ways, medical leave aside (see "Medical leave over sessions still held"). Leave cannot be requested for a date the instructor is already assigned to teach — the request is refused and names the events in the way. To clear them he cancels his own classes, which he can now do.

From each person's side:

- **An instructor** sees his Remaining days of each type, applies for leave over a date range or a single half-day, attaches a medical certificate if he has one, withdraws or cancels his own requests, and cancels his own classes when he must.
- **An admin** works a pending-leave queue, approves or rejects with a reason, sees the whole studio's leave on a calendar, and cannot accidentally schedule someone who is away — the instructor is greyed out and labelled, and the save is refused regardless.
- **Any staff member** can see who is away and when, and nothing more: leave type, the stated reason and any medical certificate are admin-only.
- **A member** never sees any of it, and never turns up to a class whose instructor is on approved leave.

No money is involved anywhere. Instructors are paid per class, so a leave day pays nothing; a Pool is permission to be absent, not a right to be paid.

## User Stories

1. As an instructor, I want to apply for leave in the portal, so that my absence is recorded somewhere the studio actually looks.
2. As an instructor, I want to choose between annual and medical leave, so that a sick day is not counted against my holiday.
3. As an instructor, I want to apply for a range of dates in one request, so that a week off is not seven submissions.
4. As an instructor, I want to apply for a half day, morning or afternoon, so that a mid-day appointment does not cost me a whole day.
5. As an instructor, I want to see how many annual and medical days I have left this year, so that I can plan before I ask.
6. As an instructor, I want to be stopped at submission if I am asking for more days than I have left, so that I do not wait for a rejection I could have predicted.
7. As an instructor, I want my pending requests counted against my Remaining, so that I cannot accidentally over-commit by submitting twice.
8. As an instructor, I want to give a reason with my request, so that the admin has the context to decide.
9. As an instructor, I want to attach a medical certificate to a medical leave request, so that I can evidence a sick day.
10. As an instructor, I want the certificate to be optional, so that being ill at 6am does not block me from filing.
11. As an instructor, I want my medical certificate visible only to admins, so that a document about my health is not shown to colleagues.
12. As an instructor, I want to file medical leave for days that have already passed, so that I can record an illness after the fact rather than before it.
13. As an instructor, I want annual leave to have to start in the future, so that the rule about planning ahead is explicit rather than assumed.
14. As an instructor, I want to be told at submission if the dates I want clash with classes I am teaching, so that I do not discover it at approval.
15. As an instructor, I want that refusal to name the clashing classes and their dates, so that I know exactly what to clear.
16. As an instructor, I want to cancel my own class, so that I can clear a clash and take the leave I need.
17. As an instructor, I want to give a reason when I cancel a class, so that the studio understands why rather than just seeing it vanish.
18. As an instructor, I want to be able to cancel a class at short notice, so that the morning I am too ill to teach is not the one case the system refuses.
19. As an instructor, I want cancelling my class to refund the members who booked it, so that nobody loses a credit because I could not teach.
20. As an instructor, I want to withdraw a leave request that is still pending, so that a change of plan does not need an admin.
21. As an instructor, I want to cancel leave that was already approved but has not started, so that returning early is possible.
22. As an instructor, I want cancelling or withdrawing leave to give me those days back, so that my Remaining reflects what I actually took.
23. As an instructor, I want to see my colleagues' leave dates, so that I can judge whether asking for the same week is realistic.
24. As an instructor, I want my colleagues to see only that I am away and not why, so that my medical absences stay private.
25. As an instructor, I want an email when my request is approved or rejected, so that I am not refreshing the portal to find out.
26. As an instructor, I want a rejection to come with a reason, so that I know whether to ask again for different dates.
27. As an instructor, I want to be blocked from scheduling myself into a class on my own approved leave, so that the system does not let me contradict myself.
28. As an admin, I want a queue of pending leave requests, so that I can see what needs a decision without hunting a calendar.
29. As an admin, I want a calendar of all instructor leave, so that I can see coverage across the studio at a glance.
30. As an admin, I want to approve a leave request, so that the instructor's absence becomes binding on the schedule.
31. As an admin, I want to reject a leave request with a reason, so that the instructor understands the decision.
32. As an admin, I want to revoke leave that was approved but has not started, so that a mistaken approval can be undone.
33. As an admin, I want to be refused when I assign an instructor to a class on a date he has approved leave, so that I cannot create a class with nobody to teach it.
34. As an admin, I want that same refusal for private sessions and corporate sessions, so that the protection does not depend on which kind of event I am creating.
35. As an admin, I want that refusal when I *edit* an event's date or instructor, not only when I create it, so that rescheduling is as safe as scheduling.
36. As an admin, I want an instructor on leave to appear greyed out and labelled in the instructor picker once I have chosen a date, so that I understand why he is unavailable instead of wondering where he went.
37. As an admin, I want the picker to show everyone when no date has been chosen yet, so that the list does not appear broken before I have said when.
38. As an admin, I want the refusal enforced on save regardless of what the picker showed, so that a stale screen cannot slip an assignment through.
39. As an admin, I want a pending request to block assignment just as an approved one does, so that a request cannot become impossible to approve between submission and decision.
40. As an admin, I want to see the leave type, the instructor's reason and any medical certificate, so that I can decide with the full picture.
41. As an admin, I want an email when an instructor submits a request, so that requests do not sit unread.
42. As an admin, I want an email when an instructor cancels one of his classes, so that a class disappearing from the timetable is never a surprise.
43. As an admin, I want an instructor's cancellation recorded as an instructor cancellation and not an admin one, so that the audit trail says who actually did it.
44. As an admin, I want to set an individual instructor's Assigned annual and medical days on their own profile, so that leave matches what was agreed with that person rather than one number standing for everyone. *(Reversed 2026-08-12 — this story previously said the opposite. See `spec-instructor-leave-pools.md` for the per-instructor model and the admin-only carry-over cap that replaced the two global figures.)*
45. As an admin, I want a new Leave Year to open without anyone running anything, so that January does not need an administrative ritual.
46. As an admin, I want last year's leave counts to stay as they were when I change an instructor's Assigned Days, so that history does not move.
47. As an admin, I want backdated medical leave to record the absence without disturbing classes that already happened, so that filing an MC late does not rewrite the past.
48. As an admin, I want cancelled classes ignored when checking clashes, so that a class nobody is teaching does not block leave.
49. *(Retired 2026-09-16 — the portal has two staff roles, admin and instructor, so there is no higher role left to share the leave powers with. See `be/docs/adr/0006-two-staff-roles.md`.)*
50. As a member, I want the class I booked to have an instructor who is not on leave, so that the class actually runs.
51. As a member, I want my credit returned when a class is cancelled by its instructor, so that I am not out of pocket for someone else's absence.
52. As a developer, I want "instructor is unavailable" to be decided in one module whether the cause is a clash or leave, so that a new reason for unavailability does not have to be added to six write paths.
53. As a developer, I want the date arithmetic — day counting, half-day windows, Remaining — expressed as pure functions, so that the rules can be checked without a database.
54. As a developer, I want a leave request to record the Leave Year it was counted against, so that changing an instructor's Assigned Days cannot retroactively alter a past year.
55. As an agent working in this repo, I want one named module to read to learn how leave affects scheduling, so that I do not have to guess which write path enforces it.

## Implementation Decisions

### Scope

- ~~Instructors only. Admins do not apply for leave in this system; their absence has no effect on the schedule.~~ **Superseded (2026-09-26, #315).** Every staff member applies, admins included. An admin's leave still has no effect on the schedule, because an admin teaches nothing: the clash check finds only their own leave, and Leave Conflicts and the Leave Cap never count them.
- ~~Two leave types: annual and medical.~~ **Superseded (2026-08-17).** A third Leave Type, **study**, has shipped — see "Study leave, and the two Leave Caps" below. No unpaid type, no compassionate type.
- Quota only. Nothing in this feature reads or writes pay, payroll entries, or any money field. An instructor on leave simply has no classes, and per-class pay already handles that by producing nothing.

### Leave request model

- One new table of leave requests, ~~keyed to the instructor (the staff user id that the instructors table extends)~~ keyed to the staff user (`staff_user_id`, since #315 — the same values, because an instructor's key is its staff user id).
- Columns carry: type (annual, medical); a start date and an end date, both plain dates on the studio's clock (its `tenants.timezone`), not timestamps; a half-day marker (none, morning, afternoon); the number of days the request consumes, as a one-decimal numeric; the leave year it counts against; a status; the instructor's stated reason; the decision reason; the deciding staff user and the time of decision; and a nullable object key for a medical certificate.
- Status values: pending, approved, rejected, withdrawn, cancelled, revoked. Withdrawn is the instructor abandoning a pending request; cancelled is the instructor giving back approved leave; revoked is an admin taking approved leave away.
- The leave year is stored on the row, not derived at read time, so that changing an instructor's Assigned Days, or crossing a year boundary, cannot alter what a past request counted against.
- Two new enums for type and status. The half-day marker can be an enum or a nullable column; either is acceptable so long as "no half day" is representable.

### The Pool, and Remaining

**Rewritten 2026-08-12.** The detail lives in `spec-instructor-leave-pools.md`; what follows is only enough that this document is not misleading read on its own.

- The yearly figure is **Assigned Days** — ~~two integer columns on `instructors`~~ integer columns on `staff_users` since #315 (annual, medical, study; 14 / 14 / 7), set per staff member on the staff profile by an admin. It is not on the global policy singleton and it is not one number for everyone.
- Each Leave Year an instructor is given a **Pool**: their Assigned Days plus any **Carried Days** from the year before, capped by the one studio-wide carry-over cap that *does* live on the policy singleton. The Pool is stored — one row per instructor, per Leave Type, per Leave Year — and frozen the first time that year is read. Medical never carries.
- **The Pool is a stored grant, not a stored balance.** **Taken** (approved days) and **Committed** (approved plus pending) are still derived by summing requests. No counter can drift, no restore-on-cancel logic is needed, and a new year opens on first read rather than by a scheduled job.
- **Remaining is Pool minus Committed** — pending counts, which is what an instructor is shown and what a new request is measured against. It is not clamped: a figure lowered below what is already Committed shows an honest negative.
- Submission is refused when the requested days exceed Remaining. Counting pending is what stops two simultaneous requests from together exceeding the Pool.
- Medical draws from its own Pool, entirely separate from annual.

### Days and half days

- A request over a date range consumes one day per calendar date in the range, inclusive of both ends. There is no working-pattern or public-holiday data in the system, so a Sunday inside a range still consumes a day. An instructor who wants to skip a non-working day submits two requests.
- A half day is only permitted when the request covers a single date; ranges are full days only. A half day consumes 0.5.
- The morning/afternoon boundary is 13:00 on the studio's clock (wall time, so on a daylight-saving day it is still 13:00). Morning is the start of the day up to 13:00; afternoon is 13:00 to the end of the day. An event that straddles the boundary belongs to both halves and therefore clashes with either.
- All date interpretation is on the studio's clock: the zone in `tenants.timezone`, the same one the rest of the scheduling code treats as studio time (`docs/adr/0009-every-date-is-on-the-studios-clock.md`). "Today", the Leave Year, "must start after today" and the backdating limit are all counted in the studio's calendar days.

### The clash rule, and where it is enforced

This is the load-bearing decision, and it reuses machinery that already exists.

- The occupancy module is already the single place the system decides whether an instructor is available, and it is already called by class create, class edit, private-session create, private-session edit, corporate-session create and corporate-session edit. **Leave becomes one more kind of thing that occupies an instructor's time**, expressed inside that module.
- Doing it there means every one of those six write paths gains leave enforcement without being modified, including the instructor's own class-create path, which routes through the same class service.
- Leave occupies an *instructor* only. It has no room, so a room-subject occupancy query never returns leave.
- Both pending and approved leave occupy. Rejected, withdrawn, cancelled and revoked leave does not.
- A leave day is converted into a time window on the studio's clock (23 or 25 hours long on a daylight-saving day) — the whole day, or the half indicated — and compared with the existing overlap rule. The rule stays a pure function over two windows; only the source of one of the windows is new.
- The conflict payload gains a leave variant, and the refusal sentence gains a leave phrasing: an instructor on leave should read as "on leave on 12 Aug", not as "already booked".
- **The reverse direction uses the same function.** When an instructor submits a leave request, the system asks occupancy for that instructor's conflicts across the requested window and refuses the submission if any are found, naming them. Because occupancy already excludes cancelled and non-active events, a cancelled class correctly does not block leave.
- Only conflicts that end in the future block a submission. Backdated medical leave therefore records the absence and draws down the Pool without being obstructed by classes that already happened, and without disturbing them. One exception: medical leave over days already recorded as medical leave is refused even once they have ended, or the same illness filed twice would draw the days twice (LEV-154).
- **Workshops ask about leave too, and only leave** _(2026-12-31; until then they did not)_. A workshop's instructors teach all its days and one save can change both, so `services/workshops/leave.ts` asks once, of what the save leaves behind: nobody may be on a day to come that falls on their leave, unless they were already on that day at that time. Every route that writes a workshop's days or roster goes through it. A workshop still does not refuse an instructor who has a class, private session or another workshop at the same time.

### Medical leave over sessions still held

Added 2026-12-30. Refusing it steered a sick instructor to cancel classes people were booked on, when an admin might have found a substitute.

- A medical request is accepted whatever sessions the applicant is on over those days, leading or supporting: classes, private sessions, workshop days, corporate sessions. Leave over their own pending or approved leave is still refused, medical included.
- **The sessions stay exactly as they are**, in the instructor's name, when it is filed and when it is approved. Approval asks nothing about them.
- **The admins are told which need a substitute**: the submission email lists them, and the bell lists one **Needs a substitute** row per session (`session_needs_substitute`, `services/leave/held-sessions.ts`). The row is derived, not stored: it stands while somebody on the session has pending or approved leave over it, and goes when they come off it, it is cancelled or moved, or the leave is rejected, withdrawn, cancelled or revoked. A workshop's instructors are the whole workshop's, so one day of a workshop of several cannot be given a substitute on its own: its row alone has a **Covered** button, the bell's ordinary dismissal, which holds for the leave it was said of. More leave over that day lists it again.
- **The instructor is told too**: the form keeps the list on screen, and says the admins know.
- **Leave still occupies him for anything new.** Nobody can put him on another session while he is away, move one he holds to another time inside the leave, or put him back on one he has come off. But someone already on a session, at the time it already has, is not asked about: otherwise the leave would lock every save of a session he still holds, the one handing it to a substitute included (`assertAvailable`'s `alreadyOn`).
- The refusal of any other leave carries every session in the way by name (`sessions: [{ kind, id, title, starts_at, ends_at }]`), and the form keeps it on screen rather than in a toast.

### Study leave, the Leave Cap and Leave Conflicts

**Superseded content (2026-08-17).** Full detail and rationale live in `docs/md/spec-pre-launch-batch.md` §16–§17; this is the summary needed so the rest of this document reads correctly. The **Cover Group** and its cap, described in earlier revisions of this section, were retired the same day and replaced by declared pairs — see §17 and `docs/archive/research-cover-group-ux.md`.

- **Study is a third Leave Type**, deliberately the least exceptional of the three. `instructors` gains `study_leave_days`, defaulting to 7, validated 0–365 like its two neighbours — one more row in the Pool triple, drawn from and Committed against exactly like annual and medical. It never carries.
- **Study must start after today**, same as annual — the "annual must start in the future" rule above widens to "not medical", rather than gaining a separate minimum-notice rule. Medical keeps its own backdate window, unchanged.
- Half days are permitted on study leave, on the existing 13:00 boundary, unchanged from annual and medical.
- **A Supporting Document** — the medical certificate, renamed and widened (see below) — may be attached to a medical **or** a study request, never an annual one.
- **Two rules refuse a request on what the rest of the studio is doing**, independently of whether it clashes with the applicant's own teaching schedule:
  - a **Leave Conflict** — a pair of instructors an admin has declared cannot be away at the same time. It counts every Leave Type and only the applicant's own declared partners. Declared pairs live in `leave_conflicts`, one row per pair, with a `CHECK` forcing the lower id into the first column and a primary key over the pair: symmetry is a database guarantee, not a caller's convention, so a pair declared either way round is one row and the reversed row cannot exist. Rows cascade on instructor deletion, and an archived instructor's declarations refuse nothing.
  - the **Leave Cap** — `study_leave_cap` on Global Policy, minimum 1. Counts study leave only, across every instructor, and refuses a study request from anyone.
  - **Medical is never refused by either** — being ill is never rationed — but a medical absence still counts for everybody else's requests.
  - **The conflict is one more counted set, at a cap of 1.** The exceedance function already loops over a list of counted sets each with a cap; a declared pair is an entry in that list whose counted peers are the applicant's partners and whose cap is fixed at 1, because the applicant plus any one partner is already one too many. The peak function, the half-day windows and the occupying-status set are unchanged by it.
- Both rules measure a **peak over instants**, not a headcount of instructors whose leave windows overlap the request. Cap 2, Alice away Monday, Cara away Wednesday, Bob requests Monday–Wednesday: the naive overlap count sees two other people and refuses him, but at no single instant are more than two instructors away (Monday: Alice + Bob; Wednesday: Cara + Bob), so the peak rule approves him. Half days on the same date are counted exactly on the same 13:00 boundary the clash rule already uses, so a morning-leave and an afternoon-leave instructor are never counted as away at the same instant — including a declared pair, who may take opposite halves of one date.
- **Refused at submission, exactly like the clash rule above**, and for the same reason: the applicant's own row lock is not enough, because two instructors in a declared pair submitting overlapping dates concurrently would each read a clear calendar. Submission locks **the applicant's row and their declared partners' rows**, ordered by staff user id so two transactions cannot deadlock — the same order the policy save takes its instructor locks in. A study request still locks every instructor, because that cap counts every instructor. An instructor with no declared conflicts locks nothing but themselves.
- **There is no admin override.** A refusal means the clashing request never exists, so there is nothing to override at approval. The escape hatch is removing the declaration or raising the cap, having the instructor resubmit, and putting it back — clunky and deliberate, audited by the policy change itself. Neither is retroactive: lowering a cap or declaring a pair leaves leave already approved exactly where it is.
- **The two refusals say different things, and the difference is forced.** The old shared wording named the colleagues without saying which cap was reached, and could do so only because the Cover Group cap made the reason ambiguous. With the Cover Group gone, every non-conflict refusal is necessarily the study cap, so a shared wording would give a colleague's Leave Type away by elimination — the one detail the leave calendar redacts from an instructor. So:
  - a **conflict refusal names the partner**: *"Instructor Two is already on leave on 18 Aug 2026. You and Instructor Two cannot be away at the same time."* The admin declared that pair and the applicant is in it, so nothing new is disclosed.
  - a **study-cap refusal names nobody**: *"The most instructors who can be on study leave at once is already reached on 18 Aug 2026."*
- **A medical request that breaches either rule tells admins twice**, because medical is never refused and so the studio has to learn some other way: one variable in the submission email, empty unless something is breached, and a flag inside the leave calendar entry's detail object — already null for a colleague's row, so the redaction is structural and free. Both come from the same measurement function as the refusal, so the three reports cannot disagree. The admin's copy names the partner and asks for cover; an admin sees a colleague's Leave Type on the calendar anyway, so the refusal's redaction does not apply to them.

### Instructor-initiated class cancellation

- A new instructor endpoint cancels a single class, plus the corresponding action on the instructor's schedule screen in the portal.
- Permitted only for a class the caller is the **main** instructor of. Not supporting-instructor slots, and not private sessions, corporate sessions or workshops — those involve a paying counterparty or a contract and remain admin-only.
- A reason is required. It is not stored: it reaches the studio in the email to every admin (below).
- No notice window. Cancelling ten minutes before the class is allowed, because that is precisely the case the feature exists for.
- The cancellation reuses the existing class-cancellation service in full: the class lifecycle flips, every confirmed booking is cancelled, and credits are refunded to every booker exactly as an admin cancellation does. The behaviour clients experience is unchanged.
- The service gains an actor-source parameter so it can record who really acted:
  - the cancellation source enum, currently client and admin, gains **instructor**;
  - no Inbox item is written: the admin Inbox is not being built (#237), and its table and enum are gone (#508);
  - the ledger refund reason is free text, so it simply takes a distinct instructor-cancellation string — no enum change needed there.
- Every instructor cancellation emails all admins, and writes to the audit log. Visibility, not a time lock, is the control on this action.

### Supporting Document upload

~~Medical certificate upload~~ — **renamed (2026-08-17)**, and widened. The rename is not cosmetic: a column called `medical_cert_key` holding course confirmations for a study request reads as a bug to every future reader, and `be/CONTEXT.md` is binding here. It covers the column, the refusal codes, the type and size constants, the key helper, the storage key prefix, the upload and signed-URL routes, and the portal copy.

- Optional, on a **medical or a study** request — never an annual one, which has nothing to evidence. jpg, png or pdf, up to 5MB. One request holds one document; a second upload replaces the first.
- **This is the first object-storage write path in the backend** — before it, the storage client existed and the presigner package was already a dependency, but nothing uploaded or signed. It is now implemented: the file is POSTed to the API, validated server-side, and written to the one R2 bucket, with retrieval as a signed GET (see `backend-architecture.md` §6c). Instructor photo upload remains deferred.
- ~~The certificate goes to a **private** bucket, separate from the existing public one.~~ **Superseded (2026-08-11), and confirmed by the owner again on 2026-08-17: this is staying as is.** One bucket holds both, and it is public. See §6c and `spec-instructor-leave-remediation.md`.
- Admins read it through a short-lived signed URL generated on demand. Nobody else — including the instructor's colleagues — can retrieve it.
- **Objects already in the bucket from before the rename are not moved.** The key is stored per request rather than recomputed, so old rows keep their existing paths and resolve exactly as before; only new uploads take the new prefix.
- **Superseded (2026-08-11).** This section originally specified a separate private bucket, added as `R2_PRIVATE_BUCKET_NAME`. That variable was removed at the owner's direction: certificates now go in the same public bucket as imagery, named by `R2_BUCKET_NAME`. The consequence is recorded in `backend-architecture.md` §6c — a certificate is readable by anyone holding its key, and the two UUIDs in that key are the only protection. Upload still degrades to unavailable rather than crashing boot when the bucket is unset.

### Access and visibility

- Every staff member — admin or instructor — can see the leave calendar, showing who is away on which dates.
- Colleagues see the person and the dates only. The leave type, the instructor's reason, the decision reason and the Supporting Document are visible to admins only, and to the instructor for his own requests. A cap-exceeded flag on a medical entry is visible to the same audience — the redaction is the same object, so it costs nothing extra to withhold. An admin's leave shows on the calendar under the same rules (#315); its cap-exceeded flag is always false.
- Approve, reject and revoke are admin — any admin, on any request, their own included; there is no self-decision guard (#315). Withdraw and cancel are the person who filed it.
- Read paths must not leak the restricted fields to instructor callers — this is a serialisation decision in the read module, not something the frontend hides.

### Notifications and audit

- Email admins when a request is submitted — the submission email carries an extra, otherwise-empty line naming the Leave Conflict a medical request has breached, or the Leave Cap it has pushed the studio over. Email the instructor when it is approved or rejected. Email admins when an instructor cancels a class. All of these go through the existing email template and send infrastructure; no new transport.
- A rejection reason is mandatory and is included in the instructor's email.
- Since #315 the submission email goes to every active admin **except the applicant**, and the decision email is skipped when the admin deciding is the applicant.
- Every state transition on a leave request, and every instructor class cancellation, writes an audit log entry.

### Portal surfaces

- An admin leave page: the pending queue plus a calendar, reusing the existing schedule calendar component rather than introducing a second calendar implementation.
- An instructor leave page: the **three** Pools with their Remaining figures (annual, medical, study), the submission form, the instructor's own request history, and the same all-staff read-only calendar. Since #315 an admin has the same page as **My leave** in their account menu; both render one shared component, and the queue labels each request with the applicant's role.
- Assigned Days are set per staff member (admins included, since #315) on the staff profile, which an admin can open — the person who approves the leave is the person who sets the number. That profile also shows the Leave Year's Carried, Pool and Remaining, and Remaining is directly editable for the current year, bounded by that year's Pool.
- The policy screen keeps the studio-wide carry-over cap, and gains the `study_leave_cap` field plus a **Leave conflicts** section: a bounded list of declared pairs, each removable, with two instructor pickers and an Add button beneath it. The pickers exclude the person chosen on the other side and every already-declared combination, so an invalid pair cannot be constructed. Conflict edits are draft state — they make the page dirty, Reset abandons them, and one Save applies the pairs and the numeric fields together or not at all. All admin-only like every other setting on it.
- The leave calendar marks a medical entry that breaches a conflict or the cap so an admin can see the pressure as well as be told about it in the submission email.
- A cancel action on the instructor's schedule screen, with a required reason and a confirmation that states how many members will be refunded.
- The instructor picker on scheduling screens greys out and labels an instructor who is on leave for the chosen date. Before a date is chosen, nobody is greyed. The picker is a hint; the server refusal is the enforcement.

## Testing Decisions

- **What a good test is here:** it states a rule an instructor or admin would recognise, in those terms, without naming internals. "A half-day afternoon request clashes with a class that starts at 12:30" is a test. "The window builder is called with two arguments" is not.
- **Prior art:** the backend's existing checks — the roster merge rules, the occupancy overlap predicate, the payroll totals, the private-session cost rules. Plain files using Node's built-in test runner through the existing `check` script, no framework, no fixtures, no database.
- **The rules that get checked, because they are pure and decidable without a database:**
  - day counting over a range — single date, multi-day range, inclusive endpoints, a half day counting 0.5;
  - the half-day-only-on-a-single-date restriction;
  - the half-day window on the studio's clock — a morning request and an afternoon request produce the expected windows, and an event straddling 13:00 collides with both;
  - a full-day leave window covering the whole day on the studio's clock, including that it does not bleed into the adjacent day at the UTC boundary;
  - Remaining — Pool minus Committed (approved *and* pending), with Taken counting approved only, other statuses excluded, and Leave Types and Leave Years kept separate;
  - the submission eligibility rule — over-Remaining refused, exactly-at-Remaining allowed;
  - the backdating rule — annual and study must start in the future, medical allowed up to seven days back, beyond that refused;
  - the Leave Cap peak function — the Monday/Wednesday case above is the canonical test that a peak is not a headcount; half days on the same date do not collide; medical is never refused but still counts for everybody else; the study cap counts study only; a study request from someone with a declared partner must clear both rules; a cap of 1 behaves identically to the naive rule;
  - Leave Conflicts — a declared partner overlapping on a full day or the same half day is refused and the refusal names them verbatim, opposite halves of one date are not; a colleague who is not a partner never refuses whatever their leave type; an instructor with no declarations is unaffected entirely; a pair declared either way round produces the same refusal; medical breaching a pair is permitted and produces the admin warning sentence; the study-cap refusal names nobody, asserted verbatim;
  - the future-only filter on clashes — a past event does not block, a future event does.
- The overlap predicate itself is already covered; the new checks feed it leave-derived windows rather than re-testing it.
- **What is deliberately not unit-checked:** the database queries, the object-storage upload and signing, the email sends, and the portal screens. These are covered by typecheck and by exercising the flows in the running app, consistent with the existing backend stance. The design requirement is that no *rule* lives only inside a query — the query narrows candidates, the pure function decides.
- Verification beyond the checks is `tsc --noEmit` in the backend, plus a manual pass: submit leave that clashes and confirm the refusal names the class; cancel that class as the instructor and confirm the member's credit returns; resubmit and confirm it is accepted; approve it; then attempt to schedule that instructor on those dates from the admin schedule screen and confirm the refusal.
- Regression to demonstrate by hand before calling this done: an instructor with an approved leave day cannot be assigned to a class, a private session, or a corporate session on that date, and cannot self-create one either.

## Out of Scope

- Leave for admins or any non-instructor staff.
- Accrual, and pro-rating for mid-year joiners. An instructor gets their full Assigned figure on day one and on every 1 January.
- ~~Carry-forward and year-end rollover. The allowance is a flat yearly number and unused days expire.~~ **Shipped 2026-08-12.** Unused *annual* days now carry into the next Leave Year up to a studio-wide cap; medical still does not carry. See `spec-instructor-leave-pools.md`.
- ~~Per-instructor allowances. One global pair covers everyone; an exception is handled by an admin's judgement at approval, not by data.~~ **Shipped 2026-08-12.** Assigned Days are per instructor and set on the staff profile; an exception is now data rather than judgement. `be/docs/adr/0001-per-instructor-leave-pools-with-carry-over.md` records why both non-goals were reversed.
- Any link to pay or payroll. Leave days generate no payroll entries and no money is computed. If instructors ever become salaried, paid leave is a separate spec that must first introduce a rate.
- Half days at the ends of a multi-day range.
- Public-holiday and working-pattern awareness. The system has no roster of who works which days and is not gaining one.
- An in-app cover or reassignment flow. Because clashes hard-block submission, the instructor clears them by cancelling; finding a replacement happens outside the system. This is a known cost of the hard-block decision — see Further Notes.
- Refusing a workshop whose instructor is double-booked. Workshops now respect leave (see the clash rule above); the rest is a change to existing scheduling behaviour and belongs with the roster and occupancy work, not here.
- **Folding the admin schedule page's hand-rolled month grid into the shared calendar component.** The leave calendar reuses the shared component, but that page keeps its own month grid, entangled with its day and week views and its own event model on a very large file (`fe-portal/src/app/admin/schedule/**`). No defect is traced to the duplication. Left as it is deliberately: the risk of disturbing three working views on that file outweighs the tidiness, and it is recorded here so the next reader knows it was decided rather than missed.
- Instructor cancellation of private sessions, corporate sessions and workshops.
- A notice window or cancellation cap on instructor class cancellations.
- Supporting Document retention, expiry or deletion policy.
- Instructor photo upload, even though this spec builds the first upload path it would need.
- Any member-facing surface. Members see nothing about leave.
- ~~Per-instructor allowances~~ / a named-groups model for who covers whom. **Shipped 2026-08-17 as the Leave Cap, then narrowed the same day to declared pairs.** Who covers whom is a **Leave Conflict**: a pair, not a named group and not a ticked set — see the section above, `spec-pre-launch-batch.md` §17, and `docs/archive/research-cover-group-ux.md` for the survey that recommended named groups and the reason pairs were taken instead.
- A cap over a *set* of instructors counting every Leave Type. Retired with the Cover Group: "at most 2 of these 6 away at once" is deliberately no longer sayable, because the stated requirement is about specific people.
- An admin override on a refusal. The escape hatch is removing the declaration or raising the cap and having the instructor resubmit — see above.

## Further Notes

- **The hard-block decision has a cost, and it was taken deliberately.** Requiring an instructor to clear his own clashes means the only way to take a day off that already has a class on it is to cancel that class — which refunds every booked member and loses the studio that session. Reassigning the class to another qualified instructor would usually be the better outcome, and the qualification data to support it already exists. The alternative considered was allowing submission with clashes attached and making the admin resolve each one at approval, which would have permitted reassignment. It was rejected in favour of the stronger invariant that approved leave and an assignment can never coexist. If cancellations start costing real revenue, that is the decision to revisit first, and it is a change to the submission path only — the occupancy enforcement is unaffected either way.
- The two guarantees together are airtight for annual and study leave (medical was let go of the first on 2026-12-30) and worth stating explicitly: no leave request can be submitted while a future assignment exists on those dates, and no assignment can be created while a pending or approved leave request exists on those dates. Neither alone is sufficient — the first without the second leaves a window between submission and approval in which an admin could schedule the instructor and make his own pending request un-approvable.
- Because Taken and Committed are derived, cancelling or revoking leave restores days with no code: the row simply stops matching the filter and the sum changes. Storing the Pool did not give that up — a Pool is a stored *grant*, and nothing is ever written to it when a request changes status. This remains the main reason to resist a stored counter later, and the ADR restates it as the property the Pool was designed to preserve.
- Backdated medical leave is the only path that records leave over dates with completed classes. It intentionally changes nothing about those classes — attendance, check-ins and pay all stand.
- The instructor cancel endpoint is independently useful and has no dependency on the leave work. It can land first, and probably should, since it is small and it is the only thing a sick instructor can currently do nothing about.
- ~~Adding the private bucket is the moment to decide whether the existing storage configuration should be non-optional in deployed environments.~~ **Moot (2026-08-17).** The private bucket was never added — see "Supporting Document upload" above. Every storage variable is still optional today, which means a misconfigured deploy fails at upload time rather than at boot; that is unchanged and remains a live risk, just not one a private bucket was ever going to introduce.
- ~~No ADRs exist in this repo, so nothing here contradicts a recorded decision.~~ The repo keeps ADRs now, in `be/docs/adr/`, and the first of them reverses two of this spec's non-goals. The hard-block rule is still unrecorded and remains the next candidate.
