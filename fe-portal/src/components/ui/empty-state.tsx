import type { ReactNode } from "react";
import { TableCard } from "./data-table";

export interface EmptyStateProps {
  /** One sentence: "No rooms yet." */
  title: string;
  /** Only where the way on is not already on the page. */
  action?: ReactNode;
  /** Inside a card already, so it draws none of its own. */
  bare?: boolean;
  /** TRANSITION: drawn by nothing, and gone once every page has moved over. */
  icon?: unknown;
  description?: string;
  cta?: unknown;
}

/** A list with nothing in it: one quiet sentence where its rows would be. */
export function EmptyState({ title, action, bare }: EmptyStateProps) {
  const line = (
    <div className="px-6 py-10 text-center text-sm text-muted">
      <p>{title}</p>
      {action && <div className="mt-3">{action}</div>}
    </div>
  );
  return bare ? line : <TableCard>{line}</TableCard>;
}
