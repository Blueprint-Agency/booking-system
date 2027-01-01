import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  announcement,
  outcomeAfter,
  outcomeOf,
  POLL,
  pollDelay,
  resultWords,
  sinceOpened,
  worthAskingAgain,
  type AttendanceRead,
  type QrOutcome,
  type RefusalReason,
} from "./qr-attendance.ts";

const TZ = "Asia/Singapore";
// Thu 31 Dec 2026 at the studio: 1:22pm now, the class at 1:30pm.
const NOW = "2026-12-31T05:22:00.000Z";
const STARTS = "2026-12-31T05:30:00.000Z";
const vinyasa = { name: "Vinyasa", startsAt: STARTS, kind: "class" as const };

const read = (over: Partial<AttendanceRead> = {}): AttendanceRead => ({
  state: "pending",
  marked_at: null,
  now: NOW,
  refused: null,
  ...over,
});

/** `toLocaleTimeString` puts its own kind of space before "pm"; the words are what is tested. */
const plain = (text: string) => text.replace(/\s/g, " ");

const words = (outcome: QrOutcome, session: Parameters<typeof resultWords>[1] = vinyasa) => {
  const w = resultWords(TZ, session, outcome);
  return { title: w.title, detail: plain(w.detail), note: plain(w.note) };
};

const refusal = (reason: RefusalReason, over: Partial<Extract<QrOutcome, { kind: "refused" }>> = {}) =>
  ({ kind: "refused", reason, at: NOW, opensAt: null, readAt: NOW, ...over }) as QrOutcome;

describe("what a read settles", () => {
  test("CHK-69 the QR stays up while nothing has happened, and on a no-show mark", () => {
    assert.equal(outcomeOf(read()), null);
    assert.equal(outcomeOf(read({ state: "no_show" })), null);
  });

  test("CHK-69 attended settles it, with when, and outlasts a refusal beside it", () => {
    const refused = { reason: "closed" as const, at: NOW };
    assert.deepEqual(outcomeOf(read({ state: "attended", marked_at: NOW, refused })), {
      kind: "attended",
      markedAt: NOW,
    });
  });

  test("CHK-69 a refusal settles it, carrying when to come back", () => {
    const opens = "2026-12-31T05:00:00.000Z";
    assert.deepEqual(outcomeOf(read({ refused: { reason: "not_open", at: NOW, opens_at: opens } })), {
      kind: "refused",
      reason: "not_open",
      at: NOW,
      opensAt: opens,
      readAt: NOW,
    });
  });

  test("CHK-77 a refusal stays until the member is marked or refused anew", () => {
    const first = outcomeOf(read({ refused: { reason: "not_open", at: NOW } }))!;
    assert.equal(outcomeAfter(first, read()), first);
    assert.deepEqual(outcomeAfter(first, read({ state: "attended", marked_at: NOW })), { kind: "attended", markedAt: NOW });
    const newer = outcomeAfter(first, read({ refused: { reason: "booking_cancelled", at: STARTS } }));
    assert.equal(newer?.kind === "refused" && newer.reason, "booking_cancelled");
  });

  test("CHK-77 a mark taken back brings the QR back, and one that stands changes nothing", () => {
    const attended = outcomeOf(read({ state: "attended", marked_at: NOW }))!;
    assert.equal(outcomeAfter(attended, read({ state: "attended", marked_at: NOW })), attended);
    assert.equal(outcomeAfter(attended, read()), null);
    assert.equal(outcomeAfter(null, read()), null);
  });

  test("CHK-64 the moment asked from is the opening, on the server's clock, whatever the phone's says", () => {
    assert.equal(sinceOpened(NOW, 400), "2026-12-31T05:21:59.600Z");
    // Opened two minutes ago with no signal: what happened meanwhile still counts.
    assert.equal(sinceOpened(NOW, 120_000), "2026-12-31T05:20:00.000Z");
    assert.equal(sinceOpened(NOW, -50), NOW);
  });
});

