import { test } from "node:test";
import assert from "node:assert/strict";
import {
  firstActive,
  jumpTarget,
  matchingOptions,
  moveActive,
  optionSections,
  placeList,
  type SelectOption,
} from "./select-list.ts";

const list: SelectOption[] = [
  { value: "a", label: "Austria", group: "Europe", trailing: "+43" },
  { value: "b", label: "Belgium", group: "Europe", disabled: true },
  { value: "c", label: "Åland Islands", group: "Europe" },
  { value: "d", label: "Argentina", detail: "South America", group: "Elsewhere" },
];
const all = [0, 1, 2, 3];

test("ACC-70 a search finds options by every word typed, in the label or the detail, whatever the case or accents", () => {
  assert.deepEqual(matchingOptions(list, " "), all);
  assert.deepEqual(matchingOptions(list, "A"), [0, 2, 3]);
  assert.deepEqual(matchingOptions(list, "aland"), [2]);
  assert.deepEqual(matchingOptions(list, "america arg"), [3]);
  assert.deepEqual(matchingOptions(list, "zzz"), []);
});

test("ACC-70 options keep their order under their group headings, and a group with no match has no heading", () => {
  assert.deepEqual(optionSections(list, all), [
    { group: "Europe", indexes: [0, 1, 2] },
    { group: "Elsewhere", indexes: [3] },
  ]);
  assert.deepEqual(optionSections(list, [3]), [{ group: "Elsewhere", indexes: [3] }]);
  assert.deepEqual(optionSections([{ value: "", label: "Not set" }], [0]), [{ group: null, indexes: [0] }]);
});

test("ACC-70 the keyboard skips disabled options and stops at the ends", () => {
  assert.equal(moveActive(list, all, 0, "next"), 2);
  assert.equal(moveActive(list, all, 2, "previous"), 0);
  assert.equal(moveActive(list, all, 0, "previous"), 0);
  assert.equal(moveActive(list, all, 3, "next"), 3);
  assert.equal(moveActive(list, all, 0, "last"), 3);
  assert.equal(moveActive(list, all, 3, "pageUp"), 0);
  assert.equal(moveActive(list, [1], -1, "first"), -1);
});

test("ACC-70 a list opens on the chosen option, or the first that can be chosen", () => {
  assert.equal(firstActive(list, all, 2), 2);
  assert.equal(firstActive(list, all, -1), 0);
  assert.equal(firstActive(list, all, 1), 0);
});

test("ACC-70 typing jumps: one letter again and again goes through its options, more letters narrow down", () => {
  assert.equal(jumpTarget(list, -1, "a"), 0);
  assert.equal(jumpTarget(list, 0, "a"), 3);
  assert.equal(jumpTarget(list, 3, "aa"), 0);
  assert.equal(jumpTarget(list, 0, "au"), 0);
  assert.equal(jumpTarget(list, 0, "b"), -1);
});

const phone = { top: 0, left: 0, width: 390, height: 800 };
const trigger = { top: 100, left: 20, width: 170, height: 44 };

test("ACC-70 a list sits under its trigger, at least as wide, and over it near the foot of the screen", () => {
  assert.deepEqual(placeList(trigger, { width: 120, height: 300 }, phone), {
    top: 150, left: 20, width: 170, maxHeight: 300, upward: false,
  });
  assert.deepEqual(placeList({ ...trigger, top: 700 }, { width: 120, height: 300 }, phone), {
    top: 394, left: 20, width: 170, maxHeight: 300, upward: true,
  });
});

test("ACC-70 a list never goes past the edge of the screen", () => {
  const right = placeList({ ...trigger, left: 200 }, { width: 300, height: 300 }, phone);
  assert.equal(right.left + right.width, 374);
  assert.equal(placeList(trigger, { width: 900, height: 300 }, phone).width, 358);
  const tall = placeList({ ...trigger, top: 300 }, { width: 120, height: 900 }, phone);
  assert.equal(tall.top + tall.maxHeight, 784);
});

test("ACC-70 with the keyboard up, a list whose trigger has no room beside it stays whole in what can still be seen", () => {
  const seen = { ...phone, height: 320 };
  const at = placeList({ ...trigger, top: 600 }, { width: 170, height: 260 }, seen, false);
  assert.equal(at.maxHeight, 260);
  assert.ok(at.top >= 16 && at.top + at.maxHeight <= 304);
});
