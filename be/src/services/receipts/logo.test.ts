import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { describe, test } from 'node:test'
import { deflateSync } from 'node:zlib'
import PDFDocument from 'pdfkit'
import { withEnv } from '../../test/with-env'
import { drawableLogo, isPublicAddress, LOGO_MAX_PIXELS, studioLogo } from './logo'

/**
 * Which logos a Receipt PDF takes, and where it fetches one from. Written from
 * the INV rows of the Scenario Inventory (`docs/md/test-scenarios.md`).
 */

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

/** One PNG chunk. The checksum is left blank: neither PDFKit nor the check reads it. */
function chunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  return Buffer.concat([length, Buffer.from(type, 'latin1'), data, Buffer.alloc(4)])
}

const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }
const FORMATS: { colour: number; depths: number[] }[] = [
  { colour: 0, depths: [1, 2, 4, 8, 16] },
  { colour: 2, depths: [8, 16] },
  { colour: 3, depths: [1, 2, 4, 8] },
  { colour: 4, depths: [8, 16] },
  { colour: 6, depths: [8, 16] },
]
/** Adam7: where each pass starts and how far it steps. */
const PASSES = [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]] as const

type Png = {
  width?: number
  height?: number
  depth?: number
  colour?: number
  interlace?: number
  compression?: number
  filterMethod?: number
  /** The filter byte of row `n`, counted through every pass. */
  filter?: (n: number) => number
  /** Bytes added to the pixel data, or taken off when negative. */
  extra?: number
  palette?: Buffer | null
  transparency?: Buffer | null
  end?: boolean
}

/** A PNG, whole unless told otherwise. */
function png(o: Png = {}): Buffer {
  const { width = 8, height = 8, depth = 8, colour = 6, interlace = 0, extra = 0 } = o
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header.set([depth, colour, o.compression ?? 0, o.filterMethod ?? 0, interlace], 8)

  const rows: Buffer[] = []
  for (const [x, y, dx, dy] of interlace === 1 ? PASSES : [[0, 0, 1, 1] as const]) {
    const w = Math.ceil((width - x) / dx)
    const h = Math.ceil((height - y) / dy)
    if (w <= 0 || h <= 0) continue
    for (let row = 0; row < h; row++) {
      const line = Buffer.alloc(1 + Math.ceil((w * depth * (CHANNELS[colour] ?? 1)) / 8), 0x55)
      line[0] = o.filter ? o.filter(rows.length) : rows.length % 5
      rows.push(line)
    }
  }
  let pixels = Buffer.concat(rows)
  if (extra > 0) pixels = Buffer.concat([pixels, Buffer.alloc(extra)])
  if (extra < 0) pixels = pixels.subarray(0, extra)

  const palette = o.palette === undefined ? (colour === 3 ? Buffer.alloc(6, 0x40) : null) : o.palette
  return Buffer.concat([
    SIGNATURE,
    chunk('IHDR', header),
    ...(palette ? [chunk('PLTE', palette)] : []),
    ...(o.transparency ? [chunk('tRNS', o.transparency)] : []),
    chunk('IDAT', deflateSync(pixels)),
    ...(o.end === false ? [] : [chunk('IEND', Buffer.alloc(0))]),
  ])
}

/** The transparency chunk a colour type may carry. */
const transparencyFor = (colour: number): Buffer | null =>
  colour === 0 ? Buffer.from([0, 1]) : colour === 2 ? Buffer.from([0, 1, 0, 1, 0, 1]) : colour === 3 ? Buffer.from([0]) : null

test('INV-115 every kind of PNG the check takes is drawn, and nothing fails after the drawing has returned', async () => {
  const pdf = new PDFDocument()
  const done = new Promise<void>((resolve, reject) => pdf.on('end', resolve).on('error', reject))
  pdf.on('data', () => {})
  let taken = 0
  for (const { colour, depths } of FORMATS) {
    for (const depth of depths) {
      for (const interlace of [0, 1]) {
        for (const transparency of [null, transparencyFor(colour)]) {
          for (const width of [1, 2, 3, 4, 5, 8, 9]) {
            for (const height of [1, 2, 3, 4, 5, 9]) {
              const logo = png({ width, height, depth, colour, interlace, transparency })
              if (!drawableLogo(logo)) {
                // PDFKit misreads an interlaced picture so narrow that a pass has no columns.
                assert.ok(interlace === 1 && width <= 4, `refused ${JSON.stringify({ width, height, depth, colour, interlace })}`)
                continue
              }
              pdf.image(logo, 0, 0, { width: 10 })
              taken++
            }
          }
        }
      }
    }
  }
  pdf.end()
  await done
  assert.ok(taken > 1000, `${taken} were taken`)
})

