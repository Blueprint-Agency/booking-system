"use client";
import { useMemo, useState } from "react";
import { PageHeader } from "@/components/ui";
import { BackupCodes } from "@/components/platform/backup-codes";
import { CodeForm, useTwoFactorCall } from "@/components/platform/two-factor-setup";
import { makeApi } from "@/lib/api";
import { getPortalToken } from "@/lib/portal-auth";

/** The operator's own two-factor: new backup codes, for when they run low or may have been seen. */
export default function TwoFactorPage() {
  const api = useMemo(() => makeApi(getPortalToken), []);
  const { busy, error, run } = useTwoFactorCall();
  const [codes, setCodes] = useState<string[] | null>(null);

  return (
    <>
      <PageHeader title="Two-factor" />
      <section className="max-w-md rounded-xl border border-border bg-card p-4 sm:p-5">
        <h2 className="mb-2 text-base font-semibold text-ink">{codes ? "Your new backup codes" : "New backup codes"}</h2>
        {codes ? (
          <BackupCodes codes={codes} done="Done" onSaved={() => setCodes(null)} />
        ) : (
          <>
            <p className="text-sm text-muted">
              Get ten new codes for signing in without your phone. Your old codes stop working.
            </p>
            <CodeForm
              label="Code from your authenticator app"
              submit="Get new backup codes"
              busy={busy}
              error={error}
              onSubmit={code =>
                void run(async () => {
                  const { backup_codes } = await api.post<{ backup_codes: string[] }>(
                    "/platform/two-factor/backup-codes",
                    { code },
                  );
                  setCodes(backup_codes);
                })
              }
            />
          </>
        )}
      </section>
    </>
  );
}
