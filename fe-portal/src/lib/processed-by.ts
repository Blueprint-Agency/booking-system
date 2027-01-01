/**
 * Who conducted a sale: the customer, or somebody on the staff. What the pickers
 * and Finance's filter offer, and the calls that read and change it. The backend
 * decides who may be chosen and what a sale nobody was chosen for reads as
 * (be/src/services/billing/sale-processor.ts).
 */
import { ApiError, type Api } from "./api";
import type { SelectMenuOption } from "./select-menu";

/** The customer, where a staff member's id would say anyone else. */
export const CUSTOMER = "customer";
/** The filter's value for a sale nobody is recorded for. */
export const NOT_SET = "not_set";

export interface ProcessedBy {
  by: "customer" | "staff" | "not_set";
  staff_id: string | null;
  /** As the screen and the CSV say it: a name, or "Not set". */
  name: string;
  /** The row a change is made to. Opaque here: it is sent back as it came. */
  sale: { of: string; id: string };
}

export interface Processor {
  id: string;
  name: string;
  /** No longer on the staff. */
  left: boolean;
  /** Some sale names them. */
  has_sales: boolean;
}

export const fetchProcessors = async (api: Api): Promise<Processor[]> =>
  (await api.get<{ staff: Processor[] }>("/portal/admin/finance/processors")).staff;

export interface SaleDetails {
  /** Who typed in a sale staff added. */
  added_by: string | null;
  /** Who confirmed the money of a sale paid by PayNow in the app. */
  paynow_confirmed_by: string | null;
}

const salePath = ({ sale }: ProcessedBy) => `/portal/admin/finance/sales/${sale.of}/${sale.id}`;

export const fetchSaleDetails = (api: Api, p: ProcessedBy) => api.get<SaleDetails>(salePath(p));

/** Saves the choice, and answers what the sale now says. */
export async function saveProcessedBy(api: Api, p: ProcessedBy, chosen: string, customerName: string): Promise<ProcessedBy> {
  const { processed_by: now } = await api.put<{ processed_by: ProcessedBy }>(`${salePath(p)}/processed-by`, { processed_by: chosen });
  return now.by === "customer" ? { ...now, name: customerName } : now;
}

/** Why a change did not save, in the server's words where it has some. */
export function processedByFailure(err: unknown): string {
  const body = err instanceof ApiError ? (err.body as { message?: unknown } | null) : null;
  return typeof body?.message === "string" ? body.message : "Couldn’t save who conducted this sale. Try again.";
}

/** The picker's value for what is recorded now: empty while nothing is. */
export const chosenNow = (p: ProcessedBy): string => (p.by === "customer" ? CUSTOMER : (p.staff_id ?? ""));

const inGroup = (group: string, staff: readonly Processor[]): SelectMenuOption[] =>
  staff.map((s) => ({ value: s.id, label: s.name, group }));

const LEFT = "No longer on staff";

/**
 * Whom a sale may be conducted by: its customer first, then the staff. Somebody
 * who has left is offered only for a sale already made, which may be from their time.
 */
export function processorOptions(
  customerName: string,
  staff: readonly Processor[],
  { past = false }: { past?: boolean } = {},
): SelectMenuOption[] {
  return [
    { value: CUSTOMER, label: customerName, group: "Customer" },
    ...inGroup("Staff", staff.filter((s) => !s.left)),
    ...(past ? inGroup(LEFT, staff.filter((s) => s.left)) : []),
  ];
}

/** Finance's filter: any customer, each of the staff, those who left and have sales, and the sales nobody is recorded for. */
export function processorFilterOptions(staff: readonly Processor[]): SelectMenuOption[] {
  return [
    { value: CUSTOMER, label: "Customer" },
    ...inGroup("Staff", staff.filter((s) => !s.left)),
    ...inGroup(LEFT, staff.filter((s) => s.left && s.has_sales)),
    { value: NOT_SET, label: "Not set", group: "Other" },
  ];
}
