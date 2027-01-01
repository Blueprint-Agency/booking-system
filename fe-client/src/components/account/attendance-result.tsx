"use client";

/** What stands in place of the booking QR once the desk's scan is known. */
import { Check, X } from "lucide-react";
import { BTN_SECONDARY } from "@/components/ui/styles";
import { announcement, resultWords, type QrOutcome, type WatchedSession } from "@/lib/qr-attendance";
import { useStudioZone } from "@/components/brand/brand-provider";
import { cn } from "@/lib/utils";

/**
 * The result read out. It stands in the QR view from the moment that opens,
 * empty, since a screen reader says only what changes in a region it knows.
 */
export function AttendanceAnnouncement({ session, outcome }: { session?: WatchedSession; outcome: QrOutcome | null }) {
  const tz = useStudioZone();
  return (
    <p role="status" className="sr-only">
      {session && outcome ? announcement(resultWords(tz, session, outcome)) : ""}
    </p>
  );
}

export function AttendanceResult({
  session,
  outcome,
  onDone,
  onShowAgain,
  tone,
}: {
  session: WatchedSession;
  outcome: QrOutcome;
  onDone: () => void;
  onShowAgain: () => void;
  /** `paper`: black on white, beside the full-screen QR, which no studio theme tints. */
  tone: "paper" | "card";
}) {
  const tz = useStudioZone();
  const { title, detail, note } = resultWords(tz, session, outcome);
  const attended = outcome.kind === "attended";
  const Icon = attended ? Check : X;

  return (
    <div
      data-testid="attendance-result"
      data-outcome={attended ? "attended" : "not_marked"}
      className="flex w-full flex-col items-center text-center"
    >
      <span
        aria-hidden
        className={cn(
          "celebrate-pop flex h-28 w-28 shrink-0 items-center justify-center rounded-full text-white",
          attended ? "bg-green" : "bg-error",
        )}
      >
        <Icon className="h-14 w-14" strokeWidth={3} />
      </span>
      <h2 className={cn("mt-6 text-3xl font-extrabold", tone === "card" && "text-ink")}>{title}</h2>
      <p className={cn("mt-3 break-words text-base", tone === "card" && "text-ink")}>{detail}</p>
      <p className={cn("mt-1 text-base", tone === "paper" ? "text-black/70" : "text-muted")}>{note}</p>
      <button
        type="button"
        onClick={(e) => {
          e.preventDefault();
          if (attended) onDone();
          else onShowAgain();
        }}
        className={cn(BTN_SECONDARY, "mt-8 min-w-[9rem]", tone === "paper" && "border-black/30 text-black hover:border-black")}
      >
        {attended ? "Done" : "Show my QR again"}
      </button>
    </div>
  );
}
