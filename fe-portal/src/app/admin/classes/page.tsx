"use client";
import { useState } from "react";
import { toast } from "sonner";
import { ActionsHead, Button, Cell, ColumnHead, PageHeader, TableHead, TableRow } from "@/components/ui";
import { ClassPackageDialog } from "@/components/packages/class-package-dialog";
import { showsEntity, useEntityFilter } from "@/components/packages/entity-filter";
import { FOLDED, ROOMY, StagedActions, StagedList } from "@/components/packages/staged-list";
import { usePackageStages } from "@/components/packages/use-package-stages";
import { packageEntityFromApi } from "@/lib/entities";
import { formatSgd } from "@/lib/formatters";
import { useList } from "@/lib/use-list";
import { cn } from "@/lib/utils";
import { useWorkspace } from "@/lib/workspace-context";
import { ApiError } from "@/lib/api";
import { refusalMessage } from "@/lib/refusal-message";
import type { ClassPackage, ClassPackageKind } from "@/types";
import {
  promotionFromApi,
  promotionToApiPayload,
  type ApiPromotion,
} from "@/lib/promotions";

const PATH = "/portal/admin/class-packages";

interface ApiClassPackage {
  id: string;
  name: string;
  description: string | null;
  // `trial` only from a server built before the trial tick: a Credit Bundle trial.
  kind: ClassPackageKind | "trial";
  is_trial?: boolean;
  credits: number | null;
  validity_days: number | null;
  duration_months: number | null;
  price_sgd: string;
  status: "active" | "archived";
  archived_at: string | null;
  promotions?: ApiPromotion[];
  // Optional: an API that predates Entities does not send them.
  entity_id?: string | null;
  entity?: { id: string; name: string; slug: string } | null;
}

function fromApi(r: ApiClassPackage): ClassPackage {
  return {
    id: r.id,
    ...packageEntityFromApi(r),
    name: r.name,
    description: r.description ?? "",
    kind: r.kind === "trial" ? "credit_bundle" : r.kind,
    isTrial: r.is_trial ?? r.kind === "trial",
    credits: r.credits,
    validityDays: r.validity_days,
    durationMonths: r.duration_months,
    priceSgd: Number(r.price_sgd),
    status: r.status,
    promotions: (r.promotions ?? []).map(promotionFromApi),
  };
}

export default function ClassPackagesPage() {
  const { api } = useWorkspace();
  const list = useList(
    "class-packages",
    async (api) => inOrder((await api.get<{ class_packages: ApiClassPackage[] }>(PATH)).class_packages.map(fromApi)),
    { scope: "class-packages" },
  );
  const [dialog, setDialog] =
    useState<{ kind: "create" } | { kind: "edit"; pkg: ClassPackage } | null>(null);
  const entity = useEntityFilter();
  const { archive, restore, remove } = usePackageStages(PATH, list);

  async function handleSave(pkg: ClassPackage) {
    if (!api) return;
    const payload = {
      name: pkg.name,
      entity_id: pkg.entityId,
      description: pkg.description || null,
      credits: pkg.credits ?? null,
      validity_days: pkg.validityDays ?? null,
      duration_months: pkg.durationMonths ?? null,
      price_sgd: String(pkg.priceSgd),
      promotions: pkg.promotions.map(promotionToApiPayload),
    };
    try {
      if (dialog?.kind === "edit") {
        await api.patch(`${PATH}/${pkg.id}`, payload);
      } else {
        await api.post(PATH, { ...payload, kind: pkg.kind, is_trial: pkg.isTrial });
      }
      setDialog(null);
      entity.reload();
      await list.reload();
      toast.success("Package saved.");
    } catch (err) {
      toast.error(refusalMessage(err, err instanceof ApiError ? `Save failed (HTTP ${err.status}).` : "Save failed."));
    }
  }

  const withEntity = showsEntity(entity.entities, list.data);
  const columns = withEntity ? WITH_ENTITY : COLUMNS;

  return (
    <div>
      <PageHeader
        title="Class packages"
        actions={<Button onClick={() => setDialog({ kind: "create" })}>Add package</Button>}
        overTabs
      />
      <StagedList label="Class packages" noun="packages" list={list} entity={entity}>
        {(packages) => (
          <>
            <TableHead columns={columns}>
              <ColumnHead>Package</ColumnHead>
              <ColumnHead className={HEAD}>Credits or length</ColumnHead>
              <ColumnHead className={HEAD}>Valid for</ColumnHead>
              {withEntity && <ColumnHead className={HEAD}>Entity</ColumnHead>}
              <ColumnHead end>Price</ColumnHead>
              <ActionsHead />
            </TableHead>
            {packages.map((pkg) => (
              <TableRow key={pkg.id} columns={columns}>
                <Cell>
                  <p className="font-semibold">{pkg.name}</p>
                  <div className="text-xs text-muted">
                    {pkg.isTrial && <p className={ROOMY}>Trial</p>}
                    <p className={FOLDED}>
                      {[
                        pkg.isTrial && "Trial",
                        amount(pkg),
                        pkg.validityDays && `valid for ${pkg.validityDays} days`,
                        withEntity && pkg.entityName,
                      ]
                        .filter(Boolean)
                        .join(", ")}
                    </p>
                    {pkg.description && <p>{pkg.description}</p>}
                  </div>
                </Cell>
                <Cell className={ROOMY}>{amount(pkg)}</Cell>
                <Cell className={ROOMY}>{pkg.validityDays ? `${pkg.validityDays} days` : "–"}</Cell>
                {withEntity && <Cell className={ROOMY}>{pkg.entityName ?? "–"}</Cell>}
                <Cell end className="whitespace-nowrap font-semibold">
                  {formatSgd(pkg.priceSgd)}
                </Cell>
                <StagedActions
                  name={pkg.name}
                  status={pkg.status}
                  onEdit={() => setDialog({ kind: "edit", pkg })}
                  onArchive={() => archive(pkg)}
                  onRestore={() => restore(pkg)}
                  onDelete={pkg.status === "archived" ? () => remove(pkg) : undefined}
                />
              </TableRow>
            ))}
          </>
        )}
      </StagedList>

      {dialog && (
        <ClassPackageDialog
          pkg={dialog.kind === "edit" ? dialog.pkg : null}
          onSave={handleSave}
          onClose={() => setDialog(null)}
        />
      )}
    </div>
  );
}

const NARROWER = "@[640px]:grid-cols-[minmax(0,1fr)_6rem_var(--actions)]";
const COLUMNS = cn(NARROWER, "@[900px]:grid-cols-[minmax(0,1fr)_8rem_6rem_6rem_var(--actions)]");
const WITH_ENTITY = cn(NARROWER, "@[900px]:grid-cols-[minmax(0,1fr)_8rem_6rem_7rem_6rem_var(--actions)]");
const HEAD = "hidden @[900px]:flex";

function amount(pkg: ClassPackage): string {
  if (pkg.kind === "unlimited") return `${pkg.durationMonths}-month pass`;
  return `${pkg.credits} ${pkg.credits === 1 ? "credit" : "credits"}`;
}

/** Credit bundles, then unlimited passes; in each the trials first, then smallest first (fewest credits, shortest pass). */
function inOrder(pkgs: ClassPackage[]): ClassPackage[] {
  const size = (p: ClassPackage) => p.credits ?? p.durationMonths ?? 0;
  const unlimited = (p: ClassPackage) => Number(p.kind === "unlimited");
  return pkgs.sort(
    (a, b) => unlimited(a) - unlimited(b) || Number(b.isTrial) - Number(a.isTrial) || size(a) - size(b),
  );
}
