import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { cn } from "./utils";

// Reads the theme and the source as they are written: every size of text is one
// of the scale's (`globals.css`), so one screen can't drift from the next.

const SRC = join(import.meta.dirname, "..");
const CSS = readFileSync(join(SRC, "app", "globals.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

/** The scale's names, as `text-<name>`. */
const SIZES = ["title", "base", "sm", "xs", "label"];

/** Files that may set a size of their own, each with its reason. None does. */
const EXCEPTIONS: Record<string, string> = {};

const sources = readdirSync(SRC, { recursive: true, encoding: "utf8" })
  .filter((path) => /\.tsx?$/.test(path) && !path.includes(".test."))
  .map((path) => ({ path, text: readFileSync(join(SRC, path), "utf8") }));

/** Each size a source sets that is not the scale's: `text-[13px]`, `text-lg`, `fontSize`. */
function offScale(text: string): string[] {
  const code = text.replace(/\/\*[\s\S]*?\*\/|(?<=^|\s)\/\/.*$/gm, "");
  return [
    ...(code.match(/\btext-\[(?:length:)?(?:[\d.]|calc|clamp|min|max|var\(--text)[^\]]*\]/g) ?? []),
    ...(code.match(/\btext-(?:lg|\d?xl)\b/g) ?? []),
    ...(code.match(/\[font(?:-size)?:[^\]]*\]|\bfontSize\b/g) ?? []),
  ];
}

test("ADM-29 no source sets a size of text outside the scale", () => {
  assert.ok(sources.length > 100, "the sources were found");
  for (const off of ["text-[13px]", "max-md:text-[0.8rem]", "sm:text-lg", "text-2xl", "text-[length:12px]", "style={{ fontSize: 13 }}"]) {
    assert.equal(offScale(off).length, 1, off);
  }
  for (const on of ["text-title", "text-sm md:text-xs", "text-ink", "text-[#fff]", "// was text-[13px]"]) {
    assert.deepEqual(offScale(on), [], on);
  }

  assert.deepEqual(
    sources.filter((s) => offScale(s.text).length > 0).map((s) => `${s.path}: ${offScale(s.text).join(" ")}`),
    Object.keys(EXCEPTIONS),
  );
});

/** What a block of the stylesheet sets `--text-*` to, in px and in px a line. */
function scale(block: string): Record<string, [size: number, line: number]> {
  const value = (name: string) => {
    const size = new RegExp(`--${name}: calc\\(([\\d.]+)rem / 14\\.4\\);`).exec(block)?.[1];
    const [, line, of] = new RegExp(`--${name}--line-height: calc\\(([\\d.]+) / ([\\d.]+)\\);`).exec(block) ?? [];
    assert.ok(size && line && of === size, `--${name} and its line`);
    return [Number(size), Number(line)] as [number, number];
  };
  return Object.fromEntries(SIZES.filter((name) => block.includes(`--text-${name}:`)).map((name) => [name, value(`text-${name}`)]));
}

test("ADM-29 a phone has four sizes of text, and a desktop its own", () => {
  assert.match(CSS, /html \{[^}]*font-size: 90%/, "one rem is 14.4px");
  const theme = /@theme \{[\s\S]*?\n\}/.exec(CSS)?.[0] ?? "";
  const phone = /@media \(max-width: 767px\) \{\s*:root \{[\s\S]*?\n\}/.exec(CSS)?.[0] ?? "";
  assert.match(theme, /--text-\*: initial;/, "Tailwind's own sizes are cleared");

  const desktop = scale(theme);
  assert.deepEqual(desktop, { title: [22, 28], base: [16, 24], sm: [13, 18], xs: [12, 16], label: [12, 16] });
  assert.deepEqual({ ...desktop, ...scale(phone) }, { title: [22, 28], base: [16, 24], sm: [16, 24], xs: [14, 20], label: [12, 16] });
  assert.match(phone, /--spacing: calc\(4rem \/ 14\.4\);/, "and its spacing steps by 4px");
});

test("ADM-29 a size of the scale is kept beside a colour, and gives way to another size", () => {
  assert.equal(cn("text-label", "text-muted"), "text-label text-muted");
  assert.equal(cn("text-title text-ink", "text-sm"), "text-ink text-sm");
});
