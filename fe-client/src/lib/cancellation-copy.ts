/**
 * What a member is told about cancelling, worded from the studio's own policy.
 *
 * The rule these sentences describe is the backend's
 * (`be/src/services/policy/evaluate-cancellation.ts`), and it is not the one a
 * member would guess:
 *
 *   - A class can be cancelled until it starts. Inside its window the cancel
 *     is a **late cancellation**: it goes through and the credit is not
 *     returned.
 *   - In time, the credit (or PT session) comes back while the member is under
 *     the cap on cancellations per cycle — or always, when the studio has
 *     switched the cap off. Over it, the cancel still goes through and the
 *     credit is lost.
 *   - A class the studio moved to another time after the member booked it is
 *     free to cancel until it starts, window and cap or not, and that cancel
 *     does not count toward the cap.
 *   - A scheduled PT session cannot be cancelled inside its window at all — the
 *     server refuses.
 *   - An Unlimited booking cost nothing, so nothing comes back — the place is
 *     freed. It still counts toward the cap.
 *   - A PT request that is still pending always returns its sessions.
 *
 * Pure functions of the policy, so each sentence can be tested against the
 * numbers that produce it. Nothing here says "refund": a credit coming back to
 * a package is not money coming back to a card.
 */

/** The studio's cancellation rules, as `GET /public/cancellation-policy` states them. */
export interface CancellationPolicy {
  class_window_hours: number;
  pt_window_hours: number;
  /** Off: every cancel made in time returns, and nothing is said of a cap. */
  cancel_cap_enabled: boolean;
  cancel_cap_count: number;
  cancel_cap_cycle_days: number;
}

/** What cancelling one class booking would do now, as `GET /me/bookings/:id` previews it. */
export interface CancelPreview {
  /** Inside the class's window: a late cancellation. */
  late: boolean;
  /** Whether the credits spent come back. */
  credit_back: boolean;
  /** They would come back to a package that has ended, and so can't be used. Sent only when so. */
  package_ended?: boolean;
  /** Credits the booking spent — 0 on an Unlimited Plan. */
  credits: number;
  unlimited: boolean;
}

const HOUR_MS = 3_600_000;

const plural = (n: number, one: string, many = `${one}s`) =>
  `${n} ${n === 1 ? one : many}`;

/** "24 hours", "1 hour". */
function hoursText(hours: number): string {
  return plural(hours, "hour");
}

/**
 * Can a member still cancel this PT session themselves? The same comparison
 * the server makes — at or before `start − window` is in time — so the button
 * never offers a cancel the server will refuse.
 */
export function canStillCancel(
  startsAt: string | Date,
  windowHours: number,
  now: number = Date.now(),
): boolean {
  return now <= new Date(startsAt).getTime() - windowHours * HOUR_MS;
}

/** Can a member still cancel this class? Until it starts, late or not. */
export function canCancelClass(startsAt: string | Date, now: number = Date.now()): boolean {
  return now < new Date(startsAt).getTime();
}

/**
 * Can the member cancel this class booking here? Not one made on ClassPass:
 * that is cancelled in the ClassPass app, whose cancellation reaches the
 * studio, and the server refuses it here. Nor one they are checked in to, or
 * marked a no-show on, which staff may do before it starts. Otherwise until it starts.
 */
export function memberCanCancel(
  b: { state: string; starts_at: string | Date; source?: "direct" | "classpass"; check_in_state?: string },
  now: number = Date.now(),
): boolean {
  return (
    b.state !== "cancelled" &&
    b.source !== "classpass" &&
    b.check_in_state !== "attended" &&
    b.check_in_state !== "no_show" &&
    canCancelClass(b.starts_at, now)
  );
}

/** Said where a cancel would be, or was refused, once the member is marked attended. */
export const CHECKED_IN_CANCEL_LINE = "You're marked as attended for this class, so it can't be cancelled.";

/** Shown on an upcoming ClassPass booking in place of Cancel. */
export const CLASSPASS_CANCEL_LINE = "Booked on ClassPass. To cancel, cancel it in the ClassPass app.";

/** Is a cancel now inside the class's window — a late cancellation? */
export function isLate(cancelDeadline: string | Date, now: number = Date.now()): boolean {
  return now > new Date(cancelDeadline).getTime();
}

/** Does the studio limit how many cancellations return the credit? */
function capped(policy: CancellationPolicy): boolean {
  return policy.cancel_cap_enabled;
}

/** "3 cancellations every 30 days", "1 cancellation every day". */
function capText(policy: CancellationPolicy): string {
  const cycle =
    policy.cancel_cap_cycle_days === 1
      ? "day"
      : `${policy.cancel_cap_cycle_days} days`;
  return `${plural(policy.cancel_cap_count, "cancellation")} every ${cycle}`;
}

