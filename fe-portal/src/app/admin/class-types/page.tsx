"use client";
import { Fragment, useEffect, useState } from "react";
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
  namedOptions,
  NARROW,
  PageHeader,
  Pagination,
  RowAction,
  RowActions,
  SelectMenu,
  TableCard,
  TableHead,
  TableRow,
  tabPanelProps,
  Textarea,
  UnderlineTabs,
  usePaged,
  WIDE,
} from "@/components/ui";
import { useBusy, useRowBusy } from "@/lib/use-busy";
import { useList } from "@/lib/use-list";
import { cn } from "@/lib/utils";
import { useWorkspace } from "@/lib/workspace-context";
import { ApiError } from "@/lib/api";
import { ERROR_CODES } from "@/lib/error-codes";
import {
  classTypeBody,
  entityRefusal,
  movePreviewSentence,
  postEntity,
  readEntities,
  type Entity,
  type EntityMovePreview,
} from "@/lib/entities";
import { EntitySelect } from "@/components/entity-select";
import type { ClassType, ClassTypeDifficulty } from "@/types";

// Shared difficulty presentation. `general` = "all levels".
const DIFFICULTY_OPTIONS: { value: ClassTypeDifficulty; label: string }[] = [
  { value: "general", label: "All levels" },
  { value: "beginner", label: "Beginner" },
  { value: "intermediate", label: "Intermediate" },
  { value: "advanced", label: "Advanced" },
];
const DIFFICULTY_LABEL: Record<ClassTypeDifficulty, string> = {
  general: "All levels",
  beginner: "Beginner",
  intermediate: "Intermediate",
  advanced: "Advanced",
};

interface ApiClassType {
  id: string;
  name: string;
  description: string | null;
  difficulty: ClassTypeDifficulty;
  parent_id: string | null;
  // Optional: a backend from before Entities sends none.
  entity_id?: string | null;
  archived_at: string | null;
}

function fromApi(r: ApiClassType): ClassType {
  return {
    id: r.id,
    name: r.name,
    description: r.description ?? "",
    difficulty: r.difficulty ?? "general",
    parentId: r.parent_id,
    entityId: r.entity_id ?? null,
    archivedAt: r.archived_at,
  };
}

