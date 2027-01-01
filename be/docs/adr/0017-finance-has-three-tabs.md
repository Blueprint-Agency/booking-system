# Finance has three tabs over one period

**Status**: its layout is superseded by `0018-finance-is-a-summary-and-a-report.md` (2027-01-02). Accepted (2026-12-30). Supersedes the layout in `0003-finance-reads-as-a-general-ledger.md`
(§ The overview sits above the filters). What a Money Event is, Type and Variant, and that the money
half is never queried twice, stand as 0002 and 0003 left them.

## Context

0003 put five panels of figures above one long table. An owner reading the month had to scroll past the
payroll, and an admin paying instructors had to work in a nine-column ledger with a pay box in the last
column and sales between the rows. Three jobs shared one screen, and the one done row by row was done
worst: saving an amount read the whole page again and threw away what was being typed in the next.

## Decision

Three tabs, **Summary**, **Instructor pay** and **Transactions**, under one header that holds the period,
the Entity, Export and Add pay entry.

- **The rule from 0003 is kept, by a different means.** A headline figure must not move because of a
  filter the reader cannot see. 0003 kept the filters below the figures; now they are on another tab.
  The period and the Entity are the only controls every tab shares, and they are in the header.
- **Each line of the statement opens the rows it adds up.** That needs "one side of the money" as a
  filter, which Type cannot say: a workshop's ticket and the pay for teaching it are both Workshop. So
  `side` is a filter of the ledger, and the totals under it are the same arithmetic over fewer rows.
- **The portal still adds nothing up.** In and Out above the transactions come from the backend with the
  rows, over every filtered row and not the page.
- **Pay is edited on Instructor pay alone.** A transaction's panel sends the admin there. One place holds
  the rules of the box: a save per row, refused text left where it is, Undo, and the amount it was made
  against sent with it.
- **Counts of people leave the front.** Members and check-ins are not money. They are kept, in one block
  at the foot of Summary.

## Pay edits are recorded in the audit log, not in a table of their own

The audit log already had a row for each pay edit, with who and when but no amounts. The amounts go on
that row, and a row's history is read back from there. A `pay_changes` table would hold the same who and
when a second time and could disagree with it. Pay set or changed on a session's own form is recorded
the same way: one audit row for each instructor whose pay moved, beside the row for the edit itself. The
cost: pay written before the amounts were recorded is not in the history.

## A stale edit is refused, by value

The save sends the amount the admin was looking at, and the backend compares it with what is stored while
it holds the session's row, the lock every roster edit takes. By value and not by a version number,
because the amount is the only thing the admin saw: an edit elsewhere on the session does not make their
amount stale. A caller that sends none is not checked, so a portal from before the backend keeps working.

## Costs

- Going from a figure to one sale behind it is a tab further than it was.
- An address from before still opens the page, on Summary. The bell's Needs pay link opens Instructor pay.
