/**
 * Instructor Pay as a scheduling form sends it. Pay is optional when an admin
 * schedules (be/docs/adr/0008-instructor-pay-is-optional-when-scheduling.md): a
 * blank field leaves that instructor Unpriced, and an admin prices them later
 * from Finance's Needs pay filter.
 */

/** Shown under the main instructor's pay field wherever a session is scheduled. */
export const PAY_OPTIONAL_HINT = "Leave blank to set it later in Finance.";

/**
 * A pay field's text → the API's `pay_sgd`. Blank is Unpriced (`null`), never
 * S$0 — "not decided yet" must not read as "paid nothing". A typed 0 is a price.
 */
export function payOrNull(text: string): number | null {
  const t = text.trim();
  return t === "" ? null : Number(t);
}

/** Who is on a session and what each is paid, as a form holds it: pay is the field's text. */
export interface RosterDraft {
  mainInstructorId: string;
  mainPay: string;
  supporting: { instructorId: string; pay: string }[];
}

/** The parts of a roster a save sends. Each is absent where nobody changed it. */
export interface RosterEdit {
  main?: string;
  mainPay?: number | null;
  supporting?: { instructor_id: string; pay_sgd?: number | null }[];
}

/**
 * What of the roster a save sends: only what was edited since the form was
 * filled from `stored`. The backend leaves what is absent as it is, so pay set
 * in Finance while the form was open is not put back to what the form opened with.
 */
export function rosterEdit(typed: RosterDraft, stored: RosterDraft): RosterEdit {
  const edit: RosterEdit = {};
  const newMain = typed.mainInstructorId !== stored.mainInstructorId;
  if (newMain) edit.main = typed.mainInstructorId;
  // Pay is recorded per person: a new main instructor starts unpriced unless
  // the amount the form shows beside them goes too.
  if (newMain || typed.mainPay !== stored.mainPay) edit.mainPay = payOrNull(typed.mainPay);

  if (JSON.stringify(typed.supporting) !== JSON.stringify(stored.supporting)) {
    const payBefore = new Map(stored.supporting.map((s) => [s.instructorId, s.pay]));
    // The list replaces the stored one, but a pay left out keeps what is recorded.
    edit.supporting = typed.supporting.map((s) => ({
      instructor_id: s.instructorId,
      ...(payBefore.get(s.instructorId) === s.pay ? {} : { pay_sgd: payOrNull(s.pay) }),
    }));
  }
  return edit;
}
