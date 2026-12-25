"use client";
import { useEffect, useRef, useState } from "react";
import { ImageUp, Loader2, QrCode, Save } from "lucide-react";
import { toast } from "sonner";
import { Badge, Button, Input, Label, LoadFailure, PageHeader, Textarea } from "@/components/ui";
import {
  checkoutSummary,
  getPaynowSettings,
  messagePreview,
  savePaynowSettings,
  uploadPaynowQr,
  type PaynowSettings,
} from "@/lib/paynow";
import { refusalMessage } from "@/lib/refusal-message";
import { useRead } from "@/lib/use-read";
import { useUnsavedChanges } from "@/lib/use-unsaved-changes";
import { useWorkspace } from "@/lib/workspace-context";

type Draft = { number: string; message: string };
const draftOf = (s: PaynowSettings): Draft => ({ number: s.whatsapp_number ?? "", message: s.whatsapp_message });

/**
 * PayNow at checkout: whether customers may choose it, the QR they pay, and the
 * WhatsApp chat they open once they have. All of it the studio's own; nothing
 * is set until an admin sets it here. Admins only.
 */
export default function PaynowSettingsPage() {
  const { api } = useWorkspace();
  const { read, retry } = useRead("paynow-settings", getPaynowSettings, { scope: "paynow-settings" });
  const [settings, setSettings] = useState<PaynowSettings | null>(null);
  const [draft, setDraft] = useState<Draft>({ number: "", message: "" });
  const [busy, setBusy] = useState<"switch" | "qr" | "save" | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (read.status !== "loaded") return;
    setSettings(read.data);
    setDraft(draftOf(read.data));
  }, [read]);

  const saved = settings && draftOf(settings);
  const dirty = saved !== null && (draft.number !== saved.number || draft.message !== saved.message);
  const unsaved = useUnsavedChanges(dirty);

  if (read.status === "failed") {
    return (
      <LoadFailure
        what="the PayNow settings"
        onRetry={retry}
        className="mx-auto max-w-3xl rounded-xl border border-border bg-card"
      />
    );
  }
  if (!settings || !saved) {
    return (
      <div className="flex h-64 items-center justify-center gap-2 text-sm text-muted">
        <Loader2 className="h-4 w-4 animate-spin" /> Loading PayNow settings…
      </div>
    );
  }

  async function save(what: "switch" | "save", enabled: boolean, done: string) {
    if (!api || busy) return;
    setBusy(what);
    try {
      const next = await savePaynowSettings(api, {
        enabled,
        whatsapp_number: draft.number.trim() || null,
        whatsapp_message: draft.message.trim() || null,
      });
      setSettings(next);
      setDraft(draftOf(next));
      toast.success(done);
    } catch (err) {
      toast.error(refusalMessage(err, "The settings weren’t saved. Try again."));
    } finally {
      setBusy(null);
    }
  }

  async function upload(file: File) {
    if (!api || busy) return;
    setBusy("qr");
    try {
      const next = await uploadPaynowQr(api, file);
      // Only the QR changed: what is typed below is kept.
      setSettings((was) => (was ? { ...was, qr_url: next.qr_url } : next));
      toast.success("QR saved. Customers see it from now on.");
    } catch (err) {
      toast.error(refusalMessage(err, "The QR didn’t upload. Try again."));
    } finally {
      setBusy(null);
      if (fileInput.current) fileInput.current.value = "";
    }
  }

  return (
    <div className="mx-auto max-w-3xl">
      {unsaved.dialog}
      <PageHeader
        title="PayNow settings"
        description="Let customers pay your own PayNow QR at checkout, with no Stripe fee. You confirm each payment before they get what they bought."
      />

      <div className="space-y-6">
        <section className="flex items-start justify-between gap-4 rounded-xl border border-border bg-card p-4 shadow-soft sm:p-6">
          <div className="min-w-0">
            <h2 className="text-base font-semibold text-ink">Offer PayNow at checkout</h2>
            <p className="mt-0.5 text-sm text-muted">{checkoutSummary(settings)}</p>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={settings.enabled}
            aria-label="Offer PayNow at checkout"
            disabled={busy !== null}
            onClick={() =>
              save("switch", !settings.enabled, settings.enabled ? "PayNow turned off." : "PayNow turned on.")
            }
            className={`relative mt-0.5 inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors before:absolute before:-inset-2 before:content-[''] disabled:opacity-50 ${
              settings.enabled ? "bg-accent" : "bg-border"
            }`}
          >
            <span
              className={`inline-block h-5 w-5 rounded-full bg-white shadow transition-transform ${
                settings.enabled ? "translate-x-5" : "translate-x-0.5"
              }`}
            />
          </button>
        </section>

        <section className="flex items-start justify-between gap-4 rounded-xl border border-border bg-card p-4 shadow-soft sm:p-6">
          <div className="min-w-0">
            <h2 className="text-base font-semibold text-ink">Card payments</h2>
            <p className="mt-0.5 text-sm text-muted">
              {settings.card_payments
                ? "Taken through your Stripe account."
                : "Contact ReserveToday to connect your Stripe account. You can sell by PayNow without it."}
            </p>
          </div>
          <Badge tone={settings.card_payments ? "sage" : "neutral"} className="mt-0.5 shrink-0">
            {settings.card_payments ? "Connected" : "Not set up"}
          </Badge>
        </section>

        <section className="rounded-xl border border-border bg-card p-4 shadow-soft sm:p-6">
          <h2 className="text-base font-semibold text-ink">Your PayNow QR</h2>
          <p className="mt-0.5 text-sm text-muted">
            A picture of the PayNow QR from your bank’s app. Pay it S$1 yourself first: every customer’s money goes to
            the account behind it.
          </p>
          <div className="mt-4 flex flex-wrap items-center gap-4">
            <div className="grid h-40 w-40 shrink-0 place-items-center overflow-hidden rounded-lg border border-border bg-white">
              {settings.qr_url ? (
                // eslint-disable-next-line @next/next/no-img-element -- the studio's own upload, any size
                <img src={settings.qr_url} alt="Your PayNow QR code" className="h-full w-full object-contain p-3" />
              ) : (
                <QrCode className="h-10 w-10 text-muted" aria-hidden />
              )}
            </div>
            <div className="space-y-2">
              <input
                ref={fileInput}
                id="paynow-qr"
                type="file"
                accept="image/png,image/jpeg,image/webp"
                className="sr-only"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) void upload(file);
                }}
              />
              <Button type="button" variant="secondary" disabled={busy !== null} onClick={() => fileInput.current?.click()}>
                {busy === "qr" ? <Loader2 className="h-4 w-4 animate-spin" /> : <ImageUp className="h-4 w-4" />}
                {settings.qr_url ? "Replace QR" : "Upload QR"}
              </Button>
              <p className="text-xs text-muted">JPG, PNG or WebP, up to 5MB.</p>
            </div>
          </div>
        </section>

        <form
          className="rounded-xl border border-border bg-card p-4 shadow-soft sm:p-6"
          onSubmit={(e) => {
            e.preventDefault();
            void save("save", settings.enabled, "PayNow settings saved.");
          }}
        >
          <h2 className="text-base font-semibold text-ink">WhatsApp</h2>
          <p className="mt-0.5 text-sm text-muted">
            After paying, customers get a button that opens a chat with you, with this message ready to send.
          </p>
          <div className="mt-4 space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="paynow-number">WhatsApp number</Label>
              <Input
                id="paynow-number"
                type="tel"
                inputMode="tel"
                value={draft.number}
                maxLength={40}
                placeholder="+65 8000 0000"
                aria-describedby="paynow-number-help"
                onChange={(e) => setDraft({ ...draft, number: e.target.value })}
              />
              <p id="paynow-number-help" className="text-xs text-muted">
                Include the country code.
              </p>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="paynow-message">Message</Label>
              <Textarea
                id="paynow-message"
                rows={3}
                maxLength={500}
                value={draft.message}
                aria-describedby="paynow-message-help"
                onChange={(e) => setDraft({ ...draft, message: e.target.value })}
              />
              <p id="paynow-message-help" className="text-xs text-muted">
                <code>{"{package}"}</code>, <code>{"{price}"}</code> and <code>{"{name}"}</code> are filled in for each
                customer. Leave it blank to go back to our wording.
              </p>
            </div>
            {draft.message.trim() && (
              <div className="rounded-lg bg-paper px-3 py-2 text-sm text-ink">
                <p className="mb-0.5 text-xs font-medium text-muted">Example</p>
                <p className="whitespace-pre-wrap break-words">{messagePreview(draft.message)}</p>
              </div>
            )}
          </div>
          <div className="mt-6 flex justify-end gap-2">
            <Button type="button" variant="ghost" disabled={!dirty || busy !== null} onClick={() => setDraft(saved)}>
              Reset
            </Button>
            <Button type="submit" disabled={!dirty || busy !== null}>
              {busy === "save" ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />} Save
            </Button>
          </div>
        </form>
      </div>
    </div>
  );
}
