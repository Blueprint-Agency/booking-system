/**
 * What the portal's Refund screens say, kept pure so every sentence is
 * testable and the three places a Refund is issued from say the same thing.
 *
 * Nothing here decides a rule. The backend says whether a Refund is on its way,
 * how much goes back, whether the Add-On goes with it, how many bookings it
 * cancels and which Promo Code it frees; this only puts those facts into words.
 *
 * "Stripe", not "the provider": it is the name on the studio's dashboard and on
 * the statement, and the word staff will search their inbox for.
 */
import { refusalCode } from "./access-refusal";
import { REFUND_REFUSALS as WHERE_THE_MONEY_IS } from "./refund-refusals";

export const ALREADY_REFUNDED = "This purchase has already been refunded.";

/**
 * The backend's refusals of a Refund, in words an admin can act on — the ones
 * about the purchase here, and the ones about which Stripe account holds the
 * money from `refund-refusals`.
 */
const REFUND_REFUSALS: Record<string, string> = {
  ...WHERE_THE_MONEY_IS,
  already_refunded: ALREADY_REFUNDED,
  client_package_not_found: "This package is no longer on the customer's account, so there's nothing to refund.",
  workshop_booking_not_found: "This workshop booking is no longer on the customer's account, so there's nothing to refund.",
  purchase_not_found: "This purchase is no longer on the customer's account, so there's nothing to refund.",
  purchase_not_refundable: "Nothing was paid online for this, so there's nothing to refund.",
  purchase_not_open:
    "This purchase has been paid in full, so refund it from the package or booking it bought instead.",
  refund_processing:
    "A refund for this purchase is already on its way. It lands once Stripe confirms — there is no need to issue it again.",
  package_payment_disputed:
    "The customer's bank is disputing this payment, so Stripe won't refund it. Answer the dispute in Stripe. If the bank takes the money back, this ends by itself.",
  // The member has a payment page open on it, or has just paid on one that has
  // not reached the studio yet (RFD-22): the Refund waits so it can return it too.
  checkout_session_busy:
    "The member is paying towards this purchase right now. Wait a minute for their payment to land, then try again.",
};

/**
 * Why a Refund did not go through. A refusal the backend named gets its own
 * sentence; anything else (Stripe declined, the network dropped) gets one that
 * says where to look — and never a status code, which tells staff nothing.
 */
export function refundFailureMessage(body: unknown): string {
  const code = refusalCode(body);
  return (
    (code && REFUND_REFUSALS[code]) ||
    "The refund didn't go through. Check the payment in Stripe, then try again."
  );
}

/**
 * A Refund over several payments where Stripe took some and refused the next.
 * The admin has to hear that some money moved, or they will issue it again
 * from the Stripe dashboard and return it twice. "Accepted", not "returned":
 * the money is back only when Stripe confirms.
 */
function incompleteRefundMessage(requestedCount: number, paymentCount: number): string {
  return (
    `Some of this refund may have gone through. Stripe accepted ${requestedCount} of ` +
    `${paymentCount} payments and refused the next. Check Stripe before you try again.`
  );
}

/** Where a Refund has got between the button and Stripe's confirmation — the backend decides. */
export type RefundProgress = "none" | "processing" | "incomplete";

/** What the Refund button's reply says about the provider calls it made. */
export interface RefundReply {
  complete: boolean;
  requested_count: number;
  covered_payment_count: number;
  /** The studio took the money itself, so it gives it back itself, and the Refund is already recorded. */
  by_hand?: boolean;
}

/** The toast after a Refund button's reply: a warning when Stripe stopped part-way. */
export function refundReplyToast(
  kind: RefundKind,
  reply: RefundReply,
  lead?: string,
): { tone: "success" | "warning"; message: string } {
  if (!reply.complete) {
    return {
      tone: "warning",
      message: incompleteRefundMessage(reply.requested_count, reply.covered_payment_count),
    };
  }
  if (reply.by_hand) return { tone: "success", message: REFUND_RECORDED_BY_HAND };
  // A gift: no payment to return, so the backend has already finished.
  if (reply.covered_payment_count === 0) {
    return { tone: "success", message: kind === "package" ? GIFT_TAKEN_BACK : WORKSHOP_GIFT_TAKEN_BACK };
  }
  const issued = refundIssuedMessage(kind);
  return { tone: "success", message: lead ? `${lead}. ${issued}` : issued };
}

