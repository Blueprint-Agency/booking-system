"use client";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, use, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { toast } from "sonner";
import {
  Avatar,
  BackLink,
  Button,
  ContentLoading,
  EmptyState,
  LoadFailure,
  Notice,
  PageHeader,
  Section,
  StatusTag,
  TableCard,
  tabPanelProps,
  UnderlineTabs,
} from "@/components/ui";
import { Link } from "@/components/ui/link";
import { AdjustmentDialog, BlockClientDialog, DeleteClientDialog } from "@/components/clients/account-dialogs";
import { PackageExpiryDialog } from "@/components/clients/package-expiry-dialog";
import { CrossLocationDialog } from "@/components/clients/cross-location-dialog";
import { HomeLocationDialog } from "@/components/clients/home-location-dialog";
import { BoundInstructorDialog } from "@/components/clients/bound-instructor-dialog";
import { PackageSetBalanceDialog } from "@/components/clients/package-set-balance-dialog";
import { RefundDialog } from "@/components/clients/refund-dialog";
import { PendingPaynowPayments } from "@/components/paynow/pending-payments";
import { customerEditFailure } from "@/lib/customer-refusals";
import type {
  ApiBooking,
  ApiOpenPurchase,
  ApiPackage,
  ApiProfile,
  ApiSaleRefund,
  ApiWorkshopPurchase,
} from "@/lib/customer-profile";
import { answeredElsewhere } from "@/lib/failed-read";
import { isWantedPurchase, purchaseParam } from "@/lib/attention";
import type { PackageAction } from "@/lib/package-actions";
import { AddPackageDialog } from "@/components/clients/add-package-dialog";
import { saleRequest, type SalePayload } from "@/lib/add-package";
import { timeClashOf, type TimeClash } from "@/lib/time-clash";
import { RemovePackageDialog } from "@/components/clients/remove-package-dialog";
import { CreditHistoryPanel } from "@/components/clients/credit-history-panel";
import { atTime, BookingsPanel, bookingTitle, bookingWhat, PaymentsPanel } from "@/components/clients/profile-activity";
import { OpenPurchaseList, PackageList, WorkshopPurchaseList, type Processing } from "@/components/clients/profile-purchases";
import { CancelBookingDialog } from "@/components/bookings/cancel-booking-dialog";
import { ChangeEmailDialog } from "@/components/clients/change-email-dialog";
import { EditProfileDialog } from "@/components/clients/edit-profile-dialog";
import { banEnd, BookingBanDialog } from "@/components/clients/booking-ban-dialog";
import { SendSetPasswordButton } from "@/components/access/send-set-password-button";
import { SessionsRows } from "@/components/access/sessions-panel";
import { ActionRow } from "@/components/access/action-row";
import { attendanceLine, leftToUse } from "@/lib/profile-glance";
import { telHref } from "@/lib/roster-package";
import { runsStudio } from "@/lib/staff-role";
import { useStudioZone } from "@/components/brand/brand-provider";
import { useBusy } from "@/lib/use-busy";
import { bookingParam, workshopPlaceKey } from "@/lib/workshop-places";
import { useWorkspace } from "@/lib/workspace-context";
import { ApiError } from "@/lib/api";
import {
  refundFailureMessage,
  refundReplyToast,
  unfinishedRefundSgd,
  type RefundKind,
  type RefundReply,
} from "@/lib/refund-copy";
import { downloadFile } from "@/lib/download";
import { getPortalToken } from "@/lib/portal-auth";
import { formatDate, formatRelative } from "@/lib/formatters";
import { cn } from "@/lib/utils";
import type { ClientPackage } from "@/types";

/** What one press of a Refund button answers. */
interface ApiRefundReply extends RefundReply {
  /** An unfinished purchase's reply names what went back — "2 payments returned, totalling S$120.00". */
  returned_line?: string;
}

const ACTIVITY_TABS = ["bookings", "payments", "credits"] as const;
type ActivityTab = (typeof ACTIVITY_TABS)[number];
const isActivityTab = (v: string | null): v is ActivityTab => (ACTIVITY_TABS as readonly (string | null)[]).includes(v);

const counted = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/** Build the ClientPackage shape the shared edit dialogs expect. */
function toClientPackage(clientId: string, p: ApiPackage): ClientPackage {
  return {
    id: p.id,
    clientId,
    kind: p.kind,
    sourcePackageId: p.source_package_id ?? "",
    packageName: p.package_name,
    creditsOrSessionsRemaining: p.credits_or_sessions_remaining,
    creditsOrSessionsTotal: p.credits_or_sessions_total,
    expiresAt: p.expires_at,
    purchasedAt: p.purchased_at,
    amountPaidSgd: Number(p.amount_paid_sgd),
  };
}

// `useSearchParams` needs a Suspense boundary above it.
export default function ClientProfilePage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = use(params);
  return (
    <Suspense fallback={<ContentLoading label="Loading the customer" />}>
      <ClientProfile key={id} id={id} />
    </Suspense>
  );
}

