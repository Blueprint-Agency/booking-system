"use client";
import { Switch } from "@/components/ui";
import {
  INSTRUCTOR_PERMISSIONS,
  PERMISSION_HINT,
  PERMISSION_LABEL,
  type InstructorPermission,
} from "@/lib/instructor-permissions";

/**
 * The three Instructor Permission switches (be/docs/adr/0012). Controlled: the
 * caller holds the grant and decides when it is saved. `compact` is the staff
 * row's one-line form; otherwise each switch carries its hint, for a dialog.
 */
export function PermissionSwitches({
  value,
  onChange,
  disabled,
  compact,
  idPrefix,
}: {
  value: readonly InstructorPermission[];
  onChange: (next: InstructorPermission[]) => void;
  disabled?: boolean;
  compact?: boolean;
  idPrefix: string;
}) {
  function toggle(key: InstructorPermission) {
    const next = value.includes(key) ? value.filter(k => k !== key) : [...value, key];
    // Canonical order, so a saved grant reads the same however it was clicked.
    onChange(INSTRUCTOR_PERMISSIONS.filter(k => next.includes(k)));
  }

  return (
    // Far enough apart on a touch screen that one switch's hit area never covers the next's.
    <div className={compact ? "flex flex-wrap gap-x-6 gap-y-2 pointer-coarse:gap-y-7" : "space-y-3"}>
      {INSTRUCTOR_PERMISSIONS.map(key => {
        const id = `${idPrefix}-${key}`;
        return (
          <div key={key} className={compact ? "flex items-center gap-2.5" : "flex items-start gap-3"}>
            <Switch
              id={id}
              checked={value.includes(key)}
              disabled={disabled}
              onChange={() => toggle(key)}
              aria-describedby={compact ? undefined : `${id}-hint`}
            />
            <div className="min-w-0">
              <label htmlFor={id} className="text-sm text-ink">
                {PERMISSION_LABEL[key]}
              </label>
              {!compact && (
                <p id={`${id}-hint`} className="text-xs text-muted">
                  {PERMISSION_HINT[key]}
                </p>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}