/** How late a member may cancel, as the end of a sentence about `what`. */
function deadline(windowHours: number, what: string): string {
  return windowHours === 0
    ? `any time before ${what} starts`
    : `up to ${hoursText(windowHours)} before ${what} starts`;
}

/** Whether a credit or session comes back, for one that `thing` names. */
function comesBack(policy: CancellationPolicy, thing: string): string {
  if (!capped(policy)) return `You'll get your ${thing} back.`;
  if (policy.cancel_cap_count === 0) {
    return `Cancelling doesn't return your ${thing}.`;
  }
  return (
    `You'll get your ${thing} back if you haven't used up your cancellations this cycle ` +
    `(${capText(policy)}). Otherwise you lose the ${thing}.`
  );
}

/** " It counts toward your 3 cancellations every 30 days." — or nothing, with no cap. */
function countsToward(policy: CancellationPolicy | null, still = false): string {
  if (!policy || !capped(policy) || policy.cancel_cap_count === 0) return "";
  return ` It ${still ? "still " : ""}counts toward your ${capText(policy)}.`;
}

/** Stated where a member books a class, before they do. */
export function classBookingPolicy(policy: CancellationPolicy): string {
  const windowHours = policy.class_window_hours;
  if (capped(policy) && policy.cancel_cap_count === 0) {
    return "You can cancel a class any time before it starts. Cancelling doesn't return the credit.";
  }
  const when = `Cancel a class ${deadline(windowHours, "it")} and your credit comes back`;
  const inTime = capped(policy)
    ? `${when}, for up to ${capText(policy)}; after that, cancelling doesn't return it.`
    : `${when}.`;
  // With no window there is no "later": every cancel before the start is in time.
  if (windowHours === 0) return inTime;
  return `${inTime} Cancelling later is a late cancellation: allowed until the class starts, but the credit isn't returned.`;
}

/**
 * What cancelling the booking about to be made would do, on the confirm sheet.
 * Every class is judged by the studio's one window, so a class already inside
 * it says so plainly: the general rule reads as if the credit could still come
 * back. An Unlimited Plan spends no credit, so none is said to be lost.
 * `unlimited` is null while no package is picked, which reads the general rule.
 */
export function classBookingNotice(
  policy: CancellationPolicy,
  cls: { starts_at: string | Date; credit_cost: number },
  unlimited: boolean | null,
  now: number = Date.now(),
): string {
  const windowHours = policy.class_window_hours;
  const late = windowHours > 0 && !canStillCancel(cls.starts_at, windowHours, now);
  if (unlimited) {
    const when = late
      ? `This class starts within ${hoursText(windowHours)}, so cancelling this booking would be a late cancellation.`
      : windowHours === 0
        ? "You can cancel any time before it starts."
        : `Cancel ${deadline(windowHours, "it")} to avoid a late cancellation.`;
    const counts =
      capped(policy) && policy.cancel_cap_count > 0 ? ` Cancelling still counts toward your ${capText(policy)}.` : "";
    return `${when} Your Unlimited plan isn't charged a credit for it, so there's none to lose.${counts}`;
  }
  if (late && unlimited === false && cls.credit_cost > 0) {
    const spent = cls.credit_cost === 1 ? "credit" : plural(cls.credit_cost, "credit");
    return `This class starts within ${hoursText(windowHours)}, so cancelling this booking won't return your ${spent}.`;
  }
  return classBookingPolicy(policy);
}

/**
 * One line of the schedule's policy notice: a bold `label`, an optional
 * `when` in brackets after it, then `text` — "**Cancelling** (at least 24
 * hours before class): you get your credit back."
 */
export interface PolicyPoint {
  label: string;
  when?: string;
  text: string;
}

const NO_SHOW: PolicyPoint = { label: "No-show", text: "you may lose the credit." };

/**
 * The studio's own rule on refunds and transfers, from `tenant_settings.copy`:
 * its words or none, so a studio that has set nothing shows no line.
 */
export const PURCHASES_COPY_KEY = "policy.purchases";

/**
 * The schedule's Studio policy notice: the same rule as `classBookingPolicy`,
 * then no-shows, then the studio's own `purchases` rule where it has one. One
 * fact per line, each readable at a glance. A late cancel and a no-show "may"
 * lose the credit: an Unlimited Plan spends none, and staff can return one.
 */
export function classPolicyPoints(policy: CancellationPolicy, purchases = ""): PolicyPoint[] {
  const points = [...cancellingPoints(policy), NO_SHOW];
  if (purchases) points.push({ label: "Purchases", text: purchases });
  return points;
}

