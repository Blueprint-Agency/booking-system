"use client";

/**
 * Card or PayNow, at a studio that takes PayNow by its own QR. Renders nothing
 * where it does not: a card is then the only way, and there is no choice to
 * put to the member.
 */
import { CreditCard, QrCode } from "lucide-react";
import { cn } from "@/lib/utils";
import type { PaymentWay, PaymentWays } from "@/lib/online-payments-rule";

export function PaymentWayPicker({
  ways,
  value,
  onChange,
  cardOnly = false,
  className,
}: {
  ways: PaymentWays | null;
  /** The way in force (`payingBy`). */
  value: PaymentWay;
  onChange: (next: PaymentWay) => void;
  /** A part payment is chosen, which only a card can make. */
  cardOnly?: boolean;
  className?: string;
}) {
  if (!ways?.paynow) return null;

  const options = [
    { way: "card" as const, title: "Card", detail: "Pay now with Stripe", icon: CreditCard, shown: ways.card, off: false },
    {
      way: "paynow" as const,
      title: "PayNow",
      detail: cardOnly ? "Full payment only" : "Scan the studio's QR",
      icon: QrCode,
      shown: true,
      off: cardOnly,
    },
  ].filter((o) => o.shown);

  return (
    <fieldset className={className}>
      <legend className="mb-2 text-sm font-medium text-ink">How to pay</legend>
      <div className={cn("grid gap-2", options.length > 1 && "grid-cols-2")}>
        {options.map(({ way, title, detail, icon: Icon, off }) => (
          <label
            key={way}
            className={cn(
              "flex items-start gap-2.5 rounded-xl border px-3.5 py-3 transition-colors focus-within:ring-2 focus-within:ring-accent",
              off ? "cursor-not-allowed opacity-60" : "cursor-pointer",
              value === way ? "border-accent-deep bg-accent/10" : cn("border-ink/10", !off && "hover:border-accent"),
            )}
          >
            <input
              type="radio"
              name="payment-way"
              checked={value === way}
              disabled={off}
              onChange={() => onChange(way)}
              className="mt-0.5 h-4 w-4 border-ink/30 text-accent focus:ring-accent"
            />
            <span className="min-w-0 flex-1">
              <span className="flex items-center gap-1.5 text-sm font-medium text-ink">
                <Icon className="h-4 w-4 shrink-0 text-muted" aria-hidden />
                {title}
              </span>
              <span className="block text-xs text-muted">{detail}</span>
            </span>
          </label>
        ))}
      </div>
      {value === "paynow" && (
        <p className="mt-2 text-xs text-muted">
          The studio checks each PayNow payment itself. Your purchase is added to your account once they confirm it.
        </p>
      )}
    </fieldset>
  );
}
