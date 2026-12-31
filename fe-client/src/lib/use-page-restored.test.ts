import test from "node:test";
import assert from "node:assert/strict";
import { onPageRestored } from "./use-page-restored.ts";

const pageshow = (persisted: boolean) => Object.assign(new Event("pageshow"), { persisted });

test("PAY-126 Back from the payment page to a page the browser kept clears its busy button; an ordinary load does not", () => {
  const page = new EventTarget();
  let cleared = 0;
  const stop = onPageRestored(page, () => cleared++);
  page.dispatchEvent(pageshow(false));
  assert.equal(cleared, 0);
  page.dispatchEvent(pageshow(true));
  assert.equal(cleared, 1);
  stop();
  page.dispatchEvent(pageshow(true));
  assert.equal(cleared, 1);
});
