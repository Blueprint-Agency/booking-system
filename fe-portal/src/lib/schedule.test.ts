import test from "node:test";
import assert from "node:assert";
import {
  CLASS_CANCEL_CONFIRM,
  cancelClass,
  changedTimes,
  checkedInCancelLines,
  checkedInRefusal,
  classCancelLines,
  scheduleErrorMessage,
  fetchCorporateSession,
  patchClass,
} from "./schedule";
import { atLocalTime } from "./local-day";
import { seriesErrorMessage } from "./series";
import { manualSessionErrorMessage } from "./pt-manual";
import { ApiError, type Api } from "./api";

// The studio's zone, which a clash sentence reads its time in.
const SG = "Asia/Singapore";

// A clash is one code for both subjects, and the backend says who is taken by
// what — that sentence is the whole point, so it must survive to the screen.
test("a scheduling clash shows the backend's specific sentence", () => {
  assert.strictEqual(
    scheduleErrorMessage(
      new ApiError(409, {
        error: "schedule_conflict",
        subject: "instructor",
        message: "Anya is already booked — a class on 1 Jan, 18:00–19:00.",
      }),
      "Save failed",
      SG,
    ),
    "Anya is already booked — a class on 1 Jan, 18:00–19:00.",
  );
});

// Schedule classes switched off while the page was open: the next create, series
// or cancel says it is a setting, not an HTTP status.
test("STF-35 a missing Instructor Permission reads as ask an admin, on every schedule call", () => {
  const refused = new ApiError(403, { error: "forbidden_permission", required: "schedule_classes" });
  const copy = "You do not have permission for this. Ask an admin.";
  assert.strictEqual(scheduleErrorMessage(refused, "Failed to create class", SG), copy);
  assert.strictEqual(seriesErrorMessage(refused, "Couldn't preview the dates", SG), copy);
});

// ...and if it ever arrives without one, the code still explains itself.
test("a clash with no message falls back to the code's copy", () => {
  assert.strictEqual(
    scheduleErrorMessage(new ApiError(409, { error: "schedule_conflict" }), "Save failed", SG),
    "That room or instructor is already booked for an overlapping time.",
  );
});

test("a known code is explained without a status", () => {
  assert.strictEqual(
    scheduleErrorMessage(new ApiError(400, { error: "room_location_mismatch" }), "Save failed", SG),
    "That room belongs to a different location.",
  );
});

test("CORP-25 a corporate session already cancelled, or a request not on the schedule, is refused in a sentence", () => {
  assert.strictEqual(
    scheduleErrorMessage(new ApiError(404, { error: "not_found_or_already_cancelled" }), "Failed", SG),
    "This corporate session has already been cancelled. Reload the page to see where it stands.",
  );
  assert.strictEqual(
    scheduleErrorMessage(new ApiError(400, { error: "corporate_request_not_scheduled" }), "Failed", SG),
    "This request isn't on the schedule any more, so it can't be marked attended. Reload the page to see where it stands.",
  );
});

// An edit that would move a class into the past, or end it before it starts,
// is refused in words the admin can act on, not a status.
test("an edit into the past or with inverted times is explained without a status", () => {
  assert.strictEqual(
    scheduleErrorMessage(new ApiError(400, { error: "starts_at_in_past" }), "Save failed", SG),
    "A class can't be moved to a time that has already passed. Pick a date and start time still to come.",
  );
  assert.strictEqual(
    scheduleErrorMessage(new ApiError(400, { error: "ends_at_must_be_after_starts_at" }), "Save failed", SG),
    "End time must be after start time.",
  );
});

// An unknown code still says which action failed, in the caller's words.
test("an unknown code falls back to the named action", () => {
  assert.strictEqual(
    scheduleErrorMessage(new ApiError(500, { error: "kaboom" }), "Failed to create class", SG),
    "Failed to create class (HTTP 500).",
  );
  assert.strictEqual(scheduleErrorMessage(new ApiError(500, null), "Save failed", SG), "Save failed (HTTP 500).");
});

test("PT-145 scheduling, moving or creating a private session after its package's expiry shows the backend's sentence, and its own copy without one, never a status", () => {
  const sentence =
    "The package paying for this session ends at 9:00 am on Tue 24 Nov 2026. Choose a time no later than that.";
  const withSentence = new ApiError(409, { error: "package_expires_before_session", message: sentence });
  const bare = new ApiError(409, { error: "package_expires_before_session" });
  const copy = "The package paying for this session runs out before that time. Choose an earlier time.";
  assert.strictEqual(scheduleErrorMessage(withSentence, "Couldn't schedule", SG), sentence);
  assert.strictEqual(manualSessionErrorMessage(withSentence, SG), sentence);
  assert.strictEqual(scheduleErrorMessage(bare, "Couldn't schedule", SG), copy);
  assert.strictEqual(manualSessionErrorMessage(bare, SG), copy);
});