/** The toast after refunding money the studio took itself: nothing is left to wait for but giving it back. */
export const REFUND_RECORDED_BY_HAND =
  "Refund recorded. Give the money back now if you haven't already.";

export const GIFT_TAKEN_BACK = "Gift taken back. The package has ended and its Receipt is marked refunded.";

/** For a gift with no package behind it: a workshop place or Merch. */
export const WORKSHOP_GIFT_TAKEN_BACK = "Gift taken back. Its Receipt is marked refunded.";

/** A gift staff added: the only package, workshop place or Merch that can be taken back with nothing to return. */
export const isGiftRefund = (f: RefundFacts): boolean =>
  (f.kind === "package" || f.kind === "workshop" || (f.kind === "sale" && f.sold === "merch")) &&
  Number(f.amountSgd) === 0;

/** The button's words. A sale from before the studio came to the platform was never held here, so all this does is mark it. */
export const refundActionLabel = (p: { paid_elsewhere?: boolean; gift?: boolean }): string =>
  p.gift ? "Take back gift…" : p.paid_elsewhere ? "Mark as refunded…" : "Refund purchase…";

/** What the dialog says before anything else: when the money moves, and who moves it. */
export function refundIntro(byHand: boolean, gift = false): string {
  if (gift) return "Nothing was paid for this, so there is no money to give back.";
  return byHand
    ? "This was paid to you directly, so you send the full amount back yourself, by PayNow, in cash or on your card machine. Refunding here records it and undoes what they bought."
    : "This is everything you still hold for it. It lands once Stripe confirms.";
}

export type RefundKind = "package" | "workshop" | "unfinished" | "sale";

/** The toast after a Refund is issued: it lands when Stripe confirms, not now. */
export function refundIssuedMessage(kind: RefundKind): string {
  switch (kind) {
    case "package":
      return "Refund issued. The package is voided once Stripe confirms.";
    case "workshop":
      return "Refund issued. The booking is cancelled once Stripe confirms.";
    case "unfinished":
      return "Refund issued. The purchase closes once Stripe confirms.";
    case "sale":
      return "Refund issued. The sale is marked refunded once Stripe confirms.";
  }
}

/** The badge a purchase or payment wears between the button and `charge.refunded`. */
export const REFUND_PROCESSING_LABEL = "Refund processing";

/**
 * The badge for a Refund in flight, or null when none is. `incomplete` is one
 * Refund of the whole that Stripe stopped part-way — not a Part Refund, which is
 * only ever made in Stripe (`paymentBadge`).
 */
export function refundProgressTag(
  progress: RefundProgress,
): { label: string; tone: "warning" | "error" } | null {
  if (progress === "processing") return { label: REFUND_PROCESSING_LABEL, tone: "warning" };
  if (progress === "incomplete") return { label: "Refund incomplete", tone: "error" };
  return null;
}

/** A payment as its badge reads it. */
export interface PaymentStanding {
  status: "pending" | "succeeded" | "refunded" | "failed";
  refund_processing: boolean;
  /** What went back in Part Refunds; absent from a server not yet redeployed. */
  part_refunded_sgd?: string | null;
  dispute?: "open" | "lost" | null;
  /** Merch staff gave free. Absent from a server not yet redeployed. */
  gift?: boolean;
  /** Taken free by the customer themselves. Absent from a server not yet redeployed. */
  free?: boolean;
}

const PAYMENT_STATUS: Record<PaymentStanding["status"], { label: string; tone: "sage" | "warning" | "error" | "neutral" }> = {
  succeeded: { label: "Paid", tone: "sage" },
  pending: { label: "Pending", tone: "warning" },
  refunded: { label: "Refunded", tone: "neutral" },
  failed: { label: "Failed", tone: "error" },
};

/**
 * The badge on one payment. It is still "succeeded" until Stripe's confirmation
 * lands, and "Paid" beside a Refund just issued reads as though it failed. A
 * payment the bank took back is "refunded" to the backend, and staff who never
 * refunded it need to know why it says so.
 */
export function paymentBadge(p: PaymentStanding): { label: string; tone: "sage" | "warning" | "error" | "neutral" } {
  // Nothing was paid, so neither "Paid" nor "Refunded": the row dates it once taken back.
  if (p.gift) return { label: "Gift", tone: "neutral" };
  if (p.free) return { label: "Free", tone: "neutral" };
  if (p.refund_processing) return { label: REFUND_PROCESSING_LABEL, tone: "warning" };
  if (p.dispute === "open") return { label: PAYMENT_DISPUTED_LABEL, tone: "warning" };
  if (p.dispute === "lost" && p.status === "refunded") return { label: "Lost to dispute", tone: "error" };
  if (p.part_refunded_sgd && p.status === "succeeded") return { label: "Part refunded", tone: "neutral" };
  return PAYMENT_STATUS[p.status];
}

