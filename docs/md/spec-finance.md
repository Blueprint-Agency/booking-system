# Finance: one surface for every Money Event

## Problem Statement

The studio owner cannot answer "what did we make last month" from the platform.

The money is all there, but scattered. A member's purchase lives in `stripe_payments` and `client_packages`. What a Promotion or Promo Code took off is derivable from List Price against the amount paid, but nothing shows it. A Refund flips a purchase's status and is otherwise invisible. What each instructor is owed is on the Payroll page, which is the only screen in the platform that adds anything up — and it adds up the one figure that is money going *out*.

So the owner opens four screens, the Stripe dashboard, and a spreadsheet, and does the subtraction by hand. The PRD promised a Revenue report and a Teaching log report; neither exists, and no reports surface is mounted at all.

Two smaller problems ride along with it. Instructor Pay is optional when a session is scheduled, so sessions sit Unpriced and any total computed over them understates what the studio owes. And nothing anywhere filters money by Location, so the owner cannot compare Harbour Studio against Parkside Studio.

## Solution

One page, `/admin/finance`, listing every **Money Event** — money in and money out — for a filtered period, with the studio's five headline figures above it.

It replaces the admin Payroll page entirely. Pay editing and Manual Entries move onto Finance unchanged. `/instructor/payroll` survives as **Teaching log**: an instructor still sees their own sessions and their own pay, and still never sees a studio total.

A Money Event is one row. Purchases, Cross-Location Add-Ons, workshop tickets and corporate packages are money in; Refunds are money in with a negative sign; Instructor Pay and Manual Entries are money out. Each row sits on the date the thing happened — a purchase on its payment date, a session's pay on the session's date.

### Layout

`be/docs/adr/0018-finance-is-a-summary-and-a-report.md`. Full width, as every staff page is (`admin-restructure.md` § Page layout). Two tabs, **Summary** and **Report**, over one **period** and one **Entity** filter (shown only where the studio has two or more). The period steps a month at a time, and its menu has every period by name and dates of the admin's own. The tab, the period and Report's filters are in the address, without what was searched for, and a line of Summary opens Report as a step Back returns from; the addresses of the two older tabs (`?tab=pay`, `?tab=transactions`) and the staff bell's (`?needs_pay=1`) open Report on what they listed.

- **Summary.** Revenue, Expenses and Profit, then the statement they come from. **Revenue** by what was sold (each Sale Category at list price, less Discounts, less Refunds) and by how it was paid (through Stripe, and not, by method); both add up to Revenue. **Expenses**: Instructor pay with each instructor's own, and Stripe fees, with what is missing from them said underneath: sessions that need an amount, and payments with no fee recorded. **Profit**: Revenue less Expenses. Each line opens Report on its rows. **Not counted yet** is PayNow to confirm and partial payments held, as of now and studio-wide; cancelled workshops still holding ticket money are listed with each customer to refund. The trial funnel is read on **Customers** (its Trials filter), not here.
- **Report.** Every sale, Refund and session's pay, newest first, paged (it opens on the first 100 rows, and reads the rest when a page past them is asked for or an amount is saved): Date, Customer, Item, Type, Paid with, Staff, Amount, each heading a way to order them. Sessions that need an amount are called out over the list and marked in it, and pay is typed in the row (§ Editing). What has a page is a link to it, in a new tab so the list stays as it was left: the Customer, whoever sold or taught it (the Staff page, open on them), the Receipt, and the Item of pay for a class, private session or workshop and of a workshop ticket. The rest is plain: a package, merch, extra pay, a self-purchase, a customer since deleted. A row opens underneath to the rest: Time, Location, Entity, Receipt, Paid through, List Price, Discount, Promo Code, Stripe fee and what is left of the payment after it, Sold by (on pay Taught by, or Instructor for extra pay and a deduction), PayNow confirmed by, and on pay the changes to its amount. **Adjust instructor pay** (extra pay or a deduction) and **Export CSV** are here. Over the search and filters is a card of Revenue, Instructor pay, Stripe fees and Profit, the summary's own figures by the same names from the same read: a row of four where the table has columns, a list with Profit last where it has none. It is of the whole period and Entity whatever is searched or filtered, and is read again behind what is shown whenever an amount is saved, added or deleted, a filter changes or is cleared, or Report is returned to, so it is never older than the list (not for another order or page). What a change of pay did to Instructor pay and Profit is told to a screen reader. Under it is what it leaves out: sessions that need an amount, and payments with no fee recorded. Figures that could not be read say so, never nought. The line over the table says how many transactions are listed. Of a narrowed list it also says Revenue, Instructor pay and Stripe fees, only the ones it holds, and no Profit, which is the whole studio's.

