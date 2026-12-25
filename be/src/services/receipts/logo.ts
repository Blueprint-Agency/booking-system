/**
 * The studio's logo, fetched to draw on a Receipt PDF.
 *
 * **Never the reason a PDF fails.** Whatever goes wrong — no logo, an address
 * that is not one, a host that refuses, answers late or never, a page that is
 * not an image, an image PDFKit could not draw — the answer is `null`, and the
 * Receipt shows the studio's name alone. Only PNG and JPEG are taken, the two
 * formats PDFKit can draw.
 */
import { inflateSync } from 'node:zlib'
import { outbound } from '../../lib/outbound'
import { logger } from '../../shared/logger'

/** Bigger than any logo needs to be, small enough to hold in memory per request. An upload is held to it too. */
export const LOGO_MAX_BYTES = 2 * 1024 * 1024
/** Width × height: a logo drawn 160 points wide needs nowhere near this many. */
const MAX_LOGO_PIXELS = 4096 * 4096

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

/** The logo's bytes, ready to draw, or null to go without. */
export async function studioLogo(url: string | null): Promise<Buffer | null> {
  if (!url) return null
  let target: URL
  try {
    target = new URL(url)
  } catch {
    return null
  }
  if (target.protocol !== 'https:' && target.protocol !== 'http:') return null

  let bytes: Buffer
  try {
    // The outbound door logs how each try ended; a failure is not retried,
    // because a member is waiting on the download.
    bytes = await outbound('logo', 'fetch', signal => fetchCapped(target, signal))
  } catch {
    return null
  }
  if (!drawableLogo(bytes)) {
    logger.warn({ host: target.host, bytes: bytes.length }, 'studio logo is not a PNG or JPEG PDFKit can draw')
    return null
  }
  return bytes
}

async function fetchCapped(url: URL, signal: AbortSignal): Promise<Buffer> {
  const res = await fetch(url, { signal, redirect: 'follow' })
  if (!res.ok || !res.body) {
    await res.body?.cancel()
    throw Object.assign(new Error(`logo host answered ${res.status}`), { statusCode: res.status })
  }
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of res.body) {
    size += chunk.byteLength
    if (size > LOGO_MAX_BYTES) {
      await res.body.cancel().catch(() => {})
      throw new Error(`logo is over ${LOGO_MAX_BYTES} bytes`)
    }
    chunks.push(Buffer.from(chunk))
  }
  return Buffer.concat(chunks)
}

/**
 * Whether a JPEG is all there: a frame header giving its size, within the pixel
 * limit, a scan after it, and the marker that ends the picture. A file cut
 * short, or something else wearing a JPEG's first bytes, has not got all three.
 */
function wholeJpeg(bytes: Buffer): boolean {
  let sized = false
  for (let at = 2; at + 4 <= bytes.length && bytes[at] === 0xff; ) {
    const marker = bytes[at + 1]!
    // Fill bytes may pad the space before a marker.
    if (marker === 0xff) {
      at += 1
      continue
    }
    // The scan: compressed data from here to the end marker.
    if (marker === 0xda) return sized && bytes.lastIndexOf(Buffer.from([0xff, 0xd9])) > at
    // SOF0–SOF15, less the three in that range that are not frame headers.
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      if (at + 9 > bytes.length) return false
      const pixels = bytes.readUInt16BE(at + 5) * bytes.readUInt16BE(at + 7)
      if (pixels === 0 || pixels > MAX_LOGO_PIXELS) return false
      sized = true
    }
    at += 2 + bytes.readUInt16BE(at + 2)
  }
  return false
}

/**
 * Whether PDFKit can draw it without failing. A PNG is inflated here first:
 * PDFKit decodes one in a callback that throws where nothing can catch it, so a
 * damaged PNG must never reach it.
 */
export function drawableLogo(bytes: Buffer): boolean {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return wholeJpeg(bytes)
  if (!bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return false
  try {
    const idat: Buffer[] = []
    let width = 0
    let height = 0
    for (let at = 8; at + 8 <= bytes.length; ) {
      const length = bytes.readUInt32BE(at)
      const type = bytes.toString('latin1', at + 4, at + 8)
      const data = bytes.subarray(at + 8, at + 8 + length)
      if (data.length !== length) return false
      if (type === 'IHDR') {
        width = data.readUInt32BE(0)
        height = data.readUInt32BE(4)
      }
      if (type === 'IDAT') idat.push(data)
      if (type === 'IEND') break
      at += 12 + length
    }
    if (width === 0 || height === 0 || width * height > MAX_LOGO_PIXELS || idat.length === 0) return false
    // At most eight bytes a pixel (16-bit RGBA) and a filter byte a row: more
    // than that is not this image, and is not inflated into memory.
    inflateSync(Buffer.concat(idat), { maxOutputLength: width * height * 8 + height })
    return true
  } catch {
    return false
  }
}
