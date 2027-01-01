import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// Reads the source as it is written: every dropdown is a `Select`, drawn by
// the app and not by the browser.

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

test("ACC-70 no screen uses a native select: each dropdown is the app's own Select", () => {
  assert.ok(sources.length > 50, "the sources were found");
  for (const native of ["  <select", "<select id='a'>", 'createElement("select", {})']) assert.ok(hasNativeSelect(native), native);
  for (const other of [" * a `<select>` of", "// <select>", "<Select"]) assert.ok(!hasNativeSelect(other), other);

  assert.deepEqual(
    sources.filter((s) => hasNativeSelect(s.text)).map((s) => s.path),
    Object.keys(EXCEPTIONS),
  );
});

test("ACC-70 a phone field draws its country picker too: the library's own is a native select", () => {
  const phones = sources.filter((s) => /<PhoneInput\b/.test(s.text));
  assert.ok(phones.length > 0, "the phone fields were found");
  assert.deepEqual(
    phones.filter((s) => !s.text.includes("countrySelectComponent={")).map((s) => s.path),
    [],
  );
});
