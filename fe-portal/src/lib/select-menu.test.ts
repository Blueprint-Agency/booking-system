import test from "node:test";
import assert from "node:assert/strict";
import {
  firstActive,
  jumpTarget,
  matchingOptions,
  moveActive,
  optionSections,
  placeList,
  type SelectMenuOption,
} from "./select-menu";

const list: SelectMenuOption[] = [
  { value: "a", label: "Ten classes", detail: "Valid 3 months", group: "Class packages", trailing: "S$200.00" },
  { value: "b", label: "Twenty classes", group: "Class packages", disabled: true },
  { value: "c", label: "Trial", group: "Class packages" },
  { value: "d", label: "Private ten", detail: "Café studio", group: "Private training" },
];
const all = [0, 1, 2, 3];

test("ADM-19 a search finds options by every word typed, in the label or the detail, whatever the case, accents or joins", () => {
  assert.deepEqual(matchingOptions(list, ""), all);
  assert.deepEqual(matchingOptions(list, "  "), all);
  assert.deepEqual(matchingOptions(list, "TEN"), [0, 3]);
  assert.deepEqual(matchingOptions(list, "months ten"), [0]);
  assert.deepEqual(matchingOptions(list, "cafe"), [3]);
  assert.deepEqual(matchingOptions(list, "zzz"), []);
  assert.deepEqual(matchingOptions([{ value: "z", label: "Asia/Kuala_Lumpur" }], "kuala lum"), [0]);
});

test("ADM-19 options keep their order under their group headings, and a group with no match has no heading", () => {
  assert.deepEqual(optionSections(list, all), [
    { group: "Class packages", indexes: [0, 1, 2] },
    { group: "Private training", indexes: [3] },
  ]);
  assert.deepEqual(optionSections(list, [3]), [{ group: "Private training", indexes: [3] }]);
  assert.deepEqual(optionSections([{ value: "", label: "All" }, ...list], [0, 1]), [
    { group: null, indexes: [0] },
    { group: "Class packages", indexes: [1] },
  ]);
});

test("ADM-19 the keyboard skips disabled options and stops at the ends", () => {
  assert.equal(moveActive(list, all, 0, "next"), 2);
  assert.equal(moveActive(list, all, 2, "previous"), 0);
  assert.equal(moveActive(list, all, 0, "previous"), 0);
  assert.equal(moveActive(list, all, 3, "next"), 3);
  assert.equal(moveActive(list, all, 0, "last"), 3);
  assert.equal(moveActive(list, all, 3, "first"), 0);
  assert.equal(moveActive(list, all, 0, "pageDown"), 3);
  assert.equal(moveActive(list, all, -1, "next"), 0);
  assert.equal(moveActive(list, all, -1, "previous"), 3);
  assert.equal(moveActive(list, [1], -1, "first"), -1);
  assert.equal(moveActive(list, [], 0, "next"), -1);
});

test("ADM-19 a list opens on the chosen option, or the first that can be chosen", () => {
  assert.equal(firstActive(list, all, 2), 2);
  assert.equal(firstActive(list, all, -1), 0);
  assert.equal(firstActive(list, all, 1), 0);
  assert.equal(firstActive(list, [3], 0), 3);
});

test("ADM-19 typing jumps: one letter again and again goes through its options, more letters narrow down", () => {
  assert.equal(jumpTarget(list, -1, "t"), 0);
  assert.equal(jumpTarget(list, 0, "t"), 2);
  assert.equal(jumpTarget(list, 2, "tt"), 0);
  assert.equal(jumpTarget(list, 0, "te"), 0);
  assert.equal(jumpTarget(list, 0, "tr"), 2);
  assert.equal(jumpTarget(list, 0, "tw"), -1);
  assert.equal(jumpTarget(list, 0, "private t"), 3);
  assert.equal(jumpTarget([], -1, "t"), -1);
});

const screen = { top: 0, left: 0, width: 1280, height: 800 };
const trigger = { top: 100, left: 200, width: 300, height: 40 };

test("ADM-19 a list sits under its trigger, at least as wide, and over it near the foot of the screen", () => {
  assert.deepEqual(placeList(trigger, { width: 250, height: 300 }, screen), {
    top: 144, left: 200, width: 300, maxHeight: 300, upward: false,
  });
  assert.deepEqual(placeList({ ...trigger, top: 700 }, { width: 250, height: 300 }, screen), {
    top: 396, left: 200, width: 300, maxHeight: 300, upward: true,
  });
  // Shortened by a search, it stays on the side it opened on, against the trigger.
  assert.equal(placeList({ ...trigger, top: 700 }, { width: 250, height: 50 }, screen, true).top, 646);
});

test("ADM-19 a list never goes past the edge of the screen", () => {
  const right = placeList({ ...trigger, left: 1200, width: 60 }, { width: 320, height: 300 }, screen);
  assert.equal(right.left + right.width, 1272);
  const phone = { top: 0, left: 0, width: 390, height: 800 };
  assert.equal(placeList({ ...trigger, left: 20 }, { width: 900, height: 300 }, phone).width, 374);
  const tall = placeList({ ...trigger, top: 400 }, { width: 250, height: 900 }, screen);
  assert.equal(tall.upward, true);
  assert.equal(tall.top, 8);
  assert.equal(tall.maxHeight, 388);
});

test("ADM-19 with the keyboard up, a list whose trigger has no room beside it stays whole in what can still be seen", () => {
  const seen = { top: 0, left: 0, width: 390, height: 300 };
  const at = placeList({ top: 150, left: 20, width: 350, height: 44 }, { width: 350, height: 260 }, seen);
  assert.ok(at.top >= 8 && at.top + at.maxHeight <= 292);
  assert.equal(at.maxHeight, 260);
  const covered = placeList({ top: 600, left: 20, width: 350, height: 44 }, { width: 350, height: 260 }, seen, false);
  assert.ok(covered.top + covered.maxHeight <= 292);
});
