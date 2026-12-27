/**
 * The Add package form's arithmetic and what it sends, kept pure so it can be
 * tested. The backend decides every rule (`packages/staff-sale.ts`); this only
 * saves staff a round trip to hear one.
 */

export type StaffSaleMethod = "card" | "paynow" | "gift";

export const STAFF_SALE_METHODS: { value: StaffSaleMethod; label: string }[] = [
  { value: "card", label: "Card" },
  { value: "paynow", label: "PayNow" },
  { value: "gift", label: "Gift" },
];

/** One catalogue package, whichever table it came from. */
export interface PackageChoice {
  /** `class:<id>` or `pt:<id>`: ids can repeat across the two tables. */
  value: string;
  kind: "class" | "pt";
  id: string;
  name: string;
  priceSgd: string;
  unlimited: boolean;
  durationMonths: number | null;
  instructorBound: boolean;
}

export interface AddPackageForm {
  requestId: string;
  chosen: PackageChoice | null;
  /** As typed. */
  price: string;
  /** Null until staff pick one: a sale is never filed under a method nobody chose. */
  method: StaffSaleMethod | null;
  note: string;
  locationId: string;
  crossLocation: boolean;
  /** The studio's Add-On rate per month; null when it could not be read. */
  crossLocationRateSgd: string | null;
  instructorId: string;
}

export interface AddPackagePayload {
  request_id: string;
  package_kind: "class" | "pt";
  package_id: string;
  price_sgd: string;
  /** What the form showed and staff took, Add-On included: the backend refuses a sale that no longer comes to it. */
  total_sgd: string;
  payment_method: StaffSaleMethod;
  note: string | null;
  location_id: string | null;
  cross_location: boolean;
  instructor_id: string | null;
}

/** A price in cents, or null for anything that is not dollars to at most the cent. */
export function priceCents(text: string): number | null {
  const t = text.trim();
  return /^\d{1,8}(\.\d{1,2})?$/.test(t) ? Math.round(Number(t) * 100) : null;
}

const sgd = (cents: number) => (cents / 100).toFixed(2);

/** What the form comes to as it stands. */
export function addPackageSummary(f: AddPackageForm) {
  const typed = priceCents(f.price);
  const wantsAddOn = !!f.chosen?.unlimited && f.crossLocation;
  const addOnCents =
    wantsAddOn && f.crossLocationRateSgd !== null
      ? Math.round(Number(f.crossLocationRateSgd) * 100) * (f.chosen?.durationMonths ?? 0)
      : 0;
  // Nothing to pay is a gift whichever way it was typed.
  const gift = f.method === "gift" || (typed !== null && typed + addOnCents === 0);
  const packageCents = gift ? 0 : typed;
  return {
    gift,
    addOnSgd: sgd(gift ? 0 : addOnCents),
    /** Null while the price is not one. */
    totalSgd: packageCents === null ? null : sgd(packageCents + (gift ? 0 : addOnCents)),
    /** A gift, or a price that is not the catalogue's, is explained. */
    noteRequired: f.chosen !== null && (gift || (typed !== null && typed !== priceCents(f.chosen.priceSgd))),
  };
}

/** What to send, or null while the form is not finished. */
export function addPackagePayload(f: AddPackageForm): AddPackagePayload | null {
  const { gift, totalSgd, noteRequired } = addPackageSummary(f);
  const method = gift ? "gift" : f.method;
  const note = f.note.trim();
  if (!f.chosen || !method || totalSgd === null) return null;
  if (noteRequired && !note) return null;
  if (f.chosen.unlimited && !f.locationId) return null;
  if (f.chosen.instructorBound && !f.instructorId) return null;
  return {
    request_id: f.requestId,
    package_kind: f.chosen.kind,
    package_id: f.chosen.id,
    price_sgd: gift ? "0.00" : sgd(priceCents(f.price)!),
    total_sgd: totalSgd,
    payment_method: method,
    note: note || null,
    location_id: f.chosen.unlimited ? f.locationId : null,
    cross_location: f.chosen.unlimited && f.crossLocation,
    instructor_id: f.chosen.instructorBound ? f.instructorId : null,
  };
}
