"use client";
import { useState } from "react";
import { ArrowDown, ArrowUp } from "lucide-react";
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
  RowAction,
  RowActions,
  TableCard,
  TableHead,
  TableRow,
  WIDE,
} from "@/components/ui";
import { useBusy, useRowBusy } from "@/lib/use-busy";
import { useList } from "@/lib/use-list";
import { useWorkspace } from "@/lib/workspace-context";
import {
  entityFromApi,
  entityRefusal,
  moveInOrder,
  postEntity,
  readEntities,
  slugFromName,
  usageSentence,
  type ApiEntity,
  type Entity,
} from "@/lib/entities";
import { cn } from "@/lib/utils";

const COLUMNS = "@[640px]:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_15rem]";

type DialogState = { kind: "create" } | { kind: "edit"; entity: Entity } | null;

export default function EntitiesPage() {
  const { api } = useWorkspace();
  const {
    data: entities,
    failed,
    reload,
    setData: setEntities,
  } = useList("entities", (api) => readEntities(api), { scope: "entities" });
  const [moving, runMove] = useBusy();
  const { isBusy: archiving, run } = useRowBusy();
  const [dialog, setDialog] = useState<DialogState>(null);
  const only = entities?.length === 1;
  // An order names every entity, so none is sent while another order, or an archive, is on its way.
  const orderHeld = moving || !!entities?.some((e) => archiving(e.id));

  async function handleSave(input: { id: string | null; name: string; slug: string }) {
    if (!api) return;
    try {
      if (input.id) {
        const was = entities?.find((e) => e.id === input.id);
        await api.patch(`/portal/admin/entities/${input.id}`, {
          ...(input.name !== was?.name ? { name: input.name } : {}),
          ...(input.slug !== was?.slug ? { slug: input.slug } : {}),
        });
      } else {
        await postEntity(api, { name: input.name, ...(input.slug ? { slug: input.slug } : {}) });
      }
      setDialog(null);
      await reload();
      toast.success("Entity saved.");
    } catch (err) {
      toast.error(entityRefusal(err, "Save failed."));
    }
  }

  async function move(index: number, direction: "up" | "down") {
    if (!api || !entities) return;
    const ids = moveInOrder(
      entities.map((e) => e.id),
      index,
      direction,
    );
    try {
      const data = await api.put<{ entities: ApiEntity[] }>("/portal/admin/entities/order", { ids });
      setEntities(data.entities.map(entityFromApi));
    } catch (err) {
      toast.error(entityRefusal(err, "Couldn't change the order."));
      await reload();
    }
  }

  function archive(entity: Entity) {
    const holding = usageSentence(entity.inUse);
    if (holding) {
      toast.error(`Still in use by ${holding}. Move them to another entity first.`);
      return;
    }
    void run(
      entity.id,
      async () => {
        if (!api) return;
        try {
          await api.post(`/portal/admin/entities/${entity.id}/archive`);
          await reload();
          toast.success("Entity archived.");
        } catch (err) {
          toast.error(entityRefusal(err, "Archive failed."));
        }
      },
      { title: `Archive ${entity.name}?`, body: "Members will no longer see it.", action: "Archive" },
    );
  }

  return (
    <div>
      <PageHeader
        title="Entities"
        actions={
          <Button onClick={() => setDialog({ kind: "create" })} disabled={!entities}>
            Add entity
          </Button>
        }
      />

      {failed && entities && (
        <LoadFailure
          what="the entities"
          variant="inline"
          detail="Showing what loaded earlier."
          onRetry={reload}
          className="mb-4"
        />
      )}
      {!entities ? (
        failed ? (
          <TableCard>
            <LoadFailure what="the entities" onRetry={reload} />
          </TableCard>
        ) : (
          <ContentLoading label="Loading the entities" />
        )
      ) : entities.length === 0 ? (
        <EmptyState title="No entities yet." />
      ) : (
        <TableCard>
          <DataTable label="Entities">
            <TableHead columns={COLUMNS}>
              <ColumnHead>Entity</ColumnHead>
              <ColumnHead>Address</ColumnHead>
              <ActionsHead />
            </TableHead>
            {entities.map((entity, index) => (
              <TableRow key={entity.id} columns={COLUMNS}>
                <Cell className="col-span-2 @[640px]:col-span-1">
                  <p className="font-semibold">{entity.name}</p>
                  <p className={cn(NARROW, "text-xs text-muted")}>/{entity.slug}</p>
                  {only && (
                    <p id="last-entity" className="text-xs text-muted">
                      A studio needs at least one entity.
                    </p>
                  )}
                </Cell>
                <Cell className={cn(WIDE, "text-muted")}>/{entity.slug}</Cell>
                <RowActions>
                  <RowAction
                    className="w-11 px-0 md:w-8"
                    aria-label={`Move ${entity.name} up`}
                    disabled={orderHeld || index === 0}
                    onClick={() => void runMove(() => move(index, "up"))}
                  >
                    <ArrowUp className="h-4 w-4" />
                  </RowAction>
                  <RowAction
                    className="w-11 px-0 md:w-8"
                    aria-label={`Move ${entity.name} down`}
                    disabled={orderHeld || index === entities.length - 1}
                    onClick={() => void runMove(() => move(index, "down"))}
                  >
                    <ArrowDown className="h-4 w-4" />
                  </RowAction>
                  <RowAction onClick={() => setDialog({ kind: "edit", entity })} aria-label={`Edit ${entity.name}`}>
                    Edit
                  </RowAction>
                  <RowAction
                    disabled={only}
                    aria-label={`Archive ${entity.name}`}
                    aria-describedby={only ? "last-entity" : undefined}
                    onClick={() => archive(entity)}
                  >
                    Archive
                  </RowAction>
                </RowActions>
              </TableRow>
            ))}
          </DataTable>
        </TableCard>
      )}

      {dialog && (
        <EntityDialog
          entity={dialog.kind === "edit" ? dialog.entity : null}
          onSave={handleSave}
          onClose={() => setDialog(null)}
        />
      )}
    </div>
  );
}

function EntityDialog({
  entity,
  onSave,
  onClose,
}: {
  entity: Entity | null;
  onSave: (input: { id: string | null; name: string; slug: string }) => Promise<void>;
  onClose: () => void;
}) {
  const [busy, run] = useBusy();
  const [name, setName] = useState(entity?.name ?? "");
  const [slug, setSlug] = useState(entity?.slug ?? "");
  const suggested = slugFromName(name);

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const trimmed = name.trim();
    const address = slug.trim();
    if (!entity && !address && !suggested) {
      toast.error("Give it an address too: the name has no letters or numbers to make one from.");
      return;
    }
    void run(() => onSave({ id: entity?.id ?? null, name: trimmed, slug: address }));
  }

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()} title={entity ? "Edit entity" : "Add entity"} busy={busy}>
      <form className="space-y-4" onSubmit={handleSubmit}>
        <div className="space-y-1.5">
          <Label htmlFor="entity-name">Name</Label>
          <Input
            id="entity-name"
            required
            autoFocus
            maxLength={80}
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g. Yoga, Pilates"
          />
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="entity-slug">Address</Label>
          <Input
            id="entity-slug"
            maxLength={60}
            value={slug}
            onChange={(e) => setSlug(e.target.value)}
            placeholder={suggested || "pilates"}
          />
          {!entity && <p className="text-xs text-muted">Blank uses the name.</p>}
        </div>

        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button type="submit" disabled={busy}>{entity ? "Save" : "Add"}</Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}