No figure is added up in the portal, and no filter that narrows the list moves a headline figure: a headline that moved because of a control the reader has already scrolled past is a lie that reads as a fact.

A ledger line has one counterparty: the member who paid *or* the instructor being paid. Type is what the transaction was in the studio's words (Credit, Unlimited, Trial, PT Package, Add-on, Workshop, Corporate, Merch, Refund, Class pay, PT session pay, Workshop pay, Extra pay or Deduction, Stripe fee); Variant is which one of it ("Bundle of 10").

Report's filters: a search over the person and what the row was for, **what** is listed (Everything; under Sales, all, each Sale Category and Discounted; Refunds; under Instructor pay, all and Needs an amount), the **payment** (Any; in the app, by card or PayNow; outside the app, by PayNow, cash, bank transfer or card: § How a row was paid), **Staff** and **Location**. A line of Summary, or an older address, can narrow it by what is no choice of these (through Stripe or not, one Type): the dropdown then reads that ("Non-Stripe payment"), and **Clear filters** takes it off. In the API, `in_sgd` is what sales took and `out_sgd` Refunds with Instructor Pay. A Refund that came back to the studio is no sale: it comes off Refunds, which then adds to Revenue. Its row says "Refund failed" or "Dispute won", and what it was of. Sales is what Gross adds up, so a Complimentary Package is listed and not under Sales.

### Export

Exactly the rows Report lists under its filters, in the order they stand in, read afresh and marked never to be stored. Date, Time, Receipt no., Customer, Item, Type, Location, Entity, Paid with, Paid in the app or outside, Amount through Stripe, Amount not through Stripe, List price, Discount, Promo code, Amount, Stripe fee, Staff, Refunded, Free, Recorded by (who typed in a sale staff added). Amount is above zero for money in and below it for Refunds and pay, so the column adds up to Revenue less Instructor pay, and that less the Stripe fee column is Profit. What is not known is words, never nought: "Not set" for a session with no amount, "Not recorded" for a fee.

### Stripe fees

What Stripe kept of each payment, read off its balance transaction (`services/billing/stripe-fees.ts`, `backend-architecture.md`), is an expense on the day of the sale it paid for. One payment's fee is split over its rows as the payment is, and counted once. Where staff corrected an amount down since, the sale keeps the whole of its fee, so what is listed through Stripe has the fees the Summary says. Stripe keeps it on a Refund, so the sale's row keeps it too. A payment given back before its sale settled is in no sale and no Refund, so its fee is a row of its own (Type Stripe fee) on the day it was paid. One not recorded is counted and said, never guessed. Fees on Disputes are not read.

### How a row was paid

