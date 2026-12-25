// What the class page's Edit class form holds, what a save of it sends, and what
// a re-read of the class does to it. The page re-reads itself while it is open,
// so a form being typed in must not be put back to what is stored.

import { localDay } from "@/lib/local-day";
import { draftFromRule, packageRuleBody, sameRule, type PackageRuleDraft } from "@/lib/package-rule";
import { changedTimes, type ClassPatch, type ScheduleClassDetail } from "@/lib/schedule";
import { localClock } from "@/lib/studio-time";
import type { Capacity } from "@/types";

export interface ClassDraft {
  classTypeId: string;
  mainInstructorId: string;
  mainPay: string;
  supporting: { instructorId: string; pay: string }[];
  locationId: string;
  roomId: string;
  /** The studio's calendar day and wall-clock times. */
  date: string;
  startTime: string;
  endTime: string;
  capacity: Capacity;
  packageRule: PackageRuleDraft;
}

/** The fields of a stored class the form edits. */
export type EditableClass = Pick<
  ScheduleClassDetail,
  | "class_type"
  | "main_instructor_id"
  | "instructor_pay_sgd"
  | "supporting_instructors"
  | "location"
  | "room"
  | "starts_at"
  | "ends_at"
  | "capacity_online"
  | "capacity_waitlist"
  | "capacity_buffer"
  | "package_rule"
>;

const payText = (pay: number | null) => (pay == null ? "" : String(pay));

/** The form as the stored class fills it. */
export function classDraft(timezone: string, c: EditableClass): ClassDraft {
  return {
    classTypeId: c.class_type?.id ?? "",
    mainInstructorId: c.main_instructor_id ?? "",
    mainPay: payText(c.instructor_pay_sgd),
    supporting: c.supporting_instructors.map((s) => ({ instructorId: s.id, pay: payText(s.pay_sgd) })),
    locationId: c.location?.id ?? "",
    roomId: c.room?.id ?? "",
    date: localDay(timezone, c.starts_at),
    startTime: localClock(timezone, c.starts_at),
    endTime: localClock(timezone, c.ends_at),
    capacity: { onlineBooking: c.capacity_online, waitlist: c.capacity_waitlist, buffer: c.capacity_buffer },
    packageRule: draftFromRule(c.package_rule),
  };
}

/**
 * The form once its class has started: who taught it can still be put right, and
 * the pay of someone the edit puts in a place. Everything else, and the pay of
 * whoever keeps their place (set in Finance), reads as stored, whatever was
 * typed before the start.
 */
export function startedClassDraft(timezone: string, typed: ClassDraft, filledFrom: EditableClass): ClassDraft {
  const stored = classDraft(timezone, filledFrom);
  const storedPay = new Map(stored.supporting.map((s) => [s.instructorId, s.pay]));
  return {
    ...stored,
    mainInstructorId: typed.mainInstructorId,
    mainPay: typed.mainInstructorId === stored.mainInstructorId ? stored.mainPay : typed.mainPay,
    supporting: typed.supporting.map((s) => ({ ...s, pay: storedPay.get(s.instructorId) ?? s.pay })),
  };
}

const payAmount = (typed: string) => (typed.trim() === "" ? null : Number(typed));

/**
 * What a save sends: only the fields edited since the form was filled from
 * `filledFrom`. The backend leaves an absent field as it is, so a field another
 * admin changed meanwhile keeps their value, and a class nobody moved here is
 * not announced to its members as moved.
 */
export function classPatch(timezone: string, typed: ClassDraft, filledFrom: EditableClass): ClassPatch {
  const stored = classDraft(timezone, filledFrom);
  const patch: ClassPatch = {
    // Each only when the date or time fields changed it.
    ...changedTimes(timezone, filledFrom, typed),
  };
  if (typed.classTypeId !== stored.classTypeId) patch.class_type_id = typed.classTypeId;
  if (typed.locationId !== stored.locationId) patch.location_id = typed.locationId;
  if (typed.roomId !== stored.roomId) patch.room_id = typed.roomId;

  const newMain = typed.mainInstructorId !== stored.mainInstructorId;
  if (newMain) patch.main_instructor_id = typed.mainInstructorId;
  // Pay is recorded per person: a new main instructor starts unpriced unless
  // the amount the form shows beside them goes too.
  if (newMain || typed.mainPay !== stored.mainPay) patch.instructor_pay_sgd = payAmount(typed.mainPay);

  if (JSON.stringify(typed.supporting) !== JSON.stringify(stored.supporting)) {
    const payBefore = new Map(stored.supporting.map((s) => [s.instructorId, s.pay]));
    // The list replaces the stored one, but a pay left out keeps what is recorded.
    patch.supporting_instructors = typed.supporting.map((s) => ({
      instructor_id: s.instructorId,
      ...(payBefore.get(s.instructorId) === s.pay ? {} : { pay_sgd: payAmount(s.pay) }),
    }));
  }

  // An imported class can already hold more online bookings than its online
  // seats, and resending that number is refused.
  if (typed.capacity.onlineBooking !== stored.capacity.onlineBooking) patch.capacity_online = typed.capacity.onlineBooking;
  if (typed.capacity.waitlist !== stored.capacity.waitlist) patch.capacity_waitlist = typed.capacity.waitlist;
  if (typed.capacity.buffer !== stored.capacity.buffer) patch.capacity_buffer = typed.capacity.buffer;

  // Saving a rule cancels the bookings it no longer accepts.
  if (!sameRule(typed.packageRule, stored.packageRule)) patch.package_rule = packageRuleBody(typed.packageRule);
  return patch;
}

/** Whether staff have changed anything since the form was filled from `filledFrom`. */
export function draftEdited(timezone: string, typed: ClassDraft, filledFrom: EditableClass): boolean {
  const stored = classDraft(timezone, filledFrom);
  return (Object.keys(stored) as (keyof ClassDraft)[]).some(
    (k) => JSON.stringify(typed[k]) !== JSON.stringify(stored[k]),
  );
}
