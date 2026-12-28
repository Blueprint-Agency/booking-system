/**
 * A studio's logo: a row it owns (`tenant_settings.logo_url`), set by its admin
 * on the Business details page. Both apps, every email and every Receipt draw
 * it in place of the studio's initials or name.
 */
import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { afterCommit, db } from '../../db'
import { tenantSettings } from '../../db/schema/tenancy'
import { IMAGE_EXTENSIONS } from '../../lib/image-types'
import { tenantKey } from '../../lib/object-key'
import { deleteUnreferencedObject, publicObjectUrl, putObject, r2Bucket } from '../../lib/r2'
import { AppError, BadRequestError } from '../../shared/errors'
import { drawableLogo, LOGO_MAX_BYTES } from '../receipts/logo'
import { forgetCachedMailIdentity } from './mail-identity'
import { forgetCachedTenants } from './tenants'

export { LOGO_MAX_BYTES }
export const LOGO_TOO_LARGE = `A logo can be at most ${LOGO_MAX_BYTES / (1024 * 1024)}MB.`

/** No WebP: a Receipt PDF cannot draw one, and some mail apps cannot either. */
const LOGO_TYPES = new Set(['image/png', 'image/jpeg'])

/** Where the studio's logo is served from, or null when it has none. */
export async function readStudioLogo(tenantId: string): Promise<string | null> {
  const [row] = await db
    .select({ logoUrl: tenantSettings.logoUrl })
    .from(tenantSettings)
    .where(eq(tenantSettings.tenantId, tenantId))
    .limit(1)
  return row?.logoUrl?.trim() || null
}

async function saveLogoUrl(tenantId: string, logoUrl: string | null): Promise<void> {
  const columns = { logoUrl, updatedAt: new Date() }
  await db
    .insert(tenantSettings)
    // A studio with no row yet: migration 0115's trigger fills a blank Business name.
    .values({ tenantId, businessName: '', ...columns })
    .onConflictDoUpdate({ target: tenantSettings.tenantId, set: columns })
  // Once committed, as `saveBusinessDetails` does it: the apps and the next email read these.
  afterCommit(() => {
    forgetCachedMailIdentity(tenantId)
    forgetCachedTenants()
  })
}

/**
 * Replace the studio's logo. Stored under a new random key every time, because
 * the CDN caches a picture for a day. The one it replaces is left where it is:
 * emails already sent point at it.
 */
export async function setStudioLogo(
  tenantId: string,
  file: { contentType: string; bytes: Uint8Array },
): Promise<string> {
  if (!LOGO_TYPES.has(file.contentType)) {
    throw new BadRequestError('image_type_not_allowed', { message: 'A logo must be a PNG or JPG picture.' })
  }
  if (file.bytes.byteLength === 0) throw new BadRequestError('image_empty', { message: 'That file is empty.' })
  if (file.bytes.byteLength > LOGO_MAX_BYTES) throw new BadRequestError('image_too_large', { message: LOGO_TOO_LARGE })
  // Refused here, where the admin can pick another, rather than left off every Receipt without a word.
  if (!drawableLogo(Buffer.from(file.bytes))) {
    throw new BadRequestError('image_type_not_allowed', {
      message: 'That picture can’t be read. Save it again as a PNG of at most 2 million pixels (2000 × 1000, say) or a JPG no larger than 4096 × 4096, and retry.',
    })
  }
  const key = tenantKey(tenantId, `branding/logo-${randomUUID()}.${IMAGE_EXTENSIONS[file.contentType]}`)
  const url = publicObjectUrl(key)
  if (!r2Bucket() || !url) {
    throw new AppError(422, 'image_storage_unavailable', {
      message: 'Picture storage is not configured. Ask ReserveToday to set it up.',
    })
  }

  await putObject(key, file.bytes, file.contentType)
  try {
    await saveLogoUrl(tenantId, url)
  } catch (err) {
    await deleteUnreferencedObject(tenantId, key, {
      message: 'studio logo: removing an upload whose save failed',
      context: { key },
    })
    throw err
  }
  return url
}

/** Take the studio's logo down: its initials and name stand in again. */
export const removeStudioLogo = (tenantId: string): Promise<void> => saveLogoUrl(tenantId, null)