function cancellingPoints(policy: CancellationPolicy): PolicyPoint[] {
  const windowHours = policy.class_window_hours;
  if (capped(policy) && policy.cancel_cap_count === 0) {
    return [{ label: "Cancelling", text: "you can cancel any time before class starts, but you won't get your credit back." }];
  }
  const points: PolicyPoint[] =
    windowHours === 0
      ? [{ label: "Cancelling", when: "any time before class starts", text: "you get your credit back." }]
      : [
          { label: "Cancelling", when: `at least ${hoursText(windowHours)} before class`, text: "you get your credit back." },
          { label: "Late cancellation", when: `under ${hoursText(windowHours)} before class`, text: "you may lose the credit." },
        ];
  if (capped(policy)) {
    const cycle = policy.cancel_cap_cycle_days === 1 ? "a day" : `every ${policy.cancel_cap_cycle_days} days`;
    points.push({
      label: "Limit",
      text: `${plural(policy.cancel_cap_count, "cancellation")} ${cycle}. Past that, you lose the credit even if you cancel early.`,
    });
  }
  return points;
}

/** The warning before a member confirms a late cancel of a class they paid a credit for. */
export const LATE_CANCEL_LINE = "This is a late cancellation — your credit won't be returned.";

/**
 * The studio's class window, alone — the class detail's line, where the cap
 * is not the point. "Cancel up to 12 hours before it starts."
 */
export function classCancelWindowLine(windowHours: number): string {
  return `Cancel ${deadline(windowHours, "it")}.`;
}

/**
 * Does the booking hold no credit a cancel could return? One with no package
 * recorded (`package_kind` null), as an imported booking can be, or a class
 * that cost none. An Unlimited Plan's booking is one too, with words of its own.
 */
export function spentNothing(b: { package_kind: string | null; credits_used: number }): boolean {
  return b.package_kind === null || b.credits_used === 0;
}

/** What comes back, for a cancel that returns it: usable, or to a package the studio moved the class past the end of. */
function creditBackLine({ credits, package_ended }: CancelPreview): string {
  if (!package_ended) return `You'll get your ${plural(credits, "credit")} back.`;
  const [goes, it] = credits === 1 ? ["goes", "it"] : ["go", "them"];
  return `Your ${plural(credits, "credit")} ${goes} back to a package that has ended, so you can't use ${it} again.`;
}

/**
 * The class cancel dialog: what this cancellation will cost the member.
 *
 * `preview` is the server's own answer for this booking, cap and window
 * included; without it (still loading, or the read failed) the dialog states
 * the whole rule instead. `nothingSpent` (`spentNothing`) is what the booking
 * itself says, so that rule never promises a credit that will not come.
 */
export function classCancelNotice(
  policy: CancellationPolicy | null,
  wasUnlimited: boolean,
  preview: CancelPreview | null = null,
  classMoved = false,
  nothingSpent = false,
): string {
  if (classMoved) {
    if (preview ? preview.unlimited : wasUnlimited) {
      return `${CLASS_MOVED_LINE} Your Unlimited Plan wasn't charged for this class, so there's nothing to return.`;
    }
    return preview?.credit_back ? `${CLASS_MOVED_LINE} ${creditBackLine(preview)}` : CLASS_MOVED_LINE;
  }
  if (preview?.unlimited || (!preview && wasUnlimited)) {
    const late = preview?.late ? "This is a late cancellation. " : "";
    return `${late}This frees your place. Your Unlimited Plan wasn't charged for this class, so there's nothing to return.${countsToward(policy, true)}`;
  }
  if (nothingSpent) {
    const late = preview?.late ? "This is a late cancellation. " : "";
    return `${late}This frees your place. There's no credit to return for this booking.${countsToward(policy, true)}`;
  }
  if (preview) {
    if (preview.late) return LATE_CANCEL_LINE;
    if (preview.credit_back) {
      return `${creditBackLine(preview)}${countsToward(policy)}`;
    }
    // In time and nothing back: over the cap, or a cap of none.
    if (policy && policy.cancel_cap_count === 0) return "Cancelling doesn't return your credit.";
    return policy
      ? `You've used up your cancellations this cycle (${capText(policy)}), so your credit won't be returned.`
      : "You've used up your cancellations this cycle, so your credit won't be returned.";
  }
  if (!policy) {
    return "Whether your credit comes back depends on the studio's cancellation policy.";
  }
  return classBookingPolicy(policy);
}