function ClientProfile({ id }: { id: string }) {
  const { api, role } = useWorkspace();
  const timezone = useStudioZone();
  const router = useRouter();
  const searchParams = useSearchParams();
  const canEdit = runsStudio(role);

  const [profile, setProfile] = useState<ApiProfile | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [adjustFor, setAdjustFor] = useState<ApiPackage | null>(null);
  const [balanceFor, setBalanceFor] = useState<ApiPackage | null>(null);
  const [expiryFor, setExpiryFor] = useState<ApiPackage | null>(null);
  const [crossLocationFor, setCrossLocationFor] = useState<ApiPackage | null>(null);
  const [homeLocationFor, setHomeLocationFor] = useState<ApiPackage | null>(null);
  const [boundInstructorFor, setBoundInstructorFor] = useState<ApiPackage | null>(null);
  const [refundFor, setRefundFor] = useState<ApiPackage | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [removeFor, setRemoveFor] = useState<ApiPackage | null>(null);
  const [emailOpen, setEmailOpen] = useState(false);
  const [profileOpen, setProfileOpen] = useState(false);
  const [workshopRefundFor, setWorkshopRefundFor] = useState<ApiWorkshopPurchase | null>(null);
  const [cancelBookingFor, setCancelBookingFor] = useState<ApiBooking | null>(null);
  const [openPurchaseRefundFor, setOpenPurchaseRefundFor] = useState<ApiOpenPurchase | null>(null);
  const [saleRefundFor, setSaleRefundFor] = useState<(ApiSaleRefund & { item_name: string }) | null>(null);
  const [banOpen, setBanOpen] = useState(false);
  const [liftingBan, liftBan] = useBusy();
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [permanentDeleteOpen, setPermanentDeleteOpen] = useState(false);
  const [restoring, runRestore] = useBusy();
  const [exporting, runExport] = useBusy();
  const [showPastPackages, setShowPastPackages] = useState(false);

  // Only the newest read may land: one from before a save must not undo it.
  const latest = useRef(0);
  /** The newest read that has answered, or failed. */
  const [answered, setAnswered] = useState(0);
  const load = useCallback(async () => {
    if (!api) return;
    const seq = ++latest.current;
    setError(null);
    try {
      const res = await api.get<ApiProfile>(`/portal/admin/clients/${id}`);
      if (seq !== latest.current) return;
      setProfile(res);
      setAnswered(seq);
    } catch (err) {
      if (seq !== latest.current || answeredElsewhere(err)) return;
      setAnswered(seq);
      setError(
        err instanceof ApiError && err.status === 404
          ? "Customer not found."
          : err instanceof ApiError
            ? `HTTP ${err.status}`
            : "Network error",
      );
    }
  }, [api, id]);

  useEffect(() => {
    void load();
  }, [load]);

  // The purchase the bell linked to (`?purchase=`): scrolled to and highlighted
  // once the profile is in. One that nothing but a payment stands for (merch, a
  // corporate package, an Add-On bought on its own) opens Payments. A workshop
  // place imported with no purchase is named by its booking (`?booking=`) and
  // treated the same.
  const [wanted, setWanted] = useState<string | null>(null);
  /** The read that will hold it: before that one answers, where it is can't be told from the profile on screen. */
  const [wantedFrom, setWantedFrom] = useState(0);
  const [tab, setTab] = useState<ActivityTab>("bookings");
  const [creditPackageId, setCreditPackageId] = useState<string | null>(null);
  // Once per link: a later refresh, or opening a tab or Past packages, must not
  // drag the page back.
  const wantedShown = useRef(false);
  /** The address as last read, or as written here. */
  const address = useRef<string | null>(null);
  // Read at first, and again when something else changes it: Back, or a link
  // from the bell followed on this page.
  useEffect(() => {
    const search = window.location.search;
    if (search === address.current) return;
    const opened = address.current === null;
    address.current = search;
    const purchase = purchaseParam(search) ?? bookingParam(search);
    wantedShown.current = false;
    setWanted(purchase);
    const asked = new URLSearchParams(search).get("tab");
    setTab(isActivityTab(asked) ? asked : "bookings");
    // It may have been bought since this page was read.
    if (!opened && purchase) {
      void load();
      setWantedFrom(latest.current);
    }
  }, [searchParams, load]);

  // Kept in the address, so opening a receipt and pressing Back returns to Payments.
  function openTab(next: ActivityTab) {
    setTab(next);
    const url = new URL(window.location.href);
    if (next === "bookings") url.searchParams.delete("tab");
    else url.searchParams.set("tab", next);
    address.current = url.search;
    window.history.replaceState(null, "", url);
  }

  // From a package's own row: its history, already picked, brought into view.
  function openCreditHistory(p: ApiPackage) {
    setCreditPackageId(p.id);
    openTab("credits");
    requestAnimationFrame(() => {
      document.getElementById("activity")?.scrollIntoView({ block: "start" });
      document.getElementById("activity-tab-credits")?.focus({ preventScroll: true });
    });
  }
  const wantedRead = answered >= wantedFrom;
  const wantedInPast = !!profile && !!wanted && wantedRead && profile.past_packages.some((p) => isWantedPurchase(p.purchase_id, wanted));
  useEffect(() => {
    if (wantedInPast) setShowPastPackages(true);
  }, [wantedInPast, wanted]);
  const wantedInPayments =
    !!profile &&
    !!wanted &&
    wantedRead &&
    profile.payments.length > 0 &&
    ![...profile.packages, ...profile.past_packages].some((p) => isWantedPurchase(p.purchase_id, wanted)) &&
    !profile.workshop_purchases.some((w) => isWantedPurchase(workshopPlaceKey(w), wanted)) &&
    !profile.open_purchases.some((p) => isWantedPurchase(p.id, wanted));
  useEffect(() => {
    if (wantedInPayments) setTab("payments");
  }, [wantedInPayments, wanted]);
  useEffect(() => {
    if (!profile || !wanted || !wantedRead || wantedShown.current) return;
    const row = document.getElementById(`purchase-${wanted}`);
    // Still inside a closed tab: this runs again once it is open.
    const shown = row?.offsetParent ? row : null;
    const target = shown ?? (wantedInPayments && tab === "payments" ? document.getElementById("activity") : null);
    if (!target) return;
    wantedShown.current = true;
    target.scrollIntoView({ block: shown ? "center" : "start" });
  }, [wanted, wantedRead, profile, showPastPackages, tab, wantedInPayments]);

  // Everything the studio holds about this member, for an access request.
  // Logged as a staff act on the member.
  const downloadData = () =>
    void runExport(async () => {
      try {
        await downloadFile(getPortalToken, `/portal/admin/clients/${id}/export`, {
          fallbackName: `member-${id.slice(0, 8)}.zip`,
          failure: "The member's data could not be downloaded.",
        });
      } catch (err) {
        toast.error(err instanceof ApiError ? err.message : "The member's data could not be downloaded.");
      }
    });

  /** `answered` is for a refusal the open dialog shows itself: true, and nothing more is said of it. */
  async function runEdit(
    action: () => Promise<unknown>,
    successMsg: string,
    answered: (err: unknown) => boolean = () => false,
  ) {
    try {
      await action();
      toast.success(successMsg);
      setAdjustFor(null);
      setBalanceFor(null);
      setExpiryFor(null);
      setCrossLocationFor(null);
      setHomeLocationFor(null);
      setBoundInstructorFor(null);
      setRefundFor(null);
      setWorkshopRefundFor(null);
      setCancelBookingFor(null);
      setAddOpen(false);
      setRemoveFor(null);
      setEmailOpen(false);
      setProfileOpen(false);
      setBanOpen(false);
      setOpenPurchaseRefundFor(null);
      await load();
    } catch (err) {
      if (!answered(err)) toast.error(customerEditFailure(err));
    }
  }

  /** Sell what the Add sale form holds. Answers the booking a workshop place overlaps, for the form to warn of. */
  async function runSale(sale: SalePayload): Promise<TimeClash | null> {
    let clash: TimeClash | null = null;
    const { path, done } = saleRequest(sale);
    await runEdit(
      () => api!.post(`/portal/admin/clients/${id}/${path}`, sale),
      done,
      (err) => (clash = timeClashOf(err)) !== null,
    );
    return clash;
  }

  /**
   * Issue a Refund and say what happened. A Refund that Stripe took for
   * some payments and refused for the next is not an error — money moved — so
   * it is a warning naming how much went back. A refusal is reloaded after, so
   * a purchase refunded in another tab stops offering the button.
   */
  async function runRefund(kind: RefundKind, issue: () => Promise<ApiRefundReply>) {
    try {
      const res = await issue();
      const t = refundReplyToast(kind, res, res.returned_line);
      if (t.tone === "warning") toast.warning(t.message, { duration: 15000 });
      else toast.success(t.message);
      setRefundFor(null);
      setWorkshopRefundFor(null);
      setOpenPurchaseRefundFor(null);
      setSaleRefundFor(null);
    } catch (err) {
      toast.error(refundFailureMessage(err instanceof ApiError ? err.body : null));
    }
    await load();
  }

  async function unblock() {
    if (!api) return;
    try {
      await api.post(`/portal/admin/clients/${id}/restore`, {});
      toast.success("Customer unblocked.");
      await load();
    } catch (err) {
      toast.error(err instanceof ApiError ? `Unblock failed (HTTP ${err.status}).` : "Unblock failed.");
    }
  }

  function onPackageAction(action: PackageAction, p: ApiPackage) {
    const open: Record<PackageAction, (p: ApiPackage) => void> = {
      balance: setBalanceFor,
      expiry: setExpiryFor,
      cross_location: setCrossLocationFor,
      home_location: setHomeLocationFor,
      bound_instructor: setBoundInstructorFor,
      adjust: setAdjustFor,
      refund: setRefundFor,
      remove: setRemoveFor,
    };
    open[action](p);
  }

  const back = { href: "/admin/customers", label: "Customers" };
  if (!profile) {
    return (
      <div>
        <BackLink href={back.href}>{back.label}</BackLink>
        {error ? (
          <TableCard>
            <LoadFailure what="the customer" detail={error} onRetry={load} />
          </TableCard>
        ) : (
          <ContentLoading label="Loading the customer" />
        )}
      </div>
    );
  }

  const blocked = Boolean(profile.deleted_at);
  const mayChange = canEdit && !blocked;
  const processing: Processing = {
    customerName: profile.name,
    onChanged: canEdit ? () => void load() : undefined,
  };
  const paynow = profile.paynow_pending ?? [];
  const packageList = {
    processing,
    canEdit,
    onAction: onPackageAction,
    onHistory: openCreditHistory,
    wanted,
  };

  return (
    <div>
      <PageHeader
        title={profile.name}
        back={back}
        tag={blocked ? <StatusTag status="blocked" /> : profile.booking_ban ? <StatusTag status="bookingBan" /> : undefined}
        facts={<Contact profile={profile} onAddPhone={mayChange ? () => setProfileOpen(true) : undefined} />}
        actions={
          mayChange ? (
            <Button variant="secondary" onClick={() => setProfileOpen(true)}>
              Edit profile
            </Button>
          ) : undefined
        }
      />

      <div className="space-y-6 md:space-y-8">
        {/* A refresh after a save that failed must not hide the page: it would
            read as the save failing, and a sale would be recorded twice. */}
        {error && (
          <LoadFailure
            what="the customer"
            variant="inline"
            sentence="Couldn't refresh this page, so it may be out of date. If you just saved a change, check it here before saving it again."
            detail={error}
            onRetry={load}
          />
        )}

        {!canEdit && (
          <p className="text-sm text-muted">You can only read this page. Admins change packages and credits.</p>
        )}

        {profile.deleted_at && (
          <Notice
            tone="amber"
            action={
              canEdit && (
                <Button size="sm" variant="secondary" disabled={restoring} onClick={() => void runRestore(unblock)}>
                  {restoring ? "Unblocking…" : "Unblock customer"}
                </Button>
              )
            }
          >
            Blocked {formatRelative(profile.deleted_at)}. This customer cannot sign in.
          </Notice>
        )}

        {!blocked && profile.booking_ban && (
          <Notice
            tone="amber"
            action={
              canEdit && (
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={liftingBan}
                  onClick={() =>
                    void liftBan(() => runEdit(() => api!.del(`/portal/admin/clients/${id}/booking-ban`), "Booking ban lifted."))
                  }
                >
                  {liftingBan ? "Lifting…" : "Lift ban"}
                </Button>
              )
            }
          >
            Banned from booking until {banEnd(timezone, profile.booking_ban.until)}.
            {profile.booking_ban.reason && ` Reason: ${profile.booking_ban.reason}`}
          </Notice>
        )}

        <Glance profile={profile} />

        <div className="grid gap-6 md:gap-8 lg:grid-cols-[minmax(0,1fr)_300px] lg:items-start lg:gap-6">
          <div className="min-w-0 space-y-6 md:space-y-8">
            {/* Paid by PayNow, they say: nothing is granted until an admin confirms it. */}
            {canEdit && paynow.length > 0 && (
              <Section title="PayNow payments to confirm" aside={<Count>{counted(paynow.length, "payment")}</Count>}>
                <PendingPaynowPayments payments={paynow} onChanged={load} />
              </Section>
            )}

            {/* Unfinished purchases — money held against nothing granted.
                First, because it is the thing a member's arrival at the front
                desk turns into a question. */}
            {profile.open_purchases.length > 0 && (
              <Section title="Partial payments" aside={<Count>{counted(profile.open_purchases.length, "purchase")}</Count>}>
                <OpenPurchaseList
                  purchases={profile.open_purchases}
                  canEdit={canEdit}
                  onRefund={setOpenPurchaseRefundFor}
                  wanted={wanted}
                />
              </Section>
            )}

            <Section
              title="Packages and memberships"
              aside={
                <>
                  {profile.packages.length > 0 && <Count>{profile.packages.length} current</Count>}
                  {/* Beside the wallet it lands in, not among the account actions. */}
                  {mayChange && (
                    <Button size="sm" variant="secondary" onClick={() => setAddOpen(true)}>
                      Add sale
                    </Button>
                  )}
                </>
              }
            >
              {/* Not clipped, and over the card under it: a row's menu opens past the edge. */}
              <TableCard className="relative z-10 overflow-visible">
                {profile.packages.length === 0 ? (
                  <EmptyState bare title="No current packages." />
                ) : (
                  <PackageList label="Current packages" list={profile.packages} noun="current packages" {...packageList} />
                )}
                {/* Folded away until asked for. A past package keeps its
                    actions: an expired pack can still be extended or refunded. */}
                {profile.past_packages.length > 0 && (
                  <div className="border-t border-border">
                    <button
                      type="button"
                      onClick={() => setShowPastPackages((v) => !v)}
                      className="flex min-h-[44px] w-full items-center gap-1.5 rounded-b-xl px-4 text-left text-sm font-medium text-muted hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent @[640px]:px-6"
                      aria-expanded={showPastPackages}
                    >
                      <ChevronRight
                        aria-hidden
                        className={cn(
                          "h-4 w-4 shrink-0 transition-transform motion-reduce:transition-none",
                          showPastPackages && "rotate-90",
                        )}
                      />
                      Past packages
                      <span className="tabular-nums">{profile.past_packages.length}</span>
                    </button>
                    {showPastPackages && (
                      <div className="border-t border-border">
                        <PackageList label="Past packages" list={profile.past_packages} noun="past packages" {...packageList} />
                      </div>
                    )}
                  </div>
                )}
              </TableCard>
            </Section>

            {/* What they booked, what they paid and what their credits did:
                three lists that only grow, so one card shows one at a time. */}
            <section id="activity" aria-label="Activity" className="scroll-mt-20">
              <TableCard>
                <div className="[&>[role=tablist]]:px-4 @[640px]:[&>[role=tablist]]:px-6">
                  <UnderlineTabs
                    label="Activity"
                    id="activity"
                    value={tab}
                    onChange={openTab}
                    tabs={[
                      { value: "bookings", label: "Bookings" },
                      { value: "payments", label: "Payments", count: profile.payments.length },
                      { value: "credits", label: "Credit history" },
                    ]}
                  />
                </div>
                {/* Hidden rather than unmounted, so coming back finds the same
                    filter and page. Credit history is read only when opened. */}
                <div {...tabPanelProps("activity", "bookings")} hidden={tab !== "bookings"}>
                  <BookingsPanel
                    upcoming={profile.upcoming_bookings}
                    past={profile.past_bookings}
                    cancelled={profile.cancelled_bookings}
                    onCancel={canEdit ? setCancelBookingFor : undefined}
                  />
                </div>
                <div {...tabPanelProps("activity", "payments")} hidden={tab !== "payments"}>
                  <PaymentsPanel
                    payments={profile.payments}
                    processing={processing}
                    wanted={wanted}
                    onRefund={
                      canEdit
                        ? (p) => p.sale_refund && setSaleRefundFor({ ...p.sale_refund, item_name: p.item_name })
                        : null
                    }
                  />
                </div>
                {tab === "credits" && (
                  <div {...tabPanelProps("activity", "credits")}>
                    <CreditHistoryPanel
                      clientId={id}
                      packages={[...profile.packages, ...profile.past_packages]}
                      packageId={creditPackageId}
                      onPackageChange={setCreditPackageId}
                      refreshKey={profile}
                    />
                  </div>
                )}
              </TableCard>
            </section>

            {profile.workshop_purchases.length > 0 && (
              <Section
                title="Workshop purchases"
                aside={<Count>{counted(profile.workshop_purchases.length, "purchase")}</Count>}
              >
                <WorkshopPurchaseList
                  purchases={profile.workshop_purchases}
                  processing={processing}
                  canEdit={canEdit}
                  onRefund={setWorkshopRefundFor}
                  wanted={wanted}
                />
              </Section>
            )}
          </div>

          <aside className="min-w-0 space-y-6 md:space-y-8">
            <Details profile={profile} />

            <Section title="Account and access">
              <TableCard>
                <div className="divide-y divide-border">
                  {/* Read again when the block state changes: blocking ends their sessions too. */}
                  <SessionsRows
                    path={`/portal/admin/clients/${id}`}
                    canRevoke={canEdit}
                    refreshKey={profile.deleted_at}
                  />
                  {mayChange && <ActionRow label="Change email" onClick={() => setEmailOpen(true)} />}
                  {mayChange && <SendSetPasswordButton clientId={id} email={profile.email} />}
                  {canEdit && (
                    <ActionRow busy={exporting} label={exporting ? "Downloading…" : "Download data"} onClick={downloadData} />
                  )}
                  {/* Apart from the everyday ones, mildest first. */}
                  {canEdit && (
                    <div role="group" aria-labelledby="restrict-heading">
                      <h3 id="restrict-heading" className="px-4 pb-1 pt-4 text-xs font-medium text-muted md:px-5">
                        Restrict or remove
                      </h3>
                      {!blocked && (
                        <ActionRow
                          label={profile.booking_ban ? "Change booking ban" : "Ban from booking"}
                          onClick={() => setBanOpen(true)}
                        />
                      )}
                      {!blocked && <ActionRow danger label="Block customer" onClick={() => setDeleteOpen(true)} />}
                      <ActionRow danger label="Delete permanently" onClick={() => setPermanentDeleteOpen(true)} />
                    </div>
                  )}
                </div>
              </TableCard>
            </Section>
          </aside>
        </div>
      </div>

      {canEdit && adjustFor && (
        <AdjustmentDialog
          pkg={adjustFor}
          onSubmit={(delta, reason) =>
            runEdit(
              () =>
                api!.post(`/portal/admin/clients/${id}/packages/${adjustFor.id}/adjust`, {
                  delta,
                  reason,
                }),
              "Balance adjusted.",
            )
          }
          onClose={() => setAdjustFor(null)}
        />
      )}

      {canEdit && balanceFor && (
        <PackageSetBalanceDialog
          pkg={toClientPackage(id, balanceFor)}
          onSave={(newBal, reason) =>
            runEdit(
              () =>
                api!.post(`/portal/admin/clients/${id}/packages/${balanceFor.id}/balance`, {
                  balance: newBal,
                  reason,
                }),
              "Balance updated.",
            )
          }
          onClose={() => setBalanceFor(null)}
        />
      )}

      {canEdit && expiryFor && (
        <PackageExpiryDialog
          pkg={toClientPackage(id, expiryFor)}
          onSave={(newExp, reason) =>
            runEdit(
              () =>
                api!.post(`/portal/admin/clients/${id}/packages/${expiryFor.id}/expiry`, {
                  expires_at: newExp,
                  reason,
                }),
              "Expiry updated.",
            )
          }
          onClose={() => setExpiryFor(null)}
        />
      )}

      {canEdit && crossLocationFor && (
        <CrossLocationDialog
          packageName={crossLocationFor.package_name}
          memberName={profile.name}
          currentPaidSgd={crossLocationFor.cross_location_paid_sgd}
          onSave={(payload) =>
            runEdit(
              () =>
                api!.post(
                  `/portal/admin/clients/${id}/packages/${crossLocationFor.id}/cross-location`,
                  payload,
                ),
              "Cross-Location Add-On updated.",
            )
          }
          onClose={() => setCrossLocationFor(null)}
        />
      )}

      {canEdit && homeLocationFor && (
        <HomeLocationDialog
          packageName={homeLocationFor.package_name}
          currentLocation={homeLocationFor.unlimited_location}
          onSave={(locationId, reason) =>
            runEdit(
              () =>
                api!.post(
                  `/portal/admin/clients/${id}/packages/${homeLocationFor.id}/location`,
                  { location_id: locationId, reason },
                ),
              "Home studio moved. Existing bookings are unchanged.",
            )
          }
          onClose={() => setHomeLocationFor(null)}
        />
      )}

      {canEdit && boundInstructorFor && (
        <BoundInstructorDialog
          packageName={boundInstructorFor.package_name}
          currentInstructor={boundInstructorFor.bound_instructor}
          onSave={(instructorId, reason) =>
            runEdit(
              () =>
                api!.post(
                  `/portal/admin/clients/${id}/packages/${boundInstructorFor.id}/bound-instructor`,
                  { instructor_id: instructorId, reason },
                ),
              "Bound instructor updated. Scheduled sessions are unchanged.",
            )
          }
          onClose={() => setBoundInstructorFor(null)}
        />
      )}

      {canEdit && refundFor && (
        <RefundDialog
          packageName={refundFor.package_name}
          facts={{
            kind: "package",
            amountSgd: refundFor.refund_amount_sgd,
            crossLocationPaidSgd: refundFor.cross_location_paid_sgd,
            includesAddOn: refundFor.refund_includes_add_on,
            upcomingBookingCount: refundFor.refund_upcoming_booking_count,
            promoCode: refundFor.refund_promo_code,
          }}
          notice={refundFor.refund_notice}
          paymentCount={refundFor.refund_payment_count}
          byHand={refundFor.refund_by_hand}
          onConfirm={(reason) =>
            runRefund("package", () =>
              api!.post<ApiRefundReply>(
                `/portal/admin/clients/${id}/packages/${refundFor.id}/refund`,
                { reason },
              ),
            )
          }
          onClose={() => setRefundFor(null)}
        />
      )}

      {canEdit && workshopRefundFor && (
        <RefundDialog
          packageName={workshopRefundFor.workshop_name}
          facts={{
            kind: "workshop",
            amountSgd: workshopRefundFor.refund_amount_sgd,
            promoCode: workshopRefundFor.refund_promo_code,
            placeKept: workshopRefundFor.place_kept,
          }}
          notice={workshopRefundFor.refund_notice}
          paymentCount={workshopRefundFor.refund_payment_count}
          byHand={workshopRefundFor.refund_by_hand}
          onConfirm={(reason) =>
            // A place that is kept is not cancelled: only the sale is marked refunded.
            runRefund(workshopRefundFor.place_kept ? "sale" : "workshop", () =>
              api!.post<ApiRefundReply>(
                `/portal/admin/clients/${id}/workshop-bookings/${workshopRefundFor.booking_id}/refund`,
                { reason },
              ),
            )
          }
          onClose={() => setWorkshopRefundFor(null)}
        />
      )}

      {canEdit && (
        <CancelBookingDialog
          role="admin"
          target={
            cancelBookingFor?.cancel_preview
              ? {
                  bookingId: cancelBookingFor.booking_id,
                  name: profile.name,
                  detail: bookingWhat(timezone, cancelBookingFor),
                  preview: cancelBookingFor.cancel_preview,
                }
              : null
          }
          onClose={() => setCancelBookingFor(null)}
          onCancelled={() => {
            toast.success("Booking cancelled.");
            setCancelBookingFor(null);
            void load();
          }}
          onRefused={() => void load()}
        />
      )}

      {canEdit && addOpen && (
        <AddPackageDialog
          clientId={id}
          memberName={profile.name}
          onAdd={runSale}
          onClose={() => setAddOpen(false)}
        />
      )}

      {canEdit && removeFor && (
        <RemovePackageDialog
          packageName={removeFor.package_name}
          onConfirm={(reason) =>
            runEdit(
              () =>
                api!.post(`/portal/admin/clients/${id}/packages/${removeFor.id}/remove`, {
                  reason,
                }),
              "Free package removed.",
            )
          }
          onClose={() => setRemoveFor(null)}
        />
      )}

      {canEdit && emailOpen && (
        <ChangeEmailDialog
          memberName={profile.name}
          currentEmail={profile.email}
          onSave={(email) =>
            runEdit(
              () => api!.post(`/portal/admin/clients/${id}/email`, { email }),
              "Email changed. The member signs in with the new address.",
            )
          }
          onClose={() => setEmailOpen(false)}
        />
      )}

      {canEdit && profileOpen && (
        <EditProfileDialog
          current={{ name: profile.name, phone: profile.phone, gender: profile.gender }}
          onSave={(edit) =>
            runEdit(
              () => api!.patch(`/portal/admin/clients/${id}/profile`, edit),
              "Profile saved.",
            )
          }
          onClose={() => setProfileOpen(false)}
        />
      )}

      {canEdit && banOpen && (
        <BookingBanDialog
          name={profile.name}
          current={profile.booking_ban ?? null}
          onSave={(ban) =>
            runEdit(
              () => api!.put(`/portal/admin/clients/${id}/booking-ban`, ban),
              `Banned from booking for ${ban.days} ${ban.days === 1 ? "day" : "days"}.`,
            )
          }
          onClose={() => setBanOpen(false)}
        />
      )}

      {/* An unfinished purchase. Aimed at the Purchase itself, because
          there is no plan and no booking to aim it at. The reply names how many
          payments went back and what they totalled, so an admin can reconcile
          it against the statement without opening the provider's dashboard. */}
      {canEdit && openPurchaseRefundFor && (
        <RefundDialog
          packageName={openPurchaseRefundFor.item_name}
          facts={{ kind: "unfinished", amountSgd: unfinishedRefundSgd(openPurchaseRefundFor) }}
          notice={null}
          paymentCount={openPurchaseRefundFor.refund_payment_count}
          onConfirm={(reason) =>
            // The reply carries the backend's own sentence — "2 payments
            // returned, totalling S$120.00". The number of lines the statement
            // will grow by is the thing an admin has to reconcile, and it is
            // not derivable from the amount alone.
            runRefund("unfinished", () =>
              api!.post<ApiRefundReply>(
                `/portal/admin/purchases/${openPurchaseRefundFor.id}/refund`,
                { reason },
              ),
            )
          }
          onClose={() => setOpenPurchaseRefundFor(null)}
        />
      )}

      {/* Merch, a corporate package or an Add-On bought on its own: nothing on
          this page stands for it but its payment. */}
      {canEdit && saleRefundFor && (
        <RefundDialog
          packageName={saleRefundFor.item_name}
          facts={{ kind: "sale", amountSgd: saleRefundFor.amount_sgd, sold: saleRefundFor.purchase_kind }}
          notice={null}
          paymentCount={saleRefundFor.payment_count}
          byHand={saleRefundFor.by_hand}
          onConfirm={(reason) =>
            runRefund("sale", () =>
              api!.post<ApiRefundReply>(
                `/portal/admin/clients/${id}/purchases/${saleRefundFor.purchase_id}/refund`,
                { reason },
              ),
            )
          }
          onClose={() => setSaleRefundFor(null)}
        />
      )}

      {canEdit && deleteOpen && (
        <BlockClientDialog
          email={profile.email}
          name={profile.name}
          onClose={() => setDeleteOpen(false)}
          onConfirm={async () => {
            if (!api) return;
            try {
              await api.del(`/portal/admin/clients/${id}`);
              toast.success("Customer blocked.");
              setDeleteOpen(false);
              await load();
            } catch (err) {
              toast.error(
                err instanceof ApiError
                  ? `Block failed (HTTP ${err.status}).`
                  : "Block failed.",
              );
            }
          }}
        />
      )}

      {canEdit && permanentDeleteOpen && (
        <DeleteClientDialog
          email={profile.email}
          name={profile.name}
          exporting={exporting}
          onDownload={downloadData}
          onClose={() => setPermanentDeleteOpen(false)}
          onConfirm={async () => {
            if (!api) return;
            try {
              await api.del(`/portal/admin/clients/${id}/permanently`);
              toast.success("Customer deleted.");
              router.replace("/admin/customers");
            } catch (err) {
              toast.error(
                err instanceof ApiError
                  ? `Delete failed (HTTP ${err.status}).`
                  : "Delete failed.",
              );
            }
          }}
        />
      )}
    </div>
  );
}

