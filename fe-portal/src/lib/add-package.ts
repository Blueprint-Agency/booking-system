/**
 * The Add package form's choices, arithmetic and what it sends, kept pure so it
 * can be tested. It sells a package or a workshop place. The backend decides
 * every rule (`packages/staff-sale.ts`, `workshops/staff-sale.ts`); this only
 * saves staff a round trip to hear one.
 */
import type { SelectMenuOption } from "./select-menu";
import { formatSgd } from "./formatters";
import { tierPrice, workshopDates, type PricedWorkshop } from "./workshop-prices";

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

/** One tier of an upcoming workshop, at the price in force when the form opened. */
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

export type SaleChoice = PackageChoice | WorkshopChoice;

/** Every tier of these workshops, in the order they came. A tier the customer can't be sold stays in the list. */
export function workshopChoices(timezone: string, workshops: readonly PricedWorkshop[]): WorkshopChoice[] {
  return workshops.flatMap((w) =>
    w.tiers.map((t) => ({
      value: `workshop:${t.id}`,
      kind: "workshop" as const,
      id: t.id,
      workshopId: w.id,
      name: `${w.name} · ${t.name}`,
      priceSgd: t.price_sgd,
      // The days this tier covers, which may be fewer than the workshop's.
      detail: `${workshopDates(timezone, t)} · ${w.location_name}`,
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
  note: string | null;
}

export interface AddPackagePayload extends StaffSalePayload {
  package_kind: "class" | "pt";
  package_id: string;
  location_id: string | null;
  cross_location: boolean;
  instructor_id: string | null;
}

export interface SellWorkshopPayload extends StaffSalePayload {
  workshop_id: string;
  workshop_tier_id: string;
  /** Staff were shown the booking it overlaps, and chose to go on. */
  allow_clash?: true;
}

export type SalePayload = AddPackagePayload | SellWorkshopPayload;

export const isWorkshopSale = (p: SalePayload): p is SellWorkshopPayload => "workshop_id" in p;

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
  if (!f.chosen || !method || totalSgd === null) return null;
  if (noteRequired && !note) return null;
  const sale: StaffSalePayload = {
    request_id: f.requestId,
    price_sgd: gift ? "0.00" : sgd(priceCents(f.price)!),
    total_sgd: totalSgd,
    payment_method: method,
    note: note || null,
  };
  if (f.chosen.kind === "workshop") {
    return f.chosen.unavailable ? null : { ...sale, workshop_id: f.chosen.workshopId, workshop_tier_id: f.chosen.id };
  }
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
