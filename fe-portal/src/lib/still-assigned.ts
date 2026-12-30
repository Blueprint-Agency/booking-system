// Archiving a staff member who still has sessions to teach is refused
// `409 staff_still_assigned`, listing every one (be/src/services/auth/
// staff-archive.ts). This reads that list, for the archive dialog to show each
// with a link to where it is handed over or cancelled.

import { ApiError } from "./api";

export interface AssignedSession {
  kind: "class" | "pt_session" | "workshop" | "corporate_session";
  id: string;
  title: string;
  /** A workshop's next day not yet over. */
  starts_at: string;
  ends_at: string;
}

const PAGE: Record<AssignedSession["kind"], string> = {
  class: "class",
  pt_session: "pt",
  workshop: "workshop",
  corporate_session: "corporate",
};

const KIND_LABEL: Record<AssignedSession["kind"], string> = {
  class: "Class",
  pt_session: "Private session",
  workshop: "Workshop",
  corporate_session: "Corporate session",
};

/** The sessions a refused archive lists, or null when `err` is anything else. */
export function assignedSessionsOf(err: unknown): AssignedSession[] | null {
  if (!(err instanceof ApiError)) return null;
  const body = err.body as { error?: string; sessions?: AssignedSession[] } | null;
  return body?.error === "staff_still_assigned" && Array.isArray(body.sessions) ? body.sessions : null;
}

export const assignedSessionHref = (s: AssignedSession): string => `/admin/schedule/${PAGE[s.kind]}/${s.id}`;

/** "Class · Flow basics"; a private session's title is only its kind. */
export function assignedSessionLabel(s: AssignedSession): string {
  return s.title === KIND_LABEL[s.kind] ? s.title : `${KIND_LABEL[s.kind]} · ${s.title}`;
}
