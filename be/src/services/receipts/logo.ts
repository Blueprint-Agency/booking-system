/**
 * The studio's logo, fetched to draw on a Receipt PDF.
 *
 * **Never the reason a PDF fails.** Whatever goes wrong — no logo, an address
 * that is not one, a host that refuses, answers late or never, a page that is
 * not an image, an image PDFKit could not draw — the answer is `null`, and the
 * Receipt shows the studio's name alone. Only PNG and JPEG are taken, the two
 * formats PDFKit can draw.
 *
 * A logo uploaded here is on our own CDN, but an imported studio's may be on
 * any host it named, so the address is held to rules rather than to one host:
 * https, an address on the public internet, and no redirect followed. A
 * developer's machine (`APP_ENV=development`) may use its own local host.
 */
import { lookup as resolve } from 'node:dns'
import { get as httpGet } from 'node:http'
import { get as httpsGet } from 'node:https'
import { BlockList, isIP, type LookupFunction } from 'node:net'
import { inflateSync } from 'node:zlib'
import { currentEnv } from '../../env'
import { outbound } from '../../lib/outbound'
import { logger } from '../../shared/logger'

/** Bigger than any logo needs to be, small enough to hold in memory per request. An upload is held to it too. */
export const LOGO_MAX_BYTES = 2 * 1024 * 1024
/**
 * Width × height of a PNG: a logo is drawn 150 points wide, and PDFKit unpacks
 * every pixel of a transparent one while other requests wait. An upload is held
 * to it too; a stored logo over it leaves the studio's name on the PDF.
 */
export const LOGO_MAX_PIXELS = 2_000_000
/** The same for a JPEG, which goes into the PDF as it is and is never unpacked here. */
export const LOGO_MAX_JPEG_PIXELS = 4096 * 4096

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
  const local = currentEnv('APP_ENV') === 'development'
  if (target.protocol !== 'https:' && !(local && target.protocol === 'http:')) return null
  // An address written out is never looked up, so it is judged here; a name is judged as it resolves.
  const host = target.hostname.replace(/^\[|\]$/g, '')
  if (!local && isIP(host) && !isPublicAddress(host)) return null

  let bytes: Buffer
  try {
    // The outbound door logs how each try ended; a failure is not retried,
    // because a member is waiting on the download.
    bytes = await outbound('logo', 'fetch', signal => fetchCapped(target, signal, local ? undefined : publicLookup))
  } catch {
    return null
  }
  if (!drawableLogo(bytes)) {
    logger.warn({ host: target.host, bytes: bytes.length }, 'studio logo is not a PNG or JPEG PDFKit can draw')
    return null
  }
  return bytes
}

/** Not the public internet: this network, this machine, and ranges set aside for no host. */
const reserved = new BlockList()
for (const [network, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) {
  reserved.addSubnet(network, prefix, 'ipv4')
}
/** Inside IPv6's public range, and still not a host's own: tunnels that carry an IPv4 address, and documentation. */
for (const [network, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) {
  reserved.addSubnet(network, prefix, 'ipv6')
}
/** The one block public IPv6 addresses are given out of. */
const publicIpv6 = new BlockList()
publicIpv6.addSubnet('2000::', 3, 'ipv6')

/** Whether an IP address is a host's on the public internet. */
export function isPublicAddress(address: string): boolean {
  const family = isIP(address)
  if (family === 4) return !reserved.check(address, 'ipv4')
  return family === 6 && publicIpv6.check(address, 'ipv6') && !reserved.check(address, 'ipv6')
}

/**
 * Resolve a host for the connection being opened, refusing one with any
 * address that is not public. The connection uses the addresses judged here,
 * so the name cannot resolve to another in between.
 */
const publicLookup: LookupFunction = (hostname, options, callback) => {
  resolve(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err, '', 0)
    const [first] = addresses
    if (!first || !addresses.every(a => isPublicAddress(a.address))) {
      return callback(new Error('logo host is not on the public internet'), '', 0)
    }
    if (options.all) return callback(null, addresses)
    callback(null, first.address, first.family)
  })
}

/** GET the logo. Anything but a 200 fails, a redirect included: `node:http` follows none. */
function fetchCapped(url: URL, signal: AbortSignal, lookup?: LookupFunction): Promise<Buffer> {
  const get = url.protocol === 'https:' ? httpsGet : httpGet
  return new Promise((resolveBytes, reject) => {
    const headers = { accept: 'image/png, image/jpeg', 'user-agent': 'ReserveToday' }
    const req = get(url, { signal, agent: false, headers, ...(lookup ? { lookup } : {}) }, res => {
      if (res.statusCode !== 200) {
        res.destroy()
        return reject(Object.assign(new Error(`logo host answered ${res.statusCode}`), { statusCode: res.statusCode }))
      }
      const chunks: Buffer[] = []
      let size = 0
      res.on('error', reject)
      res.on('data', (chunk: Buffer) => {
        size += chunk.byteLength
        if (size > LOGO_MAX_BYTES) return void res.destroy(new Error(`logo is over ${LOGO_MAX_BYTES} bytes`))
        chunks.push(chunk)
      })
      res.on('end', () => resolveBytes(Buffer.concat(chunks)))
    })
    req.on('error', reject)
  })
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
      if (pixels === 0 || pixels > LOGO_MAX_JPEG_PIXELS) return false
      sized = true
    }
    at += 2 + bytes.readUInt16BE(at + 2)
  }
  return false
}

