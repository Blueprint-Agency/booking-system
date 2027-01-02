import test from "node:test";
import assert from "node:assert/strict";
import { asStored, broughtBack, commit, conflicted, failed, leftTyping, parseAmount, payPrefix, RESTING, saved, seenBy, shownAmount, typeInto, undo, undone, unsaved } from "./pay-box";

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
    assert.deepEqual(commit(box, 40, { button: true }).save, { amount: 60 });
  }
  assert.deepEqual(commit(failed("60", "Network error"), 40, { again: true }).save, { amount: 60 }, "Enter asks again");
});

test("PAYR-40 Enter passes a conflict by: Save mine settles it, or editing the amount", () => {
  const box = conflicted("60", 70);
  assert.deepEqual(commit(box, 70, { again: true }), { box });
  const mine = commit(box, 70, { button: true });
  assert.deepEqual([mine.save, seenBy(mine.box, 70)], [{ amount: 60 }, 70]);
  const edited = commit(typeInto("65", seenBy(box, 70)), 70, { again: true });
  assert.deepEqual([edited.save, seenBy(edited.box, 70)], [{ amount: 65 }, 70]);
});

test("PAYR-41 Undo puts back the amount before in place of the one that was saved, and not of anybody else's", () => {
  const box = saved(40, 45);
  for (const stored of [45, 70]) {
    const { box: undoing, save } = undo(box, stored);
    assert.deepEqual([save, undoing.text, undoing.status], [{ amount: 40 }, "40.00", "saving"]);
    assert.equal(seenBy(undoing, stored), 45);
  }
  const cleared = undo(saved(40, null), 70);
  assert.deepEqual([cleared.save, seenBy(cleared.box, 70)], [{ amount: 40 }, null]);
  assert.deepEqual(undo(saved(null, 45), 45).save, { amount: null });
});

test("PAYR-41 a box says Saved only while its own amount is the one stored", () => {
  const box = saved(40, 45);
  assert.equal(asStored(box, 45), box);
  assert.equal(asStored(box, 70), RESTING);
  assert.equal(asStored(box, null), RESTING);
  for (const other of [RESTING, typeInto("60", 45), conflicted("60", 70), failed("60", "Network error", 45), undone]) {
    assert.equal(asStored(other, 70), other);
  }
});

test("PAYR-40 a conflict is over once the other admin has stored the very amount typed", () => {
  const box = conflicted("60", 70);
  assert.equal(asStored(box, 60), RESTING);
  assert.equal(asStored({ ...conflicted("S$1,200", 70), kept: true }, 1200), RESTING);
  assert.equal(asStored(conflicted("", 70), null), RESTING, "cleared by both");
  assert.equal(asStored(box, 80), box);
  const slip = conflicted("6o", 70);
  assert.equal(asStored(slip, null), slip, "what is no amount is nobody's");
  assert.equal(asStored(conflicted("-20", 70), -20, { manual: true }), RESTING);
});

test("PAYR-41 a box says Change undone only while the amount it put back is the one stored", () => {
  const box = { ...undone, after: 40 };
  assert.equal(asStored(box, 40), box);
  assert.equal(asStored(box, 70), RESTING);
  assert.equal(asStored({ ...undone, after: null }, 70), RESTING);
});

test("PAYR-41 Undo pressed again before the box is drawn anew does nothing", () => {
  const { box: undoing } = undo(saved(40, 45), 45);
  for (const box of [undoing, RESTING, typeInto("60", 45), conflicted("60", 70), failed("60", "Network error", 45), undone]) {
    assert.deepEqual(undo(box, 45), { box }, box.status);
  }
});

