import type { ReactNode } from "react";
import { Cell, ColumnHead, WIDE } from "@/components/ui";

/**
 * The columns every table on the Bookings tab shares, so they line up down the
 * page: Customer, Class, Date and time, Location, then the table's own (Status,
 * Why it's here, Dismissed, Difference) and its actions. Where six don't fit,
 * the date and the location stand under the class.
 */
export const CLASSPASS_COLUMNS =
  // The date's column holds its longest, one of another year: "Wed 30 Dec 2026, 10:30pm".
  "@[640px]:grid-cols-[minmax(0,1fr)_minmax(0,1.25fr)_minmax(0,1.25fr)_12rem] @[1040px]:grid-cols-[minmax(0,1.05fr)_minmax(0,1.1fr)_12.5rem_minmax(0,0.85fr)_minmax(0,1.4fr)_12rem]";

/** A phone's `RowActions` under a name that opens: in line with it, past its arrow. */
export const UNDER_NAME = "@max-[640px]:ml-2.5";

/** The headings of `ClassCells`. */
export function ClassHeads() {
  return (
    <>
      <ColumnHead>Class</ColumnHead>
      <ColumnHead className="hidden @[1040px]:flex">Date and time</ColumnHead>
      <ColumnHead className="hidden @[1040px]:flex">Location</ColumnHead>
    </>
  );
}

/** Which class a row is about, one fact to a column. A phone's row says it under the name instead. */
export function ClassCells({
  name,
  when,
  where,
  note,
}: {
  name: ReactNode;
  when: string | null;
  where: string | null | undefined;
  /** Said under the class. */
  note?: string | null;
}) {
  return (
    <>
      <Cell className={WIDE}>
        {name || "–"}
        <div className="text-xs text-muted @[1040px]:hidden">
          {when && <p>{when}</p>}
          {where && <p>{where}</p>}
        </div>
        {note && <p className="text-xs text-muted">{note}</p>}
      </Cell>
      <Cell className="hidden @[1040px]:block">{when || "–"}</Cell>
      <Cell className="hidden @[1040px]:block">{where || "–"}</Cell>
    </>
  );
}