export default function ClassTypesPage() {
  const { api } = useWorkspace();
  const [dialog, setDialog] = useState<{ kind: "create" } | { kind: "edit"; ct: ClassType } | null>(
    null,
  );
  const [view, setView] = useState<"active" | "archived">("active");
  const { run } = useRowBusy();

  const { data, failed, reload, setData } = useList(
    "class-types",
    async (api) => {
      const [res, entities] = await Promise.all([
        api.get<{ class_types: ApiClassType[] }>("/portal/admin/class-types", { include_archived: "true" }),
        // A backend from before Entities has no such route: the page then simply has no Entity to show.
        readEntities(api).catch(() => [] as Entity[]),
      ]);
      return { classTypes: res.class_types.map(fromApi), entities };
    },
    { scope: "class-types" },
  );
  // The studio's live Entities, in order: the dialog's choices, and the column of the list.
  const entities = data?.entities ?? [];
  const active = data?.classTypes.filter((c) => !c.archivedAt);
  const archived = data?.classTypes.filter((c) => c.archivedAt);
  const shown = view === "active" ? active : archived;

  // Only root-only (parentId === null) active rows are eligible as parents.
  // Per spec: depth capped at 1. A row already being a child can't become a parent.
  const parentCandidates = (excludeId?: string | null) =>
    (active ?? []).filter((c) => c.parentId === null && c.id !== excludeId);

  async function handleSave(ct: ClassType) {
    if (!api) return;
    try {
      const exists = data?.classTypes.some((c) => c.id === ct.id);
      const body = classTypeBody({
        name: ct.name,
        description: ct.description ?? "",
        difficulty: ct.difficulty,
        parentId: ct.parentId,
        entityId: ct.entityId,
      });
      if (exists) {
        await api.patch(`/portal/admin/class-types/${ct.id}`, body);
      } else {
        await api.post("/portal/admin/class-types", body);
      }
      setDialog(null);
      await reload();
      toast.success("Class type saved.");
    } catch (err) {
      if (err instanceof ApiError) {
        const body = err.body as { error?: string } | null;
        const code = body?.error ?? "";
        if (code === ERROR_CODES.parent_must_be_root) {
          toast.error("That parent is itself a child — only top-level class types can be parents.");
          return;
        }
        if (code === ERROR_CODES.class_type_has_children) {
          toast.error("This class type has children — remove or reparent them before turning it into a child.");
          return;
        }
        if (code === ERROR_CODES.parent_self_reference) {
          toast.error("A class type can't be its own parent.");
          return;
        }
        toast.error(entityRefusal(err, `Save failed (HTTP ${err.status}).`));
      } else {
        toast.error("Save failed.");
      }
    }
  }

  // "+ New entity" in the dialog: made now, offered at once. Throws a sentence the dialog shows.
  async function createEntity(name: string): Promise<Entity> {
    if (!api) throw new Error("Not signed in.");
    try {
      const made = await postEntity(api, { name });
      setData((prev) => prev && { ...prev, entities: [...prev.entities, made] });
      return made;
    } catch (err) {
      throw new Error(entityRefusal(err, "Couldn't add that entity."));
    }
  }

  // What moving this type (and its sub-types) to another Entity reaches, before it is saved.
  async function previewMove(id: string, entityId: string): Promise<EntityMovePreview> {
    if (!api) throw new Error("Not signed in.");
    return api.get<EntityMovePreview>(`/portal/admin/class-types/${id}/entity-preview`, { entity_id: entityId });
  }

  async function toggleArchive(ct: ClassType) {
    if (!api) return;
    try {
      if (ct.archivedAt) {
        await api.post(`/portal/admin/class-types/${ct.id}/unarchive`);
        await reload();
        toast.success("Class type restored.");
        return;
      }
      await api.post(`/portal/admin/class-types/${ct.id}/archive`);
      await reload();
      toast.success("Class type archived.");
    } catch (err) {
      if (err instanceof ApiError) {
        const body = err.body as { error?: string } | null;
        if (body?.error === ERROR_CODES.class_type_in_use) {
          toast.error("In use — assigned to active classes, workshops, or instructors. Reassign first.");
          return;
        }
        toast.error(`${ct.archivedAt ? "Restore" : "Archive"} failed (HTTP ${err.status}).`);
      } else {
        toast.error(`${ct.archivedAt ? "Restore" : "Archive"} failed.`);
      }
    }
  }

  async function handleDelete(ct: ClassType) {
    if (!api) return;
    try {
      await api.del(`/portal/admin/class-types/${ct.id}`);
      setData((prev) => prev && { ...prev, classTypes: prev.classTypes.filter((c) => c.id !== ct.id) });
      toast.success("Class type deleted.");
    } catch (err) {
      if (err instanceof ApiError) {
        const body = err.body as { error?: string; message?: string } | null;
        toast.error(body?.message ?? body?.error ?? `Delete failed (HTTP ${err.status}).`);
      } else {
        toast.error("Delete failed.");
      }
    }
  }

  return (
    <div>
      <PageHeader
        title="Class types"
        actions={<Button onClick={() => setDialog({ kind: "create" })}>Add class type</Button>}
        overTabs
      />
      <UnderlineTabs
        id="class-types"
        label="Class types"
        value={view}
        onChange={setView}
        onPage
        tabs={[
          { value: "active", label: "Active", count: active?.length },
          { value: "archived", label: "Archived", count: archived?.length },
        ]}
      />

      <div {...tabPanelProps("class-types", view)} className="pt-4 md:pt-5">
        {failed && shown && (
          <LoadFailure
            what="the class types"
            variant="inline"
            detail="Showing what loaded earlier."
            onRetry={reload}
            className="mb-4"
          />
        )}
        {!shown ? (
          failed ? (
            <TableCard>
              <LoadFailure what="the class types" onRetry={reload} />
            </TableCard>
          ) : (
            <ContentLoading label="Loading the class types" />
          )
        ) : shown.length === 0 ? (
          <EmptyState title={view === "active" ? "No class types yet." : "No archived class types."} />
        ) : (
          <ClassTypeTable
            key={view}
            all={shown}
            entities={entities}
            onEdit={(ct) => setDialog({ kind: "edit", ct })}
            onArchive={(ct) => void run(ct.id, () => toggleArchive(ct))}
            onDelete={
              view === "archived"
                ? (ct) =>
                    void run(ct.id, () => handleDelete(ct), {
                      title: `Delete ${ct.name}?`,
                      body: "It can’t be brought back.",
                      action: "Delete",
                    })
                : undefined
            }
          />
        )}
      </div>

      {dialog && (
        <ClassTypeDialog
          ct={dialog.kind === "edit" ? dialog.ct : null}
          parents={parentCandidates(dialog.kind === "edit" ? dialog.ct.id : undefined)}
          entities={entities}
          onCreateEntity={createEntity}
          onPreviewMove={previewMove}
          onSave={handleSave}
          onClose={() => setDialog(null)}
        />
      )}
    </div>
  );
}

const COLUMNS = "@[640px]:grid-cols-[minmax(0,1fr)_7rem_15rem]";
const COLUMNS_WITH_ENTITY =
  "@[640px]:grid-cols-[minmax(0,1fr)_6.5rem_minmax(0,0.5fr)_14rem] @[900px]:grid-cols-[minmax(0,1fr)_8rem_minmax(0,0.4fr)_15rem]";

