/** Who is signed in, on both My profile pages. One to a line on a phone, where half a row would break an email. */
export function AccountFacts({ items }: { items: readonly (readonly [label: string, value: string])[] }) {
  return (
    <dl className="grid gap-4 text-sm sm:grid-cols-2 xl:grid-cols-4">
      {items.map(([label, value]) => (
        <div key={label} className="min-w-0">
          <dt className="text-xs text-muted">{label}</dt>
          <dd className="break-words font-medium text-ink">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** A role or a status as the API spells it, as a word of its own: "Admin". */
export const asWord = (value: string) => value.charAt(0).toUpperCase() + value.slice(1);
