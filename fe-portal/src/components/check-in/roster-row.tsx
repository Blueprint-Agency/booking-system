"use client";
import { useEffect, useRef } from "react";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui";
import { MARK_BUTTON, UndoButton } from "@/components/check-in/attendance-buttons";
import { RosterMemberDetails } from "@/components/check-in/roster-member-details";
import type { CheckInRosterRow } from "@/lib/check-in";
import { cn } from "@/lib/utils";

/** One member on the check-in desk's roster, and the button that marks them attended. */
export function RosterRow({
  row,
  href,
  busy,
  locked,
  notOpen,
  started,
  onMark,
  onNoShow,
}: {
  row: CheckInRosterRow;
  /** Their profile, opened in a new tab so the desk keeps its place. Null for an Instructor. */
  href: string | null;
  busy: boolean;
  locked: boolean;
  /** Check-in is not open yet: nobody is marked, but a mark can still be taken back. */
  notOpen: boolean;
  /** Every row then keeps room for No-show, so the columns hold as members are marked. */
  started: boolean;
  onMark: (row: CheckInRosterRow, attended: boolean) => void;
  /** Set where this row may be marked a no-show (`offersNoShow`). */
  onNoShow?: (row: CheckInRosterRow) => void;
}) {
  const state = row.check_in_state;

  // Marking swaps the button for its undo, which would drop a keyboard's
  // focus to the top of the page. Hand it on, unless it has gone elsewhere.
  const actions = useRef<HTMLDivElement>(null);
  const tapped = useRef(false);
  useEffect(() => {
    if (!tapped.current) return;
    tapped.current = false;
    if (document.activeElement !== document.body) return;
    actions.current?.querySelector<HTMLElement>("[data-mark-button]")?.focus({ preventScroll: true });
  }, [state]);
  const mark = (attended: boolean) => {
    tapped.current = true;
    onMark(row, attended);
  };

  return (
    <li
      data-testid="check-in-roster-row"
      data-booking-code={row.code}
      data-check-in-state={state}
      aria-label={`${row.name}, ${row.code}`}
      className={cn(
        "flex min-h-[62px] items-center gap-x-2 px-4 py-2 transition-colors @[560px]:gap-x-3 @[560px]:px-5",
        state === "attended" && "bg-sage/5",
      )}
    >
      <RosterMemberDetails
        member={{
          name: row.name,
          photoUrl: row.photo_url,
          code: row.code,
          pkg: row.package,
          coveredBy: row.covered_by,
          source: row.source,
          contact: row.contact,
          seat: row.seat,
          promoted: row.promoted_from_waitlist,
          noShow: state === "no_show",
        }}
        profile={href ? { href, newTab: true } : null}
      />
      <div
        ref={actions}
        className={cn(
          // Stacked on a phone, so the name beside them keeps its room.
          "flex shrink-0 flex-col-reverse items-end",
          // A no-show's two stay stacked: side by side they are wider than every other row's.
          state !== "no_show" && "@[560px]:flex-row @[560px]:items-center @[560px]:justify-end @[560px]:gap-1",
          // Before the start, as wide as a marked member's button, for the same reason.
          started ? "@[560px]:w-[184px]" : "@[680px]:w-[156px]",
        )}
      >
        {onNoShow && (
          <Button
            type="button"
            variant="ghost"
            className={cn(MARK_BUTTON, "text-muted hover:text-ink @[560px]:w-auto")}
            disabled={locked}
            onClick={() => onNoShow(row)}
            data-testid="check-in-no-show"
            aria-label={`Mark ${row.name} as a no-show`}
          >
            No-show
          </Button>
        )}
        {state === "no_show" && (
          <Button
            type="button"
            variant="ghost"
            className={cn(MARK_BUTTON, "text-muted hover:text-ink")}
            disabled={locked}
            onClick={() => mark(false)}
            data-testid="check-in-undo-no-show"
            aria-label={`Undo no-show for ${row.name}`}
          >
            Undo no-show
          </Button>
        )}
        {state === "attended" ? (
          <UndoButton
            name={row.name}
            bookingId={row.booking_id}
            checkedInAt={row.checked_in_at}
            method={row.method}
            busy={busy}
            locked={locked}
            onUndo={() => mark(false)}
          />
        ) : state === "n_a" ? null : (
          <Button
            type="button"
            variant="outline"
            className={MARK_BUTTON}
            disabled={locked || notOpen}
            onClick={() => mark(true)}
            data-testid="check-in-tick"
            data-mark-button
            aria-label={`Mark ${row.name} attended`}
          >
            {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : "Mark attended"}
          </Button>
        )}
      </div>
    </li>
  );
}