/** After a class cancel succeeds: did the credit come back, and if not, why? */
export function classCancelResult(
  outcome: string,
  credits: number,
  late: boolean,
  packageEnded = false,
): { tone: "ok" | "warn"; text: string } {
  if (outcome === "credit_returned") {
    const n = credits || 1;
    if (packageEnded) {
      const [its, it] = n === 1 ? ["its", "it"] : ["their", "them"];
      return {
        tone: "warn",
        text: `Booking cancelled · ${plural(n, "credit")} returned, but ${its} package has ended, so you can't use ${it}.`,
      };
    }
    return { tone: "ok", text: `Booking cancelled · ${plural(n, "credit")} returned.` };
  }
  // Over the cap the server says `forfeited` even of a booking that spent nothing: no credit was lost.
  if (outcome === "forfeited" && credits > 0) {
    return {
      tone: "warn",
      text: late
        ? "Booking cancelled · a late cancellation, so the credit wasn't returned."
        : "Booking cancelled · the credit wasn't returned, because you've used up your cancellations this cycle.",
    };
  }
  return { tone: "ok", text: "Booking cancelled." };
}

// ── The Cancelled tab ──────────────────────────────────────────
//
// A cancelled booking's own lines — who and when, where the credit went — are
// worded once, by the backend's cancellation summary
// (`be/src/services/bookings/cancellation-summary.ts`), the same sentences
// staff read, and each read sends them as `who_line` and `outcome_line`.

/** Who cancelled, as the backend's cancellation summary says. */
export type CancelledBy = "member" | "studio";

/** Who ended a PT request or seat: to a 2on1 partner, the host's cancel is the host's. */
export type PtCancelledBy = CancelledBy | "host";

/** The class overlay's standing line for a cancelled booking. */
export function cancelledStanding(by: CancelledBy): string {
  return by === "studio" ? "The studio cancelled this booking" : "You cancelled this booking";
}

/**
 * The line on an upcoming booking: until when a cancel is in time, or that it
 * no longer is. `when` is the deadline as the page formats times.
 */
export function cancelDeadlineLine(late: boolean, when: string): string {
  return late ? "Cancelling now is a late cancellation." : `Cancel by ${when} to avoid a late cancellation.`;
}

/** Said of a booking whose class the studio moved to another time: no window, no cap. */
export const CLASS_MOVED_LINE = "The studio changed the time, so you can cancel free until it starts.";

/** The cancellation line of one upcoming class booking, on its card and its overlay. */
export function bookingCancelLine(
  b: { cancel_deadline: string | Date; class_moved?: boolean },
  when: string,
  now: number = Date.now(),
): string {
  return b.class_moved ? CLASS_MOVED_LINE : cancelDeadlineLine(isLate(b.cancel_deadline, now), when);
}

/** The line shown instead of "Cancel" once a PT session is inside its window. */
export function cancelClosed(windowHours: number): string {
  return `Cancellation closed · within ${hoursText(windowHours)} of start`;
}

/** The server refused a PT cancel because the window had passed. */
export function windowRefusal(kind: "class" | "session", windowHours: number): string {
  return (
    `This ${kind} starts within ${hoursText(windowHours)}, so it can no longer be ` +
    `cancelled in the app. Please contact the studio.`
  );
}

/** The PT cancel prompt, for a request still pending or a session already scheduled. */
export function ptCancelPrompt(
  status: "pending" | "scheduled",
  policy: CancellationPolicy | null,
): string {
  if (status === "pending") {
    return "Cancel this request? The sessions it held come back to your package.";
  }
  if (!policy) {
    return "Cancel this session? Whether it comes back depends on the studio's cancellation policy.";
  }
  return `Cancel this session? ${comesBack(policy, "session")}`;
}

/** The footnote under the PT list: the whole rule, once. */
export function ptPolicyNote(policy: CancellationPolicy | null): string {
  const pending = "A pending request always returns its sessions when you cancel it.";
  if (!policy) {
    return `${pending} A scheduled session follows the studio's cancellation policy.`;
  }
  const when = `A scheduled session can be cancelled ${deadline(policy.pt_window_hours, "it")}; after that, please contact the studio.`;
  const back = !capped(policy)
    ? "Its session comes back."
    : policy.cancel_cap_count === 0
      ? "Cancelling a scheduled session doesn't return it."
      : `Its session comes back for up to ${capText(policy)}; after that, a cancelled session is lost.`;
  return `${pending} ${when} ${back}`;
}

/** After a PT cancel succeeds: did the session come back? */
export function ptCancelResult(
  outcome: "session_returned" | "forfeited" | "n_a",
  sessions: number,
): { tone: "ok" | "warn"; text: string } {
  if (outcome === "session_returned") {
    return {
      tone: "ok",
      text: `Cancelled · ${plural(sessions, "session")} returned to your package.`,
    };
  }
  if (outcome === "forfeited") {
    return {
      tone: "warn",
      text: "Cancelled · the session wasn't returned, because you've used up your cancellations this cycle.",
    };
  }
  return { tone: "ok", text: "Cancelled." };
}
