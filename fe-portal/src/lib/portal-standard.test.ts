import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// Reads the source as it is written: each part of a page is drawn by the one
// component that draws it (docs/md/admin-restructure.md § Page layout), so one
// page can't drift from the next.

const SRC = join(import.meta.dirname, "..");

const sources = readdirSync(SRC, { recursive: true, encoding: "utf8" })
  .filter((path) => /\.tsx?$/.test(path) && !path.includes(".test."))
  .map((path) => ({
    path,
    // A comment opens after a space or a brace, so the `/*` of `accept="image/*"` is not one.
    code: readFileSync(join(SRC, path), "utf8").replace(/(?<=^|[\s{(])\/\*[\s\S]*?\*\/|(?<=^|\s)\/\/.*$/gm, ""),
  }));

interface Rule {
  rule: string;
  wrong: RegExp;
  /** Written the wrong way, and the right one. */
  caught: string[];
  passed: string[];
  /** Files, or folders ending in `/`, that may, each with its reason. */
  except: Record<string, string>;
}

const RULES: Rule[] = [
  {
    rule: "a page's name is a PageHeader",
    wrong: /<h1\b|<PageTitle\b/,
    caught: ['<h1 className="text-title">', "<PageTitle>Rooms</PageTitle>"],
    passed: ['<PageHeader title="Rooms" />', "<h2>"],
    except: {
      "components/ui/page-header.tsx": "draws it",
      "components/check-in/check-in-desk.tsx": "Attendance's own header, with Scan",
      "components/auth/": "before anyone is signed in, with no page round it",
      "components/brand/brand-provider.tsx": "in place of the app",
      "components/layout/maintenance-gate.tsx": "in place of the app",
      "components/platform/two-factor-setup.tsx": "a step of signing in",
      "app/signup/": "before anyone is signed in",
      "app/confirm-email/": "before anyone is signed in",
      "app/error.tsx": "in place of a page",
      "app/global-error.tsx": "in place of the app",
      "app/not-found.tsx": "in place of a page",
      "lib/tenant.ts": "a page sent in place of the app",
    },
  },
  {
    rule: "a list is a DataTable",
    wrong: /<table\b|role="table"/,
    caught: ['<table className="w-full">', '<div role="table">'],
    passed: ["<DataTable label='Rooms'>", "<TableCard>"],
    except: {
      "components/ui/data-table.tsx": "draws it",
      "components/attendance/": "the attendance table, whose rows are also a phone's list",
    },
  },
  {
    rule: "a switch is a Switch",
    wrong: /role="switch"/,
    caught: ['role="switch"'],
    passed: ["<Switch checked />"],
    except: { "components/ui/switch.tsx": "draws it" },
  },
  {
    rule: "a question is asked in a Dialog, not by the browser",
    // A bare `confirm(rows)` is a function of the page's own.
    wrong: /window\.confirm\b|(?<![\w.])confirm\(\s*["'`]/,
    caught: ['if (!confirm("Delete?")) return', 'window.confirm("Delete?")', "confirm(`Delete ${name}?`)"],
    passed: ["await confirmAction({", "onConfirm(`x`)", "confirm(fresh)"],
    except: {},
  },
  {
    rule: "text has three weights, and no capitals or wide spacing",
    wrong: /\bfont-(?:bold|extrabold|black|light|thin)\b|(?<![\w-])uppercase\b(?!["']?\s*:)|\btracking-(?!normal)/,
    caught: ["font-bold", "text-label uppercase", "tracking-wide", "sm:tracking-wider"],
    passed: ["font-semibold", "font-medium", "toUpperCase()", "tracking-normal"],
    except: {
      "components/check-in/scan-panel.tsx": "a booking code is typed in capitals",
      "components/attendance/": "the attendance list and its dialogs",
      "components/schedule/member-match-row.tsx": "what was typed, marked in the names Add member found",
      "components/brand/": "the studio's mark",
    },
  },
  {
    rule: "a card has a border and no shadow",
    wrong: /rounded-(?:xl|2xl)[^"'`]*\bbg-card\b[^"'`]*\bshadow-(?:soft|sm|md|lg|hover)\b/,
    caught: ['"rounded-xl border border-border bg-card p-4 shadow-soft"'],
    passed: ['"rounded-xl border border-border bg-card p-4"', '"rounded-lg bg-card shadow-modal"'],
    except: {
      "components/auth/": "sign-in's one card",
      "components/platform/two-factor-setup.tsx": "a step of signing in",
    },
  },
];

for (const { rule, wrong, caught, passed, except } of RULES) {
  test(`ADM-34 ${rule}`, () => {
    assert.ok(sources.length > 100, "the sources were found");
    for (const text of caught) assert.match(text, wrong);
    for (const text of passed) assert.doesNotMatch(text, wrong);

    const found = sources.filter((s) => wrong.test(s.code)).map((s) => s.path);
    const allowed = (path: string) => Object.keys(except).find((e) => path === e || (e.endsWith("/") && path.startsWith(e)));
    assert.deepEqual(found.filter((path) => !allowed(path)), []);
    assert.deepEqual(
      Object.keys(except).filter((e) => !found.some((path) => allowed(path) === e)),
      [],
      "exceptions no longer needed",
    );
  });
}