describe("how often an open QR asks", () => {
  test("CHK-70 every 2.5 seconds at first, then 3, then 10, then not at all", () => {
    assert.equal(pollDelay(0), 2_500);
    assert.equal(pollDelay(POLL.fastForMs - 1), 2_500);
    assert.equal(pollDelay(POLL.fastForMs), 3_000);
    assert.equal(pollDelay(POLL.steadyForMs - 1), 3_000);
    assert.equal(pollDelay(POLL.steadyForMs), 10_000);
    assert.equal(pollDelay(POLL.stopAfterMs - 1), 10_000);
    assert.equal(pollDelay(POLL.stopAfterMs), null);
  });

  test("CHK-70 failures in a row wait longer each time, to half a minute at most", () => {
    assert.deepEqual([1, 2, 3, 4, 9].map((failures) => pollDelay(0, failures)), [5_000, 10_000, 20_000, 30_000, 30_000]);
    assert.equal(pollDelay(POLL.stopAfterMs, 3), null);
  });

  test("CHK-70 told there are too many requests, it waits 15 seconds at least", () => {
    assert.equal(pollDelay(0, 1, true), 15_000);
    assert.equal(pollDelay(0, 4, true), 30_000);
  });

  test("CHK-70 a whole class fits the address's share of the server's budget", () => {
    // Reads one phone makes in its first minute, then in every later minute while it keeps asking at 3 seconds.
    const readsBetween = (from: number, to: number) => {
      let reads = 0;
      for (let at = from; at < to; at += pollDelay(at)!) reads += 1;
      return reads;
    };
    assert.equal(40 * readsBetween(0, 60_000), 880);
    assert.equal(40 * readsBetween(60_000, 120_000), 800);
  });

  test("CHK-70 once attended shows, it asks at the slow pace, and stops when the QR would", () => {
    assert.equal(pollDelay(0, 0, false, true), 10_000);
    assert.equal(pollDelay(0, 1, false, true), 20_000);
    assert.equal(pollDelay(POLL.stopAfterMs, 0, false, true), null);
  });

  test("CHK-70 only a failure that may pass is asked again", () => {
    for (const status of [null, 408, 429, 500, 503]) assert.equal(worthAskingAgain(status), true, String(status));
    for (const status of [400, 401, 403, 404]) assert.equal(worthAskingAgain(status), false, String(status));
  });
});

describe("what the member is told", () => {
  test("CHK-71 attended names the class, its time and when they were marked", () => {
    assert.deepEqual(words({ kind: "attended", markedAt: NOW }), {
      title: "Attended",
      detail: "Vinyasa, 1:30 pm",
      note: "Marked at 1:22 pm. Enjoy your class.",
    });
    assert.equal(words({ kind: "attended", markedAt: null }, { ...vinyasa, kind: "pt" }).note, "Enjoy your session.");
  });

  test("CHK-72 not open says when it opens, and names the day when that is not today", () => {
    const today = refusal("not_open", { opensAt: "2026-12-31T05:25:00.000Z" });
    assert.deepEqual(words(today), {
      title: "Not marked",
      detail: "Attendance opens at 1:25 pm.",
      note: "Please speak to the front desk.",
    });
    const later = refusal("not_open", { opensAt: "2027-01-02T04:30:00.000Z" });
    assert.match(words(later).detail, /^Attendance opens on Sat,? 2 Jan at 12:30 pm\.$/);
    assert.equal(words(refusal("not_open")).detail, "Attendance isn't open yet.");
  });

  test("CHK-72 each other reason in the member's words", () => {
    const detail = (reason: RefusalReason, kind: "class" | "pt" = "class") =>
      words(refusal(reason), { ...vinyasa, kind }).detail;
    assert.equal(detail("closed"), "The day of this class has passed.");
    assert.equal(detail("booking_cancelled"), "This booking was cancelled.");
    assert.equal(detail("session_cancelled"), "This class was cancelled.");
    assert.equal(detail("session_cancelled", "pt"), "This session was cancelled.");
    assert.equal(detail("other"), "We couldn't mark your attendance from that scan.");
    // A reason this build does not know is never shown raw.
    assert.equal(detail("not_your_session" as RefusalReason), "We couldn't mark your attendance from that scan.");
  });

  test("CHK-71 a screen reader hears it as one line", () => {
    assert.equal(
      plain(announcement(resultWords(TZ, vinyasa, { kind: "attended", markedAt: NOW }))),
      "Attended. Vinyasa, 1:30 pm. Marked at 1:22 pm. Enjoy your class.",
    );
  });
});
