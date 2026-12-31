"use client";
import { useEffect, useMemo, useState } from "react";
import { Button, Dialog, DialogFooter, Input, Label, RadioGroup } from "@/components/ui";
import {
  addPackagePayload,
  addPackageSummary,
  STAFF_SALE_METHODS,
  type AddPackageForm,
  type AddPackagePayload,
  type PackageChoice,
  type StaffSaleMethod,
} from "@/lib/add-package";
import { fetchBindableInstructors, type CatalogInstructor } from "@/lib/catalog";
import { useBusy } from "@/lib/use-busy";
import { useWorkspace } from "@/lib/workspace-context";

/**
 * Add a package to a member's account as a sale: any package on sale, at the
 * catalogue price or the one staff type, and how it was paid. Nothing is charged
 * here: card and PayNow mean the studio has already taken the money.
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

const SELECT = "h-10 w-full rounded-md border border-border bg-card px-3 py-2 text-sm";

export function AddPackageDialog({
  memberName,
  onAdd,
  onClose,
}: {
  memberName: string;
  onAdd: (payload: AddPackagePayload) => Promise<void>;
  onClose: () => void;
}) {
  const { api, locations } = useWorkspace();
  const [choices, setChoices] = useState<PackageChoice[] | null>(null);
  const [crossLocationRateSgd, setCrossLocationRate] = useState<string | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [instructors, setInstructors] = useState<CatalogInstructor[]>([]);

  // One per opening of the form: pressing Add again after a reply that never
  // arrived is the same sale, not a second one.
  const [requestId] = useState(() => crypto.randomUUID());
  const [picked, setPicked] = useState("");
  const [price, setPrice] = useState("");
  const [method, setMethod] = useState<StaffSaleMethod | null>(null);
  const [note, setNote] = useState("");
  const [locationId, setLocationId] = useState("");
  const [crossLocation, setCrossLocation] = useState(false);
  const [instructorId, setInstructorId] = useState("");
  const [busy, run] = useBusy();

  useEffect(() => {
    if (!api) return;
    let live = true;
    Promise.all([
      api.get<{ class_packages: CatalogClassPackage[] }>("/portal/admin/class-packages?status=active"),
      api.get<{ pt_packages: CatalogPtPackage[] }>("/portal/admin/pt-packages?status=active"),
      fetchBindableInstructors(api),
      api.get<{ global_policy: { cross_location_rate_sgd: string } }>("/portal/admin/policy"),
    ])
      .then(([cls, pt, roster, policy]) => {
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
        ]);
        setInstructors(roster);
        setCrossLocationRate(policy.global_policy.cross_location_rate_sgd);
      })
      .catch(() => live && setLoadError(true));
    return () => {
      live = false;
    };
  }, [api]);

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
    note,
    locationId,
    crossLocation,
    crossLocationRateSgd,
    instructorId,
  };
  const { gift, addOnSgd, totalSgd, noteRequired } = addPackageSummary(form);
  const payload = addPackagePayload(form);

  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={`Add a package — ${memberName}`}
      busy={busy}
      description="Records a package you have already been paid for, or a gift. No card is charged here. The receipt goes in the customer’s account."
    >
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (payload) void run(() => onAdd(payload));
        }}
      >
        <div className="space-y-1.5">
          <Label htmlFor="add-package">Package</Label>
          <select
            id="add-package"
            required
            disabled={choices === null || loadError}
            value={picked}
            onChange={(e) => {
              setPicked(e.target.value);
              setPrice((choices ?? []).find((c) => c.value === e.target.value)?.priceSgd ?? "");
              setLocationId("");
              setCrossLocation(false);
              setInstructorId("");
            }}
            className={SELECT}
          >
            <option value="">
              {loadError
                ? "Could not load the packages"
                : choices === null
                  ? "Loading…"
                  : "Select a package"}
            </option>
            {(choices ?? []).map((c) => (
              <option key={c.value} value={c.value}>
                {c.name} — S${c.priceSgd}
              </option>
            ))}
          </select>
          <p className="text-xs text-muted">It starts at the customer&apos;s first booking.</p>
        </div>

        {chosen?.unlimited && (
          <div className="space-y-1.5">
            <Label htmlFor="add-location">Home studio</Label>
            <select
              id="add-location"
              required
              value={locationId}
              onChange={(e) => setLocationId(e.target.value)}
              className={SELECT}
            >
              <option value="">Select a studio</option>
              {studios.map((l) => (
                <option key={l.id} value={l.id}>
                  {l.name}
                </option>
              ))}
            </select>
            <label className="flex min-h-9 items-center gap-2 text-xs text-muted">
              <input
                type="checkbox"
                checked={crossLocation}
                onChange={(e) => setCrossLocation(e.target.checked)}
              />
              Include the Cross-Location Add-On
              {crossLocation && ` (${gift ? "free with a gift" : `S$${addOnSgd} on top`})`}
            </label>
          </div>
        )}

        {chosen?.instructorBound && (
          <div className="space-y-1.5">
            <Label htmlFor="add-instructor">Bound instructor</Label>
            <select
              id="add-instructor"
              required
              value={instructorId}
              onChange={(e) => setInstructorId(e.target.value)}
              className={SELECT}
            >
              <option value="">Select an instructor</option>
              {instructors.map((i) => (
                <option key={i.id} value={i.id}>
                  {i.name}
                </option>
              ))}
            </select>
            <p className="text-xs text-muted">This package&apos;s sessions go to one instructor.</p>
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
            className="grid grid-cols-3 gap-2 space-y-0"
          />
        </div>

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
          {gift && <p className="text-xs text-muted">S$0 is recorded as a gift and not counted in your sales.</p>}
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
            placeholder={
              !noteRequired
                ? "For staff only, such as a payment reference."
                : gift
                  ? "Why this is free. Only staff see it."
                  : "Why the price is different. Only staff see it."
            }
            className="w-full rounded-md border border-border bg-card px-3 py-2 text-sm"
          />
        </div>

        {chosen && totalSgd !== null && (
          <div className="flex items-baseline justify-between border-t border-border pt-3 text-sm">
            <span className="text-muted">Total</span>
            <span className="font-semibold tabular-nums text-ink">S${totalSgd}</span>
          </div>
        )}

        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button type="submit" disabled={busy || !payload}>
            Add package
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}
