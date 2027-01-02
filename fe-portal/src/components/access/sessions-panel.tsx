"use client";
import { LoadFailure } from "@/components/ui/load-failure";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { Button, Dialog, DialogFooter, FactAction } from "@/components/ui";
import { ApiError } from "@/lib/api";
import { formatDate, formatRelative } from "@/lib/formatters";
import { useStudioZone } from "@/components/brand/brand-provider";
import { useBusy } from "@/lib/use-busy";
import { describeDevice } from "@/lib/user-agent";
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
  const [revoking, run] = useBusy();
  // Only the newest read may land.
  const latest = useRef(0);

  const load = useCallback(async () => {
    if (!api) return;
    const seq = ++latest.current;
    try {
      const res = await api.get<{ sessions: ApiSession[] }>(`${path}/sessions`);
      if (seq !== latest.current) return;
      setSessions(res.sessions);
      setError(null);
    } catch (err) {
      if (seq !== latest.current) return;
      setError(err instanceof ApiError ? `Could not load sessions (HTTP ${err.status}).` : "Could not load sessions.");
    }
  }, [api, path]);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  const revoke = () =>
    run(async () => {
      if (!api) return;
      try {
        const { revoked } = await api.post<{ revoked: number }>(`${path}/sessions/revoke`, {});
        toast.success(revoked === 1 ? "Signed out of 1 session." : `Signed out of ${revoked} sessions.`);
        setConfirming(false);
        await load();
      } catch (err) {
        const body = err instanceof ApiError ? (err.body as { message?: string } | null) : null;
        toast.error(body?.message ?? (err instanceof ApiError ? `Sign out failed (HTTP ${err.status}).` : "Sign out failed."));
      }
    });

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
      <Button size="sm" variant="danger" disabled={s.revoking} onClick={() => void s.revoke()}>
        {s.revoking ? "Signing out…" : `Sign out ${s.count === 1 ? "1 session" : `all ${s.count}`}`}
      </Button>
    </>
  );
}

function SessionList({ sessions }: { sessions: ApiSession[] }) {
  const timezone = useStudioZone();
  return (
    <ul className="divide-y divide-border">
      {sessions.map((s) => (
        <li key={s.id} className="px-4 py-3 md:px-5">
          <p className="break-words text-sm text-ink">{describeDevice(s.user_agent)}</p>
          {/* break-words: an IPv6 address is one unbreakable run. */}
          <p className="break-words text-xs text-muted">
            {s.impersonated && "Opened by an admin, as them. "}
            Active {formatRelative(s.last_seen_at)}, signed in {formatDate(timezone, s.signed_in_at)}
            {s.ip ? `, ${s.ip}` : ""}
          </p>
        </li>
      ))}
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
        <h3 className="text-sm font-semibold text-ink">Sessions</h3>
        {s.sessions && <span className="text-xs text-muted">{s.count} signed in</span>}
        <div className="ml-auto flex flex-wrap items-center justify-end gap-1">
          {actions}
          {canRevoke && s.count > 0 && !s.confirming && (
            <Button size="sm" variant="ghost" className="text-accent" onClick={() => s.setConfirming(true)}>
              Sign out everywhere
            </Button>
          )}
          {s.confirming && <ConfirmSignOut s={s} />}
        </div>
      </header>

      <div className="rounded-lg border border-border">
        {s.error ? (
          <LoadFailure what="the sessions" onRetry={s.load} className="py-4" />
        ) : !s.sessions ? (
          <p className="px-4 py-3 text-sm text-muted md:px-5">Checking where they are signed in…</p>
        ) : s.sessions.length === 0 ? (
          <p className="px-4 py-3 text-sm text-muted md:px-5">Not signed in on any device.</p>
        ) : (
          <SessionList sessions={s.sessions} />
        )}
      </div>
    </section>
  );
}

/** How many sessions they hold, in a sentence, and View, which lists them in a dialog. */
export function SessionsSummary({ path, canRevoke, refreshKey }: { path: string; canRevoke: boolean; refreshKey?: unknown }) {
  const s = useSessions(path, refreshKey);
  const [open, setOpen] = useState(false);
  if (s.error) return <LoadFailure what="the sessions" variant="inline" onRetry={s.load} />;
  if (!s.sessions) return <span className="text-muted">Checking…</span>;
  return (
    <span className="flex items-baseline justify-between gap-4">
      {/* Sessions, not devices: one laptop signed in twice holds two. */}
      {s.count === 0 ? "Not on any device" : `${s.count} ${s.count === 1 ? "session" : "sessions"}`}
      {s.count > 0 && (
        <FactAction aria-haspopup="dialog" aria-label="View where they are signed in" onClick={() => setOpen(true)}>
          View
        </FactAction>
      )}
      <Dialog
        open={open}
        onOpenChange={(o) => {
          setOpen(o);
          s.setConfirming(false);
        }}
        title="Where they are signed in"
        busy={s.revoking}
      >
        {s.count === 0 ? (
          <p className="text-sm text-muted">Not signed in on any device.</p>
        ) : (
          <div className="-mx-4 border-y border-border md:-mx-5">
            <SessionList sessions={s.sessions} />
          </div>
        )}
        <DialogFooter className="sm:justify-between">
          {s.confirming ? (
            <ConfirmSignOut s={s} />
          ) : (
            <>
              {canRevoke && s.count > 0 && (
                <Button variant="ghost" className="text-error hover:bg-error/10 sm:-ml-4" onClick={() => s.setConfirming(true)}>
                  Sign out everywhere
                </Button>
              )}
              <Button variant="secondary" className="sm:ml-auto" onClick={() => setOpen(false)}>
                Close
              </Button>
            </>
          )}
        </DialogFooter>
      </Dialog>
    </span>
  );
}
