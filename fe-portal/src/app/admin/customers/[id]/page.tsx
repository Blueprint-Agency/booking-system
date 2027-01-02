"use client";
import { Suspense, use } from "react";
import { toast } from "sonner";
import { AccountTab } from "@/components/clients/account-tab";
import { BookingDialog, BookingsTab } from "@/components/clients/bookings-tab";
import { CustomerActionDialog, type CustomerAction } from "@/components/clients/customer-action-dialogs";
import { CustomerContact } from "@/components/clients/customer-contact";
import { CustomerNotices } from "@/components/clients/customer-notices";
import { PackageDialog } from "@/components/clients/package-dialog";
import { PackagesTab } from "@/components/clients/packages-tab";
import { PaymentDialog, PaymentsTab } from "@/components/clients/payments-tab";
import { PartPaidDialog, PaynowDialog } from "@/components/clients/unsettled-dialogs";
import { WorkshopDialog } from "@/components/clients/workshop-dialog";
import {
  Avatar,
  BackLink,
  Button,
  ContentLoading,
  LoadFailure,
  PageHeader,
  StatusTag,
  TableCard,
  tabPanelProps,
  UnderlineTabs,
} from "@/components/ui";
import { ApiError } from "@/lib/api";
import { findBooking } from "@/lib/customer-bookings";
import type { CustomerTab, Opened } from "@/lib/customer-page";
import type { ApiProfile } from "@/lib/customer-profile";
import { downloadFile } from "@/lib/download";
import { getPortalToken } from "@/lib/portal-auth";
import { runsStudio } from "@/lib/staff-role";
import { useBusy } from "@/lib/use-busy";
import { STALE_WARNING, useCustomerPage } from "@/lib/use-customer-page";
import { useWorkspace } from "@/lib/workspace-context";

const BACK = { href: "/admin/customers", label: "Customers" };

const TABS: { value: CustomerTab; label: string }[] = [
  { value: "packages", label: "Packages" },
  { value: "bookings", label: "Bookings" },
  { value: "payments", label: "Payments" },
  { value: "account", label: "Account" },
];

// `useSearchParams` needs a Suspense boundary above it.
export default function CustomerPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  return (
    <Suspense fallback={<ContentLoading label="Loading the customer" />}>
      <Customer key={id} id={id} />
    </Suspense>
  );
}

