import test from "node:test";
import assert from "node:assert/strict";
import { commit, conflicted, failed, leftTyping, parseAmount, payPrefix, RESTING, saved, shownAmount, typeInto, unsaved } from "./pay-box";

test("PAYR-28 malformed pay is refused in place and never read as an amount or as cleared", () => {
  for (const text of ["8-0", "1e", "1e3", "80.", "80.555", "1,2", "12,34", "--5", "eighty", "80 90", "S$", "NaN", "Infinity"]) {
    const parsed = parseAmount(text, { negative: true });
    assert.equal(parsed.ok, false, text);
    const left = commit(typeInto(text), 40);
    assert.equal(left.save, undefined, `${text} saves nothing`);
    assert.equal(left.box.status, "invalid");
    assert.equal(shownAmount(left.box, 40), text, "what was typed stays, to be put right");
    assert.ok(left.box.problem);
    assert.ok(unsaved(left.box));
  }
});

test("PAYR-28 an amount is read as people write it, and only a truly empty box clears the pay", () => {
  const amounts: [string, number | null][] = [
    ["80", 80],
    [" 80.5 ", 80.5],
    ["0", 0],
    ["1,200.50", 1200.5],
    ["1200", 1200],
    ["S$80", 80],
    ["$80", 80],
    ["", null],
    ["   ", null],
  ];
  for (const [text, amount] of amounts) assert.deepEqual(parseAmount(text), { ok: true, amount }, text);
  assert.deepEqual(commit(typeInto(""), 40).save, { amount: null });
  assert.equal(commit(typeInto(""), null).save, undefined, "already without one");
});

test("PAYR-28 only a manual entry goes below zero, and it cannot be cleared", () => {
  assert.equal(parseAmount("-12.35").ok, false);
  assert.deepEqual(parseAmount("-12.35", { negative: true }), { ok: true, amount: -12.35 });
  assert.deepEqual(commit(typeInto("-5"), 10, { manual: true }).save, { amount: -5 });
  const cleared = commit(typeInto(""), 10, { manual: true });
  assert.equal(cleared.save, undefined);
  assert.equal(cleared.box.status, "invalid");
  assert.equal(parseAmount("100000000").ok, false, "past what the money column holds");
});

test("PAYR-29 leaving a box saves only a change, once, and one already saving starts no second save", () => {
  assert.deepEqual(commit(RESTING, 40), { box: RESTING });
  assert.deepEqual(commit(typeInto("40.00"), 40), { box: RESTING }, "the same amount");
  const first = commit(typeInto("60"), 40);
  assert.deepEqual(first.save, { amount: 60 });
  assert.equal(first.box.status, "saving");
  assert.equal(commit(first.box, 40).save, undefined);
  assert.equal(commit(first.box, 40, { again: true }).save, undefined);
});

test("PAYR-29 a save that did not land keeps the typing, says so, and is tried again only when asked", () => {
  for (const box of [failed("60", "Network error"), conflicted("60")]) {
    assert.ok(unsaved(box));
    assert.equal(shownAmount(box, 40), "60");
    assert.equal(commit(box, 40).save, undefined, "focus passing through it is not asking");
    assert.deepEqual(commit(box, 40, { again: true }).save, { amount: 60 });
  }
});

test("PAYR-38 a box taken away with its row keeps what was typed and not stored, and half an amount is not one to save", () => {
  const left = leftTyping(typeInto("9"), 40);
  assert.deepEqual([left?.text, left?.status], ["9", "failed"]);
  assert.ok(unsaved(left!));
  assert.equal(leftTyping(typeInto("8o"), 40)?.status, "invalid");
  assert.equal(leftTyping(typeInto(""), 40)?.text, "", "cleared is typed too");
  // Nothing is lost of these, or it was said already.
  for (const box of [RESTING, typeInto("40"), { text: "60", status: "saving" as const }, failed("60", "Network error"), conflicted("60"), saved(40)]) {
    assert.equal(leftTyping(box, 40), null, box.status);
  }
});

test("FIN-143 pay reads as money going out, and a deduction never as more of it", () => {
  assert.equal(payPrefix(shownAmount(RESTING, 80)), "−S$");
  assert.equal(payPrefix(shownAmount(RESTING, null)), "−S$");
  assert.equal(payPrefix(shownAmount(RESTING, -40)), "Pay S$");
});

test("PAYR-29 a saved box shows what is stored and knows the amount it replaced", () => {
  const box = saved(40);
  assert.equal(shownAmount(box, 60), "60.00");
  assert.equal(shownAmount(box, 60.5), "60.50");
  assert.equal(box.before, 40);
  assert.equal(shownAmount(saved(null), null), "");
  assert.equal(unsaved(box), false);
});
