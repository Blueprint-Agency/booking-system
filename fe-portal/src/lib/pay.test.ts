import test from "node:test";
import assert from "node:assert/strict";
import { payOrNull, payProblem, rosterEdit } from "./pay";

test("SCH-06 a blank pay field is sent as Unpriced (null), never S$0", () => {
  assert.equal(payOrNull(""), null);
  assert.equal(payOrNull("   "), null);
});

test("PAYR-32 a private session's and a workshop's save sends only the pay edited there, so pay set in Finance meanwhile stands", () => {
  const stored = {
    mainInstructorId: "lead",
    mainPay: "80",
    supporting: [
      { instructorId: "a", pay: "20" },
      { instructorId: "b", pay: "" },
    ],
  };
  assert.deepEqual(rosterEdit(stored, stored), {}, "nothing edited, nothing sent");
  assert.deepEqual(rosterEdit({ ...stored, mainPay: "90" }, stored), { mainPay: 90 });
  assert.deepEqual(rosterEdit({ ...stored, mainPay: "" }, stored), { mainPay: null });
  // One of two repriced: the list goes, and the other's pay is left out of it.
  assert.deepEqual(rosterEdit({ ...stored, supporting: [stored.supporting[0]!, { instructorId: "b", pay: "15" }] }, stored), {
    supporting: [{ instructor_id: "a" }, { instructor_id: "b", pay_sgd: 15 }],
  });
  // One added without pay is Unpriced, not left out.
  assert.deepEqual(rosterEdit({ ...stored, supporting: [...stored.supporting, { instructorId: "c", pay: "" }] }, stored).supporting?.[2], {
    instructor_id: "c",
    pay_sgd: null,
  });
  // Someone else leading: the amount beside them is theirs and goes too.
  assert.deepEqual(rosterEdit({ ...stored, mainInstructorId: "new" }, stored), { main: "new", mainPay: 80 });
});

test("PAYR-33 text that is not an amount stops a scheduling form's save, and is never sent as cleared pay", () => {
  for (const slip of ["8-0", "1e", "eighty", "80.505", "1,20"]) {
    assert.match(payProblem([slip])!, /amount like 80 or 80\.50/, slip);
    assert.throws(() => payOrNull(slip), slip);
    const stored = { mainInstructorId: "lead", mainPay: "80", supporting: [{ instructorId: "a", pay: "20" }] };
    assert.throws(() => rosterEdit({ ...stored, mainPay: slip }, stored), slip);
    assert.throws(() => rosterEdit({ ...stored, supporting: [{ instructorId: "a", pay: slip }] }, stored), slip);
  }
  assert.equal(payProblem(["-5"]), "Instructor pay can't be negative.");
  assert.match(payProblem(["100000000"])!, /too large/);
  // One bad amount among several, and none at all.
  assert.ok(payProblem(["80", "", "8-0"]));
  assert.equal(payProblem(["80", "", " ", "0", "1,200.50", "S$80"]), null);
  assert.equal(payOrNull("1,200.50"), 1200.5);
});

test("SCH-06 a typed 0 is a price, and any other figure is sent as typed", () => {
  assert.equal(payOrNull("0"), 0);
  assert.equal(payOrNull(" 200 "), 200);
  assert.equal(payOrNull("45.50"), 45.5);
});
