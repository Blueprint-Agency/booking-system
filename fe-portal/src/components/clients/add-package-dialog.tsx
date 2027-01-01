"use client";
import { useEffect, useMemo, useState } from "react";
import { AlertTriangle } from "lucide-react";
import { Button, Dialog, DialogFooter, Input, Label, namedOptions, RadioGroup, SelectMenu } from "@/components/ui";
import {
  addPackagePayload,
  addPackageSummary,
  isWorkshopSale,
  merchChoices,
  saleOption,
  STAFF_SALE_METHODS,
  submitLabel,
  workshopChoices,
  type AddPackageForm,
  type CatalogMerch,
  type SaleChoice,
  type SalePayload,
  type StaffSaleMethod,
} from "@/lib/add-package";
import { useStudioZone } from "@/components/brand/brand-provider";
import { ProcessedByField } from "@/components/sales/processed-by";
import { fetchBindableInstructors, type CatalogInstructor } from "@/lib/catalog";
import { workshopClashWarning, type TimeClash } from "@/lib/time-clash";
import { useBusy } from "@/lib/use-busy";
import { fetchWorkshopsToSell } from "@/lib/workshop-prices";
import { useWorkspace } from "@/lib/workspace-context";

/**
 * Add a sale to a member's account: a package, one Merch item or a workshop
 * place, at the price now or the one staff type, and how it was paid. Nothing is
 * charged here: card and PayNow mean the studio has already taken the money. A
 * workshop place is booked with it; one that overlaps another booking of theirs
 * comes back as a warning, and the same button then adds it anyway.
 *
 * The three extra choices appear only for the kinds that carry them — a Home
 * Location for an Unlimited Plan, the Cross-Location Add-On beside it, a Bound
 * Instructor for an Instructor-Bound PT package — because the backend refuses
 * each of them on anything else.
 */

interface CatalogClassPackage {
  id: string;
  name: string;
  kind: "credit_bundle" | "unlimited" | "trial";
  price_sgd: string;
  duration_months: number | null;
}

interface CatalogPtPackage {
  id: string;
  name: string;
  price_sgd: string;
  instructor_bound: boolean;
}

