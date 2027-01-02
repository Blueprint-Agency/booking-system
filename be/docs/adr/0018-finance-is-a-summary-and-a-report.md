# Finance is a Summary and a Report

**Status**: accepted (2027-01-02, studio owner). Supersedes the layout in `0017-finance-has-three-tabs.md`.
What a Money Event is, that the money is read once, and the rules of the pay box stand as 0002, 0003
and 0017 left them.

## Context

0017's three tabs answered three jobs, and the owner could not read them. Summary led with Net, a
word and a figure nobody had asked for, and never said what was taken, spent or kept, or how much of
it came through Stripe. Instructor pay stood in an order that was explained nowhere. Most rows of
Transactions were classes taught, so a sale had to be looked for among them, under headings that
named half the columns. The period, the Entity, Export and Add pay entry stood in one row as equals.

## Decision

- **Summary is a profit statement.** Revenue, Expenses and Profit, then Revenue by what was sold and
  by how it was paid, Expenses by instructor and Stripe's fees, and Revenue less Expenses. Each list
  adds up to the figure over it, and each line opens the rows it adds up.
- **Report is the one list**: every sale, refund and session's pay, newest first, with real headings
  that sort. Pay is typed in its row, and the sessions with none are called out over the list. The
  month-end question, what each person is paid, is a line of Summary that opens Report on them.
- **The same four words on both**: Revenue, Instructor pay, Stripe fees and Profit are one set of
  figures from one function (`moneyFlow`). Profit is the whole studio's, so a narrowed list has none.
- **Profit is the word staff read**, though the platform knows only two costs. The page says beside it
  that rent, salaries and other costs are not in it. `net_sgd` stays what it was: Revenue less
  Instructor Pay, before Stripe's fees.
- **The backend orders the rows.** The list and the export send the same order, so the file is what
  was on screen. Sorting in the browser would have meant a second comparison to keep the same.
- **Staff** is the one column for who did it (called Conducted by until January 2027): a sale's customer or staff member, and on pay the
  instructor. The code, the API and the database go on saying `processed_by`.
- **The payment filter asks where the customer paid**, in the app or outside it, not who held the
  money: staff know the first, and Stripe is the accountant's word, kept on Summary and in the export.
  PayNow in the app is the studio's own money and still paid in the app.
- **No filter offers what was filed nowhere.** Rows with no Entity or no Location count under all of
  them and say so on the row and in the export, and are no choice of their own (January 2027). The API
  still takes both.
- **What is about people leaves Finance.** Members and class attendance were the overview's, and
  nothing else read them.

## Costs

- Going down one instructor's sessions, and then the next one's, is a trip back to Summary.
- A sort reads the period again.
- An amount in the list has no sign saying it is going out. Its Type does, and the export's is below zero.
