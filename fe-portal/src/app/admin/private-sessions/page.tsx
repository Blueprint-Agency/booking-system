"use client";
import { useState } from "react";
import { toast } from "sonner";
import {
  ActionsHead,
  Button,
  Cell,
  ColumnHead,
  FormSection,
  Input,
  Label,
  LoadFailure,
  PageHeader,
  TableCard,
  TableHead,
  TableRow,
} from "@/components/ui";
import { PtPackageDialog } from "@/components/packages/pt-package-dialog";
import { showsEntity, useEntityFilter } from "@/components/packages/entity-filter";
import { FOLDED, ROOMY, StagedActions, StagedList } from "@/components/packages/staged-list";
import { usePackageStages } from "@/components/packages/use-package-stages";
import { packageEntityFromApi } from "@/lib/entities";
import { formatSgd } from "@/lib/formatters";
import { useBusy } from "@/lib/use-busy";
import { useList } from "@/lib/use-list";
import { cn } from "@/lib/utils";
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

const PATH = "/portal/admin/pt-packages";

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

const format = (pkg: PtPackage) => (pkg.sessionType === "1on1" ? "1-on-1" : "2-on-1");
const sessions = (pkg: PtPackage) => `${pkg.numSessions} ${pkg.numSessions === 1 ? "session" : "sessions"}`;

const NARROWER = "@[640px]:grid-cols-[minmax(0,1fr)_6rem_var(--actions)]";
const COLUMNS = cn(NARROWER, "@[900px]:grid-cols-[minmax(0,1fr)_5rem_4rem_7rem_6rem_var(--actions)]");
const WITH_ENTITY = cn(NARROWER, "@[900px]:grid-cols-[minmax(0,1fr)_4.5rem_4rem_6.5rem_6.5rem_6rem_var(--actions)]");
const HEAD = "hidden @[900px]:flex";

export default function PrivateSessionsPage() {
  const { api } = useWorkspace();
  const list = useList(
    "pt-packages",
    async (api) => (await api.get<{ pt_packages: ApiPtPackage[] }>(PATH)).pt_packages.map(fromApi),
    { scope: "pt-packages" },
  );
  const [dialog, setDialog] = useState<
    { kind: "create" } | { kind: "edit"; pkg: PtPackage } | null
  >(null);
  const entity = useEntityFilter();
  const { archive, restore, remove } = usePackageStages(PATH, list);

  async function handleSavePackage(pkg: PtPackage) {
    if (!api) return;
    const payload = {
      name: pkg.name,
      entity_id: pkg.entityId,
      num_sessions: pkg.numSessions,
      validity_days: pkg.validityDays,
      instructor_bound: pkg.instructorBound,
      price_sgd: String(pkg.priceSgd),
      promotions: pkg.promotions.map(promotionToApiPayload),
    };
    try {
      if (dialog?.kind === "edit") {
        await api.patch(`${PATH}/${pkg.id}`, payload);
      } else {
        await api.post(PATH, { ...payload, session_type: pkg.sessionType, is_trial: pkg.isTrial });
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
        title="Private sessions"
        actions={<Button onClick={() => setDialog({ kind: "create" })}>Add package</Button>}
      />

      <BookingWindow />

      <StagedList label="Private session packages" noun="packages" list={list} entity={entity}>
        {(packages) => (
          <>
            <TableHead columns={columns}>
              <ColumnHead>Package</ColumnHead>
              <ColumnHead className={HEAD}>Format</ColumnHead>
              <ColumnHead end className={HEAD}>
                Sessions
              </ColumnHead>
              <ColumnHead className={cn(HEAD, "pl-4")}>Valid for</ColumnHead>
              {withEntity && <ColumnHead className={HEAD}>Entity</ColumnHead>}
              <ColumnHead end>Price</ColumnHead>
              <ActionsHead />
            </TableHead>
            {packages.map((pkg) => {
              const bound = pkg.instructorBound && (pkg.isTrial ? "bound to one instructor" : "Bound to one instructor");
              const notes = [pkg.isTrial && "Trial", bound].filter(Boolean);
              return (
                <TableRow key={pkg.id} columns={columns}>
                  <Cell>
                    <p className="font-semibold">{pkg.name}</p>
                    <div className="text-xs text-muted">
                      {notes.length > 0 && <p>{notes.join(", ")}</p>}
                      <p className={FOLDED}>
                        {[format(pkg), sessions(pkg), `valid for ${pkg.validityDays} days`, withEntity && pkg.entityName]
                          .filter(Boolean)
                          .join(", ")}
                      </p>
                    </div>
                  </Cell>
                  <Cell className={ROOMY}>{format(pkg)}</Cell>
                  <Cell end className={ROOMY}>
                    {pkg.numSessions}
                  </Cell>
                  <Cell className={cn(ROOMY, "pl-4")}>{pkg.validityDays} days</Cell>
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
              );
            })}
          </>
        )}
      </StagedList>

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

interface Window {
  book_in_advance_days: number;
  min_book_in_advance_days: number;
}

/** How far ahead a member may ask for a private session. Read apart from the packages, so a change to one never resets what is typed here. */
function BookingWindow() {
  const { api } = useWorkspace();
  const { data, failed, reload, setData } = useList(
    "pt-booking-window",
    async (api) => (await api.get<{ pt_booking_config: Window }>("/portal/admin/policy")).pt_booking_config,
    { scope: "pt-booking-window" },
  );
  // What was typed; null while it is as stored.
  const [typed, setTyped] = useState<Window | null>(null);
  const [saving, run] = useBusy();

  const draft = typed ?? data;
  const dirty =
    !!typed &&
    !!data &&
    (typed.book_in_advance_days !== data.book_in_advance_days ||
      typed.min_book_in_advance_days !== data.min_book_in_advance_days);

  async function save() {
    if (!api || !typed) return;
    const problem = ptBookingWindowProblem(typed.min_book_in_advance_days, typed.book_in_advance_days);
    if (problem) {
      toast.error(problem);
      return;
    }
    try {
      await api.patch("/portal/admin/policy/pt", typed);
      setData(typed);
      toast.success("Booking window saved.");
    } catch (err) {
      toast.error(
        err instanceof ApiError
          ? (err.body as { error?: string } | null)?.error === "min_book_in_advance_after_max"
            ? "The minimum can't be more days ahead than the maximum."
            : `Save failed (HTTP ${err.status}).`
          : "Save failed.",
      );
    }
  }

  if (failed && !data) {
    return (
      <div className="mb-3">
        <TableCard>
          <LoadFailure what="the booking window" onRetry={reload} />
        </TableCard>
      </div>
    );
  }

  const field = (id: string, label: string, key: keyof Window) => (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Input
        id={id}
        type="number"
        min={1}
        max={365}
        disabled={!draft || saving}
        value={draft?.[key] ?? ""}
        onChange={(e) => draft && setTyped({ ...draft, [key]: Number(e.target.value) })}
        className="w-32"
      />
    </div>
  );

  return (
    <form
      className="mb-3"
      onSubmit={(e) => {
        e.preventDefault();
        void run(save);
      }}
    >
      <FormSection title="Booking window">
        <div className="flex flex-wrap items-end gap-x-4 gap-y-3">
          {field("min-advance", "Book in advance, at least (days)", "min_book_in_advance_days")}
          {field("advance", "Book in advance, at most (days)", "book_in_advance_days")}
          <Button type="submit" variant="secondary" className="ml-auto" disabled={!dirty || saving}>
            {saving ? "Saving…" : "Save booking window"}
          </Button>
        </div>
      </FormSection>
    </form>
  );
}
