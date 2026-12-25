"use client";
import { LoadFailure } from "@/components/ui/load-failure";
import { useCallback, useEffect, useState } from "react";
import { Plus, Pencil, Archive, Save, Loader2, RotateCcw, Trash2 } from "lucide-react";
import { toast } from "sonner";
import {
  Button,
  CardGrid,
  FormSection,
  PageHeader,
  Badge,
  EmptyState,
  Input,
  Label,
  Tabs,
  TabsList,
  TabsTrigger,
  Pagination,
  usePaged,
} from "@/components/ui";
import { PtPackageDialog } from "@/components/packages/pt-package-dialog";
import { EntityBadge, EntityFilter } from "@/components/packages/entity-filter";
import { filterByEntity, packageEntityFromApi } from "@/lib/entities";
import { useEntities } from "@/lib/use-entities";
import { formatSgd } from "@/lib/formatters";
import { useWorkspace } from "@/lib/workspace-context";
import { ApiError } from "@/lib/api";
import { refusalMessage } from "@/lib/refusal-message";
import { ptBookingWindowProblem } from "@/lib/pt-requests";
import type { PtPackage, PtSessionType } from "@/types";
import {
  promotionFromApi,
  promotionToApiPayload,
  type ApiPromotion,
} from "@/lib/promotions";

interface ApiPtPackage {
  id: string;
  name: string;
  session_type: PtSessionType;
  num_sessions: number;
  validity_days: number;
  instructor_bound: boolean;
  // Optional: a server built before PT trials does not send it.
  is_trial?: boolean;
  price_sgd: string;
  status: "active" | "archived";
  archived_at: string | null;
  promotions?: ApiPromotion[];
  // Optional: an API that predates Entities does not send them.
  entity_id?: string | null;
  entity?: { id: string; name: string; slug: string } | null;
}

function fromApi(r: ApiPtPackage): PtPackage {
  return {
    id: r.id,
    ...packageEntityFromApi(r),
    name: r.name,
    sessionType: r.session_type,
    numSessions: r.num_sessions,
    validityDays: r.validity_days,
    instructorBound: r.instructor_bound,
    isTrial: r.is_trial ?? false,
    priceSgd: Number(r.price_sgd),
    status: r.status,
    promotions: (r.promotions ?? []).map(promotionFromApi),
  };
}

