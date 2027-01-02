import test from "node:test";
import assert from "node:assert/strict";
import { joinedDay } from "./staff-joined";

// 1 March in Singapore, still 28 February in UTC.
const ACCEPTED = "2026-02-28T17:00:00.000Z";

test("STF-73 the Joined date is the one an admin set, else the day they accepted on the studio's clock, else none", () => {
  const sg = (staff: Parameters<typeof joinedDay>[1]) => joinedDay("Asia/Singapore", staff);
  assert.equal(sg({ joined_on: "2019-06-01", accepted_at: ACCEPTED }), "2019-06-01");
  assert.equal(sg({ joined_on: null, accepted_at: ACCEPTED }), "2026-03-01");
  assert.equal(joinedDay("Europe/London", { joined_on: null, accepted_at: ACCEPTED }), "2026-02-28");
  assert.equal(sg({ joined_on: "2019-06-01", accepted_at: null }), "2019-06-01");
  assert.equal(sg({ joined_on: null, accepted_at: null }), null);
  // A backend from before the field.
  assert.equal(sg({ accepted_at: ACCEPTED }), "2026-03-01");
});
