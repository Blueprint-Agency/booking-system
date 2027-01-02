"use client";
import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { StudioLogoField } from "@/components/brand/studio-logo-field";
import {
  Button,
  ContentLoading,
  FieldGrid,
  FormActions,
  FormSection,
  Input,
  Label,
  LoadFailure,
  PageHeader,
  TableCard,
  Textarea,
} from "@/components/ui";
import { ApiError } from "@/lib/api";
import { useBusy } from "@/lib/use-busy";
import { useUnsavedChanges } from "@/lib/use-unsaved-changes";
import { useWorkspace } from "@/lib/workspace-context";
import {
  RECEIPT_DETAIL_LIMITS,
  businessNameProblem,
  displayNameProblem,
  emptyReceiptDetailsDraft,
  getReceiptDetails,
  receiptDetailsDraft,
  receiptDetailsPayload,
  receiptNumberPreview,
  receiptPrefixProblem,
  saveReceiptDetails,
  type ReceiptDetailsDraft,
} from "@/lib/receipt-details";

/**
 * Business details: what the studio's business documents say
 * about it. The Business name it trades under, the registration number,
 * address and footer note its Receipts print, and the Receipt number prefix,
 * with a live preview of the number the next Receipt will take. Studio admins
 * only; the backend refuses instructors.
 */
export default function BusinessDetailsPage() {
  const { api } = useWorkspace();
  const [saved, setSaved] = useState<ReceiptDetailsDraft>(emptyReceiptDetailsDraft);
  const [draft, setDraft] = useState<ReceiptDetailsDraft>(emptyReceiptDetailsDraft);
  const [nextSequence, setNextSequence] = useState(1);
  const [error, setError] = useState<string | null>(null);
  const [saving, run] = useBusy();
  // Bumped by Retry; loading until the attempt asked for has an answer.
  const [attempt, setAttempt] = useState(0);
  const [answered, setAnswered] = useState<number | null>(null);
  const loading = answered !== attempt;

  const show = useCallback((view: Awaited<ReturnType<typeof getReceiptDetails>>) => {
    const next = receiptDetailsDraft(view.business_details);
    setSaved(next);
    setDraft(next);
    setNextSequence(view.next_sequence);
  }, []);

  useEffect(() => {
    if (!api) return;
    let cancelled = false;
    getReceiptDetails(api).then(
      (view) => {
        if (cancelled) return;
        show(view);
        setError(null);
        setAnswered(attempt);
      },
      (err) => {
        if (cancelled) return;
        setError(err instanceof ApiError ? `HTTP ${err.status}` : "Network error");
        setAnswered(attempt);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [api, show, attempt]);

  const prefixError = receiptPrefixProblem(draft.prefix);
  const nameError = businessNameProblem(draft.business_name);
  const displayError = displayNameProblem(draft.display_name);
  const dirty = (Object.keys(draft) as Array<keyof ReceiptDetailsDraft>).some(
    (key) => draft[key] !== saved[key],
  );
  const unsaved = useUnsavedChanges(dirty);

  async function save() {
    if (!api || prefixError || nameError || displayError || !dirty) return;
    try {
      show(await saveReceiptDetails(api, receiptDetailsPayload(draft)));
      toast.success("Business details saved. Receipts issued from now on carry them.");
    } catch (err) {
      // A refused save carries its own sentence ({ error, message }).
      toast.error(
        err instanceof ApiError
          ? ((err.body as { message?: string } | null)?.message ?? `Save failed (HTTP ${err.status}).`)
          : "Save failed.",
      );
    }
  }

  if (loading || error) {
    return (
      <div>
        <PageHeader title="Business details" />
        {loading ? (
          <ContentLoading label="Loading the business details" />
        ) : (
          <TableCard>
            <LoadFailure what="the business details" onRetry={() => setAttempt((n) => n + 1)} />
          </TableCard>
        )}
      </div>
    );
  }

  const field = (key: keyof ReceiptDetailsDraft) => ({
    value: draft[key],
    onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
      setDraft({ ...draft, [key]: e.target.value }),
  });

  return (
    <div>
      {unsaved.dialog}
      <PageHeader title="Business details" />

      <StudioLogoField />

      <form
        onSubmit={(e) => {
          e.preventDefault();
          void run(save);
        }}
        className="mt-part space-y-part md:mt-6 md:space-y-6"
      >
        <FormSection title="Your business">
          <FieldGrid>
            <div className="space-y-1.5">
              <Label htmlFor="business-name">Business name</Label>
              <Input
                id="business-name"
                {...field("business_name")}
                maxLength={RECEIPT_DETAIL_LIMITS.business_name}
                required
                aria-invalid={Boolean(nameError)}
                aria-describedby="business-name-help"
              />
              <p id="business-name-help" className="text-xs text-muted">
                {nameError ? (
                  <span className="text-error">{nameError}</span>
                ) : (
                  "On receipts"
                )}
              </p>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="display-name">Display name</Label>
              <Input
                id="display-name"
                {...field("display_name")}
                maxLength={RECEIPT_DETAIL_LIMITS.display_name}
                required
                aria-invalid={Boolean(displayError)}
                aria-describedby="display-name-help"
              />
              <p id="display-name-help" className="text-xs text-muted">
                {displayError ? (
                  <span className="text-error">{displayError}</span>
                ) : (
                  "In your apps and emails"
                )}
              </p>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="receipt-registration">Registration number</Label>
              <Input
                id="receipt-registration"
                {...field("registration_number")}
                maxLength={RECEIPT_DETAIL_LIMITS.registration_number}
              />
            </div>
            <div className="col-span-full space-y-1.5">
              <Label htmlFor="receipt-address">Address</Label>
              <Textarea
                id="receipt-address"
                {...field("address")}
                rows={3}
                maxLength={RECEIPT_DETAIL_LIMITS.address}
              />
            </div>
            <div className="col-span-full space-y-1.5">
              <Label htmlFor="receipt-footer">Receipt footer</Label>
              <Textarea
                id="receipt-footer"
                {...field("footer")}
                rows={3}
                maxLength={RECEIPT_DETAIL_LIMITS.footer}
              />
            </div>
          </FieldGrid>
        </FormSection>

        <FormSection title="Receipt number">
          <FieldGrid>
            <div className="space-y-1.5">
              <Label htmlFor="receipt-prefix">Prefix</Label>
              <Input
                id="receipt-prefix"
                {...field("prefix")}
                maxLength={10}
                aria-invalid={Boolean(prefixError)}
                aria-describedby="receipt-prefix-help"
              />
              <p id="receipt-prefix-help" className="text-xs text-muted">
                {prefixError ? <span className="text-error">{prefixError}</span> : "Letters and digits, up to 10."}
              </p>
            </div>
            <div className="space-y-1.5">
              <span className="block text-sm font-medium text-ink">Next receipt</span>
              <p className="text-base font-semibold tabular-nums text-ink" aria-live="polite">
                {receiptNumberPreview(draft.prefix, nextSequence)}
              </p>
            </div>
          </FieldGrid>
        </FormSection>

        <FormActions>
          <Button type="button" variant="ghost" disabled={!dirty || saving} onClick={() => setDraft(saved)}>
            Reset
          </Button>
          <Button type="submit" disabled={!dirty || saving || Boolean(prefixError) || Boolean(nameError) || Boolean(displayError)}>
            {saving ? "Saving…" : "Save details"}
          </Button>
        </FormActions>
      </form>
    </div>
  );
}
