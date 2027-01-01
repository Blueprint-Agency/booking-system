"use client";
// Scan QR, over the Attendance page or a class's: the camera, what the last
// scan did in the server's own words, and a booking code to type instead. It
// stays open to take one client after another, and the list behind it follows.
//
// A code finds its own session, so a client for another class is marked on
// that one, and the result has a way to open it.

import { useCallback, useRef, useState, type FormEvent, type Ref } from "react";
import { AlertCircle, CheckCircle2, Info, Loader2, ScanLine } from "lucide-react";
import { useStudioZone } from "@/components/brand/brand-provider";
import { QrScanner } from "@/components/check-in/qr-scanner";
import { Button, Sheet } from "@/components/ui";
import { Link } from "@/components/ui/link";
import { ApiError } from "@/lib/api";
import {
  checkInBase,
  checkInErrorMessage,
  createScanGate,
  notMarkedTitle,
  scanDetail,
  sessionKey,
  type CheckInAudience,
  type ScanResult,
} from "@/lib/check-in";
import { cn } from "@/lib/utils";
import { useWorkspace } from "@/lib/workspace-context";

interface Banner {
  tone: "success" | "info" | "error";
  outcome: string;
  title: string;
  detail: string;
  /** Keys it, so the same result twice still reads as new. */
  at: number;
  /** The session marked, when it is not the one on the page behind. */
  other: ScanResult["session"] | null;
}

const TONE: Record<Banner["tone"], { box: string; icon: typeof Info }> = {
  success: { box: "bg-sage/12 text-sage", icon: CheckCircle2 },
  info: { box: "bg-accent/[0.07] text-accent", icon: Info },
  error: { box: "bg-error/10 text-error", icon: AlertCircle },
};

/** The button both pages open it with. */
export function ScanButton({ onClick, ref }: { onClick: () => void; ref?: Ref<HTMLButtonElement> }) {
  return (
    <Button ref={ref} type="button" className="h-[44px] px-4 text-[14px] font-semibold" onClick={onClick} data-testid="scan-open">
      <ScanLine aria-hidden className="h-[18px] w-[18px]" /> Scan
    </Button>
  );
}

export function ScanPanel({
  role,
  currentKey,
  pick,
  onScanned,
  onClose,
}: {
  role: CheckInAudience;
  /** The session on the page behind (`sessionKey`). */
  currentKey: string | null;
  /** Shows a session on the page behind, and says whether it could. Without it, or where it can't, its own page opens. */
  pick?: { has: (key: string) => boolean; show: (key: string) => void };
  /** Someone was marked: read the list behind again. */
  onScanned: () => void;
  onClose: () => void;
}) {
  const { api, accessibleLocations } = useWorkspace();
  const timezone = useStudioZone();
  const manyLocations = accessibleLocations.length > 1;
  const [code, setCode] = useState("");
  const [scanning, setScanning] = useState(false);
  const scanningRef = useRef(false);
  const [banner, setBanner] = useState<Banner | null>(null);
  const gate = useRef(createScanGate());
  const codeBox = useRef<HTMLInputElement>(null);

  const submit = useCallback(
    async (body: { qr_token: string } | { code: string }) => {
      if (!api || scanningRef.current) return false;
      scanningRef.current = true;
      setScanning(true);
      try {
        const res = await api.post<ScanResult>(`${checkInBase(role)}/scan`, body);
        const fresh = res.outcome === "checked_in";
        const detail = scanDetail(timezone, res, { showLocation: manyLocations });
        setBanner({
          tone: fresh ? "success" : "info",
          outcome: res.outcome,
          title: fresh ? `${res.member.name} attended` : `${res.member.name} was already marked attended`,
          detail: fresh ? detail : res.message || detail,
          at: Date.now(),
          other: sessionKey(res.session) === currentKey ? null : res.session,
        });
        onScanned();
        return true;
      } catch (err) {
        const refused = err instanceof ApiError ? ((err.body as { error?: string } | null)?.error ?? `http_${err.status}`) : "network";
        setBanner({
          tone: "error",
          outcome: refused,
          title: notMarkedTitle(err),
          detail: checkInErrorMessage(err, "Couldn't mark attendance"),
          at: Date.now(),
          other: null,
        });
        return false;
      } finally {
        scanningRef.current = false;
        setScanning(false);
      }
    },
    [api, role, timezone, manyLocations, currentKey, onScanned],
  );

  const onToken = useCallback(
    (token: string) => {
      if (!token || scanningRef.current || !gate.current.admit(token, Date.now())) return;
      void submit({ qr_token: token });
    },
    [submit],
  );

  async function onCode(e: FormEvent) {
    e.preventDefault();
    const typed = code.trim();
    if (!typed) return codeBox.current?.focus();
    if (await submit({ code: typed })) {
      setCode("");
      codeBox.current?.focus();
    } else codeBox.current?.select();
  }

  const Icon = banner && TONE[banner.tone].icon;
  const other = banner?.other;
  const openLabel = other && `Open ${other.name}`;
  const openClass = "mt-1 inline-flex min-h-[44px] items-center rounded-sm font-semibold text-accent underline underline-offset-[3px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent";
  return (
    <Sheet title="Scan QR" onClose={onClose} placement="center" testId="scan-panel">
      <div className="mt-2 space-y-3">
        {/* Mounted only with the panel: closing it turns the camera off. */}
        <QrScanner onToken={onToken} />
        {/* Always there, so a screen reader hears each result. */}
        <div role="status" aria-live="polite" aria-atomic="true" data-testid="check-in-result" data-outcome={banner?.outcome ?? "none"}>
          {banner && Icon && (
            <div key={banner.at} className={cn("flex gap-2.5 rounded-lg px-3.5 py-3 animate-fade-in", TONE[banner.tone].box)}>
              <Icon aria-hidden className="mt-0.5 h-5 w-5 shrink-0" />
              <div className="min-w-0 break-words">
                <p className="text-[15px] font-semibold">{banner.title}</p>
                <p className="text-sm text-ink/80">{banner.detail}</p>
                {other &&
                  (pick?.has(sessionKey(other)) ? (
                    <button type="button" onClick={() => pick.show(sessionKey(other))} className={openClass}>
                      {openLabel}
                    </button>
                  ) : (
                    <Link href={`/${role}/schedule/${other.kind}/${other.id}?tab=attendance`} className={openClass}>
                      {openLabel}
                    </Link>
                  ))}
              </div>
            </div>
          )}
        </div>
        <form className="flex gap-2" onSubmit={onCode} noValidate>
          <input
            ref={codeBox}
            data-testid="check-in-code-input"
            aria-label="Booking code"
            placeholder="Booking code"
            value={code}
            onChange={(e) => setCode(e.target.value)}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="characters"
            spellCheck={false}
            enterKeyHint="go"
            maxLength={40}
            className="h-[44px] min-w-0 flex-1 rounded-lg border-0 bg-paper px-3.5 text-[16px] uppercase text-ink placeholder:normal-case placeholder:text-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          />
          <Button type="submit" variant="ghost" className="h-[44px] bg-accent/[0.08] px-4 font-semibold text-accent hover:bg-accent/[0.14]" disabled={scanning} data-testid="check-in-code-submit">
            {scanning && <Loader2 aria-hidden className="h-4 w-4 animate-spin" />}
            Mark
          </Button>
        </form>
      </div>
    </Sheet>
  );
}
