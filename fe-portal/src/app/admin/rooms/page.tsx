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
  Dialog,
  DialogFooter,
  EmptyState,
  Input,
  Label,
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
} from "@/components/ui";
import { useBusy, useRowBusy } from "@/lib/use-busy";
import { useList } from "@/lib/use-list";
import { useWorkspace } from "@/lib/workspace-context";
import { ApiError } from "@/lib/api";
import { refusalMessage } from "@/lib/refusal-message";

interface ApiRoom {
  id: string;
  location_id: string;
  name: string;
  capacity: number;
  archived_at: string | null;
}

interface Room {
  id: string;
  locationId: string;
  name: string;
  capacity: number;
  archivedAt: string | null;
}

function fromApi(r: ApiRoom): Room {
  return {
    id: r.id,
    locationId: r.location_id,
    name: r.name,
    capacity: r.capacity,
    archivedAt: r.archived_at,
  };
}

type DialogState =
  | { kind: "create" }
  | { kind: "edit"; room: Room }
  | null;

type View = "active" | "archived";

export default function RoomsPage() {
  const { api, accessibleLocations, activeLocationId } = useWorkspace();
  const [dialog, setDialog] = useState<DialogState>(null);
  const [view, setView] = useState<View>("active");
  const { run } = useRowBusy();

  const activeLocationName = accessibleLocations.find((l) => l.id === activeLocationId)?.name;

  // Each location has its own rooms.
  const {
    data: rooms,
    failed,
    reload,
    setData: setRooms,
  } = useList(
    `rooms-${activeLocationId}`,
    async (api) => {
      const params: Record<string, string> = { include_archived: "true" };
      if (activeLocationId) params.location_id = activeLocationId;
      const data = await api.get<{ rooms: ApiRoom[] }>("/portal/admin/rooms", params);
      return data.rooms.map(fromApi);
    },
    { scope: "rooms" },
  );

  async function handleSave(input: {
    id: string | null;
    locationId: string;
    name: string;
    capacity: number;
  }) {
    if (!api) return;
    try {
      if (input.id) {
        await api.patch(`/portal/admin/rooms/${input.id}`, {
          name: input.name,
          capacity: input.capacity,
        });
      } else {
        await api.post("/portal/admin/rooms", {
          location_id: input.locationId,
          name: input.name,
          capacity: input.capacity,
        });
      }
      setDialog(null);
      await reload();
      toast.success("Room saved.");
    } catch (err) {
      if (err instanceof ApiError) {
        const body = err.body as { error?: string } | null;
        const code = body?.error ?? "";
        if (code === "location_archived") {
          toast.error("That location is archived — pick an active one.");
          return;
        }
        if (err.status === 409) {
          toast.error("A room with that name already exists at this location.");
          return;
        }
        toast.error(refusalMessage(err, `Save failed (HTTP ${err.status}).`));
      } else {
        toast.error("Save failed.");
      }
    }
  }

  async function toggleArchive(room: Room) {
    if (!api) return;
    try {
      if (room.archivedAt) {
        await api.post(`/portal/admin/rooms/${room.id}/unarchive`);
        await reload();
        toast.success("Room restored.");
        return;
      }
      await api.post(`/portal/admin/rooms/${room.id}/archive`);
      await reload();
      toast.success("Room archived.");
    } catch (err) {
      if (err instanceof ApiError) {
        const body = err.body as { error?: string } | null;
        if (body?.error === "room_in_use") {
          toast.error("In use — booked by upcoming classes, workshops, or PT sessions. Reschedule those first.");
          return;
        }
        toast.error(`${room.archivedAt ? "Restore" : "Archive"} failed (HTTP ${err.status}).`);
      } else {
        toast.error(`${room.archivedAt ? "Restore" : "Archive"} failed.`);
      }
    }
  }

  async function handleDelete(room: Room) {
    if (!api) return;
    try {
      await api.del(`/portal/admin/rooms/${room.id}`);
      setRooms((prev) => prev && prev.filter((r) => r.id !== room.id));
      toast.success("Room deleted.");
    } catch (err) {
      if (err instanceof ApiError) {
        const body = err.body as { error?: string; message?: string } | null;
        toast.error(body?.message ?? body?.error ?? `Delete failed (HTTP ${err.status}).`);
      } else {
        toast.error("Delete failed.");
      }
    }
  }

  const active = rooms?.filter((r) => !r.archivedAt);
  const archived = rooms?.filter((r) => r.archivedAt);
  const shown = view === "active" ? active : archived;

  return (
    <div>
      <PageHeader
        title="Rooms"
        actions={
          <Button onClick={() => setDialog({ kind: "create" })} disabled={!activeLocationId}>
            Add room
          </Button>
        }
        overTabs
      />
      <UnderlineTabs
        id="rooms"
        label="Rooms"
        value={view}
        onChange={setView}
        onPage
        tabs={[
          { value: "active", label: "Active", count: active?.length },
          { value: "archived", label: "Archived", count: archived?.length },
        ]}
      />

      <div {...tabPanelProps("rooms", view)} className="pt-4 md:pt-5">
        {failed && shown && (
          <LoadFailure what="the rooms" variant="inline" detail="Showing what loaded earlier." onRetry={reload} className="mb-4" />
        )}
        {!shown ? (
          failed ? (
            <TableCard>
              <LoadFailure what="the rooms" onRetry={reload} />
            </TableCard>
          ) : (
            <ContentLoading label="Loading the rooms" />
          )
        ) : shown.length === 0 ? (
          <EmptyState title={view === "active" ? "No rooms yet." : "No archived rooms."} />
        ) : (
          <RoomTable
            key={view}
            rooms={shown}
            onEdit={(room) => setDialog({ kind: "edit", room })}
            onArchive={(room) => void run(room.id, () => toggleArchive(room))}
            onDelete={
              view === "archived"
                ? (room) =>
                    void run(room.id, () => handleDelete(room), {
                      title: `Delete ${room.name}?`,
                      body: "It can’t be brought back.",
                      action: "Delete",
                    })
                : undefined
            }
          />
        )}
      </div>

      {dialog && activeLocationId && (
        <RoomDialog
          room={dialog.kind === "edit" ? dialog.room : null}
          locationId={activeLocationId}
          locationName={activeLocationName ?? ""}
          onSave={handleSave}
          onClose={() => setDialog(null)}
        />
      )}
    </div>
  );
}

