import type { ReactNode } from "react";
import { TableCard } from "./data-table";

export interface EmptyStateProps {
  /** One sentence: "No rooms yet." */
  title: string;
  /** Only where the way on is not already on the page. */
  action?: ReactNode;
  /** Inside a card already, so it draws none of its own. */
  bare?: boolean;}

/** A list with nothing in it: one quiet sentence where its rows would be. */
export function EmptyState({ title, action, bare }: EmptyStateProps) {
  const line = (
    <div className="px-6 py-6 text-center text-sm text-muted md:py-10">
      <p>{title}</p>
      {action && <div className="mt-3">{action}</div>}
    </div>
  );
  return bare ? line : <TableCard>{line}</TableCard>;
}