function ClassTypeTable({
  all,
  entities,
  onEdit,
  onArchive,
  onDelete,
}: {
  all: ClassType[];
  entities: Entity[];
  onEdit: (ct: ClassType) => void;
  /** Archives an active type, and brings an archived one back. */
  onArchive: (ct: ClassType) => void;
  onDelete?: (ct: ClassType) => void;
}) {
  // Group by parent. Roots = parentId === null. Children grouped under their parent.
  // Orphans (parentId points to something not in `all`, e.g. archived parent) render
  // at root level so they're still visible/editable.
  const roots = all.filter((c) => c.parentId === null);
  const byParent = new Map<string, ClassType[]>();
  for (const c of all) {
    if (c.parentId) {
      const list = byParent.get(c.parentId) ?? [];
      list.push(c);
      byParent.set(c.parentId, list);
    }
  }
  const orphans = all.filter(
    (c) => c.parentId && !all.some((p) => p.id === c.parentId),
  );
  // Page by top-level row, so a parent never lands on one page and its children
  // on the next. The count in the footer is of top-level types.
  const { visible, pagination } = usePaged([...roots, ...orphans]);
  // A studio with one Entity sees no difference: the name is shown once there is a choice.
  const showEntity = entities.length > 1;
  // A sub-type's is its parent's.
  const entityName = (ct: ClassType) =>
    entities.find((e) => e.id === (ct.entityId ?? all.find((p) => p.id === ct.parentId)?.entityId))?.name ?? "–";

  const columns = showEntity ? COLUMNS_WITH_ENTITY : COLUMNS;

  const row = (ct: ClassType, indent: boolean) => (
    <TableRow key={ct.id} columns={columns}>
      <Cell className={cn(indent && "pl-5 @[640px]:pl-7")}>
        <p className={indent ? "font-medium" : "font-semibold"}>{ct.name}</p>
        {ct.description && <p className="text-xs text-muted">{ct.description}</p>}
        {showEntity && <p className={cn(NARROW, "text-xs text-muted")}>{entityName(ct)}</p>}
      </Cell>
      <Cell className="max-w-32 text-right text-muted @[640px]:max-w-none @[640px]:text-left @[640px]:text-ink">
        {DIFFICULTY_LABEL[ct.difficulty]}
      </Cell>
      {showEntity && <Cell className={WIDE}>{entityName(ct)}</Cell>}
      {/* In line with its name, where the actions are under it. */}
      <div role="presentation" className={cn("col-span-full @[640px]:col-span-1", indent && "pl-5 @[640px]:pl-0")}>
        <RowActions>
          <RowAction onClick={() => onEdit(ct)} aria-label={`Edit ${ct.name}`}>
            Edit
          </RowAction>
          <RowAction onClick={() => onArchive(ct)} aria-label={`${ct.archivedAt ? "Restore" : "Archive"} ${ct.name}`}>
            {ct.archivedAt ? "Restore" : "Archive"}
          </RowAction>
          {onDelete && (
            <RowAction danger onClick={() => onDelete(ct)} aria-label={`Delete ${ct.name}`}>
              Delete
            </RowAction>
          )}
        </RowActions>
      </div>
    </TableRow>
  );

  return (
    <TableCard>
      <DataTable label="Class types">
        <TableHead columns={columns}>
          <ColumnHead>Class type</ColumnHead>
          <ColumnHead>Level</ColumnHead>
          {showEntity && <ColumnHead>Entity</ColumnHead>}
          <ActionsHead />
        </TableHead>
        {visible.map((ct) => (
          <Fragment key={ct.id}>
            {row(ct, false)}
            {(byParent.get(ct.id) ?? []).map((child) => row(child, true))}
          </Fragment>
        ))}
      </DataTable>
      <Pagination {...pagination} noun="class types" />
    </TableCard>
  );
}

