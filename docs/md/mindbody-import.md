# Mindbody import runbook

## 0. Snapshot production first. Every time, including a dry run.

```bash
ssh bp-bpvps2 'docker exec backup /app/bin/backup.sh booking-prod'       # exit 3 = green
ssh bp-bpvps2 'docker exec backup restic snapshots --tag booking-prod --latest 1'   # write the id down
```

Staging is not backed up, so an import into staging skips this step and has no way back but to
import again. **Exit 3 is success** (a one-target
run); anything else — stop, and do not import. Write the snapshot id in the import's ticket
before step 1.

If the import goes wrong, that snapshot is the way back:

```bash
ssh bp-bpvps2
docker exec backup /app/bin/restore-live.sh booking-prod <id> --confirm booking-prod
```

It restores beside live, snapshots live again, then swaps the two in one transaction; the
pre-restore database is kept until dropped. What it does and every refusal:
infrastructure repo, [`docs/backup-restore.md`](https://github.com/Blueprint-Agency/infrastructure/blob/main/docs/backup-restore.md),
"Restore to live".

## 1. Before the day: the decisions

Twenty-one decisions belong to the studio, not to the operator, and every one of them is a field in
the studio config. `transform` refuses to run while any is open, so the day cannot start until
they are settled. Walk this table with the studio's admin in a sitting of its own, well before
the freeze — decisions 11 and 12 are fixed **in Mindbody**, so they have to be done before the
*final* download, not after it.

| # | Decision | What the studio provides | Default if they have no view |
|---|---|---|---|
| 1 | Studio identity | Slug, display name, timezone, owner's admin email, and anyone else who runs the portal from day one (`studio.admins`). Optionally its Business details, which its Receipts print (`answers.json` `studio.businessDetails`: `businessName`, `registrationNumber`, `address`, `footer`, `receiptPrefix`), and its logo (`studio.logoUrl`: where the picture is hosted). Business details are read by a first import only, and the logo also by a **replace** of a studio with none: otherwise a replace keeps what the studio has, so change them on the portal's Business details page | — (required); a Business detail or logo not given leaves the studio's own as it is |
| 2 | Locations | Name, address, phone for each | — (required) |
| 3 | Rooms | Which Mindbody room spellings are one Room; capacity of each; which "rooms" are really off-site venues | Off-site venues dropped from Rooms |
| 4 | Class capacity | Seats per class, per Room, with exceptions per class name | Room capacity |
| 5 | Class Types | Which class names are the same Class Type (case, spacing and spelling variants) | Trimmed, case-folded name |
| 6 | Catalogue | For every pricing option: `sell`, `legacy` or `skip`; and for `sell`, the list price, sessions and length. Which PT packages are Instructor-Bound, so a member buying one chooses the instructor (`answers.json` `ptInstructorBound`: `bound` for every PT package, `except` patterns on the name); a package members already hold is not bound by it | `legacy`, with the inferred sessions and length; no PT package bound |
| 7 | Credit cost | Credits per class | 1 |
| 8 | Cancellation policy | Late-cancel window (hours) for classes and PT; cancellations allowed per cycle and cycle length, or no limit (`cancelCapEnabled: false`). Note: inside the window a member can still cancel a class until it starts but loses the credit, and cannot cancel a private session at all. A figure in `answers.json` `policy` (`classWindowHours`, `ptWindowHours`, `cancelCapEnabled`, `cancelCapCount`, `cancelCapCycleDays`, `ptBookInAdvanceDays`) wins over what `fill` reads off the reports | Class window: the cut-off members' own early and late cancels show; else 24 h, 24 h, 3 per 30 days |
| 9 | PT requests | How many days ahead a PT request stays open | 7 |
| 10 | Staff | Email and role (Admin or Instructor) for each person migrated; who is the owner; which of two records sharing a name is which. The Instructor Permissions instructors start with (`answers.json` `instructorPermissions`: a `default` list, and `byName` by Mindbody name for those who differ) | Instructor; former teachers archived; every instructor with Schedule classes on and Manage PT sessions off, so name who takes PT (`take_pt_bookings`) |
| 11 | Members with no email | Real email, fixed in Mindbody before the final download | Placeholder email, fixed later by an admin |
| 12 | Members sharing an email | Which member keeps it; real emails for the others | The one whose last visit (attendance history) is latest keeps it; others get placeholders |
| 13 | Several live packages at once | Nothing to choose any more (`be/docs/adr/0010`): each one Mindbody had started comes across running beside the others with its own Mindbody expiry, and one not started yet waits Dormant with its whole validity; a booking to come is paid by the soonest-ending running one that Covers the class and lasts until it, else the first Dormant one, and the member picks the payer from launch on | Accepted |
| 14 | Unlimited Home Location | Location for a member no report places | A plan Mindbody sold once per Location: the Location the option bought names (unlabelled: the main Location). Any other plan: Retention Management's location, then Membership's, then where their visits were sold, then the plan's name, then the main Location — the preflight counts each |
| 15 | Workshops and retreats, to come and past | Which to migrate (one `migrate` covers a category's days to come and its past runs inside `history`); tier (room type) prices; which days a tier grants, where not all; how instalments count | All with paid attendees; price = amount paid; every tier grants every day |
| 16 | Teacher pay | Use the pay-rate report's per-class amount for future classes; what to pay a per-head teacher's classes | Per-class rate, else Unpriced; PT at the trainer's Payroll PT rate |
| 17 | History | How far back; whether past purchases appear in Finance; with purchases, how each of Mindbody's payment methods is filed here (`paymentMethods`) | None on a quick rehearsal; classes and bookings from opening, purchases off |
| 18 | Not migrated | How to track live mat storage, lone access passes and corporate balances by hand | Listed in the preflight report |
| 19 | Class Series | Which weekly classes repeat, and the term end date to extend to | Proposed from the last 4 weeks |
| 20 | Cutover timing | Freeze start, launch date, the date Mindbody may be cancelled | — (required) |
| 21 | Waitlists | Every class has a waitlist; its length, from 0, is a figure staff type in the portal. Optionally, a figure for classes still to come (`waitlist.capacity`) and Class Types that take another (`waitlist.classTypes`, by name). `answers.json` `waitlist`, filled into the config by `fill`. Never open: `transform` does not wait on it | Switch on, every class at 0 until staff set a figure |

A studio that takes ClassPass bookings also gives its **ClassPass** setup (`answers.json` `classpass`:
`enabled`, and `locations`, the Location key each name in ClassPass's emails is), copied from the
portal's ClassPass page. Never open: left out, nothing is said. A **replace** keeps the studio's
ClassPass address, Gmail confirmation and switch, but deletes its Location names with the rows they
point at, so without this every ClassPass booking afterwards waits in review. A studio that never
opened its ClassPass page has no switch to keep: after a replace, turn it on there. A **new** studio is given
an address of its own, which its Gmail has to be pointed at once.

A studio that takes **PayNow** itself also gives the WhatsApp number members message once they have
paid (`answers.json` `paynow.whatsappNumber`, with its country code). A first import writes it and
leaves PayNow off, because it needs the studio's QR: upload it on the portal's PayNow page and turn it
on there. A **replace** keeps the studio's PayNow settings, QR included.

The studio's own answers — its slug, its Locations, its owner's email — live in the studio's
private folder outside the repository (`studio/answers.json` and the configs filled from it; see section 2).
None of them belongs in this repository.

Two more things to have in hand before the day:

- **A rehearsal that passed.** Run the whole of this file on staging at least once, with the
  history cutoff the launch will use, and keep the timings. See section 7.
- **The preflight sent and answered.** The rehearsal's `<studio>.preflight.md` is the list the
  studio works through in Mindbody: members with no email, members sharing one, and everything
  still live that does not come across. It is much shorter on launch day if they fix it once,
  early.

## 2. The download (cutover profile)

The migration tooling lives in `be/tools/mindbody/`, apart from the app (nothing in `be/src`
imports it, and it is not in the server image):

```
be/tools/mindbody/
  report-files.json   the report files the transform reads = the files the cutover download writes
  download/           the downloader: drives the studio's Mindbody sign-in in Chrome (Playwright)
  transform/          reports + studio config -> the super portal's import archive; fill, verify
```

The code is here; the **data is not**. Every report, config, answer and archive names real
people, so it lives in a private folder outside the repository, one folder per download:

```
<MB_EXPORT_ROOT>/
  .mindbody-login.env, auth.json     the studio's Mindbody sign-in and saved session (private)
  studio/                            the studio's own inputs: answers.json (for fill), the starter
                                     config (holds the invitation secret), decisions and notes
  <YYYY-MM-DD HHmm>/                 one download, named for when it started
    reports/Clients/<NN Report>/…    the Excel files, one folder per report
    reports/Staff/<NN Report>/…
    _logs/as-of.txt                  when the last report landed: the config's asOf
    config.<output>.json             filled configs, and the facts they were filled from
    <name>.zip + .ids.json + .preflight.md + .expected.json    each archive built from it
```

Set `MB_EXPORT_ROOT` in `be/.env` (see `be/.env.example`); the sign-in file and the saved session
default to `<root>/.mindbody-login.env` and `<root>/auth.json` (`MB_LOGIN_FILE`, `MB_AUTH_FILE`).
The downloader opens a visible Chrome window — Mindbody's studio search refuses a headless one —
so only someone with the studio's login runs it. On the day:

```bash
cd be
npm run mindbody:download -- --profile cutover --dry-run   # the plan: every file, view and date range; no browser
npm run mindbody:download -- --profile cutover             # the download, into a fresh <root>/<YYYY-MM-DD HHmm>/
npm run mindbody:download -- --login-only [--fresh]        # just check (or, --fresh, redo) the sign-in
```

The folder it writes is what `transform --export` is pointed at, as it is; its
`_logs/as-of.txt` is the config's `asOf`, written on the studio's clock (`MB_TIMEZONE` in
`be/.env`, or `--timezone`; a download refuses to start without it), whatever timezone the
operator's machine is set to. The downloader takes every cutover file name and its
single rule from `be/tools/mindbody/report-files.json` — the transform's own list, pinned by a unit
test against the matchers and the single/required rules (`REPORT_RULES` in `transform.ts`) — and
`download/plan.test.ts` checks that the names it works out from each report's number, view and page
type are exactly that list, so neither side can drift from the other. After a real run every file
written is checked against its expected name as well. A date-split `.xlsx` piece (Attendance
without Revenue, Schedule at a Glance) is also checked against its own dates: Mindbody sometimes
answers one year's request with another year's rows (#306), so a piece whose `Date` column
names a day outside its range is asked for again, and after three such answers fails the
report. Payroll's `.xls` pieces are not checked that way yet, so still read the year table
`transform` prints before going on. A year with classes and `0 attended` means that year's
attendance file is wrong: download again, do not transform it. The history cutoff the download starts
from (`MB_START`, default 2023-01-01) must be on or before the config's `history.from`. Every
date range is computed from the run date:

| Report (view) | Range |
|---|---|
| Mailing Lists (Mailing List), Retention Management, Phone Book, Pay Rates, Account Balances (All balances), Visits Remaining (Detail) | as of the download |
| Referral Types (each referrer group), Big Spenders (Detail Accrual), Promotions (Detail) | history cutoff → today |
| Pricing Option Expirations | history cutoff → today + 5 years |
| Attendance without Revenue (**Date view only**), one file per year | history cutoff → today |
| Payroll (Detail), one file per year | history cutoff → today |
| Schedule at a Glance ("Scheduled", all locations, staff and statuses), one file per year | history cutoff → today + 12 months |
| Staff Schedule (ALL, "Scheduled") | history cutoff → today + 5 years |
| Membership (New Version Detail) | optional, as of the download |
| Autopay Detail ("Scheduled"; Reports → Payment Processing — Mindbody has no "AutoPay Schedule" report) | optional, today → today + 12 months: every autopay still to run is a preflight line, to stop in Mindbody; none is imported |
| Sales (Detail, Accrual; Reports → Sales), one `.xlsx` | history cutoff → today: each sale's payment method |
| Class Waitlists (scraped: no report has it), one `.xlsx` | every class after the download on the Staff Schedule above: who waits on it, in order |

A birthday comes across from Schedule at a Glance or Retention Management, where a member has a real
one (`1/1/1900` is Mindbody's blank). An address is in the Mailing List and is **not** imported: the
platform keeps one only as Billing details, which the member confirms, so the preflight counts them.
Emergency contacts, client notes and waiver status are in **no** report: they come, if at all, from a
client data export requested from Mindbody, by hand. The transform does not read them.

**Sales: how each sale was paid.** None of the Clients or Staff reports records a sale's payment
method. Reports → Sales → **Sales** (`/Report/Sales/Sales`) does, and the download fetches it as
`reports/Sales/44 Sales/44 Sales - Detail Accrual.xlsx` (`download/reports.ts`, the `saleMethods`
entry):

- **View and filters.** View: Detail. Accounting basis: Accrual, the same as Big Spenders.
  "Accrual & cash combined" (under More) stays **off**: Mindbody warns that it can count a sale
  twice. Every Sale location, Client home studio, Payment Method and Revenue Category is
  selected, and Entered by, Sales rep and Autopays are left at "all" and "Include Autopays".
  Dates are the history cutoff to today.
- **How it is fetched.** The page's Export to Excel button takes longer than a click will wait
  over the whole range, so the download posts the page's Excel endpoint directly (type `post`), as
  it does for Schedule at a Glance. The answer is the same workbook the button gives.
- **Columns.** Sale Date (a workbook date), Client ID, Client, Sale ID, Item name, Batch #, Sales
  Notes, Location, Notes, Color, Size, Item price (excluding tax), Quantity, Subtotal (excluding
  tax), Discount %, Discount amount, Tax, Item Total, **Total Paid w/ Payment Method**,
  **Payment Method**. The method is Mindbody's own label, shaped `Cash`, `Credit card
  (<card>-Keyed)` or `Misc. (<method>)`. A studio's list of labels depends on its own payment
  set-up, and goes in its private answers, not here.
- **Split tender.** A row is one item line × one payment. A sale paid two ways repeats the line,
  with the whole line in Item Total each time and that payment's part in Total Paid w/ Payment
  Method. The parts add up to the line: no row pays more than its line, and a sale's parts add
  up to its Big Spenders total. A sale of several items split two ways has not been seen yet.
  Two payments by the same method repeat the line in the same way. A return is its own sale (quantity −1, negative amounts, the refund's method). A
  return that moved no money has no method.
- **Caps.** None seen. The whole history came back as one workbook, with no total row and no
  "not all results" notice. It is read as a single file, so a refused or failed request fails the
  cutover download instead of being split.
- **Joining it to Big Spenders.** Join on the **sale number**. The Sales report has the full
  number. Big Spenders' Sale ID cell shows only its **last four digits** (sale `12046` shows as
  `2046`), and has the full number only in the cell's link (`adm_tlbx_voidedit.asp?saleno=12046`).
  Join on the link, never the text: the text repeats every 10,000 sales. On a real export every
  Big Spenders sale, by its linked number, had a Sales row. `readSales` reads the number from
  the link. Promotions (Detail) shows the same shortened number, with no link, so it is joined
  to Big Spenders on the last four digits (and the item).
- **Read as** one row per sale × method, `{ saleId, methodLabel, amount }` (`readSaleMethods`).
  Lines are added up per method, so a split sale gives two rows. Each package's Purchase
  carries the method its sale was paid by (section 3, **Past purchases**).

**Class Waitlists: who is waiting, class by class.** No Mindbody report carries a waitlist.
Schedule at a Glance holds only `Signed in`, `Completed`, `Late Cancel`, `Absent`, `No-Show` and
`Reserved`, and Attendance without Revenue `Signed in`, `No Show`, `Late Cancel`; Mindbody's own
class statuses have nothing for a waiting client. The lines exist only on each class's **Class
Sign In** screen (the Waitlist section at its foot: queue order, name, payment status), so the
download reads them there, as `reports/Clients/45 Class Waitlists/45 Class Waitlists.xlsx`
(`download/reports.ts`, the `waitlists` entry; `download/waitlists.ts`):

- **Which classes.** Every class after the run's start on the Staff Schedule (ALL, "Scheduled")
  the same download has just written, once each, so it runs after that report. A workshop or
  retreat is a Mindbody *course*: it is on the Staff Schedule under its own service category but
  not on the class list, so a row whose category the Courses page names (its "All service
  categories" filter) is skipped and printed by name. Workshop waitlists are not migrated (section
  3, **Waitlists**).
- **How each screen is found.** The Classes page's class list (`path` in the entry,
  `/classic/admmainclass?date=M/D/YYYY`) shows the whole week around the date, at the Location its
  filter names, so the filter is set to All locations before it is read, and one load serves the
  week. Each class's sign-in link (`Sign In (booked/capacity)`, `adm_cls_list.asp?pDate=…&pClsID=…`)
  is taken from the row showing its day, start time and name (and teacher, where two rows share
  all three). The row's other links, class notes and setup, name the class too and are ignored.
- **Which screens are opened.** Only a class that could hold a line: one that is full, or one
  that starts within 24 hours. Mindbody moves the head of a line into a seat the moment one frees
  outside the cancellation window, so a class with seats free days away has nobody waiting, and
  its screen is not opened. The download cannot see the studio's window (a config value), so it
  allows 24 hours. A row whose seat count cannot be read is opened. On a studio with nothing full
  the whole step takes seconds.
- **How a screen is read.** The Waitlist section is the table Mindbody marks
  `v2_classSignin__clientList--waitList` (empty when nobody waits), else the first table after
  the "Waitlist" heading, never the roster's "Waitlist Notified" column. Each row gives its own
  number where it shows one, else its place, and the client id from the cell or the client's
  link. A screen caught before it finished drawing is opened once more.
- **What it writes.** One row per waiting client, in queue order: `Class date` (`YYYY-MM-DD`),
  `Start` (`HH:MM`), `Description`, `Staff`, `Client ID`, `Client`, `Position`, `Payment status`.
  A class nobody waits on writes nothing; nobody waiting anywhere is a file with only its header.
- **A class it cannot read fails the report**, naming it — no sign-in link on its day, or no
  Waitlist section on its screen — because an unread line would arrive as an empty one. It is not
  optional, so the cutover download then ends `CUTOVER DOWNLOAD INCOMPLETE`. A waiting row with no
  client id (a guest with no profile) is written with none, the run warns how many, and the
  transform names each in the preflight.
- **Mindbody's markup.** The class list's path, its Location filter, the sign-in link and the
  section's layout are Mindbody's, checked against the live back office on 27 Sep 2026 (the
  earlier guess, `/ASP/adm/home.asp`, now redirects to a dashboard that lists today only). If a
  real run fails on every class, one of those is what changed.
- `download verify` prints the file's count: `waiting N on M class(es)`.

What the profile is built to:

- **Only the reports the transform reads.** They are listed at the end of section 3, and nothing
  else: the full 42-report run takes far longer, and the freeze is paid for in minutes.
- **Schedule and roster ranges run from today into the future.** Staff Schedule (ALL,
  "Scheduled") and Schedule at a Glance must reach the last date the studio has anything
  scheduled — not "up to today", which is what an ordinary download does, and which would lose
  every future class and every seat already booked on one. A studio bringing its past also needs
  **Attendance without Revenue** (View by: Date) and **Payroll** (Detail) back to the history
  cutoff from decision 17. Only the Date view of Attendance without Revenue is read: its Client,
  Staff member and Visit type views are the same visits sorted differently.
- **A capped or refused report is a hard failure.** Mindbody truncates a report that is too large
  and says so quietly. A report the transform reads as one file fails the run if it comes back
  capped or refused, rather than being split; the per-year reports are split by year from the
  start. Any required report that fails ends the run with `CUTOVER DOWNLOAD INCOMPLETE` and a
  non-zero exit: do not transform that folder. A silently truncated file transforms into a
  studio that has simply lost those members, and nothing downstream can tell the difference.
- **The finish time is recorded.** The moment the last report landed is the **"as of"** moment:
  it is what `--as-of` is given, it is the day every live balance is true for, and it is the
  moment the freeze has to cover from.

**The freeze window** runs from the start of this download until verify passes. Through it the
studio takes no bookings, no sales and no schedule changes in Mindbody. Anything typed into
Mindbody after the "as of" moment is not in the archive, and an admin re-enters it on the
platform by hand.

## 3. The transform (reports → studio archive)

The transform (`be/tools/mindbody/transform/`) turns an export folder of downloaded Mindbody
reports plus a **studio config** into a zip the super portal's import reads. It needs no database
and no backend environment. The reports, the config and everything it writes name real people:
keep them in the private export folder, never in this repository. `--export` takes the export
folder's full path, or just its name (`"2026-01-31 0100"`) to find it under `MB_EXPORT_ROOT`.

```bash
cd be
# 1. A config pre-filled from the reports. Fill in every null — by hand, or step 1b.
#    --as-of defaults to the export's _logs/as-of.txt (when the download finished); with it the
#    catalogue proposal is only what is still held.
npm run mindbody -- starter --export <export folder> --out <root>/studio/starter-config.json
# 1b. Or fill it by rule from the studio's private answers (names, emails, Rooms, what is on sale):
#     writes <export folder>/config.<output>.json for each `outputs` entry, plus the facts it used.
npm run mindbody -- fill --export <export folder> --starter <root>/studio/starter-config.json --answers <root>/studio/answers.json
# 2. Provision the Tenant in the super portal WITHOUT a first admin; copy its id.
# 3. The archive, for that Tenant: <export folder>/<slug>.zip (or --name <name>, or --out <file.zip>).
#    Only for a database on this machine: a config with localhost origins needs --local.
npm run mindbody -- transform --export <export folder> --config <config.json> --tenant <tenant id>
# 4. Import the zip in the super portal, export the studio from the same page, then:
npm run mindbody -- verify --expected <studio.expected.json> --export-zip <exported.zip>
```

- `fill` holds the rules (`transform/fill.ts`: who comes across as Instructor or Admin, which
  options are on sale and at the commonest price of the last 90 days, Room capacities from the
  largest class each held, which service categories are workshops). Every value it fills in is
  the studio's, from `answers.json` (`StudioAnswers` in `fill.ts` documents each field). Rerun it
  on each new download; it never edits the starter.
- `transform` refuses to run while a field is open, and lists every one by name.
- It also checks every row it wrote against the database's CHECK rules
  (`be/tools/mindbody/transform/constraints.ts`, kept complete by an integration test that reads the live
  constraint list) and writes no zip while any row breaks one — an import is all or nothing,
  and a refused row would otherwise fail it only at the end. If the database still refuses an
  import, the super portal names the table and the rule, not the SQL.
- Build the zip for the Tenant it will be imported into (`--tenant` = that Tenant's id). Into
  any other it still imports, under new ids, but `verify` then compares different ids and
  reports every row.
- Beside the zip it writes `<studio>.ids.json` (Mindbody key → platform id, per table),
  `<studio>.preflight.md` (members with no email, and emails several members share: who keeps
  the address, who gets a placeholder on `no-email.invalid`; what is still live in Mindbody and
  does not come across; money on account) and `<studio>.expected.json` (what the studio should
  add up to). Send the preflight to the studio.
- `verify` counts the exported studio the way `transform` counted its own archive — members,
  staff by role, live packages by kind, credits and sessions left in total and per member,
  classes, PT sessions and workshops, bookings in total, per member, per class and per
  workshop, members waiting on a waitlist in total and per member (so a lost place fails verify
  as a lost booking does), and — for a studio that brought its past — classes held, visits attended and
  no-shows per calendar year. It lists every difference by member, by class, by workshop or by
  year, and exits non-zero on any. Run it straight after the import, before anybody books.
- **Entities.** The archive carries the studio's one Entity (`entities` row, position 0), because
  the studio it is restored into is provisioned with no admin and so has none; every Class Type
  (the PT focus too) and every class package and PT package, sold or legacy, is in it. It is named
  by the config's `entityName` (`answers.json` `entityName`, filled in by `fill`) where the studio
  already calls its line of practice something, and is "All classes" where that is left out. The studio renames it, or adds a second
  Entity and moves packages, from the portal afterwards (be/CONTEXT.md § Entity).
- **Other Entities.** A line of practice the studio started that Mindbody never knew (a Pilates
  side opened on the platform) is the config's `entities` (`answers.json` `entities`, copied by
  `fill`): each an Entity after the first, in order, with its Class Types (`classTypes`, names) and
  the packages it sells from launch (`packages`: `name`, `description`, `kind` `credit_bundle`,
  `unlimited` or `pt`, `trial`, `credits`, `validityDays`, `durationMonths`, `priceSgd`,
  `sessionType`, `instructorBound`, and an optional launch `promotion` with `label`,
  `specialPriceSgd` and `endsAt`). They come across live and new: nobody holds them and nothing
  in the export is theirs; a promotion runs from the download, made by the owner. Keep the
  answers in step with what the studio set up in the portal, so a re-import brings it back.
- **Trials.** A catalogue entry of kind `trial` (the config's word for a pricing option sold as a
  first taste) is written as a Credit Bundle with the trial box ticked (`is_trial`), and so is
  every holding of it (be/CONTEXT.md § Trial).
- **The catalogue** (`catalogue` in the config) is one entry per Mindbody pricing option, proposed
  by `starter` from what was sold: the commonest sessions bought, activation-to-expiry spread and
  sale price. A person sets `migrate` on each — `sell` (active, at `priceSgd`), `legacy`
  (archived: honoured, not sold) or `skip` (not a package: workshop places, mat storage) — and
  corrects the rest. Merge an option and its copy by moving spellings into one entry's
  `mindbodyNames`. An option Mindbody sold once per Location (`Unlimited 6` and `Unlimited 6 -
  <Location>`) is one package here, where the member picks the Location when buying: `fill`
  folds each copy whose name names a Location into the unlabelled entry of the same kind
  (`foldLocationVariants`, printing each fold), and that entry's terms stand. Every member's plan,
  live or past, keeps the Location named by the option they bought (`optionHome`); a member
  holding both keeps two plans, one per Location. `transform` refuses a live holding whose option is not listed. `kind:
  "access_pass"` is no catalogue row: beside an Unlimited Plan homed elsewhere it becomes that
  plan's Cross-Location Add-On, and alone it is listed in the preflight. A member with several plans
  has each pass on the plan it runs beside (the one its days overlap most), at that pass's own price
  from the register. A pass no plan runs beside is listed with its money, and so is one paid for at
  the Location the plan is already homed at: ask the studio which Location was meant.
- **An option that books no class** (`classes: false`) is a course, a workshop with no day in
  Mindbody, or an event's ticket. A package here books any class, so nobody arrives holding one:
  its sales are past purchases, in their own months, and whoever still holds one is listed under
  **DECIDE FIRST**, to be given their place by hand. `fill` flags a held option where nothing sold
  under its service category paid for visits on more than 7 days ever, nor for any in the last 90
  (it prints them); one that does book classes needs `"classes": true` in the starter.
- **Credits left on a purchase that has expired** are still counted in Visits Remaining. They are not
  carried over: the register says which purchase each is on. The preflight names the member, how many
  and when they expired, for the studio to honour by hand or not.
- **Live packages** come from Visits Remaining (Detail): something left, and not expired on the
  day of `asOf`. The balance is the report's *Unbooked*. A member may hold any number at once, in
  either Family, as they could in Mindbody: every one Mindbody had started by `asOf` runs, beside
  the others, with its Mindbody expiry (the end of that day at the studio); one Mindbody had not
  started yet waits Dormant with its whole validity, and starts on the first booking it pays for.
  Where a booking to come is already on it, that booking has started it: it runs to its Mindbody expiry.
  Both carry the catalogue's validity or duration. A member's holdings of one
  option are one package, as they are in the report, and every trial spelling is one trial. A
  trial used up long ago comes across spent and inactive, so the one-trial rule holds. **Two or
  more purchases of one PT bundle trained on with more than one trainer** are re-split by trainer
  (`byTrainer` in `transform/packages.ts`). Mindbody records which option a visit came off, never
  which purchase, so a session with the second bundle's trainer is often taken off the first
  bundle, and the register's balances carry that. Each purchase, oldest first, is bound to the
  trainer who taught most of the visits in its run (its **Bound Instructor**), and holds what that
  trainer's visits left of it. Sessions already booked ahead come off the purchase bound to that
  appointment's trainer. The member's total stays Mindbody's: sessions move between purchases,
  never appear or vanish, and only where each purchase's own trainer's visits add up exactly to the
  sessions Mindbody used across the purchases. The preflight names each member re-split, with
  before → after per trainer. Anything that does not add up (a third trainer, a visit outside every
  run, a used-up purchase in the same window) stays as Mindbody split it, unbound, and is a
  preflight line to settle by hand. A past or future PT session is then paid by the purchase bound
  to its trainer before one bound to someone else. A holding
  Mindbody sold with **no expiration at all** cannot be answered for by that rule, and no package
  here runs forever: it does not come across, and is listed in the preflight instead of vanishing.
  Visits Remaining leaves some live purchases out altogether (a plan started the day before the
  download, one bought to start later) that Pricing Option Expirations still has: a live
  purchase of something the member holds nothing **live** of in Visits Remaining comes across from that
  register instead, with the register's count as its balance: that count is already net of the
  classes booked ahead, as Unbooked is. Where members share the register row's name and phone, the client id on its sale, at its
  own price, says whose it is. A holding filed under a `workshopCategories` service category is a place on a workshop
  or retreat, never a package, even where the catalogue did not skip its option: it is listed in
  the preflight, never a package beside a member's plan.
- **When a live package was sold.** Finance files a package's money on `purchased_at`, so a live
  package, and a trial already spent, is dated on the **sale it came from** (Big Spenders), not on
  the day it starts: a plan renewed ahead is sold months before then. Only the date is the sale's.
  When the package runs and ends stays Mindbody's. The sale is found as a past purchase's is, below;
  each purchase of a split holding has its own, and a holding that stays combined is dated on its
  first. That sale is then on no past package, so it is counted once. Where no sale is found the
  package is dated on the day it started, or, if it has not started, on the download. The preflight
  names each paid one, and each one dated on the download: find those sales in Mindbody by hand.
  One whose sale is found has a Purchase, as a past one does (below), so Finance shows how it was
  paid. A Cross-Location Add-On has no date of its own, so it is on its plan's.
- **Finance against the Sales report.** `transform` prints, and writes in the preflight and in
  `<studio>.expected.json` (`salesByMonth`), a table by month: what the Sales report says was sold
  (Big Spenders where it was not downloaded), what of it is left out, what is in Finance with no sale
  found, Add-Ons and other differences, and so what Finance should show. It is counted from the
  sales, not from the archive (`transform/sales-check.ts`), so a package filed in the wrong month or
  a sale counted twice does not agree with itself. Such a month is marked **WRONG** in the preflight,
  and `verify` fails on it even where the studio matches its archive. A large "Left out" or "No sale
  found" is not a failure, but read it: each is itemised in the preflight.
- **Terms nobody confirmed.** Where the reports give an option no length or number of credits, `fill`
  writes the answers' `defaults`, and they then read like any other. The preflight names every package
  whose length no purchase in Mindbody ever ran, with the length Mindbody most often gave it, and every
  one whose credits no report shows. Settle those on sale before the import. It also counts members
  with no creation date, who are shown as joined on the download day.
- **Retired options.** Mindbody drops an option the studio stopped selling from Pricing Option
  Expirations, but not from Visits Remaining or the sales. `fill` adds each as a `legacy` entry, never
  on sale, with the terms it was held on, so its sales and the visits it paid for come across. One only
  the sales know is added where a visit was paid from it or its name says it is a package. One held
  under a `workshopCategories` category is `skip`. So an older config has to be filled again.
- **A client id Mindbody replaced.** Big Spenders can link a sale to an id no member has. The Sales
  report's Client ID for that same sale number then says whose it is, and the preflight counts them.
- **The timetable to come** is every class on the all-teachers Staff Schedule ("Scheduled")
  that starts after `asOf`, whether or not anybody booked it. Its Class Type, Room and Location
  are matched through the config (`classTypes[].mindbodyNames`, `rooms[].mindbodyNames`,
  `locations[].mindbodyNames`), its capacity is the Room's or the Class Type's own
  (`classTypes[].capacity`, needed for a class held at an `offSiteVenues` venue, which has no
  Room), `credit_cost` is 1, and the teacher's pay is their Per Class rate from Pay Rates —
  where Mindbody files two rooms under one spelling (a studio that relabelled its rooms), each
  Room but one lists the `rooms[].classTypes` it holds under that spelling and the last takes the
  rest; a class's Room decides its Location, so a Room at the wrong Location moves its classes —
  where they have none, the class is **Unpriced** for an admin to settle (a rate of 0 — every slot
  0 — is a real 0). A teacher Pay Rates also pays **per client** is named in the preflight with how
  many future classes that leaves Unpriced (or paying only the per-class part): the platform pays a
  class one fixed figure, so a per-head rule has nowhere to go. A name marked `***`
  is taught by the substitute it is filed under. Anything under a `workshopCategories` service
  category is left to the workshop import.
- **Future bookings** come from Schedule at a Glance over future dates, joined to a class on
  date, start time, class name and teacher — or, where only one class is on at that minute
  under that name, on that alone, since the two reports disagree about a covered class's teacher
  and the seat is a real one. Each seat is `confirmed`, paid by the member's soonest-ending
  running package in that Family that Covers the class's Location and lasts until the class, else
  their first Dormant one that Covers it; a seat nothing can pay for comes across unpaid and listed — and
  carrying the 1 credit it cost, so cancelling returns it
  (0 on an Unlimited Plan, which was never charged). Its code and QR token are keyed by the
  config's `secret`, so a rerun writes the same ones. A roster row under a
  `ptAppointmentNames` name is a PT appointment instead: a scheduled `pt_request` (its focus the
  `ptClassType` Class Type, made if the config has none by that name; every Class Type the
  transform makes is in the archive's one Entity, "All classes", which the archive carries), a `pt_session` and a
  booking per member. Its pay is the trainer's **PT rate from Payroll (Detail)** — the rate header
  (`PT (50%)`, or a flat `PT`) above their most recent appointment line: flat pays the table's Base
  Pay; a percentage pays that share of what one session of each member's running PT package is
  worth (what was paid ÷ its sessions), as Mindbody's "Rev. per Session" does. A trainer with no PT
  line in Payroll, or a member with no package to value the session by, leaves it Unpriced, named
  in the preflight.
- **Waitlists** (decision 21). Every future class and Class Series carries the config's
  `waitlist.capacity` as its `capacity_waitlist` — its Class Type's own number where
  `waitlist.classTypes` gives one — so an extend adds classes with the same line; past classes,
  workshop days and PT sessions stay at 0. The archive carries the studio's switch as a
  `feature_flags` row (`waitlist_enabled`), on or off; off, the classes keep their number and a
  full class reads "Full". Each client in Class Waitlists (section 2) is a `waiting` entry on the
  class they wait for, joined as a roster seat is (date, start, name and teacher, or the lone class
  at that minute under that name). No screen shows when anyone joined, so the line of L is placed
  in the L seconds before `asOf`: the head joined L seconds before it, the last 1 second before —
  Mindbody's order exactly, every place before the freeze. A waiting client who is not in the
  member list, whose class did not come across (or had begun), who is already Reserved on it, or
  who is listed twice, is a preflight line and no entry; so is anyone waiting on a workshop day
  (workshop waitlists are out of v1: offer them a place by hand). A line longer than its class's
  number comes across whole, with a line saying so (the number only stops new joins); one on a
  class with free seats is named too, because a seat promotes only when a booking is cancelled —
  staff Add to class from the waitlist. **Not migrated:** past promotions as `promoted` entries.
  Each promoted member is already an ordinary booking on the roster, and Contact Logs, which the
  cutover does not download, is their only record; the preflight says so. A download with no
  Class Waitlists file transforms, with no queue and a preflight line saying the file is missing.
  A waiting entry inside the Cancellation Window at `asOf` still comes across; after the import it
  promotes (or not) as any line does (spec-waitlist.md §5). `<studio>.ids.json` lists each entry
  under `waitlist_entries`.
- **Workshops and retreats to come** are one config entry per Mindbody **service category** — a
  workshop, a retreat or a course has one of its own — proposed by `starter` for every workshop
  category on the timetable, past or to come, and for every one members hold a pricing option of
  (a paid retreat with no timetable row still gets an entry). `fill` adds an entry for every
  category in `workshopCategories` the starter has none for, sets `migrate` from the answers'
  `workshopsMigrate`, and completes each one coming across from the reports: its name (the class
  name its days carry, without "Day 1" or "Session 2:", where every run shares one; else the
  category's), the Location its days were held at, a capacity seating everyone who came to a run
  or holds a place, and each tier's price (what one place most often sold for). Each pricing
  option held under the category becomes a tier, on the one category it was held under most, and
  its catalogue entry is `skip`. An entry nothing was ever sold under has no tier and does not
  come across. A person can still set `migrate`, the Location, the seats per day and the
  price of each **tier** (room type: twin, single, non-resident), which Mindbody sells as pricing
  options; a deposit or a top-up sold under its own option is moved into the tier it buys
  (`tiers[].mindbodyNames`). The category must also be in `workshopCategories`, or its days would
  arrive as classes as well — `transform` refuses a config where it is not. A Workshop is written
  with one **Day** per future occurrence in the schedule report (its Room where the workshop's own
  Location has one), one Tier per room type granting every day — or only the days listed in
  `tiers[].days` (1 is the first day), for a day pass or a weekend-only option — and its instructors from that
  report: whoever leads the most days is the main one and the rest are supporting, all Unpriced
  (Mindbody pays a workshop by agreement, which no report gives).
- **Workshop attendees** are the members holding a live entitlement on one of those pricing
  options: one `kind: 'workshop'` booking each, at the tier they bought, with `amount_paid_sgd` =
  what they paid — so it shows in the member's workshops and in Finance as workshop money on the
  day it was **sold**: the first Big Spenders sale of one of its options since the category last
  ran. A place with no such sale is dated on `asOf`, and named in the preflight with its money. Several holdings (a deposit and its balance, a twin place and a top-up to a
  single) are one booking whose amount is their sum, at the **dearest** tier held, because a top-up
  is what moves a member up; holding two tiers is a preflight line. A place is not a package, so
  no `client_packages` row is written for it and it is not listed as "not migrated"; a workshop
  with no day left to come is a preflight line instead of an empty Workshop.
- **Past workshops and retreats** come across with `history`, for a category whose entry says
  `migrate: true`. Its days from `history.from` up to the download are split into runs wherever
  more than 31 days pass between two, and each run is a Workshop of its own (named by its first
  day where the category has more than one), with its Days, Tiers and instructors as above. Its
  attendees are the members the Attendance report has on its days, and whoever paid for a place
  with no visit on them — every buyer where nobody was signed in to the run at all (Mindbody keeps
  a retreat as a quarter-hour placeholder slot), else a buyer of an option sold for this workshop
  alone (an option like "1 Day", held under several categories, may have bought another). A buyer
  with no visit is `confirmed` with no attendance recorded, and counted in the preflight. One booking each, at the
  dearest tier their visits or sale lines name, `attended` and checked in if they came on any
  day (else a no-show, a late cancel, or a seat never marked, as a class visit is). What they paid
  is their Big Spenders sale lines of its options since the run before it and by its last day,
  except one whose purchase runs a month past it while the category runs again (a deposit on the
  next run); a retreat's place is often good for months after it — returns taken off, a
  promotion's discount added back for List Price — dated on the first sale. That money is on the
  place whether or not `history.purchases` is on, as a place to come carries its money: a
  workshop booking always does. What Payroll paid on its days (lines at one of its start times,
  or at no set time on one of its dates, and never a PT appointment's) is its instructors' pay —
  `workshop_instructors.pay_sgd`, a paid teacher not on its timetable a supporting instructor —
  and not a Manual Payroll Entry, so Instructor Pay adds up to the same total. `verify` counts a
  workshop's pay on its first day, as Payroll does, and names a past attendee lost on the way in
  by member and by workshop.
- **A past workshop the Staff Schedule has dropped** takes its days, and who came, from Schedule at a
  Glance (`transform/roster-workshops.ts`), by the class names in the entry's `classNames`. `fill`
  proposes one only where it can be nothing else: the class is not on the Staff Schedule and is not PT,
  and either the members on it are exactly those who hold a place under the category, or every visit
  to it was paid for by an option of the category, whose options paid for visits on 7 days at most. A
  category the answers call no workshop (`notWorkshopCategories`) stays one of classes. An option also
  used on a workshop still on the Staff Schedule is a room type of both, and each sale is on one place.
- **Two places for one member.** On a workshop to come, a room type bought twice, each time at its full
  price and neither returned, is two places, each dated on its own sale. The preflight asks the studio
  who the second is for. The platform itself sells a member one place per workshop, so a second can
  only arrive this way.
- **Money against a workshop that does not come across** opens the preflight, as **DECIDE FIRST**:
  what was sold and what was returned, for an entry with `migrate: false` or one with no day to
  import. A retreat whose every place was given back has no holding left, so its sales are found by
  its name. `transform` prints the same lines. Whether to bring it is the studio's decision.
- Every Workshop seats at least its confirmed places: `capacity_online` is raised to that count
  where the config's is lower. A Workshop still to come whose capacity is its places is sold out to
  members until an admin raises it.
- A workshop category with `migrate: false` (or with no `workshops` entry) writes nothing, and,
  with `history`, is a preflight line counting its past visits, sale lines and payroll inside the
  window. Its payroll still arrives, as Manual Payroll Entries.
- **Class Series** are proposed by `starter` from the timetable's recurring pattern: what ran at
  the same weekday, time, Room and name in each of the four weeks up to `asOf`, taught by the
  latest week's own teacher (not a substitute). A slot that stopped is not proposed. `fill` reads them
  again from the download it is filling for, so an old starter's timetable is not carried forward, and
  keeps a person's `migrate` on a slot that still runs. A person
  sets `migrate` on each; a confirmed one is written as a series whose imported classes are
  linked to it and whose last date is the last class that came across — or, where none is still
  to come (the published timetable runs only days past the download), its last class before
  the download, linked to the series where `history` brought it, because the portal extends a series
  from one of its classes — so launch day starts with an extend and nothing is duplicated. Its teacher must
  be coming across as an active instructor, or the portal could never extend it.
  Its pay is the teacher's per-class rate; with none known it is **Unpriced** (null), never 0, so
  its classes, and every class an extend adds, show up in Finance for pricing. The portal cannot
  yet change a series' pay, so settle the rate in the answers before the final build.
- A Class Type with no future class and no Class Series arrives archived; history still names it.
- A future booking none of the member's running packages can pay for (each ends first, or is a
  plan homed at another Location without the Add-On) is paid by their first Dormant package that
  Covers it (Unlimited Plans before credits, as the platform's Default payer): it has no end yet,
  and the imported booking does not start its clock.
  Imported classes carry no package rule, so every package is accepted. The rest are preflight
  lines, split into "unpaid in Mindbody too" and "unmatched" (Mindbody holds something that
  would pay for it).
- **The studio's past** is optional and off by default: `history` in the config is `null` for a
  quick rehearsal, and `{ "from": "2019-01-01", "purchases": false }` for a launch that wants it.
  `from` is the first day to bring, on the studio's own calendar. Past classes are the union of
  what the schedule report holds for those days — empty ones included — and any session only the
  roster reached, because the schedule download may start later than the cutoff. Each carries the
  pay the **payroll Detail** report says the teacher was actually given, matched on date, time and
  teacher, and is Unpriced where payroll has no line for it. A past class with no Room behind it
  (Mindbody left the room blank) and no capacity of its own is sized like its Location's largest
  Room rather than dropped. Past bookings come from the **Attendance without Revenue** report
  (Date view), one per visit, whose `Staff Paid` / `Late Cancel` / `No-show` flags say how it
  ended: *signed in* (paid, neither flag) is `confirmed`/`attended` with a
  `check_ins` row (manual, by the owner), *absent* or *no-show* is `no_show`/`forfeited`, a
  *late cancel* is `cancelled`/`forfeited` with a `cancellations` row, a seat the studio never
  marked comes across `confirmed` with its check-in still pending, and an **early cancellation is
  not imported** — it is a booking nobody kept and nobody was charged for. Where a member has two
  roster rows at one minute, each class takes its own, and two on one class are the one they came to.
  The visit's pricing option names the package that paid for it, and only where that package came
  across: the one whose run covers the day, else one already sold and not yet ended (pausing a plan
  moves its start in Mindbody). Past PT is
  the future-PT shape with the request `attended` or `cancelled_after_scheduled`.
  Where several of one option ran at once, each takes as many visits as Mindbody took off it (its size
  less its Remaining), the first to end first. A visit charged to an **access pass** is on the Unlimited
  Plan the pass ran beside, as such a visit is paid here.
- Where the studio has a cancellation cap (`cancelCapEnabled`), an imported late cancel inside the
  **current cancellation cycle** is written with source `admin`, not `client`. The platform counts a member's own cancellations over a rolling cycle to
  cap them, and history landing inside that cycle would spend an allowance the member never spent
  here — so every member starts on the platform with a clean one.
- **Credit history** (`credit_movements`, `transform/credit-history.ts`) is written from the visits,
  for every package with a balance. Where the package's size less its visits is exactly what Mindbody
  says is left, each visit is a `booked` movement with what was left after it, and a late cancel or
  no-show adds its forfeit; one that ended with something left closes with an `expired` row. Otherwise
  (credits adjusted by hand, visits before `history.from`, purchases Mindbody combined) no movement
  is invented: one `opening` row
  carries the balance, and the history reads "from" the download. The preflight counts both.
- **Past purchases** are a second, separate opt-in (`history.purchases`), because they are
  pre-launch money and they show in Finance on the day they were sold. They are Big Spenders'
  sale lines from the cutoff on — keyed by **client id**, so a purchase always lands on the
  member whose id is on the sale, and two members of one name are never swapped. Each line is
  joined to the pricing-option register row it created (a member it could be by name and phone,
  the same option, the latest sale on or before the row's activation, its own price first), which
  lends it its expiry; a line the register never lists (a day pass, a promo bundle) runs its
  validity from the sale date. A sale paid two ways is a line per payment in Big Spenders and one
  register row, joined where the lines add up to its price. One item paid in parts is one package at
  the whole price, by the item's own total in the Sales report; two items on one sale stay two. A purchase whose start the desk put back
  to before its sale is joined to the sale at its price inside its run. A line a live package or a
  spent trial already carries is not written again. One the register still calls live — something
  left *and* not expired — that no package took is a preflight line naming the member, to add by hand.
  Every other line is an inactive
  `client_packages` row dated on its **sale date**, at its sale Location where the platform holds
  one (an Unlimited Plan's Home Location). **List Price is what was paid**, plus what a promotion
  took off it (Promotions, Detail, joined by sale number) — so only a real promotion shows a
  discount — and a $0 package is **Complimentary** unless it is a Trial the catalogue sells for
  money. **Anything that cannot be placed** — an item in no catalogue entry, a workshop place, a
  client not in the member list — is counted in the preflight with its money, never guessed.
  A second *trial* for a member who already came across holding one cannot come across — a member
  may hold only one trial ever — so the money it took is a preflight line instead. A spent trial with
  one sale carries that sale's price, since Visits Remaining often shows a used-up one at 0.
- **What a past package ended with** is the register's Remaining (Visits Remaining's, where the member's
  one purchase is off the register): credits nobody used before it expired stay on it, as on one that
  expires here, so it reads Expired and not Used up, and the studio can extend it for a member it
  honours. A **free pass given back** (ClassPass, for a booking cancelled in time) is no package: it is
  counted in the preflight. A purchase the register has and no sales report does is a preflight line
  with its money.
- A **return** (quantity −1) is a Refund on the past purchase it reverses (the same member and
  option, sold no later than the return, the same amount first). It is written as a
  provider-less Purchase closed as refunded on the day of the return (`purchases.refunded_at`),
  which Finance lists as a Refund; the package is tagged Refunded. A migrated package still has
  no payment row. A return with nothing to reverse is a preflight line. The register row of a
  returned sale is never a live holding. `verify` compares revenue by month and every Refund.
- **Every past purchase that took money is a Purchase** (#284): provider-less, `paid` (or
  `refunded`, as above), dated on its sale date, linked from the package it bought
  (`client_packages.purchase_id`), with `total_sgd` the sale line's total and `source_sale_id`
  Mindbody's full sale number. Its `amount_paid_sgd` is `0.00`: the column is what the
  Purchase's payment rows add up to, and it has none. The portal offers **Mark as refunded…** on
  the package, live or past, and the studio gives that money back itself. A $0 sale (a comp, a ClassPass visit) gets no Purchase and no method.
  **Finance still counts each sale once, from the package**: a paid Purchase with no payment is no
  Money Event of its own, and only lends its package the method. Nothing gets one when
  `history.purchases` is off (decision 17).
- **A live package and a spent trial get the same Purchase**, where the sale they came from was found,
  however long before `history.from` it was. It is dated as the package is, and its `total_sgd` is what
  the package says was paid, since that is what **Mark as refunded…** gives back; where the sale says
  another figure, the preflight counts it. A holding that is several Mindbody sales has one Purchase:
  `source_sale_id` names each (`9100 + 9101`), and its method is all of theirs together, or none where
  the Sales report is missing one. One with no sale found has no Purchase and no method, and the
  preflight counts those with their money.
- **An Add-On is in its plan's Purchase**, whichever sale its pass was on: the Purchase's total is both,
  it names both sales, and its method is both of theirs together. Finance lists the Add-On as before, at
  its own amount. **Mark as refunded…** on such a plan offers both and says so. The preflight counts these plans.
- **How it was paid** comes from the Sales report (section 2): the Purchase's `offline_method` is
  the platform method the config's `paymentMethods` table files the Mindbody label under, and
  `offline_method_label` is the label as Mindbody wrote it. Finance shows both ("PayNow (Misc.
  (PayNow QR))"), and its Method filter finds it. The table is the studio's own, in its private
  `answers.json` (`paymentMethods`: label → `cash`, `card`, `paynow`, `bank_transfer` or `other`),
  never in this repository. `fill` copies it into each config, and prints a proposal for every
  label the Sales report shows money taken by that the answers leave out (also in
  `report-facts.json`, `paymentMethods`). A proposal is a guess by the label's words, so check it
  before you add it. `transform` **refuses** a purchase, past or still held, paid by a label the table does not
  map, naming every such label, so no sale is imported with a guessed method. A paid sale with no
  Sales row (or no Sales report at all) comes across with no method, and the preflight counts them.
- **A sale Mindbody split across methods** (split tender) keeps a single `offline_method`, so no
  schema change: it is `other`, and its label names every method, largest part first (`Misc.
  (PayNow QR) + Cash`). Where every part maps to the one method (two cards), it is that method,
  with both labels. Finance's Method filter files a split sale under `other`, so filtering by
  cash does not find a Cash + PayNow sale; its label names both. A sale of several items has each item's Purchase carry the whole sale's
  methods: the Sales report does not say which item which payment paid for. The preflight counts
  split sales.
- `verify` compares Purchases by month and by method (`purchasesByMonth`: `cash (Cash)`,
  `no method`, …), and names a month whose methods changed on the way in.
- The cutover download checks Big Spenders' client cap against the Member count, and refuses
  the download where the cap could have left somebody out.
- A past visit points at the package that paid for it only where the attendance report's pricing
  option is one the member's own history or live holdings actually hold, and where that holding's
  run covered the day, or it was already sold and had not ended. Anything else and the seat names no package: a wrong package would read
  worse than none.
- History is never a refusal. A class name nobody teaches any more, a room that closed, a teacher
  left out of the config: each is a preflight line and its classes stay behind, so a studio can
  still launch. A teacher who appears only in history should be migrated `archived`, which is
  what `starter` proposes for an inactive one.
- **How long a full history takes.** Measured on a synthetic eight-year studio — 11,693 past
  classes, 93,455 bookings, 70,084 check-ins: under ten seconds to map, a few more to write the
  zip (12 MB), and between half a minute and a minute and a half to import. Allow a couple of
  minutes and do not assume the import has hung. The import writes each table in batches rather
  than a round trip per row, which is what keeps that last figure in seconds.
- Whatever could not be matched — a booking with no class, a member not in the member list, a
  class over its capacity, a series with nothing to continue — is a line in the preflight, and
  the import goes ahead without it.
- The Tenant must be provisioned with the config's `studio.slug`: the import refuses an archive
  built for another slug, because its email links name that slug.
- Staff invitations are good for 7 days from the **import**, not the download: the importer
  counts a pending invitation in a Mindbody archive from when it arrives. After that, resend
  them from the portal's staff page, which extends the link.
- The import keeps the Tenant's branding. The archive says nothing of a theme or mail-from,
  and whatever the super portal gave the Tenant stays. A first import writes the display name,
  reply-to, logo, own words and Business details the config gives; a replace writes none of them,
  except the logo where the studio has none. The own words (`studio.copy`, such as
  `policy.purchases`) are written as the whole set: give every key the Tenant is to have, as one
  left out (`trial.terms`, `contact.whatsapp`) is lost.
- The email links are built from the config's `originPatterns`. A config whose patterns name
  `localhost` (or `127.x`) is refused unless `transform` is given `--local`, so a zip built
  with the local config cannot reach staging or production with links to the operator's machine.
- `fill` proposes `policy.classWindowHours` from the Cancellations report: the smallest whole
  hour that parts the members' own early cancels from their late ones. `fill` prints it, with how
  many cancels were on the wrong side of it; with no early or no late self-cancel, the config's
  own value stands. `studio.mailReplyTo`, `studio.emailFooter`,
  `studio.logoUrl`, `studio.copy` and `studio.businessDetails` come from `answers.json`. A logo uploaded
  in the portal is one Tenant's file, gone when that Tenant is deleted: an import into another Tenant
  (staging, a new studio) copies the picture into that Tenant's own folder
  (`services/tenants/logo.ts`). It is read from the backend's own bucket, never fetched from an
  address, so it works between environments that share one: staging and production do
  (`deployment.md`). Where the address is not on this backend's `R2_PUBLIC_URL`, or storage is not
  set up or fails, the import goes ahead and its summary says to upload the logo by hand.
- Same reports + same config + same Tenant id → the same zip, byte for byte. Row ids are
  UUID v5 of the Tenant id and the Mindbody key; invitation tokens are keyed by the config's
  `secret`, which `starter` writes once at random.
- Reads today: Mailing Lists (Mailing List), Referral Types (detail files: creation date),
  Retention Management (gender), Phone Book (staff), Visits Remaining (Detail `.xlsx`: holdings),
  Pricing Option Expirations (the catalogue proposal, and each purchase's dates) and Big Spenders
  (Detail Accrual: the catalogue proposal, past purchases and returns), Promotions (Detail,
  optional: a sale's discount), Staff Schedule (ALL, "Scheduled": the
  timetable), Schedule at a Glance (`.xlsx`, one per year: who is booked into what) and, if they
  were downloaded, Account Balances (All balances), Pay Rates (`.xlsx`), Attendance without
  Revenue (Date view, `.xlsx`; one file or one per year) and Payroll (Detail, one per year). The
  last two are only read by a studio importing history; without them its past arrives with no
  visits and every past class Unpriced. Cancellations (Individual records, one file per month)
  is optional too: with it a past late cancel carries the time it really happened and who made
  it (the member or ClassPass → `client`, anyone else → `admin`); without it the cancel is dated
  at the class's start. Sales (Detail Accrual, optional) is read for each purchase's payment
  method and for each month's total. Class Waitlists (scraped, optional to the transform, required of a cutover download) is
  read for who is waiting on each future class.
- Payroll pays past PT as well as classes: a past PT session's Instructor Pay is what payroll
  paid for that appointment. One with no payroll line whose visits Mindbody marked **not staff
  paid** (an unpaid no-show) is $0, not Unpriced. Payroll lines with nothing to belong to — a
  workshop's per-client lines, a `TBD` revenue share on a retreat, a PT line with no session —
  become **Manual Payroll Entries** for the teacher on their own date (a `TBD` line at the start
  of its day), one per class or appointment and rate, labelled `Mindbody payroll: …`. So Finance's
  historical Instructor Pay equals Mindbody's Payroll total: class pay + session pay + Manual
  Entries. Only a line for a teacher who is not coming across stays behind, named in the preflight
  beside the totals placed, entered manually and not placed.
- `verify` compares Instructor Pay month by month (classes, PT sessions and Manual Entries, on the
  studio's calendar), and names any month that changed on the way in.
- A holding Visits Remaining shows combined (two packs of one option) is split back into its
  purchases from the pricing-option register where the register accounts for it exactly —
  each with its own expiry, credits and price. A holding that is one purchase takes that
  purchase's price rather than the report's combined total.
- Balances are Mindbody's Unbooked. Credits Mindbody set aside for future bookings that do not
  come across (the roster was not downloaded far enough ahead) are given back to the member's
  package and named in the preflight, rather than lost. A credit a visit yesterday or today used is
  not one of them: Mindbody takes it off Unbooked at once and off Remaining only overnight.
- Phones are stored E.164 (`+65…`), as the member sign-up writes them, formatted with the
  member's Country in the Mailing List (`defaultCountry` where it is blank). Mindbody's dummy
  phone is empty. A number that Country does not fit is read as another country's only where it can be
  nothing else (a Singapore number on a profile left at Mindbody's default Country, a foreign mobile
  with its code and no `+`), and each is listed with what it became. Eleven digits that are as good a
  Chinese mobile as an American number are neither. Any other number that cannot be
  formatted is imported empty and listed in the preflight. Proposed Validity counts both the activation and the expiry day. The transform can be pointed at the whole download
  folder: every other report and view in it is left alone.
- `starter` names the Locations what the timetable calls them (oldest first, matched to the
  numbers Retention Management prints) and proposes each Room at the Location it holds most
  classes in; the PT appointment names come from the roster and the attendance report both.
- Writes: settings, Locations, Rooms, Class Types, policy, PT booking config, all email
  templates, every member profile, the class and PT catalogue, every live package, staff — the
  owner (`studio.ownerEmail`) and everyone in `studio.admins` (an owner or an agency Mindbody
  never listed as staff gets a staff row of their own) an active Admin with no invitation;
  with `staffOnboarding: "active"` every migrated staff member with an email is active too, with
  no invitation, and sets a first password through Forgot password (or an admin's set-password
  link) — importing sends nothing; a staff member marked `noLogin` (no email of their own) is
  active by name under a `no-email.invalid` placeholder, so they teach and are paid but nobody
  can sign in as them, and the portal never offers to mail that address;
  other migrated staff pending with an invitation to resend from the portal, `archived` teachers
  with a placeholder email — the timetable still to come: Class Series, classes, PT requests
  and sessions, workshops with their days, tiers and instructors, every booking on them, the
  live waitlists and the `waitlist_enabled` switch —
  and, where the config asks for history, the studio's past: the classes it held with the pay
  payroll gave them, the bookings on them with their check-ins and late cancellations, its past
  PT, and (on the second opt-in) the packages members bought and used up before launch.

Every import — this one and a restored export alike — creates or reuses the sign-in account of
every member and staff row by email, with no password, inside the import's transaction; a failed
import leaves no accounts behind. No archive carries logins, so no row keeps the account id it
came with (#229). The archive's manifest carries `ensureAccounts: true`, which lets its rows name
no account and refuses any studio but the one it was built for. An archive without the flag
(every export) still needs each row to name an account, as before.

The one exception is a super portal export with **Include passwords** ticked
(`?include=passwords`): it carries each member's and staff member's password hash by email, and the
import gives it to any of these accounts that has no password yet, so people sign in with the
password they had where the archive came from. A Mindbody build never carries passwords: Mindbody
has none to give.

## 4. Launch day, in order

Every step in one sitting, in this order. Do not start until section 1 is settled, the
rehearsal passed and the preflight has been answered.

1. **Freeze Mindbody.** The studio stops taking bookings, sales and schedule changes. Tell them
   in the room, not by email: from here on, anything typed into Mindbody is re-typed later.
2. **Download**, with the cutover profile (section 2). Write down the finish time; that is
   `--as-of` from here on. If any report came back capped or refused, stop — fix the range and
   download again. Do not transform a short file.
3. **Config.** Fill the rehearsal's starter config again from the new download — the facts
   (class names, what is on sale and at what, who taught lately) and `asOf` come from the new
   export, the answers from `studio/answers.json`:

   ```bash
   cd be
   npm run mindbody -- fill --export <new export folder> --starter <root>/studio/starter-config.json \
     --answers <root>/studio/answers.json
   ```

   If the studio has new staff, series or pricing options since the rehearsal, make a fresh
   starter from the new download instead (`starter --export <new export folder> --out …`) and
   fill that. `starter` refuses to write over an existing config — it holds the `secret` the
   invitation tokens are keyed by. Either way, check the filled catalogue against the new
   Pricing Option Expirations report: an option the studio started selling since the rehearsal
   is a new decision 6, and a new line in `answers.json`.
4. **Back up production.** Section 0, in full. Write the snapshot id in the launch ticket. This
   is the only way back, and a rehearsal does not excuse it.
5. **Provision an empty Tenant**, in the super portal → **New studio**, with the config's
   `studio.slug` and display name and **no first admin**. It opens suspended, which is right: a
   studio nobody can sign in to should not answer as though it were open. Copy its id.

   Provisioning *with* an admin email seeds templates and a staff row, and the import would
   refuse the Tenant as not empty.

   **New from archive**, beside it, provisions and imports in one step. Do not use it for a launch:
   the Tenant's id is not known until it exists, so the archive cannot have been built for it, the
   rows get new ids, and `verify` in step 8 compares ids. It is for a local or throwaway copy.

   If the Tenant already exists on this environment — an earlier build went into it — do not
   delete it and provision again: copy its id and use **Replace from archive** in step 7. A
   delete takes every login with it; a replace keeps them.
6. **Transform**, for that Tenant id:

   ```bash
   npm run mindbody -- transform --export <new export folder> \
     --config <new export folder>/config.<output>.json --tenant <tenant id>
   ```

   It refuses while any config field is open and names every one. Read the counts it prints and
   the new `<studio>.preflight.md` before going on: a preflight that grew since the rehearsal
   means something changed in Mindbody that nobody mentioned.
7. **Import.** Super portal → the Tenant → **Import**, and upload `<export folder>/<slug>.zip`. It is
   all-or-nothing: a failure leaves the Tenant empty and you import again. The owner's staff row
   arrives active, and the Tenant opens at that moment. Allow a couple of minutes for a studio
   with history, and do not assume it has hung.

   Into a Tenant that already has a build (step 5's second paragraph): the Tenant's ⋯ menu →
   **Replace from archive**, choose the zip and type the Tenant's slug. Every row the Tenant holds
   is deleted and the new build written in its place, in one transaction — a failure leaves the
   previous build as it was. Everyone in the new build who already set a password on the Tenant
   keeps it, and their second factor; a person new in this build gets a login with no password, as
   on a first import. **Anyone not in the new build loses their login on the Tenant** — an account
   registered on it by hand for a test included — with its password and sessions.
   Branding, settings, payment account, PayNow settings, ClassPass address and status are left as they were (a studio with no logo takes the archive's): a replace never opens a
   suspended Tenant, so reactivate it by hand if that is the next step. From a script, the same
   is `POST /api/v1/platform/tenants/<id>/import` with `mode=replace` and `confirm_slug=<slug>`
   beside the `archive` file.
8. **Verify**, before anybody books. Super portal → the Tenant → **Export**, then:

   ```bash
   npm run mindbody -- verify --expected <studio.expected.json> --export-zip <exported.zip>
   ```

   It exits non-zero on any difference and lists each one by member, class, workshop or year.
   **A non-zero verify stops the launch**: go to section 6, do not fix rows by hand.
9. **The owner gets in.** The owner is an active Admin with no password yet, so they set one
   from the portal's **Forgot password** at `{slug}.portal.reservetoday.app` using the config's
   `studio.ownerEmail`. Have them do it with you, and confirm they can see the schedule and the
   member list.
10. **The owner invites staff.** Portal → Staff. Everyone else arrived pending with an
    invitation; the owner sends or resends each one. Invitations expire 7 days after the import,
    and resending extends the link, so a late one is not a blocker.
11. **Extend the imported Class Series.** Portal → Schedule → open any class of a series → the
    Series panel → **Extend**, to the term end date from decision 19. The imported timetable
    stops at the last class Mindbody had; this is what carries it forward. Preview shows every
    date and its clashes before anything is created, and extend never duplicates a date that
    already has a class.
12. **Open to members.** The Tenant has been active since step 7 and its address works, so this
    last step is the announcement, not a switch: the studio tells members the new address, and
    each member types their email and is sent a link to set a password. The platform sends
    nothing to members on its own. Only now is the freeze over, and the studio starts taking
    bookings on the platform instead of Mindbody.

Keep Mindbody readable — not writable — until the date in decision 20, so a question about a
member's history has somewhere to go.

## 5. What "done" looks like

- `verify` exited zero.
- The owner has signed into the portal.
- Every migrated staff member has an invitation sent (or resent) and not revoked.
- Every series in the config has classes to the term end date.
- The preflight's open lines have an owner: members on a placeholder email, live mat storage,
  lone access passes and corporate balances are all tracked by hand by the studio, not by the
  platform.

## 6. Rollback

Rollback is a restore, not a repair. Never edit imported rows to make verify pass: the archive
is deterministic, so a rerun of the same reports and the same config gives the same studio, and
a hand-edited one gives something nobody can reproduce.

1. Tell the studio the freeze holds. Mindbody stays frozen; it is still the system of record.
2. Restore the snapshot from step 4, with the command in section 0. It restores beside live,
   snapshots live again, then swaps the two in one transaction, so the failed attempt is kept
   until it is dropped.
3. Fix the cause — nearly always the config, or a report that came back short.
4. Provision a **fresh empty Tenant** and import into that — the snapshot predates step 5, so
   the Tenant is gone with the restore. (A Tenant that survived, because only its build was
   wrong, takes the fixed build by **Replace from archive**, step 7; a plain import into a Tenant
   that already has rows is refused, and rightly.)
5. Verify again. The freeze lifts only when it passes.

If the restore itself misbehaves, every refusal it can give is documented in the infrastructure
repo, [`docs/backup-restore.md`](https://github.com/Blueprint-Agency/infrastructure/blob/main/docs/backup-restore.md),
"Restore to live".

## 7. Rehearsing on staging

The rehearsal is the same file, start to finish, against staging: `booking-staging` in step 4,
the staging super portal in steps 5, 7 and 8, `{slug}.portal.reservetoday.app` on staging in
step 9. Two differences and nothing else:

- The downloads are real, and so is the history cutoff the launch will use. A rehearsal on a
  `history: null` config proves the timetable and the packages, not the import's size; run at
  least one with the real cutoff, which doubles as the production-sized dataset.
- Mindbody is not frozen, so the figures move under you. That is fine: verify compares the
  archive with what was imported, not with Mindbody.

Each new build goes over the **same** rehearsal Tenant, with **Replace from archive** (step 7),
never a delete and a fresh provision. Build it with `--tenant` set to that Tenant's id, so its ids
are kept and verify compares like with like. The staff and members in the build who set a
password on the rehearsal studio — the owner checking the schedule, anyone trying the portal —
keep that password, their second factor and any session they have open through every rebuild.
A test account registered on the rehearsal studio with an email the build does not have is
deleted by each rebuild; register it again afterwards if it is still wanted.

Record, on the rehearsal's ticket: how long the download took — and, apart, how long its Class
Waitlists scrape took, since it opens a screen per future class and grows with the timetable —
how long the transform took, how long the import took, what verify said, and every gap found — a config field nobody could
answer, a report that came back capped, a preflight line the studio had not seen. Those timings
are what the freeze window is budgeted from.

## 8. Looking up one member

For a complaint after an import ("my sessions went to the wrong package"), first tell whether
Mindbody recorded it that way or the transform made it. Open the download the import was built
from (the newest `<MB_EXPORT_ROOT>/<date time>/` before the import time in `tenant_imports`). The
member's id there is the Mindbody barcode, not the platform's: find it in Visits Remaining by
email. Print every row with `--all` (without it, wide reports are cut to their first rows) and grep:

```bash
npm run mindbody:download -- inspect --all "<download>/reports/Clients/15 Visits Remaining" | grep -i "<email>"
```

- **Visits Remaining**: each option held, with Mindbody combining a member's purchases of one option
  into one row. Its Unbooked is the balance.
- **Pricing Option Expirations**: one row per purchase, with that purchase's Remaining, which is
  how a combined holding is split. No client id, so grep the `Surname, First` name.
- **Attendance without Revenue**: one row per visit, naming the trainer and the *option* it came
  off, never the purchase. So which purchase paid for a visit is inferred, not read (§3, Live
  packages).

The preflight beside the archive (`<slug>.preflight.md`) names every member the transform
re-split or left for a person.