function Customer({ id }: { id: string }) {
  const { role } = useWorkspace();
  const canEdit = runsStudio(role);
  const { profile, error, load, view, show, opened, open, closeOpened, action, setAction, wanted } = useCustomerPage(id);
  const [exporting, runExport] = useBusy();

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

  if (!profile) {
    return (
      <div>
        <BackLink href={BACK.href}>{BACK.label}</BackLink>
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
  // The last read failed, so the page may be from before a save. Nothing that
  // moves money or credits is offered until it is read: it would be done twice.
  const stale = error !== null;

  return (
    <div>
      <PageHeader
        title={profile.name}
        back={BACK}
        picture={<Avatar name={profile.name} src={profile.photo_url} size={48} className="text-sm" />}
        tag={blocked ? <StatusTag status="blocked" /> : profile.booking_ban ? <StatusTag status="bookingBan" /> : undefined}
        facts={<CustomerContact profile={profile} onAddPhone={mayChange ? () => setAction({ kind: "profile" }) : undefined} />}
        actions={
          mayChange ? (
            <Button disabled={stale} onClick={() => setAction({ kind: "sale" })}>
              Add sale
            </Button>
          ) : undefined
        }
      />

      <div className="space-y-3">
        {/* A refresh after a save that failed must not hide the page: it would
            read as the save failing, and a sale would be recorded twice. */}
        {stale && (
          <div id={STALE_WARNING}>
            <LoadFailure
              what="the customer"
              variant="inline"
              sentence="Couldn't refresh this page, so it may be out of date. If you just saved a change, it was probably saved. Try again to check before changing anything else."
              detail={error}
              onRetry={load}
            />
          </div>
        )}
        {!canEdit && (
          <p className="text-sm text-muted">You can only read this page. Admins change packages and credits.</p>
        )}
        <CustomerNotices profile={profile} canEdit={canEdit} stale={stale} reload={load} onOpen={open} wanted={wanted} />

        <div>
          <div id="customer-tabs" className="scroll-mt-20">
            <UnderlineTabs onPage label="Customer" id="customer" value={view.tab} onChange={(tab) => show({ tab })} tabs={TABS} />
          </div>
          {/* Hidden rather than unmounted, so coming back finds the same page of a
              list. Account reads where they are signed in only when it is opened. */}
          <div {...tabPanelProps("customer", "packages")} hidden={view.tab !== "packages"}>
            <PackagesTab
              profile={profile}
              shown={view.packages}
              onShow={(packages) => show({ packages })}
              onOpen={open}
              wanted={wanted}
            />
          </div>
          <div {...tabPanelProps("customer", "bookings")} hidden={view.tab !== "bookings"}>
            <BookingsTab profile={profile} asked={view.bookings} onShow={(bookings) => show({ bookings })} onOpen={open} />
          </div>
          <div {...tabPanelProps("customer", "payments")} hidden={view.tab !== "payments"}>
            <PaymentsTab profile={profile} onOpen={open} wanted={wanted} />
          </div>
          {view.tab === "account" && (
            <div {...tabPanelProps("customer", "account")}>
              <AccountTab
                profile={profile}
                canEdit={canEdit}
                onAction={(kind) => setAction({ kind })}
                exporting={exporting}
                onDownload={downloadData}
              />
            </div>
          )}
        </div>
      </div>

      {opened && (
        <OpenedDialog
          // Another thing opened is another dialog, on its own first page.
          key={`${opened.kind}-${opened.id}`}
          opened={opened}
          profile={profile}
          canEdit={canEdit && !stale}
          reload={load}
          onAction={setAction}
          onClose={closeOpened}
        />
      )}
      {canEdit && action && (
        <CustomerActionDialog
          profile={profile}
          action={action}
          onClose={() => setAction(null)}
          reload={load}
          exporting={exporting}
          onDownload={downloadData}
        />
      )}
    </div>
  );
}

/** What was pressed, in full, as last read. Nothing once it is no longer theirs, as a free package just removed. */
function OpenedDialog({
  opened: { kind, id },
  profile,
  canEdit,
  reload,
  onAction,
  onClose,
}: {
  opened: Opened;
  profile: ApiProfile;
  canEdit: boolean;
  reload: () => Promise<void>;
  onAction: (action: CustomerAction) => void;
  onClose: () => void;
}) {
  const onSoldByChanged = canEdit ? () => void reload() : undefined;
  switch (kind) {
    case "package": {
      const pkg = [...profile.packages, ...profile.past_packages].find((p) => p.id === id);
      return (
        pkg && (
          <PackageDialog
            clientId={profile.id}
            pkg={pkg}
            refreshKey={profile}
            canEdit={canEdit}
            onAction={(action) => onAction({ kind: action, pkg })}
            onSoldByChanged={onSoldByChanged}
            onClose={onClose}
          />
        )
      );
    }
    case "workshop": {
      const place = profile.workshop_purchases.find((w) => w.booking_id === id);
      return (
        place && (
          <WorkshopDialog
            place={place}
            onRefund={canEdit ? () => onAction({ kind: "refund_workshop", place }) : undefined}
            onSoldByChanged={onSoldByChanged}
            onClose={onClose}
          />
        )
      );
    }
    case "payment": {
      const payment = profile.payments.find((p) => p.id === id);
      return (
        payment && (
          <PaymentDialog
            payment={payment}
            onRefund={
              canEdit
                ? (p) => p.sale_refund && onAction({ kind: "refund_sale", sale: p.sale_refund, itemName: p.item_name })
                : undefined
            }
            onSoldByChanged={onSoldByChanged}
            onClose={onClose}
          />
        )
      );
    }
    case "booking": {
      const found = findBooking(profile, id);
      return (
        found && (
          <BookingDialog
            {...found}
            onCancelBooking={canEdit ? (booking) => onAction({ kind: "cancel_booking", booking }) : undefined}
            onClose={onClose}
          />
        )
      );
    }
    case "part_paid": {
      const purchase = profile.open_purchases.find((p) => p.id === id);
      return (
        purchase && (
          <PartPaidDialog
            purchase={purchase}
            onRefund={canEdit ? () => onAction({ kind: "refund_part_paid", purchase }) : undefined}
            onClose={onClose}
          />
        )
      );
    }
    case "paynow": {
      const payment = profile.paynow_pending?.find((p) => p.id === id);
      return payment && <PaynowDialog payment={payment} onChanged={reload} onClose={onClose} />;
    }
  }
}
