/**
 * **Instructor Permissions** (be/CONTEXT.md § Staff, be/docs/adr/0012 and 0019):
 * two switches an Admin sets per Instructor. The backend refuses, the portal
 * hides; this is the one place the portal decides what to hide, so every button
 * and nav item that depends on a switch asks `mayDo` rather than reading the role.
 */
import type { StaffRole } from "@/types";

/** Every Instructor Permission an Admin can switch, in the order the Staff page lists them. */
export const INSTRUCTOR_PERMISSIONS = ["schedule_classes", "take_pt_bookings"] as const;

export type InstructorPermission = (typeof INSTRUCTOR_PERMISSIONS)[number];

/** What a new Instructor starts with, as the backend has it: an Admin turns PT on for those who take it. */
export const DEFAULT_PERMISSIONS: readonly InstructorPermission[] = ["schedule_classes"];

export const PERMISSION_LABEL: Record<InstructorPermission, string> = {
  schedule_classes: "Schedule classes",
  take_pt_bookings: "Manage PT sessions",
};

function isPermission(key: unknown): key is InstructorPermission {
  return (INSTRUCTOR_PERMISSIONS as readonly unknown[]).includes(key);
}

/**
 * The known permissions in `keys`, in the canonical order. A key this portal
 * does not know (one the backend added later, or `manage_rosters`, which every
 * Instructor holds) is dropped: no button asks for it.
 */
export function knownPermissions(keys: readonly unknown[] | null | undefined): InstructorPermission[] {
  const held = new Set((keys ?? []).filter(isPermission));
  return INSTRUCTOR_PERMISSIONS.filter(k => held.has(k));
}

/**
 * What a save sends for the switches that are on. `manage_rosters` goes with
 * them: a backend from before it stopped being a switch replaces the whole
 * grant, and would take the roster away.
 */
export function permissionsToSave(on: readonly InstructorPermission[]): string[] {
  return [...on, "manage_rosters"];
}

/**
 * Whether this staff member may do what `key` grants. An Admin always may,
 * whatever the array says; an Instructor may when the key is held; no staff
 * member (still loading, or refused) may not.
 */
export function mayDo(
  staff: { role: StaffRole; permissions: readonly unknown[] } | null | undefined,
  key: InstructorPermission,
): boolean {
  if (!staff) return false;
  if (staff.role === "admin") return true;
  return staff.permissions.includes(key);
}
