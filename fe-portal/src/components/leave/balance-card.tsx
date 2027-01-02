import { LEAVE_TYPE_LABEL, type ApiLeaveBalance } from "@/lib/leave";

/** One Leave Type's year on a "My leave" page: what is left, out of what, and
 *  where it went. */
export function BalanceCard({ balance }: { balance: ApiLeaveBalance }) {
  return (
    // On a phone what is left stands beside its name, so that the three are a hand's height and not a screen.
    <div className="rounded-xl border border-border bg-card p-4 max-sm:grid max-sm:grid-cols-[minmax(0,1fr)_auto] max-sm:items-center max-sm:gap-x-3 max-sm:py-2">
      <div className="text-xs text-muted max-sm:text-sm max-sm:font-medium max-sm:text-ink">{LEAVE_TYPE_LABEL[balance.type]} leave</div>
      <div className="flex items-baseline gap-1.5 max-sm:row-span-2 sm:mt-1">
        <span className="text-title font-semibold tabular-nums text-ink">
          {balance.remaining_days}
        </span>
        <span className="text-sm text-muted">of {balance.pool_days} days left</span>
      </div>
      <p className="text-xs text-muted sm:mt-1">
        {balance.taken_days} approved
        {balance.pending_days > 0 && `, ${balance.pending_days} awaiting a decision`}
      </p>
      {/* Named only when there is some: a staff member should be able to tell a
          one-off surplus from their yearly assigned days. Medical never carries. */}
      {balance.carried_days > 0 && (
        <p className="mt-0.5 text-xs text-muted max-sm:col-span-2">
          {balance.assigned_days} assigned, plus {balance.carried_days}{" "}
          {balance.carried_days === 1 ? "day" : "days"} carried over from last year.
        </p>
      )}
    </div>
  );
}
