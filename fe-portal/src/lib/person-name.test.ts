import test from "node:test";
import assert from "node:assert/strict";
import { displayName } from "./person-name";

test("CPS-140 a name typed all in lower case reads capitalised, and a name with any capital is left as typed", () => {
  assert.equal(displayName("yvonne tan"), "Yvonne Tan");
  assert.equal(displayName("mary-jane o'neil"), "Mary-Jane O'Neil");
  assert.equal(displayName("  yvonne   tan "), "  Yvonne   Tan ");
  assert.equal(displayName("élodie"), "Élodie");
  // Its owner's own capitals are kept, even where a word starts in lower case.
  assert.equal(displayName("McDonald"), "McDonald");
  assert.equal(displayName("Maria de la Cruz"), "Maria de la Cruz");
  assert.equal(displayName("YVONNE TAN"), "YVONNE TAN");
  assert.equal(displayName(""), "");
});