export function AddPackageDialog({
  clientId,
  memberName,
  onAdd,
  onClose,
}: {
  clientId: string;
  memberName: string;
  /** The booking a workshop place overlaps, when that is why it was not added; null otherwise. */
  onAdd: (payload: SalePayload) => Promise<TimeClash | null>;
  onClose: () => void;
}) {
  const { api, locations } = useWorkspace();
  const timezone = useStudioZone();
  const [choices, setChoices] = useState<SaleChoice[] | null>(null);
  const [crossLocationRateSgd, setCrossLocationRate] = useState<string | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [merchMissing, setMerchMissing] = useState(false);
  const [workshopsMissing, setWorkshopsMissing] = useState(false);
  const [instructors, setInstructors] = useState<CatalogInstructor[]>([]);

  // One per opening of the form: pressing Add again after a reply that never
  // arrived is the same sale, not a second one.
  const [requestId] = useState(() => crypto.randomUUID());
  const [picked, setPicked] = useState("");
  const [price, setPrice] = useState("");
  const [method, setMethod] = useState<StaffSaleMethod | null>(null);
  const [processedBy, setProcessedBy] = useState("");
  const [note, setNote] = useState("");
  const [locationId, setLocationId] = useState("");
  const [crossLocation, setCrossLocation] = useState(false);
  const [instructorId, setInstructorId] = useState("");
  // What the workshop picked overlaps, once the backend has said so. Another pick forgets it.
  const [clash, setClash] = useState<TimeClash | null>(null);
  const [busy, run] = useBusy();

  useEffect(() => {
    if (!api) return;
    let live = true;
    Promise.all([
      api.get<{ class_packages: CatalogClassPackage[] }>("/portal/admin/class-packages?status=active"),
      api.get<{ pt_packages: CatalogPtPackage[] }>("/portal/admin/pt-packages?status=active"),
      fetchBindableInstructors(api),
      api.get<{ global_policy: { cross_location_rate_sgd: string } }>("/portal/admin/policy"),
      // Packages can still be sold without these two, as long as the form says they are missing.
      api.get<{ merch: CatalogMerch[] }>("/portal/admin/merch").catch(() => null),
      fetchWorkshopsToSell(api, clientId).catch(() => null),
    ])
      .then(([cls, pt, roster, policy, merch, workshops]) => {
        if (!live) return;
        setChoices([
          ...cls.class_packages.map((p) => ({
            value: `class:${p.id}`,
            kind: "class" as const,
            id: p.id,
            name: p.name,
            priceSgd: p.price_sgd,
            unlimited: p.kind === "unlimited",
            durationMonths: p.duration_months,
            instructorBound: false,
          })),
          ...pt.pt_packages.map((p) => ({
            value: `pt:${p.id}`,
            kind: "pt" as const,
            id: p.id,
            name: p.name,
            priceSgd: p.price_sgd,
            unlimited: false,
            durationMonths: null,
            instructorBound: p.instructor_bound,
          })),
          ...merchChoices(merch?.merch ?? []),
          ...workshopChoices(timezone, workshops ?? []),
        ]);
        setMerchMissing(merch === null);
        setWorkshopsMissing(workshops === null);
        setInstructors(roster);
        setCrossLocationRate(policy.global_policy.cross_location_rate_sgd);
      })
      .catch(() => live && setLoadError(true));
    return () => {
      live = false;
    };
  }, [api, clientId, timezone]);

  const chosen = useMemo(
    () => (choices ?? []).find((c) => c.value === picked) ?? null,
    [choices, picked],
  );
  const studios = locations.filter((l) => !l.archivedAt);

  const form: AddPackageForm = {
    requestId,
    chosen,
    price,
    method,
    processedBy,
    note,
    locationId,
    crossLocation,
    crossLocationRateSgd,
    instructorId,
  };
  const { gift, addOnSgd, totalSgd, noteRequired } = addPackageSummary(form);
  const payload = addPackagePayload(form);

  async function add(sale: SalePayload) {
    setClash(await onAdd(clash && isWorkshopSale(sale) ? { ...sale, allow_clash: true } : sale));
  }

  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={`Add a sale — ${memberName}`}
      busy={busy}
    >
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (payload) void run(() => add(payload));
        }}
      >
        <div className="space-y-1.5">
          <Label htmlFor="add-item">Item</Label>
          <SelectMenu
            id="add-item"
            required
            search
            disabled={choices === null || loadError}
            value={picked}
            onChange={(next) => {
              setPicked(next);
              setPrice((choices ?? []).find((c) => c.value === next)?.priceSgd ?? "");
              setLocationId("");
              setCrossLocation(false);
              setInstructorId("");
              setClash(null);
            }}
            placeholder={loadError ? "Could not load the items" : choices === null ? "Loading…" : "Select an item"}
            options={(choices ?? []).map(saleOption)}
          />
          {merchMissing && (
            <p role="status" className="text-xs text-warning-ink">
              Couldn’t load the merch. Close this form and open it again to sell some.
            </p>
          )}
          {workshopsMissing && (
            <p role="status" className="text-xs text-warning-ink">
              Couldn’t load the workshops. Close this form and open it again to sell one.
            </p>
          )}
          {chosen?.kind === "workshop" && (
            <p className="text-xs text-muted">Their place is booked as soon as you add it.</p>
          )}
        </div>

        {chosen?.unlimited && (
          <div className="space-y-1.5">
            <Label htmlFor="add-location">Home studio</Label>
            <SelectMenu
              id="add-location"
              required
              value={locationId}
              onChange={setLocationId}
              placeholder="Select a studio"
              options={namedOptions(studios)}
            />
            {/* With one studio open there is no other for it to cover, and the sale is refused. */}
            {studios.length > 1 && (
              <label className="flex min-h-9 items-center gap-2 text-xs text-muted">
                <input
                  type="checkbox"
                  checked={crossLocation}
                  onChange={(e) => setCrossLocation(e.target.checked)}
                />
                Include the Cross-Location Add-On
                {crossLocation && ` (${gift ? "free with a gift" : `S$${addOnSgd} on top`})`}
              </label>
            )}
          </div>
        )}

        {chosen?.instructorBound && (
          <div className="space-y-1.5">
            <Label htmlFor="add-instructor">Bound instructor</Label>
            <SelectMenu
              id="add-instructor"
              required
              value={instructorId}
              onChange={setInstructorId}
              placeholder="Select an instructor"
              options={namedOptions(instructors)}
            />
          </div>
        )}

        <div className="space-y-1.5">
          <Label>Payment method</Label>
          <RadioGroup
            label="Payment method"
            value={gift ? "gift" : method}
            onValueChange={(next) => {
              // Leaving a gift puts a price back, so the pick is not undone by the S$0 still there.
              if (gift && next !== "gift") setPrice(chosen?.priceSgd ?? "");
              setMethod(next);
            }}
            options={STAFF_SALE_METHODS}
            className="grid grid-cols-2 gap-2 space-y-0"
          />
        </div>

        <ProcessedByField id="add-processed-by" customerName={memberName} value={processedBy} onChange={setProcessedBy} />

        <div className="space-y-1.5">
          <Label htmlFor="add-price">Price (SGD)</Label>
          <Input
            id="add-price"
            inputMode="decimal"
            autoComplete="off"
            required
            disabled={!chosen || method === "gift"}
            value={method === "gift" ? "0.00" : price}
            onChange={(e) => setPrice(e.target.value)}
          />
          {chosen && totalSgd === null && price.trim() !== "" && (
            <p className="text-xs text-error">Enter an amount in dollars, like 120.00.</p>
          )}
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="add-note">{noteRequired ? "Note (required)" : "Note (optional)"}</Label>
          <textarea
            id="add-note"
            rows={2}
            maxLength={2000}
            required={noteRequired}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            className="w-full rounded-md border border-border bg-card px-3 py-2 text-sm"
          />
        </div>

        {chosen && totalSgd !== null && (
          <div className="flex items-baseline justify-between border-t border-border pt-3 text-sm">
            <span className="text-muted">Total</span>
            <span className="font-semibold tabular-nums text-ink">S${totalSgd}</span>
          </div>
        )}

        {clash && (
          <p
            role="alert"
            className="flex items-start gap-2 rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-sm text-ink"
          >
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning-ink" aria-hidden />
            {workshopClashWarning(clash, timezone)}
          </p>
        )}

        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button type="submit" disabled={busy || !payload}>
            {submitLabel(chosen, clash !== null)}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}
