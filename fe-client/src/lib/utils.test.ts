import { test } from "node:test";
import assert from "node:assert/strict";
import { formatSgd } from "./utils.ts";

test("PAY-100 every price reads S$, never a bare $, with cents only when there are some", () => {
  assert.equal(formatSgd(8), "S$8");
  assert.equal(formatSgd("30.50"), "S$30.50");
  assert.equal(formatSgd(1234), "S$1,234");
  assert.equal(formatSgd(0), "S$0");
});