/** How many a section holds. */
function Count({ children }: { children: ReactNode }) {
  return <span className="text-sm tabular-nums text-muted">{children}</span>;
}

/** How to reach them, under their name. */
function Contact({ profile, onAddPhone }: { profile: ApiProfile; onAddPhone?: () => void }) {
  const link = "inline-flex min-w-0 items-center hover:text-ink hover:underline pointer-coarse:min-h-tap";
  const phone = profile.phone ? (
    <a href={telHref(profile.phone)} className={cn(link, "whitespace-nowrap tabular-nums")}>
      {profile.phone}
    </a>
  ) : (
    onAddPhone && (
      <button type="button" onClick={onAddPhone} className="rounded font-semibold text-accent hover:underline">
        Add phone
      </button>
    )
  );
  return (
    <>
      <a href={`mailto:${profile.email}`} className={cn(link, "break-all")}>
        {profile.email}
        {/* In the link, or it starts the next line of a phone. */}
        {phone && ","}
      </a>{" "}
      {phone}
    </>
  );
}

/**
 * The three things asked at the front desk: what they have left, when they are
 * next in, and how they turn up. Attendance is over every booking ever — the
 * backend counts, not the lists below.
 */
function Glance({ profile }: { profile: ApiProfile }) {
  const timezone = useStudioZone();
  const left = leftToUse(profile.packages);
  const next = profile.upcoming_bookings.find((b) => b.starts_at);
  const attendance = attendanceLine(profile.attendance);
  const past = profile.past_packages.length;
  const lastVisit = profile.attendance.last_attended_at;
  const cells: { label: string; value: string; detail: ReactNode }[] = [
    {
      label: "Left to use",
      value: left?.value ?? "No current package",
      detail: left ? (
        <>
          {left.firstEnds
            ? `${profile.packages.length - left.onHold > 1 ? "First ends" : "Ends"} ${formatDate(timezone, left.firstEnds, "d MMM yyyy")}`
            : left.onHold < profile.packages.length && "No end date yet"}
          {left.onHold > 0 && (
            <span className="block text-warning-ink">
              {left.onHold} {left.onHold === 1 ? "package" : "packages"} on hold: payment disputed
            </span>
          )}
        </>
      ) : past > 0 ? (
        counted(past, "past package")
      ) : (
        "Never had one"
      ),
    },
    {
      label: "Next booking",
      value: next?.starts_at ? atTime(timezone, next.starts_at, "EEE d MMM, h:mma") : "Nothing booked",
      detail: next && [bookingTitle(next), next.location].filter(Boolean).join(", "),
    },
    {
      label: "Attendance",
      value: attendance.value,
      detail: (
        <>
          {attendance.parts.map((p, i) => (
            <span key={p.text}>
              {i > 0 && ", "}
              <span className={cn(p.warn && "font-medium text-warning-ink")}>{p.text}</span>
            </span>
          ))}
          {lastVisit && `, last visit ${formatDate(timezone, lastVisit, "d MMM yyyy")}`}
        </>
      ),
    },
  ];
  const picture = <Avatar name={profile.name} src={profile.photo_url} size={56} className="text-sm" />;
  return (
    <TableCard>
      <div className="relative @[640px]:flex @[640px]:items-center">
        <div className="absolute right-4 top-3 @[640px]:static @[640px]:pl-6">{picture}</div>
        <dl className="grid min-w-0 flex-1 divide-y divide-border @[640px]:grid-cols-3 @[640px]:divide-x @[640px]:divide-y-0 @[640px]:py-4">
          {cells.map((c, i) => (
            <div key={c.label} className={cn("min-w-0 px-4 py-3 @[640px]:px-6 @[640px]:py-0", i === 0 && "pr-20")}>
              <dt className="text-xs text-muted">{c.label}</dt>
              <dd className="mt-0.5 break-words text-base font-semibold tabular-nums text-ink">{c.value}</dd>
              {c.detail && <dd className="break-words text-xs text-muted">{c.detail}</dd>}
            </div>
          ))}
        </dl>
      </div>
    </TableCard>
  );
}

