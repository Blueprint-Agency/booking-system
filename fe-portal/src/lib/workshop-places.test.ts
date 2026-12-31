import test from "node:test";
import assert from "node:assert/strict";
import { refundActionLabel } from "./refund-copy";
import { bookingParam, ticketHref, workshopPlaceKey } from "./workshop-places";

test("RFD-85 a workshop place paid for before the studio came to the platform is linked to by its booking and marked as refunded; one sold here keeps its purchase link", () => {
  const imported = { client_id: "c1", purchase_id: null, booking_id: "b1" };
  const href = ticketHref(imported);
  assert.equal(href, "/admin/customers/c1?booking=b1");
  assert.equal(bookingParam(new URL(href, "https://portal.test").search), workshopPlaceKey(imported));
  assert.equal(refundActionLabel({ paid_elsewhere: true }), "Mark as refunded…");

  const sold = { client_id: "c1", purchase_id: "p1", booking_id: "b2" };
  assert.equal(ticketHref({ client_id: "c1", purchase_id: "p1" }), "/admin/customers/c1?purchase=p1");
  assert.equal(workshopPlaceKey(sold), "p1");
  assert.equal(bookingParam("?purchase=p1"), null);
  assert.equal(refundActionLabel({ paid_elsewhere: false }), "Refund purchase…");
  assert.equal(refundActionLabel({}), "Refund purchase…", "a server not yet redeployed");
});
