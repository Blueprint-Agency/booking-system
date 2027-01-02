/** Which products a Promo Code's form saves. */
export interface ProductRef {
  product_type: "class_package" | "pt_package" | "workshop";
  product_id: string;
}

export const productKey = (p: ProductRef) => `${p.product_type}:${p.product_id}`;

/** The products the code names that the form can't list: archived or cancelled since. */
export function offSaleProducts(named: readonly ProductRef[], offered: readonly ProductRef[]): ProductRef[] {
  const listed = new Set(offered.map(productKey));
  return named.filter((p) => !listed.has(productKey(p)));
}

/**
 * What a save sends: the ticked products, and any off sale still ticked out of
 * sight, so the code covers one again if it comes back (PRM-35).
 */
export function scopeToSave(
  ticked: ReadonlySet<string>,
  named: readonly ProductRef[],
  offered: readonly ProductRef[],
): ProductRef[] {
  return [...offered, ...offSaleProducts(named, offered)]
    .filter((p) => ticked.has(productKey(p)))
    .map(({ product_type, product_id }) => ({ product_type, product_id }));
}
