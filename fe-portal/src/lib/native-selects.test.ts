import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// Reads the source as it is written: every dropdown is a `SelectMenu`, drawn by
// the portal and not by the browser.

const SRC = join(import.meta.dirname, "..");

/** Files that may hold a native `<select>`, each with its reason. None does. */
const EXCEPTIONS: Record<string, string> = {};

const sources = readdirSync(SRC, { recursive: true, encoding: "utf8" })
  .filter((path) => /\.tsx?$/.test(path) && !path.includes(".test."))
  .map((path) => ({ path, text: readFileSync(join(SRC, path), "utf8") }));

/** A native select on a line of code; a comment may speak of one. */
const hasNativeSelect = (text: string) =>
  text
    .split("\n")
    .some((line) => !/^\s*(\*|\/\/|\{?\/\*)/.test(line) && /<select(\s|>|$)|createElement\(\s*["']select["']/.test(line));

test("ADM-19 no screen uses a native select: each dropdown is a SelectMenu", () => {
  assert.ok(sources.length > 100, "the sources were found");
  for (const native of ["  <select", "<select id='a'>", 'createElement("select", {})']) assert.ok(hasNativeSelect(native), native);
  for (const other of [" * a `<select>` of", "// <select>", "<SelectMenu"]) assert.ok(!hasNativeSelect(other), other);

  assert.deepEqual(
    sources.filter((s) => hasNativeSelect(s.text)).map((s) => s.path),
    Object.keys(EXCEPTIONS),
  );
});

test("ADM-19 a phone field draws its country picker too: the library's own is a native select", () => {
  const phones = sources.filter((s) => /<PhoneInput\b/.test(s.text));
  assert.ok(phones.length > 0, "the phone fields were found");
  assert.deepEqual(
    phones.filter((s) => !s.text.includes("countrySelectComponent={")).map((s) => s.path),
    [],
  );
});

// Seen on iPhones: the list opened 10px tall, no option showing. Chromium draws
// it right either way, so no browser journey would catch it coming back.
test("ADM-19 a popover sets its own height: Safari squashes what is in one left at fit-content", () => {
  const popovers = sources.filter((s) => /\bpopover=/.test(s.text));
  assert.ok(popovers.length > 0, "the popovers were found");
  assert.deepEqual(
    popovers.filter((s) => !/"fixed inset-auto [^"]*\bh-auto\b/.test(s.text)).map((s) => s.path),
    [],
  );
});
