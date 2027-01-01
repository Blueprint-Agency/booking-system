import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

// Reads the theme and the sources as they are written, so a token or a class
// name that would make portal text unreadable fails here rather than on screen.

const SRC = join(import.meta.dirname, "..");
const CSS = readFileSync(join(SRC, "app", "globals.css"), "utf8");
/** `html { font-size: 90% }`: what one rem is worth in this app. */
const REM_PX = 16 * (Number(/html\s*\{[^}]*font-size:\s*([\d.]+)%/.exec(CSS)?.[1]) / 100);
const MIN_TEXT_PX = 12;
const MIN_RATIO = 4.5;

type Rgb = [number, number, number];

function theme(name: string): string {
  const value = new RegExp(`--${name}:\\s*([^;]+);`).exec(CSS)?.[1];
  assert.ok(value, `globals.css sets --${name}`);
  return value.trim();
}

function colour(name: string): Rgb {
  if (name === "white") return [255, 255, 255];
  const hex = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(theme(`color-${name}`));
  assert.ok(hex, `--color-${name} is a six-digit hex`);
  return [parseInt(hex[1], 16), parseInt(hex[2], 16), parseInt(hex[3], 16)];
}

/** `percent`% of `top` painted over `under`, as `bg-x/15` or an opacity is. */
function over(top: Rgb, under: Rgb, percent: number): Rgb {
  const mix = (i: 0 | 1 | 2) => (top[i] * percent + under[i] * (100 - percent)) / 100;
  return [mix(0), mix(1), mix(2)];
}

/** WCAG relative luminance. */
function luminance(rgb: Rgb): number {
  const [r, g, b] = rgb.map((c) => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: Rgb, b: Rgb): number {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (light + 0.05) / (dark + 0.05);
}

function assertReadable(text: Rgb, background: Rgb, what: string) {
  const ratio = contrast(text, background);
  assert.ok(ratio >= MIN_RATIO, `${what} is ${ratio.toFixed(2)}:1, under ${MIN_RATIO}:1`);
}

/** The px a `--text-*` token works out at: `calc(12rem / 14.4)`. */
function textPx(name: string): number {
  const size = /^calc\(([\d.]+)rem \/ ([\d.]+)\)$/.exec(theme(name));
  assert.ok(size, `--${name} is written calc(<n>rem / <root px>)`);
  return (Number(size[1]) / Number(size[2])) * REM_PX;
}

/** Every source line that is not a test's. */
function sourceLines(): { at: string; line: string }[] {
  return readdirSync(SRC, { recursive: true, encoding: "utf8" })
    .filter((f) => /\.(tsx?|css)$/.test(f) && !/\.test\.tsx?$/.test(f))
    .flatMap((f) =>
      readFileSync(join(SRC, f), "utf8")
        .split("\n")
        .map((line, i) => ({ at: `${relative(SRC, join(SRC, f))}:${i + 1}`, line })),
    );
}

const SURFACES = ["white", "paper"] as const;

test("ADM-13 body, muted and status text reads on a card and on the page", () => {
  for (const text of ["ink", "muted", "sage", "error", "warning-ink", "cyan-ink"]) {
    for (const surface of SURFACES) {
      assertReadable(colour(text), colour(surface), `${text} on ${surface}`);
    }
  }
  assertReadable(colour("muted"), colour("warm"), "muted on warm");
});

test("ADM-13 status text reads on its own tints", () => {
  const tints: [text: string, tint: string, percents: number[]][] = [
    ["warning-ink", "warning", [5, 10, 15, 20]],
    ["sage", "sage", [5, 10, 15, 20]],
    ["error", "error", [5, 10, 15]],
    ["cyan-ink", "cyan", [15, 20]],
  ];
  for (const [text, tint, percents] of tints) {
    for (const percent of percents) {
      for (const surface of SURFACES) {
        assertReadable(
          colour(text),
          over(colour(tint), colour(surface), percent),
          `${text} on ${tint}/${percent} over ${surface}`,
        );
      }
    }
  }
});

test("ADM-13 what the picked class says on the check-in desk reads on its own tint", () => {
  const picked = over(colour("accent"), colour("card"), 10);
  for (const text of ["accent", "muted", "warning-ink", "sage"]) {
    assertReadable(colour(text), picked, `${text} on accent/10`);
  }
});

test("ADM-13 text on a schedule block reads, at rest and hovered", () => {
  const blocks: [text: string, tint: string, percents: number[]][] = [
    ["cyan-ink", "cyan", [20, 30]],
    ["warning-ink", "warning", [20, 30]],
    ["sage", "sage", [20, 25]],
    ["ink", "error", [10, 15]],
  ];
  for (const [kind, tint, percents] of blocks) {
    for (const percent of percents) {
      const block = over(colour(tint), colour("card"), percent);
      assertReadable(colour(kind), block, `${kind} on a ${tint}/${percent} block`);
      // The time, teacher and place are ink at 70% and 75%.
      assertReadable(over(colour("ink"), block, 70), block, `ink/70 on a ${tint}/${percent} block`);
    }
  }
  // A cancelled row in the List carries the Cancelled badge on its own red tint.
  const cancelled = over(colour("error"), colour("card"), 10);
  assertReadable(colour("error"), over(colour("error"), cancelled, 15), "the Cancelled badge on a cancelled row");
});

test("ADM-13 white reads on the fills that carry it", () => {
  for (const fill of ["error", "sage", "warning-ink", "cyan-ink"]) {
    assertReadable(colour("white"), colour(fill), `white on ${fill}`);
  }
  const hovered = over(colour("error"), colour("card"), 90);
  assertReadable(colour("white"), hovered, "white on a hovered danger button");
});

test("ADM-13 the small text sizes are 12px and 13px under the scaled root", () => {
  assert.equal(textPx("text-label").toFixed(2), "12.00");
  assert.equal(textPx("text-xs").toFixed(2), "12.00");
  assert.equal(textPx("text-sm").toFixed(2), "13.00");
});

test("ADM-13 no source file sets text under 12px", () => {
  const px = { px: 1, rem: REM_PX, em: REM_PX };
  const small = sourceLines().filter(({ line }) =>
    [...line.matchAll(/\btext-\[(?:length:)?([\d.]+)(px|rem|em)\]/g)].some(
      ([, size, unit]) => Number(size) * px[unit as keyof typeof px] < MIN_TEXT_PX,
    ),
  );
  assert.deepEqual(small.map((s) => s.at), []);
});

test("ADM-13 no source file writes text in a fill colour, or fades muted text", () => {
  const unreadable = sourceLines().filter(({ line }) =>
    /\btext-(?:warning|cyan|cyan-deep)(?![\w-])|\btext-muted\/\d/.test(line),
  );
  assert.deepEqual(unreadable.map((s) => s.at), []);
});