/** The badge a payment, and the package it bought, wears while the member's bank wants it back. */
export const PAYMENT_DISPUTED_LABEL = "Payment disputed";

/**
 * A purchase settled in more than one payment gets one refund per payment on
 * the statement. It may well have been one card used twice, so the count is of
 * payments, never of cards.
 */
export function splitPaymentLines(paymentCount: number): [string, string] {
  return [
    `This was paid in ${paymentCount} payments, so ${paymentCount} refunds will show on the statement.`,
    "One refund here returns every payment, each to wherever it was paid from.",
  ];
}

/** What an unfinished purchase's Refund returns: less than was paid, once part of it went back in Stripe. */
export const unfinishedRefundSgd = (p: {
  paid_sgd: string;
  /** Absent from a server not yet redeployed. */
  refund_amount_sgd?: string;
}): string => p.refund_amount_sgd ?? p.paid_sgd;

export type RefundFacts =
  | {
      kind: "package";
      amountSgd: string;
      /** What the plan's Cross-Location Add-On cost; null when it has none. */
      crossLocationPaidSgd: string | null;
      /** Bought with the plan (true) or separately (false); null when it has none. */
      includesAddOn: boolean | null;
      upcomingBookingCount: number;
      promoCode: string | null;
    }
  | {
      kind: "workshop";
      amountSgd: string;
      promoCode: string | null;
      /** They were checked in or marked a no-show, so the place is not cancelled. Absent from a server not yet redeployed. */
      placeKept?: boolean;
    }
  | { kind: "unfinished"; amountSgd: string; promoCode?: null }
  /** Anything else sold: Merch, a Cross-Location Add-On, a corporate package. */
  | { kind: "sale"; amountSgd: string; promoCode?: null; sold?: SaleSold };

/** What a `sale` was of, where refunding it undoes more than the sale. */
export type SaleSold = "merch" | "corporate_package" | "cross_location_add_on";

const SALE_EFFECT: Partial<Record<SaleSold, string>> = {
  corporate_package:
    "A session request that isn't scheduled yet is closed. One already on the schedule stays, so cancel it yourself.",
  cross_location_add_on:
    "Their plan covers its home studio only again, unless they paid for another Add-On on it. Bookings already made at other studios stay.",
};

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** Everything a Refund does, one line each, for the dialog to list before the admin commits. */
export function refundEffects(f: RefundFacts): string[] {
  const addOnIncluded =
    f.kind === "package" && f.crossLocationPaidSgd !== null && f.includesAddOn === true;
  const lines = isGiftRefund(f)
    ? []
    : [
        addOnIncluded
          ? `S$${f.amountSgd} goes back to the customer, including the Cross-Location Add-On (S$${f.crossLocationPaidSgd}).`
          : `S$${f.amountSgd} goes back to the customer.`,
      ];
  if (f.kind === "unfinished") {
    lines.push(
      "Nothing was ever issued on it, so there is no package to stop and no booking to cancel. The purchase is closed.",
    );
    return lines;
  }
  if (f.kind === "sale") {
    const undone = f.sold && SALE_EFFECT[f.sold];
    if (undone) lines.push(undone);
    lines.push("The sale and its Receipt are marked refunded.");
    return lines;
  }
  if (f.kind === "workshop") {
    lines.push(
      f.placeKept
        ? "Their place stays on record, because they were marked attended or a no-show."
        : "Their place on the workshop is cancelled.",
    );
  } else {
    lines.push("The package stops covering bookings.");
    lines.push(
      f.upcomingBookingCount > 0
        ? `Their ${plural(f.upcomingBookingCount, "upcoming booking", "upcoming bookings")} on it ${f.upcomingBookingCount === 1 ? "is" : "are"} cancelled.`
        : "Nothing is booked on it yet, so no bookings are cancelled.",
    );
    if (f.crossLocationPaidSgd !== null && f.includesAddOn === false) {
      lines.push(
        `The Cross-Location Add-On (S$${f.crossLocationPaidSgd}, bought separately) ends with the package and is not refunded.`,
      );
    }
  }
  if (f.promoCode) lines.push(`Promo Code ${f.promoCode} is freed, so they can use it again.`);
  return lines;
}
