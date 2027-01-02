"use client";
import { Suspense, useEffect, useRef, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { toast } from "sonner";
import {
  ActionsHead,
  ActionsMenu,
  Avatar,
  Button,
  Cell,
  ColumnHead,
  ContentLoading,
  DataTable,
  Dialog,
  DialogFooter,
  EmptyState,
  Input,
  Label,
  LoadFailure,
  NARROW,
  PageHeader,
  Pagination,
  RadioGroup,
  RowAction,
  RowActions,
  Section,
  StatusTag,
  TableCard,
  TableHead,
  TableRow,
  tabPanelProps,
  UnderlineTabs,
  usePaged,
  WIDE,
} from "@/components/ui";
import { ApiError } from "@/lib/api";
import { clearCatalogCache } from "@/lib/catalog";
import { useAttention } from "@/components/attention/attention-provider";
import { withoutParams } from "@/lib/attention";
import { staffLinkTarget, staffTabFor, type StaffLinkTarget, type StaffTab } from "@/lib/staff-deep-link";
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
import { joinedDay } from "@/lib/staff-joined";
import {
  DEFAULT_PERMISSIONS,
  knownPermissions,
  permissionsToSave,
  type InstructorPermission,
} from "@/lib/instructor-permissions";
import { PermissionSwitches } from "@/components/staff/permission-switches";
import { PermissionsDialog } from "@/components/staff/permissions-dialog";
import {
  StaffEditDialog,
  type PendingEmail,
  type StaffEditPatch,
} from "@/components/staff/staff-edit-dialog";
import { useBusy, useRowBusy } from "@/lib/use-busy";
import { useList } from "@/lib/use-list";
import { cn } from "@/lib/utils";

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
  /** The day they joined, when an admin has set it (`joinedDay`). */
  joined_on?: string | null;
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

type Role = StaffApiRow["role"];

interface StaffListResponse {
  staff: StaffApiRow[];
  invitations: InvitationApiRow[];
}

const ROLE_LABEL: Record<Role, string> = { admin: "Admin", instructor: "Instructor" };

/** What a refusal said, or `fallback` with the status it came back with. */
function refusal(err: unknown, fallback: string): string {
  if (!(err instanceof ApiError)) return `${fallback}.`;
  const body = err.body as { error?: string; message?: string } | null;
  return body?.message ?? body?.error ?? `${fallback} (HTTP ${err.status}).`;
}

// ---------------- Page ----------------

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
  const [tab, setTab] = useState<StaffTab>("admins");
  const { data, failed, loading, reload, setData } = useList<StaffListResponse>(
    "staff",
    (client) => client.get<StaffListResponse>("/portal/admin/staff", { include_archived: "true" }),
    { scope: "staff" },
  );
  const [inviteDialog, setInviteDialog] = useState(false);
  const [revokeTarget, setRevokeTarget] = useState<InvitationApiRow | null>(null);
  const { isBusy: inviteBusy, run: runInvite } = useRowBusy();
  const [archiveTarget, chooseArchiveTarget] = useState<StaffApiRow | null>(null);
  /** What a refused archive of `archiveTarget` said they still have to teach. */
  const [stillAssigned, setStillAssigned] = useState<AssignedSession[] | null>(null);
  const setArchiveTarget = (target: StaffApiRow | null) => {
    chooseArchiveTarget(target);
    setStillAssigned(null);
  };
  const [archiveBusy, runArchive] = useBusy();
  // A dialog's Restore, which closes the dialog and so has no row to wait on.
  const { run: runRestore } = useRowBusy();
  const [editTarget, setEditTarget] = useState<StaffApiRow | null>(null);
  const [permissionsTarget, setPermissionsTarget] = useState<StaffApiRow | null>(null);

  const replaceRow = (row: StaffApiRow) =>
    setData((was) => was && { ...was, staff: was.staff.map((s) => (s.id === row.id ? row : s)) });

  // Held in a ref, as `useRequestDeepLink` holds its callback: the effect below
  // runs on the URL and the loaded lists, not on this function's identity.
  const showRef = useRef<(target: StaffLinkTarget) => void>(() => {});
  useEffect(() => {
    showRef.current = (target: StaffLinkTarget) => {
      setTab(target.tab);
      if (target.kind === "staff") {
        setEditTarget(data?.staff.find((s) => s.id === target.id) ?? null);
      } else {
        setHighlightInviteId(target.id);
      }
    };
  });

  // A link from the bell shows its row: the person's profile opens, or the
  // invitation is ringed, on the tab it belongs to. The params are dropped once
  // used, so following the same link again works. One to somebody added since
  // the list was read has it read again, once, before it is given up on.
  const readAgainFor = useRef<string | null>(null);
  useEffect(() => {
    // A list that failed to load has nothing to find the link's row in; the link waits for Try again.
    if (loading || !data) return;
    if (!search.has("invitation") && !search.has("staff")) return;
    const query = `?${search.toString()}`;
    const target = staffLinkTarget(query, data.staff, data.invitations);
    if (!target && readAgainFor.current !== query) {
      readAgainFor.current = query;
      void reload();
      return;
    }
    readAgainFor.current = null;
    if (target) showRef.current(target);
    router.replace(`${pathname}${withoutParams(query, ["invitation", "staff"])}`, { scroll: false });
  }, [loading, data, reload, search, pathname, router]);

  useEffect(() => {
    if (!highlightInviteId) return;
    document
      .querySelector(`[data-invitation-id="${highlightInviteId}"]`)
      ?.scrollIntoView?.({ block: "center" });
  }, [highlightInviteId, tab]);

  // Mirrors the backend rank rule (be/src/services/auth/staff-rank.ts): an admin
  // manages everyone, other admins included. The BE is the enforcement point —
  // including the last-admin guard, whose refusal is shown as an error — this
  // only keeps buttons off rows that would 403.
  const RANK: Record<Role, number> = {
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

  async function handleRestore(target: StaffApiRow) {
    if (!api) return;
    try {
      await api.post(`/portal/admin/staff/${target.id}/unarchive`);
      toast.success(`${target.name} has been restored.`);
      clearCatalogCache();
      await reload();
    } catch (err) {
      toast.error(refusal(err, "Restore failed"));
    }
  }

  async function handleDelete(target: StaffApiRow) {
    if (!api) return;
    try {
      await api.del(`/portal/admin/staff/${target.id}`);
      toast.success(`${target.name} has been deleted.`);
      setData((was) => was && { ...was, staff: was.staff.filter((s) => s.id !== target.id) });
    } catch (err) {
      toast.error(refusal(err, "Delete failed"));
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
      replaceRow(updated);
      // A name or a role here is a choice, or no longer one, in every instructor list.
      clearCatalogCache();
      toast.success("Profile updated.");
      void refreshAttention();
      return updated;
    } catch (err) {
      toast.error(refusal(err, "Update failed"));
      return null;
    }
  }

  /** Permissions are an Instructor's only, and an archived one's are left alone. */
  function canSetPermissions(target: StaffApiRow): boolean {
    return canManageStaff && target.status !== "archived" && target.role === "instructor";
  }

  // The whole grant, replacing what is stored. A refusal leaves the dialog open.
  async function handlePermissions(
    target: StaffApiRow,
    permissions: InstructorPermission[],
  ) {
    if (!api) return;
    try {
      const updated = await api.patch<StaffApiRow>(`/portal/admin/staff/${target.id}`, {
        permissions: permissionsToSave(permissions),
      });
      replaceRow(updated);
      // The PT forms list instructors from it.
      clearCatalogCache();
      setPermissionsTarget(null);
      toast.success(`${target.name}’s permissions saved.`);
    } catch (err) {
      toast.error(refusal(err, "Update failed"));
    }
  }

  async function handleArchive(target: StaffApiRow) {
    if (!api) return;
    try {
      await api.post(`/portal/admin/staff/${target.id}/archive`);
      toast.success(`${target.name} has been archived.`);
      clearCatalogCache();
      setArchiveTarget(null);
      await reload();
      void refreshAttention();
    } catch (err) {
      const sessions = assignedSessionsOf(err);
      if (sessions) setStillAssigned(sessions);
      else toast.error(refusal(err, "Archive failed"));
    }
  }

  // Pending staff are already represented by their invitation row, so the
  // lists hold only fully-accepted (active) accounts and archived ones.
  const people: Record<StaffTab, StaffApiRow[]> | null = data && {
    admins: data.staff.filter((s) => s.status === "active" && s.role === "admin"),
    instructors: data.staff.filter((s) => s.status === "active" && s.role === "instructor"),
    archived: data.staff.filter((s) => s.status === "archived"),
  };
  const shown = people?.[tab];
  const pendingInvites =
    tab === "archived" || !data
      ? []
      : data.invitations.filter((i) => i.status === "pending" && staffTabFor(i.role) === tab);

  async function handleInvite(
    email: string,
    role: Role,
    permissions: InstructorPermission[],
  ) {
    if (!api) return;
    try {
      // Permissions are an Instructor's only; on an admin invitation they are refused.
      await api.post("/portal/admin/staff/invite", {
        email,
        role,
        ...(role === "instructor" ? { permissions: permissionsToSave(permissions) } : {}),
      });
      toast.success(`Invitation sent to ${email}.`);
      setInviteDialog(false);
      await reload();
    } catch (err) {
      const code = err instanceof ApiError ? (err.body as { error?: string } | null)?.error : undefined;
      if (code === "email_in_use") {
        toast.error("That email is already on the staff list.");
      } else if (code === "email_was_archived") {
        toast.error("That email was archived. Restore it instead of inviting it again.");
      } else {
        toast.error(refusal(err, "Invite failed"));
      }
    }
  }

  async function handleResend(inv: InvitationApiRow) {
    if (!api) return;
    try {
      await api.post(`/portal/admin/staff/invitations/${inv.id}/resend`);
      toast.success(`Invitation re-sent to ${inv.email}.`);
      await reload();
      void refreshAttention();
    } catch (err) {
      const said = err instanceof ApiError ? (err.body as { message?: string } | null)?.message : undefined;
      const msg = err instanceof ApiError ? `Resend failed (HTTP ${err.status}).` : "Resend failed.";
      toast.error(said ?? msg);
    }
  }

  async function handleRevoke(inv: InvitationApiRow) {
    if (!api) return;
    try {
      await api.post(`/portal/admin/staff/invitations/${inv.id}/revoke`);
      toast.success(`Invitation to ${inv.email} revoked.`);
      setRevokeTarget(null);
      await reload();
      void refreshAttention();
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        toast.error("That invitation has already been accepted.");
      } else {
        toast.error("Revoke failed.");
      }
    }
  }

  const list = shown && (
    <PeopleTable
      key={tab}
      people={shown}
      tab={tab}
      selfId={currentStaff?.id ?? null}
      onOpen={setEditTarget}
      canSetPermissions={canSetPermissions}
      onPermissions={setPermissionsTarget}
      canArchive={canArchiveTarget}
      onArchive={setArchiveTarget}
      canManageArchived={canManageArchived}
      onRestore={handleRestore}
      onDelete={handleDelete}
    />
  );
  const empty = { admins: "No active admins yet.", instructors: "No active instructors yet.", archived: "No archived staff." }[tab];

  return (
    <div>
      <PageHeader
        title="Staff"
        actions={canManageStaff ? <Button onClick={() => setInviteDialog(true)}>Invite staff</Button> : null}
        overTabs
      />

      <UnderlineTabs
        id="staff"
        label="Staff"
        value={tab}
        onChange={setTab}
        onPage
        tabs={[
          { value: "admins", label: "Admins", count: people?.admins.length },
          { value: "instructors", label: "Instructors", count: people?.instructors.length },
          { value: "archived", label: "Archived", count: people?.archived.length },
        ]}
      />

      <div {...tabPanelProps("staff", tab)} className="pt-4 md:pt-5">
        {failed && data && (
          <LoadFailure what="the staff list" variant="inline" detail="Showing what loaded earlier." onRetry={reload} className="mb-4" />
        )}
        {!shown ? (
          failed ? (
            <TableCard>
              <LoadFailure what="the staff list" onRetry={reload} />
            </TableCard>
          ) : (
            <ContentLoading label="Loading the staff list" />
          )
        ) : (
          <div className="space-y-part md:space-y-8">
            {pendingInvites.length > 0 && (
              <Section title="Pending invitations">
                <InvitationTable
                  invitations={pendingInvites}
                  highlightId={highlightInviteId}
                  isBusy={inviteBusy}
                  onResend={canManageStaff ? (inv) => void runInvite(inv.id, () => handleResend(inv)) : undefined}
                  onRevoke={canManageStaff ? setRevokeTarget : undefined}
                />
              </Section>
            )}
            {shown.length === 0 ? (
              <EmptyState title={empty} />
            ) : pendingInvites.length > 0 ? (
              // The tab has said it; only under the invitations does the list need its name back.
              <Section title={tab === "instructors" ? "Instructors" : "Admins"}>{list}</Section>
            ) : (
              list
            )}
          </div>
        )}
      </div>

      {inviteDialog && (
        <InviteStaffDialog
          // Archived holds both: the role that opens less is the one to start from.
          defaultRole={tab === "admins" ? "admin" : "instructor"}
          onSubmit={handleInvite}
          onClose={() => setInviteDialog(false)}
        />
      )}

      {permissionsTarget && (
        <PermissionsDialog
          staff={permissionsTarget}
          onSave={(permissions) => handlePermissions(permissionsTarget, permissions)}
          onClose={() => setPermissionsTarget(null)}
        />
      )}

      {archiveTarget && (
        <Dialog
          open
          onOpenChange={(o) => !o && setArchiveTarget(null)}
          busy={archiveBusy}
          title={stillAssigned ? "Still has sessions to teach" : `Archive ${archiveTarget.name}?`}
          description={
            stillAssigned
              ? `${archiveTarget.name} can't be archived yet. Give each of these to someone else or cancel it, then try again.`
              : `${archiveTarget.name} (${archiveTarget.email}) is signed out straight away.`
          }
        >
          {stillAssigned && (
            <ul className="max-h-64 divide-y divide-border overflow-y-auto rounded-lg border border-border">
              {stillAssigned.map((s) => (
                <li key={`${s.kind}-${s.id}`}>
                  <Link
                    href={assignedSessionHref(s)}
                    className="flex flex-wrap content-center items-baseline justify-between gap-x-3 px-3 py-2 text-sm hover:bg-warm pointer-coarse:min-h-tap"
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
              onClick={() => void runArchive(() => handleArchive(archiveTarget))}
            >
              {archiveBusy ? "Archiving…" : stillAssigned ? "Try again" : "Archive"}
            </Button>
          </DialogFooter>
        </Dialog>
      )}

      {editTarget && (
        <StaffEditDialog
          key={editTarget.id}
          staff={editTarget}
          canEdit={canEditTarget(editTarget)}
          canChangeRole={canManageStaff && editTarget.id !== currentStaff?.id}
          // Signing out, resending and archiving are an admin's on the BE, with
          // archive's own guards (not yourself, not the last admin). Archive and
          // Restore close this dialog: archive has its confirm, and both refresh
          // the list.
          access={{
            canRevoke: canManageStaff,
            canResend:
              canManageStaff && editTarget.status !== "archived" && !isPlaceholderEmail(editTarget.email),
            onArchive: canArchiveTarget(editTarget)
              ? () => {
                  setEditTarget(null);
                  setArchiveTarget(editTarget);
                }
              : undefined,
            onRestore: canManageArchived(editTarget)
              ? () => {
                  setEditTarget(null);
                  void runRestore(editTarget.id, () => handleRestore(editTarget));
                }
              : undefined,
          }}
          canChangeEmail={canManageStaff && canEditTarget(editTarget)}
          isSelf={editTarget.id === currentStaff?.id}
          onSubmit={handleEdit}
          onPendingEmailChanged={(id, pending) => {
            setData((was) => was && { ...was, staff: was.staff.map((s) => (s.id === id ? { ...s, pending_email: pending } : s)) });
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
          onOpenChange={(o) => !o && setRevokeTarget(null)}
          busy={inviteBusy(revokeTarget.id)}
          title="Revoke invitation?"
          description={`The link sent to ${revokeTarget.email} will stop working.`}
        >
          <DialogFooter>
            <Button
              variant="ghost"
              onClick={() => setRevokeTarget(null)}
              disabled={inviteBusy(revokeTarget.id)}
            >
              Cancel
            </Button>
            <Button
              variant="danger"
              disabled={inviteBusy(revokeTarget.id)}
              onClick={() => void runInvite(revokeTarget.id, () => handleRevoke(revokeTarget))}
            >
              Revoke
            </Button>
          </DialogFooter>
        </Dialog>
      )}
    </div>
  );
}

// ---------------- Invitations ----------------

const INVITATION_COLUMNS =
  "@[640px]:grid-cols-[minmax(0,1fr)_8rem_7rem_10rem] @[900px]:grid-cols-[minmax(0,1fr)_minmax(0,0.5fr)_9rem_8rem_11rem]";
/** A column, or the line that stands in for it, by whether the table has room for all of them. */
const ROOMY = "hidden @[900px]:block";
const NOT_ROOMY = "@[900px]:hidden";

function InvitationTable({
  invitations,
  highlightId,
  isBusy,
  onResend,
  onRevoke,
}: {
  invitations: InvitationApiRow[];
  highlightId: string | null;
  isBusy: (id: string) => boolean;
  /** Both left out for staff who may not. */
  onResend?: (inv: InvitationApiRow) => void;
  onRevoke?: (inv: InvitationApiRow) => void;
}) {
  return (
    <TableCard>
      <DataTable label="Pending invitations">
        <TableHead columns={INVITATION_COLUMNS}>
          <ColumnHead>Email</ColumnHead>
          <ColumnHead className="hidden @[900px]:flex">Invited by</ColumnHead>
          <ColumnHead>Sent</ColumnHead>
          <ColumnHead>Expires</ColumnHead>
          <ActionsHead />
        </TableHead>
        {invitations.map((inv) => {
          const sent = formatRelative(inv.created_at);
          const expires = formatRelative(inv.expires_at);
          return (
            <TableRow
              key={inv.id}
              columns={INVITATION_COLUMNS}
              data-invitation-id={inv.id}
              className={cn(inv.id === highlightId && "bg-accent/5 ring-1 ring-inset ring-accent")}
            >
              <Cell>
                <p className="font-semibold">{inv.email}</p>
                {inv.invited_by_staff_name && (
                  <p className={cn(NOT_ROOMY, "text-xs text-muted")}>Invited by {inv.invited_by_staff_name}</p>
                )}
                <p className={cn(NARROW, "text-xs text-muted")}>
                  Sent {sent}, expires {expires}
                </p>
              </Cell>
              <Cell className={cn(ROOMY, "text-muted")}>{inv.invited_by_staff_name ?? "–"}</Cell>
              <Cell className={cn(WIDE, "text-muted")}>{sent}</Cell>
              <Cell className={cn(WIDE, "text-muted")}>{expires}</Cell>
              {onResend && onRevoke && (
                <RowActions>
                  <RowAction disabled={isBusy(inv.id)} onClick={() => onResend(inv)} aria-label={`Resend the invitation to ${inv.email}`}>
                    Resend
                  </RowAction>
                  <RowAction danger disabled={isBusy(inv.id)} onClick={() => onRevoke(inv)} aria-label={`Revoke the invitation to ${inv.email}`}>
                    Revoke
                  </RowAction>
                </RowActions>
              )}
            </TableRow>
          );
        })}
      </DataTable>
    </TableCard>
  );
}

// ---------------- People ----------------

const PEOPLE_COLUMNS: Record<StaffTab, string> = {
  admins: "@[640px]:grid-cols-[minmax(0,1fr)_7rem_10rem] @[900px]:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)_7rem_11rem]",
  instructors:
    "@[640px]:grid-cols-[minmax(0,1fr)_7rem_17rem] @[900px]:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)_7rem_6rem_17rem]",
  archived:
    "@[640px]:grid-cols-[minmax(0,1fr)_6rem_7rem_13rem] @[900px]:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)_6rem_7rem_14rem]",
};

interface PeopleActions {
  onOpen: (s: StaffApiRow) => void;
  canSetPermissions: (s: StaffApiRow) => boolean;
  onPermissions: (s: StaffApiRow) => void;
  canArchive: (s: StaffApiRow) => boolean;
  onArchive: (s: StaffApiRow) => void;
  canManageArchived: (s: StaffApiRow) => boolean;
  onRestore: (s: StaffApiRow) => Promise<void>;
  onDelete: (s: StaffApiRow) => Promise<void>;
}

function PeopleTable({
  people,
  tab,
  selfId,
  ...actions
}: {
  people: StaffApiRow[];
  /** Archived holds both roles together, so each of its rows says its own. */
  tab: StaffTab;
  selfId: string | null;
} & PeopleActions) {
  const { visible, pagination } = usePaged(people);
  const archived = tab === "archived";
  return (
    <TableCard>
      <DataTable label="Staff">
        <TableHead columns={PEOPLE_COLUMNS[tab]}>
          <ColumnHead>Name</ColumnHead>
          <ColumnHead className="hidden @[900px]:flex">Email</ColumnHead>
          {archived && <ColumnHead>Role</ColumnHead>}
          <ColumnHead>{archived ? "Archived" : "Joined"}</ColumnHead>
          {tab === "instructors" && <ColumnHead className="hidden @[900px]:flex">PT sessions</ColumnHead>}
          <ActionsHead />
        </TableHead>
        {visible.map((s) => (
          <PersonRow key={s.id} staff={s} tab={tab} isSelf={s.id === selfId} {...actions} />
        ))}
      </DataTable>
      <Pagination {...pagination} noun="staff" />
    </TableCard>
  );
}

function PersonRow({
  staff: s,
  tab,
  isSelf,
  onOpen,
  canSetPermissions,
  onPermissions,
  canArchive,
  onArchive,
  canManageArchived,
  onRestore,
  onDelete,
}: { staff: StaffApiRow; tab: StaffTab; isSelf: boolean } & PeopleActions) {
  const timezone = useStudioZone();
  const [busy, run] = useBusy();
  const archived = tab === "archived";
  const ptSessions = tab === "instructors" ? (knownPermissions(s.permissions).includes("take_pt_bookings") ? "Yes" : "No") : null;
  // Buttons where there are columns, the three-dot menu on a phone: the same actions.
  // Info opens read-only; its dialog has the Edit button, for a viewer who may.
  const actions: { word: string; name: string; danger?: boolean; waits?: boolean; onSelect: () => void }[] = [
    { word: "Info", name: `Info for ${s.name}`, onSelect: () => onOpen(s) },
  ];
  if (canSetPermissions(s)) {
    actions.push({ word: "Permissions", name: `Permissions for ${s.name}`, onSelect: () => onPermissions(s) });
  }
  if (canArchive(s)) {
    actions.push({ word: "Archive", name: `Archive ${s.name}`, danger: true, onSelect: () => onArchive(s) });
  }
  if (canManageArchived(s)) {
    actions.push(
      { word: "Restore", name: `Restore ${s.name}`, waits: true, onSelect: () => void run(() => onRestore(s)) },
      {
        word: "Delete",
        name: `Delete ${s.name}`,
        danger: true,
        waits: true,
        onSelect: () =>
          void run(() => onDelete(s), {
            title: `Delete ${s.name}?`,
            body: "They will be removed from the portal and can’t be restored.",
            action: "Delete",
          }),
      },
    );
  }
  const day = (iso: string) => formatDate(timezone, iso, "d MMM yyyy");
  const joined = joinedDay(timezone, s);
  const since = archived
    ? { word: "Archived", when: s.archived_at ? day(s.archived_at) : null }
    : joined
      ? { word: "Joined", when: day(joined) }
      : { word: "Invited", when: s.invited_at ? formatRelative(s.invited_at) : null };
  const email = (
    <>
      <p className="break-words">{isPlaceholderEmail(s.email) ? "No email, so no login" : s.email}</p>
      {s.pending_email && (
        <p className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5">
          <span className="min-w-0 break-words text-ink">{s.pending_email.email}</span>
          {s.pending_email.expired ? <StatusTag status="expired" label="Link expired" /> : <StatusTag status="unverified" />}
        </p>
      )}
    </>
  );
  return (
    <TableRow columns={PEOPLE_COLUMNS[tab]} className="items-center">
      <Cell className="flex items-center gap-3">
        <Avatar name={s.name} src={s.photo_url} size={36} className="max-md:self-start" />
        <div className="min-w-0">
          <p>
            <span className="font-semibold">{s.name}</span>
            {isSelf && <span className="text-xs text-muted"> (you)</span>}
          </p>
          <div className={cn(NOT_ROOMY, "text-xs text-muted")}>{email}</div>
          {since.when && (
            <p className={cn(NARROW, "text-xs text-muted")}>
              {archived && `${ROLE_LABEL[s.role]}, `}
              {archived ? since.word.toLowerCase() : since.word} {since.when}
            </p>
          )}
          {ptSessions && <p className={cn(NOT_ROOMY, "text-xs text-muted")}>PT sessions: {ptSessions}</p>}
        </div>
      </Cell>
      <Cell className={cn(ROOMY, "text-muted")}>{email}</Cell>
      {archived && <Cell className={cn(WIDE, "text-muted")}>{ROLE_LABEL[s.role]}</Cell>}
      <Cell className={cn(WIDE, "text-muted")}>
        {/* The heading says Joined. */}
        {since.word === "Invited" && since.when ? `Invited ${since.when}` : (since.when ?? "–")}
      </Cell>
      {ptSessions && <Cell className={cn(ROOMY, ptSessions === "No" && "text-muted")}>{ptSessions}</Cell>}
      <RowActions className={WIDE}>
        {actions.map((a) => (
          <RowAction key={a.word} danger={a.danger} disabled={a.waits && busy} onClick={a.onSelect} aria-label={a.name}>
            {a.word}
          </RowAction>
        ))}
      </RowActions>
      {/* Its dots level with the name, at the row's edge. */}
      <Cell className={cn(NARROW, "-mr-3 -mt-2 self-start")}>
        <ActionsMenu
          label={`More options for ${s.name}`}
          actions={actions.map((a) => ({ key: a.word, label: a.word, danger: a.danger, onSelect: a.onSelect }))}
        />
      </Cell>
    </TableRow>
  );
}

// ---------------- Invite dialog ----------------

const ROLE_OPTIONS: { value: Role; label: string }[] = [
  { value: "admin", label: "Admin: runs the studio, all locations" },
  { value: "instructor", label: "Instructor: teaches classes, no admin access" },
];

function InviteStaffDialog({
  defaultRole,
  onSubmit,
  onClose,
}: {
  defaultRole: Role;
  onSubmit: (
    email: string,
    role: Role,
    permissions: InstructorPermission[],
  ) => Promise<void>;
  onClose: () => void;
}) {
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<Role>(defaultRole);
  const [permissions, setPermissions] = useState<InstructorPermission[]>([...DEFAULT_PERMISSIONS]);
  const [submitting, run] = useBusy();

  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title="Invite staff"
      description="The emailed sign-up link expires in 7 days."
      // The permissions are buttons, which the dialog can't see change.
      dirty={email !== "" || role !== defaultRole || permissions.join() !== DEFAULT_PERMISSIONS.join()}
      busy={submitting}
    >
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (!email.trim()) return;
          void run(() => onSubmit(email.trim(), role, permissions));
        }}
      >
        <div className="space-y-1.5">
          <Label htmlFor="invite-email">Email</Label>
          <Input
            id="invite-email"
            type="email"
            required
            autoFocus
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder="name@example.com"
          />
        </div>

        <div className="space-y-1.5">
          <Label>Role</Label>
          <RadioGroup label="Role" value={role} onValueChange={setRole} options={ROLE_OPTIONS} disabled={submitting} />
        </div>

        {role === "instructor" && (
          <div>
            <Label>Permissions</Label>
            <PermissionSwitches
              idPrefix="invite-perm"
              value={permissions}
              onChange={setPermissions}
              disabled={submitting}
            />
          </div>
        )}

        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose} disabled={submitting}>
            Cancel
          </Button>
          <Button type="submit" disabled={submitting || !email.trim()}>
            {submitting ? "Sending…" : "Send invitation"}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}
