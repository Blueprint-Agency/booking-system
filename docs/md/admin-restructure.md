# Admin Restructure — Design Decisions

## Overview — Roles, Workspaces, Sidebar Nav

### Role model (two staff roles)

Staff identity is `admin` or `instructor` — a studio's portal has exactly these two roles, ranked admin > instructor.

| Role | Authority |
|---|---|
| **Admin** | Runs the studio. Global catalog + policy owner: creates locations, edits class types, configures all packages and their promotions, promo codes, Global Policy, Marketing and feature flags. Manages Staff (including other admins), Clients, Workshops and Rooms with full read/write — nothing is read-only — and can impersonate a member. Sees every active location of the studio. |
| **Instructor** | Teaching staff. Uses the instructor portal (`/instructor/*`; routes in `be-portal.md` §4) scoped to their own sessions. Cannot reach any `/admin/*` surface. |

- There are no location grants: an admin's accessible locations are all of the studio's active locations.
- The **platform administrator** who operates the super portal is not a studio staff role and is out of scope for this doc.
- See §14 for invitation + archive rules.

### Workspace boundary (global vs workspace-scoped)

Locations are workspaces. Surfaces are partitioned as follows:

| Tier | Surfaces |
|---|---|
| **Global (admin-only)** | Locations CRUD, Class Types, Rooms, Packages → Classes, Packages → Private Sessions, Packages → Workshops & Retreats, Promotions (nested in packages), Global Policy, Staff |
| **Workspace-scoped** | Schedule, Attendance, PT Requests (clients pick a `location_id` at request time — see §9) |
| **Cross-workspace (global)** | Clients — cross-location credits mean a client record spans workspaces; admin sees and manages every client (kebab actions, expiry edits, set-balance, manual adjustments, block/unblock) |

