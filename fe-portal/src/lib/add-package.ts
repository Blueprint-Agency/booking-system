/**
 * The Add sale form's choices, arithmetic and what it sends, kept pure so it
 * can be tested. It sells a package, a Merch item or a workshop place. The
 * backend decides every rule (`packages/staff-sale.ts`,
 * `catalog/merch-staff-sale.ts`, `workshops/staff-sale.ts`); this only saves
 * staff a round trip to hear one.
 */
import type { SelectMenuOption } from "./select-menu";
import { formatSgd } from "./formatters";
import { tierPrice, workshopDates, type PricedWorkshop } from "./workshop-prices";

export type StaffSaleMethod = "card" | "paynow" | "cash" | "bank_transfer" | "gift";

export const STAFF_SALE_METHODS: { value: StaffSaleMethod; label: string }[] = [
  { value: "card", label: "Card" },
  { value: "paynow", label: "PayNow" },
  { value: "cash", label: "Cash" },
  { value: "bank_transfer", label: "Bank transfer" },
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

/** One Merch item on sale. One is sold at a time. */
export interface MerchChoice {
  /** `merch:<id>`. */
  value: string;
  kind: "merch";
  id: string;
  name: string;
  priceSgd: string;
  unlimited: false;
  durationMonths: null;
  instructorBound: false;
}

/** A row of `GET /portal/admin/merch`. */
export interface CatalogMerch {
  id: string;
  title: string;
  price_sgd: string;
  archived_at: string | null;
}

/** The studio's Merch, in the order it came. An archived item is no longer sold. */
export function merchChoices(items: readonly CatalogMerch[]): MerchChoice[] {
  return items
    .filter((m) => !m.archived_at)
    .map((m) => ({
      value: `merch:${m.id}`,
      kind: "merch" as const,
      id: m.id,
      name: m.title,
      priceSgd: m.price_sgd,
      unlimited: false as const,
      durationMonths: null,
      instructorBound: false as const,
    }));
}

/** One tier of a workshop, upcoming or ended, at the price in force when the form opened. */
export interface WorkshopChoice {
  /** `workshop:<tier id>`. */
  value: string;
  kind: "workshop";
  /** The tier's. */
  id: string;
  workshopId: string;
  /** "Workshop name · Tier". */
  name: string;
  priceSgd: string;
  /** When and where, as its second line. */
  detail: string;
  /** Why it can't be sold to this customer; null while it can. */
  unavailable: "Full" | "Already booked" | null;
  unlimited: false;
  durationMonths: null;
  instructorBound: false;
}

export type SaleChoice = PackageChoice | MerchChoice | WorkshopChoice;

/** Every tier of these workshops, in the order they came. A tier the customer can't be sold stays in the list. */
export function workshopChoices(
  timezone: string,
  workshops: readonly PricedWorkshop[],
  now: number = Date.now(),
): WorkshopChoice[] {
  return workshops.flatMap((w) =>
    w.tiers.map((t) => ({
      value: `workshop:${t.id}`,
      kind: "workshop" as const,
      id: t.id,
      workshopId: w.id,
      name: `${w.name} · ${t.name}`,
      priceSgd: t.price_sgd,
      // The days this tier covers, which may be fewer than the workshop's.
      // An ended one can still be picked; its line says it has passed.
      detail: `${t.ends_at && new Date(t.ends_at).getTime() <= now ? "Passed · " : ""}${workshopDates(timezone, t)} · ${w.location_name}`,
      unavailable: w.already_booked ? ("Already booked" as const) : t.places_left === 0 ? ("Full" as const) : null,
      unlimited: false as const,
      durationMonths: null,
      instructorBound: false as const,
    })),
  );
}

const GROUP: Record<SaleChoice["kind"], string> = {
  class: "Class packages",
  pt: "Private training",
  merch: "Merch",
  workshop: "Workshops & retreats",
};

/** A choice as the picker lists it: the name left, the price right, and a workshop's dates beneath. */
export function saleOption(c: SaleChoice): SelectMenuOption {
  const option = { value: c.value, label: c.name, group: GROUP[c.kind] };
  if (c.kind !== "workshop") return { ...option, trailing: formatSgd(Number(c.priceSgd)) };
  return {
    ...option,
    trailing: tierPrice(c.priceSgd),
    detail: c.unavailable ? `${c.unavailable} · ${c.detail}` : c.detail,
    disabled: c.unavailable !== null,
  };
}

export interface AddPackageForm {
  requestId: string;
  chosen: SaleChoice | null;
  /** As typed. */
  price: string;
  /** Null until staff pick one: a sale is never filed under a method nobody chose. */
  method: StaffSaleMethod | null;
  /** `customer` or a staff id; empty until staff pick one, for the same reason. */
  processedBy: string;
  note: string;
  locationId: string;
  crossLocation: boolean;
  /** The studio's Add-On rate per month; null when it could not be read. */
  crossLocationRateSgd: string | null;
  instructorId: string;
}

interface StaffSalePayload {
  request_id: string;
  price_sgd: string;
  /** What the form showed and staff took, Add-On included: the backend refuses a sale that no longer comes to it. */
  total_sgd: string;
  payment_method: StaffSaleMethod;
  processed_by: string;
  note: string | null;
}

export interface AddPackagePayload extends StaffSalePayload {
  package_kind: "class" | "pt";
  package_id: string;
  location_id: string | null;
  cross_location: boolean;
  instructor_id: string | null;
}

export interface SellMerchPayload extends StaffSalePayload {
  merch_id: string;
}

export interface SellWorkshopPayload extends StaffSalePayload {
  workshop_id: string;
  workshop_tier_id: string;
  /** Staff were shown the booking it overlaps, and chose to go on. */
  allow_clash?: true;
}

export type SalePayload = AddPackagePayload | SellMerchPayload | SellWorkshopPayload;

export const isWorkshopSale = (p: SalePayload): p is SellWorkshopPayload => "workshop_id" in p;

/** Where a sale is sent, under the customer's own address, and what staff are told once it is. */
export function saleRequest(p: SalePayload): { path: "packages" | "merch-orders" | "workshop-bookings"; done: string } {
  if (isWorkshopSale(p)) {
    return { path: "workshop-bookings", done: "Workshop place booked. The receipt is in the customer’s account." };
  }
  if ("merch_id" in p) return { path: "merch-orders", done: "Merch added. The receipt is in the customer’s account." };
  return { path: "packages", done: "Package added. The receipt is in the customer’s account." };
}

/** The button that sends the form. `clash` is a workshop place warned of and not yet added. */
export function submitLabel(chosen: SaleChoice | null, clash: boolean): string {
  if (clash) return "Add anyway";
  if (!chosen) return "Add sale";
  if (chosen.kind === "workshop") return "Add and book place";
  return chosen.kind === "merch" ? "Add merch" : "Add package";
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
export function addPackagePayload(f: AddPackageForm): SalePayload | null {
  const { gift, totalSgd, noteRequired } = addPackageSummary(f);
  const method = gift ? "gift" : f.method;
  const note = f.note.trim();
  if (!f.chosen || !method || !f.processedBy || totalSgd === null) return null;
  if (noteRequired && !note) return null;
  const sale: StaffSalePayload = {
    request_id: f.requestId,
    price_sgd: gift ? "0.00" : sgd(priceCents(f.price)!),
    total_sgd: totalSgd,
    payment_method: method,
    processed_by: f.processedBy,
    note: note || null,
  };
  if (f.chosen.kind === "workshop") {
    return f.chosen.unavailable ? null : { ...sale, workshop_id: f.chosen.workshopId, workshop_tier_id: f.chosen.id };
  }
  if (f.chosen.kind === "merch") return { ...sale, merch_id: f.chosen.id };
  if (f.chosen.unlimited && !f.locationId) return null;
  if (f.chosen.instructorBound && !f.instructorId) return null;
  return {
    ...sale,
    package_kind: f.chosen.kind,
    package_id: f.chosen.id,
    location_id: f.chosen.unlimited ? f.locationId : null,
    cross_location: f.chosen.unlimited && f.crossLocation,
    instructor_id: f.chosen.instructorBound ? f.instructorId : null,
  };
}
