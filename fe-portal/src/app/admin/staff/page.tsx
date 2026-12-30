"use client";
import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import {
  Plus,
  Mail,
  Archive,
  RefreshCw,
  X,
  Shield,
  Sparkles,
  RotateCcw,
  Trash2,
  Eye,
} from "lucide-react";
import { toast } from "sonner";
import {
  Avatar,
  Badge,
  Button,
  Dialog,
  DialogFooter,
  EmptyState,
  Input,
  Label,
  LoadFailure,
  PageHeader,
  Tabs,
  TabsList,
  TabsTrigger,
} from "@/components/ui";
import { ApiError } from "@/lib/api";
import { answeredElsewhere } from "@/lib/failed-read";
import { useAttention } from "@/components/attention/attention-provider";
import { withoutParams } from "@/lib/attention";
import { staffLinkTarget, type StaffLinkTarget } from "@/lib/staff-deep-link";
import { useStudioZone } from "@/components/brand/brand-provider";
import { useWorkspace } from "@/lib/workspace-context";
import { formatDate, formatDateTime, formatRelative } from "@/lib/formatters";
import {
  assignedSessionHref,
  assignedSessionLabel,
  assignedSessionsOf,
  type AssignedSession,
} from "@/lib/still-assigned";
import { Link } from "@/components/ui/link";
import { isPlaceholderEmail } from "@/lib/placeholder-email";
import {
  INSTRUCTOR_PERMISSIONS,
  knownPermissions,
  type InstructorPermission,
} from "@/lib/instructor-permissions";
import { PermissionSwitches } from "@/components/staff/permission-switches";
import {
  StaffEditDialog,
  type PendingEmail,
  type StaffEditPatch,
} from "@/components/staff/staff-edit-dialog";

// ---------------- API shapes ----------------

interface StaffApiRow {
  id: string;
  email: string;
  /** A new address awaiting its confirmation link; `email` signs in until then. */
  pending_email: PendingEmail | null;
  name: string;
  /** Their own Profile picture; nobody else can change it. */
  photo_url: string | null;
  first_name: string | null;
  last_name: string | null;
  phone: string | null;
  address: string | null;
  gender: "female" | "male" | "non_binary" | "prefer_not_to_say" | null;
  bio: string | null;
  languages: string[] | null;
  role: "admin" | "instructor";
  status: "pending" | "active" | "archived";
  /** An Instructor's granted Instructor Permissions; null for an Admin. */
  permissions: string[] | null;
  invited_at: string | null;
  accepted_at: string | null;
  archived_at: string | null;
  /** Assigned Days — every staff member's, admins included. */
  annual_leave_days?: number;
  medical_leave_days?: number;
  study_leave_days?: number;
  /** This Leave Year's figures, for every staff member. Remaining is what an admin
   *  edits; Carried and Pool are the context they edit against. */
  annual_carried_days?: number;
  annual_pool_days?: number;
  annual_remaining_days?: number;
  medical_carried_days?: number;
  medical_pool_days?: number;
  medical_remaining_days?: number;
  study_carried_days?: number;
  study_pool_days?: number;
  study_remaining_days?: number;
}

interface InvitationApiRow {
  id: string;
  email: string;
  role: "admin" | "instructor";
  status: "pending" | "accepted" | "revoked" | "expired";
  expires_at: string;
  created_at: string;
  invited_by_staff_name: string | null;
}

type InvitableRole = "admin" | "instructor";

interface StaffListResponse {
  staff: StaffApiRow[];
  invitations: InvitationApiRow[];
}

// ---------------- Page ----------------

type StaffTab = "admin" | "instructors";

// `useSearchParams` (the bell's `?invitation=` / `?staff=` links) needs a Suspense boundary.
export default function StaffPage() {
  return (
    <Suspense fallback={null}>
      <StaffView />
    </Suspense>
  );
}

