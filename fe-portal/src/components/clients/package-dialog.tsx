"use client";
import { useStudioZone } from "@/components/brand/brand-provider";
import { CreditHistory } from "@/components/clients/credit-history";
import { DangerAction, DetailFooter } from "@/components/clients/detail-footer";
import { StatusText } from "@/components/clients/status-text";
import { soldByRow } from "@/components/sales/processed-by";
import { Dialog, FactAction, FactRows } from "@/components/ui";
import { packageAlerts, packageKinds, pastReason, type ApiPackage } from "@/lib/customer-profile";
import { packageActions, type PackageAction } from "@/lib/package-actions";
import { packageFields, runningLow } from "@/lib/package-fields";
import { cn } from "@/lib/utils";

/**
 * One package in full: each fact with what changes it beside it, then every
 * movement of its credits. A past one keeps its changes: an expired pack can
 * still be extended or refunded.
 */
export function PackageDialog({
  clientId,
  pkg,
  refreshKey,
  canEdit,
  onAction,
  onSoldByChanged,
  onClose,
}: {
  clientId: string;
  pkg: ApiPackage;
  /** Changes whenever the profile is read again. */
  refreshKey: unknown;
  canEdit: boolean;
  onAction: (action: PackageAction) => void;
  /** Left out for a read-only viewer. */
  onSoldByChanged?: () => void;
  onClose: () => void;
}) {
  const timezone = useStudioZone();
  const f = packageFields(pkg, timezone);
  const actions = canEdit ? packageActions(pkg) : [];
  const change = (action: PackageAction) => {
    const offered = actions.find((a) => a.action === action);
    return (
      offered && (
        <FactAction aria-haspopup="dialog" aria-label={offered.label} onClick={() => onAction(action)}>
          {offered.label.split(" ")[0]}
        </FactAction>
      )
    );
  };
  const session = pkg.kind === "pt";
  const reason = pastReason(pkg);
  const states = [...packageAlerts(pkg), ...(reason ? [reason] : [])];
  const type = packageKinds(pkg).filter((k) => k !== "Offline").join(", "); // Offline is said beside the amount.
  const ends = actions.filter((a) => a.action === "refund" || a.action === "remove");

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()} title={pkg.package_name} className="max-w-3xl">
      <FactRows
        rows={[
          states.length > 0 && {
            label: "Status",
            value: (
              <span className="flex flex-wrap items-center gap-2">
                {states.map((s) => (
                  <StatusText key={s} status={s} />
                ))}
              </span>
            ),
            note: pkg.payment_disputed && "On hold until the bank decides.",
          },
          type && { label: "Type", value: type },
          {
            label: "Left",
            value: <span className={cn(runningLow(pkg) && "text-warning-ink")}>{f.left}</span>,
            action: change("credits"),
          },
          { label: "Valid until", value: f.validUntil, action: change("expiry") },
          f.homeStudio && { label: "Home studio", value: f.homeStudio, action: change("home_location") },
          f.otherStudios && { label: "Other studios", value: f.otherStudios, action: change("cross_location") },
          f.instructor && { label: "Instructor", value: f.instructor, action: change("bound_instructor") },
          { label: "Used", value: f.used === "–" ? f.used : `${f.used} ${session ? "session" : "class"}${f.used === "1" ? "" : session ? "s" : "es"}` },
          { label: "Bought", value: f.bought },
          { label: "Paid", value: f.paid.amount, note: f.paid.notes.join(", ") },
          soldByRow(pkg.processed_by, pkg.package_name, onSoldByChanged),
        ]}
      />
      <h3 className="mb-1 mt-5 text-sm font-semibold text-ink">{session ? "Session history" : "Credit history"}</h3>
      {/* To the dialog's edges, so its rows line up with the facts over them. */}
      <div className="@container -mx-4 border-t border-border md:-mx-6">
        <CreditHistory
          path={`/portal/admin/clients/${clientId}/packages/${pkg.id}/credit-history`}
          unit={session ? "session" : "credit"}
          refreshKey={refreshKey}
        />
      </div>
      <DetailFooter
        onClose={onClose}
        danger={ends.map((a) => (
          <DangerAction key={a.action} onClick={() => onAction(a.action)}>
            {a.label}
          </DangerAction>
        ))}
      />
    </Dialog>
  );
}
