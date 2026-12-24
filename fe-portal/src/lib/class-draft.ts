// What the class page's Edit class form holds, and what a re-read of the class
// does to it. The page re-reads itself while it is open, so a form being typed
// in must not be put back to what is stored.

import { localDay } from "@/lib/local-day";
import { draftFromRule, type PackageRuleDraft } from "@/lib/package-rule";
import type { ScheduleClassDetail } from "@/lib/schedule";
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

/** Whether staff have changed anything since the form was filled from `filledFrom`. */
export function draftEdited(timezone: string, typed: ClassDraft, filledFrom: EditableClass): boolean {
  const stored = classDraft(timezone, filledFrom);
  return (Object.keys(stored) as (keyof ClassDraft)[]).some(
    (k) => JSON.stringify(typed[k]) !== JSON.stringify(stored[k]),
  );
}
