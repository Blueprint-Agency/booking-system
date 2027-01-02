"use client";
import { useStudioZone } from "@/components/brand/brand-provider";
import { DangerAction, DetailFooter } from "@/components/clients/detail-footer";
import { StatusText } from "@/components/clients/status-text";
import { soldByRow } from "@/components/sales/processed-by";
import { Dialog, FactRows, Notice } from "@/components/ui";
import { workshopKind, workshopStates, type ApiWorkshopPurchase } from "@/lib/customer-profile";
import { formatDate, formatSgd } from "@/lib/formatters";
import { refundActionLabel } from "@/lib/refund-copy";

const money = (sgd: string) => formatSgd(Number(sgd), { cents: true });

/** One workshop place they paid for, or were given. */
export function WorkshopDialog({
  place: w,
  onRefund,
  onSoldByChanged,
  onClose,
}: {
  place: ApiWorkshopPurchase;
  /** Left out for a read-only viewer. */
  onRefund?: () => void;
  onSoldByChanged?: () => void;
  onClose: () => void;
}) {
  const timezone = useStudioZone();
  const states = workshopStates(w);
  const off = Number(w.list_price_sgd) - Number(w.amount_paid_sgd);
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()} title={w.workshop_name}>
      <FactRows
        rows={[
          states.length > 0 && {
            label: "Status",
            value: (
              <span className="flex flex-wrap gap-2">
                {states.map((s) => (
                  <StatusText key={s} status={s} />
                ))}
              </span>
            ),
          },
          w.tier_name && { label: "Ticket", value: w.tier_name },
          workshopKind(w) && { label: "Type", value: workshopKind(w) },
          { label: "Bought", value: formatDate(timezone, w.purchased_at, "d MMM yyyy") },
          {
            label: "Paid",
            value: money(w.amount_paid_sgd),
            note: off !== 0 && [`List ${money(w.list_price_sgd)}`, !w.gift && off > 0 && `${formatSgd(off, { cents: true })} off`].filter(Boolean).join(", "),
          },
          soldByRow(w.processed_by, w.workshop_name, onSoldByChanged),
        ]}
      />
      {/* A notice and never a gate, as on the package's refund (§14). */}
      {w.refundable && w.refund_notice && (
        <Notice tone="amber" className="mt-3">
          {w.refund_notice}
        </Notice>
      )}
      <DetailFooter
        onClose={onClose}
        danger={
          onRefund &&
          w.refundable &&
          w.refund_progress !== "processing" && <DangerAction onClick={onRefund}>{refundActionLabel(w)}</DangerAction>
        }
      />
    </Dialog>
  );
}
