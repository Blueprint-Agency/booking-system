import { test } from "node:test";
import assert from "node:assert/strict";
import { bookingBanNotice, bookingBanRefusal, runningBan } from "./booking-ban.ts";
import { checkoutErrorMessage } from "./checkout-messages.ts";
import { formatClassTime, formatExpiryDate } from "./studio-time.ts";

const UNTIL = "2026-10-08T07:45:00.000Z";

test("CUS-43 the notice and every refusal say when bookings open again, on the studio's clock", () => {
  for (const zone of ["Asia/Singapore", "America/New_York"]) {
    const when = `${formatExpiryDate(zone, UNTIL)}, ${formatClassTime(zone, UNTIL)}`;
    assert.ok(when.includes("2026"), "a ban can last a year, so the date names one");
    const refused = { error: "booking_banned", banned_until: UNTIL };
    assert.ok(bookingBanNotice(UNTIL, zone).includes(when));
    assert.ok(bookingBanRefusal(refused, zone).includes(when));
    assert.equal(checkoutErrorMessage(refused, "fallback", zone), bookingBanRefusal(refused, zone));
  }
  assert.notEqual(bookingBanNotice(UNTIL, "Asia/Singapore"), bookingBanNotice(UNTIL, "America/New_York"));
});

test("CUS-43 a refusal that carries no date still reads as a sentence", () => {
  assert.equal(
    bookingBanRefusal({ error: "booking_banned" }, "Asia/Singapore"),
    "The studio has paused your bookings. Contact the studio if you have a question about this.",
  );
});

test("CUS-43 the notice goes once the ban is over, and never shows without one", () => {
  const end = Date.parse(UNTIL);
  assert.equal(runningBan(UNTIL, end - 1), UNTIL);
  assert.equal(runningBan(UNTIL, end), null);
  assert.equal(runningBan(null, end), null);
  assert.equal(runningBan(undefined, end), null);
});
