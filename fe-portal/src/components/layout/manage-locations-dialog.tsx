"use client";
import { useState } from "react";
import {
  ActionsHead,
  Button,
  Cell,
  ColumnHead,
  ContentLoading,
  DataTable,
  Dialog,
  EmptyState,
  LoadFailure,
  RowAction,
  RowActions,
  StatusTag,
  TableCard,
  TableHead,
  TableRow,
} from "@/components/ui";
import { useFullLocations, useWorkspace } from "@/lib/workspace-context";
import { LocationFormDialog } from "@/components/locations/location-form-dialog";
import { useLocationArchive } from "@/components/locations/use-location-archive";
import type { Location } from "@/types";

const COLUMNS = "@[640px]:grid-cols-[minmax(0,1fr)_6rem_10rem]";

export function ManageLocationsDialog({ onClose }: { onClose: () => void }) {
  const { manageableLocations: locations, locationsStatus, retryLocations, addLocation, updateLocation } = useWorkspace();
  useFullLocations();
  const [editing, setEditing] = useState<Location | null>(null);
  const [creating, setCreating] = useState(false);
  const toggleArchive = useLocationArchive();

  return (
    <>
      <Dialog open onOpenChange={(o) => !o && onClose()} title="Manage locations">
        <div className="space-y-3">
          {locationsStatus === "failed" ? (
            <TableCard>
              <LoadFailure
                what="the studio's locations, archived ones included"
                detail="Nothing can be edited until they load."
                onRetry={() => retryLocations()}
              />
            </TableCard>
          ) : locationsStatus !== "loaded" ? (
            <ContentLoading label="Loading the locations" className="min-h-32" />
          ) : locations.length === 0 ? (
            <EmptyState title="No locations yet." />
          ) : (
            <TableCard>
              <DataTable label="Locations">
                <TableHead columns={COLUMNS}>
                  <ColumnHead>Location</ColumnHead>
                  <ColumnHead>Status</ColumnHead>
                  <ActionsHead />
                </TableHead>
                {locations.map((loc) => (
                  <TableRow key={loc.id} columns={COLUMNS}>
                    <Cell>
                      <p className="font-semibold">{loc.name}</p>
                      {loc.address && <p className="text-xs text-muted">{loc.address}</p>}
                    </Cell>
                    <Cell>{loc.archivedAt && <StatusTag status="archived" />}</Cell>
                    <RowActions>
                      <RowAction onClick={() => setEditing(loc)} aria-label={`Edit ${loc.name}`}>
                        Edit
                      </RowAction>
                      <RowAction
                        onClick={() => toggleArchive(loc)}
                        aria-label={`${loc.archivedAt ? "Restore" : "Archive"} ${loc.name}`}
                      >
                        {loc.archivedAt ? "Restore" : "Archive"}
                      </RowAction>
                    </RowActions>
                  </TableRow>
                ))}
              </DataTable>
            </TableCard>
          )}
          <div className="flex justify-end">
            <Button onClick={() => setCreating(true)}>Add location</Button>
          </div>
        </div>
      </Dialog>
      {creating && (
        <LocationFormDialog
          location={null}
          onClose={() => setCreating(false)}
          onSave={async (loc) => {
            await addLocation(loc);
            setCreating(false);
          }}
        />
      )}
      {editing && (
        <LocationFormDialog
          location={editing}
          onClose={() => setEditing(null)}
          onSave={async (loc) => {
            await updateLocation(loc);
            setEditing(null);
          }}
        />
      )}
    </>
  );
}
