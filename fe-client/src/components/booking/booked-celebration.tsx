"use client";

import { useMemo } from "react";
import { useBrand, useStudioZone } from "@/components/brand/brand-provider";
import {
  CelebrationDetails,
  CelebrationSheet,
  accountLink,
  calendarUid,
  usePickedLine,
} from "@/components/celebration/celebration-sheet";
import { type ApiClassCard } from "@/lib/classes";
import { calendarLocation, directionsLine, type CalendarEvent } from "@/lib/add-to-calendar";
import { formatClassTime, formatDate } from "@/lib/studio-time";

/** The nudge to remember; each ends on the calendar, which is the point. */
const NUDGES = [
  "Your mat has a spot with its name on it. The only pose left is remembering to show up — let your calendar hold that one.",
  "Future you is already stretching in gratitude. Present you: pop it in the calendar before it slips.",
  "Downward dog is easy. Remembering it's on is the advanced pose. Your calendar is very good at it.",
  "We've saved you a spot. Your memory is lovely, but your calendar never forgets.",
];

/** The moment after a class is booked (fe-client-features §3.1). */
export function BookedCelebration({
  cls,
  bookingId,
  paidWith,
  onClose,
}: {
  cls: ApiClassCard;
  bookingId: string;
  /** Named only when the member had packages to choose between. */
  paidWith: string | null;
  onClose: () => void;
}) {
  const tz = useStudioZone();
  const brand = useBrand();
  const nudge = usePickedLine(NUDGES);

  const event = useMemo<CalendarEvent>(() => {
    const link = accountLink("/account/classes");
    return {
      uid: calendarUid(`booking-${bookingId}`),
      title: `${cls.class_type.name} at ${brand.name}`,
      startsAt: cls.starts_at,
      endsAt: cls.ends_at,
      location: calendarLocation(cls.location?.name ?? null, cls.location?.address ?? null),
      details: [
        `${cls.class_type.name} with ${cls.instructor.name}.`,
        "Arrive at least 10 minutes early to settle in.",
        directionsLine(cls.location?.gmaps_url ?? null),
        link ? `My bookings: ${link}` : null,
      ]
        .filter(Boolean)
        .join("\n"),
    };
  }, [bookingId, brand.name, cls]);

  return (
    <CelebrationSheet
      id={`booked-${cls.id}`}
      title="You're booked!"
      line={nudge}
      event={event}
      onClose={onClose}
      testId="booked-celebration"
    >
      <CelebrationDetails
        name={cls.class_type.name}
        when={`${formatDate(tz, cls.starts_at)} · ${formatClassTime(tz, cls.starts_at)} – ${formatClassTime(tz, cls.ends_at)}`}
        place={cls.location?.name ?? null}
        person={cls.instructor.name}
        note={paidWith ? `Paid with ${paidWith}` : null}
      />
    </CelebrationSheet>
  );
}
