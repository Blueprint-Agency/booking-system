import type { StaffPaynowPayment } from '../../../services/paynow/payments'

/** A PayNow Payment as staff read it, on the PayNow page and on the member's own. */
export function paynowPaymentView(p: StaffPaynowPayment) {
  return {
    id: p.id,
    kind: p.kind,
    item_name: p.itemName,
    amount_sgd: p.amountSgd,
    status: p.status,
    refunded: p.refunded,
    client_id: p.clientId,
    client_name: p.clientName,
    client_email: p.clientEmail,
    client_phone: p.clientPhone,
    submitted_at: p.submittedAt,
    decided_at: p.decidedAt,
    decided_by_name: p.decidedByName,
    reject_reason: p.rejectReason,
  }
}
