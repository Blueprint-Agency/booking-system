"use client";
import { toast } from "sonner";
import { Button } from "@/components/ui";
import { ApiError } from "@/lib/api";
import { useBusy } from "@/lib/use-busy";
import { useWorkspace } from "@/lib/workspace-context";

/**
 * Re-mail a staff member the link that sets their password: their
 * invitation while it is pending, a set-password link once there is none.
 */
export function ResendInvitationButton({ staffId, email }: { staffId: string; email: string }) {
  const { api } = useWorkspace();
  const [busy, run] = useBusy();

  async function resend() {
    if (!api) return;
    try {
      const { sent } = await api.post<{ sent: "invitation" | "set_password" }>(
        `/portal/admin/staff/${staffId}/resend-invitation`,
        {},
      );
      toast.success(
        sent === "invitation" ? `Invitation re-sent to ${email}.` : `Set-password link sent to ${email}.`,
      );
    } catch (err) {
      const body = err instanceof ApiError ? (err.body as { error?: string; message?: string } | null) : null;
      toast.error(body?.message ?? body?.error ?? (err instanceof ApiError ? `Resend failed (HTTP ${err.status}).` : "Resend failed."));
    }
  }

  return (
    <Button size="sm" variant="ghost" className="text-accent" disabled={busy} onClick={() => void run(resend)}>
      {busy ? "Sending…" : "Resend invitation"}
    </Button>
  );
}
