"use client";
import { LoadFailure } from "@/components/ui/load-failure";
import { useCallback, useEffect, useState } from "react";
import { Loader2, LogOut, Monitor, Smartphone } from "lucide-react";
import { toast } from "sonner";
import { Badge, Button } from "@/components/ui";
import { ActionRow } from "@/components/access/action-row";
import { ApiError } from "@/lib/api";
import { formatDate, formatRelative } from "@/lib/formatters";
import { useStudioZone } from "@/components/brand/brand-provider";
import { describeDevice, isHandheld } from "@/lib/user-agent";
import { useWorkspace } from "@/lib/workspace-context";

interface ApiSession {
  id: string;
  signed_in_at: string;
  /** Moves when the session is refreshed, about once a day — "active that day". */
  last_seen_at: string;
  expires_at: string;
  ip: string | null;
  user_agent: string | null;
  /** A studio admin opened it as this member. */
  impersonated: boolean;
}

/**
 * The sessions a person holds at this studio, and signing them out of all of
 * them. `path` is their API resource (`/portal/admin/clients/:id` or
 * `/portal/admin/staff/:id`): this reads `${path}/sessions` and posts
 * `${path}/sessions/revoke`. `refreshKey` reloads the list when something else
 * on the page changed their access — a block ends their sessions too.
 */
function useSessions(path: string, refreshKey: unknown) {
  const { api } = useWorkspace();
  const [sessions, setSessions] = useState<ApiSession[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [revoking, setRevoking] = useState(false);

  const load = useCallback(async () => {
    if (!api) return;
    try {
      const res = await api.get<{ sessions: ApiSession[] }>(`${path}/sessions`);
      setSessions(res.sessions);
      setError(null);
    } catch (err) {
      setError(err instanceof ApiError ? `Could not load sessions (HTTP ${err.status}).` : "Could not load sessions.");
    }
  }, [api, path]);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  async function revoke() {
    if (!api) return;
    setRevoking(true);
    try {
      const { revoked } = await api.post<{ revoked: number }>(`${path}/sessions/revoke`, {});
      toast.success(revoked === 1 ? "Signed out of 1 session." : `Signed out of ${revoked} sessions.`);
      setConfirming(false);
      await load();
    } catch (err) {
      const body = err instanceof ApiError ? (err.body as { message?: string } | null) : null;
      toast.error(body?.message ?? (err instanceof ApiError ? `Sign out failed (HTTP ${err.status}).` : "Sign out failed."));
    } finally {
      setRevoking(false);
    }
  }

  return { sessions, error, load, count: sessions?.length ?? 0, confirming, setConfirming, revoking, revoke };
}

type Sessions = ReturnType<typeof useSessions>;

/** "Sign out everywhere", once pressed: Cancel, or go ahead. */
function ConfirmSignOut({ s }: { s: Sessions }) {
  return (
    <>
      <Button size="sm" variant="ghost" disabled={s.revoking} onClick={() => s.setConfirming(false)}>
        Cancel
      </Button>
      <Button size="sm" variant="danger" disabled={s.revoking} onClick={s.revoke}>
        {s.revoking ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <LogOut className="h-3.5 w-3.5" />}
        Sign out {s.count === 1 ? "1 session" : `all ${s.count}`}
      </Button>
    </>
  );
}

function SessionList({ sessions }: { sessions: ApiSession[] }) {
  const timezone = useStudioZone();
  return (
    <ul className="divide-y divide-border">
      {sessions.map((s) => {
        const Icon = isHandheld(s.user_agent) ? Smartphone : Monitor;
        return (
          <li key={s.id} className="flex items-start gap-3 px-4 py-3 sm:px-5">
            <Icon className="mt-0.5 h-4 w-4 shrink-0 text-muted" />
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2 text-sm text-ink">
                {describeDevice(s.user_agent)}
                {s.impersonated && <Badge tone="warning">Impersonation</Badge>}
              </div>
              {/* break-words: an IPv6 address is one unbreakable run. */}
              <div className="break-words text-xs text-muted">
                Active {formatRelative(s.last_seen_at)} · signed in {formatDate(timezone, s.signed_in_at)}
                {s.ip ? ` · ${s.ip}` : ""}
              </div>
            </div>
          </li>
        );
      })}
    </ul>
  );
}

/** A staff member's sessions, as a section of their detail view. */
export function SessionsPanel({
  path,
  canRevoke,
  actions,
  refreshKey,
}: {
  path: string;
  canRevoke: boolean;
  /** Further access actions, shown beside Sign out everywhere. */
  actions?: React.ReactNode;
  refreshKey?: unknown;
}) {
  const s = useSessions(path, refreshKey);
  return (
    <section>
      <header className="mb-3 flex flex-wrap items-center gap-2">
        <h2 className="text-base font-semibold text-ink">Sessions</h2>
        {s.sessions && <span className="text-xs text-muted">{s.count} signed in</span>}
        <div className="ml-auto flex flex-wrap items-center justify-end gap-1">
          {actions}
          {canRevoke && s.count > 0 && !s.confirming && (
            <Button size="sm" variant="ghost" onClick={() => s.setConfirming(true)}>
              <LogOut className="h-3.5 w-3.5" /> Sign out everywhere
            </Button>
          )}
          {s.confirming && <ConfirmSignOut s={s} />}
        </div>
      </header>

      <div className="rounded-xl border border-border bg-card shadow-soft">
        {s.error ? (
          <LoadFailure what="the sessions" onRetry={s.load} className="py-4" />
        ) : !s.sessions ? (
          <div className="flex items-center gap-2 px-4 py-3 text-sm text-muted sm:px-5">
            <Loader2 className="h-4 w-4 animate-spin" /> Loading sessions…
          </div>
        ) : s.sessions.length === 0 ? (
          <div className="px-4 py-3 text-sm text-muted sm:px-5">Not signed in on any device.</div>
        ) : (
          <SessionList sessions={s.sessions} />
        )}
      </div>
    </section>
  );
}

/**
 * The same sessions as rows of a card that holds other account actions: one
 * line until opened, then each session.
 */
export function SessionsRows({
  path,
  canRevoke,
  refreshKey,
}: {
  path: string;
  canRevoke: boolean;
  refreshKey?: unknown;
}) {
  const s = useSessions(path, refreshKey);
  const [open, setOpen] = useState(false);
  if (s.error) return <LoadFailure what="the sessions" onRetry={s.load} className="py-4" />;
  if (!s.sessions || s.count === 0) {
    return (
      <p className="flex min-h-[44px] items-center px-4 text-sm text-muted sm:px-5">
        {s.sessions ? "Not signed in on any device" : "Checking where they are signed in…"}
      </p>
    );
  }
  return (
    <>
      <ActionRow
        icon={Monitor}
        // Sessions, not devices: one laptop signed in twice holds two.
        label={`Signed in · ${s.count} ${s.count === 1 ? "session" : "sessions"}`}
        hint={open ? "Hide where" : "Show where"}
        expanded={open}
        onClick={() => setOpen((o) => !o)}
      />
      {open && (
        <div className="bg-paper/50">
          <SessionList sessions={s.sessions} />
        </div>
      )}
      {canRevoke &&
        (s.confirming ? (
          <div className="flex min-h-[44px] flex-wrap items-center justify-end gap-1 px-4 py-2 sm:px-5">
            <ConfirmSignOut s={s} />
          </div>
        ) : (
          <ActionRow icon={LogOut} label="Sign out everywhere" onClick={() => s.setConfirming(true)} />
        ))}
    </>
  );
}