const GENDER_LABEL: Record<"female" | "male" | "non_binary" | "prefer_not_to_say", string> = {
  female: "Female",
  male: "Male",
  non_binary: "Non-binary",
  prefer_not_to_say: "Prefer not to say",
};

/** The quieter facts about the member, out of the header so it stays short. */
function Details({ profile }: { profile: ApiProfile }) {
  const timezone = useStudioZone();
  const rows: { label: string; value: ReactNode }[] = [
    { label: "Joined", value: formatDate(timezone, profile.joined_at, "d MMM yyyy") },
  ];
  const firstVisit = profile.attendance.first_attended_at;
  if (firstVisit) rows.push({ label: "First visit", value: formatDate(timezone, firstVisit, "d MMM yyyy") });
  // Prefer not to say is shown, not hidden: "not said" is an answer, and
  // hiding it would read as "never asked".
  if (profile.gender) {
    rows.push({ label: "Gender", value: GENDER_LABEL[profile.gender] });
  }
  if (profile.dob) rows.push({ label: "Born", value: formatDate(timezone, profile.dob, "d MMM yyyy") });
  if (profile.referred_by) {
    rows.push({
      label: "Referred by",
      value: (
        <Link
          href={`/admin/customers/${profile.referred_by.id}`}
          className="tap-area text-accent underline-offset-2 hover:underline"
        >
          {profile.referred_by.name}
        </Link>
      ),
    });
  }
  return (
    <Section title="Details">
      <TableCard>
        <dl className="px-4 py-2 text-sm md:px-5">
          {rows.map((r) => (
            <div key={r.label} className="flex items-baseline justify-between gap-3 py-1.5">
              <dt className="text-muted">{r.label}</dt>
              <dd className="min-w-0 break-words text-right text-ink">{r.value}</dd>
            </div>
          ))}
        </dl>
      </TableCard>
    </Section>
  );
}
