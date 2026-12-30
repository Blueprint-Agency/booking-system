import {
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
import { currentEnv } from '../env'
import { reportError } from '../shared/logger'
import { OFF_REQUEST_RETRY, outbound, VENDOR_DEADLINE_MS, type RetryPolicy } from './outbound'
import { tenantKey } from './object-key'

/**
 * Every network call on this client goes through `outbound`. A signed URL is
 * computed here, with no call to R2, so it does not.
 */
export const r2 = new S3Client({
  region: 'auto',
  endpoint: `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  // Short connect and socket timeouts, so a stalled bucket fails inside the
  // wrapper's deadline rather than past it. The wrapper retries when asked; the
  // SDK does not.
  requestHandler: {
    connectionTimeout: 3_000,
    socketTimeout: VENDOR_DEADLINE_MS.storage,
  },
  maxAttempts: 1,
  // R2 does not implement the SDK's flexible checksums. From @aws-sdk v3.729 the
  // default is `WHEN_SUPPORTED`, which signs the request and then adds
  // `x-amz-checksum-crc32` + `x-amz-sdk-checksum-algorithm` — R2 answers 403
  // SignatureDoesNotMatch. Cloudflare's documented setting for the S3 SDK.
  requestChecksumCalculation: 'WHEN_REQUIRED',
  responseChecksumValidation: 'WHEN_REQUIRED',
  // Read when a request is first signed, not when this module loads, so a test
  // that brings its own keys has them used. The SDK keeps what this returns.
  credentials: async () => ({
    accessKeyId: currentEnv('R2_ACCESS_KEY_ID')!,
    secretAccessKey: currentEnv('R2_SECRET_ACCESS_KEY')!,
  }),
})

/**
 * The one bucket. Workshop covers, instructor photos and Supporting Documents
 * all live here.
 *
 * It is served by `R2_PUBLIC_URL`, so ANYTHING written here is readable by
 * anyone who holds the object key — including a Supporting Document. The key is
 * the only thing standing between a health document and the public, which is why
 * `supportingDocumentKey` uses three UUIDs and why no read path serialises it. The
 * signed URL below still expires, but it guards nothing an unsigned URL would
 * not also reach.
 *
 * Optional, like the rest of the storage settings — an unconfigured deployment
 * refuses the upload at use-site rather than failing to boot. Callers check
 * this is set before calling either helper below.
 *
 * Read when used rather than at import (`currentEnv` in `src/env.ts`), as is
 * the public host below, so a test can set its own.
 */
export function r2Bucket(): string | undefined {
  return currentEnv('R2_BUCKET_NAME')
}

/** The unsigned, public URL of an object — null when there is no key or no
 *  configured public host. Every read path that serialises an R2 key to a
 *  client goes through this. */
export function publicObjectUrl(key: string | null | undefined): string | null {
  // Asked first: most rows of a list have no picture, and reading the setting validates it.
  if (!key) return null
  const publicUrl = currentEnv('R2_PUBLIC_URL')
  if (!publicUrl) return null
  return `${publicUrl.replace(/\/$/, '')}/${key.replace(/^\//, '')}`
}

export async function putObject(key: string, body: Uint8Array, contentType: string): Promise<void> {
  await outbound('storage', 'putObject', abortSignal =>
    r2.send(
      new PutObjectCommand({
        Bucket: r2Bucket(),
        Key: key,
        Body: body,
        ContentType: contentType,
      }),
      { abortSignal },
    ),
  )
}

/**
 * One object's bytes, or null for one larger than `maxBytes`, of which no more
 * than that is ever held. The whole read, body included, is inside the storage
 * deadline. Reads the bucket itself, never an address.
 */
export async function readObject(key: string, maxBytes: number): Promise<Buffer | null> {
  return outbound('storage', 'getObject', async abortSignal => {
    const object = await r2.send(new GetObjectCommand({ Bucket: r2Bucket(), Key: key }), { abortSignal })
    const body = object.Body as (AsyncIterable<Uint8Array> & { destroy?: () => void }) | undefined
    if ((object.ContentLength ?? 0) > maxBytes) {
      body?.destroy?.()
      return null
    }
    const chunks: Uint8Array[] = []
    let size = 0
    for await (const chunk of body ?? []) {
      size += chunk.byteLength
      if (size > maxBytes) return null
      chunks.push(chunk)
    }
    return Buffer.concat(chunks)
  })
}

/**
 * Delete one object of `tenantId`'s. A key outside that studio's folder is
 * refused rather than trusted, as `deleteObjectsUnder` refuses a prefix that
 * is not a folder; a key from before the prefix is refused too.
 */
export async function deleteObject(tenantId: string, key: string, options: { retry?: RetryPolicy } = {}): Promise<void> {
  const folder = tenantKey(tenantId, '')
  // Invariant: callers delete a key their own studio's row stored.
  if (!tenantId || !key.startsWith(folder) || key === folder) {
    throw new Error(`refusing to delete "${key}": it is not under "${folder}"`)
  }
  await outbound(
    'storage',
    'deleteObject',
    abortSignal => r2.send(new DeleteObjectCommand({ Bucket: r2Bucket(), Key: key }), { abortSignal }),
    options,
  )
}

/**
 * Delete an object no row points at any more: a refused or failed upload, or
 * the object a later one replaced. The first attempt is awaited, bounded by the
 * storage deadline (8 s), so a hung bucket delays the caller by up to that long.
 * Only the retries of a failed attempt run in the background, off the request,
 * and a delete that still fails after them is reported with `context`, which
 * names what it belonged to.
 */
export async function deleteUnreferencedObject(
  tenantId: string,
  key: string,
  failure: { message: string; context: Record<string, unknown> },
): Promise<void> {
  await deleteObject(tenantId, key).catch(() => {
    void deleteObject(tenantId, key, { retry: OFF_REQUEST_RETRY }).catch(err =>
      reportError(err, failure.message, failure.context),
    )
  })
}

/**
 * Delete every object whose key starts with `prefix`, a page at a time, and
 * return how many went. Used to take a deleted studio's uploads with it
 * (`t/<tenant id>/`, see `lib/object-key.ts`).
 *
 * The caller is responsible for the prefix being narrow: an empty or bucket-wide
 * prefix is refused here rather than trusted.
 */
export async function deleteObjectsUnder(prefix: string): Promise<number> {
  // Invariant: callers pass a tenant's own folder — never the bucket root.
  if (!prefix || !prefix.endsWith('/') || prefix === '/') {
    throw new Error(`refusing to delete under a prefix that is not a folder: "${prefix}"`)
  }
  let deleted = 0
  let token: string | undefined
  do {
    const page = await outbound('storage', 'listObjects', abortSignal =>
      r2.send(
        new ListObjectsV2Command({ Bucket: r2Bucket(), Prefix: prefix, ContinuationToken: token }),
        { abortSignal },
      ),
    )
    const keys = (page.Contents ?? []).flatMap(o => (o.Key ? [{ Key: o.Key }] : []))
    if (keys.length > 0) {
      await outbound('storage', 'deleteObjects', abortSignal =>
        r2.send(
          new DeleteObjectsCommand({ Bucket: r2Bucket(), Delete: { Objects: keys, Quiet: true } }),
          { abortSignal },
        ),
      )
      deleted += keys.length
    }
    token = page.IsTruncated ? page.NextContinuationToken : undefined
  } while (token)
  return deleted
}

/** A signed GET, valid for `expiresIn` seconds. Generated per request, never
 *  stored. On a public bucket this is a courtesy, not a boundary — see above. */
export function signedObjectUrl(key: string, expiresIn: number): Promise<string> {
  return getSignedUrl(r2, new GetObjectCommand({ Bucket: r2Bucket(), Key: key }), {
    expiresIn,
  })
}
