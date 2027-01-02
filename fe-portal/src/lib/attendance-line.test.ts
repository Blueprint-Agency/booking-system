import { test } from "node:test";
import assert from "node:assert/strict";
import { attendanceLine } from "./attendance-line";

test("CUS-50 attendance is one line, with no-shows and late cancels marked only when there are some", () => {
  assert.deepEqual(attendanceLine({ attended: 0, no_shows: 0, late_cancels: 0 }), {
    value: "No visits yet",
    parts: [{ text: "No no-shows or late cancels", warn: false }],
  });
  assert.deepEqual(attendanceLine({ attended: 24, no_shows: 1, late_cancels: 0 }), {
    value: "24 attended",
    parts: [
      { text: "1 no-show", warn: true },
      { text: "0 late cancels", warn: false },
    ],
  });
});
