"use client";
import { useState } from "react";
import { Button, Dialog, DialogFooter, Label, Notice } from "@/components/ui";
import { useBusy } from "@/lib/use-busy";
import {
  isGiftRefund,
  refundEffects,
  refundIntro,
  splitPaymentLines,
  type RefundFacts,
} from "@/lib/refund-copy";

/**
 * Refund one purchase (§14). A Refund is always the **full amount**, so there is
 * deliberately no amount field here or anywhere else in the portal — the amount
 * is stated, not asked for.
 *
 * `facts` is what the backend says the Refund will do: the amount going back,
 * whether the Cross-Location Add-On goes with it, how many bookings it cancels
 * and which Promo Code it frees. The dialog lists every one of them
 * before the admin commits, because each is something a member will ring about.
 *
 * `notice` is the backend's sentence — "3 classes used (attended or no-show)
 * since 12 Jun 2026" — and it is a **notice, not a gate**: the studio's rule is
 * that a used plan is not refunded, and it is enforced by showing it. The admin
 * may proceed. A null notice simply means nothing to show.
 */
export function RefundDialog({
  packageName,
  facts,
  notice,
  paymentCount = 1,
  byHand = false,
  onConfirm,
  onClose,
}: {
  packageName: string;
  /** What is being refunded and what the Refund undoes.
   *
   *  `unfinished` is a Purchase the member part-paid and never came back to.
   *  Nothing was ever issued on it, so the copy must not promise to
   *  cancel a package or a place — there is none, and an admin who reads that
   *  will go looking for what was taken away. */
  facts: RefundFacts;
  notice: string | null;
  /**
   * How many payments this purchase holds. One is the ordinary case and
   * says nothing extra. More than one means several refunds will appear on the
   * statement from one press of this button, and the admin is told before they
   * press it rather than by a bookkeeper a week later.
   */
  paymentCount?: number;
  /** The studio took the money itself: the admin gives it back themselves, and is told so first. */
  byHand?: boolean;
  onConfirm: (reason: string) => Promise<void>;
  onClose: () => void;
}) {
  const isUnfinished = facts.kind === "unfinished";
  const gift = isGiftRefund(facts);
  const effects = refundEffects(facts);
  const [splitHead, splitDetail] = splitPaymentLines(paymentCount);
  const [reason, setReason] = useState("");
  const [busy, run] = useBusy();
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={gift ? `Take back ${packageName}?` : `Refund ${packageName}?`}
      description={refundIntro(byHand, gift)}
      busy={busy}
    >
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (reason.trim()) void run(() => onConfirm(reason.trim()));
        }}
      >
        <ul className="list-disc space-y-1 pl-5 text-sm text-ink">
          {effects.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
        {paymentCount > 1 && (
          <Notice tone="amber">
            <p className="font-medium">{splitHead}</p>
            <p className="text-xs">{splitDetail}</p>
          </Notice>
        )}
        {notice && (
          <Notice tone="amber">
            <p className="font-medium">{notice}</p>
            <p className="text-xs">
              The studio does not normally {gift ? "take back" : "refund"} a{" "}
              {facts.kind === "workshop" ? "workshop" : "package"} once a class on it has been
              used. You can still do it: say why below.
            </p>
          </Notice>
        )}
        <div className="space-y-1.5">
          <Label htmlFor="refund-reason">Reason (required)</Label>
          <textarea
            id="refund-reason"
            rows={3}
            maxLength={2000}
            required
            autoFocus
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            className="w-full rounded-md border border-border bg-card px-3 py-2 text-sm"
          />
        </div>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button
            type="submit"
            variant="danger"
            disabled={!reason.trim() || busy}
          >
            {isUnfinished ? "Refund and close" : gift ? "Take back gift" : `Refund S$${facts.amountSgd}`}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}
