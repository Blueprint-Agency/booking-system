"use client";
import { LoadFailure } from "@/components/ui/load-failure";
/**
 * Promo Codes list — a page of its own alongside the packages, NOT nested
 * inside a package editor. A Promotion nests because it belongs to one product;
 * a Promo Code crosses products and cannot.
 */
import { Link } from "@/components/ui/link";
import { useCallback, useEffect, useState } from "react";
import { Plus, Loader2 } from "lucide-react";
import {
  Badge,
  Button,
  EmptyState,
  LIST_ROW,
  ListHeader,
  PageHeader,
  Pagination,
  usePaged,
} from "@/components/ui";
import { useStudioZone } from "@/components/brand/brand-provider";
import { useWorkspace } from "@/lib/workspace-context";
import { ApiError } from "@/lib/api";
import { formatSgd, formatDate } from "@/lib/formatters";
import type { ApiPromoCode } from "@/components/packages/promo-code-editor";

const NEW_HREF = "/admin/packages/promo-codes/new";

const COLUMNS = "lg:grid-cols-[minmax(0,1fr)_minmax(0,2fr)_8rem_9rem_6rem]";

function moneyOff(c: ApiPromoCode) {
  if (c.kind === "percent") return `${c.percent_off}% off`;
  return `${formatSgd(Number(c.amount_off_sgd ?? 0))} off`;
}

function claimed(c: ApiPromoCode) {
  if (c.max_redemptions == null) return `${c.redemption_count} redeemed`;
  return `${c.redemption_count} of ${c.max_redemptions} claimed`;
}

export default function PromoCodesListPage() {
  const { api } = useWorkspace();
  const timezone = useStudioZone();
  const [codes, setCodes] = useState<ApiPromoCode[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!api) return;
    setLoading(true);
    setError(null);
    try {
      const res = await api.get<{ promo_codes: ApiPromoCode[] }>("/portal/admin/promo-codes");
      setCodes(res.promo_codes);
    } catch (err) {
      setError(err instanceof ApiError ? `HTTP ${err.status}` : "Network error");
    } finally {
      setLoading(false);
    }
  }, [api]);

  useEffect(() => {
    void load();
  }, [load]);

  const { visible, pagination } = usePaged(codes);

  return (
    <div>
      <PageHeader
        title="Promo Codes"
        actions={
          <Link href={NEW_HREF}>
            <Button>
              <Plus className="h-4 w-4" /> New Promo Code
            </Button>
          </Link>
        }
      />

      {loading ? (
        <div className="flex h-32 items-center justify-center gap-2 text-sm text-muted">
          <Loader2 className="h-4 w-4 animate-spin" /> Loading…
        </div>
      ) : error ? (
        <LoadFailure what="the promo codes" onRetry={load} className="rounded-xl border border-border bg-card" />
      ) : codes.length === 0 ? (
        <EmptyState
          title="No Promo Codes yet"
          description="Create one to run a campaign. Nothing is published until you hand the code out."
          cta={{ href: NEW_HREF, label: "New Promo Code" }}
        />
      ) : (
        <div className="overflow-hidden rounded-xl border border-border bg-card shadow-soft">
          <ListHeader columns={COLUMNS} labels={["Code", "Details", "Money off", "Used", "Status"]} />
          <ul className="divide-y divide-border">
            {visible.map((c) => (
              <li key={c.id}>
                <Link
                  href={`/admin/packages/promo-codes/${c.id}/edit`}
                  className={`flex items-center justify-between gap-4 px-4 py-3 hover:bg-paper ${LIST_ROW} ${COLUMNS}`}
                >
                  <div className="min-w-0 flex-1 lg:contents">
                    <div className="break-words font-medium text-ink">{c.code}</div>
                    <div className="mt-1 break-words text-xs text-muted lg:mt-0">
                      {c.label} · {c.applies_to_all ? "Everything" : `${c.products.length} product${c.products.length === 1 ? "" : "s"}`}
                      {c.expires_at ? ` · Expires ${formatDate(timezone, c.expires_at)}` : " · Never expires"}
                    </div>
                    {/* The columns hidden on a narrow screen, folded under the
                        code rather than dropped. */}
                    <div className="mt-0.5 text-xs text-ink sm:hidden">
                      {moneyOff(c)} <span className="text-muted">· {claimed(c)}</span>
                    </div>
                    <div className="mt-0.5 hidden text-xs text-muted sm:block md:hidden">
                      {claimed(c)}
                    </div>
                  </div>
                  <div className="hidden min-w-[110px] text-right text-sm text-ink sm:block lg:text-left">
                    {moneyOff(c)}
                  </div>
                  <div className="hidden min-w-[140px] text-right text-xs text-muted md:block lg:text-left">
                    {claimed(c)}
                  </div>
                  <div className="shrink-0 text-right sm:min-w-[80px] lg:text-left">
                    {c.status === "archived" ? (
                      <Badge tone="neutral">Archived</Badge>
                    ) : (
                      <Badge tone="sage">Active</Badge>
                    )}
                  </div>
                </Link>
              </li>
            ))}
          </ul>
          <Pagination {...pagination} noun="promo codes" />
        </div>
      )}
    </div>
  );
}
