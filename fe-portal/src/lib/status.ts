import type { TagTone } from "@/components/ui/tag";

/**
 * Every state the portal shows as a `Tag`, with its one word and its one colour:
 * green done, amber waiting on someone, red ended or refused, grey nothing to
 * do. No page chooses its own, so the same state never looks two ways.
 */
export const STATUS = {
  // Green: done, fine.
  active: { label: "Active", tone: "green" },
  approved: { label: "Approved", tone: "green" },
  attended: { label: "Attended", tone: "green" },
  completed: { label: "Completed", tone: "green" },
  confirmed: { label: "Confirmed", tone: "green" },
  connected: { label: "Connected", tone: "green" },
  converted: { label: "Converted", tone: "green" },
  paid: { label: "Paid", tone: "green" },

  // Amber: waiting on someone.
  disputed: { label: "Payment disputed", tone: "amber" },
  emailBouncing: { label: "Email bouncing", tone: "amber" },
  followUp: { label: "Follow up", tone: "amber" },
  new: { label: "New", tone: "amber" },
  noWayIn: { label: "No way in", tone: "amber" },
  notRefunded: { label: "Cancelled, not refunded", tone: "amber" },
  pending: { label: "Pending", tone: "amber" },
  refundProcessing: { label: "Refund processing", tone: "amber" },
  unpaid: { label: "Unpaid", tone: "amber" },
  unverified: { label: "Unverified", tone: "amber" },
  waitlisted: { label: "Waitlisted", tone: "amber" },

  // Red: ended, refused, or didn't work.
  blocked: { label: "Blocked", tone: "red" },
  bookingBan: { label: "Booking ban", tone: "red" },
  cancelled: { label: "Cancelled", tone: "red" },
  disputeLost: { label: "Lost to dispute", tone: "red" },
  expired: { label: "Expired", tone: "red" },
  failed: { label: "Failed", tone: "red" },
  noShow: { label: "No-show", tone: "red" },
  partRefunded: { label: "Part refunded", tone: "red" },
  refundIncomplete: { label: "Refund incomplete", tone: "red" },
  refunded: { label: "Refunded", tone: "red" },
  rejected: { label: "Rejected", tone: "red" },
  revoked: { label: "Revoked", tone: "red" },
  suspended: { label: "Suspended", tone: "red" },
  termEnded: { label: "Term ended", tone: "red" },

  // Grey: nothing to do.
  archived: { label: "Archived", tone: "grey" },
  ended: { label: "Ended", tone: "grey" },
  free: { label: "Free", tone: "grey" },
  gift: { label: "Gift", tone: "grey" },
  noSeat: { label: "Didn’t get a seat", tone: "grey" },
  notMarked: { label: "Not marked", tone: "grey" },
  notStarted: { label: "Not started", tone: "grey" },
  offWaitlist: { label: "Removed from waitlist", tone: "grey" },
  ongoing: { label: "Ongoing", tone: "grey" },
  scheduled: { label: "Scheduled", tone: "grey" },
  usedUp: { label: "Used up", tone: "grey" },
  withdrawn: { label: "Withdrawn", tone: "grey" },
} as const satisfies Record<string, { label: string; tone: TagTone }>;

export type StatusKey = keyof typeof STATUS;
