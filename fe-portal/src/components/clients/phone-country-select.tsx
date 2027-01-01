"use client";
import type { ComponentType } from "react";
import { getCountryCallingCode, type Country } from "react-phone-number-input";
import { SelectMenu } from "@/components/ui";

/** The phone field's own stand-in for "no country" (International). */
const INTERNATIONAL = "ZZ";

/**
 * The country picker of a phone field, in place of the native `<select>` that
 * `react-phone-number-input` lays over its flag. The trigger is the flag alone.
 */
export function PhoneCountrySelect({
  value,
  onChange,
  options,
  iconComponent: Flag,
  disabled,
  readOnly,
  "aria-label": ariaLabel,
}: {
  value?: Country;
  onChange: (country: Country | undefined) => void;
  options: { value?: Country; label: string; divider?: boolean }[];
  iconComponent: ComponentType<{ country?: Country; label: string }>;
  disabled?: boolean;
  readOnly?: boolean;
  "aria-label"?: string;
}) {
  const countries = options.filter((o) => !o.divider);
  const chosen = countries.find((o) => o.value === value);
  return (
    <SelectMenu
      ariaLabel={ariaLabel}
      value={value ?? INTERNATIONAL}
      onChange={(v) => onChange(v === INTERNATIONAL ? undefined : (v as Country))}
      disabled={disabled || readOnly}
      className="w-auto shrink-0"
      // As tall as the number beside it.
      triggerClassName="max-md:min-h-10"
      triggerContent={<Flag country={value} label={chosen?.label ?? ""} />}
      options={countries.map((o) => ({
        value: o.value ?? INTERNATIONAL,
        label: o.label,
        trailing: o.value && `+${getCountryCallingCode(o.value)}`,
      }))}
    />
  );
}
