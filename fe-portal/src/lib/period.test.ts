import test from "node:test";
import assert from "node:assert/strict";
import { presetRange } from "./date-range";
import { localDay } from "./local-day";
import { monthOf, periodLabel, periodName, periodOf, PERIODS, spanOf, stepMonth } from "./period";

const SG = "Asia/Singapore";
const TODAY = "2026-12-30";
const DECEMBER = { from: "2026-12-01", to: TODAY };
const NOVEMBER = { from: "2026-11-01", to: "2026-11-30" };

test("FIN-147 the arrows go a month at a time, this month up to today and no further", () => {
  assert.deepEqual(stepMonth(DECEMBER, TODAY, -1), NOVEMBER);
  assert.deepEqual(stepMonth(NOVEMBER, TODAY, 1), DECEMBER);
  assert.equal(stepMonth(DECEMBER, TODAY, 1), null);
  assert.deepEqual(stepMonth({ from: "2026-01-01", to: "2026-01-31" }, TODAY, -1), { from: "2025-12-01", to: "2025-12-31" });
  assert.deepEqual(stepMonth({ from: "2028-01-01", to: "2028-01-31" }, "2028-06-15", 1), { from: "2028-02-01", to: "2028-02-29" });
});

test("FIN-147 only a whole month, or this one so far, is a month to step from", () => {
  assert.equal(monthOf(DECEMBER, TODAY), "2026-12-01");
  assert.equal(monthOf({ from: "2026-12-01", to: "2026-12-31" }, TODAY), "2026-12-01", "all of it, days to come and all");
  for (const range of [null, { from: "2026-12-01", to: "2026-12-29" }, { from: "2026-11-02", to: "2026-11-30" }, { from: "2026-10-01", to: "2026-11-30" }]) {
    assert.equal(monthOf(range, TODAY), null);
    assert.equal(stepMonth(range, TODAY, -1), null);
  }
});

test("FIN-147 every period there was is still offered, and each reads as what it is", () => {
  assert.deepEqual(PERIODS.map((p) => p.key).sort(), ["14d", "30d", "7d", "all", "lastmonth", "month", "today", "week", "year"]);
  assert.equal(periodName(SG, NOVEMBER, TODAY), "November 2026");
  assert.equal(periodName(SG, null, TODAY), "All time");
  assert.equal(periodName(SG, { from: "2020-03-04", to: "2020-05-06" }, TODAY), "Custom dates");
  for (const { key, label } of PERIODS) {
    const range = presetRange(SG, key);
    // On some days two names are the same dates, and the first of them is what it is called.
    assert.ok(periodOf(SG, range), label);
    assert.notEqual(periodName(SG, range, localDay(SG)), "Custom dates", label);
  }
});

test("FIN-147 a period that is no month says its dates, and dates of the reader's own are its name", (t) => {
  // A Wednesday: on a Sunday the last 7 days are also This week, which is what they are called.
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-16T02:00:00Z") });
  const now = localDay(SG);
  assert.deepEqual(periodLabel(SG, NOVEMBER, TODAY), { name: "November 2026", dates: null });
  assert.deepEqual(periodLabel(SG, null, TODAY), { name: "All time", dates: null });
  assert.deepEqual(periodLabel(SG, { from: "2020-03-04", to: "2020-03-10" }, TODAY), { name: "4 to 10 Mar 2020", dates: null });
  const week = presetRange(SG, "7d");
  assert.deepEqual(periodLabel(SG, week, now), { name: "Last 7 days", dates: spanOf(week, "") });
});

test("FIN-147 a period's dates, with the year where it is not this one", () => {
  assert.equal(spanOf({ from: "2026-12-01", to: "2026-12-30" }, TODAY), "1 to 30 Dec");
  assert.equal(spanOf({ from: "2026-11-28", to: "2026-12-04" }, TODAY), "28 Nov to 4 Dec");
  assert.equal(spanOf({ from: "2026-12-30", to: "2026-12-30" }, TODAY), "30 Dec");
  assert.equal(spanOf({ from: "2025-12-28", to: "2026-01-04" }, TODAY), "28 Dec 2025 to 4 Jan 2026");
  assert.equal(spanOf({ from: "2025-11-01", to: "2025-11-30" }, TODAY), "1 to 30 Nov 2025");
  assert.equal(spanOf(null, TODAY), null);
});
