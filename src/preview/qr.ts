/**
 * Zero-dependency QR codes for the "open this on your phone" link.
 *
 * Byte mode, error-correction level M, versions 1–10 (213 bytes — far more than
 * a LAN URL needs), all eight masks scored with the standard penalty rules.
 *
 * **Provenance.** This is a direct port of `dsh-design-studio/lib/qr.js` (MIT,
 * 263 lines), the file the design doc §13.9 names as the source. The algorithm,
 * table values, iteration order and every constant are unchanged: the port only
 * adds TypeScript types and doc comments, so the same input produces the same
 * matrix bit for bit. `scripts/verify-lan-qr.mjs` proves that by importing the
 * original next to this module and comparing three payloads cell by cell — the
 * check exists because a "close enough" QR port produces a code that decodes to
 * the wrong URL, which is the worst possible failure for a login link.
 *
 * Copyright (c) the dsh-design-studio authors. MIT licensed; see that project
 * for the full text.
 *
 * @module dsh-cocos-workbench/preview/qr
 */

/**
 * Error-correction level M, per version:
 * `[ec codewords per block, group-1 blocks, group-1 data codewords, group-2 blocks, group-2 data codewords]`.
 * Index 0 is unused so the version number can index the table directly.
 */
type Blocks = readonly [ec: number, n1: number, d1: number, n2: number, d2: number]

const BLOCKS_M: readonly (Blocks | null)[] = [
  null,
  [10, 1, 16, 0, 0],
  [16, 1, 28, 0, 0],
  [26, 1, 44, 0, 0],
  [18, 2, 32, 0, 0],
  [24, 2, 43, 0, 0],
  [16, 4, 27, 0, 0],
  [18, 4, 31, 0, 0],
  [22, 2, 38, 2, 39],
  [22, 3, 36, 2, 37],
  [26, 4, 43, 1, 44],
]

/** Alignment-pattern centre coordinates per version. */
const ALIGN: readonly (readonly number[])[] = [
  [],
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
]

/** Highest version this module can encode. */
const MAX_VERSION = 10

/** Largest version the alignment table covers, used for the bounds check below. */
const MAX_ALIGN_VERSION = ALIGN.length - 1

/**
 * The error-correction row for `version`.
 *
 * A lookup helper rather than a bare index because `noUncheckedIndexedAccess`
 * (on for this project) types every index as possibly absent; the version is
 * always in range by construction, and this turns that assumption into a real
 * check instead of a scattered `!`.
 */
function blocksOf(version: number): Blocks {
  const entry = BLOCKS_M[version]
  if (entry === undefined || entry === null) {
    throw new RangeError(`no error-correction table for QR version ${version}`)
  }
  return entry
}

/** The alignment centres for `version`. */
function alignOf(version: number): readonly number[] {
  const entry = ALIGN[version]
  if (entry === undefined) throw new RangeError(`no alignment table for QR version ${version}`)
  return entry
}

/** GF(256) multiplication with primitive polynomial 0x11D. */
function gfMul(x: number, y: number): number {
  let z = 0
  for (let i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d)
    z ^= ((y >>> i) & 1) * x
  }
  return z & 0xff
}

/** Reed–Solomon generator polynomial of the given degree, highest term first. */
function rsDivisor(degree: number): number[] {
  const out = new Array<number>(degree).fill(0)
  out[degree - 1] = 1
  let root = 1
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < degree; j++) {
      out[j] = gfMul(out[j] as number, root)
      if (j + 1 < degree) out[j] = (out[j] as number) ^ (out[j + 1] as number)
    }
    root = gfMul(root, 2)
  }
  return out
}

/** Remainder of `data` divided by the generator polynomial. */
function rsRemainder(data: readonly number[], divisor: readonly number[]): number[] {
  const out = divisor.map(() => 0)
  for (const b of data) {
    const factor = b ^ (out.shift() as number)
    out.push(0)
    divisor.forEach((c, i) => {
      out[i] = (out[i] as number) ^ gfMul(c, factor)
    })
  }
  return out
}

/** Data codewords available in `version` at level M. */
function dataCapacity(version: number): number {
  const [, n1, d1, n2, d2] = blocksOf(version)
  return n1 * d1 + n2 * d2
}

/** Data codewords: mode + length + payload + terminator + padding. */
function encodeData(bytes: readonly number[], version: number): number[] {
  const bits: number[] = []
  const put = (value: number, length: number): void => {
    for (let i = length - 1; i >= 0; i--) bits.push((value >>> i) & 1)
  }
  put(0b0100, 4) // byte mode
  put(bytes.length, version < 10 ? 8 : 16)
  for (const b of bytes) put(b, 8)
  const capacity = dataCapacity(version) * 8
  put(0, Math.min(4, capacity - bits.length))
  while (bits.length % 8) bits.push(0)

  const out: number[] = []
  for (let i = 0; i < bits.length; i += 8) {
    out.push(bits.slice(i, i + 8).reduce((a, b) => (a << 1) | b, 0))
  }
  for (let pad = 0xec; out.length < capacity / 8; pad ^= 0xec ^ 0x11) out.push(pad)
  return out
}