test("PAYR-38 a box taken away with its row keeps what was typed and not stored, and half an amount is not one to save", () => {
  const left = leftTyping(typeInto("9"), 40);
  assert.deepEqual([left?.text, left?.status], ["9", "failed"]);
  assert.ok(unsaved(left!));
  assert.equal(leftTyping(typeInto("8o"), 40)?.status, "invalid");
  assert.equal(leftTyping(typeInto(""), 40)?.text, "", "cleared is typed too");
  // Nothing is lost of these, or it was said already.
  for (const box of [RESTING, typeInto("40"), { text: "60", status: "saving" as const }, failed("60", "Network error"), conflicted("60"), saved(40, 45)]) {
    assert.equal(leftTyping(box, 40), null, box.status);
  }
});

test("PAYR-39 typing is an answer to the amount stored when it began, whatever is stored by the time it is saved", () => {
  let box = typeInto("9", seenBy(RESTING, 40));
  // Somebody else's 50 arrives under it, and the typing goes on.
  box = typeInto("95", seenBy(box, 50));
  const { box: saving, save } = commit(box, 50);
  assert.deepEqual([save?.amount, seenBy(saving, 50)], [95, 40]);
  // The same of one that failed, a slip corrected, and nothing at all seen there.
  assert.equal(seenBy(commit(failed("95", "Network error", 40), 50, { again: true }).box, 50), 40);
  const slip = commit(typeInto("9o", 40), 50).box;
  assert.equal(seenBy(typeInto("90", seenBy(slip, 50)), 50), 40);
  assert.equal(seenBy(typeInto("90", null), 50), null);
  // A conflict has shown theirs, so Save mine is an answer to that.
  assert.equal(seenBy(commit(conflicted("95", 50), 50, { button: true }).box, 50), 50);
  assert.equal(seenBy(commit(conflicted("95", 50), 55, { button: true }).box, 55), 50, "and not to one shown to nobody");
});

test("PAYR-39 kept text comes back as it was left, or as a conflict where the amount has changed, and no Enter saves it", () => {
  const left = leftTyping(typeInto("9", 40), 40)!;
  const same = broughtBack(left, 40);
  assert.deepEqual([same.text, same.status], ["9", "failed"]);
  const changed = broughtBack(left, 50);
  assert.deepEqual([changed.text, changed.status], ["9", "conflict"]);
  const invalid = broughtBack(leftTyping(typeInto("8o", 40), 40)!, 50);
  assert.deepEqual([invalid.text, invalid.status], ["8o", "conflict"]);
  for (const box of [same, changed, invalid]) {
    const entered = commit(box, 50, { again: true });
    assert.deepEqual(entered, { box }, `${box.status}: passed by`);
    assert.deepEqual(commit(typeInto("95", seenBy(box, 50)), 50).save, { amount: 95 }, `${box.status}: edited`);
  }
  const again = commit(same, 50, { button: true });
  assert.deepEqual([again.save, seenBy(again.box, 50)], [{ amount: 9 }, 40], "Try again still asks against what was seen");
  assert.deepEqual(broughtBack(leftTyping(typeInto("50", 40), 40)!, 50), RESTING, "theirs is the same amount");
  // One that was asked for and failed is asked for again by Enter, as it always was.
  assert.deepEqual(commit(broughtBack(failed("60", "Network error", 40), 40), 40, { again: true }).save, { amount: 60 });
  assert.equal(broughtBack(failed("60", "Network error", 40), 50).status, "conflict");
  assert.equal(broughtBack(RESTING, 50), RESTING);
});

test("FIN-143 pay reads as money going out, and a deduction never as more of it", () => {
  assert.equal(payPrefix(shownAmount(RESTING, 80)), "−S$");
  assert.equal(payPrefix(shownAmount(RESTING, null)), "−S$");
  assert.equal(payPrefix(shownAmount(RESTING, -40)), "Pay S$");
});

test("PAYR-29 a saved box shows what is stored and knows the amount it replaced", () => {
  const box = saved(40, 60);
  assert.equal(shownAmount(box, 60), "60.00");
  assert.equal(shownAmount(box, 60.5), "60.50");
  assert.equal(box.before, 40);
  assert.equal(shownAmount(saved(null, null), null), "");
  assert.equal(unsaved(box), false);
});
