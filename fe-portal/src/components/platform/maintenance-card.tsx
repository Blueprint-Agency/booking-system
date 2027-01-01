"use client";

import { useEffect, useState } from "react";
import { toast } from "sonner";
import {
  Button,
  confirmAction,
  ContentLoading,
  EmptyState,
  FormSection,
  Label,
  LoadFailure,
  Notice,
  TableCard,
  Textarea,
} from "@/components/ui";
import { ApiError, type Api } from "@/lib/api";
import { answeredElsewhere } from "@/lib/failed-read";
import { getMaintenance, setMaintenance, type PlatformMaintenance } from "@/lib/platform";
import { useBusy } from "@/lib/use-busy";

/**
 * Maintenance mode's switch (be/CONTEXT.md § Maintenance mode). On, every
 * studio's member app and portal show the message and nothing else, within a
 * few seconds; this page keeps working, so it is switched off from here too.
 * Used around a deploy: on before merging, off once the backend has deployed.
 */
export function MaintenanceCard({ api }: { api: Api }) {
  const [state, setState] = useState<PlatformMaintenance | null>(null);
  const [message, setMessage] = useState("");
  const [saving, run] = useBusy();
  const [refused, setRefused] = useState(false);
  // The switch could not be read: said, with Try again, never a spinner that never ends.
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    setFailed(false);
    getMaintenance(api).then(
      m => {
        setState(m);
        setMessage(m.message);
      },
      err => {
        // A 404 is the backend refusing this account the super portal, which
        // it does not confirm exists: say so as /platform does, not as a fault.
        if (err instanceof ApiError && err.status === 404) setRefused(true);
        else if (!answeredElsewhere(err)) {
          setFailed(true);
          toast.error("Could not read maintenance mode.");
        }
      },
    );
  }, [api, attempt]);

  function save(enabled: boolean) {
    return run(async () => {
      if (
        enabled &&
        !state?.enabled &&
        !(await confirmAction({
          title: "Turn maintenance on?",
          body: "Every studio's member app and portal close until it is turned off.",
          action: "Turn maintenance on",
        }))
      ) {
        return;
      }
      try {
        const m = await setMaintenance(api, { enabled, message: message.trim() });
        setState(m);
        setMessage(m.message);
        toast.success(m.enabled ? "Maintenance is on." : "Maintenance is off.");
      } catch {
        toast.error("Could not change maintenance mode.");
      }
    });
  }

  if (refused) return <EmptyState title="This address isn’t available for your account." />;
  if (!state) {
    return failed ? (
      <TableCard>
        <LoadFailure what="the maintenance switch" onRetry={() => setAttempt(n => n + 1)} />
      </TableCard>
    ) : (
      <ContentLoading label="Loading maintenance mode" />
    );
  }
  const blank = message.trim() === "";

  return (
    <FormSection title="Maintenance mode">
      {state.enabled ? (
        <Notice tone="red" role="status">
          Maintenance is on. Every studio is closed and shows the message below. This page stays open.
        </Notice>
      ) : (
        <p className="text-sm text-ink">
          Maintenance is off. Turning it on closes every studio&apos;s member app and portal, showing the message below.
          This page stays open.
        </p>
      )}
      <div className="space-y-1.5">
        <Label htmlFor="maintenance-message">Message</Label>
        <Textarea
          id="maintenance-message"
          maxLength={500}
          value={message}
          onChange={e => setMessage(e.target.value)}
        />
        {state.updated_by && state.updated_at && (
          <p className="break-words text-xs text-muted">
            Last changed by {state.updated_by}, {new Date(state.updated_at).toLocaleString()}
          </p>
        )}
      </div>
      <div className="flex flex-wrap justify-end gap-2">
        {state.enabled ? (
          <>
            <Button
              variant="secondary"
              disabled={saving || blank || message.trim() === state.message}
              onClick={() => void save(true)}
            >
              Save message
            </Button>
            <Button disabled={saving} onClick={() => void save(false)}>
              Turn maintenance off
            </Button>
          </>
        ) : (
          <Button variant="danger" disabled={saving || blank} onClick={() => void save(true)}>
            Turn maintenance on
          </Button>
        )}
      </div>
    </FormSection>
  );
}