export default function PrivateSessionsPage() {
  const { api } = useWorkspace();
  const [packages, setPackages] = useState<PtPackage[]>([]);
  const [advance, setAdvance] = useState<number>(30);
  const [draftAdvance, setDraftAdvance] = useState<number>(30);
  // The earliest a member may propose, in days after today (3 by default).
  const [minAdvance, setMinAdvance] = useState<number>(3);
  const [draftMinAdvance, setDraftMinAdvance] = useState<number>(3);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [savingConfig, setSavingConfig] = useState(false);
  const [dialog, setDialog] = useState<
    { kind: "create" } | { kind: "edit"; pkg: PtPackage } | null
  >(null);
  const [view, setView] = useState<"active" | "archived">("active");
  // The studio's Entities: for the filter, which is hidden at one. "" is every Entity.
  const { entities, reload: reloadEntities } = useEntities();
  const [entityFilter, setEntityFilter] = useState("");

  // `loading` starts true and is never set again: a reload after a save refreshes
  // the list in place, so the pager keeps the page the admin was on.
  const load = useCallback(async () => {
    if (!api) return;
    setError(null);
    try {
      const [pkgs, policy] = await Promise.all([
        api.get<{ pt_packages: ApiPtPackage[] }>("/portal/admin/pt-packages"),
        api.get<{
          pt_booking_config: { book_in_advance_days: number; min_book_in_advance_days: number };
        }>("/portal/admin/policy"),
      ]);
      setPackages(pkgs.pt_packages.map(fromApi));
      setAdvance(policy.pt_booking_config.book_in_advance_days);
      setDraftAdvance(policy.pt_booking_config.book_in_advance_days);
      setMinAdvance(policy.pt_booking_config.min_book_in_advance_days);
      setDraftMinAdvance(policy.pt_booking_config.min_book_in_advance_days);
    } catch (err) {
      setError(err instanceof ApiError ? `HTTP ${err.status}` : "Network error");
    } finally {
      setLoading(false);
    }
  }, [api]);

  useEffect(() => {
    void load();
  }, [load]);

  const configDirty = draftAdvance !== advance || draftMinAdvance !== minAdvance;
  const shown = filterByEntity(packages, entityFilter);
  const active = shown.filter((p) => p.status === "active");
  const archived = shown.filter((p) => p.status === "archived");

  async function handleSavePackage(pkg: PtPackage) {
    if (!api) return;
    const isEdit = packages.some((p) => p.id === pkg.id);
    try {
      const promosPayload = pkg.promotions.map(promotionToApiPayload);
      if (isEdit) {
        await api.patch(`/portal/admin/pt-packages/${pkg.id}`, {
          name: pkg.name,
          entity_id: pkg.entityId,
          num_sessions: pkg.numSessions,
          validity_days: pkg.validityDays,
          instructor_bound: pkg.instructorBound,
          price_sgd: String(pkg.priceSgd),
          promotions: promosPayload,
        });
      } else {
        await api.post("/portal/admin/pt-packages", {
          name: pkg.name,
          entity_id: pkg.entityId,
          session_type: pkg.sessionType,
          num_sessions: pkg.numSessions,
          validity_days: pkg.validityDays,
          instructor_bound: pkg.instructorBound,
          is_trial: pkg.isTrial,
          price_sgd: String(pkg.priceSgd),
          promotions: promosPayload,
        });
      }
      setDialog(null);
      reloadEntities();
      await load();
      toast.success("PT package saved.");
    } catch (err) {
      toast.error(refusalMessage(err, err instanceof ApiError ? `Save failed (HTTP ${err.status}).` : "Save failed."));
    }
  }

  async function archive(pkg: PtPackage) {
    if (!api) return;
    try {
      await api.post(`/portal/admin/pt-packages/${pkg.id}/archive`);
      await load();
      toast.success("PT package archived.");
    } catch (err) {
      toast.error(err instanceof ApiError ? `Archive failed (HTTP ${err.status}).` : "Archive failed.");
    }
  }

  async function unarchive(pkg: PtPackage) {
    if (!api) return;
    try {
      await api.post(`/portal/admin/pt-packages/${pkg.id}/unarchive`);
      await load();
      toast.success("PT package restored.");
    } catch (err) {
      if (err instanceof ApiError) {
        const body = err.body as { error?: string; message?: string } | null;
        toast.error(body?.message ?? body?.error ?? `Unarchive failed (HTTP ${err.status}).`);
      } else {
        toast.error("Unarchive failed.");
      }
    }
  }

  async function handleDelete(pkg: PtPackage) {
    if (!api) return;
    if (!window.confirm("Delete this PT package? It will be removed from the UI and cannot be restored.")) {
      return;
    }
    try {
      await api.del(`/portal/admin/pt-packages/${pkg.id}`);
      setPackages((prev) => prev.filter((p) => p.id !== pkg.id));
      toast.success("PT package deleted.");
    } catch (err) {
      if (err instanceof ApiError) {
        const body = err.body as { error?: string; message?: string } | null;
        toast.error(body?.message ?? body?.error ?? `Delete failed (HTTP ${err.status}).`);
      } else {
        toast.error("Delete failed.");
      }
    }
  }

  async function handleSaveConfig(e: React.FormEvent) {
    e.preventDefault();
    if (!api) return;
    const problem = ptBookingWindowProblem(draftMinAdvance, draftAdvance);
    if (problem) {
      toast.error(problem);
      return;
    }
    setSavingConfig(true);
    try {
      await api.patch("/portal/admin/policy/pt", {
        book_in_advance_days: draftAdvance,
        min_book_in_advance_days: draftMinAdvance,
      });
      setAdvance(draftAdvance);
      setMinAdvance(draftMinAdvance);
      toast.success("Booking config saved.");
    } catch (err) {
      toast.error(
        err instanceof ApiError
          ? (err.body as { error?: string } | null)?.error === "min_book_in_advance_after_max"
            ? "The minimum can't be more days ahead than the maximum."
            : `Save failed (HTTP ${err.status}).`
          : "Save failed.",
      );
    } finally {
      setSavingConfig(false);
    }
  }

  if (loading) {
    return (
      <div className="flex h-64 items-center justify-center gap-2 text-sm text-muted">
        <Loader2 className="h-4 w-4 animate-spin" /> Loading…
      </div>
    );
  }
  if (error) {
    return (
      <LoadFailure
        what="the private session packages"
        onRetry={load}
        className="rounded-xl border border-border bg-card"
      />
    );
  }

  return (
    <div className="space-y-8">
      <PageHeader
        title="Private Sessions"
        actions={
          <Button onClick={() => setDialog({ kind: "create" })}>
            <Plus className="h-4 w-4" /> Add package
          </Button>
        }
      />

      <form onSubmit={handleSaveConfig}>
        <FormSection title="Booking window">
          <div className="flex flex-wrap items-end gap-x-4 gap-y-3">
            <div className="space-y-1.5">
              <Label htmlFor="min-advance">Book in advance, at least (days)</Label>
              <Input
                id="min-advance"
                type="number"
                min={1}
                max={365}
                value={draftMinAdvance}
                onChange={(e) => setDraftMinAdvance(Number(e.target.value))}
                className="w-32"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="advance">Book in advance, at most (days)</Label>
              <Input
                id="advance"
                type="number"
                min={1}
                max={365}
                value={draftAdvance}
                onChange={(e) => setDraftAdvance(Number(e.target.value))}
                className="w-32"
              />
            </div>
            <Button type="submit" className="ml-auto" disabled={!configDirty || savingConfig}>
              {savingConfig ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" /> Saving…
                </>
              ) : (
                <>
                  <Save className="h-4 w-4" /> Save
                </>
              )}
            </Button>
          </div>
        </FormSection>
      </form>

      <section>
        <h2 className="mb-3 text-base font-semibold text-ink">Packages</h2>
        {packages.length === 0 ? (
          <EmptyState title="No PT packages yet" description="Add your first private session package." />
        ) : (
          <div>
            <EntityFilter entities={entities} value={entityFilter} onChange={setEntityFilter} />
            {packages.length > 0 && (
              <Tabs value={view} onValueChange={(v) => setView(v as "active" | "archived")} className="mb-6">
                <TabsList>
                  <TabsTrigger value="active">Active ({active.length})</TabsTrigger>
                  <TabsTrigger value="archived">Archived ({archived.length})</TabsTrigger>
                </TabsList>
              </Tabs>
            )}
            {view === "active" && (
              <div className="space-y-6">
                <PackageGroup
                  title="Active"
                  packages={active}
                  onEdit={(pkg) => setDialog({ kind: "edit", pkg })}
                  onArchive={archive}
                />
              </div>
            )}
            {view === "archived" &&
              (archived.length === 0 ? (
                <EmptyState
                  title="No archived PT packages"
                  description="Archived PT packages will appear here."
                />
              ) : (
                <PackageGroup
                  title="Archived"
                  packages={archived}
                  onEdit={(pkg) => setDialog({ kind: "edit", pkg })}
                  onArchive={archive}
                  onUnarchive={unarchive}
                  onDelete={handleDelete}
                  archived
                />
              ))}
          </div>
        )}
      </section>

      {dialog && (
        <PtPackageDialog
          pkg={dialog.kind === "edit" ? dialog.pkg : null}
          onSave={handleSavePackage}
          onClose={() => setDialog(null)}
        />
      )}
    </div>
  );
}

