import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// Reads the source as it is written: every dropdown is a `Select`, drawn by
// the app and not by the browser.

const SRC = join(import.meta.dirname, "..");

/** Files that may hold a native `<select>`, each with its reason. None does. */
const EXCEPTIONS: Record<string, string> = {};

const sources = readdirSync(SRC, { recursive: true, encoding: "utf8" }).filter((path) => path.endsWith(".tsx"));
/** Without its comments, which may speak of a `<select>`. */
const code = (path: string) =>
  readFileSync(join(SRC, path), "utf8").replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, "");

test("ACC-70 no screen uses a native select: each dropdown is the app's own Select", () => {
  assert.ok(sources.length > 50, "the sources were found");
  const native = sources.filter((path) => /<select[\s>]|createElement\(\s*["']select["']/.test(code(path)));
  assert.deepEqual(native, Object.keys(EXCEPTIONS));
});

test("ACC-70 a phone field draws its country picker too: the library's own is a native select", () => {
  const phones = sources.filter((path) => /<PhoneInput\b/.test(code(path)));
  assert.ok(phones.length > 0, "the phone fields were found");
  assert.deepEqual(phones.filter((path) => !code(path).includes("countrySelectComponent={")), []);
});
