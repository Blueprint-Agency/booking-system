import { checkInUnfinished } from './check-in-unfinished'
import { classpassOverbooked } from './classpass-overbooked'
import { classpassReview } from './classpass-review'
import {
  corporateRefundedStillScheduled,
  corporateRequestPending,
  corporateSessionUnmarked,
} from './corporate-requests'
import { emailBouncing } from './email-delivery'
import { leaveRequestPending } from './leave-request-pending'
import { partPaymentSilent } from './part-payment-silent'
import { paymentDisputed } from './payment-disputed'
import { paynowPending } from './paynow-pending'
import { ptRequestPending } from './pt-request-pending'
import { refundReturnedToStudio } from './refund-returned'
import { refundIncomplete, refundUnconfirmed, workshopCancelledUnrefunded } from './refunds'
import { staffInvitationExpired } from './staff-logins'
import { studioTermEnding } from './studio-account'
import { sessionNeedsSubstitute } from './session-needs-substitute'
import { seriesEnding,seriesEndedClassKept } from './series-follow-ups'
import { classpassUnconfirmed } from './classpass-unconfirmed'
import type { AttentionKind, AttentionProvider, BadgeOnlyCounter } from './types'
import { waitlistSeatFree } from './waitlist-seat-free'

/**
 * Every Attention item kind the portal knows. A new kind is one provider file
 * and one line here; the summary, the panel, the groups and the sidebar badge
 * keys are all built from this list.
 *
 * A kind is work that arose and can be finished. How the studio is set up (no
 * card payments, members with no email, sessions with no pay) is shown on the
 * page it belongs to, never here: it would keep the bubble from reaching zero.
 */
export const providers: readonly AttentionProvider[] = [
  ptRequestPending,
  corporateRequestPending,
  corporateSessionUnmarked,
  corporateRefundedStillScheduled,
  leaveRequestPending,
  sessionNeedsSubstitute,
  checkInUnfinished,
  waitlistSeatFree,
  seriesEnding,
  seriesEndedClassKept,
  classpassReview,
  classpassOverbooked,
  paynowPending,
  partPaymentSilent,
  paymentDisputed,
  refundIncomplete,
  refundUnconfirmed,
  refundReturnedToStudio,
  workshopCancelledUnrefunded,
  staffInvitationExpired,
  emailBouncing,
  studioTermEnding,
]

/** Badge counts with no bell item behind them (`BadgeOnlyCounter`). */
export const badgeOnlyCounters: readonly BadgeOnlyCounter[] = [classpassUnconfirmed]

/**
 * Every kind in the registry, as the non-empty tuple `z.enum` takes: the route
 * validates a dismissal's `kind` against it, so a kind added above is known to
 * the API without a second list.
 */
export const attentionKinds = providers.map(p => p.kind) as [AttentionKind, ...AttentionKind[]]
