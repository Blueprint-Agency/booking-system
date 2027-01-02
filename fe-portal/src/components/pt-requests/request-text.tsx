/** What somebody wrote, across an opened row: too long for one of its `Facts`. */
export function RequestText({ label, children }: { label: string; children: string | null }) {
  if (!children) return null;
  return (
    <dl className="max-w-prose text-sm">
      <dt className="text-xs text-muted">{label}</dt>
      <dd className="whitespace-pre-line break-words text-ink">{children}</dd>
    </dl>
  );
}
