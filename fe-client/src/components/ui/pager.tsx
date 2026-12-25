const STEP = "min-h-[44px] rounded-full px-4 font-semibold text-accent-deep disabled:text-muted";

/** "Newer · Page 2 of 5 · Older", under a list that reads newest first. Nothing while it all fits on one page. */
export function Pager({
  label,
  page,
  pages,
  onChange,
}: {
  /** What the pages are of, for a screen reader: "Receipt pages". */
  label: string;
  page: number;
  pages: number;
  onChange: (page: number) => void;
}) {
  if (pages <= 1) return null;
  return (
    <nav aria-label={label} className="mt-4 flex items-center justify-between text-sm">
      <button type="button" disabled={page <= 1} onClick={() => onChange(page - 1)} className={STEP}>
        Newer
      </button>
      <span role="status" className="text-muted tabular-nums">
        Page {page} of {pages}
      </span>
      <button type="button" disabled={page >= pages} onClick={() => onChange(page + 1)} className={STEP}>
        Older
      </button>
    </nav>
  );
}
