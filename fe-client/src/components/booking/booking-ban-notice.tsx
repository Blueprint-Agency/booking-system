"use client";

import { AlertCircle } from "lucide-react";
import { useStudioZone } from "@/components/brand/brand-provider";
import { useAppUser } from "@/lib/auth";
import { bookingBanNotice, runningBan } from "@/lib/booking-ban";
import { cn } from "@/lib/utils";

/** Tells a member under a Booking ban until when, before they try to book. Nothing for anyone else. */
export function BookingBanNotice({ className }: { className?: string }) {
  const tz = useStudioZone();
  const { user } = useAppUser();
  const until = runningBan(user?.bookingBannedUntil, Date.now());
  if (!until) return null;
  return (
    <div
      role="status"
      className={cn("flex gap-2 rounded-xl border border-warning/30 bg-warning/10 px-4 py-3 text-sm text-ink", className)}
    >
      <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
      <p>{bookingBanNotice(until, tz)}</p>
    </div>
  );
}