function StaffView() {
  const { api, currentStaff } = useWorkspace();
  const timezone = useStudioZone();
  // The bell follows a resend, a revoke or a new address without waiting for the next poll.
  const { refresh: refreshAttention } = useAttention();
  const search = useSearchParams();
  const pathname = usePathname();
  const router = useRouter();
  /** The invitation a bell link named: ringed and scrolled to. */
  const [highlightInviteId, setHighlightInviteId] = useState<string | null>(null);
  const [staff, setStaff] = useState<StaffApiRow[]>([]);
  const [invites, setInvites] = useState<InvitationApiRow[]>([]);
  const [tab, setTab] = useState<StaffTab>("admin");
  const [view, setView] = useState<"active" | "archived">("active");
  const [loading, setLoading] = useState(true);
  // The staff list has never been read: the page says so, and draws no counts,
  // no "No active … yet" and no hidden invitations.
  const [loadFailed, setLoadFailed] = useState(false);
  const [everLoaded, setEverLoaded] = useState(false);
  const nothingLoaded = loadFailed && !everLoaded;
  const [inviteDialog, setInviteDialog] = useState(false);
  const [revokeTarget, setRevokeTarget] = useState<InvitationApiRow | null>(null);
  const [busyInviteId, setBusyInviteId] = useState<string | null>(null);
  const [archiveTarget, chooseArchiveTarget] = useState<StaffApiRow | null>(null);
  /** What a refused archive of `archiveTarget` said they still have to teach. */
  const [stillAssigned, setStillAssigned] = useState<AssignedSession[] | null>(null);
  const setArchiveTarget = (target: StaffApiRow | null) => {
    chooseArchiveTarget(target);
    setStillAssigned(null);
  };
  const [archiveBusy, setArchiveBusy] = useState(false);
  const [unarchiveBusyId, setUnarchiveBusyId] = useState<string | null>(null);
  const [deleteBusyId, setDeleteBusyId] = useState<string | null>(null);
  const [editTarget, setEditTarget] = useState<StaffApiRow | null>(null);
  const [permissionsBusyId, setPermissionsBusyId] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (!api) return;
    setLoading(true);
    try {
      const data = await api.get<StaffListResponse>("/portal/admin/staff");
      setStaff(data.staff);
      setInvites(data.invitations);
      setLoadFailed(false);
      setEverLoaded(true);
    } catch (err) {
      // A `401` ends the session and maintenance puts up its screen; both
      // replace this page, so no failure is drawn for them.
      if (!answeredElsewhere(err)) {
        const msg =
          err instanceof ApiError ? `Failed to load (HTTP ${err.status}).` : "Failed to load.";
        toast.error(msg);
        // A re-read after an action that fails keeps the rows already read,
        // under a notice; with none ever read, the page says so instead.
        setLoadFailed(true);
      }
    } finally {
      setLoading(false);
    }
  }, [api]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // Held in a ref, as `useRequestDeepLink` holds its callback: the effect below
  // runs on the URL and the loaded lists, not on this function's identity.
  const showRef = useRef<(target: StaffLinkTarget) => void>(() => {});
  useEffect(() => {
    showRef.current = (target: StaffLinkTarget) => {
      setTab(target.tab);
      setView(target.view);
      if (target.kind === "staff") {
        setEditTarget(staff.find(s => s.id === target.id) ?? null);
      } else {
        setHighlightInviteId(target.id);
      }
    };
  });

  // A link from the bell shows its row: the person's profile opens, or the
  // invitation is ringed, on the tab (and Active/Archived view) it belongs to.
  // The params are dropped once used, so following the same link again works.
  useEffect(() => {
    // A list that failed to load has nothing to find the link's row in; the link waits for Try again.
    if (loading || nothingLoaded) return;
    const query = `?${search.toString()}`;
    if (!search.has("invitation") && !search.has("staff")) return;
    const target = staffLinkTarget(query, staff, invites);
    if (target) showRef.current(target);
    router.replace(`${pathname}${withoutParams(query, ["invitation", "staff"])}`, { scroll: false });
  }, [loading, nothingLoaded, staff, invites, search, pathname, router]);

  useEffect(() => {
    if (!highlightInviteId) return;
    document
      .querySelector(`[data-invitation-id="${highlightInviteId}"]`)
      ?.scrollIntoView?.({ block: "center" });
  }, [highlightInviteId, tab, view, loading]);

  // Mirrors the backend rank rule (be/src/services/auth/staff-rank.ts): an admin
  // manages everyone, other admins included. The BE is the enforcement point —
  // including the last-admin guard, whose refusal is shown as an error — this
  // only keeps buttons off rows that would 403.
  const RANK: Record<StaffApiRow["role"], number> = {
    admin: 2,
    instructor: 1,
  };
  const canManageStaff = currentStaff !== null && currentStaff.role !== "instructor";

  function canEditTarget(target: StaffApiRow): boolean {
    if (!currentStaff) return false;
    return RANK[target.role] <= RANK[currentStaff.role];
  }

  function canArchiveTarget(target: StaffApiRow): boolean {
    if (!canManageStaff) return false;
    if (target.status === "archived") return false;
    return target.id !== currentStaff?.id;
  }

  function canManageArchived(target: StaffApiRow): boolean {
    return canManageStaff && target.status === "archived";
  }

  async function handleUnarchive(target: StaffApiRow) {
    if (!api) return;
    setUnarchiveBusyId(target.id);
    try {
      await api.post(`/portal/admin/staff/${target.id}/unarchive`);
      toast.success(`${target.name} has been restored.`);
      await refresh();
    } catch (err) {
      if (err instanceof ApiError) {
        const body = err.body as { error?: string; message?: string } | null;
        toast.error(body?.message ?? body?.error ?? `Unarchive failed (HTTP ${err.status}).`);
      } else {
        toast.error("Unarchive failed.");
      }
    } finally {
      setUnarchiveBusyId(null);
    }
  }

  async function handleDelete(target: StaffApiRow) {
    if (!api) return;
    if (
      !window.confirm(
        `Delete ${target.name}? They will be removed from the UI and cannot be restored.`,
      )
    ) {
      return;
    }
    setDeleteBusyId(target.id);
    try {
      await api.del(`/portal/admin/staff/${target.id}`);
      toast.success(`${target.name} has been deleted.`);
      setStaff((prev) => prev.filter((s) => s.id !== target.id));
    } catch (err) {
      if (err instanceof ApiError) {
        const body = err.body as { error?: string; message?: string } | null;
        toast.error(body?.message ?? body?.error ?? `Delete failed (HTTP ${err.status}).`);
      } else {
        toast.error("Delete failed.");
      }
    } finally {
      setDeleteBusyId(null);
    }
  }

  // The PATCH echoes the whole updated row, leave figures included. Patch the
  // list with it and hand it back to the dialog, so both show the server's
  // fresh numbers without a full refetch (and reopening shows them too).
  async function handleEdit(
    id: string,
    patch: StaffEditPatch,
  ): Promise<StaffApiRow | null> {
    if (!api) return null;
    try {
      const updated = await api.patch<StaffApiRow>(`/portal/admin/staff/${id}`, patch);
      setStaff(prev => prev.map(s => (s.id === updated.id ? updated : s)));
      toast.success("Profile updated.");
      void refreshAttention();
      return updated;
    } catch (err) {
      if (err instanceof ApiError) {
        const body = err.body as { error?: string; message?: string } | null;
        toast.error(body?.message ?? body?.error ?? `Update failed (HTTP ${err.status}).`);
      } else {
        toast.error("Update failed.");
      }
      return null;
    }
  }

  // A row's switch saves at once, the whole grant replacing what is stored; the
  // row shows the server's answer, so a refusal leaves the switch as it was.
  async function handlePermissions(
    target: StaffApiRow,
    permissions: InstructorPermission[],
  ) {
    if (!api) return;
    setPermissionsBusyId(target.id);
    try {
      const updated = await api.patch<StaffApiRow>(`/portal/admin/staff/${target.id}`, {
        permissions,
      });
      setStaff(prev => prev.map(s => (s.id === updated.id ? updated : s)));
      toast.success(`${target.name}'s permissions updated.`);
    } catch (err) {
      if (err instanceof ApiError) {
        const body = err.body as { error?: string; message?: string } | null;
        toast.error(body?.message ?? body?.error ?? `Update failed (HTTP ${err.status}).`);
      } else {
        toast.error("Update failed.");
      }
    } finally {
      setPermissionsBusyId(null);
    }
  }

  async function handleArchive(target: StaffApiRow) {
    if (!api) return;
    setArchiveBusy(true);
    try {
      await api.post(`/portal/admin/staff/${target.id}/archive`);
      toast.success(`${target.name} has been archived.`);
      setArchiveTarget(null);
      await refresh();
      void refreshAttention();
    } catch (err) {
      const sessions = assignedSessionsOf(err);
      if (sessions) {
        setStillAssigned(sessions);
      } else if (err instanceof ApiError) {
        const body = err.body as { error?: string; message?: string } | null;
        toast.error(body?.message ?? body?.error ?? `Archive failed (HTTP ${err.status}).`);
      } else {
        toast.error("Archive failed.");
      }
    } finally {
      setArchiveBusy(false);
    }
  }
  const roleInTab = (role: StaffApiRow["role"], t: StaffTab) =>
    t === "instructors" ? role === "instructor" : role === "admin";

  const tabStaff = staff.filter(s => roleInTab(s.role, tab));
  // Pending staff are already represented by their invitation row above,
  // so the main list shows only fully-accepted (active) accounts.
  const active = tabStaff.filter(s => s.status === "active");
  const archived = tabStaff.filter(s => s.status === "archived");
  const pendingInvites = invites.filter(i => i.status === "pending" && roleInTab(i.role, tab));

  // Active counts per tab for the tab labels.
  const adminCount = staff.filter(
    s => s.status === "active" && roleInTab(s.role, "admin"),
  ).length;
  const instructorCount = staff.filter(
    s => s.status === "active" && roleInTab(s.role, "instructors"),
  ).length;

  async function handleInvite(
    email: string,
    role: InvitableRole,
    permissions: InstructorPermission[],
  ) {
    if (!api) return;
    try {
      // Permissions are an Instructor's only; on an admin invitation they are refused.
      await api.post("/portal/admin/staff/invite", {
        email,
        role,
        ...(role === "instructor" ? { permissions } : {}),
      });
      toast.success(`Invitation sent to ${email}.`);
      setInviteDialog(false);
      await refresh();
    } catch (err) {
      if (err instanceof ApiError) {
        const body = err.body as { error?: string; message?: string } | null;
        const code = body?.error ?? "";
        if (code === "email_in_use") {
          toast.error("That email is already on the staff list.");
          return;
        }
        if (code === "email_was_archived") {
          toast.error("That email was previously archived — restore it instead of re-inviting.");
          return;
        }
        toast.error(body?.message ?? body?.error ?? `Invite failed (HTTP ${err.status}).`);
      } else {
        toast.error("Invite failed.");
      }
    }
  }

  async function handleResend(inv: InvitationApiRow) {
    if (!api) return;
    setBusyInviteId(inv.id);
    try {
      await api.post(`/portal/admin/staff/invitations/${inv.id}/resend`);
      toast.success(`Invitation re-sent to ${inv.email}.`);
      await refresh();
      void refreshAttention();
    } catch (err) {
      const said = err instanceof ApiError ? (err.body as { message?: string } | null)?.message : undefined;
      const msg = err instanceof ApiError ? `Resend failed (HTTP ${err.status}).` : "Resend failed.";
      toast.error(said ?? msg);
    } finally {
      setBusyInviteId(null);
    }
  }

  async function handleRevoke(inv: InvitationApiRow) {
    if (!api) return;
    setBusyInviteId(inv.id);
    try {
      await api.post(`/portal/admin/staff/invitations/${inv.id}/revoke`);
      toast.success(`Invitation to ${inv.email} revoked.`);
      setRevokeTarget(null);
      await refresh();
      void refreshAttention();
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        toast.error("That invitation has already been accepted.");
      } else {
        toast.error("Revoke failed.");
      }
    } finally {
      setBusyInviteId(null);
    }
  }

  return (
    <div>
      <PageHeader
        title="Staff"
        actions={
          canManageStaff ? (
            <Button onClick={() => setInviteDialog(true)}>
              <Plus className="h-4 w-4" /> Invite staff
            </Button>
          ) : null
        }
      />

      <div className="mb-6 flex gap-1 overflow-x-auto border-b border-border no-scrollbar">
        <TabButton
          active={tab === "admin"}
          onClick={() => {
            setTab("admin");
            setView("active");
          }}
        >
          Admin {everLoaded && <TabCount n={adminCount} active={tab === "admin"} />}
        </TabButton>
        <TabButton
          active={tab === "instructors"}
          onClick={() => {
            setTab("instructors");
            setView("active");
          }}
        >
          Instructors {everLoaded && <TabCount n={instructorCount} active={tab === "instructors"} />}
        </TabButton>
      </div>

      {loading ? (
        <div className="rounded-xl border border-border bg-card px-5 py-12 text-center text-sm text-muted">
          Loading staff…
        </div>
      ) : nothingLoaded ? (
        <div className="rounded-xl border border-border bg-card">
          <LoadFailure what="the staff list" onRetry={refresh} />
        </div>
      ) : (
        <>
          {loadFailed && (
            <LoadFailure
              what="the staff list"
              variant="inline"
              detail="Showing what loaded earlier."
              onRetry={refresh}
              className="mb-4"
            />
          )}
          {active.length + archived.length > 0 && (
            <Tabs
              value={view}
              onValueChange={v => setView(v as "active" | "archived")}
              className="mb-6"
            >
              <TabsList>
                <TabsTrigger value="active">Active ({active.length})</TabsTrigger>
                <TabsTrigger value="archived">Archived ({archived.length})</TabsTrigger>
              </TabsList>
            </Tabs>
          )}

          {view === "active" ? (
            <>
              {pendingInvites.length > 0 && (
                <section className="mb-8">
              <h2 className="mb-3 text-base font-semibold text-ink">
                Pending invitations
              </h2>
              <div className="rounded-xl border border-border bg-card shadow-soft">
                <ul className="divide-y divide-border">
                  {pendingInvites.map(inv => (
                    <li
                      key={inv.id}
                      data-invitation-id={inv.id}
                      className={`flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3 sm:px-5${
                        inv.id === highlightInviteId ? " bg-accent/5 ring-1 ring-inset ring-accent" : ""
                      }`}
                    >
                      {/* basis-full below sm so the email and its sent/expires
                          line get the full row width; the badge and the two
                          actions wrap onto a second line underneath. */}
                      <div className="flex min-w-0 basis-full items-start gap-3 sm:flex-1 sm:basis-auto">
                        <Mail className="mt-1 h-4 w-4 shrink-0 text-muted" />
                        <div className="min-w-0">
                          <div className="font-medium break-all text-ink">{inv.email}</div>
                          <div className="text-xs text-muted">
                            {inv.role === "admin" ? "Admin" : "Instructor"}{" "}
                            · sent{" "}
                            {formatRelative(inv.created_at)} · expires{" "}
                            {formatRelative(inv.expires_at)}
                            {inv.invited_by_staff_name ? ` · by ${inv.invited_by_staff_name}` : ""}
                          </div>
                        </div>
                      </div>
                      <Badge tone="warning">Pending</Badge>
                      {canManageStaff && (
                        <div className="ml-auto flex flex-wrap items-center justify-end gap-1">
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={busyInviteId === inv.id}
                            onClick={() => handleResend(inv)}
                          >
                            <RefreshCw className="h-3.5 w-3.5" /> Resend
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={busyInviteId === inv.id}
                            onClick={() => setRevokeTarget(inv)}
                          >
                            <X className="h-3.5 w-3.5" /> Revoke
                          </Button>
                        </div>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            </section>
          )}

          <section>
            <h2 className="mb-3 text-base font-semibold text-ink">
              {tab === "instructors" ? "Instructors" : "Admins"}
            </h2>
            {active.length === 0 ? (
              <div className="rounded-xl border border-border bg-card px-5 py-12 text-center text-sm text-muted">
                {tab === "instructors"
                  ? "No active instructors yet."
                  : "No active admins yet."}
              </div>
            ) : (
              <div className="rounded-xl border border-border bg-card shadow-soft">
                <ul className="divide-y divide-border">
                  {active.map(s => (
                    <StaffRow
                      key={s.id}
                      staff={s}
                      isSelf={s.id === currentStaff?.id}
                      canArchive={canArchiveTarget(s)}
                      onArchive={() => setArchiveTarget(s)}
                      onOpen={() => setEditTarget(s)}
                      onPermissionsChange={
                        canManageStaff ? next => void handlePermissions(s, next) : undefined
                      }
                      permissionsBusy={permissionsBusyId === s.id}
                    />
                  ))}
                </ul>
              </div>
            )}
              </section>
            </>
          ) : archived.length === 0 ? (
            <EmptyState title="No archived staff" />
          ) : (
            <section>
              <h2 className="mb-3 text-base font-semibold text-ink">
                Archived
              </h2>
              <div className="rounded-xl border border-border bg-card opacity-90 shadow-soft">
                <ul className="divide-y divide-border">
                  {archived.map(s => (
                    <StaffRow
                      key={s.id}
                      staff={s}
                      isSelf={s.id === currentStaff?.id}
                      canArchive={canArchiveTarget(s)}
                      onArchive={() => setArchiveTarget(s)}
                      onOpen={() => setEditTarget(s)}
                      canManageArchived={canManageArchived(s)}
                      onUnarchive={() => handleUnarchive(s)}
                      onDelete={() => handleDelete(s)}
                      unarchiveBusy={unarchiveBusyId === s.id}
                      deleteBusy={deleteBusyId === s.id}
                    />
                  ))}
                </ul>
              </div>
            </section>
          )}
        </>
      )}

      {inviteDialog && (
        <InviteAdminDialog
          defaultRole={tab === "instructors" ? "instructor" : "admin"}
          onSubmit={handleInvite}
          onClose={() => setInviteDialog(false)}
        />
      )}

      {archiveTarget && (
        <Dialog
          open
          onOpenChange={o => !o && setArchiveTarget(null)}
          busy={archiveBusy}
          title={stillAssigned ? "Still has sessions to teach" : "Archive staff?"}
          description={
            stillAssigned
              ? `${archiveTarget.name} can't be archived yet. Give each of these to someone else or cancel it, then try again.`
              : `This will archive ${archiveTarget.name} (${archiveTarget.email}) and immediately sign them out. Their audit trail is preserved — this cannot be hard-deleted.`
          }
        >
          {stillAssigned && (
            <ul className="max-h-64 divide-y divide-border overflow-y-auto rounded-lg border border-border">
              {stillAssigned.map(s => (
                <li key={`${s.kind}-${s.id}`}>
                  <Link
                    href={assignedSessionHref(s)}
                    className="flex flex-wrap items-baseline justify-between gap-x-3 px-3 py-2 text-sm hover:bg-warm"
                  >
                    <span className="min-w-0 break-words text-ink">{assignedSessionLabel(s)}</span>
                    <span className="text-xs text-muted">{formatDateTime(timezone, s.starts_at)}</span>
                  </Link>
                </li>
              ))}
            </ul>
          )}
          <DialogFooter>
            <Button
              variant="ghost"
              onClick={() => setArchiveTarget(null)}
              disabled={archiveBusy}
            >
              Cancel
            </Button>
            <Button
              variant="danger"
              disabled={archiveBusy}
              onClick={() => handleArchive(archiveTarget)}
            >
              {archiveBusy ? "Archiving…" : stillAssigned ? "Try again" : "Archive"}
            </Button>
          </DialogFooter>
        </Dialog>
      )}

      {editTarget && (
        <StaffEditDialog
          staff={editTarget}
          canEdit={canEditTarget(editTarget)}
          canChangeRole={canManageStaff && editTarget.id !== currentStaff?.id}
          // Signing out, resending and blocking are an admin's on the BE, with
          // archive's own guards (not yourself, not the last admin). Block and
          // unblock close this dialog: archive has its confirm, and both refresh
          // the list.
          access={{
            canRevoke: canManageStaff,
            canResend:
              canManageStaff && editTarget.status !== "archived" && !isPlaceholderEmail(editTarget.email),
            onBlock: canArchiveTarget(editTarget)
              ? () => {
                  setEditTarget(null);
                  setArchiveTarget(editTarget);
                }
              : undefined,
            onUnblock: canManageArchived(editTarget)
              ? () => {
                  setEditTarget(null);
                  void handleUnarchive(editTarget);
                }
              : undefined,
          }}
          canChangeEmail={canManageStaff && canEditTarget(editTarget)}
          isSelf={editTarget.id === currentStaff?.id}
          onSubmit={handleEdit}
          onPendingEmailChanged={(id, pending) => {
            setStaff(prev => prev.map(s => (s.id === id ? { ...s, pending_email: pending } : s)));
            // Nothing moves until the link is clicked — the sign-in, and any
            // pending invitation, follow the address then.
            if (pending) toast.success(`Confirmation link sent to ${pending.email}.`);
            void refreshAttention();
          }}
          onClose={() => setEditTarget(null)}
        />
      )}

      {revokeTarget && (
        <Dialog
          open
          onOpenChange={o => !o && setRevokeTarget(null)}
          busy={busyInviteId === revokeTarget.id}
          title={`Revoke invitation?`}
          description={`This will cancel the pending invitation to ${revokeTarget.email}. They will not be able to sign up using the link.`}
        >
          <DialogFooter>
            <Button
              variant="ghost"
              onClick={() => setRevokeTarget(null)}
              disabled={busyInviteId === revokeTarget.id}
            >
              Cancel
            </Button>
            <Button
              variant="danger"
              disabled={busyInviteId === revokeTarget.id}
              onClick={() => handleRevoke(revokeTarget)}
            >
              Revoke
            </Button>
          </DialogFooter>
        </Dialog>
      )}
    </div>
  );
}

// ---------------- Staff row ----------------

function StaffRow({
  staff,
  isSelf,
  canArchive,
  onArchive,
  onOpen,
  canManageArchived,
  onUnarchive,
  onDelete,
  unarchiveBusy,
  deleteBusy,
  onPermissionsChange,
  permissionsBusy,
}: {
  staff: StaffApiRow;
  isSelf: boolean;
  canArchive?: boolean;
  onArchive?: () => void;
  onOpen: () => void;
  canManageArchived?: boolean;
  onUnarchive?: () => void;
  onDelete?: () => void;
  unarchiveBusy?: boolean;
  deleteBusy?: boolean;
  /** Saves an Instructor's switches; absent, the row shows none. */
  onPermissionsChange?: (next: InstructorPermission[]) => void;
  permissionsBusy?: boolean;
}) {
  const timezone = useStudioZone();
  const isArchived = staff.status === "archived";
  const isPending = staff.status === "pending";

  // basis-full below sm: the identity owns its own line on a phone, so the meta
  // and the action buttons wrap underneath instead of squeezing the name into a
  // one-word-per-line column.
  const identity = (
    <div className="flex min-w-0 basis-full items-center gap-3 sm:flex-1 sm:basis-auto">
      <Avatar name={staff.name} src={staff.photo_url} size={36} />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="font-medium break-words text-ink">{staff.name}</span>
          {staff.role === "admin" && (
            <Badge tone="accent">
              <Shield className="mr-0.5 h-3 w-3" /> Admin
            </Badge>
          )}
          {staff.role === "instructor" && <Badge tone="cyan">Instructor</Badge>}
          {isPending && <Badge tone="warning">Pending invite</Badge>}
          {isSelf && <span className="text-xs text-muted">(you)</span>}
        </div>
        <div className="truncate text-xs text-muted">
          {isPlaceholderEmail(staff.email) ? "No email — no login" : staff.email}
        </div>
        {staff.pending_email && (
          <div className="mt-0.5 flex min-w-0 items-center gap-1.5 text-xs">
            <span className="truncate text-ink">{staff.pending_email.email}</span>
            {staff.pending_email.expired ? (
              <Badge tone="error">Link expired</Badge>
            ) : (
              <Badge tone="warning">Unverified</Badge>
            )}
          </div>
        )}
      </div>
    </div>
  );

  const meta = (
    <div className="shrink-0 text-xs text-muted">
      {isArchived
        ? `Archived ${staff.archived_at ? formatDate(timezone, staff.archived_at) : ""}`
        : staff.accepted_at
        ? `Joined ${formatDate(timezone, staff.accepted_at)}`
        : staff.invited_at
        ? `Invited ${formatRelative(staff.invited_at)}`
        : "—"}
    </div>
  );

  return (
    <li className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3 sm:px-5">
      {identity}
      {meta}
      <div className="ml-auto flex flex-wrap items-center justify-end gap-1">
        {/* Opens read-only; the Edit button lives inside the dialog and appears
            only for a viewer who outranks this person. */}
        <Button size="sm" variant="ghost" onClick={onOpen}>
          <Eye className="h-3.5 w-3.5" /> View
        </Button>
        {canArchive && onArchive && (
          <Button size="sm" variant="ghost" onClick={onArchive}>
            <Archive className="h-3.5 w-3.5" /> Archive
          </Button>
        )}
        {isArchived && canManageArchived && onUnarchive && (
          <Button size="sm" variant="ghost" disabled={unarchiveBusy} onClick={onUnarchive}>
            <RotateCcw className="h-3.5 w-3.5" /> Unarchive
          </Button>
        )}
        {isArchived && canManageArchived && onDelete && (
          <Button size="sm" variant="ghost" disabled={deleteBusy} onClick={onDelete}>
            <Trash2 className="h-3.5 w-3.5" /> Delete
          </Button>
        )}
      </div>
      {/* An Admin's row has none: the switches never gate an Admin. */}
      {staff.role === "instructor" && onPermissionsChange && (
        <div className="basis-full sm:pl-12">
          <PermissionSwitches
            compact
            idPrefix={`perm-${staff.id}`}
            value={knownPermissions(staff.permissions)}
            onChange={onPermissionsChange}
            disabled={permissionsBusy}
          />
        </div>
      )}
    </li>
  );
}

// ---------------- Tabs ----------------

function TabButton({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`-mb-px inline-flex shrink-0 items-center gap-2 whitespace-nowrap border-b-2 px-4 py-2.5 text-sm font-medium transition-colors ${
        active
          ? "border-accent text-ink"
          : "border-transparent text-muted hover:text-ink"
      }`}
    >
      {children}
    </button>
  );
}

function TabCount({ n, active }: { n: number; active: boolean }) {
  return (
    <span
      className={`inline-flex min-w-[20px] justify-center rounded-full px-1.5 py-0.5 text-[11px] font-semibold ${
        active ? "bg-accent/15 text-accent" : "bg-paper text-muted"
      }`}
    >
      {n}
    </span>
  );
}

// ---------------- Invite-admin dialog ----------------

function InviteAdminDialog({
  defaultRole,
  onSubmit,
  onClose,
}: {
  defaultRole: InvitableRole;
  onSubmit: (
    email: string,
    role: InvitableRole,
    permissions: InstructorPermission[],
  ) => void | Promise<void>;
  onClose: () => void;
}) {
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<InvitableRole>(defaultRole);
  // All three on: the common case needs no clicks, and matches the backend's default.
  const [permissions, setPermissions] = useState<InstructorPermission[]>([
    ...INSTRUCTOR_PERMISSIONS,
  ]);
  const [submitting, setSubmitting] = useState(false);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!email.trim()) return;
    setSubmitting(true);
    try {
      await onSubmit(email.trim(), role, permissions);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog
      open
      onOpenChange={o => !o && onClose()}
      title="Invite staff"
      description="They will receive an email with a sign-up link. The invitation expires in 7 days."
      // The role and the permissions are buttons, which the dialog can't see change.
      dirty={email !== "" || role !== defaultRole || permissions.length !== INSTRUCTOR_PERMISSIONS.length}
      busy={submitting}
    >
      <form className="space-y-4" onSubmit={handleSubmit}>
        <div className="space-y-1.5">
          <Label htmlFor="invite-email">Email</Label>
          <Input
            id="invite-email"
            type="email"
            required
            autoFocus
            value={email}
            onChange={e => setEmail(e.target.value)}
            placeholder="name@example.com"
          />
        </div>

        <div className="space-y-1.5">
          <Label>Role</Label>
          {/* One card per row on a phone — side by side leaves no room for
              the role descriptions. */}
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <button
              type="button"
              onClick={() => setRole("admin")}
              className={`rounded-lg border px-3 py-2 text-left text-sm transition ${
                role === "admin"
                  ? "border-accent bg-accent/5 text-ink"
                  : "border-border bg-card text-muted hover:text-ink"
              }`}
            >
              <div className="flex items-center gap-1.5 font-medium">
                <Shield className="h-3.5 w-3.5" /> Admin
              </div>
              <div className="mt-0.5 text-xs text-muted">
                Runs the studio, all locations.
              </div>
            </button>
            <button
              type="button"
              onClick={() => setRole("instructor")}
              className={`rounded-lg border px-3 py-2 text-left text-sm transition ${
                role === "instructor"
                  ? "border-accent bg-accent/5 text-ink"
                  : "border-border bg-card text-muted hover:text-ink"
              }`}
            >
              <div className="flex items-center gap-1.5 font-medium">
                <Sparkles className="h-3.5 w-3.5" /> Instructor
              </div>
              <div className="mt-0.5 text-xs text-muted">
                Teaches classes; no admin access.
              </div>
            </button>
          </div>
        </div>

        {role === "admin" && (
          <p className="rounded-lg border border-border bg-paper px-3 py-2 text-xs text-muted">
            Admins have full access across all locations and can manage other
            staff, including other admins.
          </p>
        )}

        {role === "instructor" && (
          <>
            <p className="rounded-lg border border-border bg-paper px-3 py-2 text-xs text-muted">
              Instructors sign in to view their schedule and class rosters. They
              have no admin access and are assigned to locations through the
              schedule, not on invite.
            </p>
            <div className="space-y-2">
              <Label>Permissions</Label>
              <PermissionSwitches
                idPrefix="invite-perm"
                value={permissions}
                onChange={setPermissions}
                disabled={submitting}
              />
            </div>
          </>
        )}

        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose} disabled={submitting}>
            Cancel
          </Button>
          <Button type="submit" disabled={submitting || !email.trim()}>
            {submitting ? "Sending…" : "Send invite"}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}
