"use client";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { CancelBookingDialog } from "@/components/bookings/cancel-booking-dialog";
import { useStudioZone } from "@/components/brand/brand-provider";
import { BlockClientDialog, DeleteClientDialog } from "@/components/clients/account-dialogs";
import { AddPackageDialog } from "@/components/clients/add-package-dialog";
import { BookingBanDialog } from "@/components/clients/booking-ban-dialog";
import { BoundInstructorDialog } from "@/components/clients/bound-instructor-dialog";
import { ChangeEmailDialog } from "@/components/clients/change-email-dialog";
import { CrossLocationDialog } from "@/components/clients/cross-location-dialog";
import { EditProfileDialog } from "@/components/clients/edit-profile-dialog";
import { HomeLocationDialog } from "@/components/clients/home-location-dialog";
import { PackageCreditsDialog } from "@/components/clients/package-credits-dialog";
import { PackageExpiryDialog } from "@/components/clients/package-expiry-dialog";
import { RefundDialog } from "@/components/clients/refund-dialog";
import { RemovePackageDialog } from "@/components/clients/remove-package-dialog";
import { useCustomerEdits } from "@/components/clients/use-customer-edits";
import { ApiError } from "@/lib/api";
import { bookingWhat } from "@/lib/customer-bookings";
import type {
  ApiBooking,
  ApiOpenPurchase,
  ApiPackage,
  ApiProfile,
  ApiSaleRefund,
  ApiWorkshopPurchase,
} from "@/lib/customer-profile";
import type { PackageAction } from "@/lib/package-actions";
import { unfinishedRefundSgd } from "@/lib/refund-copy";

/** A change under way on the page, and what it is made to. One at a time. */
export type CustomerAction =
  | { kind: "sale" | "profile" | "email" | "ban" | "block" | "delete" }
  | { kind: PackageAction; pkg: ApiPackage }
  | { kind: "refund_workshop"; place: ApiWorkshopPurchase }
  | { kind: "refund_part_paid"; purchase: ApiOpenPurchase }
  | { kind: "refund_sale"; sale: ApiSaleRefund; itemName: string }
  | { kind: "cancel_booking"; booking: ApiBooking };

