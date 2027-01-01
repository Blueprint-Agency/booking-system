"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Copy, Loader2 } from "lucide-react";
import { QRCodeSVG } from "qrcode.react";
import { ErrorNote } from "@/components/auth/auth-card";
import { OtpInput } from "@/components/auth/otp-input";
import { BackupCodes, copyText } from "@/components/platform/backup-codes";
import { Button } from "@/components/ui";
import { ApiError, makeApi } from "@/lib/api";
import { getPortalToken } from "@/lib/portal-auth";
import { goToSetupStep, groupedKey, setupStepIn, twoFactorError, type SetupStep } from "@/lib/two-factor-setup";

const SETUP = "/platform/two-factor/setup";

/** A call to make on a button press: busy while it runs, and its refusal in words. */
export function useTwoFactorCall() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function run(call: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await call();
    } catch (err) {
      if (!(err instanceof ApiError)) setError("We couldn’t reach the server. Check your connection and try again.");
      // Set up already, in another tab.
      else if (err.status === 409) goToSetupStep(null);
      // Another step comes first; the shell has moved to it.
      else if (!setupStepIn(err.status, err.body)) setError(twoFactorError(err.status, err.body));
    } finally {
      setBusy(false);
    }
  }
  return { busy, error, run };
}

/** One six-digit code, asked for by name. */
export function CodeForm({
  label,
  submit,
  busy,
  error,
  autoFocus,
  onSubmit,
}: {
  label: string;
  submit: string;
  busy: boolean;
  error: string | null;
  autoFocus?: boolean;
  onSubmit: (code: string) => void;
}) {
  const [code, setCode] = useState("");
  const labelId = useId();
  return (
    <form
      onSubmit={ev => {
        ev.preventDefault();
        onSubmit(code);
      }}
      className="mt-4 space-y-4"
    >
      <div role="group" aria-labelledby={labelId} className="space-y-1.5">
        <p id={labelId} className="text-sm font-medium text-ink">
          {label}
        </p>
        <OtpInput value={code} onChange={setCode} autoFocus={autoFocus} />
      </div>
      <div role="alert">{error && <ErrorNote message={error} />}</div>
      <Button type="submit" className="w-full" disabled={busy || code.length < 6}>
        {busy && <Loader2 className="h-4 w-4 animate-spin" />}
        {submit}
      </Button>
    </form>
  );
}

/**
 * Setting up an authenticator app, in place of the super portal until it is
 * done: a code to the operator's email, the key for their app and its first
 * code, then their backup codes. The backend says which step a session is at,
 * so a reload carries on where it was (`lib/two-factor-setup.ts`).
 */
export function TwoFactorSetup({ step, email }: { step: Exclude<SetupStep, "sign_in">; email: string }) {
  const api = useMemo(() => makeApi(getPortalToken), []);
  const { busy, error, run } = useTwoFactorCall();
  const [mailed, setMailed] = useState(false);
  const [app, setApp] = useState<{ key: string; uri: string } | null>(null);
  const [backupCodes, setBackupCodes] = useState<string[] | null>(null);

  const at = backupCodes ? 3 : step === "set_up" ? 2 : 1;
  // Each step replaces the last, button and all, so whoever is reading is put at its start.
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus(), [at, app]);

  const mailCode = () =>
    run(async () => {
      await api.post(`${SETUP}/email-code`);
      setMailed(true);
    });

  return (
    <section className="mx-auto w-full max-w-md rounded-2xl border border-border bg-card p-5 shadow-soft sm:p-6">
      <p className="text-xs font-medium text-muted">Step {at} of 3</p>
      <h1 ref={heading} tabIndex={-1} className="mb-2 mt-1 text-title font-semibold text-ink outline-none">
        {at === 1 ? "Set up two-factor sign-in" : at === 2 ? "Add your authenticator app" : "Save your backup codes"}
      </h1>

      {at === 1 && (
        <>
          <p className="break-words text-sm text-muted">
            {mailed
              ? `We sent a code to ${email}. It works for five minutes.`
              : `The super portal asks for a code from an authenticator app as well as your password. Setting it up takes a couple of minutes. First, confirm it’s you with a code sent to ${email}.`}
          </p>
          {mailed ? (
            <>
              <CodeForm
                label="Code from the email"
                submit="Continue"
                autoFocus
                busy={busy}
                error={error}
                onSubmit={code =>
                  void run(async () => {
                    await api.post(`${SETUP}/email-code/confirm`, { code });
                    goToSetupStep("set_up");
                  })
                }
              />
              <Button variant="ghost" size="sm" className="mt-3" disabled={busy} onClick={() => void mailCode()}>
                Send a new code
              </Button>
            </>
          ) : (
            <>
              <div role="alert" className="mt-4">{error && <ErrorNote message={error} />}</div>
              <Button className="mt-4 w-full" disabled={busy} onClick={() => void mailCode()}>
                {busy && <Loader2 className="h-4 w-4 animate-spin" />}
                Email me a code
              </Button>
            </>
          )}
        </>
      )}

      {at === 2 && !app && (
        <>
          <p className="text-sm text-muted">
            Use any authenticator app, such as Google Authenticator, Microsoft Authenticator or 1Password. Install one on
            your phone first if you don’t have one.
          </p>
          <div role="alert" className="mt-4">{error && <ErrorNote message={error} />}</div>
          <Button
            className="mt-4 w-full"
            disabled={busy}
            onClick={() =>
              void run(async () => setApp(await api.post<{ key: string; uri: string }>(`${SETUP}/authenticator`)))
            }
          >
            {busy && <Loader2 className="h-4 w-4 animate-spin" />}
            Show my QR code
          </Button>
        </>
      )}

      {at === 2 && app && (
        <>
          <ol className="list-decimal space-y-1 pl-5 text-sm text-muted">
            <li>In the app, add an account and scan this QR code.</li>
            <li>Enter the six digits the app shows.</li>
          </ol>
          {/* Black on white with a margin whatever the theme: a camera needs both. */}
          <div className="mx-auto mt-4 w-fit rounded-lg border border-border bg-white p-3">
            <QRCodeSVG value={app.uri} size={184} level="M" marginSize={1} title="QR code for your authenticator app" />
          </div>
          <p id="setup-key-label" className="mt-4 text-sm font-medium text-ink">
            Can’t scan it? Type in this setup key
          </p>
          <p
            aria-labelledby="setup-key-label"
            className="mt-1.5 break-words rounded-lg border border-border bg-paper px-3 py-2 font-mono text-sm text-ink"
          >
            {groupedKey(app.key)}
          </p>
          <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-2">
            <Button variant="secondary" size="sm" onClick={() => void copyText(app.key, "Setup key copied.")}>
              <Copy className="h-4 w-4" />
              Copy key
            </Button>
            <a href={app.uri} className="text-sm font-medium text-accent hover:text-accent-deep">
              App on this device? Open it
            </a>
          </div>
          <CodeForm
            label="Code from the app"
            submit="Turn on two-factor"
            busy={busy}
            error={error}
            onSubmit={code =>
              void run(async () => {
                const done = await api.post<{ backup_codes: string[] }>(`${SETUP}/authenticator/confirm`, { code });
                setBackupCodes(done.backup_codes);
              })
            }
          />
        </>
      )}

      {backupCodes && (
        <BackupCodes codes={backupCodes} done="Continue to the super portal" onSaved={() => goToSetupStep(null)} />
      )}
    </section>
  );
}
