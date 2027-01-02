"use client";
import { Switch } from "@/components/ui";
import { INSTRUCTOR_PERMISSIONS, PERMISSION_LABEL, type InstructorPermission } from "@/lib/instructor-permissions";

/**
 * The Instructor Permission switches (be/docs/adr/0019). Controlled: the caller
 * holds the grant and decides when it is saved.
 */
export function PermissionSwitches({
  value,
  onChange,
  disabled,
  idPrefix,
}: {
  value: readonly InstructorPermission[];
  onChange: (next: InstructorPermission[]) => void;
  disabled?: boolean;
  idPrefix: string;
}) {
  return (
    <div className="divide-y divide-border">
      {INSTRUCTOR_PERMISSIONS.map(key => {
        const id = `${idPrefix}-${key}`;
        const on = value.includes(key);
        return (
          <div key={key} className="flex min-h-12 items-center justify-between gap-4">
            <label htmlFor={id} className="min-w-0 flex-1 py-3 text-sm text-ink">
              {PERMISSION_LABEL[key]}
            </label>
            <Switch
              id={id}
              checked={on}
              disabled={disabled}
              // Canonical order, so a saved grant reads the same however it was clicked.
              onChange={() => onChange(INSTRUCTOR_PERMISSIONS.filter(k => (k === key ? !on : value.includes(k))))}
            />
          </div>
        );
      })}
    </div>
  );
}