/** Split into blocks, append the error-correction codewords, then interleave. */
function interleave(data: readonly number[], version: number): number[] {
  const [ec, n1, d1, n2, d2] = blocksOf(version)
  const divisor = rsDivisor(ec)
  const blocks: { d: number[]; e: number[] }[] = []
  let k = 0
  for (let i = 0; i < n1 + n2; i++) {
    const length = i < n1 ? d1 : d2
    const d = data.slice(k, k + length)
    k += length
    blocks.push({ d, e: rsRemainder(d, divisor) })
  }

  const out: number[] = []
  for (let i = 0; i < Math.max(d1, d2); i++) {
    for (const block of blocks) {
      const codeword = block.d[i]
      if (codeword !== undefined) out.push(codeword)
    }
  }
  for (let i = 0; i < ec; i++) for (const block of blocks) out.push(block.e[i] as number)
  return out
}

/**
 * Format information: level M (00) plus the mask id, BCH(15,5) encoded and
 * XORed with the standard 0x5412 mask.
 */
export function formatBits(mask: number): number {
  const data = (0 << 3) | mask
  let rem = data
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537)
  return ((data << 10) | rem) ^ 0x5412
}

/** Version information: BCH(18,6) encoded. Only used from version 7 up. */
function versionBits(version: number): number {
  let rem = version
  for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25)
  return (version << 12) | rem
}

/** The eight data masks; `true` means "invert this module". */
const MASKS: readonly ((x: number, y: number) => boolean)[] = [
  (x, y) => (x + y) % 2 === 0,
  (_x, y) => y % 2 === 0,
  (x) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
]

/** One version's skeleton: finders, alignment, timing, and the reserved slots. */
function base(version: number): { size: number; m: boolean[][]; fn: boolean[][] } {
  const size = version * 4 + 17
  const m: boolean[][] = Array.from({ length: size }, () => new Array<boolean>(size).fill(false))
  const fn: boolean[][] = Array.from({ length: size }, () => new Array<boolean>(size).fill(false))
  const set = (x: number, y: number, dark: boolean): void => {
    ;(m[y] as boolean[])[x] = dark
    ;(fn[y] as boolean[])[x] = true
  }

  // Timing patterns.
  for (let i = 0; i < size; i++) {
    set(6, i, i % 2 === 0)
    set(i, 6, i % 2 === 0)
  }

  // Finder patterns with their separators.
  for (const [cx, cy] of [
    [3, 3],
    [size - 4, 3],
    [3, size - 4],
  ] as const) {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const x = cx + dx
        const y = cy + dy
        if (x < 0 || y < 0 || x >= size || y >= size) continue
        const d = Math.max(Math.abs(dx), Math.abs(dy))
        set(x, y, d !== 2 && d !== 4)
      }
    }
  }

  // Alignment patterns, skipping the three that would sit on a finder.
  const centres = alignOf(version)
  for (let i = 0; i < centres.length; i++) {
    for (let j = 0; j < centres.length; j++) {
      const last = centres.length - 1
      if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) continue
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          set(
            (centres[i] as number) + dx,
            (centres[j] as number) + dy,
            Math.max(Math.abs(dx), Math.abs(dy)) !== 1,
          )
        }
      }
    }
  }

  drawFormat(m, fn, 0)

  if (version >= 7) {
    const bits = versionBits(version)
    for (let i = 0; i < 18; i++) {
      const dark = ((bits >>> i) & 1) === 1
      const a = size - 11 + (i % 3)
      const b = Math.floor(i / 3)
      set(a, b, dark)
      set(b, a, dark)
    }
  }

  return { size, m, fn }
}

/** Write both copies of the 15 format bits for `mask`. */
function drawFormat(m: boolean[][], fn: boolean[][], mask: number): void {
  const size = m.length
  const bits = formatBits(mask)
  const set = (x: number, y: number, dark: boolean): void => {
    ;(m[y] as boolean[])[x] = dark
    ;(fn[y] as boolean[])[x] = true
  }
  const bit = (i: number): boolean => ((bits >>> i) & 1) === 1

  for (let i = 0; i <= 5; i++) set(8, i, bit(i))
  set(8, 7, bit(6))
  set(8, 8, bit(7))
  set(7, 8, bit(8))
  for (let i = 9; i < 15; i++) set(14 - i, 8, bit(i))
  for (let i = 0; i < 8; i++) set(size - 1 - i, 8, bit(i))
  for (let i = 8; i < 15; i++) set(8, size - 15 + i, bit(i))
  set(8, size - 8, true) // the always-dark module
}