> **Workshops are in two places.** Their days are on the Schedule, where "+ Workshop" makes one and clicking one opens its editor (§7c). Packages → **Workshops & Retreats** lists them all, at every location, with their prices (§7e), and opens the same editor. Each workshop carries a `location_id` chosen in the editor (its days' rooms come from that location), so its days show on that workspace's Schedule.

### Location switcher

- An admin's `<WorkspaceSwitcher />` lists the studio's active locations. It is at the top of the sidebar, **directly above the pages it filters**, with the studio-wide pages under a divider: where it sits is what says which pages it changes. In the icon rail it is a pin that opens the same list.
- Below `lg` there is no sidebar: an Admin has a **bar along the bottom of the screen** with **Schedule**, **Attendance** and **More**, which opens the whole menu as a drawer. What waits on the pages in the drawer is counted on More. The switcher is in two places:
  - **In the drawer**, above the pages it filters as on desktop, so the location can be changed from any page. Picking one there leaves the drawer open, to go on to a page; the counts beside the pages follow it. Escape closes the list before the drawer, and Add and Manage locations open over the drawer and return to it.
  - **In the top bar, only on the pages that follow it** (`followsLocation` in `nav-items.ts`: Schedule, Attendance, PT Requests, ClassPass, Rooms), where it says whose page this is with the drawer closed. Every other page shows the studio's mark there.
- It is a dropdown with a single location too: Add and Manage locations are in it, and nowhere else in the menu.
- **An instructor has no switcher.** Their schedule and check-in have always covered every location; their PT Requests do too, each row naming its location when the studio has more than one, and their counts are studio-wide to match.
- The sidebar has **no "Locations" entry**: locations are managed from this list's "Manage locations".
- The active location is global state, persisted in localStorage under `rt.activeLocationId`. All workspace-scoped pages (Schedule, Rooms, Attendance, PT Requests) read it directly — there are **no per-page LocationFilterChips** and **no CheckinLocationPill**.
- Dropdown contents:
  - List of the studio's active locations (current marked).
  - "+ Add location" and "Manage locations" (modal CRUD reusing `LocationFormDialog`).
- `LocationGate` (cold start guard):
  - Admin with zero active locations → "Add your first location" CTA card.
  - Anyone else with no location to open → "No workspace access — contact an admin" empty state.
  - Otherwise pass-through.

### Account menu and My profile (topbar)

- The topbar's right-hand button shows the signed-in staff member's own **Profile picture**, or their initials when they have none (`photo_url` on `/portal/auth/me`). It opens the account menu: **My profile**, **My leave** (an admin's; an instructor's is on their menu) and **Sign out**.
- **My profile** goes to `/admin/profile` for an admin and `/instructor/profile` for an instructor. An admin who also teaches is still an admin, with one staff row and so one picture: they use `/admin/profile`.
- `/admin/profile` (#468) shows the admin's name, email and role, read-only (an admin edits their own details from the Staff page), and the **Picture** field. The instructor's profile page carries the same Picture field above their bio.
- **Picture field.** Upload (or Change) picks a photo; the browser opens it in a framing dialog, where the staff member drags it and zooms (up to 4×) until the circle shows what they want. **Use picture** draws the framed square onto a 512×512 JPEG in the browser and uploads it to `POST /portal/profile/photo`; the server only checks type and size. **Remove** calls `DELETE /portal/profile/photo` and the initials come back. A refusal shows the API's own sentence. The topbar picture changes at once. The field only ever acts on the caller's own picture: no portal control changes anyone else's.

### The studio's clock

Every date and time in the staff portal, and every time an admin or instructor types into it, is read on **the studio's time zone** (`tenants.timezone`), never the browser's. An admin travelling abroad, or a Platform administrator acting as the studio, who schedules a 19:00 class makes a 19:00 class at the studio, and the instructor and the member read it at 19:00. The zone arrives with the slug lookup the proxy already makes, through the brand object the root layout provides (`useStudioZone`); no new endpoint or header. Three modules in `fe-portal/src/lib` take it as an argument and are the only way a date reaches the screen: `studio-time.ts` (the rules), `formatters.ts` (printing) and `local-day.ts` (the day an instant falls on, and the instants a day spans).

- **A day** is the half-open window from the studio's midnight to the next midnight, so 23 or 25 hours on a daylight-saving change. The schedule's day, week and month views and its List (the Admin's and the Instructor's), the leave calendar and every date-range filter (Finance, Teaching log, Receipts) open and end on the studio's midnights, and "Today", "This week" and "This month" are the studio's.
- **A typed wall time** (a class, a private session, a workshop day, an early-bird cutoff, a corporate session) is the studio's wall clock, turned into an instant through the zone's rules on that date: one in a spring-forward gap lands an hour later, one that occurs twice takes its first occurrence. A picked day (a package's expiry, a promotion, a promo code's last day, a manual finance entry) runs to the studio's midnight or the last instant of the studio's day.
- **A plain date** (a leave day, a birthday, a series' first date) names a day, not a moment, and reads as that day in every zone.
- **No studio, no clock.** The super portal's own hostname has no zone and reading one is an error, never UTC; a zone this browser does not know shows a notice in place of the app rather than a blank screen.
- **How long ago** ("Active 3 hours ago") is elapsed time and the same on any clock.

### Page layout

Every staff page looks and measures the same, from a phone to a wide monitor:

- **Full width.** The shell's padding is the only margin: a page never sets a width of its own (`page-layout.test.ts` holds it to that). What fills the width is the layout inside: lists as tables (`DataTable`), forms in `FormSection`s (the name beside the fields) with their fields in a `FieldGrid`. No text box runs the width of the screen.
- **No descriptions.** A page is its title and its actions, and a section its title: labels, column names and empty states have to say what a thing is. What stays is a hint under one field, where the label can't carry it (a unit, what blank means), and what a dialog's action will do before it is done.
- **One component for each part** (the studio owner's standard, January 2027; `portal-standard.test.ts` holds the source to it). From the top of a page down:
  - **Header:** `PageHeader`. The way back, named for the page it goes to ("Customers"); the page's name, in sentence case and the same as the menu's; on a page about one thing, a line of facts, and about one person, their picture before their name; then what can be done to the whole page, the main action last and the only filled button. No line under it. A tag stands beside the name only for an exception (cancelled, archived, blocked).
  - **Tabs:** `UnderlineTabs`, for the parts of a page or the stages of its list, where what can be done to a row changes with the stage (Pending, Scheduled; Active, Archived). One row a page. A count is a plain number, left out while it is not known or could not be read.
  - **Filters:** `FilterBar`, one row straight over the list: the period (`PeriodControl`), a search (`SearchField`), then dropdowns (`FilterSelect`) whose resting choice says what they filter ("All entities"). Under it, how many are listed and Clear filters (`ListCount`). Actions on what is shown, such as Export CSV, are at the row's far end. On a phone the dropdowns open from a Filters button. `Segments` is for the same data drawn another way (Day, Week, Month, List), and, inside a tab, for a list in two or three parts, each with its count (Current 2, Past 3).
  - **Lists:** `DataTable`, with headings, in a `TableCard`. A row with a page of its own is opened by its name (`RowLink`); one without opens its details under it (`RowToggle`, `RowDetails`), or in a centred dialog where there is much to read and do (`RowButton`, `RowChevron`, as on the customer page), never in a side drawer. Such a dialog is `FactRows`: a line to each fact, with what changes it at the line's end (`FactAction`). What can be done to a row is in words at its end (`RowActions`). On a phone a row is its name and its figure, with the rest on lines under the name and its actions under those.
  - **Tags:** `StatusTag`, whose words and colours are in `lib/status.ts`: green done, amber waiting on someone, red ended or refused, grey nothing to do. Only for a state somebody may act on, in a Status column or beside a name. A fact (a format, a level, a role, an Entity, "Trial") is words in a column or a second line.
  - **Nothing, waiting, wrong:** `EmptyState` is one sentence where the rows would be. `ContentLoading` holds the place under the app's one spinner, with the header and tabs in view; a list read again stays and dims. `LoadFailure` says what didn't load. `Notice` is a warning (amber) or a refusal (red) in a page.
  - **Questions:** `confirmAction` asks in a dialog, never the browser's own box. It belongs to the page it was asked on: leaving that page, by Back too, answers it no.
  - **Saving from a row:** `useRowBusy` holds back a second press on the same row, never one on another row. It asks any question first and switches the button off only after a yes. Focus goes back to the button or, when its row has gone, to the tab the list is under.
  - **Names of row buttons:** each says its row to a screen reader: "Archive Studio Two".
  - **Buttons** say the action and the thing ("Add package", and "Restore" for what was archived), with no icon beside the words.
- **Kept as they are:** the attendance table with its filter pills and its status words, the class buttons over it, and the calendar's layout and colours.
- **One type scale** (the studio owner's design, January 2027), set in `globals.css` and named for what the text does. No other size can be written (`type-scale.test.ts`).

  | Class | For | Size and line |
  |---|---|---|
  | `text-title` | The page's name, one a page; the figure a card is there for | 22/28 |
  | `text-base` | What leads: a section's or a dialog's heading | 16/24 |
  | `text-sm` | The body: names, times, amounts, table cells, field labels, buttons, tabs, values | 14/20 |
  | `text-xs` | What supports it: second lines, hints, heads of columns | 12/16 |
  | `text-label` | Tags, counts, initials, the calendar's grid, the tab bar | 12/16 |

  It is the same on a phone as on a desktop: a phone that set its own a step larger filled its screen with them ([why](./research-staff-phone-layout.md)). Two things differ on a phone: what is typed in a field is 16px, so that an iPhone does not zoom into it, and words that are pressed, or say what went wrong, are 14px even where a desktop has them at 12 (not the tab bar, the calendar or a count). A shared part that a page can give spacing to keeps its desktop class plain and marks a phone's `max-md:`, so that the page's takes its place (`overrides.test.ts`).
- **One set of phone measures**, named in `globals.css` and set nowhere else: change one there and every page follows.

  | Name | For | Size |
  |---|---|---|
  | `gutter` | The edge of a page, and of a row that runs edge to edge | 16px |
  | `part` | Between one part of a page and the next | 16px |
  | `tool` | How tall a button is drawn; it is pressed at 44px (`press-area`) | 40px |

  A field, and a button standing in a row of fields (Filters beside a search), is 44px. Controls in a row stand 8px apart, and 4px where they belong together. A row of a list is as tall as its words with 12px above and below, never a height of its own. The top bar is 56px and the tab bar 64px.

- **Three weights.** Semibold for what leads (titles, a row's name and its amount, the chosen tab), medium for labels, buttons and headings of columns, regular for the rest. No bold, no capitals, no wide spacing. Facts side by side are joined by commas, and a missing value is "–".
- **One spacing step and one radius a role.** Spacing steps by 4px on a phone, where a page's edge is 16px, and by 3.6px wider. A control is 12px round, a card, a dialog or a sheet 16px, a pill fully round. A card has a border and no shadow; only what floats (a menu, a dialog) has one.
- **A thumb can hit it.** On a touch screen, whatever its width, every button and typed field answers at least 44px and every typed field is set at 16px or more, so focusing one never zooms an iPhone. `globals.css` floors them in one place (the 90% root makes `h-10` 36px); a mouse keeps the compact sizes. On a phone a button is drawn 40px and an attendance filter pill 36px, both pressed at 44, and standing far enough apart that one button's press doesn't meet the next's. A link drawn as a button takes `pointer-coarse:min-h-tap`, a name in a line of text `tap-area`.
- **Nothing is missing on a phone.** A list that drops its columns says what they said on the row itself: a transaction its type and how it was paid, a receipt its kind and the member's email, a customer when they joined. Names, titles and emails wrap rather than being cut, since a phone has no hover to read the rest with.
- **The main action stays on screen on a phone.** Below `md`, a long form's Save or Create, with its Cancel or Reset, is pinned to the foot of the screen while the form is scrolled (`FormActions`): new class (Repeat weekly too), the class, private session and corporate session editors, the workshop editor, corporate package, promo code, Global Policy, Business details and an Instructor's profile. One bar a page, on screen only with its own form or card, above the Instructor's tab bar and the home bar. It goes back to the end of the form while a text field is typed in, and an error shows just above it. A dialog long enough to scroll keeps its footer in view the same way. Not pinned: a short form that is one section of a page (PayNow's WhatsApp message, the Private Sessions booking window, Request leave), a destructive action (Cancel class), and anything from `md` up.

### Dropdowns

Every dropdown in the staff and super portals is a `SelectMenu` (`components/ui/select-menu.tsx`), which draws its own list. A native `<select>` leaves the list to the browser, so `npm run check` fails on one (`native-selects.test.ts`, with a list of documented exceptions that is empty). That includes the country picker of a phone field (`PhoneCountrySelect`).

- **An option** is a `label`, with an optional `detail` under it, a `trailing` figure on the right (a price, the dates a period covers) and a `group` heading. A `disabled` option is shown greyed, with its reason as the `detail` where there is one (a package that cannot pay).
- **Search.** A list of 10 options or more has a search box, matched against label and detail; `search` turns it on or off. On a touch screen it waits to be tapped, so the keyboard doesn't come up over the list.
- **Group headings** stay at the top of the list, under the search box, while their group scrolls, and the row the keyboard is on is never left under one. A search keeps the heading of every group with a match.
- **Placing.** The list opens under its trigger, or over it near the foot of the screen, and is never cut off by a dialog, a drawer or a scrolling panel. Escape, or a press on a dialog's backdrop, closes the list and leaves the dialog.
- **Nothing chosen.** Text such as "Select…" is the `placeholder`, not an option, so a pick can be changed but not emptied. Where nothing is an answer (All entities, No room, Not set) it is an option of its own.
- **Forms.** `required` stops the submit, says so under the field and moves the focus there. A pick counts as a change to the dialog it is in.

### Sidebar structure

The admin's sidebar keeps what the front desk uses all day in view, and folds the rest into four groups that open one at a time. The group holding the page in front opens by itself, and the open one is kept for the tab. **A closed group shows the total waiting inside it**, so folding never hides work. In the icon rail a group opens as a panel beside its icon.

**Visual layout** (top to bottom):

- **At the active location**, under the location switcher: **Schedule, Attendance, PT Requests, ClassPass, Rooms**. Every page the switcher filters is here, and nowhere else in the menu. All are filtered by `activeLocationId`; flipping the switcher reloads them. **PT Requests is location-scoped** — clients pick a `location_id` at request time, so the triage queue shows only the active location's requests. **ClassPass** (#407, `/admin/classpass`, admins only) is right under PT Requests: its bookings and review queue, and its badge, are the active location's; its Setup tab is where the studio sets up the import — see §21. **Rooms** is set up once like the pages in Settings, but each location has its own.
- **Across the studio**, under a divider: **Customers, Corporate Requests**. **Corporate Requests is not above the divider** — a request records no `location_id` until it is scheduled, so there is nothing for the switcher to filter it by.
- **Money** (folds): Finance (§20), PayNow payments (§22), Partial payments (§23), Receipts (§24).
- **Packages** (folds): Class Packages, Private Sessions, Workshops & Retreats (§7e), Corporate Packages, Merch, Promo Codes: what the studio sells, shared across locations. Merch is shop-floor stock (mats, props, apparel) rather than catalogue governance, but like the rest of Packages it is managed by admins. A Promo Code crosses products, so it has a page of its own (contrast a Promotion, which belongs to exactly one product and is edited there).
- **Team** (folds): Staff, Leave. **Leave** is the queue of every staff member's requests, each labelled with the applicant's role, where any admin decides any request, their own included. **My leave** (`/admin/my-leave`) is personal, so it is in the account menu: the admin's own balances, request form, documents and history, the same page instructors have at `/instructor/leave` (#315).
- **Settings** (folds): Class Types, Entities, Global Policy, Business details, PayNow settings: set up once and changed now and then, and the same for every location. **Business details** (#391, #398, `/admin/business-details`, admins only) holds the studio's **Logo** (PNG or JPG, up to 2MB; a PNG up to 2 million pixels, a JPG up to 4096 × 4096; saved the moment it is picked), which takes the place of its initials and name in the portal's menu and sign-in, heads the member app (its top bar only, not the sign-in photo), and is drawn on its emails and Receipts; and sets what the studio's business documents say about it: first its **Business name** (required), the name it trades under, then the registration number, address and footer note its Receipts print, and the Receipt number prefix (default `R`), with a live preview of the number the next Receipt will take under the prefix being typed. A save applies to Receipts issued afterwards; earlier ones keep what they were issued with. The super portal's New studio form takes the same fields, optional: its "Domain name" field is `tenants.name`, the platform's own label, and a blank Business name is that Domain name. **Instructors are merged into Staff** — the Staff page has **Admin** and **Instructors** tabs. "+ Invite staff" (Admin tab) invites a staff member, and its role picker offers only Admin and Instructor; "+ Add instructor" (Instructors tab) routes to the instructor creation flow (which still captures bio and eligible class types, and no photo: the instructor sets their own picture). Instructor rows link to their detail page. There is no separate "Instructors" sidebar item.

**The instructor's menu** is five pages with nothing folded: **Schedule, Attendance, PT Requests** (with Manage PT sessions), **Teaching log, My leave**. Their profile is in the account menu. From `lg` it is the sidebar; below that it is a **tab bar along the bottom of the screen**, with no drawer, because an instructor is on a phone between classes and every page should be one tap away.

`NavItem.group` is what says the location switcher filters a page: `"Location"` does, every other place doesn't. It is distinct from `NavItem.scope`, which only governs role visibility (admin vs instructor). The build-order below is the recommended *setup* sequence, not the visual order.

**Building Blocks** (set up first — prereqs for everything else):
1. Class Types  *(locations are managed from the location switcher)*
2. Instructors
3. Rooms — physical spaces per location (name + capacity). Required when scheduling a class, workshop day, or PT session; the scheduler blocks two sessions sharing a room at overlapping times.

**Policy:**
4. Global Policy — cancellation cap (applies to all clients across all session types)

**Packages + Policies** (configure before creating scheduled sessions):
5. Classes — credit bundles and unlimited memberships, any of them a trial (+ promotions)
6. Private Sessions — PT packages (+ promotions)
7. Workshops & Retreats — multi-day workshops and their prices (§7e); each picks its own location

**Schedule:**
8. Schedule
   - **Timetable** — unified calendar view of all sessions (classes + workshops + PT) scoped to the active workspace
   - **Create Schedule** — every flow starts by arming the grid and clicking a slot (§7f):
     - Class instance (class type, instructor, date/time, duration, capacity, credit cost)
     - Workshop — the slot becomes the first day of a new workshop in its editor (§7c)
     - Corporate session (via corporate request picker — see §9b)
     - PT session (via PT Request triage — see §9)

**Operations:**
9. PT Requests (replaces Instructor Availability — see §8/§9)
10. Session Detail Pages (class / workshop / PT)
11. Check-in
12. Cancellation & Refund Mechanics
13. Inbox — not being built
14. Roles & Invitations

**Clients & Content:**
15. Clients
16. Emails (a switch per email)
17. Waivers — not being built

**Completed this phase:**
- 14. Roles & Invitations
- 15. Clients (list, profile, credit balance, history, manual adjustments)
- 16. Emails: a switch per email, through the admin API only (#467); the template editor is deleted; see §16

**Next phase (see §19):**
- Dashboard
- Reports
- Audit log
- Referrals
- Instructor portal

**Out of scope:**
- Settings (studio profile, branding, operating hours)

---

## 1. Locations (Workspaces)

**Surface:** The location switcher (`<WorkspaceSwitcher />`, see Overview) → "Manage locations" modal. **Admin-only.** There is no sidebar entry for Locations.

Locations are the workspace boundary — every scoped surface (Schedule, Rooms, Attendance, PT Requests) reads `rt.activeLocationId` from localStorage and renders only data tied to it.

**Fields per location:**
- Name
- Address
- Google Maps link
- Phone number

**Modal behaviour:**
- A table of the locations (name, address with its map link, phone) in two tabs, Active and Archived; an archived one offers Restore and Delete.
- "+ Add location" opens the shared `LocationFormDialog`.
- Cold start (zero active locations): admin sees the "Add your first location" CTA card via `LocationGate`.
- **Edits wait for the full list.** The signed-in staff payload lists each location without its phone number or Maps link, enough for the workspace switcher; the admin locations read (`include_archived=true`) has every field. The modal and the Locations page list, edit, archive and restore only from that read. While it is loading they say so; if it failed they show an error line with Retry and offer none of those actions (Add stays, and the switcher keeps working from the short list). The update helper also refuses a row the full list did not give, so a blank phone and Maps link can never be saved over the real ones (#496).

**Deletion rules:**
- **Hard delete** — only if zero linked data exists across all tables (location has never been used).
- **Soft delete (archive)** — if past data exists but no upcoming or ongoing sessions. Archived locations appear at bottom of list with Restore option.
- **Blocked** — if the location has any upcoming or ongoing classes, workshops, or private sessions.
- **Warned, not blocked** — if live Unlimited Plans call the location home, archiving asks for confirmation naming how many members it strands (`GET /locations/:id/live-unlimited-count`). Both archive buttons — the Locations page and this modal — warn identically, because the check sits in `archiveLocation` in the workspace context.

---

## 2. Class Types

**Sidebar position:** Top-level building block item. **Admin-only** (global catalog).

**Purpose:** Shared catalogue of session types (e.g. Chair Yoga, Vinyasa Flow, Aerial Yoga). Used as a dropdown when creating a class/workshop/PT session, and as a multi-select on instructor profiles to indicate teaching eligibility.

**Fields per class type:**
- `name`
- `description` — short blurb shown to clients on `/classes` and workshop cards.
- `parent_id: string | null` — single-level hierarchy. A class type may have a parent, but a child cannot itself become a parent (depth capped at 1). Rendered as a tree on the catalog page.
- `difficulty: "general" | "beginner" | "intermediate" | "advanced"` — defaults to `general`.

**Difficulty is the class type's, not the class's.** It is stored on `class_types.difficulty` and set on the class type's form; every class of that type shows it, and scheduling a class or a weekly series does not ask for one. To run the same style at two levels, make two class types (or two sub-types).

**Deletion rules:**
- **Hard delete** — only if zero linked data (class type has never been used).
- **Soft delete (archive)** — if past data exists but no upcoming or ongoing sessions reference it.
- **Blocked** — if any upcoming or ongoing session uses this class type. Parents are also blocked while any child still has linked data.
- Archived class types appear at bottom of list with Restore option.

**Entity (#557).** Every class type belongs to an Entity (`be/CONTEXT.md` § Entity). The class type dialog has an **Entity** dropdown on a top-level type, defaulting to the studio's first, with "+ New entity". Picking a parent hides the dropdown and shows the parent's Entity read-only: a sub-type shares it. Changing a top-level type's Entity (with its sub-types) first shows "N upcoming classes and M bookings are reached; nothing is cancelled" (`GET /class-types/:id/entity-preview`); the move itself cancels no booking. Each row and parent group shows its Entity as a badge once the studio has two or more.

---

## 3. Instructors

**Sidebar position:** Top-level building block item.

**Fields per instructor:**
- Name
- Profile picture (shown, never edited here)
- Bio
- Phone number
- Email
- Eligible class types (multi-select from the shared Class Types catalogue)

**All fields but the picture are editable.** A Profile picture is set only by its owner: the instructor on their own profile page, an admin on their own **My profile** page (#468). No admin can upload, replace or remove anyone else's, and **Add instructor** takes no photo. The staff dialog shows the person's picture read-only, with "Only {first name} can change this picture." (on the admin's own row, a link to My profile instead). Pictures also show on the staff list, and members' pictures on the customers list and profile, the check-in desk, the PT and corporate request drawers and class rosters, each with initials when there is none.
No location assignment in v1. No pay rate in app (handled externally).

**Page behaviour:**
- Instructors list: cards/rows with an "Add instructor" CTA.
- Clicking an instructor opens a dedicated page (`/admin/instructors/[id]`) with full profile and editable fields.
- Archived instructors shown at bottom of list with "Archived" badge + Restore button.

**Deletion rules:**
- **Hard delete** — only if zero linked data exists across all tables (instructor has never been assigned to any session).
- **Soft delete (archive)** — if past data exists but no upcoming or ongoing sessions. Archived instructors appear at bottom of list with Restore option.
- **Blocked** — if the instructor has any upcoming or ongoing classes, workshops, private sessions or corporate sessions, leading or supporting. The archive dialog lists each with a link to it, to hand over or cancel first.

---

## 3b. Rooms

**Sidebar position:** Top-level building block item (under "Building Blocks", beside Instructors). Location-scoped, so workspace-aware.

**Fields:** name, capacity (whole number ≥ 1). A room belongs to exactly one location and cannot be moved between locations after creation.

**Where it's used:** Every scheduled session — a class, a workshop day, or a PT session — is assigned a room. The room dropdown in each scheduling form is filtered to the chosen location's rooms.

**Clash validation:** The scheduler hard-blocks creating or rescheduling a session into a room that already has another **active** session at an overlapping time, checked across classes, workshop days, and PT sessions together (a physical room hosts one thing at a time). The error names the conflicting session(s).

**Capacity is reference metadata** — it does not cap a session's online/waitlist/buffer booking capacity.

**Deletion rules:**
- **Archive** — allowed when no upcoming active session references the room. Archived rooms appear at the bottom with a Restore option.
- **Blocked** — if any upcoming active class, workshop day, or PT session uses the room.

---

## 4. Global Policy — Cancellation (Class + PT)

Single source of truth for client-initiated class and PT cancellation. Workshops and package purchases are non-refundable and not cancellable by the client (see §7c, §12).

**Cancellation Cap:**
- A switch, **"Limit refunded cancellations"** (#318). On (the default), the two values below apply. Off, every cancellation made in time returns the credit, however many; the count and cycle fields are disabled and the summary reads "No cap — every cancellation made in time returns the credit." Cancellations are still recorded while it is off, so switching it back on counts the ones already inside the cycle — the page says so beside the switch.
- Admin sets two values: maximum number of cancellations + cycle duration. A new studio starts at 10 cancellations per 30 days.
- Applies universally to all clients — no per-client customisation.
- Cap covers **class + PT bookings together** (one shared bucket).
- Cap counts **cancellations only** — no-shows do not count toward the cap (no-shows already self-punish via full forfeit).

**Time Window:**
- Admin sets two values:
  - **Class cancellation window** (e.g. 12 hours before class start)
  - **PT cancellation window** (e.g. 24 hours before session start)
- Cancelling inside the window forfeits the credit/session regardless of cap state. A member can always cancel a class until it starts: inside the window it is a **late cancel** — it goes through, keeps the credit and counts toward the cap. A PT session cannot be cancelled by the member inside its window. The class window is studio-wide; no class carries its own (the per-class window of #313 was removed).

**Refund rule (combined cap + window):**

| Within cap | Outside window | Result |
|---|---|---|
| Yes | No (i.e. early cancel) | **Full credit/session refund** |
| Yes | Yes (i.e. late cancel) | Forfeit |
| No | No | Forfeit (cap blocks the refund, not the cancellation) |
| No | Yes | Forfeit |

- Cancelling a class is **always allowed** until it starts — the cap and window only gate whether the credit is returned. With the cap switched off, "Within cap" is always Yes.
- All-or-nothing: full refund or zero. No partial refunds.
- Cycle resets per the configured duration; both cap counter and refund eligibility reset together.
- A member's own cancel has no per-booking override. A **staff cancel** of one booking (§12, #320) is not judged by this table at all: the staff member chooses Return credit or Keep credit every time, and it never counts toward the member's cap. Its `cancellations` row still records, truthfully, whether it came inside the class's window.

**No-show:**
- Hardcoded full forfeit. Not configurable. Does not count toward the cap.

**Class waitlists:**
- A switch, **"Let members join a full class's waitlist"**, saved with the rest of the page. Off, a full class just reads Full, and a line from before still promotes (spec-waitlist §8). It has no page of its own: the old Features page (`/admin/feature-flags`) redirects here.

---

## 5. Classes (Config Page — Packages Only)

**Purpose:** Pre-requisite config. Admin sets up class packages here before any class sessions can be created on the Schedule. No scheduling happens here. **Admin-only.**

**Cancellation policy lives in §4 Global Policy — not configured here.**

**Every package belongs to an Entity** (Packages → Classes, Packages → Private Sessions and Packages → Corporate alike; `be/CONTEXT.md` § Entity, `be-portal.md` § Package Entities). Each package form opens with an **Entity** dropdown that starts on the studio's first Entity and offers "+ New entity", which creates one in place (`POST /portal/admin/entities`) and selects it. Each card names its Entity, and the list has an Entity filter that is hidden while the studio has one. Editing a package and choosing a different Entity first asks the move preview how many members hold it and says so ("N members hold this package. It moves with it, and nothing is cancelled."); Save waits for that answer. A package in an Entity that has been archived cannot be unarchived until it is moved to a live one.

`ClassPackageKind = "credit_bundle" | "unlimited"`, each with an `isTrial` tick. The page lists credit bundles, then unlimited memberships, each group with its trials first.

### 5a. Trials (a tick on a package, once per member per type)

A trial is not a kind of package (`be/CONTEXT.md` § Trial). The class package form (Credit bundle / Unlimited) and the PT package form (1-on-1 / 2-on-1) each carry a **Trial** checkbox under the type choice. It is taken on create only (`is_trial`): editing a saved package shows the tick disabled, with "Can't be changed once the package is created." A trial needs a description, as the old Trial Pass did. Its card carries a **Trial** badge, on the Classes page and on Private Sessions alike, and a member's held Unlimited or PT trial shows a Trial badge beside its kind on their profile.

The rule the server keeps: a member may buy one trial of each Trial Type (group, 1on1, 2on1) per Entity, ever, and only while new to that type there. An Admin may still comp a trial to a member who has held other packages, but not a second one of the same type in the same Entity.

The old **Trial Pass** section, and its "Multiple active trial passes" warning, are gone: a studio may sell several trials (a group one and a 1-on-1 one, say), and members see each in its own tab.

### 5b. Credit Bundle package fields
- `name` (e.g. "5-class pack")
- `credits` — number of credits
- `price_sgd`
- `validity_days` — days from purchase date
- Active / Archived toggle
- `promotions: Promotion[]` (see §5d)

### 5c. Unlimited package fields
- `name` (e.g. "Monthly Unlimited")
- `duration_months` (e.g. 3, 6, 12) — whole calendar months
- `price_sgd`
- Active / Archived toggle
- `promotions: Promotion[]` (see §5d)

### 5d. Promotions (shared shape across Classes + Private Sessions)

`class_packages` and `pt_packages` each carry `promotions: Promotion[]`. Promotions are nested in the package editor — there is no separate Promotions page. Quick-add via "+ Add promotion" in the package dialog.

**Promotion shape:**
- `id`
- `label` — admin-facing name (e.g. "May Day 25% off")
- `starts_at`, `ends_at`
- `mode: "percent" | "price"`
- `percent: number | null` — used when `mode = "percent"`; quick-pick buttons offer 10 / 25 / 50, but any 0–100 value is allowed.
- `price_sgd: number | null` — used when `mode = "price"`; explicit special-price override.

**Resolution: best-price-wins.** At purchase time the system evaluates every promotion whose `[starts_at, ends_at]` window contains `now` and applies the one yielding the lowest effective price. Deterministic tie-break on lowest `id` alphabetically. Multiple promotions may stack as candidates — only one wins per purchase.

**Surfacing:**
- A trial carries promotions like any package, evaluated identically.

---

## 6. Private Sessions (Config Page — Packages Only)

**Purpose:** Pre-requisite config. Admin sets up PT packages here before any private sessions can be created. No scheduling happens here. **Admin-only.**

**Cancellation policy lives in §4 Global Policy — not configured here.**

**PT Package fields:**
- `name` (e.g. "5-session 1-on-1 pack")
- `session_type` — `1on1` or `2on1` (dropdown)
- `sessions` — number of sessions
- `validity_days` — how long a purchase lasts, in days. **Required**, 1..3650, set beside `sessions` in the editor. A purchased package expires at purchase time plus this figure, through the same helper a Credit Bundle uses. Editing it moves **future sales only** — a package already sold keeps the expiry it was stamped with. There is no "never expires": a null expiry means Dormant and only an Unlimited Plan can be that.
- `price_sgd`
- Active / Archived toggle
- `promotions: Promotion[]` — same shape and best-price-wins resolution as §5d.

The catalogue list shows each package's session count and validity.

**Booking config:**
- `min_book_in_advance_days` — the soonest a client may propose a PT session, in days after today (default 3).
- `book_in_advance_days` — the latest, in days after today; also how long a pending request waits before it expires.
- A minimum above the maximum is refused (`min_book_in_advance_after_max`); the page says so before saving. Both are edited in Global Policy ("PT booking window"), not here.

**Staff notes to the member** (PT Requests queue, the session's page, the instructor's queue and session page):
- **Cancel** opens a dialog saying what happens to the sessions held, with an optional **Reason** (500 characters) the member reads on their booking (`cancel_note`).
- **Schedule** offers an optional **Note to the member** only when the date and start chosen match none of the member's proposed slots (`schedule_note`), to say why.
- The request's details show both to staff.

---

## 6b. Merch (Config Page — Packages)

Studio goods surfaced in the member app at `/merch`. **Admins** manage them — see `be-portal.md` §`merch.ts` for the route surface.

- Fields: **Title, Description, Price (SGD), Photo** (JPG/PNG/WebP, max 5MB, stored in R2). Nothing else: no stock count, no location, no promotions, no Promo Code scope.
- **Archive** hides an item from the member app and refuses new checkouts; **Delete** is permanent and stays available because nothing references a merch row — a member's purchase history keeps its own frozen title and amount.
- Members pay online via Stripe and **collect the item in person**; the member app says so above the grid. There is no fulfilment state to tick off — the front desk works off the member's `/account/merch` purchase history.
- An admin can also sell one item from the customer's page (§15b, **Add sale**): it is the same Merch Order in the same history.
- Not in this page: who bought what. A staff-side orders view is deliberately out of scope for now.

---

## 7. Schedule

### 7a. Timetable

- Google Calendar-style unified view of all classes, workshops, and private sessions **scoped to the active workspace** (`rt.activeLocationId`). Switching location re-renders the calendar.
- Admin navigates by day / week / month, or switches to **List**.
- From `md` up **Add class, Add workshop, Add corporate session** and **Add PT session** are beside the title, and the filters are a row of their own under it, always in view.
- **On a phone** (below `md`; an Instructor's schedule too) one row of controls sits over the grid: the arrows, the date in short ("Sat, 2 Jan", with the year only when it is another), **Today**, the view as a menu that says the one in use, and **Filters**, an icon with how many are on, which opens them in a dialog with **Clear**. Under 375px the date leaves out the weekday, which the strip of days shows; where the row still doesn't fit, as at 320px, Today, the view and Filters take a second. **+ Class** and **+ PT Session** are beside the title, **+ Workshop** and **+ Corporate** under the ⋮ beside them. In day view the strip of days is the grid's own header, and its hours start in the top third of the screen.
- **On a phone only the grid scrolls** in the day and week: the page is one screen (`data-fills-screen`), and the grid takes the height the bars leave, with the legend after its last hour. On a screen under 500px tall, as a phone held sideways, the page scrolls instead, the grid is as tall as its hours, and the week's names stay under the top bar. **Pick a slot… Cancel** stands over the grid's foot, just above the tab bar: nothing moves as it comes and goes, the last hours scroll clear of it, and it stays until a slot is picked or Cancel.
- **Where the day and week grids open** (`lib/schedule-opening.ts`; an Instructor's schedule too): showing today, about an hour before now on the studio's clock, or earlier to take in the start of a session still running, with now kept on screen; any other range, just before its earliest session. Once per range shown, and never after staff have scrolled. While sessions today are below the fold, an "N later today" button scrolls to them.
- **List view** (`components/schedule/schedule-list-view.tsx`, `lib/schedule-list.ts`): one month at a time (the arrows step a month, the heading names it), laid out in its weeks, Monday to Sunday and cut to the month at either end. Each week is a section that opens and closes, headed by its dates and how many sessions it holds; inside, the days that have something on, each row with the time, name, instructors, location, booked/capacity, waitlist and a Cancelled badge, its kind told by its colour (the grid's tint and left stripe, explained by the legend). A click anywhere on the row opens the same page as the grid's block (a row's own action, such as an Instructor's Cancel, keeps its click). In the month holding today the weeks already over start closed; any other month opens whole. The Type and Instructor filters narrow it like the grids. The view rides in the address (`?view=list`) like the others, and arming a "+" from it opens the week grid to pick the slot. An Instructor's My schedule has the same List, with Cancel on a class they lead.

**Filters (no Location filter — workspace is global now):**
- Instructor — dropdown of all instructors
- Type — All / Class / Workshop / Private Session
- Date — date picker to jump to a specific date

**What influences the timetable:**
- Admin creates a class instance → immediately appears on the Schedule timetable AND occupies that slot on the assigned instructor's calendar.
- Admin creates a workshop from the Schedule's "+ Workshop" (§7c) → each `WorkshopDay` auto-renders on the Schedule timetable as one tile with a `Day N/M` chip.
- Admin (or assigned instructor in a later phase) schedules a PT session from a PT Request (§9) → confirmed session appears on the Schedule timetable AND occupies that slot on the instructor's calendar.

**Admin-initiated cancellation:**
When admin cancels a class, workshop, or PT session from the Schedule, all booked clients automatically receive a full refund — regardless of cap, window, or any other rule. No exceptions.

- **Class cancelled by admin** → full credit returned to each booked client's package. In-app, automatic.
- **PT cancelled by admin** → full session returned to client's PT package. In-app, automatic.
- **Workshop cancelled by admin** → nobody is refunded automatically (#272). An admin refunds each paid place from the member's page (Packages, Workshops), and the bell lists the unrefunded ones (`workshop_cancelled_unrefunded`). A place whose member attended, or was a no-show, can be refunded too: the Refund returns the money and leaves the place on record, the dialog says so, and the place then reads **Refunded**.

### 7b. Create Schedule — Class Instance

Fields:
- `class_type_id` (from shared Class Types catalogue)
- `instructor_id` (dropdown filtered by eligible class types)
- `location_id` — defaults to active workspace; not user-selectable.
- Date and time
- Duration
- No difficulty: a class takes its class type's (§2).
- **Capacity** — structured, see §7d below.
- Credit cost (set manually per class instance — varies by class type but entered at scheduling time)
- **Packages accepted** — the class's **Package rule** (`PackageRuleField`, be/CONTEXT.md § Package rule): a radio list, each option with its own one-line meaning, *All group packages* (the default) / *Only these* / *All except*, and for the last two a checklist of the studio's class packages grouped by kind (Unlimited Plans, Credit Bundles, Trials), searchable, with archived packages under their own heading — they are pickable, because members may still hold one. Exact packages only: no kind-level rule, no Class Type default. "Only these" with nothing ticked is refused (`package_rule_empty`); a PT, corporate or another studio's package is refused (`package_rule_invalid_package`). Sent as `package_rule: { mode, package_ids }`. Admins and Instructors both set it on the new-class screen; Admins also on the class editor (§10).

### 7b-bis. Class Series — "+ Class" with Repeat weekly

There is one Add class on the Schedule (`+ Class` on a phone); the slot picked seeds the date and times of `/admin/schedule/new/class`. The class screen has a **Repeat weekly** switch, off by default. Off, it makes one class. On, it makes a Class Series:

- **Date** becomes **First date**; the weekday is taken from it and shown read-only ("Every Tuesday"); **Last date** appears, at most a year after the first date.
- **Preview dates** is required before anything is created. It lists every date with its clashes (room, instructor, leave); clashing dates start unticked, and unticking any date skips it (a public holiday). Any change to the form makes the preview stale, and a create refused with `409` previews again, keeping the dates already unticked.
- The submit reads **Create N classes** and is enabled only when no ticked date clashes; it creates all or nothing.
- Pay reads "Main instructor pay per class (S$) · optional". The **Packages accepted** (§7b) are copied onto every class, and onto every class an Extend adds too. There is no per-series or per-class cancellation window: every class follows the studio's (§4). The series panel shows the rule and an admin may change it there; the change reaches only the classes the series adds from then on, and the classes it already made keep theirs (each is changed on the class, §10). Editing one class's rule changes that class only.

The retired `/admin/schedule/new/series` redirects to the class screen with Repeat weekly on (`?repeat=weekly`), keeping any slot.

**Instructors** have the same switch on `/instructor/schedule/new/class`. As with their single classes, they are forced as main instructor, name no supporting instructors, see no pay field (every class is Unpriced for an admin to set from Finance), and pick the location and room on the form. Instructors cannot extend or end a series.

Classes made by a series show a repeat mark on the Schedule. Their detail page shows the series ("Mondays 19:00–20:00 · 1 Oct to 31 Dec") with **Extend** (a new last date → preview → add classes; never repeats a date) and **End series** (from a date: unbooked classes are cancelled, booked ones are listed with a link to cancel each, which refunds). Everything else about a class from a series is edited on the class itself.

### 7c. Workshops on the Schedule

A workshop is created and edited here or from Workshops & Retreats (§7e), in the same editor.

- The scheduler's **"+ Workshop"** button arms the timetable grid (§7f). Clicking a slot opens the workshop editor at `/admin/schedule/new/workshop` with that slot as the workshop's **first day** — date, start and end pre-filled, range mode ready to extend across further days. Nothing is saved until the admin completes the editor (Basics → Days → Tiers, §18); saving or leaving goes back to the timetable on the week it was left on.
- An existing workshop opens straight in the same editor, at `/admin/schedule/workshop/:id/edit`, from any of its `WorkshopDay` tiles (one tile per day, `Day N/M` chip) or its row in the List; saving or leaving goes back to the timetable. There is no separate workshop page: `/admin/schedule/workshop/:id` goes on to the editor.
- Cancelling a workshop happens from the editor's **Cancel workshop** (nobody is refunded automatically — an admin refunds each paid place, per §7a). A cancelled workshop's editor shows a **Cancelled** tag beside its title instead.

**"+ Corporate" picker (replaces the old direct-create).** The scheduler's **"+ Corporate"** button opens a picker of **pending corporate requests** — selecting one opens the schedule dialog (instructor, location, room, date/time). The old "+ corporate" package dropdown and the `/admin/schedule/new/corporate` direct-create page (which took a freeform client name) are **removed**: a `corporate_session` is now created **only** by scheduling a corporate request, and its client name is derived from the member record. See §9b.

### 7d. Structured capacity (`<CapacityFields />`)

`Capacity` is no longer a scalar. Applied to `ClassInstance.capacity`, `WorkshopDay.capacity`, and `PtSession.capacity`:

| Field | Meaning |
|---|---|
| `online_booking` | Online seats: members book these themselves in the client app |
| `buffer` | Buffer seats: only staff fill these, by booking a member from the session page once every online seat is taken (a staff booking takes a free online seat first); never shown to members |
| `waitlist` | How many members may queue once the online seats are gone. **Not a seat.** |
| `attendance_capacity` (derived) | `online_booking + buffer` — the most people the roster holds without an overbook |

The waitlist is a line, not part of the room, so it is never added into a capacity (`spec-waitlist.md` §1; this replaces the earlier `max_capacity = waitlist + online_booking + buffer`).

A shared `<CapacityFields />` block appears on every scheduling form, reading "Attendance capacity: N · Waitlist: M" under its three inputs.

**Seats.** Every class booking records the seat it holds — `online`, `buffer` or `overbook` — and `services/bookings/seats.ts` is the only place they are counted. A member takes an online seat; staff take a free online seat first, then a buffer seat once online is full (Add member and the Waitlist's Add to class alike, #404); an admin may **overbook** past a full room after confirming "No seats left. Overbook?". An instructor is told "No seats left." (and, once the class has started, to ask an admin) and cannot overbook. The member catalogue's `has_seats` reads online seats only, so a staff booking in an online seat lowers it like any booking, and one in a buffer or overbook seat never changes it. Seat counts are shown to staff only — the member app never states one (`fe-client-features.md` §3.1).

**Session page** (admin and instructor): **Booked** `attending / attendance capacity` (e.g. 8 / 16); **Seats** `online used / online · buffer used / buffer`, plus "N overbooked" when any; which seat a booking holds is in its history (§11); **Add member** searches the studio's members and books one on; when the member holds more than one package that can pay, a **Pay with** select opens on their row with the Default payer chosen and Ineligible packages greyed with their reason (a Dormant one says "Starts today, runs until {date}"), and with one or none the booking goes straight through (#333). Add member is there before, during and after the class, however long ago it ended, and gone only on a cancelled one (§11 Adding someone who didn't book). The timetable cell reads `attending / attendance capacity`. An instructor reaches this page for the classes they lead.

### 7e. Workshops & Retreats

`/admin/workshops`, in the sidebar's Packages group, admins only: what every workshop costs, at every location whichever one the switcher is on. A retreat is a workshop, shown by its own name.

- **Tabs:** Upcoming (the default), Past and Cancelled, each with its count. A workshop is upcoming until its last day ends, and one with no day yet is upcoming too. Upcoming is sorted by the next day still to end, soonest first; Past and Cancelled latest first. The list is paged on the server (`GET /portal/admin/workshops/price-list`).
- **Each row:** the name, its dates, its location, and every tier with the price checkout charges now ("Free" at 0). When an early bird or a Promotion lowers it, the regular price is beside it struck through, with which one and until when. Under each tier is how many places are left, counted on the fullest day it covers, or "Full". A past or cancelled workshop is not on sale, so its tiers show their regular price alone.
- **The name** opens the workshop editor (§18); **Edit prices**, on an upcoming one, opens it at Pricing tiers. **Add workshop** opens the same form as the Schedule's, with no day picked yet. Opened from here the editor is at `/admin/workshops/:id/edit` or `/admin/workshops/new`, and saving, cancelling or going back returns to the list, on the tab and page it was on.

See §18 for the full spec. The old `/admin/packages/workshops` pages are gone, with no redirect.

### 7g. An Instructor's Full studio schedule

An Instructor's schedule page (`/instructor/schedule`) has a dropdown first in its filters (not counted as a filter itself): **My schedule** (the default: their own classes, private sessions, workshops and corporate sessions) or **Full studio schedule** (titled "Studio schedule"): the whole studio's timetable, read from `GET /portal/instructor/schedule/studio`. That means every instructor's classes with their booked/capacity and waiting counts, private sessions with their members' names, workshops and corporate sessions, so an instructor picks a slot knowing what else is on. It draws in the same day, week, month and List views, and Add class and Add PT session work on it as on My schedule. Its filters add **Instructor** (active instructors, from `GET /portal/instructor/catalog/instructors`) and, with more than one location, **Location** to Type. Only the instructor's own class, private session or a workshop they teach opens its page (and offers Cancel); another instructor's entry shows but opens nothing, so other classes' rosters stay unseen. The choice is kept for the tab (session storage), like the position.

**Entity filter** (#563). With two or more Entities, the Admin's Schedule and both Instructor scopes (My schedule and Full studio schedule) add an **Entity** dropdown to the filters (All entities, then each Entity in the studio's order; the Instructor's list comes from `GET /portal/instructor/catalog/entities`). It narrows classes by their Class Type's Entity on the server, so it holds in every view (Day, Week, Month, List) and counts in the Filters badge and Clear all. Workshops, private sessions and corporate sessions stay in view under every choice. With one Entity the pill is not shown and the schedule reads as before. The choice is not kept across visits.

---

## 8. Instructor Availability — REMOVED

This surface has been **removed entirely.** There is no `/admin/availability` page and instructors do not publish availability slots.

It is replaced by the **PT Request** flow (§9): clients submit a request with their preferred slots, and admin schedules a session from the request via `ScheduleFromRequestDialog`. The instructor's calendar is implicit — the system simply checks for instructor conflicts at the moment of scheduling.

---

## 9. PT Requests (Private Session Booking Flow)

The Availability system is gone (§8). PT sessions now exist only as the resolution of a **PT Request** — one a client submitted, or one the portal writes itself for a session staff add manually (§9d).

**Invariant:** in v1, **no `PtSession` can exist without a matching `PtRequest`.**

> **v1 flow rule:** there is **no in-app back-and-forth** between client and admin. All negotiation (date, time, partner availability, instructor swap) happens **out-of-app on WhatsApp**. The portal exposes exactly two terminal actions: **schedule** (the implicit approval) and **cancel**. There is no "approve" button and no "decline with note" path.

### 9a. Data shape — `PtRequest`

| Field | Notes |
|---|---|
| `id` | |
| `client_id` | The requester |
| `class_type_id` | Class type focus picked from the active list (drives instructor expertise hint) |
| `session_type` | `1on1` or `2on1` |
| `co_client_id: string \| null` | 2on1 only: existing partner (matched by email lookup at submit time) |
| `co_client_name: string \| null` | 2on1 only: partner full name when not yet a member |
| `co_client_email: string \| null` | 2on1 only: partner email when not yet a member |
| `message` | Optional free-form note from the client |
| `status` | `pending` / `scheduled` / `cancelled_before_scheduled` / `cancelled_after_scheduled` / `attended` |
| `scheduled_pt_session_id` | Set when scheduled |
| `expires_at` | Auto-cancels the request (refund) if no schedule by this point |
| `resolved_by_staff_id`, `resolved_at` | Audit — set on schedule or cancel |
| `created_at` | |
| `slots: PtRequestSlot[]` (separate `pt_request_slots` table, 1..N) | Each `{ proposed_date, start_time, end_time }` — client supplies multiple options |

**Instructor preference is NOT captured** — admin assigns instructor at scheduling, informed by `class_type_id` and live availability.

### 9b. Workspace-scoped

PT Requests carry a `location_id` chosen by the client at request time. The `/admin/pt-requests` queue is therefore **filtered by the active workspace location**; flipping the workspace switcher re-scopes the list, and the page shows a banner naming the active location. At scheduling time the resulting `PtSession.location_id` defaults to the requested location (admin can still change it in `ScheduleFromRequestDialog`).

### 9c. Triage UI (`/admin/pt-requests`)

- Tabs, each with its count: Pending, Scheduled, Attended, Cancelled, All. (Cancelled rolls up both cancelled variants.) Pending count badge appears on the sidebar item.
- The list, a request's details and the scheduling dialogs, the Instructor's queue too, write a date as "Sun 3 Jan", with the year when it is not the studio's current one, and the type as 1-on-1 or 2-on-1.
- Row click opens the request's **details under its row**: class type, session type, all proposed slots, partner info (with "needs an account" if `co_client_id` is null), and the client's message, then what can be done. One row is open at a time.
- **Schedule** opens `ScheduleFromRequestDialog`:
  - Quick-pick chips for each proposed slot — clicking one fills date / start / end.
  - Admin can also free-type a date/time that wasn't proposed (post-WhatsApp negotiation).
  - **Instructor**: admin picks from the active instructors with **Manage PT sessions** on (§14a), as every instructor picker for PT does: Add manually, the main and supporting instructors on a private session's edit form, and the Bound Instructor of a package. The backend refuses anyone else (`400 instructor_not_for_pt`). It starts on the package's Bound Instructor while they can be chosen, and otherwise on nobody, saying why (no `preferred_instructor_id`); saving waits for a choice. With nobody to choose, the field says so and names the switch. A session already with someone since switched off keeps them, by name, through any other edit.
  - **Location + Room**: required; room must belong to the chosen location.
  - **2on1 + partner is not yet a member** → admin is prompted to create the partner's client account first (via a "+ Create partner" inline action) before submit; the scheduler refuses to save until `co_client_id` is populated.
  - `<CapacityFields />` defaults from session type (`1on1` → `online_booking: 1, buffer: 0, waitlist: 0`; `2on1` → `online_booking: 2`).
- **Cancel** (admin) is a single-confirm action — no decline note. Branches on current status (see §9e). A `scheduled` request with a session offers **Cancel session** until the session starts; one with **no session** (it named none, or its session is gone) offers **Cancel request** at any time, and the sessions it was holding go back to the requester's package (#545).

### 9d. Two converging entry points

Scheduling a request goes through `ScheduleFromRequestDialog` from either of two places (Add manually, below, is a third path with its own dialog):

1. **From PT requests** → the row's details → "Schedule" button.
2. **From Schedule** → "+ PT Session" button → picker dialog listing pending requests → same dialog.

**Add manually (#336).** The "+ PT Session" picker also offers **Add manually**, whether or not requests are pending, for a session agreed outside the app. It opens `ManualPtSessionDialog` seeded with the clicked slot: session type (1-on-1 / 2-on-1), date, start and end, instructor, instructor pay (optional, as on the class form), Location and room. Below the form, a member search and roster like the class roster's seats one member on a 1-on-1 and up to two on a 2-on-1, nobody twice. Each member row reads the member's PT packages for the chosen type, instructor and start (`GET …/seat-candidates`, re-read when any of them changes): the one that can pay is shown, or a **Pay with** select when more than one can, each named with its sessions left, type, bound instructor and end date (a Dormant one says when it would run until), Ineligible ones greyed with their reason. A package that ends before the start is Ineligible, greyed "Ends 1 May 2031, before this session" (a Dormant one "Would run until …"), and the next package that runs until the start pays instead; it is never offered with **Add anyway** (#445). Add member and **Change to 2-on-1** read the packages against the session's own start the same way. A package that bends what the member bought — the other session type, or (Admin only) bound to another instructor — shows a warning band with **Add anyway**; for an Instructor another coach's package is a refusal. Saving is refused with no member, and sends `override` only when staff accepted a warning. The **Instructor** portal reaches the same picker from **"+ PT Session"** on My schedule, which arms the grid as the Admin's does: the picker lists the pending requests that instructor may take at the workspace location, and the schedule dialog and Add manually are the Admin's with the instructor fixed to them and no pay or partner-link fields (pay is left for an admin).

The invariant still holds: a manual session is created with a portal-origin request behind it (be-portal.md § `/pt-requests/manual`).

**A session whose time has passed.** Staff (an Admin, or an Instructor with Manage PT sessions) may add a session manually, schedule a member's request, and add the second member of a manual 2-on-1 after the time has gone. Their date fields take the same range as the class forms', past days included. When the chosen start is past, the portal asks once, "This session is in the past: Fri 2 Jan, 11:00am. Add it anyway?", and only then sends `allow_past`. It is paid by a package that was running on the session's day, even one ended since; a Dormant one starts its clock today. It reads as held at once (request `attended` once it has ended), nobody is emailed, and staff mark attendance as on any session. One already over sends its instructor no bell Update and no check-in nag. An **Admin** can take a mistake back with **Cancel session** on the session's page, for a session recorded at or after its own start, manual or a member's request; one booked ahead and then held cannot be cancelled. Each session returns once, nobody is emailed or told, and a member marked attended or no-show is set back to Booked first. Moving an upcoming session to a past time stays refused, and a member's own rules are unchanged.

### 9e. Status lifecycle + refund policy

Credit deduction happens **on submit**, not on schedule. 1 session debited for `1on1`, 2 for `2on1` (one per attendee).

| Transition | Trigger | Refund |
|---|---|---|
| `→ pending` | Client submits | n/a (credits debited) |
| `pending → scheduled` | Admin schedules (creates `pt_sessions` + per-client `bookings`) | n/a |
| `pending → cancelled_before_scheduled` | Client or admin cancels while pending **or** request expires | **Refund** — 1 (1on1) or 2 (2on1) sessions returned to the source package, unless it has been Voided by a Refund |
| `scheduled → cancelled_after_scheduled` | Client or staff cancel after scheduling, staff only before the session starts (`session_already_started`, #241), save an Admin taking back one recorded by mistake (§9d) | Cascade-cancels the `pt_sessions` row + every booking on it. **Staff: full refund** to the source package (`session_returned`). **Client:** refused inside the PT window; outside it the cancellation cap decides (`session_returned` or `forfeited`). A Voided package gets nothing back (`n_a`) |
| `scheduled → attended` | The completion job, once the session has ended | n/a — a staff cancel after this is refused `session_already_started` (#434) |

Both the cancel-before and cancel-after paths fire the same client email (subject differs only in whether a refund line is included).

### 9b. Corporate Requests (`/admin/corporate-requests`)

Corporate sessions follow the **same request-driven pattern as PT** (§9). The old admin-direct-create — where an admin made a `corporate_session` with a freeform client name straight on the schedule — is **removed**. Corporate packages are now surfaced to clients (a "Corporate" catalogue in the client app); a member **buys** one via Stripe, and the purchase auto-creates a single **pending** corporate request. There is **no client form** — negotiation happens over **WhatsApp**.

> **v1 flow rule:** like PT, there is **no in-app back-and-forth** and no approve/decline. The portal exposes three actions: **schedule** (the implicit approval), **cancel**, and **mark attended**.

**Status lifecycle** — `pending` / `scheduled` / `cancelled` / `attended`. Note the **single `cancelled`** state (no before/after split, unlike PT) and **no `expires_at`** (a corporate request never auto-expires).

| Transition | Trigger |
|---|---|
| `→ pending` | Member buys a corporate package (Stripe webhook auto-creates the request — no credits granted; the request itself is the entitlement) |
| `pending → scheduled` | Admin schedules → creates the `corporate_session` (room + instructor conflict-checked, reusing the existing corporate-session create logic); session's client name is derived from the member record |
| `pending → cancelled` | Admin cancels |
| `scheduled → cancelled` | Admin cancels → also cancels the linked `corporate_session` |
| `scheduled → attended` | Admin marks attended |

**Triage UI:**
- Tabs: Pending, Scheduled, Attended, Cancelled, All, each read when it is opened, so without counts. Pending count badge on the sidebar item.
- Row → its details under it: client, package, message, and (when scheduled) the linked session's date/time, location, instructor.
- **Schedule** dialog: `main_instructor` (+ optional supporting instructors), `location`, `room` (must belong to the location), date/time. Same conflict checks as any scheduled session.
- Two converging entry points (like PT): a row's details on **Corporate requests**, and the Schedule's **Add corporate session** picker (§7c) — both open the same schedule dialog.

The client reflects status back on `/account/corporate` (`fe-client-features.md` §8.8); pending requests surface a WhatsApp contact button.

---

## 10. Session Detail Pages

Every scheduled item (class, workshop, PT) is clickable on the Schedule timetable. A class, PT or corporate session opens its own dedicated detail page; a workshop opens straight in its editor (§7c), which has two tabs: **Details**, the form, and **Attendees**, with the number of people who hold a place beside its name. The page is titled with the workshop's saved name, "Edit workshop" under it. The tab is in the address (`?tab=attendees`), and what was typed in the form stays while the other tab is open: the first tab then reads **Details, not saved**. Adding a workshop has no tabs.

Attendees lists each person's **Name** (linked to the customer), **Purchased** (the day the place was booked, or an unpaid sale was made, on the studio's clock; a dash for an imported place whose sale was not found) and **Payment**: Paid / Free / Unpaid / Refunded. Under the name stands the ticket type, only when the people listed don't all hold the same one, and why someone holds no place ("no place until paid", "place cancelled"). Unpaid is a sale part paid, or a PayNow transfer not yet confirmed: it holds no place until it is paid. There is no check-in and no amount on it. Ten people show at a time, with 25 and 50 to choose. An Instructor who teaches the workshop, leading or supporting, opens the same list from their own schedule on a read-only page without tabs (`/instructor/schedule/workshop/:id`).

**Common shape (all three types):**
- Header: title, type badge (Class / Workshop / PT), date/time, location, instructor(s)
- Event state chip: `scheduled` / `ongoing` / `completed` (auto-flipped by system based on time), or `cancelled` once the event is cancelled. A cancelled class or workshop also reads Cancelled on the Instructor's My schedule, with no Cancel (#251). A cancelled private session does the same: it stays on the instructor's My schedule and on the admin timetable, with its members' names, marked Cancelled, rather than vanishing, because that is what a cancelled class does there (#445).
- Summary: capacity, booked count, full booking details
- Attendees list (roster)
- Per-row booking actions where applicable

**A class and a private session**, in both portals: the name, with Cancelled beside it on one that is; when and whose ("Today, 1:30pm, Sample Teacher"); then two tabs. **Details** opens first: the edit form, the seats and credit cost, the series, who scheduled it and the whole-session cancel, as far as the reader may see and do them. **Attendance** is the client list (§11), with **Scan** beside the name on the session's own day. The address names the tab (`?tab=attendance`, and `&filter=waitlist` for its waitlist): a bell alert about the people on a class, such as a free seat with someone waiting, opens there. An edit not saved stays while the other tab is looked at, and its tab reads "Details, not saved".

**Class detail page additions:**
- **The client list** (§11, **The client list**) — the Attendance page's own, with the same rows, statuses and rules, including marking someone attended. (Reversed: marking attended was the Attendance page's alone, and here a mark could only be taken back.)
- **Who taught it** — once a class has started or ended, Edit class keeps only its main and supporting instructors open, so the person who really taught is the one paid; every other field shows locked, with a line saying why. The amount beside the main instructor goes to whoever is picked and can be changed for them; the pay of someone who stays is changed in Finance. No member is emailed. Classes only.
- Cancel-this-instance action (admin) → triggers full credit refund
- Cancelling one booking is its Status changed to **Late cancel** (the credit stays used) or **Cancelled** (the credit is returned): the staff cancel of §12, asked about first (admin on any class; instructor on a class they lead)
- **Cancelled** (#352) — a filter of the list, here and on the Attendance page (§11). A cancelled class's list opens on it, showing who was booked.
- **Packages accepted** — the class's Package rule as a sentence ("All group packages" / "Only: …" / "All except: …"), on the admin page and the instructor's session page. The admin editor changes it with the same `PackageRuleField` as §7b. A change that would cancel bookings is previewed first (`PATCH …/classes/:id` with `preview: true` → `{ would_cancel: n }`): above zero, a confirm step says **"This will cancel N bookings"** before anything is saved. Saving cancels exactly the bookings paid by a package the class no longer accepts (never one already checked in) — each refunded in full to the package that paid, its seat offered to the waitlist, not counted against the member's cancellations, and the member emailed `class_rule_cancelled`. A change that cancels nobody saves without the confirm.

**Workshops** have no detail page (§7c): the editor carries **Cancel workshop** (admin) → cancels its bookings; nobody is refunded automatically. Each paid booking stays refundable from the member's page (Packages, Workshops) (#272). Workshops are not check-in tracked.

**PT detail page additions:**
- Single client (1-on-1) or two clients (2-on-1)
- The client list (§11) on its Attendance tab, one or two people, with no filters, search or pages
- Cancel-this-session action (admin or assigned instructor) → full session return
- Members panel, in Details, on a manual session while who is on it can change
- **Manual sessions (#338).** A session staff added manually (§9d) says **added by staff** under its name here and on the PT requests list and a request's details, which hide the request-only fields (proposed slots, preferred class type, message, bound instructor). While it is to come, the Members panel manages it: **Remove** takes one member off, their session back on their own package, the others staying; **Add member** fills a free seat through the same member search, package pick and Add anyway band as Add manually (an Instructor is refused another coach's package); and, an Admin's alone, **Change to 1-on-1** confirms which partner leaves and refunds them, while **Change to 2-on-1** asks for the partner through that same add-member row, who pays one session from their own package. The edit form's Format select is not shown for a manual session. Refusals are worded from their error code. The **Instructor** portal opens the same page for a private session they run from My schedule (`/instructor/schedule/pt/:id`): the members, Remove and Add member on a manual one, and Cancel — no pay, editing or type change.

---

## 11. Check-in

**Eligibility:** Classes and PT sessions only. Workshops are not check-in tracked.

**Methods (3 total):**
1. **QR scan** — admin scans a QR code displayed in the client's app. Each booking has a unique QR.
2. **Code entry** — admin types a per-booking alphanumeric code (same value encoded in the QR; format e.g. `RT-A4F2K9`, case-insensitive). Used as fallback when QR scan fails.
3. **By hand** — admin or instructor changes the booking's Status in the attendance table, without scanning.

Per-booking codes are **unique** — the system resolves both client identity and target session from the code alone. No "wrong session" error possible.

**Surfaces (where check-in happens):**

| Surface | Methods available | Use case |
|---|---|---|
| Attendance page (`/admin/check-in`, `/instructor/check-in`) | QR + Code + By hand | Front-desk daily driver |
| Class page, Attendance tab (§10) | QR + Code + By hand | The same list, for staff already on the class |

Both admin and instructor can perform check-in (instructor scoped to own sessions).

**Two places, one client list** (the studio owner's design, January 2027). The Attendance page is for marking a day; the class page's **Attendance** tab (§10) has the same list for staff already on the class.

- **The Attendance page**: **Scan**; the day, with an arrow either side, a date to pick any other from, and **Back to today**; that day's classes and private sessions as buttons ("1:30pm Vinyasa"), opening on the one on now, else the next (and, just before midnight, tomorrow's first once their Check-in Window has opened: a member arriving at 23:50 for a 00:05 class is marked here). A button names the teacher where another teacher's session runs at the same time, and the location on a day that spans more than one. Then **Class details** (**Session details** on a private session), a button that opens its own page, where the teacher is named, and the client list. It reads itself again every minute and when staff come back to the tab, and says so if it couldn't.
- **The schedule** says "5 to mark" in place of the places taken, on a class or private session that has started with members nobody has marked. A no-show is a mark. It is `to_mark` on the timetable read, the list's own count of Booked, and an Instructor is told it only of the sessions they lead. A block too short for its last row, and a month's chip, have it in the tooltip.
- **Scan** is a panel over either page: in the middle of a desktop, from the foot of the screen on a phone. It holds the camera, what the last scan did, and a booking code to type with **Mark**. It stays open for one client after another and the list behind follows. The camera is on only while it is open. On the class page it is on the Attendance tab, on the class's own day. `?view=scan` opens it. A client for another class is marked on theirs, and the result has **Open {class}**. The result names the member. A mark reads "Alex Morgan attended" over "Vinyasa, 1:30pm. Unlimited 3, expires 24 Jan 2027" (the package that paid; the Location too where the studio has more than one). A refusal of a booking the desk found reads "Alex Morgan was not marked" over why; an unrecognised code, and a booking an Instructor may not know about, name nobody. The member's open QR shows the same result within seconds (fe-client-features §8.0a).

**The client list** is one row a client, one **Status** each, with no tags, photos or tinted rows.

- **Above it**: **Search**, by name or booking code; **Add** (Add member); and the filters, each with its count: **All**, **Booked** (not marked yet), **Attended**, **No-show**, **Late cancel**, **Cancelled** and **Waitlist**. One that holds nobody is left out, unless it is the one chosen. A private session, one or two people, has none of these. On a phone, a class whose clients all fit one page says how many there are ("7 clients") in place of Search and the filters; they come back as soon as anyone is under Cancelled or Waitlist, or one of them is in use, so nobody is out of reach.
- **A change moves nobody.** A row whose status changes, here or at another desk, stays where it is, with the keyboard on it, until the filter is pressed again or the order changes.
- **Pages** of ten, "1–10 of 15" with arrows, only when there are more than ten. A filter, a search, another order or another class goes back to the first; a change of status or a refresh keeps the page.
- **Order**: by name, the late cancels last. Pressing a heading sorts by it, and again turns it round.
- **By the list's own width**, never scrolled sideways, and with no panel over it. From 950px everything is in the row: **Client** (the name, and under it the phone and the email), **Booking code, Package, Expires, Left, Visits, Status, Method, Updated**. Narrower it has the first five of those and Status, and on a phone, a screen under 768px, the name over "20 Group Classes, 6 left", or in red "Expires 4 Jan 2027" when that is soon or has passed, with Status at the right.
- **Where it is narrower, the client's name opens the rest under their row**, and pressed again closes it. One client at a time. It holds what the row has no room for, and on a phone the package, what is left and when it ends as well.
- **A change that is refused** says why under the row it was made on.
- **What each says**:
  - **Booking code** is the booking's own (`RT-XXXXXX`, the code under the member's QR), not a member number: the same member has another on their next class.
  - **Visits** is every class and private session the member has attended here, imported ones included. Workshops are not in it, as on My practice.
  - **Phone**, pressed to call, **Email**, the address in full, and the member's **profile**, which opens in a new tab from the name (from **Profile** in the opened details), are for an **Admin only**: an Instructor's response carries neither, and their list names none of the three. A placeholder address and a missing phone take no line.
  - **Package** is the one that paid for this booking, by name, as it stands now; "ClassPass"; "On {that member}'s package" for the partner on a 2-on-1; or "No package recorded" (imported). On a class, an Admin presses it (on a phone, **Change** beside it) to **change which package pays** (be/CONTEXT.md § Package change; `fe-portal/src/components/attendance/change-package.tsx`): a panel with what is left of it, when it ends, when it was bought and the price paid; then the client's other packages, those that can pay for the class to choose from and the rest with why not; then both balances now and after, a warning where the change starts a package or returns a credit to one that has expired, and a reason, which is required. A booking that can't be changed says why in the first panel, with a link to the customer page where that is the place to put it right. An Instructor, and anyone on a private session, sees the name alone. **Expires** is its last day on the studio's clock, always with the year, "Not started" while Dormant, "Refunded" once Voided, "–" with no package. It is in red, without a fill, from seven studio-days before the end (`ends_soon`, `be/src/services/packages/renewal.ts`) and once it has passed. **Left** is the number left, "Unlimited", or "–".
  - **Method** is how the status was last changed (QR scan, Booking code, Manual, Client app or System). **Updated** is who by (the staff member by name, Client or System) and when, with the date when it was not the class's own day. Each is "–" on a booking nobody has marked, and where nothing was recorded (an older booking or an imported visit): nobody is named who was not recorded.
  - **Cancelled**, on one that was: where the credit went in the profile's words, on a line of its own in the row.
  - The **Status history** (be/CONTEXT.md) is still kept and served (be-portal), and the portal does not show it (the owner's decision, January 2027).
- **Who has a row under All**: everyone who holds a place, and after them each member whose latest booking is a Late cancel. One row a member: with a live booking and an older cancelled one on the class, the live one is the row. Everything else is under **Cancelled**, which a cancelled class opens on. An older late cancel listed there can still have its credit returned.
- **Waitlist** is the line in order, each with when they joined, what would pay and what adding them spends, and **Add to class** and **Remove**, before or after the class starts; once it has, the list says when it started and adding emails nobody (spec-waitlist §10).

**Status** is a dropdown, its word in green for Attended, red for No-show, amber for Late cancel and ink for Booked, with no icon for any of them. On a class it lists all five, the one it is now ticked, and **any may be changed to any other, at any time** (the owner's decision, January 2027), each with what it does to the credit under it. One service decides it for every page (`be/src/services/bookings/status.ts`); the portal only words it.

| From | To | Asked first | Credit | Place |
|---|---|---|---|---|
| Booked, Attended, No-show | each other | to No-show always; to Attended only before attendance opens | as it is | kept |
| Booked, Attended, No-show | Late cancel | yes | stays used | freed |
| Booked, Attended, No-show | Cancelled | yes | returned | freed |
| Late cancel | Cancelled | yes | returned | none taken |
| Late cancel | Booked, Attended, No-show | yes | stays used, and is not taken twice | taken again |
| Cancelled | Booked, Attended, No-show | yes | taken again from the package that paid | taken again |
| Cancelled | Late cancel | yes | taken again, and stays used | none taken |

- **One question, before anything that moves a credit, frees or takes a place, or marks a No-show.** It says who cancelled the booking where it was the member or the system, what becomes of the place while the class is still to come, and what becomes of the credit. If that is no longer so when it is confirmed, nothing is saved and it is asked again as things are now. The other changes are one click. The No-show button is red, but for putting right what was recorded of a class that has started (from Attended, Late cancel or Cancelled).
- **A credit that can't be taken again never stops the change.** The package ended before the class, was refunded, has too few credits left, is on hold (being refunded, or its payment disputed) or is not recorded: the question says no credit is taken and why, and so it does of an Unlimited Plan that has ended, was refunded or is on hold. A package that covered the class and has ended since does give the credit back to the booking it paid for, so a slip undone late costs nobody. Where none is taken the booking then spends nothing, so no later cancel returns a credit nobody took. Brought back again once the package can pay, it is charged then. A balance never goes below zero. A package set back to Not started starts again, as for any booking.
- **Nor does one that can't be returned.** It goes back to a package that has ended, where it can't be used unless the package is extended; to one refunded, or not recorded, nothing goes back. The question says which.
- **A place taken again** is a free Online place, else a Buffer one. On a **full class** the question says it goes over: an Admin may go ahead (an Overbook seat), an Instructor is told to ask one. Nobody on the waitlist is moved, and the member's own place in its line is spent. If the member has **another booking on the class** already, no second is made: the question names it, and **Show that booking** finds it. If they are booked elsewhere at the same time and the class has not started, staff are warned and may go on, as with Add member.
- **A blocked member's booking** is not brought back while the class is still to come: the menu is there and the question says to unblock them first. Once the class has started any change is made, as it is a record being put right.
- **The member's figures follow the status**: a booking brought back is off their Cancelled list, their late cancels and their cancellation limit, its code and QR are the ones they had, and its class is a visit, a no-show or upcoming like any other. Between Late cancel and Cancelled the cancel stays whose it was, and still counts toward their limit if it was theirs.
- **Email**: before the class starts, a change to Late cancel or Cancelled tells the member the studio cancelled, and bringing a booking back as Booked or Attended sends them a booking confirmation; as a No-show, nothing. Cancelled to Late cancel, where the credit is taken again, sends the email a staff late cancel sends, whose words are that the credit was not returned; not to a member who had cancelled themselves, since it says the studio did. Late cancel to Cancelled sends nothing. Once the class has started nothing is sent for any change.
- **Late cancel and Cancelled are a staff cancel** (§12). They, and bringing a booking back, are for an Admin, and for an Instructor on a class they lead. An Instructor changes only the sessions they lead, and needs no permission for it.
- **A private session** offers Booked, Attended and No-show, at any time; it is cancelled from its own page and not brought back from here. **A ClassPass booking** offers no Late cancel, having spent no credit here; one staff took off can be brought back, and one ClassPass itself cancelled can't. **A class that was cancelled** offers nothing but the return of a Late cancel's credit. **A workshop** has no Status.
- **A No-show marked before the start** holds its place and its booking. If the class or session is then cancelled the credit comes back as anyone's does, and if it is moved to a later time the mark goes, as an early Attended does. A Refund of the package, a change of the class's Package rule, ClassPass's own cancel and deleting the member permanently treat it, and one marked Attended before attendance opened, as Booked (`be/src/services/bookings/early-marks.ts`).
- Two staff at once: the second finds it done, or, having chosen something else, is told what it was changed to and nothing moves.

**Another day.** Any day opens on the Attendance page, to put a past one's attendance right or look at one to come: every change of status works there as on the day. A scan is taken on its session's own day alone.

**Adding someone who didn't book.** A class's client list carries **Add member** (§7d), on every screen size, today and on a past day, an empty list included: for an Admin, and for an Instructor on the classes they lead. A private session's has none. It works once the class has started or ended, however long ago. The booking is paid as any staff booking is, by a package still in use first, a Dormant one starting its clock today. A package that was valid when the class started may pay too though it has **expired since** (be/CONTEXT.md § Eligible): it is the default only when nothing in use can pay, staff can pick it under **Pay with**, and it stays expired. One that had expired before the class can't pay. They join the table as Booked, and staff then change them to **Attended**. No confirmation email is sent for a class that has started. The waitlist takes no new joins by then, so a full class offers an Admin **Overbook** alone and tells an Instructor to ask an Admin. A member still can't book a class themselves once it has started.

**Recording after the fact.** New class takes a past date: on a class that would already have ended the portal asks "This class is in the past: … Add it anyway?" before sending it (`allow_past`). Scheduling a corporate request for a past time asks the same. Repeat weekly still starts today or later. A class added this way by mistake can be cancelled from its page by an Admin once its bookings are cancelled; until then the page says to cancel them first.

**Add member's search**, here and on the class page, reads each member against this class (`GET …/schedule/classes/:id/members`):

- **Best matches first**, over everyone who matches and not just the ten listed: a name with a word that starts with the term, then a name that holds it elsewhere, then a phone or email, by name within each. The matching letters are marked. When more match than are listed it says "Showing the first 10. Keep typing to narrow it down."
- **A row** is the photo or initials, the name, the phone for an **Admin only**, and what would pay if nobody picks: "10 Class Pack · 6 credits left", "Unlimited 12 · until 9 May 2027", "not started, adding starts it today" on a Dormant one, "10 Class Pack · 6 credits left · Expired 1 Jan 2027" on one that has expired since a class that has started (**Pay with** says the same), and "+1 more" when others could pay too. **No email is shown to anyone**; a member only their email found says "Matched by email" (and for an Instructor, "Matched by phone number").
- **No Add where it would only be refused.** The row says why instead, as a warning: "No package", "No package for this class" (they hold one that pays for something else), "Package not accepted", "Doesn't cover this location", "Ends before this class", "Being refunded", "Payment disputed" or "Not enough credits". Someone on the class already reads **Booked** or **No-show**.

There is no location filter on the Attendance page: it follows the workspace switcher's location like every workspace-scoped page.

**No-show** is for an Admin on any class or private session and for an Instructor on the ones they lead (a private session's was an Admin's alone until December 2026, which left an Instructor reminded of a check-in they could not finish).

**State machines:**

**Event state** (auto-flipped by system, time-based):
- `scheduled` → `ongoing` → `completed`
- Applies to class, workshop, and PT.

**Check-in state** (manual, applies to class and PT only):
- `pending` — any roster row still undecided (not yet marked `attended` or `no-show`)
- `completed` — every roster row marked `attended` or `no-show`

No automatic no-show flip. Forfeits only fire when admin/instructor manually marks the row `no-show`.

**Pending check-in surfacing:**
- Dashboard alert chip: "N sessions need attendance marked" → links to filtered list.
- Schedule timetable visual cue: completed event with pending check-in shows an amber dot.
- 24h email nag: if a session's check-in is still `pending` 24h after event end, email the assigned instructor. Admins are not copied (their bell lists the unfinished check-in from an hour after the session); they are emailed instead only when that instructor has been archived, with a link that opens the desk at the session's location.

---

## 12. Cancellation & Refund Mechanics

Consolidated reference for all cancellation paths.

**Client-initiated:**

| Item | Cancellable by client? | Refund mechanic | Rules |
|---|---|---|---|
| Class booking | Yes (self-service) | Credit returned to package | Full or zero per §4 (cap + window) |
| PT booking | Yes (self-service) | Session returned to PT package | Full or zero per §4 (cap + window) |
| Workshop purchase | **No** | n/a | Non-refundable, persistent |
| Package purchase | **No** | n/a | Non-refundable, persistent |

- Cancellation is always allowed for class/PT — cap and window only gate whether the refund fires.
- All-or-nothing: full refund or zero. No partials.
- "Reschedule" is not a first-class action — it's just cancel + rebook, subject to the same rules.

**Admin-initiated** (Schedule → Cancel session/workshop):

| Item | Refund mechanic |
|---|---|
| Class | Full credit return to all booked clients (in-app, automatic) |
| PT | Full session return to client (in-app, automatic) |
| Workshop | Nobody is refunded automatically (#272); an admin refunds each paid place, and the bell lists the unrefunded ones |

- Always 100%, overrides cap and window.
- Nothing goes back to a package that has been refunded (be/CONTEXT.md § Void), so the confirmation says "unless that package has been refunded" rather than promising credits back. A private session is cancellable only before it starts (`session_already_started`, #241), so Cancel session is not offered on one that has, save to an Admin on the page of one staff recorded (§9d).

**Staff-initiated — one member's class booking** (#320):

An admin cancels any member's class booking — from the attendance table (§11) or the member's profile; an instructor cancels a member's booking on a class they lead, from its table (anyone else's is refused `not_your_session`). Adding members from the table is unchanged.

**From the attendance table**, the two outcomes are two statuses: **Cancelled** returns the credit and **Late cancel** keeps it, and the question that follows says which (§11). A booking marked attended or a no-show can be changed straight to either, its mark taken back in the same step.

**From the member's profile**, every staff cancel asks, in one dialog, with **neither option pre-selected**:

- **"Return 1 credit to {package}"** (plural "Return 2 credits to …") — the credits go back to the package that paid (`credit_returned`).
- **"Keep the credit — recorded as a late cancel"** — nothing moves (`forfeited`), and the member's history counts it as a late cancel.

**Cancel booking** stays disabled until one is picked. Under the title the dialog says "Their place is released." and whether the class is already inside its cancellation window ("The class is already inside its cancellation window." / "…is not yet inside…"). A booking that spent nothing — an Unlimited plan's — offers no choice and says so instead ("Their plan is unlimited, so no credit was spent — nothing to return or keep."); its outcome is `n_a` either way.

- A staff cancel **never counts toward the member's Cancellation Cap** (§4).
- From the profile, a booking marked attended is refused (`booking_attended`) until its mark is taken back (§11); a workshop is refunded, not cancelled; a private session is cancelled as a PT request.
- A freed online seat goes to the head of the waitlist under the usual rules and the class's effective window.
- The member is emailed (`booking_cancelled_by_studio`): the studio cancelled their booking, the class still runs, and whether what it used was returned or kept; on a ClassPass booking, to ask ClassPass about its credits. (Reversed: this used to send nothing.)

**Refund inbox: does not exist.** All refunds (credit, session, money) are automated, and there is no admin Inbox (§13).

---

## 13. Inbox

> **Not being built** (product decision, 2026-10-24; #237 closed as not planned). There is no `/admin/inbox` page, no unread count and no `/portal/admin/inbox` route. A cancellation shows on the session's roster and the member's profile. PT request triage has its own page (`/admin/pt-requests`, §9).

> **The bell is a different thing** (#476). Both portal shells carry a notification bell for work waiting on the signed-in person and the few changes they need to hear about. It is not this Inbox: it is not a shared feed of cancellations, and nothing in it is shared read state. See `be/docs/adr/0015-staff-attention-is-derived-updates-are-per-recipient.md` and `be/CONTEXT.md` § Staff (Attention item, Update, Dismissal).

**What the bell shows.**

- **The bell.** Its red number is the rows under To do and nothing else ("99+" past 99). Unread Updates with nothing to do are a dot with no number. The panel opens on To do, or on Updates when there is nothing to do and something new.
- **To do.** **Today** leads: anything whose deadline is inside 24 hours or has passed (a free seat, an overbooked class, a request about to expire, leave about to start), soonest first, never cut short. Then the areas, each by deadline and then oldest first, five rows at most, with a row of every kind before a second of any. Empty, it reads "You're all caught up."
- **A row** is a title of about six words, the thing first, and one short detail; the link is the action. It says one time: the date in its detail, or its age.
- **One situation, one row.** Unfinished check-ins, class series running out, a cancelled workshop's unrefunded places, member emails bouncing, and ClassPass emails from one unlinked location are a row each. Where no page lists what is behind it, opening the row lists it in the panel.
- **Dismissing** says what it means (Keep class, Keep waiting, Keep payment), acts at once for every admin, and offers Undo for a few seconds.
- **Updates.** What happened to your own schedule, leave or permissions, and for admins an instructor's cancellation. Assignments, cancellations, and changes of time or place that one person makes in one go are one row each ("6 classes added to your schedule", "6 classes changed"). Being taken off a session, or its new lead, is always a row of its own.
- **Not in the bell**, because it is how the studio stands rather than work that arose: sessions with no pay (Finance, Needs pay), members with no email (Customers, No email), staff with no email or a lapsed email change (their row on Staff), card payments not set up (Settings, PayNow), and who has joined (Staff).

---

## 14. Roles & Invitations

### 14a. Role model

Two staff roles in the system: `admin` and `instructor`. The `staff_role` type holds nothing else.

| Role | How created | Authority |
|---|---|---|
| **Admin** | A studio's first admin arrives with the studio (created or restored through the super portal); further admins are invited by an admin | Everything in the portal: Locations, Class Types, all Packages + Promotions, Promo Codes, Global Policy, Emails (§16), Marketing, feature flags, Staff (including other admins), Clients, Workshops, Rooms, and member impersonation. Sees every active location of the studio. |
| **Instructor** | Invited by an admin | The instructor portal only, scoped to their own sessions. What they may do there beyond teaching is set per person by their **Instructor Permissions** (below). |

- Roles are **mutually exclusive** — one email = one staff account = one role.
- **Rank:** admin > instructor. Nobody can edit a staff member who outranks them (instructors cannot edit admins; admins can edit anyone), and changing a role requires admin.
- Every admin sees all of the studio's active locations in the location switcher (see Overview). There are no per-admin location grants.
- The Staff list has three tabs, **Admins**, **Instructors** and **Archived**, the last saying each person's role. No staff member is "main" or seeded with powers beyond their role.
- **Joined.** The list and a person's Info show the day they joined: the date an admin set, else the day they accepted their invitation on the studio's clock. Someone with neither (staff imported from another system) shows a dash on the list, or when they were invited. An admin sets, changes or clears it in Info, under Edit profile, for anyone they may edit, themselves included; a day still to come is refused, and clearing it goes back to the accepted day. Instructors can't change it. It is a label: no rule reads it.
- A studio archive taken while the portal still had a third, now-retired staff role restores those staff rows and invitations as admins.
- **Changing a sign-in email.** An admin can change any staff member's email, another admin's and their own included, from **Change** beside the email in the staff dialog (view or edit). It is verified by link: **Send link** saves the new address, which the staff dialog and the staff list show beside the current one labelled **Unverified**, and mails a confirmation link to it. Nothing changes on the account — the current address keeps signing in — until the link is clicked; it opens `/confirm-email` on the studio's portal, which shows the address and asks for one **Confirm email** click (no sign-in needed; the click is asked for so a mail scanner opening links cannot confirm it). The link works for 24 hours, after which the address shows **Link expired**. While it is Unverified or expired, an admin can **Resend link** (a new link; the old one stops working; not within 30 seconds of the last) or **Revoke** it (the link stops working and the address disappears). Changing to another address replaces the pending one. On confirming, the same login is re-addressed: password, second factor and sessions stay, a pending invitation moves to the new address, and the old address gets a notice (unless it is a `.invalid` placeholder). Refused: an address another staff member of this studio signs in with, a `.invalid` placeholder, the current address, and a blocked (archived) staff member. Because nobody signs in to confirm, a link also stops working if the admin who sent it is blocked, deleted or made an instructor before it is clicked. Service: `be/src/services/auth/staff-email-change.ts`.

**Instructor Permissions** (`be/CONTEXT.md` § Staff; `be/docs/adr/0012` and `0019`). Every Instructor has two switches an admin sets from the Staff page, each granting one job's worth of actions:

| Permission | Label | Grants |
|---|---|---|
| `schedule_classes` | Schedule classes | Create a class, preview and create a Class Series, cancel a class they lead |
| `take_pt_bookings` | Manage PT sessions | See the pending PT Request queue, schedule a request to themselves, cancel a PT session they lead, and be given PT: chosen by a member for an Instructor-Bound package, or by an admin for one or for a private session |

- **Every Instructor works the rosters of the classes they lead:** search members, book a member (a free online seat, else a buffer seat), join, promote and remove on the Waitlist, cancel a member's booking (Return or Keep credit) or bring it back. It was a third switch, `manage_rosters`; the key stays in the API, always reported as held, so a portal tab from before keeps working, and setting it changes nothing.
- **Turning Manage PT sessions off** takes them off members' checkout and every PT picker at once. What they already have stays theirs: packages bound to them, a purchase paid for or being paid, and private sessions on the calendar.
- **A new Instructor starts with Schedule classes on and Manage PT sessions off.** An admin turns PT on for those who take it. An instructor who "should not do any type of scheduling" is one with both switched off.
- **Never a role, never on an Admin.** Admins hold every permission and are never gated by one; the API refuses an attempt to set permissions on an Admin (or to promote someone to Admin and set them in the same request), and the Staff list offers Permissions on an Instructor's row alone.
- **What an Instructor needs to teach is not a permission:** their own timetable, check-in by scan, code or manual tick, their own leave, teaching log and profile stay whatever the switches say.
- **Immediate.** A change is felt on the instructor's very next request, with no sign-out. A class or series made while a switch was on stays on the timetable when it is turned off; only an admin can then cancel it.
- **Set at invitation.** The invite dialog offers the two switches when the role picker says Instructor, Schedule classes on and Manage PT sessions off; an invitation with none stated gives the same. So does changing an Admin to Instructor for the first time; one changed from Instructor to Admin keeps their switches for a later demotion.
- **The backend refuses, the portal hides.** A refused action answers `403 forbidden_permission`, which the portal renders as "You do not have permission for this. Ask an admin." Hiding is a convenience; the backend is the truth.
- **Per studio.** A person who teaches at two studios is trusted separately by each.
- Every change goes through the staff audit trail like any other staff edit.
- **On the Staff page.** **Permissions**, on an active Instructor's row, opens "<name>'s permissions": the two switches, Cancel and Save, and nothing is saved until Save. It is the one place they are changed after the invitation. The Instructors tab says whether each has **PT sessions** (Yes or No), as a column, or a line under the name where there is no room for one; the person's Info lists both switches, on or off, and its edit form has neither.
- **A row's actions on the Staff page** are **Info**, **Permissions** (Instructors tab) and **Archive**, and on Archived **Info**, **Restore** and **Delete**, each only for who may. Archive and Delete are red. They are text buttons where the list has columns; on a phone they are in a three-dot menu at the right of the row, "More options for <name>", on every row so the rows line up. A dialog opened from it gives focus back to it.
- **In the instructor portal.** The portal learns the switches from `me`, and one helper (`fe-portal/src/lib/instructor-permissions.ts`, Admin always yes) decides every button they govern. With Schedule classes off, "+ Class", Repeat weekly and the per-class Cancel (on My schedule's List and on the class page) are gone, and the New class page says to ask an admin. With Manage PT sessions off, "+ PT Session" leaves My schedule, PT Requests leaves the instructor's navigation and its pending badge is not fetched; PT sessions they were given before stay on My schedule and the check-in desk.

### 14b. Invitation rules

**Who can invite whom:**
- Admins invite admins and instructors.
- Instructors cannot invite.
- **Nobody registers themselves as staff.** An email nobody invited gets no account and no email. Typed into the portal's sign-in form or "Forgot password", it is told it is not registered as staff at this studio and to ask a studio admin for an invitation. Archived and deleted staff are told the same.

**Invitation flow:**
- Inviter enters the invitee's email and role (Admin or Instructor), and for an Instructor the two Instructor Permissions (Schedule classes on and Manage PT sessions off, unless changed). No locations are captured.
- System sends a magic-link invite email. Invitee clicks link → sets password → lands on `/admin` (dashboard, with the first active location selected in the location switcher).

**Invite token:**
- Expires after **7 days** (hardcoded).
- On expiry: token invalid; invitee record stays `pending` until admin resends or revokes.
- Resend generates a fresh 7-day token.
- Admin can revoke or resend a pending invite at any time.

**Post-acceptance default:** Admin → lands on `/admin` (dashboard); Instructor → lands on `/instructor`.

**Email uniqueness:**
- Emails are unique within the **staff space.** One email = one staff account.
- Staff and client spaces are **independent** — the same email can exist as a client in the client app and as a staff member in the admin app. They are treated as separate identities with separate sessions. No cross-login.

### 14c. Archive & removal rules

**Staff accounts (admin + instructor):**
- **Archive:** active sessions are force-logged-out immediately; pending invites the staff member sent remain valid. Their own invitation, if they have not accepted it yet, stops working, and no set-password email goes to them. An archived account can be unarchived; someone who never accepted goes back to pending, with their invitation open again.
- **Delete:** a soft delete, allowed only on an already-archived account — audit log integrity depends on actor identity surviving.
- **Admins manage every staff account, including other admins:** archive, unarchive, delete, change role, and sign out everywhere. Instructors can do none of these.
- **No self-archive and no self role-change** — a staff member cannot archive their own account or change their own role.
- **Last-admin guard:** archiving a staff member, or changing their role away from admin, is refused when they are the studio's only active admin (role admin, status active, not soft-deleted); the error tells the caller to promote someone first. The count and the write share a transaction, so two concurrent removals cannot both pass. Delete needs an archived account, so it needs no separate check. Signing out everywhere is not guarded — the admin can sign back in.

---

## 15. Clients

### 15a. Customer List (`/admin/customers`)

The page is **Customers** in the nav and lives at `/admin/customers`; `/admin/clients` and `/admin/clients/:id` redirect there permanently (`fe-portal/next.config.ts`). Only the page moved — the API behind it is still `/portal/admin/clients` (`be-portal.md` § `clients.ts`), and the domain word in the backend is still *client*.

- **Paged on the server** (25 / 50 / 100 per page, default 50) with the total shown — a studio migrated from another system arrives with thousands of members, and the list never loads them all.
- Searchable by name, email or phone — across every member, not the page on screen. The search box is debounced (300 ms) and any change of search, filter, sort or page size goes back to page 1.
- Filterable by status (All / Active / **Trials** / Blocked — the Blocked pill is admin-only). Sortable by newest joined (default) or name A–Z.
- The position (search, filter, sort, page, page size) is kept in the address bar (`?q=&filter=&sort=&page=&size=`), so opening a customer and pressing Back returns to the same page.
- Each row shows: name, email, phone, join date, status chip. Row → the customer's profile.

**Trials filter — the trial funnel.** Selecting **Trials** narrows the list to members who bought a trial of any type and answers the three questions about them in one screen: how many bought a trial, how many attended it, how many converted. Three tiles sit above the list (each with its share of trials), and the table swaps Joined for **Trial started**, adds **Attended**, and reads the status column as **Converted** / **Follow up**.

- **Attended** is attendance *on the trial package*, never the member's attendance overall — someone who skipped their trial and returned later on a bundle reads zero, and zero is the follow-up signal.
- **Converted** means they paid for a package that is not another trial. A comped grant is not a conversion; a second trial is not one either.
- The tiles count **every member the filter and search match**, across all pages — the backend returns them as `funnel` beside the page — so a search narrows the figures with the list rather than contradicting it, and the page size never changes them.
- **By Entity (#565).** A studio with two or more Entities gets an **Entity** select beside the pills, shown only under **Trials** (hidden at one Entity). Chosen, the list keeps members with a trial in that Entity, the tiles' heading names it ("Pilates trials"), **Attended** counts classes that Entity's trial paid for, and **Converted** means they paid for a non-trial, non-comp package of that Entity. The choice is part of the address-bar position (`entity=`), is sent to the list read as `entity`, and is dropped when the admin leaves Trials.
- The funnel lives here rather than on Finance because it is a question about a client, not about a period (`be/docs/adr/0003-finance-reads-as-a-general-ledger.md`).
- "+ Customer" adds a member (`POST /portal/admin/clients`) with the details sign-up asks for: first and last name, email, phone (country picker, Singapore first) and gender. **Email them an invite** is on by default and sends the `client_invite`; turned off, nothing is mailed and the studio tells the member itself. Either way the account has no password, and the member's first sign-in mails them the set-password link. Most members self-register via the client app or arrive by import.

### 15b. Customer Profile (`/admin/customers/[id]`)

One read, `GET /portal/admin/clients/:id`, fills the page.

**Layout.** From the top: their picture, name, email and phone, with **Add sale**; an amber box with what needs dealing with, when anything does; then four tabs, **Packages**, **Bookings**, **Payments** and **Account**, each one plain list (Account, its facts). A list's row is its main figures and nothing to press but itself: it opens a centred dialog with everything about that one thing, a line to each fact, **Change** beside what can be changed, and what gives it back or cancels it at the foot. A form opened from a dialog stands over it and closes back to it, with the new figures.

**The amber box** is over every tab, each line with one button: blocked (**Unblock customer**), a Booking ban and its reason (**Lift ban**), each PayNow payment to confirm (**Review**), each part-paid purchase (**View**), which says that nothing is to be used yet.

**The address** keeps the tab and which of its lists is shown (`?tab=bookings&show=cancelled`, `?show=past`), so Back from a receipt returns to Payments. A link that names a purchase (`?purchase=`, from the bell and Partial payments; `?booking=` for a workshop place imported with no purchase) opens it: its tab, its list, its row first and ringed, and its dialog. One that only a payment stands for (merch, a corporate package, an Add-On bought on its own) opens under Payments. `?tab=credits`, from when Credit history was a tab, opens the first package. Closing that dialog, or picking a tab, drops the link from the address, so it opens again when it is followed again (`lib/customer-page.ts`).

Packages, workshops, bookings, payments and Credit history each start at 10 a page (25 and 50 on offer), and turning a page brings the top of the list back into view. When a refresh after a save fails, any dialog closes to the page, which stays with a warning and **Try again** in view, so a save that worked is never read as one that failed; until the page is read again, packages, payments and bookings open but offer no change, and Add sale and a PayNow payment's Review wait, so nothing is done twice.

**Account** — three cards:
- **Profile.** Name, phone, gender and date of birth when given, join date, first and last visit, attendance, and who referred them (linked to their profile). **Edit profile** changes the name, phone and gender. A missing phone reads **Add phone** under the name at the top.
- **Sign-in.** Their email, **Change** (the address they sign in with, #176); a set-password link, **Send link** (asks first); how many sessions they hold, **View** (where, and **Sign out everywhere**); their data, **Download**.
- **Restrict or remove.** **Ban** or change the ban, **Block**, **Delete** (§15c).
- **A tag beside the name:** Blocked, else **Booking ban** while one runs, else none.
- **Attendance** is the sessions attended, and the no-shows and late cancels when there are any, counted over every booking the member has ever had (not just the history listed below). Late cancels are the bookings whose Status is **Late cancel** (§11): a class cancel whose credit was kept — a member's Late cancel, an over-cap cancel or staff's Late cancel — and a late cancel on an Unlimited Plan, which had none to keep. One whose credit staff have returned is no longer counted; a private session's kept session is not one (`be/CONTEXT.md` § Late cancel).

**Packages** — one list at a time, **Current**, **Past** or, for a member with any, **Workshops**, each with its count:
- **Current** — what the member can still use: running (clock started, something left) first, then **Not started** (Dormant, waiting for a first booking), soonest-ending first. A row is the package, **Left** ("6 of 20 credits", or "Unlimited"; in amber at the last one), **Valid until** (a date, "Not started" while Dormant, or "No expiry"), **Bought** and **Paid**; on a phone, the package, its end and what is left. A trial, a gift and an offline sale say so in small words under the name, so S$0.00 is not read as a discount; a workshop place does too.
- **Its dialog** adds the Home Location and Add-On of an Unlimited Plan or the Bound Instructor of a PT one, **Used**, what qualifies the amount paid, and **Sold by**, with the changes of §15d beside them, then its Credit history (§15d).
- **Used** is how many of its classes and sessions were attended or a no-show, the count the refund notice is worded from. A late cancel, a class never marked and one still to come are not in it, so it need not equal total less Left. On an imported package it counts the past visits that came across and were matched to it, and none from before the import's `history.from` (`mindbody-import.md`).
- **Past** — expired, used up, or ended (Refunded when its money went back), newest first, with that word in a **Status** column. Same dialog, same changes, so an expired pack can still be extended or refunded.
- Which list a package is in is the backend's `standing` (`running` / `dormant` / `expired` / `used_up` / `ended`); the portal never re-tests dates and balances.
- **Paid.** The amount, and under it the list price and the money off where the two differ, and the Promo Code. A package with **no online payment and not given free** — every package a migration brings over from another system arrives like this — reads "Offline" under the amount with **no discount derived**: the figure is what the old system recorded, and a list-minus-paid there would invent a discount nobody gave.
- Multiple packages of the same type are listed separately (e.g. two overlapping credit bundles).
- **Workshops** — each place they paid for or were given: its ticket, when it was bought and what was paid, tagged while a cancelled one's money has not come back.
- **Add sale**, beside their name, opens **Add a sale**, which records a sale the studio has already been paid for (`be/CONTEXT.md` § Staff Sale). The admin picks an **Item**: any package on sale, with its Home Location, Add-On or Bound Instructor where it needs one, a Merch item or a workshop tier (an ended workshop too, marked **Passed** beside its date); the price fills in with the catalogue's and can be changed, up, down or to S$0; and they pick **Card**, **PayNow**, **Cash**, **Bank transfer** or **Gift**, and under **Sold by** who sold it, **Self-purchase (customer)** first and then the staff. Picking PayNow shows one line under it: "PayNow: check the money has arrived first." Neither is picked for them, the sale cannot be added without both, and no card is charged. Gift sets the price to S$0, and S$0 is recorded as a gift whichever was picked. A note is required for a gift or a changed price, and only staff see it. The button reads **Add package**, **Add merch** or **Add and book place** for what is picked, and **Add sale** before anything is. The Receipt goes in the customer's account, and the sale is in Finance under its method; a gift is listed there but counted in no total. Each package, workshop purchase and payment on the page says **Sold by**, or Self-purchase, with **Change** (**Set** while nobody is recorded), the same control as in Finance.
- The one list is grouped **Class packages**, **Private training**, **Merch** and **Workshops & retreats**, and searched. If the Merch or the workshops can't be loaded, the rest can still be sold and the form says what is missing.
- Under **Merch** is every item on sale, by name and price; archived ones are left out. One item is sold at a time, as in the member's checkout. It is then in the member's merch history and under **Payments**.
- Under **Workshops & retreats** is every tier of every upcoming workshop, then of every ended one (marked **Passed**, to record who came), at every location: "Workshop · Tier" at the price now, early bird or Promotion included, with the days that tier covers and where. A tier with no room is greyed as **Full**, and a workshop the customer already holds a place in as **Already booked**. Method, price, note, gift and Receipt are as for a package, and the place is booked as soon as it is added. If it overlaps another booking of theirs, the form says which, and **Add anyway** goes on. It is then under **Packages**, **Workshops**, with the same **Refund purchase…** or **Take back gift…**, which ends the place.
- **Taking one back.** A card, PayNow or cash one offers **Refund purchase…**, whose dialog says to give the money back by hand; a gift offers **Take back gift…**. Either ends the package, cancels what was booked on it, and marks the Receipt refunded. **Remove free package…** is only on a free package with no sale behind it. A package brought over from another system offers **Mark as refunded…**, which does the same: the admin gives the money back themselves.
- **Payment disputed** badges a package whose payment the customer's bank wants back. It can't book anything new until the bank decides; the bell gives the deadline to answer in Stripe.

**Bookings** — one tab, filtered to one of three lists with counts, matching the member's own (#352):
- **Upcoming** — everything still booked from now on, soonest first: classes, private sessions and workshops. The dialog of a confirmed, not-attended one offers **Cancel booking…** (the staff cancel dialog, §12), then shows what became of it.
- **History** — what was held: the most recent 50 past bookings that were not cancelled (Attended, No-show, or Not marked — in the past, confirmed, never marked), newest first.
- **Cancelled** — every cancelled class (trial included), private session and workshop, the moment it is cancelled whatever its start time, newest cancellation first, the most recent 50. A private-session request withdrawn or expired while still pending is listed too, as "Private session request", "Not scheduled". Each: what it was and when, when it was cancelled and by whom (in its dialog) — **Member**, the named staff member, **Automatic** (a Void, a Remove, a Package rule change, a request's expiry) or **Studio** (a cancel recorded before staff were named) — and one outcome, the line the server's cancellation summary words — the member's own outcome line but for whose cap and card it is: "Credit returned" / "N credits returned" ("Session returned" for a private session), "Late cancel · credit not returned", "Cancelled over their cap · credit not returned", "Credit not returned", "Cancelled by the studio · …" for the studio's, "Refunded to their card" (a workshop's money; "Refunded by the studio" where it took the money itself), or "Nothing to return"; a kept credit is toned as a warning. Corporate requests stay on the corporate requests page.
- Each row: session name (class type, "Private session", or workshop · tier), date and time, location, and what paid for it, with how much ("Bundle of 20, 1 credit"; "ClassPass"); the instructor is in its dialog.
- Imported history (a migrated studio's past classes, check-ins and late cancels) is ordinary bookings and reads the same.

**Payments:**
- Every payment recorded here, online or taken by the studio, newest first: date, what it was for, amount, status (Paid / Pending / Refunded / Failed, or Refund processing / Payment disputed / Lost to dispute / Part refunded, with how much went back), receipt link.
- A row is the item, its date, status and amount. Its dialog adds **Sold by** and the receipt. A status is a tag only where somebody has something to do about it, and plain words otherwise, here and on the page's other lists.
- **Refund purchase…** is in the dialog of a sale that is nowhere else on the page: Merch, a corporate package, or an Add-On bought on its own. Refunding an Add-On puts the plan back to its home studio only.
- Merch given as a gift has no payment, and is listed here all the same, at S$0.00 and marked **Gift**, with **Take back gift…**. Once taken back it says when.
- A sale with no payment that is on no other list here is a plain line too, with **Sold by** and no Refund: a free item or S$0 corporate package the customer took (marked **Free**), and a workshop place that is over (an imported one since refunded, a gift taken back, a free one cancelled). So everything Finance lists for a customer can be corrected from this page.
- Empty for a member whose packages were all imported or given free — what was paid for those is on the package's row, and the empty state says so.

**Notes:** there is no notes field on a member (`clients` has none). Adding one is a schema change, not built.

**Cancellation history:** the Cancelled list above. **Not built:** the running cancellation count against the Cancellation Cap (§4) for the current cycle, and its reset date.

**Attendance record:** the totals under Account. **Not built:** the same split by session type (class / workshop / PT).

**Referrals:**
- Referred by: name + link to referrer's profile (if applicable).
- **Not built:** the list of clients this person has referred.

### 15c. Account Status

Two states: **Active** and **Blocked**.

- **Active** — default. Client can browse, book, and cancel normally.
- **Blocked** — client is locked out of the booking app entirely (their sessions at the studio ended, refused a new one, and rejected by `requireActiveClient`) and hidden from the default directory listing. Existing upcoming bookings are unaffected (not auto-cancelled).

Admins block from the client profile ("Block") and reverse it from the banner on the same page ("Unblock"). Blocked clients are reachable via the admin-only **Blocked** filter on the clients list. Beside it, **No email** lists members imported without an address, and **Bouncing** those the studio's email isn't reaching, each with why (bounced, marked as spam, blocked by the mail provider) and since when; the bell's bouncing row opens it. No reason note required (internal action).

**Ban from booking** is the lighter step, for repeated late cancels and no-shows: an Admin picks a number of days (7 to start with) and may note why. Until it ends the member keeps their account and bookings but cannot book a class, workshop or private session or join a waitlist; the member app tells them until when, never why. The profile shows the ban with its reason and a **Lift ban** button, and it ends by itself (`be/CONTEXT.md` § Booking ban).

No hard delete — client records are never permanently removed (preserves booking history, check-in records, refund audit trail).

### 15d. Manual Package Adjustments

**Admin-only.** There is no read-only mode on client profiles; instructors cannot reach them at all.

The changes in a package's dialog, each beside the fact it changes, all written into the same immutable `manual_adjustments` audit ledger:

| Change | Available on | Ledger row |
|---|---|---|
| **Left**, add or take away (`+N` / `−N`) | `credit_bundle`, `trial`, PT pack | `delta: signed integer`, `reason: "+N: <reason>"` or `"−N: <reason>"` |
| **Left**, set the number left | `credit_bundle`, `trial` | `delta: target − current` (computed), `reason: "Set <N>: <reason>"` |
| **Valid until** | every kind | `delta: 0`, `reason: "Expiry changed from <X> to <Y>: <reason>"` |
| **Home studio** | `unlimited` | `delta: 0`, `reason: "Home Location changed from <X> to <Y>: <reason>"` — one row per plan moved, because the Activated plan and any Dormant renewal move together (spec-pre-launch-batch.md §7). Bookings are untouched. |

**Fields:**
- Adjustment / target / new expiry — depends on action.
- Reason — free-text, required.

**Rules:**
- Balance cannot go below zero — adjustment / set-balance is blocked if it would result in a negative balance.
- A refunded package (Voided, be/CONTEXT.md § Void) offers none of these actions, expired or used up as it may also read; the backend refuses each with `package_voided`. An expired or used-up package that was never refunded keeps them all.
- Every action is recorded with timestamp, acting admin, package, delta, reason — immutable.
- _As built (#353):_ the old **"Package adjustments"** list is replaced by **Credit history**, in the package's own dialog. Each row is a Credit movement (backend-architecture §4i) in words — Booked, Returned, Late cancel · credit not returned, Over the cancellation limit · credit not returned, Staff cancel · credit not returned, No-show · credit not returned, Expired, Adjusted by staff, Private session requested, Request cancelled · returned — never a raw code like `client_cancellation_refund`. It shows the signed amount, the class or private session and its time, the staff member's name (or Member / System), an adjustment's reason, and the balance after; an expiry shows what it took and a balance of 0. Newest first, with "History from <date>" at its foot. An empty history of a package held since before the record began (`starts_partway`) says that earlier activity isn't listed, not that nothing has moved. Read by `GET /portal/admin/clients/:id/packages/:pid/credit-history`; each action above writes its ledger row and its movement together.
- Adjustments do not affect cancellation cap counter (§4) — they are an admin override, not a client action.

---

## 16. Emails

> **Switches, not a template editor (#467).** A studio turns individual emails on or off; it does not edit their wording. The template editor this section used to describe, and its `/portal/admin/notifications` stub routes, are deleted.

### 16a. Overview

- **The portal has no Emails page** while the platform sends on Resend Free: 100 emails a day for every studio together, received ClassPass emails included, and past that sign-in codes stop too (`mail-identity.md`). Which emails go out is the platform's choice, made by the defaults below. A switch is changed through the admin API (`PATCH /portal/admin/emails/:slug`, be-portal.md § `emails.ts`).
- **Every email can be switched**, for the whole studio, sign-in codes included. An off switch stops the email whoever's act it announces, a booking staff made for a member included.
- **Off by default** is what the reader can already see in the app. A member's Receipts are under Account → Receipts. **On by default** is sign-in and account mail, refunds, PayNow problems, and what the studio or the system did to a member's booking.
- **A switched-off email leaves a trace.** It is not sent, and the email log records a `skipped` row, so support can answer "why didn't I get an email?".
- **Every change is in the studio's audit log** (who, which email, from, to). Instructors cannot see or change the switches: the API refuses them. Members never get email settings. The super portal has no controls over a studio's switches in v1.
- The switches travel in a studio's archive and restore.
- Each email's wording is the platform's, the same for every studio, with the studio's own name, logo and links; it is not editable. It is rendered from code on every send (`backend-architecture.md` § Email copy).

The one classification of every email, which the send check and the API both read, is `STUDIO_EMAILS` in `be/src/services/notifications/switches.ts`:

| Group | Off by default | On by default |
|---|---|---|
| To members | `class_booking_confirmed`, `class_cancelled_credit_returned`, `class_cancelled_forfeited`, `pt_cancelled_session_returned`, `pt_cancelled_forfeited`, `pt_request_submitted`, `credit_expiry_reminder`, `package_purchase_confirmed`, `trial_pass_purchase_confirmed`, `corporate_purchase_confirmed`, `purchase_receipt`, `workshop_purchase_confirmed` | `sign_in_code`, `password_reset`, `client_invite`, `purchase_refunded`, `admin_cancel_class`, `admin_cancel_pt`, `admin_cancel_workshop`, `class_rule_cancelled`, `pt_request_cancelled`, `pt_session_approved`, `pt_request_expired`, `class_waitlist_promoted`, `booking_cancelled_by_studio`, `class_changed`, `pt_session_changed`, `workshop_changed`, `complimentary_removed`, `paynow_payment_rejected`, `paynow_confirmation_undone`, `client_email_changed_notice` |
| To staff | `checkin_nag`, `leave_request_submitted`, `leave_approved`, `leave_rejected`, `leave_revoked` | `instructor_cancel_class` (nothing in the portal's bell says it), `staff_two_factor_code`, `staff_password_reset`, `admin_invite`, `instructor_invite`, `staff_email_change_link`, `staff_email_changed_notice` |

- `pt_request_cancelled` is one email for a member's and a staff cancel. `checkin_nag` goes to the instructor alone (to every admin only when that instructor is archived).
- Eight tell the member what staff did to their booking, money or account: `booking_cancelled_by_studio` (staff cancelled one booking), `class_changed`, `pt_session_changed` and `workshop_changed` (it moved time or Location), `complimentary_removed` (removing a complimentary package cancelled their bookings), `paynow_payment_rejected` (staff did not find a PayNow transfer), `paynow_confirmation_undone` (staff undid a confirmation made by mistake) and `client_email_changed_notice` (to the old address when an admin changes a member's email).
- `classpass_overbooked` is gone: nothing sent it once a ClassPass booking on a full class started waiting in line instead of taking an Overbook seat.
- The super portal's own `platform_*` mail is not a studio's and is not listed. `welcome`, `referral_credited`, `pt_session_declined` and `workshop_waitlist_promoted` are no longer templates at all: nothing would have sent any of them (a request is never declined in the app, §9, staff schedule or cancel it; a workshop has no waitlist to promote from, `spec-waitlist.md` §12), and migration 0138 removed their rows.

### 16b. Template List

The emails' triggers, for reference. The variables column is what this spec first asked for; what each email is given today is `be/src/services/notifications/variables.ts`, and what it says is `email-copy.ts` beside it. The struck rows are not sent.

**Auth**

| # | Template | Trigger | Recipient | Key variables |
|---|---|---|---|---|
| 1 | ~~Welcome~~ | Retired: no `welcome` template exists | — | — |
| 2 | Password reset | Client requests password reset | Client | `{{client_name}}`, `{{reset_link}}`, `{{expiry_time}}` |

**Bookings**

| # | Template | Trigger | Recipient | Key variables |
|---|---|---|---|---|
| 3 | Class booking confirmed | Client books a class | Client | `{{client_name}}`, `{{class_name}}`, `{{instructor_name}}`, `{{date}}`, `{{time}}`, `{{location}}`, `{{credits_used}}`, `{{credits_remaining}}` |
| 4 | PT request submitted | Client submits PT request (§9) | Client | `{{client_name}}`, `{{instructor_name}}` (the studio: a request names no instructor), `{{starts_at}}` (every time proposed) |
| 5 | PT session approved | Admin/instructor schedules the PT request (§9, the implicit approval) | Client, and a 2on1 partner | `{{client_name}}`, `{{instructor_name}}`, `{{starts_at}}`, `{{location}}`, `{{qr_url}}` |
| 6 | ~~PT session declined~~ | Retired: a request is never declined in the app, staff schedule or cancel (§9), and no `pt_session_declined` template exists | — | — |
| 6b | PT request expired | The expiry job ends a pending request unanswered | Client | `{{client_name}}`, `{{instructor_name}}` (the studio), `{{starts_at}}` (every time proposed), `{{refund_line}}` (the sessions the package took back; empty for a package a Refund Voided) |
| 7 | Workshop purchase confirmed | Client purchases a workshop tier | Client | `{{client_name}}`, `{{workshop_name}}`, `{{tier_name}}`, `{{date}}`, `{{location}}`, `{{amount_paid}}` |

**Client-initiated cancellations**

| # | Template | Trigger | Recipient | Key variables |
|---|---|---|---|---|
| 8 | Class cancelled — credit returned | Client cancels within cap + within window | Client | `{{client_name}}`, `{{class_name}}`, `{{date}}`, `{{credits_returned}}` |
| 9 | Class cancelled — forfeited | Client cancels late or over cap and the credit is kept (an Unlimited Plan's cancel spent none, so sends none) | Client | `{{client_name}}`, `{{class_name}}`, `{{date}}`, `{{reason_line}}` (`forfeitLine`) |
| 10 | PT cancelled — session returned | Client cancels within cap + within window | Client | `{{client_name}}`, `{{instructor_name}}`, `{{date}}`, `{{sessions_returned}}` |
| 11 | PT cancelled — forfeited | A member's cancel of a private session booking, of their own scheduled request, or of their seat on a manual session, keeps the session (past the cap; inside the window it is refused) | Client | `{{client_name}}`, `{{instructor_name}}`, `{{starts_at}}`, `{{reason_line}}` (`forfeitLine`) |

**Admin-initiated cancellations**

| # | Template | Trigger | Recipient | Key variables |
|---|---|---|---|---|
| 12 | Class cancelled by admin | Admin cancels a class instance (§7a) | All booked clients | `{{client_name}}`, `{{class_name}}`, `{{date}}`, `{{credits_returned}}` |
| 13 | PT cancelled by admin | Admin/instructor cancels PT session (§7a) | Client | `{{client_name}}`, `{{instructor_name}}`, `{{date}}`, `{{sessions_returned}}` |
| 14 | Workshop cancelled by admin | Admin cancels a workshop (§7a) | All attendees | `{{client_name}}`, `{{workshop_name}}`, `{{amount_refunded}}` |
| 14b | Booking cancelled by a package rule change (`class_rule_cancelled`) | Admin changes a class's Packages accepted so the package that paid is refused (§10) | Each client whose booking it cancelled | `{{client_name}}`, `{{class_name}}`, `{{date}}`, `{{package_name}}`, `{{credits_returned}}` |

**Packages**

| # | Template | Trigger | Recipient | Key variables |
|---|---|---|---|---|
| 15 | Package purchase confirmed | Client purchases any package | Client | `{{client_name}}`, `{{package_name}}`, `{{amount_paid}}`, `{{credits_or_sessions}}`, `{{expiry_date}}` |
| 16 | Credit expiry reminder | 7 days before credit bundle expiry (hardcoded) | Client | `{{client_name}}`, `{{package_name}}`, `{{credits_remaining}}`, `{{expiry_date}}`, `{{days_until_expiry}}` |

**Staff**

| # | Template | Trigger | Recipient | Key variables |
|---|---|---|---|---|
| 17 | Instructor invite | Admin creates instructor profile (§14b) | New instructor | `{{instructor_name}}`, `{{studio_name}}`, `{{invite_link}}`, `{{expiry_days}}` |
| 18 | Admin invite | Admin sends admin invite (§14b) | Invitee | `{{studio_name}}`, `{{invite_link}}`, `{{expiry_days}}` |
| 19 | Check-in nag | Check-in still `pending` 24h after event end (§11) | Assigned instructor | `{{instructor_name}}`, `{{session_name}}`, `{{date}}`, `{{pending_count}}`, `{{checkin_link}}` |

---

## 17. Waivers

> **Not being built** (product decision, 2026-10-24; #233 closed as not planned). There is no waiver editor, no waiver at registration and no waiver line on a client's profile; the portal's `/admin/waiver` page, the member app's `/waiver` page and their routes are gone.

---

## 18. Workshops (multi-day, on the Schedule)

Workshops are created and edited from the Schedule (§7c), where each one's days show at its own location (`location_id`), or from Workshops & Retreats (§7e), which lists every location's.

### 18a. Data shape

**`Workshop`:**
- `id`, `name`, `class_type_id`, `location_id`
- `instructor_ids: string[]`
- `cover_url`, `additional_images: string[]`
- `description_html`
- `days: WorkshopDay[]`
- `tiers: WorkshopTier[]`
- `lifecycle` — draft / published / archived

**`WorkshopDay`:**
- `id`, `date`, `start_time`, `end_time`
- `capacity` — structured (`waitlist + online_booking + buffer`, per §7d)
- `base_price_sgd`

**`WorkshopTier`:**
- `id`, `workshop_id`
- `name`, `description`
- `day_ids: string[]` — which `WorkshopDay`s this tier grants access to (subset or all)
- `price_sgd`
- `early_bird_price_sgd: number | null`
- `early_bird_cutoff_at: string | null`

### 18b. Three-stage editor

1. **Basics** — name, description, class type, location, instructors, cover + additional images.
2. **Days** — date entry (range mode or individual dates) with per-day `start_time`, `end_time`, `base_price_sgd`, and `<CapacityFields />`.
3. **Tiers** — at least one tier required. Each tier picks which `day_ids` it covers, a name, regular price, and optional early-bird price + cutoff.

*As built:* a new workshop and an edit are each saved in one request (`POST /workshops`, `PATCH /workshops/:id`), and a refused save changes nothing.

### 18c. Derived tier capacity

Tier capacity is **derived**, never stored:

```
tier.max_capacity = min(day.max_capacity for day in tier.day_ids)
```

A tier can never sell more than the smallest constituent day's room. This handles "Full event" tiers (limited by the tightest day) and partial-coverage tiers (e.g. Day 1 only) uniformly.

### 18d. Schedule rendering

In the scheduler, each `WorkshopDay` auto-renders as one tile with a `Day N/M` chip — there is no separate "workshop instance" record. The scheduler's "+ Workshop" button starts a *new* workshop (§7c): it hands the picked slot to this editor as the first day. Existing workshops are not re-picked from the scheduler.

### 18e. Cancellation

Unchanged from prior spec: workshops are non-refundable and non-cancellable by clients. Only admin can cancel a workshop (nobody is refunded automatically; an admin refunds each paid place, per §7a).

---

## 18f. A failed read is not data (as built, #521)

The staff portal draws a failed read as a failure, never as an empty list, a zero or "Unknown" (`fe-portal/src/lib/failed-read.ts`; the member app's rule is `fe-client-features` § 9.3). Where a screen cannot stand without a read, it replaces the list with one line, "Couldn't load the staff list." and so on, with **Try again** (`components/ui/load-failure.tsx`); where it can, the line sits beside what did load.

- **Waiting, not failing.** A `401` on any call that sent the person's token ends the session (`lib/session-expiry.ts`, wired in `lib/api.ts`, handled by `lib/portal-auth.ts`): the token is forgotten and the session reads as signed out, so a studio's portal (`lib/workspace-context.tsx`) and the super portal (`components/platform/platform-shell.tsx`) each send the person to `/login?next=…`. A `503 maintenance` answer is the maintenance screen (`components/layout/maintenance-gate.tsx`). A screen whose read got either draws no failure of its own. A `401` on a call with no token, or a late one for a token since replaced, ends nothing.
- **Lists.** Staff, Leave, PT requests, Corporate requests (the tab's old rows are dropped on a failed tab switch), Partial payments, Merch, Workshops & Retreats, the Studios list on the super portal, Finance's transactions and period figures, the admin and instructor timetables, My schedule, the Instructor's PT requests, the Teaching log and My leave each say what could not be loaded, with no tab count (a "(0)") and no empty state beside it. The pickers behind "+ PT" and "+ Corporate" say they couldn't load the pending requests, not "No pending PT requests."
- **Searches and forms.** A failed member search (Add member on a roster, a private session's seat) says "Couldn't search members.", not "No members match.". Scheduling a PT request says it couldn't load the instructors and rooms rather than calling the bound coach no longer active, and cannot be submitted until they load. The workshop editor says it couldn't load the locations, instructors and rooms and cannot be saved until they do. The ClassPass setup guide says it couldn't check the locations waiting in review. The super portal's Studios page says when it couldn't check for running imports, and the maintenance switch says when it couldn't be read.
- **The bell.** When the first notification summary read fails the bell shows a warning mark ("!") and reads "couldn't check what needs attention", and the panel's To do tab shows no count; the sidebar badges draw nothing until a summary has loaded. Once a summary has loaded, a failed poll keeps the last number.
- **Shell.** If `/portal/auth/me` fails for any reason but a sign-out or a refusal, the page says it couldn't load the workspace, with Try again, instead of a spinner that never ends.
- **Archiving a location.** If the count of live Unlimited Plans that call the location home cannot be read, the confirmation says the app couldn't check, so archiving may strand members, and asks. The count is never taken as 0.
- **Refreshes and pickers.** A re-read that fails after the list was loaded keeps the rows under a notice saying so (Staff), never in place of them; one that fails with nothing loaded replaces the list. The instructor pickers on the scheduling screens mark every instructor "leave not checked" when the leave read fails, instead of saying nothing. The corporate session page says when it couldn't load its package, whose name and link are then missing. The bell keeps each workspace's counts apart, so a failed read at one never shows another's.
- **One line.** Every failed read in the portal is the same line, `components/ui/load-failure.tsx`: "Couldn't load …" with a **Try again** whose accessible name says what it retries.

---

## 19. Next Phase — Deferred Items

The following sections are out of scope for this phase and will be defined in the next design cycle.

| Section | Description |
|---|---|
| **Dashboard** | Admin landing page — key metrics (bookings, revenue, attendance), pending check-in alerts, upcoming sessions snapshot. |
| **Reports** | Aggregate analytics across instructors, class types, and locations — attendance rates, cancellation rates. *(Partly shipped: the money half lives on Finance §20.)* |
| **Audit log** | Immutable system-wide log of all admin actions — credit adjustments, cancellations, invites, status changes, role changes. Referenced throughout this doc as the record-keeping layer. |
| **Referrals** | Referral program mechanics — reward type, trigger (registration vs. first purchase), admin-configurable reward amount, referral link or code generation. |
| **Instructor portal** | Instructor-scoped admin view — own upcoming schedule, teaching log, self-service profile edit. |

---

---

## 20. Finance (`/admin/finance`)

The studio's money in one place, replacing the admin Payroll surface. Full behaviour, and the reasoning behind the layout, live in `docs/md/spec-finance.md` and `be/docs/adr/0018-finance-is-a-summary-and-a-report.md`; what matters for the nav is:

- **First in the sidebar's Money group**, with the PayNow, Partial payments and Receipts pages. Not Packages (it is not a catalogue) and not Settings (it is not config).
- **Admin.** Admins read the records, edit instructor pay, and say or correct who sold a sale.
- **Workspace-agnostic.** Most purchases record no Location at all, so filtering the ledger by the switcher would silently drop them; the page has a Location filter of its own instead. Rows with no Location show and count under **Any location** and say "No location" in their details and the CSV; they are no choice of their own.
- **Two tabs over one period**: **Summary** (Revenue, Expenses and Profit, as a statement whose every line opens its rows, and what is not counted yet) and **Report** (the period's four figures, then every sale, refund and session's pay in one table: pay typed in the row, search, filters, Export CSV, and **Adjust instructor pay**). The bell's `?needs_pay=1&from=&to=` opens Report on the sessions that need an amount, and the addresses of the older tabs open what they listed.
- **Above both is what the page is about**: the period (`PeriodControl`: a month at a time, or from its menu) and the **Entity** filter (All entities, then each one; rows filed under none count and show under All entities), shown only when the studio has two or more. Both narrow both tabs and the CSV together. What narrows the list is on Report, under the period's four figures, which it never moves.
- The trial funnel is **not** here; it is the Customers page's Trials filter (§15a).

---

## 21. ClassPass (`/admin/classpass`)

Admins only (in the sidebar under the location switcher, right under PT Requests, with the ClassPass badge); an Instructor never sees it. The studio forwards ClassPass's emails here so that ClassPass bookings land on the studio's own roster (#407). Built so far (#409):

The header shows whether the import is on. Below it are two tabs, kept in the address as `?tab=bookings|setup`:

- **Bookings**: the ClassPass bookings and what needs a person. **Needs review** (the review list below), **ClassPass bookings**, and **Roster check** (a one-line "Your rosters match" when nothing differs). Its tab counts the review items, roster differences and New bookings. There is no over-capacity section: a ClassPass booking for a full class goes on the class's waitlist, and shows in ClassPass bookings as waitlisted.
  - **It follows the workspace switcher**, and so do its tab's count and the sidebar badge: bookings on the active location's classes, and the review items and roster differences whose ClassPass location is mapped to it. A review item with no live location of its own (its location not mapped yet, not in the email, or mapped to a location since archived) shows, and counts, at every location, so it can't be missed (`services/classpass/location-scope.ts`); so do rosters that couldn't be checked. Switching starts every list at its first page. The bell still counts every location, and its link switches to the item's own.
  - **Columns.** Every table on the tab has the same ones in the same place (`components/classpass/class-columns.tsx`): Customer, Class, Date and time ("Sat 2 Jan, 4:00pm"), Location, then the table's own (Why it's here, Dismissed, Status, Difference) and its actions. What an email or a roster didn't say is "–". Where six don't fit, the date and location stand under the class, and on a phone under the name; there, one that is missing is left out.
  - **Pages.** Each list shows 25 rows at a time with the portal's shared pager (25 to 100 a page), hidden while everything fits on one. Dealing with a row keeps the page. A bell link's item is put first. **Confirm all N** and the counts cover every page.
- **ClassPass bookings** lists every ClassPass booking at the location, each row with the full date of its class and no headings per day, with **Upcoming** (classes that haven't ended, soonest first) and **Past week** (latest first). Each row names the member (linked to their profile; a name typed all in lower case reads capitalised, `displayName` in `lib/person-name.ts`), and the class's name (linked to the class), date and time, and Location. On the right it shows an Overbook seat if it holds one, and its status: **New**, Confirmed (hover for who confirmed it), Attended, No-show, or Cancelled (struck through). The import puts a booking straight on its roster; until an Admin confirms it, it is **New**, with **Confirm** beside it, and the heading says how many are new, with **Confirm all N** when there is more than one. Confirming books, cancels and sends nothing. A booking an Admin makes from Needs review is confirmed as they make it. New bookings count on the ClassPass sidebar badge, never in the bell.
  - **Remove.** A live booking (not cancelled, not checked in) on a class that hasn't ended has **Remove**, which asks first: "Remove {member} from {class}?", "This only removes them here. Cancel the booking in ClassPass too, or they may still turn up." Confirming cancels it through the staff cancel the class roster uses (`POST /portal/admin/bookings/:id/cancel`; a ClassPass booking spent no credit, so there is nothing to return or keep). The list, the page's status and the sidebar badge refresh; a refusal shows the server's sentence in the dialog.
  - **Waitlisted rows.** A ClassPass member put on a full class's waitlist is listed too, tagged **Waitlisted** with "class full" and "#N in line"; once their place ends it reads **Didn't get a seat** (the class started), **Removed from waitlist** or **Cancelled** (they cancelled on ClassPass). These rows link to the class like the others, are never New, and have no actions: staff add them to the class or remove them from its client list's Waitlist filter, where they read "Booked through ClassPass" instead of a package.
- **Setup**: the setup guide, the import switch and ClassPass address, Locations, and **Emails received** (a line saying how many and when the last one came, then a count for each outcome that has any). Its tab shows the steps done, e.g. `3/4`, until the guide is complete.

The page opens on Setup until the guide is complete, and on Bookings after. A bell link to a review item (`?review=<id>`) always opens Bookings.

- **Import switch.** On or off; off to start. While it is off, a trusted ClassPass booking or cancellation email is kept for review ("Arrived while the import was off"), and switching it on doesn't place those: the Admin books or dismisses each. Rosters and other ClassPass mail are kept as ignored either way.
- **ClassPass address.** The studio's private address, with a Copy button and a **Regenerate** action that confirms first: the old address stops working at once, and the studio has to change its Gmail forwarding to the new one. Where the deployment has no inbound domain the page says the address isn't available yet.
- **Setup guide** (top of the Setup tab). Four numbered steps in plain words for a studio owner using Gmail on a computer, each with a check that ticks itself from the status's `setup` facts (`setupGuide`, `lib/classpass.ts`); the first step not done is highlighted, and the steps after it stay readable:
  1. **Turn on ClassPass and copy your address** — a Turn on button and the address with Copy. Ticks when the import is on.
  2. **Add your address as a forwarding address in Gmail** (gear → See all settings → Forwarding and POP/IMAP → Add a forwarding address). Ticks when Gmail's forwarding confirmation has arrived, with a code or a confirmation link, or once ClassPass's own mail is getting through (step 3), since forwarding evidently works. A link shows as **Confirm forwarding in Gmail**, opening it in a new tab, with a note that it must be opened where the studio's Gmail is signed in (only a `https://mail-settings.google.com/mail/vf-…` link is offered); a code (Gmail's older format) shows with Copy.
  3. **Confirm the address and forward only ClassPass's emails** — confirm (the link, or the code under Verify), then a filter From `noreply@info.classpass.com` → Create filter → Forward it to the address. A warning box: keep **Disable forwarding** selected on the Forwarding page, or *all* the studio's email is forwarded; only ClassPass's go through the filter. Ticks when the first trusted ClassPass email of any kind arrives; the Daily Roster comes daily, so this may take up to a day.
  4. **Match your ClassPass location names** — the location names waiting in review (each once, with how many bookings wait on it) with the review list's Location picker and **Map location**, and a link down to the Locations panel. Ticks once there is a mapping. A name ClassPass writes later that isn't mapped is a review item on the Bookings tab, not setup coming undone.

  While a step is still to be done the page reads the status again every 10 seconds (not while the tab is hidden), so ticks appear by themselves, and re-reads the review list when new mail has arrived; it stops once all four are done. Then the guide folds into an **All set** banner with **Show setup guide**; while bookings still wait on an unmatched location name, the banner says how many instead. The page stays on Setup when the last step ticks, and opens on Bookings from the next visit.
- **Locations** (#410). The ClassPass location mapping editor: each name ClassPass writes for a location in its emails, as stored (lower case, single spaces, every dash `-`), with a Location picker that changes it at once and a Remove button; below, a form to add a name and choose its Location. Only live Locations are offered; a mapping whose Location has since been archived says so. Adding a second spelling of a mapped name is refused with "already mapped". Adding or changing a mapping imports the open review items from that name that now match, and the review list and status refresh.
- **Emails received.** When the last email arrived, and how many have been kept by outcome (imported, waitlisted, cancelled, no change, ignored, refused, unreadable, for review), listing only the outcomes that have any.

- **Needs review** (#413). The ClassPass review list: every ClassPass booking email the import couldn't place, oldest first. Each is one row: the member (capitalised when typed all in lower case), the class, its time and its location (the mapped Location's name, else the name ClassPass wrote), a badge with its reason (location not mapped, no class at that time, more than one class at that time, class cancelled, member removed, member already on the class, couldn't read the email), and one line saying what to do (`reviewNextStep`, `lib/classpass-review.ts`). The row leads with the one action that fixes it: **Map location** for an unmapped location, **Create class** when there is no class at that time, **Pick class** for any other booking that couldn't be placed, **Dismiss** for a repeat, a removed member, a cancellation or an email that names no member. Beside it is **Dismiss**, and nothing else: where the advice is not to pick a class but the item can still be booked, **Pick class** is in its details, under what the email said (`pickClassPlace`). **Create class** opens the new-class form filled in from the email (`createClassHref`): the booking's day and start time on the studio's clock, an hour long, its mapped Location (switching the workspace to it), and the class type whose name matches ClassPass's class name (none picked if no active type matches). Once the class is created the form returns to this tab with "Class created. Any ClassPass bookings for it have been booked in.": creating a class re-runs the review, which books the items that now match it. **Pick class** opens the picker below. The member's name opens the details: the member's email, the ClassPass location, the reservation ID and when it arrived, plus a **Show the email** toggle that shows the email as it arrived (HTML in a sandboxed frame, or its text). With nothing open the list reads "Nothing to review". A cancellation kept while the import was off is badged **Cancellation** and can only be dismissed; an item whose placing failed reads "Couldn’t be imported". **Pick class** (offered on a booking when the email named the reservation and the member, and the member hasn't been removed; the class gives the time and place) lists the live classes within a day of the booking's time, nearest first, as a list to pick one from (class, time and Location in full), and **Book {member}** books them as a ClassPass booking; **Dismiss** closes it without booking. An item whose location isn't mapped has a Location picker and **Map location**, which saves the mapping (or uses one already made to that Location) and imports every open item from that location that now matches, and refreshes the Locations panel; the toast says how many were imported and how many are still for review. Refusals read as words (already booked, already on the class, someone has already dealt with it). A closed item leaves the list, and the import status counts refresh.
  - **Dismissed.** The heading's **To review / Dismissed** switch lists the items dismissed at this location, latest first, each saying who dismissed it and when, with **Restore**; the toast after dismissing has **Undo**, which does the same. Restoring puts the item back in To review and runs the import on it once more, so if its class has been made meanwhile the member is booked (or waitlisted) at once, and the toast says which. Nothing is booked by itself while the import is off, for a booking kept because it was off, or once its time has passed. One the member has cancelled on ClassPass is badged **Cancelled on ClassPass** and has no Restore.
- **Roster check** (#415). ClassPass's `ClassPass Daily Roster` emails from the last week, compared with the ClassPass bookings on the classes they list, at the mapped Location: each difference is a row naming the member, the class, its start and its Location, and either **On ClassPass, not on roster** (ClassPass lists them; the class roster has no ClassPass booking for them) or **On roster, not on ClassPass** (a ClassPass booking ClassPass doesn't list). Names are compared ignoring case. A roster whose listing isn't mapped is listed as couldn't be checked. Nothing is booked or cancelled for the Admin; they act by hand.

Still to come behind the same page: the ClassPass badge on the roster (§10) and the member's profile (§15b).

## 22. PayNow (`/admin/paynow`, `/admin/paynow-settings`)

PayNow paid to the studio's own QR, confirmed by an admin (be/docs/adr/0016). Admins only.

- **PayNow payments** (Money, with a sidebar badge). At the top, how many are to confirm and what they come to, which is what Finance says is waiting. **To confirm**: each payment a member says they made, longest waiting first, with their phone and when they said so. **Confirm** asks again in the row: Cancel, or "Yes, S$280.00 arrived". **Not received** asks for a reason, which the member sees. **Past payments** below lists the latest decided, when and by whom, and what customers cancelled themselves, searched by customer or item and narrowed by status. **It arrived** still confirms one not received or cancelled whose money turned up, asked twice the same way; **Refund** records the refund of Merch, an Add-On or a corporate package. **Undo** takes back a confirmation made by mistake: what it gave the customer comes off their account, they are emailed, and the payment goes back under To confirm. It is refused once they have booked with it (refund it instead), and never offered on an Add-On. The same payments show on the customer's page (§15b) and in the bell.
- **PayNow settings** (Settings). The switch, whether card payments are connected, the QR picture, and the WhatsApp number and message, with a live example. It can't be switched on without a QR and a number. Switching it off stops new checkouts; payments already begun can still be finished and confirmed.
- **Refunds.** A package or workshop place paid by PayNow is refunded where any other is. The dialog says the admin sends the money back themselves.

## 23. Partial payments (`/admin/purchases`)

Every purchase a customer has part-paid and not finished. Admins only. Customers can't use any of them until they've paid in full, which the page says once.

- **Holding** and **Still to collect** at the top. Holding, and how many are listed, are Finance's own part payments figure, less anything given back in Stripe; a row that had some given back says how much.
- **Quietest first.** Each row has the customer (a link to their page, and their phone to ring), the item, what they paid, what they still owe and how long ago the last payment was. One with no payment for 14 days is marked "14+ days": those are what the sidebar badge and the bell count, less any an admin chose to keep waiting on. A permanently deleted customer's stays listed while the studio holds their money.
- **Refund** gives back everything still held and closes the purchase. It is not offered while a refund is on its way. Nothing is refunded by itself.
- A bell link (`?purchase=`) lists its purchase first and highlights it.

## 24. Receipts (`/admin/receipts`)

Every receipt the studio has issued, newest first. Admins only.

- **Period** (a month at a time, a named period or custom dates), All time until one is picked, so a search finds any receipt. Then a search by number, name or email, and filters by kind and status. All of it is kept in the address.
- Each row has the date, the number, the customer with the email on the receipt, the item with its kind, the status and the amount. It opens the receipt as the customer sees it.
- **Export CSV** is every receipt the period, search and filters keep.

---
