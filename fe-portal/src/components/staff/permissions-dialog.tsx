"use client";
import { useState } from "react";
import { Button, Dialog, DialogFooter } from "@/components/ui";
import { knownPermissions, type InstructorPermission } from "@/lib/instructor-permissions";
import { useBusy } from "@/lib/use-busy";
import { PermissionSwitches } from "./permission-switches";

/** The one place an Instructor's permissions are changed. Nothing is saved until Save. */
export function PermissionsDialog({
  staff,
  onSave,
  onClose,
}: {
  staff: { id: string; name: string; permissions: string[] | null };
  onSave: (permissions: InstructorPermission[]) => Promise<void>;
  onClose: () => void;
}) {
  const stored = knownPermissions(staff.permissions);
  const [permissions, setPermissions] = useState(stored);
  const [saving, run] = useBusy();

  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={`${staff.name}’s permissions`}
      // The switches are buttons, which the dialog can't see change.
      dirty={permissions.join() !== stored.join()}
      busy={saving}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void run(() => onSave(permissions));
        }}
      >
        <PermissionSwitches idPrefix={`perm-${staff.id}`} value={permissions} onChange={setPermissions} disabled={saving} />
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button type="submit" disabled={saving}>
            {saving ? "Saving…" : "Save"}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}
