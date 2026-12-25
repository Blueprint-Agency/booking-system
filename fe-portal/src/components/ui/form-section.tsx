import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

export interface FormSectionProps {
  title: string;
  /** Beside the title: a switch, a badge. */
  aside?: ReactNode;
  children?: ReactNode;
  className?: string;
}

/**
 * One card of a settings or edit page: its name, then its fields. Given the
 * room, the name sits beside the fields instead of above them. It answers to
 * its own width and not the window's, because the sidebar collapses.
 */
export function FormSection({ title, aside, children, className }: FormSectionProps) {
  const fields = children != null;
  return (
    <section className={cn("@container rounded-xl border border-border bg-card p-4 shadow-soft sm:p-6", className)}>
      <div className={cn("grid gap-x-10 gap-y-4", fields && "@[760px]:grid-cols-[14rem_minmax(0,1fr)]")}>
        <header
          className={cn(
            "flex min-w-0 items-center justify-between gap-4",
            fields && "@[760px]:flex-col @[760px]:items-start @[760px]:justify-start",
          )}
        >
          <h2 className="min-w-0 text-base font-semibold text-ink">{title}</h2>
          {aside}
        </header>
        {fields && <div className="min-w-0 space-y-4">{children}</div>}
      </div>
    </section>
  );
}

/**
 * A form's fields side by side, as many to a row as fit, so that no box is a
 * screen wide. A field that needs the row (an address, a message) takes it with
 * `col-span-full`.
 */
export function FieldGrid({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div className={cn("grid grid-cols-[repeat(auto-fill,minmax(min(100%,18rem),1fr))] gap-4", className)}>
      {children}
    </div>
  );
}
