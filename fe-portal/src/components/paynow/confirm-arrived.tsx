"use client";
import { useEffect, useState, type ReactNode } from "react";
import { Loader2 } from "lucide-react";
import { Button, type ButtonProps } from "@/components/ui";
import { formatSgd } from "@/lib/formatters";
import type { PaynowPayment } from "@/lib/paynow";
import { useBusy } from "@/lib/use-busy";

/**
 * Yes comes up where Confirm was, so it waits this long: the second half of a
 * double press must not answer the question.
 */
const SETTLE_MS = 400;

/**
 * Confirm that a payment's money arrived, asked twice in the row itself:
 * confirming gives the customer what they bought and issues its receipt.
 */
export function ConfirmArrived({
  payment,
  label,
  variant,
  className,
  asking,
  onAsking,
  onConfirm,
  children,
}: {
  payment: PaynowPayment;
  /** The first press: "Confirm", or "It arrived" on one already decided. */
  label: string;
  variant?: ButtonProps["variant"];
  className?: string;
  asking: boolean;
  onAsking: (asking: boolean) => void;
  onConfirm: () => Promise<void>;
  /** What else can be decided, before the first press and out of the way after it. */
  children?: ReactNode;
}) {
  const [settled, setSettled] = useState(false);
  // Asked at least once: then the first button takes the focus back from Cancel.
  const [asked, setAsked] = useState(false);
  const [busy, run] = useBusy();
  useEffect(() => {
    if (!asking) return;
    const t = setTimeout(() => setSettled(true), SETTLE_MS);
    return () => clearTimeout(t);
  }, [asking]);

  const amount = formatSgd(Number(payment.amount_sgd), { cents: true });
  const who = `${payment.client_name}, ${payment.item_name}`;

  if (!asking) {
    return (
      <>
        {children}
        <Button
          key="ask"
          size="sm"
          variant={variant}
          className={className}
          autoFocus={asked}
          aria-label={`${label}: ${amount} from ${who}`}
          onClick={() => {
            setSettled(false);
            setAsked(true);
            onAsking(true);
          }}
        >
          {label}
        </Button>
      </>
    );
  }
  return (
    <>
      <Button key="cancel" size="sm" variant="secondary" autoFocus disabled={busy} onClick={() => onAsking(false)}>
        Cancel
      </Button>
      <Button
        key="yes"
        size="sm"
        disabled={busy || !settled}
        aria-label={`Yes, ${amount} arrived from ${who}`}
        // Wraps where the row is narrower than it.
        className="h-auto min-h-11 min-w-0 shrink whitespace-normal py-1 md:h-auto md:min-h-8"
        onClick={() =>
          void run(async () => {
            await onConfirm();
            onAsking(false);
          })
        }
      >
        {busy && <Loader2 className="h-4 w-4 animate-spin" />}
        Yes, {amount} arrived
      </Button>
    </>
  );
}
