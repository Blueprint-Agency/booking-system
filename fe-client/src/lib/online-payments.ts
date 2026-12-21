"use client";

import { publicApi } from "./api";
import { useCachedResource } from "./resource-cache";
import type { PaymentWays } from "./online-payments-rule";

export { NO_ONLINE_PAYMENTS, blockedByPayments } from "./online-payments-rule";

/**
 * The ways this studio takes payment: a card on Stripe, and its own PayNow QR.
 * Public, because the catalogue is: a signed-out visitor sees the same buy
 * buttons. One read shared by everything that asks, re-read quietly on each
 * page that mounts it (`resource-cache.ts`).
 *
 * `null` while loading. A failed read is thrown to the page's error state
 * (`failed-read.ts`), not drawn as an answer either way: a member would read
 * a guessed buy button, or a missing one, as the studio's own setting.
 */
export function usePaymentWays(): PaymentWays | null {
  const { data, error } = useCachedResource("public:online-payments", () =>
    publicApi
      .get<{ online_payments: boolean; paynow?: boolean }>("/public/online-payments")
      .then((res): PaymentWays => ({ card: Boolean(res.online_payments), paynow: Boolean(res.paynow) })),
  );
  return error ? null : data;
}