test("TEN-138 an edit form sends a start or end only when its date or time was changed, so a class held at the second 02:30 of a fall-back day does not move an hour on another edit", () => {
  const SYDNEY = "Australia/Sydney";
  // 5 April 2026: Sydney's clocks go back from 03:00 to 02:00, so 02:30 happens twice.
  // Stored at the second 02:30 (AEST, 16:30 UTC on the 4th), to 03:30 (AEST, 17:30 UTC).
  const stored = { starts_at: "2026-04-04T16:30:00.000Z", ends_at: "2026-04-04T17:30:00.000Z" };
  const form = { date: "2026-04-05", startTime: "02:30", endTime: "03:30" };
  assert.deepStrictEqual(changedTimes(SYDNEY, stored, form), {});
  // The wall time alone cannot tell the two 02:30s, so the first would be sent if it were re-derived.
  assert.strictEqual(atLocalTime(SYDNEY, form.date, form.startTime).toISOString(), "2026-04-04T15:30:00.000Z");
  // Changing one time sends that one.
  assert.deepStrictEqual(changedTimes(SYDNEY, stored, { ...form, endTime: "04:30" }), {
    ends_at: "2026-04-04T18:30:00.000Z",
  });
  assert.deepStrictEqual(changedTimes(SYDNEY, stored, { ...form, startTime: "03:00" }), {
    starts_at: "2026-04-04T17:00:00.000Z",
  });
  // Changing the date moves both.
  assert.deepStrictEqual(changedTimes(SYDNEY, stored, { ...form, date: "2026-04-12" }), {
    starts_at: "2026-04-11T16:30:00.000Z",
    ends_at: "2026-04-11T17:30:00.000Z",
  });
  // A class read at another studio's clock is a different wall time, so it counts as changed there.
  assert.ok("starts_at" in changedTimes(SG, stored, form));
});

test("CXL-70 cancelling a class promises no credit back to a refunded package", () => {
  assert.strictEqual(
    CLASS_CANCEL_CONFIRM,
    "Cancel this class? Every attendee's booking is cancelled, and the credits each one spent go back to their package, unless that package has been refunded.",
  );
});

test("CXL-72 the cancel-class dialog counts who is booked and waiting, and says where the credits go", () => {
  const admin = classCancelLines("admin", 8, 2);
  assert.strictEqual(admin[0], "8 members are booked on it. 2 members are on its waitlist and will be taken off.");
  assert.ok(admin.includes(CLASS_CANCEL_CONFIRM));
  assert.strictEqual(admin.at(-1), "This can't be undone.");
  assert.strictEqual(classCancelLines("instructor", 1, 1).at(0), "1 member is booked on it. 1 member is on its waitlist and will be taken off.");
  assert.strictEqual(classCancelLines("instructor", 1, 0).at(-1), "This can't be undone. All admins are told.");
  // Nobody booked: no credits to speak of.
  assert.deepStrictEqual(classCancelLines("admin", 0, 0), ["Nobody is booked on it.", "This can't be undone."]);
});

test("CXL-84 cancelling a started class with people checked in says how many, that credits go back and that the instructor is not owed, and only then acknowledges it", async () => {
  const refused = new ApiError(409, { error: "class_has_check_ins", checked_in: 3 });
  assert.strictEqual(checkedInRefusal(refused), 3);
  assert.strictEqual(checkedInRefusal(new ApiError(409, { error: "class_completed" })), null);
  assert.deepStrictEqual(checkedInCancelLines("admin", 3), [
    "This class has started and 3 members are marked attended.",
    "They get their credits back, as everyone booked does.",
    "The instructor will not be owed pay for this class.",
  ]);
  assert.deepStrictEqual(checkedInCancelLines("instructor", 1), [
    "This class has started and 1 member is marked attended.",
    "They get their credits back, as everyone booked does.",
    "You will not be owed pay for this class.",
  ]);

  const sent: unknown[] = [];
  const api = { post: async (path: string, body: unknown) => void sent.push([path, body]) } as unknown as Api;
  await cancelClass(api, "c1", { role: "admin", reason: "", checkedIn: null });
  await cancelClass(api, "c1", { role: "admin", reason: "", checkedIn: 3 });
  await cancelClass(api, "c1", { role: "instructor", reason: "unwell", checkedIn: 3 });
  assert.deepStrictEqual(sent, [
    ["/portal/admin/schedule/classes/c1/cancel", {}],
    ["/portal/admin/schedule/classes/c1/cancel", { allow_checked_in: true, checked_in: 3 }],
    ["/portal/instructor/schedule/classes/c1/cancel", { reason: "unwell", allow_checked_in: true, checked_in: 3 }],
  ]);
});

test("SCH-95 moving a class past the end of a package that paid for a seat asks staff once, and saves again only on yes", async () => {
  const sent: unknown[] = [];
  const refused = new ApiError(409, { error: "packages_end_before_class", message: "It ends before the new time for: Ana." });
  const api = {
    patch: async (_path: string, body: { allow_ended_packages?: boolean }) => {
      sent.push(body);
      if (!body.allow_ended_packages) throw refused;
      return "saved";
    },
  } as unknown as Api;
  const move = { starts_at: "2031-05-01T09:00:00.000Z" };

  const asked: string[] = [];
  assert.strictEqual(await patchClass(api, "c1", move, (m) => asked.push(m) > 0), "saved");
  assert.deepStrictEqual(asked, ["It ends before the new time for: Ana. Move it anyway?"]);
  assert.deepStrictEqual(sent, [move, { ...move, allow_ended_packages: true }]);

  sent.length = 0;
  await assert.rejects(patchClass(api, "c1", move, () => false), (e) => e === refused);
  assert.strictEqual(sent.length, 1);

  // Any other refusal is nobody's to wave through.
  const other = new ApiError(409, { error: "class_ongoing" });
  const failing = { patch: async () => Promise.reject(other) } as unknown as Api;
  await assert.rejects(patchClass(failing, "c1", move, () => assert.fail("asked")), (e) => e === other);
});

test("a thrown non-response is a network error", () => {
  assert.strictEqual(scheduleErrorMessage(new TypeError("fetch failed"), "Save failed", SG), "Network error");
});

// The corporate read is the odd envelope on this surface; callers get the row.
test("the corporate session envelope is unwrapped", async () => {
  const api = {
    get: async (path: string) => {
      assert.strictEqual(path, "/portal/admin/corporate-sessions/s1");
      return { corporate_session: { id: "s1", client_name: "Acme" } };
    },
  } as unknown as Api;
  assert.strictEqual((await fetchCorporateSession(api, "s1")).client_name, "Acme");
});
