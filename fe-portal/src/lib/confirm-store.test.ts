import test from "node:test";
import assert from "node:assert/strict";
import { createConfirmStore, goOnQuestion } from "./confirm-store";

const DELETE = { title: "Delete Studio Two?", action: "Delete" };

test("ADM-33 a question is answered by what was pressed, and then is gone", async () => {
  const store = createConfirmStore();
  let drawn = 0;
  const stop = store.subscribe(() => drawn++);
  const asked = store.ask(DELETE);
  assert.equal(store.current()?.title, DELETE.title);
  store.answer(true);
  assert.equal(await asked, true);
  assert.equal(store.current(), null);
  assert.equal(drawn, 2, "drawn as it opens and as it closes");
  stop();

  const again = store.ask(DELETE);
  store.answer(false);
  assert.equal(await again, false);
  assert.equal(drawn, 2, "a listener that left hears nothing");
});

test("ADM-33 a warning that ends on its question is asked with all of it: the question leads, and names the button", () => {
  assert.deepEqual(goOnQuestion("Ana Lim is already booked into Yin at 4:00 p.m. Sharp, which overlaps this class. Book anyway?"), {
    title: "Book anyway?",
    body: "Ana Lim is already booked into Yin at 4:00 p.m. Sharp, which overlaps this class.",
    action: "Book anyway",
    danger: false,
  });
  assert.equal(goOnQuestion("Book anyway?").body, undefined);
});

test("ADM-33 a second press while a question is up asks nothing and does nothing", async () => {
  const store = createConfirmStore();
  const first = store.ask(DELETE);
  assert.equal(await store.ask({ title: "Archive Studio Two?", action: "Archive" }), false);
  assert.equal(store.current()?.title, DELETE.title, "the first stays up");
  store.answer(true);
  store.answer(false);
  assert.equal(await first, true, "a second press on its button changes nothing");
});
