"use client";
/**
 * Promo codes list — a page of its own alongside the packages, NOT nested
 * inside a package editor. A Promotion nests because it belongs to one product;
 * a Promo Code crosses products and cannot.
 */
import { Link } from "@/components/ui/link";
import { buttonStyles, Cell, ColumnHead, NARROW, PageHeader, PRESSED, RowLink, TableHead, TableRow, WIDE } from "@/components/ui";
import { useStudioZone } from "@/components/brand/brand-provider";
import { StagedList } from "@/components/packages/staged-list";
import { formatSgd, formatDate } from "@/lib/formatters";
import { useList } from "@/lib/use-list";
import type { ApiPromoCode } from "@/components/packages/promo-code-editor";

const COLUMNS =
  "@[640px]:grid-cols-[minmax(0,1fr)_6rem_5rem_5rem_7rem] @[900px]:grid-cols-[minmax(0,1fr)_9rem_7rem_7rem_8rem]";

const moneyOff = (c: ApiPromoCode) =>
  c.kind === "percent" ? `${c.percent_off}%` : formatSgd(Number(c.amount_off_sgd ?? 0));

const used = (c: ApiPromoCode) =>
  c.max_redemptions == null ? String(c.redemption_count) : `${c.redemption_count} of ${c.max_redemptions}`;

const appliesTo = (c: ApiPromoCode) =>
  c.applies_to_all ? "Everything" : `${c.products.length} ${c.products.length === 1 ? "product" : "products"}`;

export default function PromoCodesListPage() {
  const timezone = useStudioZone();
  const list = useList(
    "promo-codes",
    async (api) => (await api.get<{ promo_codes: ApiPromoCode[] }>("/portal/admin/promo-codes")).promo_codes,
    { scope: "promo-codes" },
  );

  return (
    <div>
      <PageHeader
        title="Promo codes"
        actions={
          <Link href="/admin/packages/promo-codes/new" className={buttonStyles()}>
            Add promo code
          </Link>
        }
        overTabs
      />
      <StagedList label="Promo codes" noun="promo codes" list={list}>
        {(codes) => (
          <>
            <TableHead columns={COLUMNS}>
              <ColumnHead>Code</ColumnHead>
              <ColumnHead>Applies to</ColumnHead>
              <ColumnHead end>Money off</ColumnHead>
              <ColumnHead end>Used</ColumnHead>
              <ColumnHead className="pl-4">Expires</ColumnHead>
            </TableHead>
            {codes.map((c) => {
              const expires = c.expires_at ? formatDate(timezone, c.expires_at, "d MMM yyyy") : null;
              return (
                <TableRow key={c.id} columns={COLUMNS} className={PRESSED}>
                  <Cell>
                    <RowLink href={`/admin/packages/promo-codes/${c.id}/edit`}>{c.code}</RowLink>
                    <p className="text-xs text-muted">{c.label}</p>
                    <p className={`${NARROW} text-xs text-muted`}>
                      {appliesTo(c)}, {used(c)} used, {expires ? `expires ${expires}` : "never expires"}
                    </p>
                  </Cell>
                  <Cell className={WIDE}>{appliesTo(c)}</Cell>
                  <Cell end className="whitespace-nowrap font-semibold">
                    {moneyOff(c)}
                    <span className={NARROW}> off</span>
                  </Cell>
                  <Cell end className={WIDE}>
                    {used(c)}
                  </Cell>
                  <Cell className={`${WIDE} pl-4`}>{expires ?? "Never"}</Cell>
                </TableRow>
              );
            })}
          </>
        )}
      </StagedList>
    </div>
  );
}