const COLUMNS = "@[640px]:grid-cols-[minmax(0,1fr)_7rem_15rem]";

function RoomTable({
  rooms,
  onEdit,
  onArchive,
  onDelete,
}: {
  rooms: Room[];
  onEdit: (room: Room) => void;
  /** Archives an active room, and brings an archived one back. */
  onArchive: (room: Room) => void;
  onDelete?: (room: Room) => void;
}) {
  const { visible, pagination } = usePaged(rooms);
  return (
    <TableCard>
      <DataTable label="Rooms">
        <TableHead columns={COLUMNS}>
          <ColumnHead>Room</ColumnHead>
          <ColumnHead end>Capacity</ColumnHead>
          <ActionsHead />
        </TableHead>
        {visible.map((room) => (
          <TableRow key={room.id} columns={COLUMNS}>
            <Cell className="font-semibold">{room.name}</Cell>
            <Cell end>
              <span className={`${NARROW} text-muted`}>Capacity </span>
              {room.capacity}
            </Cell>
            <RowActions>
              <RowAction onClick={() => onEdit(room)} aria-label={`Edit ${room.name}`}>
                Edit
              </RowAction>
              <RowAction
                onClick={() => onArchive(room)}
                aria-label={`${room.archivedAt ? "Restore" : "Archive"} ${room.name}`}
              >
                {room.archivedAt ? "Restore" : "Archive"}
              </RowAction>
              {onDelete && (
                <RowAction danger onClick={() => onDelete(room)} aria-label={`Delete ${room.name}`}>
                  Delete
                </RowAction>
              )}
            </RowActions>
          </TableRow>
        ))}
      </DataTable>
      <Pagination {...pagination} noun="rooms" />
    </TableCard>
  );
}

function RoomDialog({
  room,
  locationId,
  locationName,
  onSave,
  onClose,
}: {
  room: Room | null;
  locationId: string;
  locationName: string;
  onSave: (input: {
    id: string | null;
    locationId: string;
    name: string;
    capacity: number;
  }) => Promise<void>;
  onClose: () => void;
}) {
  const [busy, run] = useBusy();
  const [name, setName] = useState(room?.name ?? "");
  const [capacity, setCapacity] = useState(String(room?.capacity ?? 20));

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const cap = Number(capacity);
    if (!Number.isInteger(cap) || cap < 1) {
      toast.error("Capacity must be a whole number of at least 1.");
      return;
    }
    void run(() =>
      onSave({
        // Edits keep the room's own location; new rooms land in the active workspace.
        id: room?.id ?? null,
        locationId: room?.locationId ?? locationId,
        name: name.trim(),
        capacity: cap,
      }),
    );
  }

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()} title={room ? "Edit room" : "Add room"} busy={busy}>
      <form className="space-y-4" onSubmit={handleSubmit}>
        <div className="space-y-1.5">
          <Label>Location</Label>
          <div className="rounded-md border border-border bg-paper px-3 py-2 text-sm text-muted max-md:flex max-md:min-h-11 max-md:items-center">
            {locationName || "–"}
          </div>
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="room-name">Name</Label>
          <Input
            id="room-name"
            required
            autoFocus
            maxLength={120}
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g. Studio A, Main Hall"
          />
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="room-capacity">Capacity</Label>
          <Input
            id="room-capacity"
            required
            type="number"
            min={1}
            step={1}
            value={capacity}
            onChange={(e) => setCapacity(e.target.value)}
          />
        </div>

        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button type="submit" disabled={busy}>{room ? "Save" : "Add"}</Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}
