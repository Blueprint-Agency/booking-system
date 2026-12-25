import test from "node:test";
import assert from "node:assert/strict";
import { tabTarget } from "./modal-focus";

test("ADM-10 Tab on the last control of a dialog goes to its first, Shift+Tab on the first goes to its last, and every other move is the browser's", () => {
  assert.equal(tabTarget(4, 3, false), 0);
  assert.equal(tabTarget(4, 0, true), 3);
  assert.equal(tabTarget(4, 1, false), null);
  assert.equal(tabTarget(4, 1, true), null);
  assert.equal(tabTarget(4, 0, false), null);
  assert.equal(tabTarget(4, 3, true), null);
  // One control keeps focus both ways.
  assert.equal(tabTarget(1, 0, false), 0);
  assert.equal(tabTarget(1, 0, true), 0);
});

test("ADM-10 from the dialog itself Shift+Tab goes to its last control, and focus found outside the dialog is brought back in", () => {
  assert.equal(tabTarget(3, "container", true), 2);
  assert.equal(tabTarget(3, "container", false), null);
  assert.equal(tabTarget(3, "inside", false), null);
  assert.equal(tabTarget(3, "outside", false), 0);
  assert.equal(tabTarget(3, "outside", true), 2);
  assert.equal(tabTarget(0, "container", false), null);
});
