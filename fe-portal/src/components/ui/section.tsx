import { useId, type ReactNode } from "react";
import { cn } from "@/lib/utils";

/** A named part of a page: its title, what acts on that part alone, then a `TableCard` or a card. */
export function Section({
  title,
  aside,
  children,
  className,
}: {
  title: string;
  /** At the title's end: a `FilterSelect`, a button. */
  aside?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  const id = useId();
  return (
    <section aria-labelledby={id} className={cn("min-w-0", className)}>
      <div className="mb-1 flex min-h-9 flex-wrap items-center justify-between gap-x-4 gap-y-2 md:mb-3">
        <h2 id={id} className="min-w-0 break-words text-base font-semibold text-ink">
          {title}
        </h2>
        {aside && <div className="flex flex-wrap items-center gap-2.5">{aside}</div>}
      </div>
      {children}
    </section>
  );
}
