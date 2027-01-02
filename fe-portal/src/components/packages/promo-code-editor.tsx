"use client";
/**
 * Create or edit one Promo Code (spec-pre-launch-batch.md §9–§11).
 *
 * A Promo Code crosses products, so its editor is NOT nested inside a package
 * editor the way a Promotion's is — a Promotion belongs to exactly one product
 * and a Promo Code cannot.
 *
 * Once a member has redeemed the code, the code text and the money off stop
 * being editable: changing either would rewrite terms someone has accepted.
 * Label, expiry, cap and product list stay editable for the code's whole life.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { LATEST_DATE } from "@/lib/formatters";
import { useRouter } from "next/navigation";
import {
  Button,
  buttonStyles,
  ContentLoading,
  FieldGrid,
  FormActions,
  FormSection,
  Input,
  Label,
  LoadFailure,
  Notice,
  PageHeader,
  RadioGroup,
  StatusTag,
  TableCard,
} from "@/components/ui";
import { Link } from "@/components/ui/link";
import { useStudioZone } from "@/components/brand/brand-provider";
import { localDay, localDayRange } from "@/lib/local-day";
import { sameValue } from "@/lib/unsaved-changes";
import { useBusy } from "@/lib/use-busy";
import { useUnsavedChanges } from "@/lib/use-unsaved-changes";
import { useWorkspace } from "@/lib/workspace-context";
import { ApiError } from "@/lib/api";

type ProductType = "class_package" | "pt_package" | "workshop";

interface ApiProductRef {
  product_type: ProductType;
  product_id: string;
}

interface ApiScopableProduct extends ApiProductRef {
  name: string;
}

export interface ApiPromoCode {
  id: string;
  code: string;
  label: string;
  kind: "percent" | "amount";
  percent_off: number | null;
  amount_off_sgd: string | null;
  max_redemptions: number | null;
  expires_at: string | null;
  applies_to_all: boolean;
  status: "active" | "archived";
  products: ApiProductRef[];
  redemption_count: number;
  terms_frozen: boolean;
}

const PRODUCT_GROUPS: { type: ProductType; heading: string }[] = [
  { type: "class_package", heading: "Class packages" },
  { type: "pt_package", heading: "Private session packages" },
  { type: "workshop", heading: "Workshops" },
];

const LIST_HREF = "/admin/packages/promo-codes";

function refKey(p: ApiProductRef) {
  return `${p.product_type}:${p.product_id}`;
}

/** `expires_at` is a timestamp; the admin picks a day, and it runs to the end of it on the studio's clock. */
function toDayInput(timezone: string, iso: string | null): string {
  return iso ? localDay(timezone, iso) : "";
}

function fromDayInput(timezone: string, day: string): string | null {
  return day ? localDayRange(timezone, day).end.toISOString() : null;
}

/** A number field's text as the number it means, or null when it is blank. */
function amount(typed: string): number | null {
  return typed.trim() === "" ? null : Number(typed);
}

function apiMessage(err: unknown): string {
  if (err instanceof ApiError) {
    const body = err.body as { error?: string; message?: string } | null;
    return body?.message ?? body?.error ?? `Failed (HTTP ${err.status})`;
  }
  return "Network error";
}

