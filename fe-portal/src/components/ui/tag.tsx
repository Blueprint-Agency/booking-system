import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

const TONE = {
  /** Done, fine. */
  green: "bg-sage/15 text-sage",
  /** Waiting on someone. */
  amber: "bg-warning/15 text-warning-ink",
  /** Ended or refused. */
  red: "bg-error/15 text-error",
  /** Nothing to do. */
  grey: "bg-warm text-ink",
};

export type TagTone = keyof typeof TONE;

/** A state somebody may need to act on, in a Status column or beside a name. Never a fact, a count or a date. */
export function Tag({ tone, children }: { tone: TagTone; children: ReactNode }) {
  return (
    <span className={cn("inline-flex max-w-full items-center rounded-full px-2 py-0.5 text-label font-medium", TONE[tone])}>{children}</span>
  );
}
