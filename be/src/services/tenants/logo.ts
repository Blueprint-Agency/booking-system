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
import { deleteUnreferencedObject, publicObjectUrl, putObject, r2Bucket, readObject } from '../../lib/r2'
import { AppError, BadRequestError } from '../../shared/errors'
import { logger } from '../../shared/logger'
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
  const { key, url } = await storeLogo(tenantId, file)
  try {
    await saveLogoUrl(tenantId, url)
  } catch (err) {
    await discardLogo(tenantId, key)
    throw err
  }
  return url
}

/** Delete a stored logo no row came to point at. */
export const discardLogo = (tenantId: string, key: string): Promise<void> =>
  deleteUnreferencedObject(tenantId, key, {
    message: 'studio logo: removing an upload whose save failed',
    context: { key },
  })

/** Check a picture as a logo and store it in the studio's own folder. Nothing points at it yet. */
async function storeLogo(
  tenantId: string,
  file: { contentType: string; bytes: Uint8Array },
): Promise<{ key: string; url: string }> {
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
  return { key, url }
}

/** A logo's own key in its studio's folder, and nothing else that studio keeps there. */
const LOGO_KEY = /^t\/[0-9a-f-]{36}\/branding\/[\w-]+\.(png|jpe?g)$/i

/**
 * Copy a logo out of another studio's folder into this one's, for an archive
 * being imported: that file goes when that studio is deleted. The picture is
 * read from our own bucket by its key, never fetched from the address, so an
 * archive cannot send this server anywhere; an address on any other host, or of
 * any other file, is not read at all. It is held to an upload's rules.
 *
 * Null for whatever cannot be copied. The import goes on without a logo.
 */
export async function copyStudioLogo(tenantId: string, from: string): Promise<{ key: string; url: string } | null> {
  const host = publicObjectUrl('t/')?.slice(0, -'t/'.length)
  if (!host || !r2Bucket() || !from.startsWith(host)) return null
  const source = from.slice(host.length)
  if (!LOGO_KEY.test(source)) return null
  try {
    const bytes = await readObject(source, LOGO_MAX_BYTES)
    if (!bytes) return null
    // What it is, by its own first byte: `storeLogo` checks the rest of it.
    return await storeLogo(tenantId, { contentType: bytes[0] === 0xff ? 'image/jpeg' : 'image/png', bytes })
  } catch (err) {
    logger.warn({ tenantId, err }, 'tenant import: the logo could not be copied')
    return null
  }
}

/** Take the studio's logo down: its initials and name stand in again. */
export const removeStudioLogo = (tenantId: string): Promise<void> => saveLogoUrl(tenantId, null)