function ClassTypeDialog({
  ct,
  parents,
  entities,
  onCreateEntity,
  onPreviewMove,
  onSave,
  onClose,
}: {
  ct: ClassType | null;
  parents: ClassType[];
  entities: Entity[];
  onCreateEntity: (name: string) => Promise<Entity>;
  onPreviewMove: (id: string, entityId: string) => Promise<EntityMovePreview>;
  onSave: (ct: ClassType) => Promise<void>;
  onClose: () => void;
}) {
  const [busy, run] = useBusy();
  const [name, setName] = useState(ct?.name ?? "");
  const [description, setDescription] = useState(ct?.description ?? "");
  const [difficulty, setDifficulty] = useState<ClassTypeDifficulty>(
    ct?.difficulty ?? "general",
  );
  const [parentId, setParentId] = useState<string | "">(ct?.parentId ?? "");
  // A top-level type's own Entity: what it has, else the studio's first.
  const [entityId, setEntityId] = useState<string>(ct?.entityId ?? entities[0]?.id ?? "");
  // The Entities offered include one made from this dialog a moment ago.
  const [extra, setExtra] = useState<Entity[]>([]);
  const choices = [...entities, ...extra.filter((x) => !entities.some((e) => e.id === x.id))];

  const parent = parents.find((p) => p.id === parentId) ?? null;
  const isSubType = parentId !== "";
  // What a move reaches is asked only of a top-level type that already exists and is being given another Entity.
  const moving = !!ct && ct.parentId === null && !isSubType && !!entityId && entityId !== ct.entityId;
  const [preview, setPreview] = useState<
    { for: string; state: "loaded"; data: EntityMovePreview } | { for: string; state: "failed" } | null
  >(null);
  const previewKey = ct && moving ? `${ct.id}:${entityId}` : null;

  useEffect(() => {
    if (!ct || !previewKey) return;
    let cancelled = false;
    onPreviewMove(ct.id, entityId).then(
      (data) => {
        if (!cancelled) setPreview({ for: previewKey, state: "loaded", data });
      },
      () => {
        if (!cancelled) setPreview({ for: previewKey, state: "failed" });
      },
    );
    return () => {
      cancelled = true;
    };
    // The key names everything the request depends on.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [previewKey]);
  const shownPreview = previewKey && preview?.for === previewKey ? preview : null;

  async function createEntity(entityName: string) {
    const made = await onCreateEntity(entityName);
    setExtra((prev) => [...prev, made]);
    return made;
  }

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const next: ClassType = {
      id: ct?.id ?? `ct-${Date.now().toString(36)}`,
      name: name.trim(),
      description: description.trim(),
      difficulty,
      parentId: parentId === "" ? null : parentId,
      // A sub-type's is its parent's and is not sent (classTypeBody leaves it out).
      entityId: isSubType ? (parent?.entityId ?? null) : entityId || null,
      archivedAt: ct?.archivedAt ?? null,
    };
    void run(() => onSave(next));
  }

  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={ct ? "Edit class type" : "Add class type"}
      busy={busy}
    >
      <form className="space-y-4" onSubmit={handleSubmit}>
        <div className="space-y-1.5">
          <Label htmlFor="ct-name">Name</Label>
          <Input
            id="ct-name"
            required
            autoFocus
            maxLength={120}
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g. Vinyasa Flow, Aerial Yoga"
          />
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="ct-description">Description</Label>
          <Textarea
            id="ct-description"
            rows={3}
            maxLength={500}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="Shown to customers"
          />
          <p className="text-xs text-muted">Optional. Up to 500 characters.</p>
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="ct-difficulty">Level</Label>
          <SelectMenu
            id="ct-difficulty"
            value={difficulty}
            onChange={(v) => setDifficulty(v as ClassTypeDifficulty)}
            options={DIFFICULTY_OPTIONS}
          />
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="ct-parent">Parent class</Label>
          <SelectMenu
            id="ct-parent"
            value={parentId}
            onChange={setParentId}
            options={[{ value: "", label: "None (top-level)" }, ...namedOptions(parents)]}
          />
        </div>

        {/* Only a studio with Entities has anything to choose; one with a single Entity sees it read-only. */}
        {choices.length > 0 && (
          <div className="space-y-1.5">
            <Label htmlFor="ct-entity">Entity</Label>
            {isSubType ? (
              <p id="ct-entity" className="text-sm text-ink">
                {choices.find((e) => e.id === parent?.entityId)?.name ?? "The parent’s entity"}
                <span className="ml-2 text-xs text-muted">Shared with the parent.</span>
              </p>
            ) : (
              <>
                <EntitySelect
                  id="ct-entity"
                  entities={choices}
                  value={entityId}
                  onChange={setEntityId}
                  onCreate={createEntity}
                />
                {shownPreview?.state === "loaded" && (
                  <p className="rounded-md bg-warm px-3 py-2 text-xs text-ink" role="status">
                    {movePreviewSentence(shownPreview.data)}
                  </p>
                )}
                {shownPreview?.state === "failed" && (
                  <p className="text-xs text-muted" role="status">
                    Couldn’t check what this move reaches. Saving still cancels nothing.
                  </p>
                )}
                {moving && !shownPreview && (
                  <p className="text-xs text-muted" role="status">
                    Checking what this move reaches…
                  </p>
                )}
              </>
            )}
          </div>
        )}

        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button type="submit" disabled={busy}>{ct ? "Save" : "Add"}</Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}
