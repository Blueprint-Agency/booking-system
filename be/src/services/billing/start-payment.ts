/**
 * How a priced sale is paid: by card on Stripe's page, or by the studio's own
 * PayNow QR. The one place the member's choice is read, so every checkout
 * offers the same two and refuses the same things.
 */
import { BadRequestError } from '../../shared/errors'
import { beginPaynowPayment } from '../paynow/payments'
import { createCheckoutSession, type CheckoutSessionRequest } from './checkout-session'

export type PaymentChoice = 'card' | 'paynow'

export type StartedPayment = { url: string | null } | { outcome: 'paynow'; paynow_payment_id: string }

/** Absent is a card: what every build of the member app before this choice sends. */
export async function startPayment(
  choice: PaymentChoice | undefined,
  request: CheckoutSessionRequest,
): Promise<StartedPayment> {
  if (choice !== 'paynow') return { url: await createCheckoutSession(request) }
  if (request.requestedPartPaymentCents != null) {
    throw new BadRequestError('paynow_card_only', {
      message: 'Part payments are by card only. Pay the whole amount to use PayNow.',
    })
  }
  return { outcome: 'paynow', paynow_payment_id: await beginPaynowPayment(request) }
}
