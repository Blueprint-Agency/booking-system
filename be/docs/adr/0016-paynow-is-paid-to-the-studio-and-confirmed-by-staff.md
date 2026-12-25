# PayNow is paid to the studio, and staff confirm it

**Status**: accepted (2026-12-21). Builds a smaller version of `docs/md/spec-paynow-direct.md`: the
studio uploads its own QR picture, in place of a QR made for each sale.

## Context

Members could pay by PayNow on Stripe's page, and the studio paid Stripe a fee on each one. A studio
can take PayNow straight into its own bank account for nothing, but then no provider tells us that
the money arrived.

## Decision

- **Stripe takes cards only.** Every Checkout session asks for `card` and nothing else, whatever the
  studio's Stripe dashboard has switched on.
- **PayNow is the studio's own QR.** Its admin uploads the picture, sets the WhatsApp number and
  message, and switches it on (`tenant_paynow_settings`). No studio's QR or number is in the code. It
  needs no Payment Account, so a studio without one can still sell.
- **What the member says grants nothing.** "I've made the payment" moves the PayNow Payment to
  `submitted` and puts it in front of staff. The Purchase stays open. The member can cancel it until
  staff decide, before or after saying they paid, and staff can still confirm a cancelled one they
  were told of if the money is there. Cancelling gives its Promo Code back, so it is confirmed only
  while the member has the code on no other sale.
- **An admin confirms, and that is the payment.** Confirming runs the steps a paid card checkout runs
  (`deliver` in `services/billing/webhook-handler.ts`), on the terms frozen at checkout. It writes a
  `stripe_payments` row with `provider = 'paynow'`, so the Balance, the Receipt, Finance and Refunds
  read one ledger.
- **A refused grant records nothing.** A card payment that cannot be granted is sent back
  automatically. This one cannot be, so the admin is told why and what to do.
- **A confirmation made by mistake is undone, not erased** (`services/paynow/undo.ts`). Its sale is
  closed as a refunded one is, because the member was emailed its Receipt and Receipt numbers have no
  gaps, and the PayNow Payment moves to a new open Purchase to be decided again. Finance therefore
  shows the sale and its refund, which come to nothing. Refused once the member has used what it
  granted: that is a Refund, whose dialog says which bookings it cancels.
- **A Refund is recorded, not made.** The studio sends the money back from its bank. The Refund runs
  the usual unwind at once, since no `charge.refunded` will arrive.

## Consequences

- `stripe_payments` now holds payments Stripe never saw. Code that asks Stripe about a payment must
  check `provider` first. Renaming the table is a migration over several deploys, and was not worth
  it here.
- The QR carries no amount and no reference. The member types the amount, and staff match the payment
  by amount, name and time. The spec's per-sale QR fixes both, and can replace the picture without
  changing the rest.
- A workshop place is not held while a payment waits. Capacity is checked again at confirmation.
- Only admins confirm. Letting instructors do it would be a new permission (ADR 0012).
- Checkouts opened on Stripe before this shipped can still be paid by PayNow there, so the webhook
  still handles `checkout.session.async_payment_succeeded`.
