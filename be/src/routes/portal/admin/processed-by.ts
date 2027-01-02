import { z } from 'zod'
import { CUSTOMER } from '../../../services/billing/sale-processor'

const message = { message: 'Sold by must be the customer or someone on your staff.' }

/**
 * Who sold a sale, as the portal sends it: `customer`, or a staff id.
 * Optional here, because the service refuses a sale without it in words that
 * also tell a portal from before the form asked to reload.
 */
export const processedByField = z
  .union([z.literal(CUSTOMER), z.string().uuid(message).toLowerCase()], message)
  .nullish()
