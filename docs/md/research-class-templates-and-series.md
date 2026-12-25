# Research: class templates, reuse and recurring schedules

> This is a research note, not a spec and not a plan. The recommendation at the end is a
> direction for the product owner to accept or reject. Nothing here is designed down to
> columns or routes.
>
> **How the sources were reached.**
> - **Mindbody.** Its help centre (support.mindbodyonline.com) refuses direct fetches, and so
>   does its API reference. Its help claims therefore come from the search index of its own
>   articles.
> - **Mindbody API fields.** These come from SDKs generated from Mindbody's own API
>   definition, checked against Mindbody's own
>   [release notes](https://developers.mindbodyonline.com/Resources/ApiReleaseNotes). They are
>   close to primary.
> - **Vagaro and Glofox.** Both help centres return 403, so their claims are search snippets
>   of the vendors' own pages.
> - Anything marked **UNVERIFIED** was not confirmed at first hand. **SECONDARY** means a
>   review or a third party, used only as evidence of a pain point.
>
> **"Reserv" is not a studio product.** reserv.com is an insurance-claims company, and no
> "Reserv" studio software turned up. The match is **Rezerv** (rezerv.co), a studio platform
> from Singapore, the same market this repo prices in SGD. It is covered below as "Rezerv".

## The question

How do the best studio booking platforms let staff set up a class once, reuse it, and
schedule it on a repeat? What is the best way to do it, and how does this repo compare?

---

## What this repo does today

**Class Type is a label, not a template.** `class_types` holds only five things
(`be/src/db/schema/catalog.ts:134-157`):
- name
- description
- difficulty
- a single-level parent
- archive and delete stamps

It has no duration, capacity, credit cost, image, default instructor, room, Cancellation
Window or Package rule. Every class form and every series form asks for all of these again
(`docs/md/admin-restructure.md` §2, lines 133-150; §7b, from line 358).

**A class carries everything itself.** The `classes` row (`be/src/db/schema/schedule.ts:37-127`)
holds:
- the class type, main instructor, location and room
- start and end times
- capacity, split into online, waitlist and buffer
- credit cost and `cancel_window_hours`
- the package-rule mode and instructor pay
- lifecycle

A nullable `series_id` (`:76-80`) is **provenance only**.

**Class Series is a weekly generator that copies its template once.** `class_series`
(`schedule.ts:155-237`) holds:
- the same template fields as a class (also `SeriesTemplate`, `be/src/services/schedule/series.ts:63-83`)
- **one** ISO `weekday` (`:185`) with start and end times as wall-clock in the Tenant's timezone
- `first_date` and `last_date`
- `excluded_dates[]` (`:202`)
- `ended_from` (`:204`)

How it behaves, per `be/CONTEXT.md` § Class Series (line 356):
- **Classes are created up front.** Creating a series makes every class in its range at once,
  and the range is at most 366 days (`series.ts:61`). It previews every date with its clashes
  first and commits all or nothing.
- **A copy, not a link.** The template is copied onto each class when that class is created.
  Editing one class never reaches back. "Changing the template changes only classes created
  afterwards" (`schedule.ts:155-159`).
- **Three things can be done to a series as a whole:**
  - **Extend** to a later last date (`series.ts:234`).
  - **End** from a date (`series.ts:340`). Unbooked classes are cancelled, booked ones are
    listed for the admin to cancel one by one (each cancel refunds).
  - **Change the Package rule**, which reaches only classes created later (`series.ts:419`).
  - Routes: `be/src/routes/portal/admin/schedule.ts:415-460`.
- **No other change is possible across a series.** You cannot move the time, change the
  instructor or room, or change capacity: "Everything else about a class from a series is
  edited on the class itself" (`admin-restructure.md:383`).

**How staff create one.** One **+ Class** button opens `/admin/schedule/new/class`. A
**Repeat weekly** switch (`fe-portal/src/app/admin/schedule/new/class/page.tsx:358-359`)
changes the form:
- **Date** becomes **First date**, and a **Last date** appears (`:393-394`).
- **Preview dates** is required. Clashing dates start unticked, and unticking a date skips it
  (`:430`).
- The submit button reads **Create N classes** (`:445-453`, `fe-portal/src/lib/repeat-weekly.ts:11-15`).
- The old `/admin/schedule/new/series` page now redirects here
  (`fe-portal/src/app/admin/schedule/new/series/page.tsx`).
- A class that came from a series shows a `SeriesPanel` with **Extend** and **End series**
  (`fe-portal/src/components/schedule/series-panel.tsx:118-122`).

**What it cannot express:**
1. **More than one weekday.** One weekday per series, so Mon/Wed/Fri means three series.
2. **Every N weeks.** `seriesDates` steps exactly 7 days (`be/src/services/schedule/series-dates.ts:40-54`).
3. **No end date.** The range is capped at a year. You extend by hand.
4. **This and following.** Moving a series from 19:00 to 18:30 from November onwards is done
   by hand: end the series, then create a new one.
5. **Changing the whole series.** Its time, instructor, room or capacity cannot change, and a
   Class Type edit cannot fill in defaults.
6. **Duplicate class or save as template.** Neither exists.

**Drift found along the way.** The class form has a **Difficulty** picker labelled "Set
per-instance" (`new/class/page.tsx:332-353`), and the spec says the same
(`admin-restructure.md:144`). But the value is thrown away (`void difficulty;`, `:188`), and
`classes` has no difficulty column. Difficulty still lives on `class_types`
(`catalog.ts:143`). This is worth a ticket whatever happens to this note.

---

## What the platforms do

**Every vendor checked has three tiers:**
1. **Template:** what the class *is*.
2. **Schedule or series:** when it repeats, and who teaches it where.
3. **Occurrence:** the bookable instance.

They differ on three things:
- which fields sit on the template and which on the schedule
- whether a template edit reaches classes already scheduled
- how "this and following" is done

### Mindbody (Classic / "Core" software, plus the Business app)

**Model.** It has three levels, plus a separate home for pricing.

- **Class description** (the template). Staff add it under *Services & Products > Classes* or
  *Settings > Classic Setup > Class & Course Management*
  ([setup](https://support.mindbodyonline.com/s/article/203254153-Classes-setup-scheduling-and-pricing?language=en_US)).
  - API fields: `Name, Description, Prereq, Notes, Active` ("can assign to new class
    schedules"), `ImageURL, Level, Program, SessionType, Category, Subcategory`
    ([model](https://raw.githubusercontent.com/noahott/Mindbody-PHP-API/master/docs/Model/ClassDescription.md)).
- **Class schedule** (the recurrence).
  - API fields: `ClassDescription`, `DaySunday…DaySaturday` (seven flags), `StartDate, EndDate,
    StartTime, EndTime, Staff, Location`
    ([model](https://raw.githubusercontent.com/noahott/Mindbody-PHP-API/master/docs/Model/ClassSchedule.md)).
  - The API gained AddClassSchedule in Nov 2022. UpdateClassSchedule gained
    `RetainScheduleChanges` in Jan 2024, which keeps per-class manual edits
    ([release notes](https://developers.mindbodyonline.com/Resources/ApiReleaseNotes)).
- **Class** (the occurrence).
  - API fields: `ClassScheduleId, StartDateTime, Staff, Location, Resource` (the room),
    `MaxCapacity, WebCapacity, BookingWindow, IsCanceled, Substitute`
    ([model](https://raw.githubusercontent.com/noahott/Mindbody-PHP-API/master/docs/Model/ModelClass.md)).
- **Pricing is not on any of the three.** It sits on a **service category**: "groups of
  classes and the pricing options that pay for those classes"
  ([service categories](https://support.mindbodyonline.com/s/article/203253563-Adding-service-categories?language=en_US)).

**Flow.**
1. On the class description, click **+Schedule**.
2. Pick the days of the week and **"Repeats every N weeks"**.
3. Set a start and end date, then click Schedule Class.
4. **+ Add another time** adds more day, time and teacher rows in the same pass
   ([flexible scheduler](https://support.mindbodyonline.com/s/article/Can-I-schedule-classes-on-different-days-times-and-teachers-all-at-once?language=en_US)).

"End after N" and "no end date" were not found (**UNVERIFIED**).

**Editing** happens on the *Make Schedule Change* screen. It asks which scope:
- *Permanent, all past & future*. This rewrites history, payroll included.
- *Permanent, from date forward*. This **splits the schedule in two**.
- *Temporary, date range*.
- *Cancellation*.

([types of change](https://support.mindbodyonline.com/s/article/203279233-What-are-the-types-of-schedule-changes-on-the-Make-Schedule-Change-screen?language=en_US))

A temporary time change is two forward splits, which leaves three schedules
([one or some classes](https://support.mindbodyonline.com/s/article/How-do-I-change-the-time-of-one-or-some-classes-only?language=en_US)).

**Bookings.** "Making changes to class details does not affect existing client
reservations, and notifications are not sent"
([editing](https://support.mindbodyonline.com/s/article/203258993-Classes-Editing-classes?language=en_US)).

**One occurrence.**
- Cancel it from the class's three-dot menu, optionally emailing clients
  ([Business app](https://support.mindbodyonline.com/s/article/201177943-Classes-and-Enrollments?language=en_US)).
- **Quick Teacher Substitution** swaps the teacher on one class and can email the clients
  ([quick sub](https://support.mindbodyonline.com/s/article/203258933-Classes-Quick-Teacher-Substitution?language=en_US)).

**Reuse.** **Block Copy Class Schedules** copies one week into a new date range after a
preview. Rooms and assistants must then be reassigned by hand
([block copy](https://support.mindbodyonline.com/s/article/206523687-Classes-Block-Copy-Class-Schedules?language=en_US)).
No "save as template" was found.

**Gaps.**
- The **Business app** is a mobile staff tool: sign-in, cancel, request a sub. Building
  schedules appears to happen only in the full software (**UNVERIFIED**).
- Whether description edits show on classes already scheduled is likely, because classes
  reference the description by id, but it is **UNVERIFIED**.

**Pain points (SECONDARY).** Owners call it "clunky", and multi-step setup is slow
([summary of reviews](https://www.paigemariacreative.com/software-digital-tools/mindbody-reviews-what-studio-owners-are-actually-saying),
[Capterra](https://capterra.com/p/40229/MINDBODY/reviews/?page=2)).

### Rezerv (the "Reserv" of the brief)

**Model.** A **Class** is the template. Staff create it at *Dashboard > Class > Classes*, under
a class category. It holds:
- name, description, **duration** and difficulty
- whether it runs onsite or online
- an image or video
- "what customer should bring"
- **the pricing plans that cover it**

([step 4](https://www.rezerv.co/resources/getting-started/step-4))

**Flow.** On *Schedule*, click an empty slot or **+ Add Schedule**:
1. Search for and pick the class.
2. Set a calendar colour.
3. Choose **Don't repeat** or **Custom recurrence**: daily or weekly, ending on a date or
   **After N occurrences**.
4. Set staff, location and facility, capacity and waitlist.
5. Publish now or later.

Duration is "greyed and automatically set" from the class
([step 5](https://www.rezerv.co/resources/getting-started/step-5)).

**Reuse is about the schedule, not the class.**
- **Duplicate Schedule** copies up to 31 days, rules included
  ([blog](https://www.rezerv.co/blogs/import-export-schedules-duplicate-schedule)).
- Excel import and export.
- **Auto-Duplicate** (Jul 2026) rolls the timetable forward weekly, fortnightly, monthly or
  every 3 months.
- Bulk delete works by day, by date range or "from a date onwards", filtered by class type,
  instructor or location. For booked classes you choose to "keep the bookings or cancel them".

([release notes](https://www.rezerv.co/blogs/rezerv-feature-release-notes))

**Gaps.**
- No this, following or all dialog is documented (**UNVERIFIED**). Marketing says "one by one
  or in bulk" ([features](https://www.rezerv.co/features/appointment-scheduling-booking)).
- Whether editing a Class reaches schedules already made is **UNVERIFIED**.

**Pain point (SECONDARY, from a competitor, so weigh it lightly).** "You can mass-create
classes. You cannot mass-edit them"
([vibefam](https://vibefam.com/rezerv-review-pricing-features-pros-cons-2026/)).

### The reference vendors

**Momence.** Three levels: a **class template**, a **recurring series** and a **class**
([scheduling FAQ](https://help.momence.com/en/articles/12027523-scheduling-publishing-faq-s-classes)).
- **Template fields:** name, description, in-person or online, price in credits, sales
  cut-off, a cancellation-policy override (layered studio, then template, then class), and
  "book the entire series"
  ([settings FAQ](https://help.momence.com/en/articles/12027801-settings-restrictions-faq-s-classes),
  [policy per template](https://help.momence.com/en/articles/9363280-how-to-set-up-a-late-cancellation-policy-for-a-specific-class-template)).
- **Where templates live:** *Classes > Class Templates*.
- **New recurring class:** pick a template or press **+** to make one inline. Then teacher,
  location, start, an **optional end** (blank means it runs on), "days in between", and
  **Add interval** for another weekday. Two figures set how far ahead classes appear, one for
  staff and one for customers.
- **Edit banner** offers three scopes: **template** (all its classes), **series**, or **this
  class**
  ([teacher FAQ](https://help.momence.com/en/articles/12027969-teacher-setting-faq-s-classes)).
- **A template save asks** whether to update "all classes in the series or just classes after
  a certain date" (settings FAQ).
- **One occurrence can swap its template**, for example when a substitute teaches another
  style ([change templates](https://help.momence.com/en/articles/10166850-easily-change-class-templates)).
- **Cancel** keeps a "cancelled" marker on the schedule and emails registrants. **Delete**
  removes the class
  ([cancel FAQ](https://help.momence.com/en/articles/12027563-editing-cancelling-deleting-faq-s-classes)).

**Arketa.** The template is a **Service Type**, at *Setup > Service Types*: "defines the name,
format, location, duration, and capacity of a class"
([overview](https://help.arketa.com/schedule/overview)).
- **Its fields** also include category, pricing (free, drop-in, or package/subscription only),
  rooms and eligible instructors
  ([class types](https://help.arketa.com/schedule/classes/class-types)).
- **Edits propagate:** "Editing a service type updates all currently scheduled classes that
  use it."
- **Templates are effectively required:** "to easily edit these classes once scheduled, you
  must use a service type template"
  ([add a class](https://help.arketa.com/schedule/classes/add-a-class)).
- **Recurrence:** weekly days and times, ending on a date or never. An open series stays
  generated about 90 days ahead.
- **Mass edit** changes location, start, duration or instructor for all future classes. But
  "You can't change which days a series runs on."
- **Cancelling a series** offers a refund and an email. Delete does not notify, so the docs
  say "use Cancel instead"
  ([recurring](https://help.arketa.com/schedule/classes/recurring-classes)).
- **Pain point, admitted by the vendor:** classes made on the legacy dashboard don't appear
  under their template and can't be bulk-edited
  ([article](https://help.sutrapro.com/en/articles/9151300-why-are-my-classes-on-my-schedule-but-not-showing-up-under-my-template)).

**Mariana Tek (Xplor).** The template is a **Class Type**, at *Configuration > Class Types*.
- **Its fields:** name, category, livestream, description and **length**
  ([class types](https://support.marianatek.com/en/articles/3879189-how-do-i-create-and-edit-class-types)).
  - Renaming it rewrites past reservations and reports.
  - **Length is locked once any class uses the type.**
- **The recurring class** carries everything else: instructor, classroom and layout (which
  sets capacity), and class tags (which credit or membership types can book). It is one
  recurring class per weekday, ending on a date or never
  ([create](https://support.marianatek.com/en/articles/1979181-how-do-i-create-a-class)).
- **Edit scopes:** this class, or **"Update This And All Future Classes"**. Editing one class
  **detaches** it from the series
  ([edit](https://support.marianatek.com/en/articles/1985882-how-do-i-edit-a-class)).
- **Documented gotcha:** updating all future classes **brings back occurrences already
  cancelled or deleted**
  ([article](https://support.marianatek.com/en/articles/7156416-when-i-update-all-future-classes-in-a-recurring-series-how-will-it-impact-future-classes-i-already-canceled-or-deleted)).
- **Booked classes** can't be bulk-deleted; each must be cancelled, which refunds
  ([cancel](https://support.marianatek.com/en/articles/1985811-how-do-i-cancel-or-delete-a-class)).
- **Substitution** is per class and sends no email
  ([sub](https://support.marianatek.com/en/articles/1985873-how-do-i-make-a-substitution-for-a-class)).

**Glofox (ABC), all from snippets.** **Template and timetable are one object.**
- *Manage > Classes > +Add* holds:
  - name, description, trainer, facility, capacity and price or eligibility
  - its weekday and time slots
  - a start date and an optional end date ("Classes will be created weekly from the Start
    Date")
  ([set up classes](https://support.glofox.com/hc/en-us/articles/46477136523028-How-to-Set-Up-Classes)).
- **Booking window and cancel notice are studio-wide**
  ([settings](https://support.glofox.com/hc/en-us/articles/46477276917396-Booking-Windows-Cancellation-Rules-and-Other-Settings)).
- **Where an edit applies depends on where it is made:**
  - In the Calendar, it changes one instance.
  - In Manage, it changes "future classes".
  - Removing a time slot cancels its bookings
    ([edit a class](https://support.glofox.com/hc/en-us/articles/19484371111313-How-to-Edit-a-Class)).
- "Programme" was **not** found as a Glofox term (**UNVERIFIED**).

**Walla.** A **Class Type** holds:
- description, level, category and prerequisites
- booking and waitlist rules
- **which plans can pay**
- eligible instructors and locations

Under it sit **Class Schedules** with:
- start, days, duration and room
- capacity, in person and online
- instructor and pay rate

([class type](https://support.hellowalla.com/add-and-schedule-a-new-class-type-walla-support-center),
[schedule](https://support.hellowalla.com/how-to-add-a-class-schedule-walla-support-center))

- **Recurrence:** weekly, monthly or once. **No every-N-weeks.** The documented workaround is
  to delete every other class by hand
  ([every other week](https://support.hellowalla.com/schedule-a-class-every-other-week-walla-support-center)).
- **Edit scopes:** "this instance or all future instances". A one-date instructor change shows
  as a **sub**, while a dated forward change is permanent
  ([substitute](https://support.hellowalla.com/change-instructor-or-substitute-a-class-walla-support-center)).
- **Cancel** offers this instance or all from a date, always refunded to the original payment,
  and can be **undone**
  ([cancel](https://support.hellowalla.com/cancel-a-class-walla-support-center)).

**Vagaro, all from snippets.**
- **Template:** a class on the *Service/Class Menu*
  ([add class](https://support.vagaro.com/hc/en-us/articles/18977244070811-Add-a-Vagaro-Class-or-Workshop)).
- **Scheduling:** Calendar slot, then **New Class**, then pick from the menu. Instructor and
  capacity are set on the session
  ([schedule](https://support.vagaro.com/hc/en-us/articles/214744858-Schedule-a-Class-or-Workshop-on-Your-Calendar)).
- **Recurrence:** a **Repeat** toggle with daily, weekly, monthly or yearly frequency and an
  every-N interval ([repeating](https://support.vagaro.com/hc/en-us/articles/360010893153-Schedule-Repeating-Classes)).
- **Only two scopes:** *Edit This Occurrence* (which **unlinks** it from the series) or *Edit
  Series*. **No this-and-following**
  ([edit](https://support.vagaro.com/hc/en-us/articles/360023385054-Edit-Class-Sessions-and-Workshops-From-the-Calendar)).
- **Cancelling** leaves refunds to staff
  ([cancel](https://support.vagaro.com/hc/en-us/articles/360009811873-Cancel-Class-Sessions-Workshops-from-the-Calendar)).

**TeamUp.** "A 'Class Type' separates what a Class is from its schedule. Think of class types
as templates"
([set up](https://support.goteamup.com/en/articles/9327591-how-to-set-up-a-class-type-and-schedule-w-video)).
- **Type fields:** name, description, category, registration window, **default occupancy** and
  drop-in price.
- **Weekly Time Slots** sit under the type, each repeating **every 1 to 4 weeks**
  ([every N weeks](https://support.goteamup.com/en/articles/9333628-how-to-create-a-class-that-repeats-every-2-3-4-weeks)).
- **A slot edit** applies to all its sessions. An **Effective Edit Date** turns it into
  this-and-following. Registrations persist, nobody is notified automatically, and frequency
  changes are restricted once a slot has bookings
  ([edit timeslot](https://support.goteamup.com/en/articles/12832567-editing-a-timeslot-for-a-class)).
- **A one-date edit stays linked to its slot**
  ([one date](https://support.goteamup.com/en/articles/9333595-how-to-edit-a-class-on-a-specific-date-and-time)).
- **Cancelling** works at three levels: one class, end-dating a slot, or archiving the type.
  Bulk cancel takes a date range
  ([cancelling](https://support.goteamup.com/en/articles/9327664-cancelling-classes-class-schedules-and-class-types)).

**WellnessLiving.** A **Class** is the template, at *Setup > Classes*, and can be duplicated
("Copy of…").
- **The clearest written propagation rule found:** "changes to the schedule affect only future
  sessions, while changes to other settings apply to all instances of the class"
  ([create/duplicate](https://help.wellnessliving.com/en/articles/10561863-create-modify-duplicate-or-delete-a-class)).
- **Schedule fields:** start date, end date or **Ongoing**, days, **repeats every N
  weeks/months**, location, room, price, and publish and unpublish dates
  ([schedule settings](https://help.wellnessliving.com/en/articles/9641801-scheduled-class-settings)).
- **Edit or cancel scopes:** a single day, several days, or all going forward, with optional
  notification. Cancelled sessions can be restored
  ([modify](https://help.wellnessliving.com/en/articles/9641775-modify-cancel-or-restore-a-scheduled-class)).
- **Documented pain points:**
  - Moving one session's start or end time "will automatically remove all the clients from
    the class's attendance list" (same article).
  - Editing a session turns off members' auto-rolling recurring bookings
    ([book a class](https://help.wellnessliving.com/en/articles/9278856-book-a-class)).

### Generic calendar recurrence

- **Google Calendar (UI).** A "Does not repeat / Daily / Weekly on … / Custom" dropdown. Edits
  and deletes ask **This event / This and following events / All events**
  ([help](https://support.google.com/calendar/answer/37115)).
- **Google Calendar (API).** An exception is an edited instance, keyed by
  `recurringEventId` + `originalStartTime`. The docs warn against editing instances one by one
  to get "this and following"
  ([API guide](https://developers.google.com/workspace/calendar/api/guides/recurringevents)).
- **Outlook** offers the same three scopes
  ([help](https://support.microsoft.com/en-us/office/change-an-appointment-meeting-or-event-in-outlook-29b44f7a-8938-4b99-b98d-3efcf45f7613)).
  Graph has no native this-and-following: you end the old series and start a new one, losing
  future per-instance edits
  ([Microsoft Q&A](https://learn.microsoft.com/en-us/answers/questions/693011/update-this-and-following-instances-of-a-recurring),
  semi-primary).
- **RFC 5545.**
  - `RRULE` takes `FREQ`, `INTERVAL` (default 1), `BYDAY`, and `COUNT` *or* `UNTIL`, never
    both. With neither, it repeats forever.
  - `EXDATE` removes an occurrence. `RECURRENCE-ID` overrides one.
  - `RANGE=THISANDFUTURE` extends an override forwards
  ([RFC 5545](https://www.rfc-editor.org/rfc/rfc5545) §3.3.10, §3.8.5.1, §3.8.4.4, §3.2.13).
  - In practice "this and following" is a **split**: `UNTIL` on the old rule, a new series
    from the split date. That this is standard practice is **UNVERIFIED**; it is not a
    requirement of the RFC.

---

## Comparison

| Vendor | Template entity (where) | On the template | On the schedule / series | Recurrence | Edit scopes | Template edit reaches scheduled classes? | Bookings on series change |
|---|---|---|---|---|---|---|---|
| **Mindbody** | Class description (*Services & Products > Classes*) | name, description, image, level, category, prereqs | days ×7 flags, times, staff, location, dates; capacity on the class | days + every N weeks + start/end | all past & future / **from date forward (split)** / date range / one | likely (by id), UNVERIFIED | kept, nobody notified |
| **Rezerv** | Class (*Class > Classes*) | name, description, **duration**, level, image, **pricing plans** | staff, location, facility, capacity, waitlist, publish | none / daily / weekly; end date or **after N** | one-by-one or bulk; bulk delete "from a date onwards" | UNVERIFIED | bulk delete: keep or cancel |
| **Momence** | Class template (*Classes > Class Templates*) | name, description, credit price, cancel-policy override, sales cut-off | teacher, location, time, interval, optional end | every N days, several weekdays, optional end | **template / series / this class**; template save asks all vs from date | **yes** (asks) | UNVERIFIED |
| **Arketa** | Service Type (*Setup > Service Types*) | name, **duration, capacity**, pricing, rooms, eligible instructors | days and times, end or never | weekly; end or never (90-day rolling) | mass edit future / single | **yes, all scheduled** | cancel offers refund and email |
| **Mariana Tek** | Class Type (*Configuration > Class Types*) | name, description, **length** (locked once used) | instructor, room/layout → capacity, class tags → who can pay | one weekday per series; end or never | this / this and all future (single detaches) | name and description yes, length locked | refund on cancel; re-update revives cancelled classes |
| **Glofox** | the class itself (*Manage > Classes*) | everything, slots included | (same object) | weekly slots, start/end | Calendar = one; Manage = future | yes, future | removing a slot cancels its bookings |
| **Walla** | Class Type | description, rules, **plans that pay**, eligible instructors | days, time, duration, room, capacity, instructor and pay | weekly / monthly / once; **no every-N** | this / all future | UNVERIFIED | cancel refunds to original payment |
| **Vagaro** | Menu class (*Settings > Service/Class Menu*) | name, description | instructor, capacity, time | Repeat toggle; daily–yearly, every N | this (unlinks) / series; **no following** | UNVERIFIED | refunds by hand |
| **TeamUp** | Class Type (*Events > Classes > Class Types*) | name, description, category, **default occupancy**, window, price | weekly time slot (days, time, duration, occupancy) | every 1–4 weeks | slot (with **effective date**) / one date (stays linked) | UNVERIFIED | registrations persist, no auto-notify |
| **WellnessLiving** | Class (*Setup > Classes*) | name, description, capacity, … | dates or Ongoing, days, every N, room, price | every N weeks/months/years | single / several / all going forward | **yes** for non-schedule fields | moving one session drops its attendees |
| **This repo** | Class Type (Catalog) | name, description, difficulty, parent | **everything else**, copied onto each class | one weekday, weekly, ≤1 year | one class; series = extend / end / package rule only | **no** (copy at creation) | end: unbooked cancelled, booked listed |

---

## The model the market converged on

**The entities:**
1. **Template.** Identity and defaults: name, description, image, category or level, default
   duration, default capacity, default price or payer rule, default cancellation policy,
   eligible instructors. It lives in a catalogue area of settings. Every vendor that
   documents this keeps it **separate from the timetable**. Glofox, which merges the two, is
   the one exception.
2. **Series (schedule).** A recurrence rule plus the slot facts: days of week (**several per
   series**), time, every N weeks, start, end (date, after N, or never), instructor, room and
   capacity. Mindbody, Momence, WellnessLiving and TeamUp all allow several days or an
   interval in one series.
3. **Occurrence.** The bookable class, which may override anything. Cancellation and
   substitution are acts on one occurrence.

**The UX flow:**
1. **+ Class** on the calendar slot.
2. **Pick a template**, or create one inline (Momence's **+**). Its defaults fill the form.
3. **"Does not repeat" / "Repeat"** with days, interval and end. This is Google's control,
   which every staff member already knows.
4. **Preview** the dates.
5. Create.

**Editing an occurrence that belongs to a series** asks **This class / This and following /
All in series**:
- "This and following" is implemented as a **split** (Mindbody, RFC 5545 practice).
- A one-off change keeps the class linked but marks the field as overridden. TeamUp and
  Mindbody's `RetainScheduleChanges` do this. Vagaro and Mariana Tek detach the class, which
  loses later series edits.

**Bookings are never silently dropped.** The best-documented behaviour (Mindbody, TeamUp) is:
- a time, room or instructor change keeps registrations
- a change that removes an occurrence goes through a cancel that refunds and notifies (Walla,
  Arketa)
- a capacity cut below the number booked is refused or warned about

WellnessLiving dropping attendees on a time move is the cautionary example.

**Template edits** follow WellnessLiving's split. Descriptive fields (name, description,
image) show everywhere live. Operational defaults (duration, capacity, price) reach future
classes only after the admin confirms (Momence: "all, or from a date").

---

## Recommendation for this repo

**Keep what is already right.**
- Materialised classes (real rows a booking can lock).
- A preview before commit, with clashes shown.
- All-or-nothing creation.
- `excluded_dates`.
- Wall-clock times in the Tenant's timezone.
- One **+ Class** entry point with a repeat control.

These match or beat the market. Mariana Tek's revived-cancellations bug and WellnessLiving's
dropped attendees are the failures the preview-and-copy design already avoids.

**1. Make Class Type carry defaults, and call it what it is.** Add optional defaults to
`class_types`:
- duration
- capacity (online, waitlist, buffer)
- credit cost
- Cancellation Window
- Package rule
- image

Picking the type on the class form **pre-fills** them, and each stays editable per class.
Copying at creation stays the rule for operational fields. Name and description already
render live from the type. This is Arketa, TeamUp and Rezerv's model without Arketa's
propagation risk. It does not need a separate "template" entity. A second concept beside
Class Type would be the same mistake `spec-pre-launch-batch.md` §17 warned about.

Optional later step: **"Apply new defaults to future classes from [date]"** on the Class Type
page, previewing the classes it changes, as Momence's template save asks.

**2. Widen the series rule a little, not to full RRULE.** Three changes:
- **Several weekdays** per series (`weekday` becomes `weekdays[]`). Mon/Wed/Fri is one series.
- **Every N weeks** (an `interval_weeks` column, default 1, anchored to `first_date`'s week,
  as TeamUp does).
- **"No end date".** This becomes a rolling horizon, since classes are materialised: a
  `node-cron` job extends open series to *today + H days*, as Arketa's 90-day window does.
  The one-year cap per explicit create stays as the typo guard.

Monthly and daily rules can wait. No yoga vendor leads with them, and Walla ships without
every-N-weeks at all.

**3. Add series-level edit with three scopes.** On a class from a series, **Edit** asks
**This class / This and following / All upcoming in series**:
- **This class** is today's behaviour. Optionally record which fields this class has
  overridden, so a later series edit can skip them (Mindbody's `RetainScheduleChanges`).
- **This and following** is a **split**:
  - set `ended_from` on the old series (or end it at the date)
  - create a new series from that date with the edited template
  - carry the existing classes (and their bookings) **across**, edited in place, never
    cancelled and recreated
  - the old series keeps its history, so payroll and attendance are untouched
- **All upcoming** is the same, with the split at *now*. "All past & future" is not offered:
  Mindbody's rewrite of past payroll is a trap.

Each scope goes through the same **preview**:
- the classes it changes
- the new clashes
- classes whose bookings exceed a lowered capacity (refused, or listed as End series lists
  them today)
- the members to be told

Time, room and instructor changes **keep bookings** and email members, as Walla and Mindbody's
substitution do. A change that removes a date goes through the existing class cancel, which
refunds.

**4. Where things live in the portal.**
- **Class Types stays in Config** (`admin-restructure.md:47`), gaining a **Defaults** section.
  Its list shows how many upcoming series and classes use each type.
- **Picking a template** is the existing Class Type select on the class form. Show the
  defaults it fills, and allow **"+ New class type"** inline, as Momence's **+** does.
- **Duplicate class.** A "Duplicate" action on a class detail page opens the new-class form
  pre-filled with everything except the date. This is cheap and covers the "same class
  again" case without templates.
- **"Save as class type defaults"** from a class form is optional and lower priority. No
  vendor documents it.
- **Series list.** Today the only way into a series is through one of its classes. A
  *Schedule > Series* filter or list, showing each series as "Mon, Wed 19:00 · Vinyasa · until
  31 Dec", gives a place to edit, extend and end without hunting for a class. This is the
  "timetable" view Mindbody and TeamUp have.

**5. Fix the Difficulty drift.** Either add `difficulty` to `classes` and `class_series` and
send it, or remove the picker and the spec line. Today the control silently does nothing.

---

## Open questions for the product owner

1. **Should Class Type defaults ever reach classes already scheduled**, after a preview and a
   date? Or should they only pre-fill new classes? Recommendation: pre-fill only at first,
   and add "apply from date" later if asked.
2. **Which fields belong on the type as defaults?** In particular price (credit cost) and the
   Package rule. `be/CONTEXT.md` § Package rule currently says "never a Class Type default",
   so this reverses a recorded decision.
3. **This-and-following on a booked class.** If the time moves, do booked members stay booked
   and get an email (market norm), or are they offered a free cancel past the window?
4. **Lowering capacity below the number booked across a series.** Refuse, or list the classes
   to resolve by hand, as End series does?
5. **Open-ended series.** What horizon should open series be kept to (60, 90 or 180 days)? And
   does the member app show classes that far ahead?
6. **Instructors.** May they edit a series they own, with any of the three scopes? Today they
   cannot even extend or end one (`admin-restructure.md:381`).
7. **Is a Series list wanted** in the Schedule navigation, or is reaching a series through its
   classes enough?
8. **Is Rezerv the "Reserv" meant?** If a different product was intended, which one is it?