test('INV-115 a PNG that is not what its header says is not taken', () => {
  const refused: [string, Buffer][] = [
    ['a row whose filter is not one of the five', png({ filter: n => (n === 3 ? 5 : 0) })],
    ['the same in the last pass of an interlaced picture', png({ interlace: 1, filter: n => (n === 14 ? 9 : 0) })],
    ['a byte too many', png({ extra: 1 })],
    ['a byte too few', png({ extra: -1 })],
    ['interlaced, a byte too few', png({ interlace: 1, extra: -1 })],
    ['a bit depth its colour type does not have', png({ colour: 6, depth: 4 })],
    ['a palette at 16 bits', png({ colour: 3, depth: 16 })],
    ['a colour type there is not', png({ colour: 5 })],
    ['another compression', png({ compression: 1 })],
    ['another filter method', png({ filterMethod: 1 })],
    ['another interlace', png({ interlace: 2 })],
    ['a palette picture with no palette', png({ colour: 3, palette: null })],
    ['a palette that is not whole colours', png({ colour: 3, palette: Buffer.alloc(7) })],
    ['more transparency than palette', png({ colour: 3, transparency: Buffer.alloc(3) })],
    ['transparency beside an alpha channel', png({ colour: 6, transparency: Buffer.alloc(2) })],
    ['no end', png({ end: false })],
    ['no width', png({ width: 0 })],
    ['data before the header', Buffer.concat([SIGNATURE, chunk('IDAT', deflateSync(Buffer.alloc(9))), png().subarray(8)])],
  ]
  for (const [what, bytes] of refused) assert.equal(drawableLogo(bytes), false, what)
  assert.equal(drawableLogo(png()), true, 'the picture they were made from is taken')
})

test('INV-116 a PNG logo of up to two million pixels is taken, and a larger one is not', () => {
  assert.equal(LOGO_MAX_PIXELS, 2_000_000)
  assert.equal(drawableLogo(png({ width: 2000, height: 1000, colour: 0, depth: 1 })), true)
  assert.equal(drawableLogo(png({ width: 2000, height: 1001, colour: 0, depth: 1 })), false)
})

/** The parts of a JPEG the check and PDFKit read: a frame header with its size, a scan and the end. */
function jpeg(width: number, height: number): Buffer {
  const frame = Buffer.from([0xff, 0xc0, 0, 11, 8, 0, 0, 0, 0, 1, 1, 0x11, 0])
  frame.writeUInt16BE(height, 5)
  frame.writeUInt16BE(width, 7)
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    frame,
    Buffer.from([0xff, 0xda, 0, 8, 1, 1, 0, 0, 0x3f, 0, 0x55, 0x55, 0xff, 0xd9]),
  ])
}

test('INV-118 a JPEG logo of up to 4096 × 4096 is taken and drawn, and a larger one is not', async () => {
  const largest = jpeg(4096, 4096)
  assert.equal(drawableLogo(largest), true)
  assert.equal(drawableLogo(jpeg(3000, 2000)), true)
  assert.equal(drawableLogo(jpeg(4097, 4096)), false)

  const pdf = new PDFDocument()
  const chunks: Buffer[] = []
  const done = new Promise<void>((resolve, reject) => pdf.on('end', resolve).on('error', reject))
  pdf.on('data', (chunk: Buffer) => chunks.push(chunk))
  pdf.image(largest, 0, 0, { width: 150 })
  pdf.end()
  await done
  assert.ok(Buffer.concat(chunks).includes(largest), 'its bytes are in the PDF as they were')
})

test('INV-117 only an address on the public internet is one a logo is fetched from', () => {
  for (const address of ['1.1.1.1', '172.15.0.1', '172.32.0.1', '2606:4700::1111']) {
    assert.equal(isPublicAddress(address), true, address)
  }
  for (const address of [
    '0.0.0.0', '10.1.2.3', '100.64.0.1', '127.0.0.1', '169.254.169.254', '172.16.0.1', '172.31.255.255', '192.168.1.1',
    '198.18.0.1', '224.0.0.1', '255.255.255.255',
    '::', '::1', 'fe80::1', 'fc00::1', 'fd00:ec2::254', 'ff02::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '64:ff9b::7f00:1', '2002:7f00:1::',
    'not an address',
  ]) {
    assert.equal(isPublicAddress(address), false, address)
  }
})

/** A local host serving a logo, and one address that sends the caller on to it. */
async function withHost(run: (origin: string, asked: () => number) => Promise<void>): Promise<void> {
  let asked = 0
  const server = createServer((req, res) => {
    if (req.url === '/moved.png') return void res.writeHead(302, { Location: '/logo.png' }).end()
    res.writeHead(200, { 'Content-Type': 'image/png' }).end(png())
  })
  server.on('connection', () => asked++)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    await run(`127.0.0.1:${(server.address() as AddressInfo).port}`, () => asked)
  } finally {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
}

describe('fetching a logo on a developer’s machine', () => {
  test('INV-117 a logo on the local host is fetched, and one that answers with a redirect is not followed', async () => {
    await withHost(async host => {
      assert.deepEqual(await studioLogo(`http://${host}/logo.png`), png())
      assert.equal(await studioLogo(`http://${host}/moved.png`), null)
    })
  })
})

describe('fetching a logo on a server', () => {
  withEnv({ APP_ENV: 'staging' })

  test('INV-117 plain http and a host inside the network are refused before anything is sent to them', async () => {
    await withHost(async (host, asked) => {
      const port = host.split(':')[1]
      for (const url of [
        `http://${host}/logo.png`,
        `https://${host}/logo.png`,
        `https://localhost:${port}/logo.png`,
        `https://[::ffff:127.0.0.1]:${port}/logo.png`,
        `https://2130706433:${port}/logo.png`,
      ]) {
        assert.equal(await studioLogo(url), null, url)
      }
      assert.equal(asked(), 0, 'the host was never connected to')
    })
  })
})