/** The PNG colour types: how many numbers a pixel is, and the bits each may have. */
const PNG_COLOURS: Record<number, { channels: number; depths: number[] }> = {
  0: { channels: 1, depths: [1, 2, 4, 8, 16] },
  2: { channels: 3, depths: [8, 16] },
  3: { channels: 1, depths: [1, 2, 4, 8] },
  4: { channels: 2, depths: [8, 16] },
  6: { channels: 4, depths: [8, 16] },
}
const PALETTE = 3

type PngHeader = { width: number; height: number; colour: number; bitsPerPixel: number; interlaced: boolean }

/** What an `IHDR` says, or null when it is not one a PNG may have or the picture is too big. */
function pngHeader(data: Buffer): PngHeader | null {
  if (data.length !== 13) return null
  const width = data.readUInt32BE(0)
  const height = data.readUInt32BE(4)
  const [depth, colour, compression, filter, interlace] = data.subarray(8) as unknown as [number, number, number, number, number]
  const kind = PNG_COLOURS[colour]
  if (width === 0 || height === 0 || width * height > LOGO_MAX_PIXELS) return null
  if (!kind?.depths.includes(depth) || compression !== 0 || filter !== 0 || interlace > 1) return null
  return { width, height, colour, bitsPerPixel: depth * kind.channels, interlaced: interlace === 1 }
}

/** Adam7: the column and row each pass of an interlaced picture starts at, and how far it steps. */
const ADAM7 = [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]] as const

/**
 * The rows of the unpacked pixel data, a run of `count` rows of `bytes` each,
 * the filter byte included. Null for an interlaced picture so narrow that a
 * pass has no columns: the format leaves that pass out, PDFKit reads rows for it.
 */
function pngRows({ width, height, bitsPerPixel, interlaced }: PngHeader): { count: number; bytes: number }[] | null {
  const runs: { count: number; bytes: number }[] = []
  for (const [x, y, dx, dy] of interlaced ? ADAM7 : [[0, 0, 1, 1] as const]) {
    const columns = Math.ceil((width - x) / dx)
    const count = Math.ceil((height - y) / dy)
    if (count <= 0) continue
    if (columns <= 0) return null
    runs.push({ count, bytes: 1 + Math.ceil((columns * bitsPerPixel) / 8) })
  }
  return runs
}

/** Whether the pixel data is exactly the rows its header promises, each opening with one of the five filters. */
function wholePixels(header: PngHeader, packed: Buffer): boolean {
  const runs = pngRows(header)
  if (!runs) return false
  const expected = runs.reduce((n, run) => n + run.count * run.bytes, 0)
  // More than expected stops here, before it is all in memory.
  const pixels = inflateSync(packed, { maxOutputLength: expected })
  if (pixels.length !== expected) return false
  let at = 0
  for (const { count, bytes } of runs) {
    for (let row = 0; row < count; row++, at += bytes) if (pixels[at]! > 4) return false
  }
  return true
}

/** Whether a PNG's palette and transparency are the ones its colour type takes. */
function pngExtrasFit(colour: number, palette: Buffer | null, transparency: Buffer | null): boolean {
  if (palette && (palette.length === 0 || palette.length % 3 !== 0 || palette.length > 256 * 3)) return false
  if (colour === PALETTE && !palette) return false
  if (palette && (colour === 0 || colour === 4)) return false
  if (!transparency) return true
  if (colour === PALETTE) return transparency.length > 0 && transparency.length <= palette!.length / 3
  return transparency.length === (colour === 0 ? 2 : colour === 2 ? 6 : -1)
}

/**
 * Whether PDFKit can draw it without failing. A PNG is unpacked and measured
 * here first: PDFKit decodes one in a callback that throws where nothing can
 * catch it, so one it would not get through must never reach it.
 */
export function drawableLogo(bytes: Buffer): boolean {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return wholeJpeg(bytes)
  if (!bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return false
  try {
    let header: PngHeader | null = null
    let palette: Buffer | null = null
    let transparency: Buffer | null = null
    const idat: Buffer[] = []
    for (let at = 8; at + 8 <= bytes.length; ) {
      const length = bytes.readUInt32BE(at)
      const type = bytes.toString('latin1', at + 4, at + 8)
      const data = bytes.subarray(at + 8, at + 8 + length)
      if (data.length !== length) return false
      // The header comes first and once; the rest are read by what it says.
      if ((type === 'IHDR') !== (header === null)) return false
      if (type === 'IHDR') {
        header = pngHeader(data)
        if (!header) return false
      }
      if (type === 'PLTE') {
        if (palette || transparency || idat.length > 0) return false
        palette = data
      }
      if (type === 'tRNS') {
        if (transparency || idat.length > 0) return false
        transparency = data
      }
      if (type === 'IDAT') idat.push(data)
      if (type === 'IEND') {
        return pngExtrasFit(header!.colour, palette, transparency) && wholePixels(header!, Buffer.concat(idat))
      }
      at += 12 + length
    }
    return false
  } catch {
    return false
  }
}
