import { Tag } from "@/components/ui";
import { receiptStatusLabel, type ReceiptStatus } from "@/lib/receipts";

/** Issued, or Refunded once a Refund has landed on the Receipt's Purchase. */
export function ReceiptStatusBadge({ status }: { status: ReceiptStatus }) {
  return <Tag tone={status === "refunded" ? "red" : "green"}>{receiptStatusLabel(status)}</Tag>;
}
