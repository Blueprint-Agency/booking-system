import { cn } from "@/lib/utils";

/** One action in a card's list of them: the whole row is the button. */
export function ActionRow({
  label,
  hint,
  danger,
  busy,
  expanded,
  onClick,
}: {
  label: string;
  hint?: string;
  danger?: boolean;
  /** Its work is under way, which the label says: it cannot be pressed again. */
  busy?: boolean;
  /** For a row that opens something beneath it. */
  expanded?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={busy}
      aria-expanded={expanded}
      className={cn(
        // The ring is inset: the card clips anything drawn outside a row.
        "flex min-h-[44px] w-full items-center px-4 py-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent disabled:opacity-60 md:px-5",
        danger ? "hover:bg-error/5" : "hover:bg-paper",
      )}
    >
      <span className="min-w-0">
        <span className={cn("block text-sm font-medium", danger ? "text-error" : "text-ink")}>{label}</span>
        {hint && <span className="block text-xs text-muted">{hint}</span>}
      </span>
    </button>
  );
}
