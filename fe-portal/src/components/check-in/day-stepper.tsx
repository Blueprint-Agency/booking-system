"use client";
import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { useStudioZone } from "@/components/brand/brand-provider";
import { Link } from "@/components/ui/link";
import { deskHref, type CheckInAudience } from "@/lib/check-in";
import { formatPlainDay, formatShortDay, LATEST_DATE } from "@/lib/formatters";
import { localDay } from "@/lib/local-day";
import { addDays } from "@/lib/studio-time";

const CLOCK_TICK_MS = 30_000;

const ARROW =
  "flex h-full w-[44px] shrink-0 items-center justify-center rounded-lg text-ink hover:bg-paper focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent sm:w-10 pointer-coarse:w-[44px]";

/**
 * The day the Attendance page shows, on the studio's clock: the day before, the
 * day after, and any other from the date between them, which is a date field
 * under its words. Another day has a way back to today beside it.
 */
export function DayStepper({ audience, date }: { audience: CheckInAudience; date: string | null }) {
  const timezone = useStudioZone();
  const router = useRouter();
  // On a clock of its own, so a desk left open past midnight moves to the new day.
  const [today, setToday] = useState(() => localDay(timezone));
  useEffect(() => {
    const clock = window.setInterval(() => setToday(localDay(timezone)), CLOCK_TICK_MS);
    return () => window.clearInterval(clock);
  }, [timezone]);
  const shown = date ?? today;
  const [typed, setTyped] = useState<string | null>(null);
  /** A date being typed a digit at a time keeps the field; one picked from the calendar closes it. */
  const byKeys = useRef(false);

  const path = `/${audience}/check-in`;
  const go = (day: string) => router.replace(deskHref(path, { date: day === today ? null : day }), { scroll: false });

  return (
    <div className="flex min-w-0 items-center gap-x-3 max-sm:order-last max-sm:basis-full">
      <div
        role="group"
        aria-label="Day"
        className="flex h-[46px] items-center rounded-lg border border-border bg-card max-sm:flex-1 lg:h-10 pointer-coarse:h-[46px]"
      >
        <button type="button" aria-label="Previous day" className={ARROW} onClick={() => go(addDays(shown, -1))}>
          <ChevronLeft aria-hidden className="h-4 w-4" />
        </button>
        <div className="relative flex h-full min-w-[136px] flex-1 items-center justify-center">
          <span aria-live="polite" className="whitespace-nowrap px-1.5 text-[14px] font-semibold text-ink">
            {shown === today ? `Today, ${formatPlainDay(shown, "d MMM")}` : formatShortDay(timezone, shown)}
          </span>
          {/* Over the words, and seen in their place while it has the focus. */}
          <input
            type="date"
            aria-label="Choose a day"
            data-testid="check-in-day"
            className="absolute inset-0 h-full w-full cursor-pointer rounded-md bg-card px-2 text-[16px] text-ink opacity-0 focus:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent sm:text-sm pointer-coarse:text-[16px]"
            min="2000-01-01"
            max={LATEST_DATE}
            value={typed ?? shown}
            onClick={(e) => {
              byKeys.current = false;
              try {
                e.currentTarget.showPicker();
              } catch {
                // No picker to open from here: the field is there to type in.
              }
            }}
            onKeyDown={() => {
              byKeys.current = true;
            }}
            onChange={(e) => {
              const next = e.target.value;
              setTyped(next);
              // Only a complete day, not the half-typed years on the way to one.
              if (!next || !e.target.validity.valid) return;
              go(next);
              if (!byKeys.current) e.target.blur();
            }}
            onBlur={() => setTyped(null)}
          />
        </div>
        <button type="button" aria-label="Next day" className={ARROW} onClick={() => go(addDays(shown, 1))}>
          <ChevronRight aria-hidden className="h-4 w-4" />
        </button>
      </div>
      {shown !== today && (
        <Link
          href={path}
          className="inline-flex min-h-[44px] shrink-0 items-center text-[14px] font-medium text-accent hover:underline lg:min-h-0"
        >
          Back to today
        </Link>
      )}
    </div>
  );
}
