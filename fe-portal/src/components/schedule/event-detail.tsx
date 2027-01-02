"use client";
// What every timetable entry's page is made of — a class, a private session, a
// workshop, a corporate session — on the Admin's Schedule and the Instructor's
// alike, so the two show one page with different actions on it.

import { ContentLoading, PageHeader, TableCard } from "@/components/ui";
import type { ClassDifficulty } from "@/lib/schedule";
import { STATUS } from "@/lib/status";
import type { EventState } from "@/types";

/** Where the page's back link goes: the timetable it was opened from. */
export interface DetailBack {
  href: string;
  label: string;
}

export const DIFFICULTY_LABEL: Record<ClassDifficulty, string> = {
  general: "All levels",
  beginner: "Beginner",
  intermediate: "Intermediate",
  advanced: "Advanced",
};

/** The Status a Details card reads. That it is cancelled is a tag beside the page's name as well. */
export const stateLabel = (state: EventState): string => STATUS[state].label;

/** The Details card: a grid of read-only label/value pairs, and what can be done to the whole session. */
export function DetailSection({
  title = "Details",
  action,
  children,
}: {
  /** Null where the page has said it already, as on a tab of that name. */
  title?: string | null;
  action?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <section className="mb-part rounded-xl border border-border bg-card p-4 sm:p-5 md:mb-6">
      {(title || action) && (
        <div className="mb-3 flex md:mb-4 flex-wrap items-center justify-between gap-2">
          {title && <h2 className="text-base font-semibold text-ink">{title}</h2>}
          {action && <div className="-mr-3 ml-auto">{action}</div>}
        </div>
      )}
      <dl className="grid grid-cols-2 gap-x-4 gap-y-3 md:gap-x-6 md:gap-y-4 lg:grid-cols-3 2xl:grid-cols-4">{children}</dl>
    </section>
  );
}

/** One label/value pair of a Details card. */
export function DetailField({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-muted">{label}</dt>
      <dd className="mt-0.5 break-words text-sm font-medium text-ink">{value}</dd>
      {sub && <dd className="mt-0.5 break-words text-xs text-muted">{sub}</dd>}
    </div>
  );
}

/** `title` is what the page is about before its own name is known: "Class". */
export function LoadingDetail({ back, title }: { back: DetailBack; title: string }) {
  return (
    <div>
      <PageHeader back={back} title={title} />
      <ContentLoading label={`Loading the ${title.toLowerCase()}`} />
    </div>
  );
}

export function ErrorDetail({ back, title, message }: { back: DetailBack; title: string; message: string }) {
  return (
    <div>
      <PageHeader back={back} title={title} />
      <TableCard>
        <p role="alert" className="px-6 py-6 text-center md:py-10 text-sm text-ink">
          {message}
        </p>
      </TableCard>
    </div>
  );
}
