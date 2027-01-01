"use client";
// Change package: which of a member's packages pays for one class. An Admin
// opens it from the package's name in the attendance table, and it holds the
// whole of it: what pays now, the choice, what the change would do, and why.
//
// The table needs two lines of this file: `PackageButton` round the name, and
// `ChangePackageDialog` beside its other dialogs.

import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";
import { useStudioZone } from "@/components/brand/brand-provider";
import { Button, Dialog, DialogFooter, Input, LoadFailure } from "@/components/ui";
import type { AttendanceRow } from "@/lib/attendance-table";
import { formatDateTime } from "@/lib/formatters";
import {
  boughtText,
  changeFailure,
  changePackage,
  fetchPackageOptions,
  leftText,
  optionDetail,
  packageFacts,
  previewPackageChange,
  settledOnCustomerPage,
  type ChangePackage,
  type PackageOption,
  type PackageOptions,
  type PackagePlan,
} from "@/lib/package-change";
import { cn } from "@/lib/utils";
import { useWorkspace } from "@/lib/workspace-context";

const REASON_MAX = 2000;

/**
 * The package's name in the table: a button where it opens the panel, and the
 * name alone where `onOpen` is not given (an Instructor's table, a private
 * session) or no package paid.
 */
export function PackageButton({ row, onOpen, children }: { row: AttendanceRow; onOpen?: () => void; children: string }) {
  if (!onOpen || !row.package) return children;
  return (
    <button
      type="button"
      data-compact
      onClick={onOpen}
      aria-haspopup="dialog"
      aria-label={`${children}, package for ${row.name}`}
      data-testid="package-open"
      className={cn(
        "relative max-w-full break-words rounded-sm text-left underline underline-offset-[3px] hover:text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent",
        // A thumb's reach past the word, downwards only: on a phone the client's
        // own name is the line above, and a tap on it must open their page.
        "pointer-coarse:after:absolute pointer-coarse:after:-inset-x-2 pointer-coarse:after:-bottom-[24px] pointer-coarse:after:-top-[2px] pointer-coarse:after:content-['']",
      )}
    >
      {children}
    </button>
  );
}

export function ChangePackageDialog({
  row,
  session,
  onClose,
  onStale,
}: {
  /** The panel is open while this is set. */
  row: AttendanceRow | null;
  session: { name: string; starts_at: string };
  onClose: () => void;
  /** The package was changed, here or by someone else: read the table again. */
  onStale: () => void;
}) {
  if (!row) return null;
  // Keyed, so one booking's choices never show while another's are read.
  return <Panel key={row.booking_id} row={row} session={session} onClose={onClose} onStale={onStale} />;
}

/** `moved on`: another package pays by now, so the panel starts again. */
type Step = "details" | "choose" | "confirm" | "moved on";

