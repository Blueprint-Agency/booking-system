import { MapPin } from "lucide-react";
import { cn } from "@/lib/utils";
import { ALL_LOCATIONS } from "@/lib/package-coverage";

/**
 * What a package Covers, as the package shop shows it before it is bought.
 */
function CoversRow({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    <ul aria-label="Covers" className={cn("flex flex-wrap items-center gap-x-3 gap-y-1", className)}>
      {children}
    </ul>
  );
}

/** A Credit Bundle's or Trial's Covers row: one "All locations" chip. */
export function AllLocationsRow({ className }: { className?: string }) {
  return (
    <CoversRow className={className}>
      <LocationChip name={ALL_LOCATIONS} />
    </CoversRow>
  );
}

/**
 * An Unlimited plan's Covers row in the shop, before a Home Location is
 * picked: the plan covers one, chosen at checkout.
 */
export function HomeStudioRow({ className }: { className?: string }) {
  return (
    <CoversRow className={className}>
      <LocationChip name="One home studio, chosen at checkout" />
    </CoversRow>
  );
}

function LocationChip({ name }: { name: string }) {
  return (
    <li className="inline-flex min-w-0 max-w-full items-center gap-1 text-xs text-muted">
      <MapPin className="h-3.5 w-3.5 shrink-0 text-ink/35" aria-hidden />
      <span className="truncate">{name}</span>
    </li>
  );
}
