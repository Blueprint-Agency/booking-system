import { inTenantContext } from './harness'

/**
 * A free package with no sale behind it: what an admin gave before gifts were
 * sales, and what a Mindbody import still brings over. The portal makes no more
 * of them (`services/packages/staff-sale.ts`), but members hold them, and Remove
 * is still theirs.
 */
export async function giveFreePackage(
  tenantId: string,
  given: {
    clientId: string
    packageKind: 'class' | 'pt'
    packageId: string
    locationId?: string
    crossLocation?: boolean
    instructorId?: string
  },
): Promise<string> {
  const { grantPackage } = inTenantContext(await import('../services/packages/purchase'))
  const { crossLocation, ...rest } = given
  const { clientPackageId } = await grantPackage(tenantId, {
    ...rest,
    purchaseId: null,
    amountSgd: '0.00',
    crossLocationPaidSgd: crossLocation ? '0.00' : null,
    complimentary: true,
  })
  return clientPackageId
}
