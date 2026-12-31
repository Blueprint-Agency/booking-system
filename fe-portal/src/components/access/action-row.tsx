import type { LucideIcon } from "lucide-react";
import { Loader2 } from "lucide-react";
import { cn } from "@/lib/utils";

/** One action in a card's list of them: the whole row is the button. */
export function ActionRow({
  icon: Icon,
  label,
  hint,
  danger,
  busy,
  expanded,
  onClick,
}: {
  icon: LucideIcon;
  label: string;
  hint?: string;
  danger?: boolean;
  /** Its work is under way: the icon spins and it cannot be pressed again. */
  busy?: boolean;
  /** For a row that opens something beneath it. */
  expanded?: boolean;
  onClick: () => void;
}) {
  const Shown = busy ? Loader2 : Icon;
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={busy}
      aria-expanded={expanded}
      className={cn(
        // The ring is inset: the card clips anything drawn outside a row.
        "flex min-h-[44px] w-full items-center gap-3 px-4 py-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent disabled:opacity-60 sm:px-5",
        danger ? "hover:bg-error/5" : "hover:bg-paper",
      )}
    >
      <Shown className={cn("h-4 w-4 shrink-0", danger ? "text-error" : "text-muted", busy && "animate-spin")} />
      <span className="min-w-0">
        <span className={cn("block text-sm font-medium", danger ? "text-error" : "text-ink")}>{label}</span>
        {hint && <span className="block text-xs text-muted">{hint}</span>}
      </span>
    </button>
  );
}
