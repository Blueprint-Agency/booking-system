"use client";
import { useEffect, useMemo } from "react";
import { Label, SelectMenu } from "@/components/ui";
import { PayInput } from "@/components/schedule/pay-input";
import { instructorOption, type InstructorLeave } from "@/components/schedule/instructor-leave";
import type { CatalogInstructor } from "@/lib/catalog";

/**
 * Supporting instructors with their per-session pay: one row each, laid out like
 * the main instructor / main pay pair above it, plus a picker for the next one.
 * Serves class edit, PT edit and the new-class form.
 *
 * The one rule it exists to hold: an instructor can never be both main and
 * supporting. The main pick is dropped from the options AND from the rows —
 * choosing a main who is already supporting removes the supporting row, rather
 * than letting the backend refuse the save with
 * `supporting_instructor_duplicates_main`.
 *
 * What is deliberately NOT a caller: the corporate scheduling dialog and the
 * workshop editor. Both carry bare instructor ids with no pay at all and lay
 * their rows out differently, so folding them in would mean a pay-optional,
 * layout-switching component — a wider interface than the duplication costs.
 */

export interface SupportingRow {
  instructorId: string;
  pay: string;
}

export function SupportingInstructorsField({
  instructors,
  mainInstructorId,
  value,
  onChange,
  onLeave,
  startTime,
  disabled = false,
  saving = false,
  payLockedFor = [],
  alreadyOn = [],
}: {
  /** Who may be picked. */
  instructors: CatalogInstructor[];
  /** Who was on the event when it was read: named here even when no longer among `instructors`. */
  alreadyOn?: readonly CatalogInstructor[];
  mainInstructorId: string;
  value: SupportingRow[];
  onChange: (rows: SupportingRow[]) => void;
  /** Who is away on the chosen date — greyed and labelled. A hint; see
   *  `instructor-leave`. Omitted (or empty) before a date is picked. */
  onLeave: InstructorLeave;
  /** The class's intended start, `HH:MM` — sharpens a half-day absence from a
   *  label into a greyed option. Omitted where the form has no time. */
  startTime?: string;
  /** The event can't be edited at all (cancelled) — the picker is hidden. */
  disabled?: boolean;
  /** A save is in flight — the fields are frozen but stay visible. */
  saving?: boolean;
  /** Instructors whose pay can't be changed here (a started class prices them in Finance). */
  payLockedFor?: readonly string[];
}) {
  const available = useMemo(
    () =>
      instructors.filter(
        (i) => i.id !== mainInstructorId && !value.some((s) => s.instructorId === i.id),
      ),
    [instructors, mainInstructorId, value],
  );

  // Drop any row that duplicates the main instructor.
  useEffect(() => {
    if (!mainInstructorId) return;
    if (value.some((s) => s.instructorId === mainInstructorId)) {
      onChange(value.filter((s) => s.instructorId !== mainInstructorId));
    }
  }, [mainInstructorId, value, onChange]);

  return (
    <div className="space-y-1.5 sm:col-span-2">
      <Label>Supporting instructors</Label>
      <div className="space-y-3">
        {value.map((s, idx) => {
          const picked = [...instructors, ...alreadyOn].find((i) => i.id === s.instructorId);
          const name = picked?.name ?? "Unknown";
          return (
            <div key={s.instructorId} className="grid gap-4 sm:grid-cols-2">
              <SelectMenu
                value={s.instructorId}
                ariaLabel={`Supporting instructor ${idx + 1}`}
                disabled={disabled || saving}
                onChange={(instructorId) =>
                  onChange(
                    value.map((row) =>
                      row.instructorId === s.instructorId ? { ...row, instructorId } : row,
                    ),
                  )
                }
                options={[
                  picked
                    ? instructorOption(picked, onLeave, startTime)
                    : { value: s.instructorId, label: name },
                  ...available.map((i) => instructorOption(i, onLeave, startTime)),
                ]}
              />
              <div className="flex items-start gap-2">
                <PayInput
                  // Blank leaves them Unpriced, priced later from Finance.
                  placeholder="Pay (S$) · optional"
                  aria-label={`${name} pay (S$) · optional`}
                  value={s.pay}
                  disabled={disabled || saving || payLockedFor.includes(s.instructorId)}
                  onChange={(pay) =>
                    onChange(value.map((row) => (row.instructorId === s.instructorId ? { ...row, pay } : row)))
                  }
                />
                <button
                  type="button"
                  disabled={disabled || saving}
                  onClick={() =>
                    onChange(value.filter((row) => row.instructorId !== s.instructorId))
                  }
                  className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-md text-base text-muted hover:bg-paper hover:text-ink disabled:opacity-50"
                  aria-label={`Remove ${name}`}
                >
                  ×
                </button>
              </div>
            </div>
          );
        })}
        {!disabled && available.length > 0 && (
          <div className="grid gap-4 sm:grid-cols-2">
            <SelectMenu
              value=""
              ariaLabel="Add supporting instructor"
              disabled={saving}
              onChange={(instructorId) => onChange([...value, { instructorId, pay: "" }])}
              placeholder={value.length === 0 ? "+ Add supporting instructor" : "+ Add another"}
              options={available.map((i) => instructorOption(i, onLeave, startTime))}
            />
          </div>
        )}
        {value.length === 0 && available.length === 0 && (
          <span className="text-xs text-muted">No additional instructors available.</span>
        )}
      </div>
    </div>
  );
}
