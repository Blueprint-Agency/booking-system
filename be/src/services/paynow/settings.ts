/**
 * How a studio takes PayNow itself: its switch, its QR, and who a member
 * messages once they have paid. Rows the studio owns, set by its admin on the
 * PayNow page. Nothing here is a constant except the wording a studio has not
 * replaced yet.
 */
import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { db } from '../../db'
import { tenantPaynowSettings } from '../../db/schema/paynow'
import { tenantSettings } from '../../db/schema/tenancy'
import { IMAGE_EXTENSIONS } from '../../lib/image-types'
import { tenantKey } from '../../lib/object-key'
import { deleteUnreferencedObject, publicObjectUrl, putObject, r2Bucket } from '../../lib/r2'
import { AppError, BadRequestError } from '../../shared/errors'
import { forgetPicture } from '../profile-pictures/pictures'
import { cleanMessage, cleanWhatsappNumber, DEFAULT_WHATSAPP_MESSAGE } from './message'

export interface PaynowSettings {
  enabled: boolean
  qrUrl: string | null
  whatsappNumber: string | null
  /** The message as members will send it: the studio's own, or the default. */
  whatsappMessage: string
}

export const PAYNOW_QR_MAX_BYTES = 5 * 1024 * 1024
export const PAYNOW_QR_TOO_LARGE = `A PayNow QR picture can be at most ${PAYNOW_QR_MAX_BYTES / (1024 * 1024)}MB.`

async function settingsRow(tenantId: string) {
  const [row] = await db
    .select()
    .from(tenantPaynowSettings)
    .where(eq(tenantPaynowSettings.tenantId, tenantId))
    .limit(1)
  return row ?? null
}

/** The studio's settings row, made if it has none, held for the rest of the transaction. */
async function lockSettings(tenantId: string) {
  await db.insert(tenantPaynowSettings).values({ tenantId }).onConflictDoNothing()
  const [row] = await db
    .select()
    .from(tenantPaynowSettings)
    .where(eq(tenantPaynowSettings.tenantId, tenantId))
    .for('update')
  return row!
}

/** The WhatsApp number the studio already publishes to its members, offered until it sets one here. */
async function contactNumber(tenantId: string): Promise<string | null> {
  const [row] = await db
    .select({ copy: tenantSettings.copy })
    .from(tenantSettings)
    .where(eq(tenantSettings.tenantId, tenantId))
    .limit(1)
  const published = (row?.copy as Record<string, unknown> | null)?.['contact.whatsapp']
  return typeof published === 'string' ? published.replace(/\D/g, '') || null : null
}

/** The settings as the admin's form shows them. */
export async function readPaynowSettings(tenantId: string): Promise<PaynowSettings> {
  const row = await settingsRow(tenantId)
  return {
    enabled: row?.enabled ?? false,
    qrUrl: publicObjectUrl(row?.qrR2Key),
    whatsappNumber: row?.whatsappNumber ?? (await contactNumber(tenantId)),
    whatsappMessage: row?.whatsappMessage ?? DEFAULT_WHATSAPP_MESSAGE,
  }
}

/** What a member is shown: the QR to pay and who to message. */
export interface PaynowPayee {
  qrUrl: string
  whatsappNumber: string
  whatsappMessage: string
}

/**
 * The studio's PayNow as it stands, or null while a member cannot use it:
 * no QR to show, or nobody to message. Whether the studio offers it at a new
 * checkout is `paynowOffered`; a payment already begun reads this, so
 * switching PayNow off does not strand a member half-way through paying.
 */
export async function paynowPayee(tenantId: string): Promise<PaynowPayee | null> {
  const row = await settingsRow(tenantId)
  const qrUrl = publicObjectUrl(row?.qrR2Key)
  if (!row || !qrUrl || !row.whatsappNumber) return null
  return { qrUrl, whatsappNumber: row.whatsappNumber, whatsappMessage: row.whatsappMessage ?? DEFAULT_WHATSAPP_MESSAGE }
}

/** May a member choose PayNow at checkout? */
export async function paynowOffered(tenantId: string): Promise<boolean> {
  const row = await settingsRow(tenantId)
  return Boolean(row?.enabled && row.whatsappNumber && publicObjectUrl(row.qrR2Key))
}

/**
 * Save the switch, the number and the message. PayNow cannot be on without a
 * QR and a number: members would be sent to a page with nothing to pay.
 */
export async function savePaynowSettings(
  tenantId: string,
  input: { enabled: boolean; whatsappNumber: string | null; whatsappMessage: string | null },
  staffId: string,
): Promise<PaynowSettings> {
  const whatsappNumber = cleanWhatsappNumber(input.whatsappNumber)
  const whatsappMessage = cleanMessage(input.whatsappMessage)
  const row = await lockSettings(tenantId)
  if (input.enabled && !row.qrR2Key) {
    throw new BadRequestError('paynow_incomplete', { message: 'Upload your PayNow QR before you turn PayNow on.' })
  }
  if (input.enabled && !whatsappNumber) {
    throw new BadRequestError('paynow_incomplete', {
      message: 'Add the WhatsApp number members should message before you turn PayNow on.',
    })
  }
  await db
    .update(tenantPaynowSettings)
    .set({ enabled: input.enabled, whatsappNumber, whatsappMessage, updatedAt: new Date(), updatedByStaffId: staffId })
    .where(eq(tenantPaynowSettings.tenantId, tenantId))
  return readPaynowSettings(tenantId)
}

/**
 * Replace the studio's QR. Stored under a new random key every time, as a
 * Profile picture is: the CDN caches a picture for a day, and a member must
 * never be shown the QR of an account the studio has moved away from.
 */
export async function setPaynowQr(
  tenantId: string,
  file: { contentType: string; bytes: Uint8Array },
  staffId: string,
): Promise<PaynowSettings> {
  const extension = IMAGE_EXTENSIONS[file.contentType]
  if (!extension) {
    throw new BadRequestError('image_type_not_allowed', { message: 'A PayNow QR must be a JPG, PNG or WebP picture.' })
  }
  if (file.bytes.byteLength === 0) throw new BadRequestError('image_empty', { message: 'That file is empty.' })
  if (file.bytes.byteLength > PAYNOW_QR_MAX_BYTES) {
    throw new BadRequestError('image_too_large', { message: PAYNOW_QR_TOO_LARGE })
  }
  const key = tenantKey(tenantId, `paynow/${randomUUID()}.${extension}`)
  if (!r2Bucket() || !publicObjectUrl(key)) {
    throw new AppError(422, 'image_storage_unavailable', {
      message: 'Picture storage is not configured. Ask ReserveToday to set it up.',
    })
  }

  await putObject(key, file.bytes, file.contentType)
  try {
    const row = await lockSettings(tenantId)
    await db
      .update(tenantPaynowSettings)
      .set({ qrR2Key: key, updatedAt: new Date(), updatedByStaffId: staffId })
      .where(eq(tenantPaynowSettings.tenantId, tenantId))
    forgetPicture(tenantId, row.qrR2Key)
  } catch (err) {
    await deleteUnreferencedObject(tenantId, key, {
      message: 'paynow qr: removing an upload whose save failed',
      context: { key },
    })
    throw err
  }
  return readPaynowSettings(tenantId)
}
