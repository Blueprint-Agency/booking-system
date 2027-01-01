"use client";
import { Suspense, type ReactNode } from "react";
import { useSearchParams } from "next/navigation";
import {
  ContentLoading,
  DataTable,
  EmptyState,
  ListCount,
  LoadFailure,
  Pagination,
  RowAction,
  RowActions,
  TableCard,
  tabPanelProps,
  UnderlineTabs,
  usePaged,
} from "@/components/ui";
import { ALL_ENTITIES, filterByEntity, showEntityFilter } from "@/lib/entities";
import type { ListRead } from "@/lib/use-list";
import { EntityFilter, type EntityFilterState } from "./entity-filter";

export type Stage = "active" | "archived";

/** A cell shown only where the table has room for every column, and what says the same where it has not. */
export const ROOMY = "hidden @[900px]:block";
export const FOLDED = "@[900px]:hidden";

interface StagedListProps<T> {
  /** What the list holds, as the page names it: "Class packages". */
  label: string;
  /** Its rows, in the plural: "packages". */
  noun: string;
  list: Pick<ListRead<T[]>, "data" | "failed" | "reload">;
  /** Narrows the list by Entity, where there is more than one. */
  entity?: EntityFilterState;
  /** The headings and the rows. */
  children: (rows: T[], stage: Stage) => ReactNode;
}

/**
 * A list of things the studio sells, in two tabs: Active, and Archived. The tab
 * is in the address (`?view=archived`), so a page opened from a row leads back to it.
 */
export function StagedList<T extends { status: Stage; entityId?: string | null }>(props: StagedListProps<T>) {
  // `useSearchParams` needs a Suspense boundary above it.
  return (
    <Suspense fallback={null}>
      <Stages {...props} />
    </Suspense>
  );
}

function Stages<T extends { status: Stage; entityId?: string | null }>({
  label,
  noun,
  list: { data, failed, reload },
  entity,
  children,
}: StagedListProps<T>) {
  const stage: Stage = useSearchParams().get("view") === "archived" ? "archived" : "active";
  const picked = entity?.value ?? ALL_ENTITIES;
  const kept = data && filterByEntity(data, picked);
  const active = kept?.filter((r) => r.status === "active");
  const archived = kept?.filter((r) => r.status === "archived");
  const shown = stage === "active" ? active : archived;
  const { visible, pagination } = usePaged(shown ?? [], `${stage} ${picked}`);
  const what = `the ${label[0].toLowerCase()}${label.slice(1)}`;

  function open(next: Stage) {
    const url = new URL(window.location.href);
    if (next === "active") url.searchParams.delete("view");
    else url.searchParams.set("view", next);
    window.history.replaceState(null, "", url);
  }

  return (
    <>
      <UnderlineTabs
        id="stages"
        label={label}
        value={stage}
        onChange={open}
        onPage
        tabs={[
          { value: "active", label: "Active", count: active?.length },
          { value: "archived", label: "Archived", count: archived?.length },
        ]}
      />
      <div {...tabPanelProps("stages", stage)} className="pt-4 md:pt-5">
        {entity && showEntityFilter(entity.entities) && (
          <div className="mb-2">
            <EntityFilter {...entity} />
            <div className="mt-2">
              <ListCount onClear={picked === ALL_ENTITIES ? undefined : () => entity.onChange(ALL_ENTITIES)}>
                {shown && <span>{shown.length === 1 ? `1 ${noun.slice(0, -1)}` : `${shown.length} ${noun}`}</span>}
              </ListCount>
            </div>
          </div>
        )}
        {failed && shown && (
          <LoadFailure what={what} variant="inline" detail="Showing what loaded earlier." onRetry={reload} className="mb-4" />
        )}
        {!shown ? (
          failed ? (
            <TableCard>
              <LoadFailure what={what} onRetry={reload} />
            </TableCard>
          ) : (
            <ContentLoading label={`Loading ${what}`} />
          )
        ) : shown.length === 0 ? (
          <EmptyState
            title={
              picked !== ALL_ENTITIES
                ? "Nothing matches these filters."
                : stage === "active"
                  ? `No ${noun} yet.`
                  : `No archived ${noun}.`
            }
          />
        ) : (
          // How wide `StagedActions` is, for a table's columns: an archived row can also be deleted.
          <TableCard className={stage === "active" ? "[--actions:9.5rem]" : "[--actions:13.5rem]"}>
            <DataTable label={label}>{children(visible, stage)}</DataTable>
            <Pagination {...pagination} noun={noun} />
          </TableCard>
        )}
      </div>
    </>
  );
}

/** What can be done to a row of a `StagedList` that has no page of its own. */
export function StagedActions({
  name,
  status,
  onEdit,
  onArchive,
  onRestore,
  onDelete,
}: {
  name: string;
  status: Stage;
  onEdit: () => void;
  onArchive: () => void;
  onRestore: () => void;
  /** Left out where it can't be deleted yet. */
  onDelete?: () => void;
}) {
  return (
    <RowActions>
      <RowAction onClick={onEdit} aria-label={`Edit ${name}`}>
        Edit
      </RowAction>
      {status === "active" ? (
        <RowAction onClick={onArchive} aria-label={`Archive ${name}`}>
          Archive
        </RowAction>
      ) : (
        <RowAction onClick={onRestore} aria-label={`Restore ${name}`}>
          Restore
        </RowAction>
      )}
      {onDelete && (
        <RowAction danger onClick={onDelete} aria-label={`Delete ${name}`}>
          Delete
        </RowAction>
      )}
    </RowActions>
  );
}
