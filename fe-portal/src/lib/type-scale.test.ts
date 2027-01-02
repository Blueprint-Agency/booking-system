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

/** Files that may set a size of their own, each with its reason. */
const EXCEPTIONS: Record<string, string> = {
  "lib/tenant.ts": "a page sent in place of the app, with no stylesheet to take a size from",
};

const sources = readdirSync(SRC, { recursive: true, encoding: "utf8" })
  .filter((path) => /\.tsx?$/.test(path) && !path.includes(".test."))
  .map((path) => ({ path, text: readFileSync(join(SRC, path), "utf8") }));

const OFF_SCALE = [
  // In brackets, anything but a colour: a size can be written too many ways to list them.
  /\btext-(?:\[(?!#|rgb|hsl|okl|color|var\(--color|--color)[^\]]*\]|\((?!color:|--color)[^)]*\))/g,
  /\btext-(?:lg|\d?xl)\b/g,
  // A line of its own takes a size off the scale as surely: `text-sm/6`, `leading-tight`.
  /\btext-(?:title|base|sm|xs|label)\/[\w[(.]+/g,
  /(?<![\w-])leading-(?:[\d[(]|none|tight|snug|normal|relaxed|loose)[^\s"'`]*/g,
  /\bfontSize\b|\blineHeight\b|\bfont(?:-size)?:\s*["'`]?[\d.][^\s;"'`\]]*/g,
  // The scale itself, set again for one part of a page.
  /--text-[a-z-]+["'`]?\s*:/g,
];

/** Each size a source sets that is not the scale's: `text-[13px]`, `text-lg`, `fontSize`. */
function offScale(text: string): string[] {
  // A comment opens after a space or a brace: the `/*` of `accept="image/*"` is not one.
  const code = text.replace(/(?<=^|[\s{(])\/\*[\s\S]*?\*\/|(?<=^|\s)\/\/.*$/gm, "");
  return OFF_SCALE.flatMap((pattern) => code.match(pattern) ?? []);
}

test("ADM-29 no source sets a size of text outside the scale", () => {
  assert.ok(sources.length > 100, "the sources were found");
  for (const off of [
    "text-[13px]", "max-md:text-[0.8rem]", "text-[length:12px]", "text-[length:var(--small)]", "text-[var(--small)]", "text-[larger]", "text-(length:--small)",
    "sm:text-lg", "text-2xl", "text-sm/6", "text-xs/[18px]", "md:leading-tight", "leading-[18px]", "leading-5",
    "style={{ fontSize: 13 }}", "style={{ lineHeight: 1 }}", "[font-size:13px]", "[font:13px/1_sans-serif]", "[--text-sm:20px]",
    'accept="image/*" className="text-[13px]" {/* framed after */}',
  ]) {
    assert.equal(offScale(off).length, 1, off);
  }
  for (const on of ["text-title", "text-sm md:text-xs", "text-ink text-white/80", "text-[#fff]", "text-[var(--color-ink)]", "text-(--color-ink)", "// was text-[13px]", "{/* was text-lg */}", "a leading-edge studio"]) {
    assert.deepEqual(offScale(on), [], on);
  }

  const off = sources.filter((s) => offScale(s.text).length > 0);
  assert.deepEqual(
    off.filter((s) => !(s.path in EXCEPTIONS)).map((s) => `${s.path}: ${offScale(s.text).join(" ")}`),
    [],
  );
  assert.deepEqual(Object.keys(EXCEPTIONS).filter((path) => !off.some((s) => s.path === path)), [], "exceptions no longer needed");

  const inCss = [...CSS.matchAll(/(?<![\w-])(?:font-size|line-height):\s*([^;]+);/g)].map((m) => m[1]);
  assert.deepEqual(inCss.filter((v) => !/^var\(--text-[a-z]+(?:--line-height)?\)$/.test(v)), ["90%"], "the stylesheet's own, but for the root's");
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

test("ADM-29 text is the same four sizes on a phone and on a desktop", () => {
  assert.match(CSS, /html \{[^}]*font-size: 90%/, "one rem is 14.4px");
  const theme = /@theme \{[\s\S]*?\n\}/.exec(CSS)?.[0] ?? "";
  const phone = /@media \(max-width: 767px\) \{\s*:root \{[\s\S]*?\n\}/.exec(CSS)?.[0] ?? "";
  assert.match(theme, /--text-\*: initial;/, "Tailwind's own sizes are cleared");

  assert.deepEqual(scale(theme), { title: [22, 28], base: [16, 24], sm: [14, 20], xs: [12, 16], label: [12, 16] });
  assert.match(phone, /--spacing: calc\(4rem \/ 14\.4\);/, "a phone's spacing steps by 4px");
  assert.deepEqual(
    [...phone.matchAll(/(--text-[a-z-]+):\s*([^;]+);/g)].map((m) => `${m[1]}: ${m[2]}`),
    ["--text-xs: var(--text-sm)", "--text-xs--line-height: var(--text-sm--line-height)"],
    "and it sets no size of its own, but lifts what is pressed or went wrong to the body's",
  );
  assert.doesNotMatch(CSS, /--spacing-(?:block|flex|grid|table):/, "a measure named for a display would size every inline one");
  for (const measure of ["gutter", "part", "tool"]) assert.equal(CSS.match(new RegExp(`--spacing-${measure}:`, "g"))?.length, 1, `--spacing-${measure} is set once`);
});

test("ADM-29 a size of the scale is kept beside a colour, and gives way to another size", () => {
  assert.equal(cn("text-label", "text-muted"), "text-label text-muted");
  assert.equal(cn("text-title text-ink", "text-sm"), "text-ink text-sm");
  assert.equal(cn("h-tool px-4", "h-11"), "px-4 h-11", "as a measure of a page does");
});
