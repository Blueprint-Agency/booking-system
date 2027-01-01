"use client";
import { useState } from "react";
import { Dialog, DialogFooter, Button, Input, Label, RadioGroup, Textarea } from "@/components/ui";
import { PromotionsEditor } from "./promotions-editor";
import { EntityPicker } from "./entity-picker";
import { TrialCheckbox } from "./trial-checkbox";
import { hasPromotionOverlap } from "@/lib/promotions";
import { sameValue } from "@/lib/unsaved-changes";
import { useBusy } from "@/lib/use-busy";
import type { ClassPackage, ClassPackageKind, Promotion } from "@/types";

export function ClassPackageDialog({
  pkg,
  onSave,
  onClose,
}: {
  pkg: ClassPackage | null;
  onSave: (pkg: ClassPackage) => Promise<void>;
  onClose: () => void;
}) {
  const [name, setName] = useState(pkg?.name ?? "");
  const [description, setDescription] = useState(pkg?.description ?? "");
  const [kind, setKind] = useState<ClassPackageKind>(pkg?.kind ?? "credit_bundle");
  // Fixed once the package is made, like its type: the server takes it on create only.
  const [isTrial, setIsTrial] = useState<boolean>(pkg?.isTrial ?? false);
  const [credits, setCredits] = useState<string>(pkg?.credits?.toString() ?? "");
  const [validityDays, setValidityDays] = useState<string>(pkg?.validityDays?.toString() ?? "");
  const [durationMonths, setDurationMonths] = useState<string>(pkg?.durationMonths?.toString() ?? "");
  const [priceSgd, setPriceSgd] = useState<string>(pkg?.priceSgd.toString() ?? "");
  const [promotions, setPromotions] = useState<Promotion[]>(pkg?.promotions ?? []);
  // The Entity it is sold under; a new package starts in the studio's first.
  const [entityId, setEntityId] = useState<string>(pkg?.entityId ?? "");
  const [entityReady, setEntityReady] = useState(false);
  const promosOverlap = hasPromotionOverlap(promotions);
  const [busy, run] = useBusy();

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (promosOverlap || !entityReady) return;
    const next: ClassPackage = {
      id:pkg?.id ?? `cp-${Date.now().toString(36)}`,
      entityId,
      name: name.trim(),
      description: description.trim(),
      kind,
      isTrial,
      credits: kind === "credit_bundle" ? Number(credits) : null,
      // Validity is required, not optional — "never expires" has left the
      // domain. The days count from the member's first booking, not purchase.
      validityDays: kind === "credit_bundle" ? Number(validityDays) : null,
      durationMonths: kind === "unlimited" ? Number(durationMonths) : null,
      priceSgd: Number(priceSgd),
      status: pkg?.status ?? "active",
      promotions,
    };
    void run(() => onSave(next));
  }

  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={pkg ? "Edit package" : "Add package"}
      busy={busy}
      // Promotions are added and removed by buttons, which the dialog can't see.
      dirty={sameValue(promotions, pkg?.promotions ?? []) ? undefined : true}
    >
      <form className="space-y-4" onSubmit={handleSubmit}>
        <div className="space-y-1.5">
          <Label>Type</Label>
          <RadioGroup
            label="Type"
            value={kind}
            onValueChange={setKind}
            options={[
              { value: "credit_bundle", label: "Credit bundle" },
              { value: "unlimited", label: "Unlimited" },
            ]}
            className="grid gap-2 space-y-0 min-[340px]:grid-cols-2"
          />
        </div>

        <TrialCheckbox
          id="pkg-trial"
          checked={isTrial}
          onChange={setIsTrial}
          locked={pkg !== null}
        />

        <EntityPicker
          value={entityId}
          onChange={setEntityId}
          saved={pkg?.entityId ? { id: pkg.entityId, name: pkg.entityName ?? null } : null}
          previewPath={pkg ? `/portal/admin/class-packages/${pkg.id}/entity-preview` : undefined}
          onReady={setEntityReady}
        />

        <div className="space-y-1.5">
          <Label htmlFor="pkg-name">Name</Label>
          <Input
            id="pkg-name"
            required
            maxLength={160}
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={
              isTrial
                ? "e.g. Intro Group Package"
                : kind === "credit_bundle"
                ? "e.g. 5-Class Pack"
                : "e.g. Monthly Unlimited"
            }
          />
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="pkg-desc">
            Description {isTrial ? "" : "(optional)"}
          </Label>
          <Textarea
            id="pkg-desc"
            required={isTrial}
            rows={2}
            maxLength={280}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="Shown to customers"
          />
        </div>

        {kind === "credit_bundle" && (
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="pkg-credits">Credits</Label>
              <Input
                id="pkg-credits"
                required
                type="number"
                min={1}
                value={credits}
                onChange={(e) => setCredits(e.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="pkg-validity">Validity (days)</Label>
              <Input
                id="pkg-validity"
                required
                type="number"
                min={1}
                max={3650}
                value={validityDays}
                onChange={(e) => setValidityDays(e.target.value)}
              />
            </div>
          </div>
        )}

        {kind === "unlimited" && (
          <div className="space-y-1.5">
            <Label htmlFor="pkg-duration">Duration (months)</Label>
            <Input
              id="pkg-duration"
              required
              type="number"
              min={1}
              max={120}
              value={durationMonths}
              onChange={(e) => setDurationMonths(e.target.value)}
            />
          </div>
        )}

        <div className="space-y-1.5">
          <Label htmlFor="pkg-price">Price (SGD)</Label>
          <Input
            id="pkg-price"
            required
            type="number"
            min={0}
            step={1}
            value={priceSgd}
            onChange={(e) => setPriceSgd(e.target.value)}
          />
        </div>

        <PromotionsEditor
          basePriceSgd={Number(priceSgd) || 0}
          value={promotions}
          onChange={setPromotions}
        />

        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button type="submit" disabled={busy || promosOverlap ||!entityReady}>
            {pkg ? "Save" : "Add"}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}
