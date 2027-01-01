"use client";
import { useState } from "react";
import { toast } from "sonner";
import { Button, Dialog, DialogFooter, Input, Label, Notice } from "@/components/ui";
import { ApiError, type Api } from "@/lib/api";
import { TENANT_REFUSALS, deleteTenant, type PlatformTenant } from "@/lib/platform";

/**
 * Delete a studio, for good.
 *
 * The one irreversible button in the super portal, so it asks for the studio's
 * address typed out — not a checkbox, not "yes" — and the backend checks the
 * same thing again. Offered only for a suspended (or archived) studio: the
 * backend refuses an active one, and suspending first is the reversible step
 * that proves nobody is working in it.
 */
export interface DeleteTenantDialogProps {
  api: Api;
  tenant: PlatformTenant | null;
  onOpenChange: (open: boolean) => void;
  onDeleted: (tenant: PlatformTenant) => void;
}

export function DeleteTenantDialog({ api, tenant, onOpenChange, onDeleted }: DeleteTenantDialogProps) {
  // The parent keys this component on the studio, so the field starts empty
  // for each studio rather than carrying one studio's typing into the next.
  const [typed, setTyped] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const matches = Boolean(tenant && typed.trim().toLowerCase() === tenant.slug);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!tenant || !matches) return;
    setSubmitting(true);
    try {
      const { deleted } = await deleteTenant(api, tenant.id, typed.trim().toLowerCase());
      toast.success(`${tenant.name} was deleted — ${deleted.rows.toLocaleString()} rows removed.`);
      onDeleted(tenant);
    } catch (err) {
      const code =
        err instanceof ApiError && err.body && typeof err.body === "object"
          ? (err.body as { error?: string }).error
          : undefined;
      // No answer at all (a timeout or a dropped connection) says nothing about
      // the server: a large studio's delete can still commit after the portal
      // gives up waiting. Only a refusal the server sent means nothing happened.
      toast.error(
        code && TENANT_REFUSALS[code]
          ? TENANT_REFUSALS[code]
          : err instanceof ApiError
            ? `Could not delete ${tenant.name}. Nothing was deleted.`
            : `No answer from the server about ${tenant.name}. The delete may still finish — refresh the list in a minute before trying again.`,
      );
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog
      open={Boolean(tenant)}
      onOpenChange={onOpenChange}
      title="Delete studio"
      dirty={false}
      busy={submitting}
      description={tenant ? `Permanently delete ${tenant.name} and everything it holds.` : ""}
    >
      {tenant && (
        <form className="flex flex-col gap-4" onSubmit={submit}>
          <Notice tone="red" role="note">
            <p>
              Every member, booking, class, package, payment record, staff account and setting
              belonging to <span className="font-medium">{tenant.name}</span> is deleted, along with
              its uploaded files. Members and staff who belong only to this studio lose their
              sign-in. <span className="font-medium">This cannot be undone.</span>
            </p>
            <p className="mt-2">Export the studio first if there is any chance you will want it back.</p>
          </Notice>

          <div className="flex flex-col gap-1.5">
            <Label htmlFor="delete-confirm">
              Type <span className="font-mono">{tenant.slug}</span> to confirm
            </Label>
            <Input
              id="delete-confirm"
              value={typed}
              onChange={e => setTyped(e.target.value)}
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              autoFocus
            />
          </div>

          <DialogFooter>
            <Button type="button" variant="ghost"onClick={() => onOpenChange(false)} disabled={submitting}>
              Cancel
            </Button>
            <Button type="submit" variant="danger" disabled={!matches || submitting}>
              {submitting ? "Deleting…" : "Delete forever"}
            </Button>
          </DialogFooter>
        </form>
      )}
    </Dialog>
  );
}