function PackageGroup({
  title,
  packages,
  onEdit,
  onArchive,
  onUnarchive,
  onDelete,
  archived,
}: {
  title: string;
  packages: PtPackage[];
  onEdit: (pkg: PtPackage) => void;
  onArchive: (pkg: PtPackage) => void;
  onUnarchive?: (pkg: PtPackage) => void;
  onDelete?: (pkg: PtPackage) => void;
  archived?: boolean;
}) {
  const { visible, pagination } = usePaged(packages);
  if (packages.length === 0) return null;
  return (
    <div>
      <h3 className="mb-2 text-xs font-semibold text-muted">{title}</h3>
      <CardGrid>
        {visible.map((pkg) => (
          <div
            key={pkg.id}
            className={`flex flex-col rounded-xl border border-border bg-card p-4 shadow-soft transition sm:p-5 ${
              archived ? "opacity-90" : "hover:border-accent/40"
            }`}
          >
            <div className="mb-2 flex items-start justify-between gap-2">
              <div className="min-w-0">
                <h4 className="truncate text-base font-semibold text-ink">{pkg.name}</h4>
                <div className="mt-1 flex flex-wrap gap-1.5">
                  {pkg.isTrial && <Badge tone="accent">Trial</Badge>}
                  <EntityBadge name={pkg.entityName} />
                  <Badge tone={pkg.sessionType === "1on1" ? "accent" : "cyan"}>
                    {pkg.sessionType === "1on1" ? "1-on-1" : "2-on-1"}
                  </Badge>
                  <Badge tone="neutral">{pkg.numSessions} sessions</Badge>
                  <Badge tone="neutral">{pkg.validityDays}-day validity</Badge>
                  {/* Only shown when on — an open package is the norm and needs
                      no badge saying it is ordinary. */}
                  {pkg.instructorBound && <Badge tone="accent">Instructor-bound</Badge>}
                </div>
              </div>
            </div>
            <div className="mb-3 text-2xl font-semibold tabular-nums text-ink">
              {formatSgd(pkg.priceSgd)}
            </div>
            <div className="mt-auto flex flex-wrap justify-end gap-1">
              <Button size="sm" variant="ghost" onClick={() => onEdit(pkg)}>
                <Pencil className="h-3.5 w-3.5" /> Edit
              </Button>
              {pkg.status === "active" && (
                <Button size="sm" variant="ghost" onClick={() => onArchive(pkg)}>
                  <Archive className="h-3.5 w-3.5" /> Archive
                </Button>
              )}
              {pkg.status === "archived" && onUnarchive && (
                <Button size="sm" variant="ghost" onClick={() => onUnarchive(pkg)}>
                  <RotateCcw className="h-3.5 w-3.5" /> Unarchive
                </Button>
              )}
              {pkg.status === "archived" && onDelete && (
                <Button size="sm" variant="ghost" onClick={() => onDelete(pkg)}>
                  <Trash2 className="h-3.5 w-3.5" /> Delete
                </Button>
              )}
            </div>
          </div>
        ))}
      </CardGrid>
      {/* A card grid has no card of its own to sit in, so the footer is its own. */}
      <Pagination
        {...pagination}
        noun="PT packages"
        className="mt-3 rounded-xl border border-border bg-card shadow-soft"
      />
    </div>
  );
}
