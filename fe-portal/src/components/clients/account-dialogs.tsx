"use client";
import { useState } from "react";
import { Button, Dialog, DialogFooter, Input, Label, Textarea } from "@/components/ui";
import type { ApiPackage } from "@/lib/customer-profile";
import { MAX_PACKAGE_BALANCE } from "@/lib/package-balance";
import { useBusy } from "@/lib/use-busy";

/** A field that has to hold the customer's email before the button under it works. */
function TypeEmail({ id, email, typed, onTyped }: { id: string; email: string; typed: string; onTyped: (v: string) => void }) {
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>
        Type <span className="break-all text-ink">{email}</span> to confirm
      </Label>
      <Input
        id={id}
        autoFocus
        autoComplete="off"
        value={typed}
        onChange={(e) => onTyped(e.target.value)}
        placeholder={email}
      />
    </div>
  );
}

const sameEmail = (typed: string, email: string) => typed.trim().toLowerCase() === email.trim().toLowerCase();

/**
 * Permanent deletion, beside blocking. Nothing about the member is left
 * to restore, so the dialog offers the download first and asks for the email
 * typed out, as blocking does.
 */
export function DeleteClientDialog({
  email,
  name,
  exporting,
  onDownload,
  onClose,
  onConfirm,
}: {
  email: string;
  name: string;
  exporting: boolean;
  onDownload: () => void;
  onClose: () => void;
  onConfirm: () => Promise<void>;
}) {
  const [typed, setTyped] = useState("");
  const [busy, run] = useBusy();
  const matches = sameEmail(typed, email);
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={`Delete ${name} permanently?`}
      description="This can’t be undone. Payments stay in your accounts."
      dirty={false}
      busy={busy}
    >
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (matches) void run(onConfirm);
        }}
      >
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 rounded-md border border-border bg-paper px-3 py-2 text-sm">
          <span className="text-muted">Answering a data request? Download their data first.</span>
          <Button type="button" variant="ghost" size="sm" className="text-accent" onClick={onDownload} disabled={exporting || busy}>
            {exporting ? "Downloading…" : "Download data"}
          </Button>
        </div>
        <TypeEmail id="confirm-delete-email" email={email} typed={typed} onTyped={setTyped} />
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button type="submit" variant="danger" disabled={!matches || busy}>
            {busy ? "Deleting…" : "Delete permanently"}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}

export function BlockClientDialog({
  email,
  name,
  onClose,
  onConfirm,
}: {
  email: string;
  name: string;
  onClose: () => void;
  onConfirm: () => Promise<void>;
}) {
  const [typed, setTyped] = useState("");
  const [busy, run] = useBusy();
  const matches = sameEmail(typed, email);
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={`Block ${name}?`}
      description="They won’t be able to sign in."
      dirty={false}
      busy={busy}
    >
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (matches) void run(onConfirm);
        }}
      >
        <TypeEmail id="confirm-email" email={email} typed={typed} onTyped={setTyped} />
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button type="submit" variant="danger" disabled={!matches || busy}>
            {busy ? "Blocking…" : "Block customer"}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}

export function AdjustmentDialog({
  pkg,
  onSubmit,
  onClose,
}: {
  pkg: ApiPackage;
  onSubmit: (delta: number, reason: string) => Promise<void>;
  onClose: () => void;
}) {
  const [busy, run] = useBusy();
  const [delta, setDelta] = useState("");
  const [reason, setReason] = useState("");
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={`Manual adjustment — ${pkg.package_name}`}
      busy={busy}
    >
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          const n = Number(delta);
          if (!n || !reason.trim()) return;
          void run(() => onSubmit(n, reason.trim()));
        }}
      >
        <div className="text-sm text-muted">
          Current balance:{" "}
          <span className="font-semibold text-ink">{pkg.credits_or_sessions_remaining ?? 0}</span>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="delta">Adjustment</Label>
          <Input
            id="delta"
            required
            type="number"
            min={-MAX_PACKAGE_BALANCE}
            max={MAX_PACKAGE_BALANCE}
            value={delta}
            onChange={(e) => setDelta(e.target.value)}
            placeholder="+1, -2, …"
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="reason">Reason (required)</Label>
          <Textarea
            id="reason"
            required
            maxLength={2000}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
          />
        </div>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button type="submit" disabled={busy}>Apply adjustment</Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}
