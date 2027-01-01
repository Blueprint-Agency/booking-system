# Member data retention

What a studio keeps about a member after it **permanently deletes** them, why, and for how long (#144).

A member can ask a studio for their data (**Download data**, #143) and to be deleted. Deletion is `DELETE /portal/admin/clients/:id/permanently` (`be-portal.md` § `clients.ts`), admin only. It sits beside **Block**, which stays the reversible option: blocking hides and locks out a member and erases nothing.

## The rule

**Everything the studio holds that names the member is deleted, except its accounts and its audit trail.** Both stay, with the member's identity removed from them.

The tables and what deletion does to each are one list, `MEMBER_TABLES` in `be/src/services/clients/member-tables.ts` — the same list the export reads, so the two cannot disagree about where a member lives. Each entry's `erase` steps are this document in code; a guard test fails when a schema column names a member and the list does not know it.

### Deleted

| What | Tables |
|---|---|
| The member's profile at this studio | `clients` |
| Their Billing details — names and addresses to bill; a Purchase keeps its own copy | `client_billing_details` |
| Bookings, cancellations, check-ins, each change of a booking's status, and when the desk last refused a booking's QR | `bookings`, `cancellations`, `check_ins`, `booking_status_changes`, `scan_refusals` |
| The ClassPass emails about them — by member id, or by address for one the importer could not place — with their content; and every ClassPass Daily Roster whose text or HTML holds their full name, ignoring case (a roster names members by name only, so it goes whole, with the other members it lists) | `classpass_inbound_emails` |
| Manual credit adjustments (credit movements with a staff member's free-text reason — no money, and the reason may name the member) | `manual_adjustments` |
| Credit history (which of their bookings spent or returned which credits — no money) | `credit_movements` |
| Their PT requests and proposed slots, and their place on PT sessions | `pt_requests`, `pt_request_slots`, `pt_session_clients` |
| Corporate enquiries | `corporate_requests` |
| Mail sent to them — by member id, or by address for mail sent before one existed, such as a sign-in code | `email_log` |
| Staff Updates that name them (the bell's Updates tab). These name a member and are stored with their id: a private session cancelled by the member or by an instructor, a private session an admin moved, handed over or cancelled, and a corporate session scheduled from their request. A row holds one id, so a 2-on-1 private session's Updates name neither member ("the 2-on-1 private session") and carry none. Updates about classes, workshops, leave and permissions name no member | `staff_updates`, by `subject_client_id` |
| Their sign-ins and staff acts on their account, at this studio | `auth_events` |
| Their sessions at this studio | `client_auth_sessions` with this studio's claim |
| Their login at this studio — a login at another studio is that studio's (ADR 0006) | `client_auth_users`, with its sessions and credentials |
| Who they are at the payment provider, and so the cards they saved | `payment_customers` — **and the Customer itself, at the provider** |

**The one thing deletion does outside this database.** Since saved cards (#185) a member is also a Customer at the payment provider, with cards kept against them, and neither is a row this studio owns. Deleting the Customer takes its saved cards with it. It happens **before** the rows go, because the rows are how the Customer is found: once `payment_customers` is empty nothing knows the member was ever a Customer, and their cards would sit at the provider with no way to reach them. It is also before their classes and sessions to come are cancelled, so no class is locked while the provider is asked. A studio that has moved onto its own payment account (#100) has one row per account it has ever sold on, and every one of them is dealt with.

A provider that cannot be reached does **not** stop the deletion — the member asked for it, and the rest of it is correct. The failure is logged with the Customer and account ids, so it can be finished by hand. The provider keeps its own record of the *payments*, which no platform can delete, and which is the studio's accounts either way.

### Kept, identity removed

| What | Table | What is removed |
|---|---|---|
| Payments and refunds | `stripe_payments` | `client_id`; `booking_id` (the booking is deleted); `receipt_url` (the receipt page shows who paid) |
| Package sales — list price, amount paid, the Cross-Location Add-On | `client_packages` | `client_id`; the package is marked inactive |
| Promo Code uses — the money taken off, and a use against the code's limit | `promo_code_redemptions` | `client_id` |
| Merch sales | `merch_orders` | `client_id` |
| The sale itself — what it was, its lines, its total and what was paid | `purchases` | `client_id`; the checkout's `metadata`, which carries their id; the Bill to. A **workshop ticket's** money is on its booking, and the booking is deleted, so its figures are put on the Purchase first, in the metadata's place (`metadata.workshop_ticket`): the workshop, the day it was sold, List Price, amount paid, Promo Code and whether it was a gift, and nothing about the member. A ticket with no Purchase (one brought over from an old system) gets one, naming no one (`be/src/services/clients/kept-workshop-ticket.ts`). Who processed the sale stays: a staff member, or only that it was the customer, whom Finance then calls "Customer" |
| Receipts — the studio's record of each sale, its lines, totals and payments | `receipts` | `client_id`; the buyer's name and email copied onto it; the Bill to (the name and address of the Billing details the member chose), here and on the Purchase (`purchases.bill_to`) |

**Why:** these are the studio's financial records. A studio has to be able to account for money it took and gave back, and to reconcile against the payment provider — which is why `payment_intent_id` stays: it matches a row to the provider's own record without naming anyone here. Nothing kept holds a name, email or phone.

**For how long:** as long as the studio's accounting records must be kept. For a Singapore studio that is **five years** from the end of the financial year the transaction falls in (IRAS record-keeping requirements); a studio elsewhere follows its own jurisdiction. There is **no automatic purge** of these rows yet — they carry no identity, so keeping them longer discloses nothing about the member, but a studio that must destroy records after the period has to be given that job separately.

### Kept, anonymised: the audit trail

| What | Table | What is replaced |
|---|---|---|
| The staff audit trail about them: actions on their profile, actions whose path runs through their profile (their packages, bookings, refunds), actions taken while impersonating them | `audit_log` | Every trace of the member, by the placeholder `[erased member]`: their ids where a route's path carried them (`action`); `target_id` (the nil id) where it was their profile; in `payload`, every value an edit of their profile or email changed from and to (earlier names, phones and emails too), and their name, email, phone or ids anywhere in its text |

**Why:** audit rows are never deleted (`prd.md` §3.9, `docs/adr/0008-audit-rows-are-archived-not-deleted.md`). The trail still shows which staff member did what kind of thing to a member's record, and when; it no longer shows who the member was. The row's id, actor, action, target table and time are unchanged, and an edit's `from` and `to` keep their keys, so it still says which fields changed. This is the one edit an audit row ever takes. The rule is `erase-audit-row.ts`, beside `member-tables.ts`.

**For how long:** as long as the studio exists; there is no purge. If the studio is deleted, its audit trail, these rows included, moves to the platform's archive (`audit_log_archive`), which only the super portal can read.

### Someone else's rows that named the member

These are not the member's, so they stay; only the reference to the member goes.

| What | Table | What is removed |
|---|---|---|
| Another member's 2-on-1 request that named this member as partner | `pt_requests` | `co_client_id` |
| A PT session scheduled from the member's request — the instructor's session, which their pay and any partner's booking hang off | `pt_sessions` | `pt_request_id` |
| A 2-on-1 session staff added by hand, with another member on it | `pt_requests` | `client_id` or `co_client_id`: the request passes to the other member, whose app still shows the session |

## What they still had to come

Cancelled first, by the ordinary cancel paths, in the same transaction as the deletion (`member-delete.ts`), since deleting the rows alone would strand other people:

- **A class seat**, before the class starts. The freed seat is offered to the waitlist as after any cancel, and whoever is promoted is debited and emailed.
- **A private session** they asked for, or hold a paid seat on, before it starts. It is cancelled whole, as staff cancel one: the coach and room are free, a 2-on-1's other member gets back what they paid and is emailed, and the coach is told without the member's name. A session they only joined as the partner on someone else's request goes on; the requester can still cancel it.

Nothing is emailed to the member being deleted. What has started, or was held, is not cancelled: its instructor is owed for it (PAYR-19).

## Across studios

Each studio has its own sign-in account for a member, beside its own `clients` row (ADR 0006). A studio deletes **its** record of the member, and its sign-in account for them, and nothing at another studio. No cross-studio question is asked: the member's account at another studio is a different row, which this studio's context cannot see.

## What records the deletion

An `auth_events` row, kind `member_deleted`, filed under `staff` at this studio: the acting staff member as actor, **no subject**, their address and user agent. The `audit_log` row for the request records the route pattern (`/clients/:id/permanently`), not the member's id. The act is on record; who it was about is not.

## Not covered

- **Backups.** A deleted member remains in database backups until those backups age out.
- **The payment provider and the mail provider** keep their own records under their own retention; deletion here does not reach them.
- **Other studios' sign-in logs.** A failed sign-in at another studio is that studio's record.
- **A deleted studio's archived audit trail.** Once a studio is deleted its trail sits in the platform's `audit_log_archive` as it stood, and there is no studio left to ask for an erasure; one would be handled by hand.
