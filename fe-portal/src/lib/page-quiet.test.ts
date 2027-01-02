import test from "node:test";
import assert from "node:assert/strict";
import { countRequest, whenPageIsQuiet } from "./page-quiet";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A request that answers when told to. */
function request() {
  let answer = () => {};
  const settled = countRequest(new Promise<void>((resolve) => (answer = resolve)));
  return { answer, settled };
}

test("it waits for every request under way, and for one that follows straight on", async () => {
  let ran = 0;
  const first = request();
  whenPageIsQuiet(() => ran++);
  await wait(100);
  assert.equal(ran, 0);
  first.answer();
  await first.settled;
  const second = request();
  await wait(100);
  assert.equal(ran, 0);
  second.answer();
  await wait(100);
  assert.equal(ran, 1);
});

test("a failed request is over too", async () => {
  let ran = 0;
  const failing = countRequest(wait(10).then(() => Promise.reject(new Error("no"))));
  whenPageIsQuiet(() => ran++);
  await assert.rejects(failing);
  await wait(100);
  assert.equal(ran, 1);
});

test("called off, it never runs", async () => {
  let ran = 0;
  whenPageIsQuiet(() => ran++)();
  await wait(100);
  assert.equal(ran, 0);
});

test("a page that never goes quiet is not waited for past three seconds", async () => {
  let ran = 0;
  const endless = request();
  whenPageIsQuiet(() => ran++);
  await wait(3_100);
  assert.equal(ran, 1);
  endless.answer();
});