/** The form for the change under way. It stands over the dialog it was opened from, and closes back to it. */
export function CustomerActionDialog({
  profile,
  action,
  onClose,
  reload,
  exporting,
  onDownload,
}: {
  profile: ApiProfile;
  action: CustomerAction;
  onClose: () => void;
  reload: () => Promise<void>;
  exporting: boolean;
  onDownload: () => void;
}) {
  const timezone = useStudioZone();
  const router = useRouter();
  const { id, name } = profile;
  const { api, path, edit, sell, refund } = useCustomerEdits({ clientId: id, reload, onDone: onClose });

  switch (action.kind) {
    case "sale":
      return <AddPackageDialog clientId={id} memberName={name} onAdd={sell} onClose={onClose} />;

    case "profile":
      return (
        <EditProfileDialog
          current={{ name, phone: profile.phone, gender: profile.gender }}
          onSave={(change) => edit(() => api.patch(`${path}/profile`, change), "Profile saved.")}
          onClose={onClose}
        />
      );

    case "email":
      return (
        <ChangeEmailDialog
          currentEmail={profile.email}
          onSave={(email) =>
            edit(() => api.post(`${path}/email`, { email }), "Email changed. The member signs in with the new address.")
          }
          onClose={onClose}
        />
      );

    case "ban":
      return (
        <BookingBanDialog
          name={name}
          current={profile.booking_ban ?? null}
          onSave={(ban) =>
            edit(
              () => api.put(`${path}/booking-ban`, ban),
              `Banned from booking for ${ban.days} ${ban.days === 1 ? "day" : "days"}.`,
            )
          }
          onClose={onClose}
        />
      );

    case "block":
      return (
        <BlockClientDialog
          email={profile.email}
          name={name}
          onClose={onClose}
          onConfirm={async () => {
            try {
              await api.del(path);
              toast.success("Customer blocked.");
              onClose();
              await reload();
            } catch (err) {
              toast.error(err instanceof ApiError ? `Block failed (HTTP ${err.status}).` : "Block failed.");
            }
          }}
        />
      );

    case "delete":
      return (
        <DeleteClientDialog
          email={profile.email}
          name={name}
          exporting={exporting}
          onDownload={onDownload}
          onClose={onClose}
          onConfirm={async () => {
            try {
              await api.del(`${path}/permanently`);
              toast.success("Customer deleted.");
              router.replace("/admin/customers");
            } catch (err) {
              toast.error(err instanceof ApiError ? `Delete failed (HTTP ${err.status}).` : "Delete failed.");
            }
          }}
        />
      );

    case "cancel_booking": {
      const { booking } = action;
      return (
        <CancelBookingDialog
          role="admin"
          target={
            booking.cancel_preview
              ? { bookingId: booking.booking_id, name, detail: bookingWhat(timezone, booking), preview: booking.cancel_preview }
              : null
          }
          onClose={onClose}
          onCancelled={() => {
            toast.success("Booking cancelled.");
            onClose();
            void reload();
          }}
          onRefused={() => void reload()}
        />
      );
    }

    case "refund_workshop": {
      const { place } = action;
      return (
        <RefundDialog
          packageName={place.workshop_name}
          facts={{
            kind: "workshop",
            amountSgd: place.refund_amount_sgd,
            promoCode: place.refund_promo_code,
            placeKept: place.place_kept,
          }}
          notice={place.refund_notice}
          paymentCount={place.refund_payment_count}
          byHand={place.refund_by_hand}
          onConfirm={(reason) =>
            // A place that is kept is not cancelled: only the sale is marked refunded.
            refund(place.place_kept ? "sale" : "workshop", `${path}/workshop-bookings/${place.booking_id}/refund`, reason)
          }
          onClose={onClose}
        />
      );
    }

    // Aimed at the Purchase itself: there is no plan and no booking to aim it at.
    case "refund_part_paid": {
      const { purchase } = action;
      return (
        <RefundDialog
          packageName={purchase.item_name}
          facts={{ kind: "unfinished", amountSgd: unfinishedRefundSgd(purchase) }}
          notice={null}
          paymentCount={purchase.refund_payment_count}
          onConfirm={(reason) => refund("unfinished", `/portal/admin/purchases/${purchase.id}/refund`, reason)}
          onClose={onClose}
        />
      );
    }

    // Merch, a corporate package or an Add-On bought on its own: nothing on
    // this page stands for it but its payment.
    case "refund_sale": {
      const { sale, itemName } = action;
      return (
        <RefundDialog
          packageName={itemName}
          facts={{ kind: "sale", amountSgd: sale.amount_sgd, sold: sale.purchase_kind }}
          notice={null}
          paymentCount={sale.payment_count}
          byHand={sale.by_hand}
          onConfirm={(reason) => refund("sale", `${path}/purchases/${sale.purchase_id}/refund`, reason)}
          onClose={onClose}
        />
      );
    }
  }

  const { kind, pkg } = action;
  const at = `${path}/packages/${pkg.id}`;
  switch (kind) {
    case "credits":
      return (
        <PackageCreditsDialog
          pkg={pkg}
          onSave={(change, reason) =>
            edit(
              () =>
                "balance" in change
                  ? api.post(`${at}/balance`, { balance: change.balance, reason })
                  : api.post(`${at}/adjust`, { delta: change.delta, reason }),
              pkg.kind === "pt" ? "Sessions changed." : "Credits changed.",
            )
          }
          onClose={onClose}
        />
      );

    case "expiry":
      return (
        <PackageExpiryDialog
          packageName={pkg.package_name}
          expiresAt={pkg.expires_at}
          onSave={(expires_at, reason) => edit(() => api.post(`${at}/expiry`, { expires_at, reason }), "Date changed.")}
          onClose={onClose}
        />
      );

    case "cross_location":
      return (
        <CrossLocationDialog
          packageName={pkg.package_name}
          currentPaidSgd={pkg.cross_location_paid_sgd}
          onSave={(payload) => edit(() => api.post(`${at}/cross-location`, payload), "Cross-Location Add-On updated.")}
          onClose={onClose}
        />
      );

    case "home_location":
      return (
        <HomeLocationDialog
          packageName={pkg.package_name}
          currentLocation={pkg.unlimited_location}
          onSave={(location_id, reason) =>
            edit(() => api.post(`${at}/location`, { location_id, reason }), "Home studio moved. Existing bookings are unchanged.")
          }
          onClose={onClose}
        />
      );

    case "bound_instructor":
      return (
        <BoundInstructorDialog
          packageName={pkg.package_name}
          currentInstructor={pkg.bound_instructor}
          onSave={(instructor_id, reason) =>
            edit(
              () => api.post(`${at}/bound-instructor`, { instructor_id, reason }),
              "Instructor changed. Scheduled sessions are unchanged.",
            )
          }
          onClose={onClose}
        />
      );

    case "refund":
      return (
        <RefundDialog
          packageName={pkg.package_name}
          facts={{
            kind: "package",
            amountSgd: pkg.refund_amount_sgd,
            crossLocationPaidSgd: pkg.cross_location_paid_sgd,
            includesAddOn: pkg.refund_includes_add_on,
            upcomingBookingCount: pkg.refund_upcoming_booking_count,
            promoCode: pkg.refund_promo_code,
          }}
          notice={pkg.refund_notice}
          paymentCount={pkg.refund_payment_count}
          byHand={pkg.refund_by_hand}
          onConfirm={(reason) => refund("package", `${at}/refund`, reason)}
          onClose={onClose}
        />
      );

    case "remove":
      return (
        <RemovePackageDialog
          packageName={pkg.package_name}
          onConfirm={(reason) => edit(() => api.post(`${at}/remove`, { reason }), "Free package removed.")}
          onClose={onClose}
        />
      );
  }
}
