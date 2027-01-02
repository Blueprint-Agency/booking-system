"use client";
import { useId } from "react";
import { Label, RadioGroup } from "@/components/ui";
import { cn } from "@/lib/utils";

/** How staff say a sale was paid. PayNow comes with one line to read before the sale is added. */
export function PaymentMethodField<V extends string>({
  label = "Payment method",
  value,
  onChange,
  options,
  className,
}: {
  label?: string;
  value: V | null;
  onChange: (method: V) => void;
  options: { value: V; label: string }[];
  className?: string;
}) {
  const hint = useId();
  return (
    <div className="space-y-1.5">
      <Label>{label}</Label>
      <RadioGroup
        label="Payment method"
        describedBy={hint}
        value={value}
        onValueChange={onChange}
        options={options}
        className={cn("grid gap-2 space-y-0", className)}
      />
      {/* There before it has anything to say, so a screen reader says it when PayNow is picked. */}
      <p id={hint} role="status" className="text-xs text-muted empty:!mt-0">
        {value === "paynow" && "PayNow: check the money has arrived first."}
      </p>
    </div>
  );
}