**Method** (#282). Every money-in row carries how it was paid: a Stripe-backed row its payments' methods, a package sale its Purchase's payments' methods (or the Purchase's offline method, for a migrated sale), a Refund the method of the payment it returned. A package or a workshop place staff added carries the card or PayNow they picked, and a gift reads "Gift". Money-out rows and Complimentary Packages with no sale behind them carry none. The column reads "Visa ··4242", or "Visa ··4242 + PayNow" for a Part Payment, and the CSV has the same text under Paid with; where money was taken and no method was written down, it reads "Not recorded". `services/finance/methods.ts` files the provider's method names into seven categories (card, PayNow, wallet, bank transfer, cash, gift, other), which the API filters by; a row paid two ways matches either.

**In the app or outside** (`services/finance/paid-through.ts`). What the payment filter asks, and what the second line under Paid with and the export's "Paid in the app or outside" say. In the app: the customer paid by themselves, through Stripe's checkout or by PayNow in the app, which staff confirm (`stripe_payments.provider` is `stripe` or `paynow`). Outside: staff typed it in (`manual`), or the sale came from the old system (the Purchase's offline method, or no payment at all: the app writes one for all it takes). A card in Apple or Google Pay is Card in the app. Another wallet, and a payment whose method Stripe never told, are only under All in the app; an imported sale paid several ways, and one with no method, only under All outside the app; a gift or a free sale only under Any payment. A sale paid some of each is listed whole under both, and the figures count only its part, so the two halves add up to Revenue. Card outside the app is offered only to a studio that has such a sale.

**Through Stripe or not** (`services/finance/paid-through.ts`). Revenue is Gross less discounts and Refunds; Revenue less Instructor Pay is Net. The same Revenue is split by how it was paid: through Stripe, and not through Stripe by method (PayNow staff confirmed, card on the studio's own terminal, bank transfer, cash, other, not recorded). Who took the payment decides (`stripe_payments.provider`), never the method's name, because Stripe takes PayNow too; a sale with no payment behind it did not go through Stripe. A Purchase paid partly each way is split payment by payment: its payments are handed out over its rows in the order they were paid, so a plan and the Add-On bought with it share them without counting one twice. A Refund comes off the side its payment came by. A payment given back before its sale settled paid for none of it. Where staff corrected an amount since, the sale reads the corrected amount and the last payment takes the difference. Every row carries its shares, they add up to its amount, and the breakdown and the `through` filter both add up those shares. Under that filter a sale paid both ways is listed under each, whole, and the figures count only its part.

### Sold by

(#662, `be/CONTEXT.md` § Money; `processed_by` in the code and the API.) Every sale says who sold it: Self-purchase on one the customer made themselves or staff credited to them, the staff member chosen on any other staff added, and "Not set" on one staff added before they were asked or one imported. Staff must choose when they add a package, a workshop place, Merch or a priced Cross-Location Add-On, and the backend refuses the sale without it. An Admin may set or correct it on any sale already made, a customer's own included, from the sale's details here or from the customer's page, to the customer or to anyone who works or has worked at the studio, and never back to Not set; the audit log keeps who changed it, from and to. Whoever typed the sale in is apart, and only the export says it, as Recorded by. A sale paid to the studio by PayNow says **PayNow confirmed by**: whoever confirmed it, paid in the app, or whoever recorded the sale, paid at the desk, older sales included; nobody where nobody is known, and no such line on any other sale. It is worked out when the details are read (`saleDetails`), and nothing is stored for it. Staff who pick PayNow in a sale form are told to check the money has arrived first. Report's column and filter are headed **Staff**, because they hold sales and pay together. The filter offers Self-purchase, each staff member, those who have left and have sales, and Not set. A Refund takes its sale's, and Instructor Pay is the instructor's, so a person's rows are their sales and their sessions. The Summary does not follow the filter. The rules are `services/billing/sale-processor.ts`.

Instructor Pay is optional when a session is scheduled and when anyone is added to a roster (`be/docs/adr/0008-instructor-pay-is-optional-when-scheduling.md`, reversing the required-pay rule this spec first shipped with). A blank pay leaves the assignment Unpriced — never S$0 — and an instructor scheduling their own class or PT session is never shown pay at all. Every Unpriced assignment is surfaced through the "Needs pay" filter and priced there.

## User Stories

1. As a studio owner, I want one page showing every Money Event for a period, so that I do not open four screens and a spreadsheet to see how the month went.
2. As a studio owner, I want a Net figure for a period, so that I know what the month actually earned after discounts, Refunds and Instructor Pay.
3. As a studio owner, I want Gross shown beside Net, so that I can see how much of my catalogue price I am giving away.
4. As a studio owner, I want the total money given away in Promotions and Promo Codes for a period, so that I can judge whether a campaign was worth running.
5. As a studio owner, I want each purchase row to show List Price, money off and amount paid, so that I can see the discount on an individual sale without opening the member's profile.
6. As a studio owner, I want to see which Promo Code was used on a purchase, so that I can attribute a sale to the campaign that produced it.
7. As a studio owner, I want free grants and $0 trials to appear as a 100% discount rather than vanish, so that comped business shows up as a cost rather than as nothing.
8. As a studio owner, I want Refunds to appear as their own negative row on the date they were refunded, so that a closed month's figures never change retroactively.
9. As a studio owner, I want a refunded purchase to still show its original row, marked as refunded, so that the history of a buy-then-refund is legible rather than erased.
10. As a studio owner, I want Cross-Location Add-On money on its own row, so that I can tell how much the Add-On earns independently of the plan it hangs off.
11. As a studio owner, I want workshop ticket money in the same view, so that a workshop's revenue does not need a separate report.
12. As a studio owner, I want corporate package sales listed, so that off-platform-negotiated business is not missing from the month.
13. As a studio owner, I want the total Instructor Pay for a period, so that I know what to pay out at month-end.
14. As a studio owner, I want a per-instructor breakdown of pay for a period, so that I can pay each instructor the right amount.
15. As an admin, I want to set an instructor's pay for a session inline from Finance, so that I do not lose the workflow the Payroll page gave me.
16. As an admin, I want to add a Manual Entry for a bonus or correction, so that money owed outside any session is still counted.
17. As an admin, I want to delete a Manual Entry I added by mistake, so that a typo does not distort the month.
18. As an admin, I want purchase and Refund rows to carry no edit controls at all, so that I cannot accidentally alter what the payment provider recorded.
19. As a studio owner, I want to filter by Location, so that I can compare how the two studios are doing.
20. As a studio owner, I want money the platform cannot place at a Location to count and be listed under Any location and to say "No location" in its details and the export, so that the gap is visible rather than silently missing. It is no filter choice of its own (studio owner, January 2027).
21. As a studio owner, I want a purchase with no Location to say so in words rather than leave it blank, so that I do not read it as a bug.
22. As a studio owner, I want to find one person's rows — a member or an instructor — by typing their name, so that I can review what they cost or spent without hunting through pickers. *(One search box replaced the instructor and class-type pickers on screen; the route still accepts `instructor_id` and `class_type_id`, so a control is one component away if the search box proves too blunt. See `be/docs/adr/0003-finance-reads-as-a-general-ledger.md`.)*
23. As a studio owner, I want to narrow to one kind of transaction, so that I can see what a class costs to run or what a category sold, without a picker per dimension.
24. As a studio owner, I want a date range with presets and a custom option, so that "last month" is one click and an odd period is still possible.
25. As a studio owner, I want the page to open on the current month, so that the common case needs no input.
26. As a studio owner, I want the tiles to total the whole filtered range rather than the visible page, so that paging through rows never changes the headline figures.
27. As a studio owner, I want to export the filtered rows to CSV, so that my bookkeeper gets the month without access to the platform.
28. As a studio owner, I want the export to contain exactly what the filters selected, so that I never have to reconcile the file against the screen.
29. As a studio owner, I want Net to warn me when any session in the range is Unpriced, so that I do not trust a figure that is still incomplete.
30. As a studio owner, I want Unpriced sessions excluded from the pay total rather than counted as zero, so that the total never understates what I owe.
31. As an admin, I want a "Needs pay" filter, so that I can find and price every Unpriced session from one place.
32. As an admin, I want the pay field to be optional when I schedule a class, weekly series, PT session or workshop, so that I can schedule before the rate is agreed — a blank field leaves it Unpriced, never S$0. _(Reversed #314: this story first read "required to enter pay".)_
32a. As an instructor, I want to schedule my own class without being asked for pay, so that I am never shown or asked to decide a rate — the session lands on the admin's "Needs pay" list instead.
33. As an admin, I want each supporting instructor's pay to be optional, at scheduling or later on the roster, so that one unknown rate doesn't block the whole schedule. _(Reversed #314: this story first read "required to enter pay".)_
34. As an admin, I want an existing session's pay to survive a roster edit, so that a figure I entered is never silently lost.
35. As an instructor, I want to see my own sessions and my own pay, so that I can check my month against what I am paid.
36. As an instructor, I want never to see studio totals, other instructors, or any money coming in, so that the page shows me my work and nothing about the business.
37. As an instructor, I want my Manual Entries visible on my own log, so that a bonus I was told about is something I can confirm.
38. As a super-admin, I want the same Finance surface with the same edit rights as an admin, so that I can correct a figure without impersonating.
39. As an admin, I want rows ordered newest first, so that the most recent activity is what I see without scrolling.
40. As an admin, I want the table paginated, so that a wide date range does not make the page unusable.
41. As a studio owner, I want the Payroll nav entry to be gone rather than left as a stale duplicate, so that nobody reports figures from a retired screen.
42. As a developer, I want every figure on the page computed by one function, so that the tiles, the table and the CSV cannot disagree.

## Implementation Decisions

### The one new seam

A pure function — call it `summarizeFinance` — takes a flat list of Money Events and returns the sorted rows, the five tiles, the per-instructor pay breakdown and the Unpriced count. No DB, no HTTP. **Every arithmetic rule lives here**: money accumulated in cents so repeated addition does not drift, discount derived as List Price minus amount paid, Refunds carried negative, Unpriced excluded from totals and counted separately.

This mirrors `services/payroll/totals.ts` exactly, which already works this way and is already unit-tested. Finance is a `services/finance/` module beside it.

The query half — call it `getFinance(filter)` — unions the money-in sources with the existing payroll rows and does no arithmetic of its own. It is deliberately thin so that nothing worth testing lives in it.

### Money-in sources

| Money Event | Read from |
|---|---|
| Package purchase (class pack, PT pack, Unlimited Plan, trial) | `client_packages` — `list_price_sgd`, `amount_paid_sgd`, `purchased_at`, `applied_promo_code_id`, `location_id` |
| Cross-Location Add-On sold on its own, by the member's checkout or recorded by staff | each settled Purchase of kind `cross_location_add_on`, one row each, at that Purchase's total, or at the amount staff corrected it to (`purchases.corrected_sgd`) while it is not refunded. Two sold for one plan are two rows. A duplicate payment that bought nothing is given back by itself and is no row; one from before it was (PAY-102) is a row until its Refund |
| Cross-Location Add-On bought with its plan | `client_packages.cross_location_paid_sgd`, as its own row, and `sold_add_on_sgd` once staff have taken it off the plan; once the plan's Purchase is refunded, what that Purchase charged for it (its total less the plan's price). The first is not read while it records an Add-On sold on its own, which would count it twice. One staff attached with no Purchase (restored from an older archive, or with no record of the day) still reads here |
| Workshop ticket | the booking that paid for it, joined to `stripe_payments`; for a permanently deleted member, whose booking is gone, the Purchase the studio keeps (`docs/md/member-data-retention.md`) |
| Corporate package | `stripe_payments` where kind is `corporate_package`, at status `succeeded` **or** `refunded` — the refund webhook flips the status, and filtering to succeeded would drop the sale out of Gross while its Refund row stayed. Only of a Purchase that settled: one refunded before it was recorded closes `abandoned` and is no sale. One sold at S$0 has no payment and is read off its Purchase. The Variant is the corporate package's name. List Price equals amount paid |
| Merch Order | `merch_orders` — the order row, not the payment row, so a free item still counts. List Price equals amount paid, except one staff sold: its List Price and whether it was a Gift come off its Purchase |
| Refund | `stripe_payments.refunded_at` with the amount negated, less any Part Refund already listed; for a sale made before the studio came to the platform, `purchases.refunded_at` and the whole total. An imported workshop ticket, or a package imported with no Purchase because its old sale was not found, gets its Purchase when it is marked refunded here; the sale is still read once, off the package or the booking, on the day it was sold |
| Part Refund | each entry of `stripe_payments.part_refunds`, negated, on its own date, with the Variant "Part refund" |
| Refund that came back to the studio | each entry of `stripe_payments.refund_reversals`: a refund the member's bank could not take, or a Dispute lost in full and later won. One lost in part and later won leaves no row of its own, and a Refund of the rest made in between stays at its own amount. Two rows: the Refund on the day it left, and the same amount as a **positive** Refund row ("Refund failed", "Dispute won") on the day it came back, which comes off the Refunds tile. The month it left stays as it closed |

`promo_code_redemptions.discount_sgd` is **not** the source of the discount figure. List Price minus amount paid is, because it is correct for a stacked Promotion and Promo Code, for a comp grant with no payment intent, and for a $0 trial — all cases where a Redemption row is absent or tells only part of the story.

A purchase with no payment intent (an admin-issued grant) is a Money Event like any other: List Price is recorded, amount paid is zero, discount is the whole List Price.

### Money-out sources

Unchanged from payroll: main and supporting pay on classes and PT sessions, workshop instructor pay, and Manual Entries. The existing "completed" rule holds — lifecycle active and the session already ended — so a cancelled session owes nothing and a future one has not happened yet.

Corporate sessions remain absent from the cost side: neither corporate table carries a pay column, so there is nothing to list or price.

### Dates

Accrual. A purchase sits on its payment date, a Refund on its refund date, Instructor Pay on the session's date, a Manual Entry on its own date. A workshop spanning several days uses the first day's start, as payroll already does. A Cross-Location Add-On bought with its plan sits on the plan's date; each one sold later, on a Purchase of its own, sits on the date that Purchase settled and is tagged refunded only when that Purchase is.

**What staff do later never rewrites what a past month earned, save by correcting an amount.** An Add-On staff attach is a sale of its own on the day they record it, not on the plan's date (_reversed December 2026: money taken in June was landing in the plan's May, under the plan's payment method_). They say how it was paid, by card, PayNow or cash; one recorded without saying has no method, and never borrows the plan's. It is counted on a gifted plan too, because somebody paid for it. What the plan carries when they save tells a new sale from a correction: an Add-On already paid for is having its amount corrected, and stays the one sale on its own day; none, or a free one, is a new sale. Staff removing an Add-On changes what the plan covers, and no figure.

**A correction is the one edit that moves a past figure.** The sale reads the corrected amount, on its own day, however it was paid, until it is refunded. From then it reads what was charged, because that is what went back, so a sale and its Refund always net to zero: S$300 with a S$60 Add-On corrected to S$0 reads S$300, and once the plan is refunded reads S$360 against a Refund of S$360. A Refund is never listed at a corrected amount: it is what the provider returned, or what the studio recorded taking. The one exception is older data: an Add-On sold on its own and refunded, whose plan was left saying another amount, still reads the plan's.

**Nor does a message that arrives late.** A sale and a Refund carry the time the provider says they happened, not the time its event reached us, so one retried over midnight on the last of the month stays in that month. A Refund is never dated before its sale settled, or it would read as no part of the sale.

Only money given back from a sale that settled is a Refund: a payment returned while its Purchase was still open (an abandoned Purchase, or one card of a Part Payment given back before the rest was paid) never reached Gross, so it is no Refund row. A permanently deleted member's sales and Refunds stay, naming no one.

No cash-basis view and no payout-run record. See the ADR.

### Entity

Every Money Event is filed under an Entity (`be/CONTEXT.md` § Entity) or under none, read **live** from the current catalogue (`services/finance/entity.ts`), so a package moved to another Entity re-files every sale it made. A package sale and its Add-On take the source package's Entity; a Refund takes the Entity of what its Purchase bought (the plan whose own Purchase it is, a corporate request's package, or, for a standalone Cross-Location Add-On, the plan its payment names); a corporate sale takes the corporate package's (`purchases.corporate_package_id`, which outlives a permanently deleted member); Class pay the class's Class Type's; PT session pay its request's Class Type's, else the package that paid (the one the request debited, or a manual session's first attendee's). Workshop tickets, merch, manual entries and workshop pay are filed under none, as is a sale with no source package. There is no corporate-session pay in Finance, so a corporate package's Entity files its sale and the sale's Refund only. A row filed under none counts and shows under "All entities", and says "No entity" in its details and the CSV; the filter offers no choice of those alone (studio owner, January 2027), though the API still takes `none`. The `entity` filter applies to the list, the overview and the CSV, and is the one filter the overview honours beyond the period: under it every figure of the statement is that Entity's.

### Location

Joined for classes, PT sessions and workshops, all three of which carry a NOT NULL Location. (The off-site free-text venue is on *corporate sessions*, which have no pay column and never reach this surface.) Everything else — every non-Unlimited purchase, every Merch Order, every corporate sale, every Manual Entry — is **Unattributed**, which its row says ("No location") rather than leaving a null hole. A sale stays at the Location it was sold at: when staff move a member's Home Location, the move first writes down where the plan and its Add-Ons were sold (`sold_location_id` on each; null means it has not moved since). A Refund sits under the Location of the sale it reverses (`services/finance/location.ts`), so a Location's Net has its returns taken off; a Refund of an Unattributed sale is Unattributed. Filtering to a Location excludes Unattributed rows, so the Locations need not add up to Any location. The portal's filter offers Any location and each one, and no choice of the Unattributed alone; an older address asking for it opens on Any location. The API still takes `unattributed`.

### Editing

Row mutability is a property of the row type and is carried in the API response, not re-derived by the frontend. Purchases, Add-Ons, workshop tickets, corporate sales and Refunds are immutable, save for who processed a sale, which moves no money (§ Sold by). Their details simply offer no control for it, and no note saying so. Instructor Pay rows and Manual Entries are editable exactly as they are on Payroll today, through the same service path — a pay edit is a roster write and continues to go through the roster module, so which storage shape holds the pay stays the roster's business.

The existing save-reason vocabulary is kept: a save that did not happen answers with its reason and its own status code, rather than a bare boolean.

**The pay box** (`fe-portal/src/lib/pay-box.ts`). Each row saves on its own, when its box is left or Enter is pressed (which goes to the next one), and touches no other: what is being typed elsewhere, and the focus, stay. The box is held while its save is on the way, so two saves of one row cannot land out of order. Text that is not an amount is refused in place and the stored pay left alone; only a truly empty box clears it to Unpriced. Escape puts the stored amount back. A save that did not land says **Not saved** and keeps the typing, through a look at Summary too, which is told of it. So is typing whose row leaves the list before its box was left: half an amount is never saved as one. It is in its box when the row is back, and Enter going down the list passes it by: it is saved once it is edited, or by its own button. Whatever is typed is saved against the amount stored when the typing began, so where somebody else has changed that since, the box says what it is now and offers **Keep theirs** and **Save mine**, and nothing is written over unseen. Enter passes such a box by too: only those two, Escape (the same as Keep theirs) or editing the amount settle it, or the other admin storing the very amount typed. A save that did land says what the amount was, with **Undo**, for as long as its amount is the one stored; Undo takes back that save and nobody else's. The class, weekly series, private session and workshop forms read their pay fields by the same rule: text that is not an amount is refused beside the field, and the form does not save.

**Two people, one amount.** A save sends the amount the admin was looking at. When another is stored by then, nothing is written and the answer is `409 pay_changed` with the stored amount, which the row shows beside the choice to keep it or save over it. A caller that sends none is written as before. A save for an instructor who has just been replaced on the session is refused, and never lands on whoever replaced them. The private session's and the workshop's own forms send pay only where it was edited there, as the class's does, so they do not put back an amount set here meanwhile.

**Every change is recorded** in the audit log: whose pay, the amount before and after, who and when; and for a Manual Entry added or deleted, its amount, words, instructor and date. The row offers its history. Pay set or changed on a class's, private session's or workshop's own form is in it too, so it is one history wherever the edit was made: one record for each instructor whose pay moved, and none for a save that moved nobody's. Someone taken off a session goes from their amount to none, and whoever takes their place from none to theirs. An amount set while scheduling, a series' classes and those added by extending it included, is where that row's history starts, and is not an edit of it.

**Months that are over.** Editing pay there is allowed and changes that month's figures, and Report says so over the list. A Manual Entry dated ahead is accepted, and saving it says the date it appears on. An archived instructor can still be made out an entry, marked as archived in the list.

### Required pay

Reversed (#314, `be/docs/adr/0008-instructor-pay-is-optional-when-scheduling.md`): pay is **optional** on every scheduling and roster path. It was first enforced here, in the roster module's one write path, as `instructor_pay_required`; that gate and the code are gone.

- An admin may schedule a class, weekly series, PT session or workshop without the main instructor's pay, and add supporting instructors — at scheduling or later on the roster — without theirs.
- A blank pay is stored `null` (Unpriced), never S$0. An explicit 0 is a price.
- Every Unpriced assignment shows under the "Needs pay" filter once its session is held, and is priced there. Existing rows with no pay are left alone, as before.

Every pay column is nullable, `class_series_supporting_instructors.pay_sgd` included, so a series can carry an Unpriced supporting instructor onto each class it makes. Making any of them NOT NULL would mean inventing values, which is the thing this spec refuses to do.

### API

One admin route surface replacing `/portal/admin/payroll`, taking date range, Type, user search and Location as optional filters, and returning rows, tiles, per-instructor pay totals and the Unpriced count. A sibling `/finance/overview` takes a date range and, since Entities, an Entity, and **nothing else**, and returns the period's headline block; its money half regroups the same rows rather than re-querying them, so a category breakdown cannot disagree with the Gross tile above it. Pay edit, Manual Entry create and Manual Entry delete move across; what they have gained since is in § Editing. `/finance/attention` answers what is waiting on an admin, and `/finance/pay/:kind/:id/history` one row's changes (`be-portal.md` § `finance.ts`). Both admin and super-admin get full read and write.

A Refund row carries `refund_of`: the name of what was refunded, as its sale's row says it. Null on every other row. The CSV does not carry it.

CSV is the same endpoint's rows serialized, not a second query — the file and the screen come from one read.

The instructor route keeps its current shape: the same underlying read with the instructor forced to the caller, returning their rows and their own total and nothing else.

### Docs to update in the same change

`prd.md` §8 (Revenue and Teaching log collapse into one Finance report), §8.3 (strike the principle that super-admin report surfaces carry no edit affordances), §2 (drop "no payout report"); `admin-restructure.md` (nav and page); `be-portal.md` §Payroll (replaced by §Finance). `CONTEXT.md` and `be/docs/adr/0002-finance-replaces-payroll.md` are already written.

## Testing Decisions

A good test here asserts on figures a person would check on the screen, given a set of Money Events. It never asserts on how the rows were fetched, how many queries ran, or the internal shape of an intermediate value.

**Almost everything is tested at the one pure seam.** `summarizeFinance` takes a list and returns numbers, so every rule gets a test without a database:

- a discounted purchase reports discount as List Price minus amount paid;
- a comp grant at $0 reports its full List Price as discount, not as absent;
- a corporate sale reports no discount;
- a Refund subtracts from Net and lands on its refund date, while the original purchase row stays in the set;
- an Unpriced session is excluded from the pay total and raises the Unpriced count by one;
- repeated addition of amounts like 0.10 and 0.20 totals exactly, because accumulation is in cents;
- Gross, discounts, Refunds, Instructor Pay and Net satisfy the stated relationship for a mixed set;
- rows come back newest first;
- an Unattributed row is excluded when filtering to a Location and included when the API is asked for Unattributed.

Prior art is `services/payroll/totals.test.ts`, which is this exact style — construct rows, call the pure function, assert the totals — and `services/payroll/save-reasons.test.ts` for the save-failure vocabulary, which carries over unchanged.

Optional pay is tested over HTTP as an admin (`be/src/test/optional-instructor-pay.test.ts`): a class, series, PT session or workshop scheduled without pay is stored Unpriced and appears under Needs pay, a supporting instructor added on the roster without pay does too, and an explicit 0 is priced at zero. An existing pay figure surviving a roster edit is still a regression the roster work identified.

Not tested: the query layer, which has no arithmetic; the CSV serializer, which is a projection of already-tested rows.

## Out of Scope

- ~~**What the payment provider keeps.**~~ Now read, and an expense: § Stripe fees. Fees on Disputes are not.
- **Per-Location revenue attribution by consumption.** A package's revenue is never spread across the Locations where its credits were burned.
- **Payout runs / cash basis.** The platform does not record when an instructor was actually paid.
- ~~**Merch.**~~ Now in scope and implemented: a Merch Order is paid online and only collected in person, so it is money in. Read from `merch_orders` so free items (no payment row) still count. No Promo Code, no Location, discount always zero.
- **Issuing a Part Refund.** A Refund from the portal is the whole amount. One made in Stripe is listed (§Money-in sources).
- **Backfilling existing Unpriced sessions.**
- ~~**The other four PRD reports** — attendance, membership, inbox throughput, referral attribution.~~ The Finance overview reported class attendance and Active Members until January 2027, when the owner took them off. None is built.
- ~~**Charts and trends.** Five tiles and a table. No sparklines, no period-over-period comparison.~~ None is built: the one delta there was, on check-ins by class, left with them.
- **Corporate session pay.** No pay columns exist on the corporate tables.

## Further Notes

The two mutabilities in one table are the main risk. If a purchase row ever grows an edit control, the platform starts disagreeing with Stripe and there is no way to tell which is right. The row-type-carries-mutability decision exists specifically to make that hard to get wrong.

Super-admin editing Finance contradicts a stated PRD principle. That is a deliberate reversal, recorded here and struck from the PRD rather than quietly ignored.

The Unpriced warning on Net is load-bearing: with pay optional when scheduling, Unpriced sessions are ordinary, and the warning plus the Needs pay filter are what get them priced.
