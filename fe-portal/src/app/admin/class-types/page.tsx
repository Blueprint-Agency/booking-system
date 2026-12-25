"use client";
import { LoadFailure } from "@/components/ui/load-failure";
import { Fragment, useCallback, useEffect, useState } from "react";
import { Plus, Archive, RotateCcw, Pencil, Loader2, CornerDownRight, Trash2 } from "lucide-react";
import { toast } from "sonner";
import {
  Button,
  PageHeader,
  Badge,
  EmptyState,
  Dialog,
  DialogFooter,
  Input,
  Label,
  Textarea,
  Tabs,
  TabsList,
  TabsTrigger,
  Pagination,
  usePaged,
} from "@/components/ui";
import { useBusy } from "@/lib/use-busy";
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
  const [classTypes, setClassTypes] = useState<ClassType[]>([]);
  // The studio's live Entities, in order: the dialog's choices, and the badge on each row.
  const [entities, setEntities] = useState<Entity[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [dialog, setDialog] = useState<{ kind: "create" } | { kind: "edit"; ct: ClassType } | null>(
    null,
  );
  const [view, setView] = useState<"active" | "archived">("active");

  // `loading` starts true and is never set again: a reload after a save refreshes
  // the list in place, so the pager keeps the page the admin was on.
  const reload = useCallback(async () => {
    if (!api) return;
    setError(null);
    try {
      const [data, live] = await Promise.all([
        api.get<{ class_types: ApiClassType[] }>("/portal/admin/class-types", { include_archived: "true" }),
        // A backend from before Entities has no such route: the page then simply has no Entity to show.
        readEntities(api).catch(() => [] as Entity[]),
      ]);
      setClassTypes(data.class_types.map(fromApi));
      setEntities(live);
    } catch (err) {
      setError(err instanceof ApiError ? `HTTP ${err.status}` : "Network error");
    } finally {
      setLoading(false);
    }
  }, [api]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const active = classTypes.filter((c) => !c.archivedAt);
  const archived = classTypes.filter((c) => c.archivedAt);

  // Only root-only (parentId === null) active rows are eligible as parents.
  // Per spec: depth capped at 1. A row already being a child can't become a parent.
  const parentCandidates = (excludeId?: string | null) =>
    active.filter((c) => c.parentId === null && c.id !== excludeId);

  async function handleSave(ct: ClassType) {
    if (!api) return;
    try {
      const exists = classTypes.some((c) => c.id === ct.id);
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
      setEntities((prev) => [...prev, made]);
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
        toast.error(`Archive failed (HTTP ${err.status}).`);
      } else {
        toast.error("Archive failed.");
      }
    }
  }

  async function handleDelete(ct: ClassType) {
    if (!api) return;
    if (!window.confirm("Delete this class type? It will be removed from the UI and cannot be restored.")) {
      return;
    }
    try {
      await api.del(`/portal/admin/class-types/${ct.id}`);
      setClassTypes((prev) => prev.filter((c) => c.id !== ct.id));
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
    <div className="mx-auto max-w-3xl">
      <PageHeader
        title="Class Types"
        description="Shared catalogue used by class instances, workshops, and instructor eligibility. Single-level hierarchy: a type may have a parent, but a child cannot itself become a parent."
        actions={
          <Button onClick={() => setDialog({ kind: "create" })}>
            <Plus className="h-4 w-4" /> Add class type
          </Button>
        }
      />

      {!loading && !error && active.length + archived.length > 0 && (
        <Tabs value={view} onValueChange={(v) => setView(v as "active" | "archived")} className="mb-6">
          <TabsList>
            <TabsTrigger value="active">Active ({active.length})</TabsTrigger>
            <TabsTrigger value="archived">Archived ({archived.length})</TabsTrigger>
          </TabsList>
        </Tabs>
      )}

      {loading ? (
        <SkeletonList />
      ) : error ? (
        <ErrorBlock message={error} onRetry={reload} />
      ) : classTypes.length === 0 ? (
        <EmptyState title="No class types yet" description="Add your first class type to start scheduling." />
      ) : view === "active" ? (
        <Tree
          all={active}
          entities={entities}
          onEdit={(ct) => setDialog({ kind: "edit", ct })}
          onArchive={(ct) => toggleArchive(ct)}
        />
      ) : archived.length === 0 ? (
        <EmptyState title="No archived class types" description="Archived class types will appear here." />
      ) : (
        <Tree
          all={archived}
          entities={entities}
          onEdit={(ct) => setDialog({ kind: "edit", ct })}
          onArchive={(ct) => toggleArchive(ct)}
          onDelete={(ct) => handleDelete(ct)}
          dimmed
        />
      )}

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

function SkeletonList() {
  return (
    <ul className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card shadow-soft">
      {Array.from({ length: 4 }).map((_, i) => (
        <li key={i} className="flex items-center gap-3 px-4 py-3">
          <div className="h-4 w-32 animate-pulse rounded bg-paper" />
          <div className="h-3 w-20 animate-pulse rounded bg-paper" />
        </li>
      ))}
    </ul>
  );
}

function ErrorBlock({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <LoadFailure what="the class types" onRetry={onRetry} className="rounded-xl border border-border bg-card" />
  );
}

function Tree({
  all,
  entities,
  onEdit,
  onArchive,
  onDelete,
  dimmed,
}: {
  all: ClassType[];
  entities: Entity[];
  onEdit: (ct: ClassType) => void;
  onArchive: (ct: ClassType) => void;
  onDelete?: (ct: ClassType) => void;
  dimmed?: boolean;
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
  const entityName = (ct: ClassType) =>
    entities.length > 1 ? (entities.find((e) => e.id === ct.entityId)?.name ?? null) : null;

  return (
    <div
      className={`overflow-hidden rounded-xl border border-border bg-card shadow-soft ${
        dimmed ? "opacity-90" : ""
      }`}
    >
      <ul className="divide-y divide-border">
        {visible.map((ct) => {
          const children = byParent.get(ct.id) ?? [];
          return (
            <Fragment key={ct.id}>
              <ClassTypeRow
                ct={ct}
                entityName={entityName(ct)}
                onEdit={() => onEdit(ct)}
                onArchive={() => onArchive(ct)}
                onDelete={onDelete ? () => onDelete(ct) : undefined}
              />
              {children.map((child) => (
                <ClassTypeRow
                  key={child.id}
                  ct={child}
                  onEdit={() => onEdit(child)}
                  onArchive={() => onArchive(child)}
                  onDelete={onDelete ? () => onDelete(child) : undefined}
                  indent
                />
              ))}
            </Fragment>
          );
        })}
      </ul>
      <Pagination {...pagination} noun="class types" />
    </div>
  );
}

function ClassTypeRow({
  ct,
  entityName,
  onEdit,
  onArchive,
  onDelete,
  indent,
}: {
  ct: ClassType;
  /** The Entity's name, on a top-level row of a studio with more than one; a sub-type shows its parent's by sitting under it. */
  entityName?: string | null;
  onEdit: () => void;
  onArchive: () => void;
  onDelete?: () => void;
  indent?: boolean;
}) {
  const isArchived = !!ct.archivedAt;
  return (
    <li
      className={`flex flex-wrap items-center justify-between gap-x-3 gap-y-2 px-4 py-3 ${
        indent ? "pl-8 sm:pl-10" : ""
      }`}
    >
      <div className="flex min-w-0 flex-1 items-start gap-2">
        {indent && <CornerDownRight className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted" />}
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <span className="min-w-0 break-words text-sm font-medium text-ink">{ct.name}</span>
            <Badge tone={ct.difficulty === "general" ? "neutral" : "accent"}>
              {DIFFICULTY_LABEL[ct.difficulty]}
            </Badge>
            {entityName && <Badge tone="neutral">{entityName}</Badge>}
            {isArchived && <Badge tone="neutral">Archived</Badge>}
          </div>
          {ct.description && (
            <div className="mt-0.5 text-xs text-muted">{ct.description}</div>
          )}
        </div>
      </div>
      <div className="ml-auto flex shrink-0 flex-wrap justify-end gap-1">
        <Button size="sm" variant="ghost" onClick={onEdit}>
          <Pencil className="h-3.5 w-3.5" /> Edit
        </Button>
        <Button size="sm" variant="ghost" onClick={onArchive}>
          {isArchived ? (
            <>
              <RotateCcw className="h-3.5 w-3.5" /> Restore
            </>
          ) : (
            <>
              <Archive className="h-3.5 w-3.5" /> Archive
            </>
          )}
        </Button>
        {isArchived && onDelete && (
          <Button size="sm" variant="ghost" onClick={onDelete}>
            <Trash2 className="h-3.5 w-3.5" /> Delete
          </Button>
        )}
      </div>
    </li>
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
            placeholder="Short blurb shown to customers on /classes and workshop cards."
          />
          <p className="text-xs text-muted">Optional. Up to 500 characters.</p>
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="ct-difficulty">Difficulty</Label>
          <select
            id="ct-difficulty"
            value={difficulty}
            onChange={(e) => setDifficulty(e.target.value as ClassTypeDifficulty)}
            className="h-10 w-full rounded-md border border-border bg-card px-3 py-2 text-sm text-ink focus:outline-none focus:ring-2 focus:ring-accent"
          >
            {DIFFICULTY_OPTIONS.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
          <p className="text-xs text-muted">
            Shown to customers and on the schedule detail. “All levels” is the default.
          </p>
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="ct-parent">Parent class</Label>
          <select
            id="ct-parent"
            value={parentId}
            onChange={(e) => setParentId(e.target.value)}
            className="h-10 w-full rounded-md border border-border bg-card px-3 py-2 text-sm text-ink focus:outline-none focus:ring-2 focus:ring-accent"
          >
            <option value="">— None (top-level) —</option>
            {parents.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
          <p className="text-xs text-muted">
            Optional. Single-level hierarchy — only top-level types can be parents.
          </p>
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
                <p className="text-xs text-muted">
                  The entity this class type belongs to. Its sub-types move with it, and a move cancels no booking.
                </p>
              </>
            )}
          </div>
        )}

        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button type="submit" disabled={busy}>{ct ? "Save" : "Create"}</Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}
