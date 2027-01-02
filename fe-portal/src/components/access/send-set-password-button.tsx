"use client";
import { toast } from "sonner";
import { FactAction } from "@/components/ui";
import { ApiError } from "@/lib/api";
import { useBusy } from "@/lib/use-busy";
import { useWorkspace } from "@/lib/workspace-context";

/**
 * Mail a member the link that sets their password — for a member who
 * never received theirs, or lost it. The same link their own sign-in sends.
 */
export function SendSetPasswordButton({ clientId, email }: { clientId: string; email: string }) {
  const { api } = useWorkspace();
  const [busy, run] = useBusy();

  async function send() {
    if (!api) return;
    try {
      await api.post<{ sent: true }>(`/portal/admin/clients/${clientId}/send-set-password`, {});
      toast.success(`Set-password link sent to ${email}.`);
    } catch (err) {
      const body = err instanceof ApiError ? (err.body as { error?: string; message?: string } | null) : null;
      const reason = body?.error ?? body?.message;
      toast.error(
        reason === "too_many_requests"
          ? "Too many links sent just now. Wait a few minutes, then try again."
          : reason ?? (err instanceof ApiError ? `Sending failed (HTTP ${err.status}).` : "Sending failed."),
      );
    }
  }

  return (
    <FactAction
      disabled={busy}
      aria-label="Send set-password link"
      onClick={() =>
        void run(send, {
          title: "Send a set-password link?",
          body: `It goes to ${email}.`,
          action: "Send link",
          danger: false,
        })
      }
    >
      {busy ? "Sending…" : "Send link"}
    </FactAction>
  );
}
