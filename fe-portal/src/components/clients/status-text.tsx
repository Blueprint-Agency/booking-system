import { StatusTag } from "@/components/ui";
import { STATUS, type StatusKey } from "@/lib/status";
import { cn } from "@/lib/utils";

/** Settled, so said in plain words. */
const SETTLED: ReadonlySet<StatusKey> = new Set<StatusKey>([
  "paid",
  "refunded",
  "partRefunded",
  "gift",
  "free",
  "attended",
  "noShow",
  "notMarked",
  "expired",
  "usedUp",
  "ended",
]);

/** A status as the customer page says it: a tag only where somebody has something to do about it. */
export function StatusText({ status, className }: { status: StatusKey; className?: string }) {
  if (!SETTLED.has(status)) return <StatusTag status={status} />;
  return <span className={cn(status === "noShow" && "text-error", className)}>{STATUS[status].label}</span>;
}