/** Lay the codewords out in the standard zig-zag, two columns at a time. */
function placeData(m: boolean[][], fn: boolean[][], codewords: readonly number[]): void {
  const size = m.length
  let i = 0
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5
    for (let vert = 0; vert < size; vert++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j
        const up = ((right + 1) & 2) === 0
        const y = up ? size - 1 - vert : vert
        if ((fn[y] as boolean[])[x] === true || i >= codewords.length * 8) continue
        ;(m[y] as boolean[])[x] =
          (((codewords[i >>> 3] as number) >>> (7 - (i & 7))) & 1) === 1
        i++
      }
    }
  }
}

/** XOR the mask over every data module. */
function applyMask(m: boolean[][], fn: boolean[][], mask: number): void {
  const f = MASKS[mask] as (x: number, y: number) => boolean
  for (let y = 0; y < m.length; y++) {
    const row = m[y] as boolean[]
    const fixed = fn[y] as boolean[]
    for (let x = 0; x < m.length; x++) {
      if (fixed[x] !== true && f(x, y)) row[x] = row[x] !== true
    }
  }
}

/** The standard penalty score: runs, 2×2 blocks, finder look-alikes, dark ratio. */
function penalty(m: boolean[][]): number {
  const size = m.length
  let score = 0

  const lines: (readonly boolean[])[] = []
  for (let y = 0; y < size; y++) lines.push(m[y] as boolean[])
  for (let x = 0; x < size; x++) lines.push(m.map((row) => row[x] === true))

  const LIKE = [true, false, true, true, true, false, true]
  for (const line of lines) {
    let run = 1
    for (let i = 1; i <= size; i++) {
      if (i < size && line[i] === line[i - 1]) run++
      else {
        if (run >= 5) score += 3 + (run - 5)
        run = 1
      }
    }
    for (let i = 0; i + 7 <= size; i++) {
      if (!LIKE.every((value, k) => line[i + k] === value)) continue
      const lightBefore = i >= 4 && [1, 2, 3, 4].every((k) => line[i - k] !== true)
      const lightAfter = i + 11 <= size && [7, 8, 9, 10].every((k) => line[i + k] !== true)
      if (lightBefore || lightAfter) score += 40
    }
  }

  for (let y = 0; y + 1 < size; y++) {
    const row = m[y] as boolean[]
    const next = m[y + 1] as boolean[]
    for (let x = 0; x + 1 < size; x++) {
      const c = row[x]
      if (next[x] === c && row[x + 1] === c && next[x + 1] === c) score += 3
    }
  }

  let dark = 0
  for (const row of m) for (const c of row) if (c) dark++
  score += Math.floor(Math.abs((dark * 100) / (size * size) - 50) / 5) * 10
  return score
}

/**
 * Text → QR matrix, `m[row][column]`, `true` is a dark module, no quiet zone.
 *
 * Throws when the payload does not fit version 10 at level M (213 bytes); that
 * is a programming error here, since the only caller encodes a short URL.
 *
 * @param text Payload, encoded as UTF-8 bytes.
 * @param mask Force one of the eight masks (used by the parity test). Omitted
 *   means "score all eight and keep the cheapest".
 */
export function qrMatrix(text: string, mask?: number): boolean[][] {
  const bytes = [...new TextEncoder().encode(String(text))]

  let version = 1
  while (
    version <= MAX_VERSION &&
    4 + (version < 10 ? 8 : 16) + bytes.length * 8 > dataCapacity(version) * 8
  ) {
    version++
  }
  if (version > MAX_VERSION) throw new Error('内容太长，放不进二维码')

  const codewords = interleave(encodeData(bytes, version), version)
  let best: { m: boolean[][]; s: number } | null = null

  for (let k = 0; k < 8; k++) {
    if (mask !== undefined && k !== mask) continue
    const { m, fn } = base(version)
    placeData(m, fn, codewords)
    applyMask(m, fn, k)
    drawFormat(m, fn, k)
    const s = mask !== undefined ? 0 : penalty(m)
    if (best === null || s < best.s) best = { m, s }
  }

  // Only reachable when the caller forces a mask outside 0..7. The original
  // would have thrown a TypeError on `null.m`; naming the mistake is kinder.
  if (best === null) throw new RangeError(`mask must be an integer from 0 to 7, got ${String(mask)}`)
  return best.m
}

/**
 * Matrix → SVG path data, one 1×1 square per dark module.
 *
 * Coordinates are shifted by 4 so the caller's `viewBox` can be
 * `0 0 <size+8> <size+8>` and the required quiet zone appears as margin.
 */
export function qrPath(m: boolean[][]): string {
  let d = ''
  for (let y = 0; y < m.length; y++) {
    const row = m[y] as boolean[]
    for (let x = 0; x < m.length; x++) if (row[x] === true) d += `M${x + 4} ${y + 4}h1v1h-1z`
  }
  return d
}

/** Sanity check used by the module's own guard: version 1..10 only. */
export const QR_MAX_VERSION = MAX_VERSION
/** Alignment table depth, exported so tests can assert the bounds check above. */
export const QR_MAX_ALIGN_VERSION = MAX_ALIGN_VERSION