function Panel({
  row,
  session,
  onClose,
  onStale,
}: {
  row: AttendanceRow;
  session: { name: string; starts_at: string };
  onClose: () => void;
  onStale: () => void;
}) {
  const { api } = useWorkspace();
  const timezone = useStudioZone();
  const [options, setOptions] = useState<PackageOptions | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [asked, setAsked] = useState<Step>("details");
  const [chosenId, setChosenId] = useState<string | null>(null);
  const [plan, setPlan] = useState<PackagePlan | null>(null);
  const [reason, setReason] = useState("");
  const [reasonMissing, setReasonMissing] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Read and set in the same press: a second one lands before `busy` is drawn.
  const sending = useRef(false);
  const body = useRef<HTMLDivElement>(null);
  const reasonBox = useRef<HTMLInputElement>(null);
  const ids = useId();

  useEffect(() => {
    if (!api) return;
    let live = true;
    fetchPackageOptions(api, row.booking_id).then(
      (o) => {
        if (!live) return;
        setOptions(o);
        // One that can no longer pay is not left chosen.
        setChosenId((id) => (o.can_pay.some((p) => p.client_package_id === id) ? id : null));
      },
      () => live && setFailed(true),
    );
    return () => {
      live = false;
    };
  }, [api, row.booking_id, attempt]);

  // Nothing can be chosen once the booking can't be changed at all, a refusal's
  // fresh read included: the first panel says why.
  const step: Step = options?.blocked && asked !== "moved on" ? "details" : asked;

  // The button that was pressed goes with its step, so focus moves to the new one, at its top.
  const shownStep = useRef(step);
  useEffect(() => {
    if (shownStep.current === step) return;
    shownStep.current = step;
    body.current?.closest("[data-scrolls]")?.scrollTo(0, 0);
    body.current?.focus({ preventScroll: true });
  }, [step]);

  // A refusal where no step changed: the pressed button was disabled while it
  // waited, and focus fell off it.
  useEffect(() => {
    if (notice && !body.current?.contains(document.activeElement)) body.current?.focus({ preventScroll: true });
  }, [notice]);

  const name = row.name;
  const when = formatDateTime(timezone, session.starts_at);
  const current = options?.current ?? null;

  function readAgain() {
    setFailed(false);
    setAttempt((n) => n + 1);
  }

  /** One call at a time. A refusal is said where it happened, and what it makes out of date is read again. */
  async function send(call: () => Promise<void>) {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setNotice(null);
    try {
      await call();
    } catch (err) {
      const failure = changeFailure(err);
      setNotice(failure.message);
      if (failure.kind === "changed") setAsked("moved on");
      if (failure.kind === "refused") {
        setAsked("choose");
        readAgain();
      }
      // A failed save may have gone through before the connection did.
      onStale();
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  function preview(e: FormEvent) {
    e.preventDefault();
    if (!api || !current || !chosenId) return;
    void send(async () => {
      setPlan(await previewPackageChange(api, row.booking_id, { current: current.client_package_id, chosen: chosenId }));
      setAsked("confirm");
    });
  }

  function save(e: FormEvent) {
    e.preventDefault();
    if (!api || !plan) return;
    if (!reason.trim()) {
      setReasonMissing(true);
      reasonBox.current?.focus();
      return;
    }
    void send(async () => {
      const done = await changePackage(
        api,
        row.booking_id,
        { current: plan.from.client_package_id, chosen: plan.to.client_package_id },
        reason.trim(),
      );
      toast.success(`${done.to.name} now pays for ${name}’s class.`);
      onStale();
      onClose();
    });
  }

  function startAgain() {
    setOptions(null);
    setPlan(null);
    setNotice(null);
    setAsked("details");
    readAgain();
  }

  const title =
    step === "confirm" && plan
      ? `Move this class to ${plan.to.name}?`
      : step === "details"
        ? (current?.name ?? row.package?.name ?? name)
        : `Change package for ${name}`;
  const description =
    step === "confirm"
      ? `${name}, ${session.name}, ${when}`
      : step === "details"
        ? `Paid for ${name}, ${session.name}, ${when}`
        : `${session.name}, ${when}`;

  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={title}
      description={description}
      busy={busy}
      // A package picked is a press to pick again; a reason typed is words.
      dirty={step === "confirm" && reason.trim() !== ""}
      className="max-w-md"
    >
      <div ref={body} tabIndex={-1} className="text-[14px] text-ink outline-none" data-testid="change-package" data-step={step}>
        {step === "moved on" ? (
          <>
            <Refused>{notice}</Refused>
            <DialogFooter>
              <Button type="button" variant="ghost" onClick={onClose}>
                Close
              </Button>
              <Button type="button" onClick={startAgain}>
                See what pays now
              </Button>
            </DialogFooter>
          </>
        ) : failed && !options ? (
          <LoadFailure variant="inline" what="the package" onRetry={readAgain} />
        ) : !options ? (
          <p role="status" className="flex items-center gap-2 py-6 text-sm text-muted">
            <Loader2 aria-hidden className="h-4 w-4 animate-spin" /> Loading the package…
          </p>
        ) : step === "details" ? (
          <Details options={options} onChange={() => setAsked("choose")} />
        ) : step === "confirm" && plan ? (
          <form onSubmit={save} noValidate>
            <Balances plan={plan} />
            {plan.warnings.map((w) => (
              <div key={w.code} className="mt-4 rounded-lg border border-warning/60 bg-warning/10 px-3 py-2.5" data-testid="package-warning">
                <p className="font-bold">{w.title}</p>
                <p>{w.message}</p>
              </div>
            ))}
            <label htmlFor={`${ids}-reason`} className="mt-5 block font-bold">
              Reason (required)
            </label>
            <Input
              ref={reasonBox}
              id={`${ids}-reason`}
              value={reason}
              maxLength={REASON_MAX}
              autoComplete="off"
              disabled={busy}
              aria-required
              aria-invalid={reasonMissing || undefined}
              aria-describedby={reasonMissing ? `${ids}-missing` : undefined}
              onChange={(e) => {
                setReason(e.target.value);
                setReasonMissing(false);
              }}
              className="mt-1.5"
            />
            {reasonMissing && (
              <p id={`${ids}-missing`} role="alert" className="mt-1 text-sm text-error">
                Say why, so other staff can see it later.
              </p>
            )}
            {notice && <Refused className="mt-4">{notice}</Refused>}
            <DialogFooter>
              <Button
                type="button"
                variant="ghost"
                disabled={busy}
                onClick={() => {
                  setNotice(null);
                  setReasonMissing(false);
                  setAsked("choose");
                }}
              >
                Back
              </Button>
              <Button type="submit" disabled={busy} data-testid="package-change-confirm">
                {busy && <Loader2 aria-hidden className="h-4 w-4 animate-spin" />}
                Change package
              </Button>
            </DialogFooter>
          </form>
        ) : (
          <form onSubmit={preview}>
            {notice && <Refused className="mb-4">{notice}</Refused>}
            <Choices
              options={options}
              group={`${ids}-package`}
              chosenId={chosenId}
              busy={busy}
              onChoose={(id) => {
                setChosenId(id);
                setNotice(null);
              }}
            />
            <DialogFooter>
              <Button type="button" variant="ghost" onClick={onClose} disabled={busy}>
                {options.can_pay.length > 0 ? "Cancel" : "Close"}
              </Button>
              {options.can_pay.length > 0 && (
                <Button type="submit" disabled={busy || !chosenId}>
                  {busy && <Loader2 aria-hidden className="h-4 w-4 animate-spin" />}
                  Next
                </Button>
              )}
            </DialogFooter>
          </form>
        )}
      </div>
    </Dialog>
  );
}

function Refused({ className, children }: { className?: string; children: ReactNode }) {
  return (
    <p role="alert" className={cn("rounded-md border border-error/30 bg-error/5 px-3 py-2 text-sm text-error", className)}>
      {children}
    </p>
  );
}

/** What pays now, and the way to change it, or why it can't be. */
function Details({ options, onChange }: { options: PackageOptions; onChange: () => void }) {
  const timezone = useStudioZone();
  const { current, blocked, booking } = options;
  return (
    <>
      {current && (
        <dl className="space-y-2.5">
          {packageFacts(timezone, current).map(([fact, value]) => (
            <div key={fact} className="flex flex-wrap justify-between gap-x-4">
              <dt className="text-muted">{fact}</dt>
              <dd className="font-bold tabular-nums">{value}</dd>
            </div>
          ))}
        </dl>
      )}
      {blocked ? (
        <div className={current ? "mt-5 border-t border-border pt-4" : ""} data-testid="package-blocked">
          <p>{blocked.message}</p>
          {settledOnCustomerPage(blocked) && (
            <a
              href={`/admin/customers/${booking.client.id}`}
              target="_blank"
              rel="noopener noreferrer"
              className="mt-2 inline-flex items-center rounded-sm font-medium text-accent underline underline-offset-[3px] hover:text-accent-deep focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent pointer-coarse:min-h-tap"
            >
              Open {booking.client.name}’s page<span className="sr-only"> in a new tab</span>
            </a>
          )}
        </div>
      ) : (
        <Button type="button" variant="outline" className="mt-5 w-full" onClick={onChange}>
          Change package
        </Button>
      )}
    </>
  );
}

const GROUP_TITLE = "mb-0 w-full border-b border-border pb-1.5 font-bold";

/** The member's other packages: one to choose from those that can pay, and why each of the rest can't. */
function Choices({
  options,
  group,
  chosenId,
  busy,
  onChoose,
}: {
  options: PackageOptions;
  group: string;
  chosenId: string | null;
  busy: boolean;
  onChoose: (id: string) => void;
}) {
  const timezone = useStudioZone();
  const { can_pay, cannot_pay, current, booking } = options;
  const everyOther: ChangePackage[] = [...can_pay, ...cannot_pay, ...(current ? [current] : [])];
  return (
    <>
      {can_pay.length > 0 ? (
        <fieldset disabled={busy} className="min-w-0">
          <legend className={GROUP_TITLE}>Can pay for this class</legend>
          {can_pay.map((p) => (
            <label
              key={p.client_package_id}
              className="flex cursor-pointer items-start gap-3 border-b border-border/70 py-3 last:border-b-0"
            >
              <input
                type="radio"
                name={group}
                value={p.client_package_id}
                checked={chosenId === p.client_package_id}
                onChange={() => onChoose(p.client_package_id)}
                className="mt-0.5 h-[18px] w-[18px] shrink-0 accent-[var(--color-accent)]"
              />
              <PackageLine p={p} detail={optionDetail(timezone, p, everyOther)} />
            </label>
          ))}
        </fieldset>
      ) : (
        <p>
          {cannot_pay.length > 0
            ? `None of ${booking.client.name}’s other packages can pay for this class.`
            : `${booking.client.name} has no other package.`}
        </p>
      )}
      {cannot_pay.length > 0 && (
        <section aria-labelledby={`${group}-cannot`} className="mt-5">
          <h3 id={`${group}-cannot`} className={`${GROUP_TITLE} text-[14px] tracking-normal`}>
            Can’t be used
          </h3>
          <ul>
            {cannot_pay.map((p) => (
              <li key={p.client_package_id} className="flex border-b border-border/70 py-3 pl-[calc(18px+0.75rem)] text-muted last:border-b-0">
                <PackageLine p={p} detail={p.reason_text} />
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}

function PackageLine({ p, detail }: { p: PackageOption; detail: string | null }) {
  return (
    <span className="flex min-w-0 flex-1 items-start justify-between gap-4">
      <span className="min-w-0">
        <span className="block break-words font-semibold">{p.name}</span>
        <span className="block break-words text-sm text-muted">{detail}</span>
      </span>
      <span className="shrink-0 tabular-nums">{leftText(p, p.remaining)}</span>
    </span>
  );
}

/** Both packages, as they are and as they would be. */
function Balances({ plan }: { plan: PackagePlan }) {
  const timezone = useStudioZone();
  const twins = plan.from.name === plan.to.name;
  return (
    <table className="w-full tabular-nums">
      <thead>
        <tr className="border-b border-border">
          <th scope="col" className="pb-2 text-left font-bold">Package</th>
          <th scope="col" className="pb-2 pl-4 text-right font-bold">Now</th>
          <th scope="col" className="pb-2 pl-4 text-right font-bold">After</th>
        </tr>
      </thead>
      <tbody>
        {[plan.from, plan.to].map((p) => (
          <tr key={p.client_package_id} className="border-b border-border/70 align-top last:border-b-0">
            <th scope="row" className="py-2.5 text-left font-normal">
              <span className="break-words">{p.name}</span>
              {twins && <span className="block text-sm text-muted">{boughtText(timezone, p)}</span>}
            </th>
            <td className="whitespace-nowrap py-2.5 pl-4 text-right">{leftText(p, p.remaining)}</td>
            <td className="whitespace-nowrap py-2.5 pl-4 text-right font-bold">{leftText(p, p.remaining_after)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
