import test, { mock } from "node:test";
import assert from "node:assert/strict";
import { INTENT_MS, linkIntent, savesData } from "./link-intent";

test("a browser saves data only when it says so", (t) => {
  const browser = (navigator: unknown) => t.mock.getter(globalThis, "navigator" as never, () => navigator as never);
  const before = Object.getOwnPropertyDescriptor(globalThis, "navigator")!;
  t.after(() => Object.defineProperty(globalThis, "navigator", before));
  for (const [navigator, saves] of [
    [{ connection: { saveData: true } }, true],
    [{ connection: { saveData: false } }, false],
    [{}, false],
    [undefined, false],
  ] as const) {
    const mocked = browser(navigator);
    assert.equal(savesData(), saves);
    mocked.mock.restore();
  }
});

function watched() {
  mock.timers.enable({ apis: ["setTimeout"] });
  const said: boolean[] = [];
  return { said, intent: linkIntent((wanted) => said.push(wanted)) };
}

test("a page is wanted once the pointer or finger has stayed on its link", (t) => {
  t.after(() => mock.timers.reset());
  const { said, intent } = watched();
  intent.arrive();
  mock.timers.tick(INTENT_MS - 1);
  assert.deepEqual(said, []);
  mock.timers.tick(1);
  assert.deepEqual(said, [true]);
});

test("a finger that moves to scroll, or lifts, before then wants nothing", (t) => {
  t.after(() => mock.timers.reset());
  const { said, intent } = watched();
  intent.arrive();
  mock.timers.tick(INTENT_MS - 1);
  intent.leave();
  mock.timers.tick(INTENT_MS * 5);
  assert.equal(said.includes(true), false);
});

test("a link followed at once is not also fetched ahead", (t) => {
  t.after(() => mock.timers.reset());
  const { said, intent } = watched();
  intent.arrive();
  intent.follow();
  mock.timers.tick(INTENT_MS * 5);
  assert.deepEqual(said, []);
});

test("arriving twice, as a tap does by touch and then by pointer, counts from the last", (t) => {
  t.after(() => mock.timers.reset());
  const { said, intent } = watched();
  intent.arrive();
  mock.timers.tick(INTENT_MS - 1);
  intent.arrive();
  mock.timers.tick(INTENT_MS - 1);
  assert.deepEqual(said, []);
  mock.timers.tick(1);
  assert.deepEqual(said, [true]);
});
