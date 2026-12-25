"use client";
import { useState } from "react";
import { Dialog, DialogFooter, Button, Input, Label } from "@/components/ui";
import { PromotionsEditor } from "./promotions-editor";
import { EntityPicker } from "./entity-picker";
import { TrialCheckbox } from "./trial-checkbox";
import { hasPromotionOverlap } from "@/lib/promotions";
import { sameValue } from "@/lib/unsaved-changes";
import { useBusy } from "@/lib/use-busy";
import type { PtPackage, PtSessionType, Promotion } from "@/types";

export function PtPackageDialog({
  pkg,
  onSave,
  onClose,
}: {
  pkg: PtPackage | null;
  onSave: (pkg: PtPackage) => Promise<void>;
  onClose: () => void;
}) {
  const [name, setName] = useState(pkg?.name ?? "");
  const [sessionType, setSessionType] = useState<PtSessionType>(pkg?.sessionType ?? "1on1");
  const [numSessions, setNumSessions] = useState<string>(pkg?.numSessions.toString() ?? "");
  const [validityDays, setValidityDays] = useState<string>(pkg?.validityDays.toString() ?? "");
  const [instructorBound, setInstructorBound] = useState<boolean>(pkg?.instructorBound ?? false);
  // Fixed once the package is made: the server takes it on create only.
  const [isTrial, setIsTrial] = useState<boolean>(pkg?.isTrial ?? false);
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
    const next: PtPackage = {
      id:pkg?.id ?? `pt-${Date.now().toString(36)}`,
      entityId,
      name: name.trim(),
      sessionType,
      numSessions: Number(numSessions),
      validityDays: Number(validityDays),
      instructorBound,
      isTrial,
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
      title={pkg ? "Edit PT package" : "Add PT package"}
      busy={busy}
      // The session type and the promotions are changed by buttons, which the dialog can't see.
      dirty={
        sessionType !== (pkg?.sessionType ?? "1on1") || !sameValue(promotions, pkg?.promotions ?? [])
          ? true
          : undefined
      }
    >
      <form className="space-y-4" onSubmit={handleSubmit}>
        <div className="space-y-1.5">
          <Label>Session type</Label>
          <div className="flex gap-2">
            {(["1on1", "2on1"] as const).map((t) => (
              <button
                key={t}
                type="button"
                onClick={() => setSessionType(t)}
                className={`min-h-10 flex-1 rounded-lg border px-3 py-2 text-sm font-medium transition ${
                  sessionType === t
                    ? "border-accent bg-accent/10 text-accent"
                    : "border-border bg-paper text-muted hover:bg-warm hover:text-ink"
                }`}
              >
                {t === "1on1" ? "1-on-1" : "2-on-1"}
              </button>
            ))}
          </div>
        </div>

        <TrialCheckbox
          id="pt-trial"
          checked={isTrial}
          onChange={setIsTrial}
          locked={pkg !== null}
          hint={`For members new to ${sessionType === "1on1" ? "1-on-1" : "2-on-1"} sessions in this Entity. Each member can buy one here, once.`}
        />

        <EntityPicker
          value={entityId}
          onChange={setEntityId}
          saved={pkg?.entityId ? { id: pkg.entityId, name: pkg.entityName ?? null } : null}
          previewPath={pkg ? `/portal/admin/pt-packages/${pkg.id}/entity-preview` : undefined}
          onReady={setEntityReady}
        />

        <div className="space-y-1.5">
          <Label htmlFor="pt-name">Name</Label>
          <Input
            id="pt-name"
            required
            maxLength={160}
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g. 5-Session 1-on-1 Pack"
          />
        </div>

        <div className="grid gap-3 sm:grid-cols-3">
          <div className="space-y-1.5">
            <Label htmlFor="pt-sessions">Number of sessions</Label>
            <Input
              id="pt-sessions"
              required
              type="number"
              min={1}
              max={200}
              value={numSessions}
              onChange={(e) => setNumSessions(e.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="pt-validity">Validity (days)</Label>
            <Input
              id="pt-validity"
              required
              type="number"
              min={1}
              max={3650}
              value={validityDays}
              onChange={(e) => setValidityDays(e.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="pt-price">Price (SGD)</Label>
            <Input
              id="pt-price"
              required
              type="number"
              min={0}
              step={1}
              value={priceSgd}
              onChange={(e) => setPriceSgd(e.target.value)}
            />
          </div>
        </div>

        {/* Instructor-Bound. Off by default, and editing it here moves future
            sales only — a package a member already bought keeps the instructor
            it was sold with. */}
        <label className="flex items-start gap-3 rounded-lg border border-border bg-paper px-3 py-2.5 cursor-pointer transition hover:bg-warm">
          <input
            type="checkbox"
            checked={instructorBound}
            onChange={(e) => setInstructorBound(e.target.checked)}
            className="mt-0.5 h-4 w-4 rounded border-border text-accent focus:ring-accent"
          />
          <span className="min-w-0">
            <span className="block text-sm font-medium text-ink">Instructor-bound</span>
            <span className="mt-0.5 block text-xs text-muted">
              The member picks one instructor at checkout, and every session in the package
              is with them. Changing this affects future sales only.
            </span>
          </span>
        </label>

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
            {pkg ? "Save" : "Create"}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}
