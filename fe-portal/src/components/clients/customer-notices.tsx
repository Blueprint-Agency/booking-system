"use client";
import { useStudioZone } from "@/components/brand/brand-provider";
import { banEnd } from "@/components/clients/booking-ban-dialog";
import { useCustomerEdits } from "@/components/clients/use-customer-edits";
import { Button, Notice } from "@/components/ui";
import { isWantedPurchase } from "@/lib/attention";
import type { Opened } from "@/lib/customer-page";
import type { ApiProfile } from "@/lib/customer-profile";
import { formatRelative, formatSgd } from "@/lib/formatters";
import { useBusy } from "@/lib/use-busy";
import { cn } from "@/lib/utils";

const money = (sgd: string) => formatSgd(Number(sgd), { cents: true });

/** What needs dealing with, over every tab: each says what it is and has one button. */
export function CustomerNotices({
  profile,
  canEdit,
  stale,
  reload,
  onOpen,
  wanted,
}: {
  profile: ApiProfile;
  canEdit: boolean;
  /** It may already have been decided: the page could not be read again since. */
  stale: boolean;
  reload: () => Promise<void>;
  onOpen: (o: Opened) => void;
  /** The purchase a bell link named. */
  wanted: string | null;
}) {
  const timezone = useStudioZone();
  const { api, path, edit } = useCustomerEdits({ clientId: profile.id, reload, onDone: () => {} });
  const [restoring, restore] = useBusy();
  const [lifting, lift] = useBusy();
  const blocked = Boolean(profile.deleted_at);
  // Paid by PayNow, they say: nothing is granted until an admin confirms it.
  const paynow = canEdit ? (profile.paynow_pending ?? []) : [];
  const ban = blocked ? null : profile.booking_ban;
  if (!blocked && !ban && paynow.length === 0 && profile.open_purchases.length === 0) return null;

  return (
    <div className="divide-y divide-warning/30 overflow-hidden rounded-lg bg-warning/15 [&>*]:rounded-none [&>*]:bg-transparent">
      {profile.deleted_at && (
        <Notice
          tone="amber"
          action={
            canEdit && (
              <Button
                size="sm"
                variant="secondary"
                disabled={restoring}
                onClick={() => void restore(() => edit(() => api.post(`${path}/restore`, {}), "Customer unblocked."))}
              >
                {restoring ? "Unblocking…" : "Unblock customer"}
              </Button>
            )
          }
        >
          Blocked {formatRelative(profile.deleted_at)}. This customer cannot sign in.
        </Notice>
      )}

      {ban && (
        <Notice
          tone="amber"
          action={
            canEdit && (
              <Button
                size="sm"
                variant="secondary"
                disabled={lifting}
                onClick={() => void lift(() => edit(() => api.del(`${path}/booking-ban`), "Booking ban lifted."))}
              >
                {lifting ? "Lifting…" : "Lift ban"}
              </Button>
            )
          }
        >
          Banned from booking until {banEnd(timezone, ban.until)}.{ban.reason && ` Reason: ${ban.reason}`}
        </Notice>
      )}

      {paynow.map((p) => (
        <Notice
          key={p.id}
          tone="amber"
          action={
            <Button
              size="sm"
              variant="secondary"
              className="min-w-20"
              disabled={stale}
              aria-haspopup="dialog"
              aria-label={`Review the PayNow payment for ${p.item_name}`}
              onClick={() => onOpen({ kind: "paynow", id: p.id })}
            >
              Review
            </Button>
          }
        >
          <span className="font-semibold">PayNow to confirm.</span> {p.item_name}, {money(p.amount_sgd)}
        </Notice>
      ))}

      {/* Money held against nothing granted: said before anyone checks them in against it. */}
      {profile.open_purchases.map((p) => (
        <Notice
          key={p.id}
          id={`purchase-${p.id}`}
          tone="amber"
          className={cn(isWantedPurchase(p.id, wanted) && "ring-2 ring-inset ring-accent")}
          action={
            <Button
              size="sm"
              variant="secondary"
              className="min-w-20"
              aria-haspopup="dialog"
              aria-label={`View the part payment for ${p.item_name}`}
              onClick={() => onOpen({ kind: "part_paid", id: p.id })}
            >
              View
            </Button>
          }
        >
          <span className="font-semibold">Part-paid.</span> {p.item_name}, {money(p.outstanding_sgd)} still to pay. Nothing to use yet.
        </Notice>
      ))}
    </div>
  );
}