export function PromoCodeEditor({ codeId }: { codeId?: string }) {
  const router = useRouter();
  const { api } = useWorkspace();
  const timezone = useStudioZone();
  const isNew = !codeId;

  const [row, setRow] = useState<ApiPromoCode | null>(null);
  const [catalogue, setCatalogue] = useState<ApiScopableProduct[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [customCode, setCustomCode] = useState("");
  const [label, setLabel] = useState("");
  const [kind, setKind] = useState<"percent" | "amount">("amount");
  const [percentOff, setPercentOff] = useState("");
  const [amountOffSgd, setAmountOffSgd] = useState("");
  const [maxRedemptions, setMaxRedemptions] = useState("");
  const [expiresOn, setExpiresOn] = useState("");
  const [appliesToAll, setAppliesToAll] = useState(true);
  const [selected, setSelected] = useState<Set<string>>(new Set());

  // One change at a time, whichever button it came from.
  const [busy, run] = useBusy();
  // Once a new code is made, until its own page has opened.
  const [added, setAdded] = useState(false);
  const [saved, setSaved] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!api) return;
    setLoading(true);
    setLoadError(null);
    try {
      const products = await api.get<{ products: ApiScopableProduct[] }>(
        "/portal/admin/promo-codes/products",
      );
      setCatalogue(products.products);
      if (codeId) {
        const res = await api.get<ApiPromoCode>(`/portal/admin/promo-codes/${codeId}`);
        setRow(res);
        setCustomCode(res.code);
        setLabel(res.label);
        setKind(res.kind);
        setPercentOff(res.percent_off == null ? "" : String(res.percent_off));
        setAmountOffSgd(res.amount_off_sgd ?? "");
        setMaxRedemptions(res.max_redemptions == null ? "" : String(res.max_redemptions));
        setExpiresOn(toDayInput(timezone, res.expires_at));
        setAppliesToAll(res.applies_to_all);
        setSelected(new Set(res.products.map(refKey)));
      }
    } catch (err) {
      setLoadError(apiMessage(err));
    } finally {
      setLoading(false);
    }
  }, [api, codeId, timezone]);

  useEffect(() => {
    void load();
  }, [load]);

  const frozen = row?.terms_frozen ?? false;

  const productRefs = useMemo(
    () =>
      catalogue
        .filter((p) => selected.has(refKey(p)))
        .map((p) => ({ product_type: p.product_type, product_id: p.product_id })),
    [catalogue, selected],
  );

  // Both sides as a save would send them, so "20" for "20.00", or a product
  // since archived, is not an edit.
  const offered = new Set(catalogue.map(refKey));
  const entered = {
    code: customCode.trim().toUpperCase(),
    label: label.trim(),
    kind,
    off: amount(kind === "percent" ? percentOff : amountOffSgd),
    cap: amount(maxRedemptions),
    expiresOn,
    products: appliesToAll ? "all" : productRefs.map(refKey).sort(),
  };
  const stored: typeof entered = row
    ? {
        code: row.code,
        label: row.label.trim(),
        kind: row.kind,
        off: amount(String((row.kind === "percent" ? row.percent_off : row.amount_off_sgd) ?? "")),
        cap: row.max_redemptions,
        expiresOn: toDayInput(timezone, row.expires_at),
        products: row.applies_to_all
          ? "all"
          : row.products
              .map(refKey)
              .filter((key) => offered.has(key))
              .sort(),
      }
    : { code: "", label: "", kind: "amount", off: null, cap: null, expiresOn: "", products: "all" };
  const dirty = !loading && !loadError && !sameValue(entered, stored);
  const unsaved = useUnsavedChanges(dirty);

  const toggleProduct = (p: ApiScopableProduct) => {
    setSelected((prev) => {
      const next = new Set(prev);
      const key = refKey(p);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const save = async () => {
    if (!api || added) return;
    setSaveError(null);
    setSaved(false);
    try {
      if (isNew) {
        const created = await api.post<ApiPromoCode>("/portal/admin/promo-codes", {
          // Left blank, the backend generates one from the unambiguous alphabet.
          ...(customCode.trim() ? { code: customCode.trim().toUpperCase() } : {}),
          label: label.trim(),
          kind,
          percent_off: kind === "percent" ? Number(percentOff) : null,
          amount_off_sgd: kind === "amount" ? amountOffSgd : null,
          max_redemptions: maxRedemptions ? Number(maxRedemptions) : null,
          expires_at: fromDayInput(timezone, expiresOn),
          applies_to_all: appliesToAll,
          products: appliesToAll ? [] : productRefs,
        });
        setAdded(true);
        unsaved.saved();
        router.push(`${LIST_HREF}/${created.id}/edit`);
        return;
      }
      const res = await api.patch<ApiPromoCode>(`/portal/admin/promo-codes/${codeId}`, {
        label: label.trim(),
        max_redemptions: maxRedemptions ? Number(maxRedemptions) : null,
        expires_at: fromDayInput(timezone, expiresOn),
        applies_to_all: appliesToAll,
        products: appliesToAll ? [] : productRefs,
        // Terms are omitted entirely once someone has redeemed the code — the
        // backend refuses them, and there is nothing to send while they match.
        ...(frozen
          ? {}
          : {
              code: customCode.trim().toUpperCase(),
              kind,
              percent_off: kind === "percent" ? Number(percentOff) : null,
              amount_off_sgd: kind === "amount" ? amountOffSgd : null,
            }),
      });
      setRow(res);
      setSaved(true);
    } catch (err) {
      setSaveError(apiMessage(err));
    }
  };

  // One direction only (§11): to stop a code, archive it. There is no un-archive.
  const archive = async () => {
    if (!api || !row) return;
    setActionError(null);
    try {
      setRow(await api.post<ApiPromoCode>(`/portal/admin/promo-codes/${row.id}/archive`));
    } catch (err) {
      setActionError(apiMessage(err));
    }
  };

  const archived = row?.status === "archived";
  const header = (
    <PageHeader
      title={isNew ? "Add promo code" : (row?.code ?? "Edit promo code")}
      // To the tab it is on.
      back={{ href: archived ? `${LIST_HREF}?view=archived` : LIST_HREF, label: "Promo codes" }}
      tag={archived && <StatusTag status="archived" />}
      actions={
        row &&
        !archived && (
          <Button type="button" variant="secondary" disabled={busy} onClick={() => void run(archive)}>
            Archive promo code
          </Button>
        )
      }
    />
  );

  if (loading) {
    return (
      <div>
        {header}
        <ContentLoading label="Loading the promo code" />
      </div>
    );
  }

  if (loadError || (!isNew && !row)) {
    return (
      <div>
        {header}
        <TableCard>
          <LoadFailure what="the promo code" detail={loadError ?? undefined} onRetry={load} />
        </TableCard>
      </div>
    );
  }

  const valueValid =
    kind === "percent" ? Number(percentOff) >= 1 && Number(percentOff) <= 99 : Number(amountOffSgd) > 0;
  const scopeValid = appliesToAll || productRefs.length > 0;
  const canSubmit =
    label.trim().length > 0 &&
    scopeValid &&
    (frozen || valueValid) &&
    (isNew || frozen || customCode.trim().length >= 3);

  return (
    <div>
      {header}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void run(save);
        }}
        className="space-y-part md:space-y-6"
      >
        {actionError && <Notice tone="red">{actionError}</Notice>}

        {frozen && (
          <Notice tone="amber">
            {row!.redemption_count} member
            {row!.redemption_count === 1 ? " has" : "s have"} already redeemed this code, so the
            code text and the money off are fixed. Archive it if the terms need to change.
          </Notice>
        )}

        <FormSection title="Code">
          <FieldGrid>
            {!frozen && (
              <div className="space-y-1.5">
                <Label htmlFor="pc-code">Code</Label>
                <Input
                  id="pc-code"
                  value={customCode}
                  onChange={(e) => setCustomCode(e.target.value.toUpperCase())}
                  placeholder={isNew ? "Leave blank to generate one" : undefined}
                  maxLength={24}
                  pattern="[A-Za-z0-9-]{3,24}"
                  required={!isNew}
                />
                <p className="text-xs text-muted">3–24 letters, numbers or hyphens.</p>
              </div>
            )}

            <div className="space-y-1.5">
              <Label htmlFor="pc-label">Label</Label>
              <Input
                id="pc-label"
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                maxLength={160}
                placeholder="S$20 off"
                required
              />
              <p className="text-xs text-muted">Shown to members at checkout.</p>
            </div>
          </FieldGrid>
        </FormSection>

        <FormSection title="Discount">
          <fieldset className="max-w-md space-y-3" disabled={frozen}>
            <legend className="sr-only">How much comes off</legend>
            <RadioGroup
              label="How much comes off"
              value={kind}
              onValueChange={setKind}
              disabled={frozen}
              options={[
                { value: "amount", label: "Fixed amount" },
                { value: "percent", label: "Percentage" },
              ]}
              className="grid gap-2 space-y-0 min-[340px]:grid-cols-2"
            />
            {kind === "amount" ? (
              <Input
                aria-label="Amount off in SGD"
                type="number"
                step="0.01"
                min="0.01"
                max="99999.99"
                value={amountOffSgd}
                onChange={(e) => setAmountOffSgd(e.target.value)}
                placeholder="20.00"
              />
            ) : (
              <Input
                aria-label="Percent off"
                type="number"
                step="1"
                min="1"
                max="99"
                value={percentOff}
                onChange={(e) => setPercentOff(e.target.value)}
                placeholder="25"
              />
            )}
            {!frozen && (
              <p className="text-xs text-muted">Can’t be changed once a member has used the code.</p>
            )}
          </fieldset>
        </FormSection>

        <FormSection title="Limits">
          <FieldGrid>
            <div className="space-y-1.5">
              <Label htmlFor="pc-cap">Total cap</Label>
              <Input
                id="pc-cap"
                type="number"
                min="1"
                max="1000000"
                step="1"
                value={maxRedemptions}
                onChange={(e) => setMaxRedemptions(e.target.value)}
                placeholder="Uncapped"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="pc-expires">Expires</Label>
              <Input
                id="pc-expires"
                type="date"
                max={LATEST_DATE}
                value={expiresOn}
                onChange={(e) => setExpiresOn(e.target.value)}
              />
              <p className="text-xs text-muted">Blank means never.</p>
            </div>
          </FieldGrid>
        </FormSection>

        <FormSection title="Applies to">
          <RadioGroup
            label="Applies to"
            value={appliesToAll ? "all" : "some"}
            onValueChange={(v) => setAppliesToAll(v === "all")}
            options={[
              { value: "all", label: "Everything" },
              { value: "some", label: "Selected products" },
            ]}
            className="grid max-w-md gap-2 space-y-0 min-[340px]:grid-cols-2"
          />
          {!appliesToAll && (
            <div className="space-y-4 rounded-lg border border-border p-3 sm:p-4">
              {PRODUCT_GROUPS.map((group) => {
                const items = catalogue.filter((p) => p.product_type === group.type);
                if (items.length === 0) return null;
                return (
                  <div key={group.type} className="space-y-1.5">
                    <h3 className="text-xs font-semibold text-muted">
                      {group.heading}
                    </h3>
                    {items.map((p) => (
                      <label
                        key={refKey(p)}
                        className="flex min-h-10 items-center gap-2 break-words text-sm text-ink sm:min-h-0"
                      >
                        <input
                          type="checkbox"
                          checked={selected.has(refKey(p))}
                          onChange={() => toggleProduct(p)}
                        />
                        {p.name}
                      </label>
                    ))}
                  </div>
                );
              })}
              {!scopeValid && (
                <p className="text-xs text-error">Pick at least one product.</p>
              )}
            </div>
          )}
        </FormSection>

        {saveError && <Notice tone="red">{saveError}</Notice>}

        <FormActions className="items-center">
          {saved && !busy && !dirty && (
            <span role="status" className="mr-2 text-sm text-sage">
              Saved
            </span>
          )}
          {isNew && (
            <Link href={LIST_HREF} className={buttonStyles({ variant: "ghost" })}>
              Cancel
            </Link>
          )}
          <Button type="submit" disabled={busy || added || !canSubmit}>
            {isNew ? "Add promo code" : "Save promo code"}
          </Button>
        </FormActions>
      </form>
      {unsaved.dialog}
    </div>
  );
}
