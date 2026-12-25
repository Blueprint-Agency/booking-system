import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

// Reads the staff pages as they are written: each fills the width the shell
// gives it, so one page is never narrower than the next.

const APP = join(import.meta.dirname, "..", "app");

const pages = ["admin", "instructor"].flatMap((area) =>
  readdirSync(join(APP, area), { recursive: true, encoding: "utf8" })
    .filter((path) => path.endsWith("page.tsx"))
    .map((path) => join(APP, area, path)),
);

test("no staff page centres itself in a width of its own", () => {
  assert.ok(pages.length > 30, "the pages were found");
  const narrowed = pages.filter((page) =>
    /className="[^"]*\bmx-auto\b[^"]*\bmax-w-|className="[^"]*\bmax-w-[^"]*\bmx-auto\b/.test(readFileSync(page, "utf8")),
  );
  assert.deepEqual(
    narrowed.map((page) => relative(APP, page)),
    [],
  );
});
