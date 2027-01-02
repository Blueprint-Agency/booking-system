"use client";
import { useState } from "react";
import { toast } from "sonner";
import {
  ActionsHead,
  Button,
  Cell,
  ColumnHead,
  ContentLoading,
  DataTable,
  EmptyState,
  LoadFailure,
  NARROW,
  PageHeader,
  Pagination,
  RowAction,
  RowActions,
  TableCard,
  TableHead,
  TableRow,
  tabPanelProps,
  UnderlineTabs,
  usePaged,
  WIDE,
} from "@/components/ui";
import { LocationFormDialog } from "@/components/locations/location-form-dialog";
import { useLocationArchive } from "@/components/locations/use-location-archive";
import { runsStudio } from "@/lib/staff-role";
import { useRowBusy } from "@/lib/use-busy";
import { useFullLocations, useWorkspace } from "@/lib/workspace-context";
import { ApiError } from "@/lib/api";
import { cn } from "@/lib/utils";
import type { Location } from "@/types";

export default function LocationsPage() {
  const {
    role,
    api,
    manageableLocations: locations,
    locationsStatus,
    retryLocations,
    addLocation,
    updateLocation,
    refresh,
  } = useWorkspace();
  useFullLocations();
  const [editing, setEditing] = useState<Location | null>(null);
  const [creating, setCreating] = useState(false);
  const [view, setView] = useState<"active" | "archived">("active");
  const toggleArchive = useLocationArchive();
  const { run } = useRowBusy();

  const loaded = locationsStatus === "loaded";
  const active = loaded ? locations.filter((l) => !l.archivedAt) : undefined;
  const archived = loaded ? locations.filter((l) => l.archivedAt) : undefined;
  const shown = view === "active" ? active : archived;

  async function handleSave(loc: Location) {
    if (editing) {
      await updateLocation(loc);
      toast.success("Location updated.");
    } else {
      await addLocation(loc);
      toast.success("Location added.");
    }
    setEditing(null);
    setCreating(false);
  }

  async function handleDelete(loc: Location) {
    if (!api) return;
    try {
      await api.del(`/portal/admin/locations/${loc.id}`);
      await refresh();
      toast.success("Location deleted.");
    } catch (err) {
      if (err instanceof ApiError) {
        const body = err.body as { error?: string; message?: string } | null;
        toast.error(body?.message ?? body?.error ?? `Delete failed (HTTP ${err.status}).`);
      } else {
        toast.error("Delete failed.");
      }
    }
  }

  if (!runsStudio(role)) {
    return (
      <div>
        <PageHeader title="Locations" />
        <EmptyState title="Only admins can manage studio locations." />
      </div>
    );
  }

  return (
    <div>
      <PageHeader
        title="Locations"
        actions={<Button onClick={() => setCreating(true)}>Add location</Button>}
        overTabs
      />
      <UnderlineTabs
        id="locations"
        label="Locations"
        value={view}
        onChange={setView}
        onPage
        tabs={[
          { value: "active", label: "Active", count: active?.length },
          { value: "archived", label: "Archived", count: archived?.length },
        ]}
      />

      <div {...tabPanelProps("locations", view)} className="pt-4 md:pt-5">
        {!shown ? (
          locationsStatus === "failed" ? (
            <TableCard>
              <LoadFailure
                what="the studio's locations, archived ones included"
                detail="Nothing can be edited until they load."
                onRetry={() => retryLocations()}
              />
            </TableCard>
          ) : (
            <ContentLoading label="Loading the locations" />
          )
        ) : shown.length === 0 ? (
          <EmptyState title={view === "active" ? "No locations yet." : "No archived locations."} />
        ) : (
          <LocationTable
            key={view}
            locations={shown}
            onEdit={view === "active" ? setEditing : undefined}
            onArchive={toggleArchive}
            onDelete={
              view === "archived"
                ? (loc) =>
                    void run(loc.id, () => handleDelete(loc), {
                      title: `Delete ${loc.name}?`,
                      body: "It can’t be brought back.",
                      action: "Delete",
                    })
                : undefined
            }
          />
        )}
      </div>

      {(creating || editing) && (
        <LocationFormDialog
          location={editing}
          onSave={handleSave}
          onClose={() => {
            setCreating(false);
            setEditing(null);
          }}
        />
      )}
    </div>
  );
}

const COLUMNS =
  "@[640px]:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)_8rem_9.5rem] @[900px]:grid-cols-[minmax(0,1fr)_minmax(0,1.6fr)_9rem_10rem]";

function LocationTable({
  locations,
  onEdit,
  onArchive,
  onDelete,
}: {
  locations: Location[];
  onEdit?: (loc: Location) => void;
  /** Archives an active location, and brings an archived one back. */
  onArchive: (loc: Location) => void;
  onDelete?: (loc: Location) => void;
}) {
  const { visible, pagination } = usePaged(locations);
  return (
    <TableCard>
      <DataTable label="Locations">
        <TableHead columns={COLUMNS}>
          <ColumnHead>Location</ColumnHead>
          <ColumnHead>Address</ColumnHead>
          <ColumnHead>Phone</ColumnHead>
          <ActionsHead />
        </TableHead>
        {visible.map((loc) => {
          const where = (
            <>
              {loc.address && <p>{loc.address}</p>}
              {loc.gmapsUrl && (
                <a
                  href={loc.gmapsUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-label={`Open map of ${loc.name}`}
                  className="inline-flex items-center rounded-sm text-xs font-medium text-accent hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent pointer-coarse:min-h-tap"
                >
                  Open map
                </a>
              )}
            </>
          );
          return (
            <TableRow key={loc.id} columns={COLUMNS}>
              <Cell className="col-span-2 @[640px]:col-span-1">
                <p className="font-semibold">{loc.name}</p>
                <div className={cn(NARROW, "text-xs text-muted")}>
                  {where}
                  {loc.phone && <p>{loc.phone}</p>}
                </div>
              </Cell>
              <Cell className={WIDE}>{loc.address || loc.gmapsUrl ? where : "–"}</Cell>
              <Cell className={WIDE}>{loc.phone || "–"}</Cell>
              <RowActions>
                {onEdit && (
                  <RowAction onClick={() => onEdit(loc)} aria-label={`Edit ${loc.name}`}>
                    Edit
                  </RowAction>
                )}
                <RowAction
                  onClick={() => onArchive(loc)}
                  aria-label={`${loc.archivedAt ? "Restore" : "Archive"} ${loc.name}`}
                >
                  {loc.archivedAt ? "Restore" : "Archive"}
                </RowAction>
                {onDelete && (
                  <RowAction danger onClick={() => onDelete(loc)} aria-label={`Delete ${loc.name}`}>
                    Delete
                  </RowAction>
                )}
              </RowActions>
            </TableRow>
          );
        })}
      </DataTable>
      <Pagination {...pagination} noun="locations" />
    </TableCard>
  );
}
