/**
 * Finding one paid workshop place on a member's page. A place sold here is
 * linked to by its purchase, like everything else on that page. One paid for
 * before the studio came to the platform has no purchase until it is marked
 * refunded, so its link names the booking instead.
 */

/** What a link names a workshop place by, and what its row is found by. */
export const workshopPlaceKey = (w: { purchase_id: string | null; booking_id: string }): string =>
  w.purchase_id ?? w.booking_id;

/** The `?booking=` of such a link, or null. */
export const bookingParam = (search: string): string | null => new URLSearchParams(search).get("booking");

/** The member's page, opened on a ticket Finance says is not refunded. */
export const ticketHref = (p: { client_id: string; purchase_id: string | null; booking_id?: string }): string =>
  `/admin/customers/${p.client_id}?${p.purchase_id ? `purchase=${p.purchase_id}` : `booking=${p.booking_id}`}`;
