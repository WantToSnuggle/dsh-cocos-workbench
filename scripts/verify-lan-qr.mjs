/**
 * LAN detection + token guard + QR generation, verified on their own.
 *
 * This stage (`LP4`) adds three things that the rest of the live-preview work
 * will call: `lanAddress`, `makeToken`/`tokenGuard`, and the QR port. All three
 * are testable without an engine, a build or a project, so they get their own
 * script instead of riding along in `verify-preview.mjs`.
 *
 * What each check is actually for:
 *
 * - **Ranking is not "first address wins".** The machine this was written on
 *   reports `169.254.83.107` (Tailscale link-local) *first* and two VMware
 *   host-only adapters that carry `192.168.*`. A naive `find(family==='IPv4')`
 *   would print a QR code for a network the phone cannot reach. The injected
 *   fixture is the smallest list that fails a naive implementation, and the
 *   real-interface check pins the machine's actual trap.
 * - **The guard is a guard, not a logger.** Every refusal path is exercised, and
 *   the refusal body is checked to contain no part of the token: a 403 that
 *   echoes the secret is worse than no 403.
 * - **The QR port is bit-identical to the original.** A port that is "close" and
 *   a port that is correct look the same in a screenshot, but only one of them
 *   decodes. The original `dsh-design-studio/lib/qr.js` is imported next to this
 *   module and every cell of three payloads (plus all eight masks) is compared.
 *   The fixture file is read-only; nothing here writes to it.
 *
 * Run with the DSH-bundled Node (the ABI the Cocos native modules are built for):
 *
 *     source scripts/env.sh && node24 dsh-cocos-workbench/scripts/verify-lan-qr.mjs
 *
 * @module dsh-cocos-workbench/scripts/verify-lan-qr
 */

import { createServer } from 'node:http'
import { existsSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, resolve } from 'node:path'

import { lanAddress, makeToken, tokenGuard, TOKEN_COOKIE, TOKEN_HEX_LENGTH, TOKEN_PATH } from '../lib/lan.js'
import { qrMatrix, qrPath } from '../lib/preview/qr.js'

const here = dirname(fileURLToPath(import.meta.url))
const pluginRoot = resolve(here, '..')
const workspace = resolve(pluginRoot, '..')

/**
 * The MIT fixture this module is ported from.
 *
 * A sibling checkout rather than a copy inside this repo: the point of the
 * comparison is that the *original* file and the port agree, and a copy would
 * let both drift together. `dsh-design-studio` sits next to this repository
 * root, not inside it, so both layouts are probed and an explicit override
 * wins — a hardcoded absolute path would rot the moment someone clones
 * elsewhere, and a silently-skipped fixture would turn the parity claim into
 * a lie.
 */
const ORIGINAL_QR_CANDIDATES = [
  process.env.DSH_COCOS_QR_FIXTURE,
  resolve(workspace, '..', 'dsh-design-studio', 'lib', 'qr.js'),
  resolve(workspace, 'dsh-design-studio', 'lib', 'qr.js'),
].filter((candidate) => typeof candidate === 'string' && candidate !== '')

const ORIGINAL_QR = ORIGINAL_QR_CANDIDATES.find((candidate) => existsSync(candidate)) ?? ORIGINAL_QR_CANDIDATES[0]

const checks = []

/** Record one assertion and print it as it happens, so a hang is visible. */
function check(label, ok, detail) {
  checks.push({ label, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail === undefined ? '' : ` — ${detail}`}`)
}

/** `os.networkInterfaces()` shape, but with names the tests control. */
function iface(address, name, extra = {}) {
  return {
    address,
    name,
    netmask: '255.255.255.0',
    mac: '00:00:00:00:00:00',
    internal: false,
    cidr: `${address}/24`,
    family: 'IPv4',
    ...extra,
  }
}

// ---------------------------------------------------------------------------
// 1. lanAddress ranks, it does not just pick the first IPv4
// ---------------------------------------------------------------------------

const fixture = [
  // Link-local from a VPN: the trap on this very machine.
  iface('169.254.83.107', 'Tailscale'),
  // A Docker bridge with a private address: also routable-looking, also wrong.
  iface('172.17.0.1', 'docker0'),
  // The real answer.
  iface('192.168.1.7', 'WLAN'),
  // Another private address, lower priority than 192.168/16 by design.
  iface('10.0.0.2', 'eth1'),
]

const picked = lanAddress(fixture)
check(
  '1. lanAddress skips link-local and virtual adapters',
  picked === '192.168.1.7',
  `got "${picked}" from [169.254.83.107 Tailscale, 172.17.0.1 docker0, 192.168.1.7 WLAN, 10.0.0.2 eth1]`,
)
check(
  '1b. the winner is a private address',
  /^192\.168\.|^10\.|^172\.(1[6-9]|2\d|3[01])\./.test(picked),
  picked,
)

// The Windows naming trap: a VMware host-only switch carries 192.168.40.1 and
// outranks nothing once its name is read. Without the name check this returns
// 192.168.40.1 and the phone shows a blank page.
const windowsLike = [
  iface('192.168.40.1', 'VMware Network Adapter VMnet1'),
  iface('192.168.234.1', 'VMware Network Adapter VMnet8'),
  iface('172.31.64.1', 'vEthernet (Default Switch)'),
  iface('172.17.208.1', 'vEthernet (WSL (Hyper-V firewall))'),
  iface('192.168.71.218', 'WLAN'),
]
check(
  '1c. vendor-named virtual adapters lose to a real WLAN',
  lanAddress(windowsLike) === '192.168.71.218',
  lanAddress(windowsLike),
)

// A corporate LAN that genuinely uses 172.17/16 must still work: the address
// alone is not evidence of a Docker bridge, the name is.
check(
  '1d. 172.17 on a real adapter is not dropped',
  lanAddress([iface('172.17.5.9', 'eth0')]) === '172.17.5.9',
  lanAddress([iface('172.17.5.9', 'eth0')]),
)

check(
  '1e. no candidate means an empty string, not a fake address',
  lanAddress([iface('169.254.1.1', 'Tailscale'), iface('127.0.0.1', 'lo', { internal: true })]) === '',
  lanAddress([iface('169.254.1.1', 'Tailscale')]),
)

check(
  '1f. IPv6 entries are ignored',
  lanAddress([{ ...iface('fe80::1', 'WLAN'), family: 'IPv6' }]) === '',
  'only an IPv6 entry',
)

// ---------------------------------------------------------------------------
// 2. lanAddress on this machine: real interfaces, real answer
// ---------------------------------------------------------------------------

const real = lanAddress()
check('2. real lanAddress is non-empty', real !== '', real)
check('2b. real lanAddress is not link-local', !real.startsWith('169.254.'), real)
check('2c. real lanAddress is not loopback or wildcard', !real.startsWith('127.') && real !== '0.0.0.0', real)

// ---------------------------------------------------------------------------
// 3. makeToken
// ---------------------------------------------------------------------------

const tokenA = makeToken()
const tokenB = makeToken()
check('3. makeToken is 128 hex characters', tokenA.length === TOKEN_HEX_LENGTH && /^[0-9a-f]{128}$/.test(tokenA), `${tokenA.length} chars`)
check('3b. makeToken does not repeat', tokenA !== tokenB, `${tokenA.slice(0, 8)}… vs ${tokenB.slice(0, 8)}…`)

// ---------------------------------------------------------------------------
// 4. tokenGuard over a real HTTP server
// ---------------------------------------------------------------------------

/** One request; `agent:false` so no keep-alive socket outlives the server. */
function request(port, path, headers = {}) {
  return new Promise((done, fail) => {
    const req = import('node:http').then(({ request: httpRequest }) => {
      const call = httpRequest(
        { host: '127.0.0.1', port, path, method: 'GET', headers, agent: false },
        (res) => {
          let body = ''
          res.setEncoding('utf8')
          res.on('data', (chunk) => (body += chunk))
          res.on('end', () => done({ status: res.statusCode, headers: res.headers, body }))
        },
      )
      call.on('error', fail)
      call.end()
    })
    req.catch(fail)
  })
}

/** Boot a server whose handler is the guard; `true` means "allowed". */
async function withGuard(token, run) {
  const guard = tokenGuard(token)
  const server = createServer((req, res) => {
    if (!guard(req, res)) return
    const body = JSON.stringify({ ok: true })
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) })
    res.end(body)
  })
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  const { port } = server.address()
  try {
    return await run(port)
  } finally {
    await new Promise((done) => {
      server.close(done)
      server.closeAllConnections()
    })
  }
}

await withGuard(tokenA, async (port) => {
  const bare = await request(port, '/__device/')
  check('4. no token and no cookie is refused', bare.status === 403, `${bare.status}`)
  check(
    '4b. the refusal does not echo the token',
    !bare.body.includes(tokenA) && !bare.body.includes(tokenA.slice(0, 16)),
    bare.body.slice(0, 80),
  )
  check(
    '4c. the refusal names a next step',
    bare.body.includes('?k=') || bare.body.toLowerCase().includes('hint'),
    bare.body.slice(0, 120),
  )

  const wrong = await request(port, '/__device/?k=deadbeef')
  check('4d. a wrong token is refused', wrong.status === 403, `${wrong.status}`)

  const good = await request(port, `/__device/?k=${tokenA}`)
  const cookie = good.headers['set-cookie']
  const cookieText = Array.isArray(cookie) ? cookie.join('; ') : String(cookie ?? '')
  /** 日志里的 cookie 只留属性、不留值：值就是令牌本身。 */
  const shownCookie = cookieText.replace(new RegExp(`(${TOKEN_COOKIE}=)[^;\\s]+`), '$1***')
  check('4e. the right token is allowed', good.status === 200, `${good.status}`)
  check('4f. the right token sets the cookie', cookieText.includes(tokenA), shownCookie)
  check('4g. the cookie is scoped to the device path', cookieText.includes(`Path=${TOKEN_PATH}`), shownCookie)
  check(
    '4h. the cookie is HttpOnly and SameSite=Lax',
    cookieText.includes('HttpOnly') && /SameSite=Lax/i.test(cookieText),
    shownCookie,
  )
  check(
    '4i. the cookie is not Secure (the device view is plain HTTP)',
    !/;\s*Secure/i.test(cookieText),
    shownCookie,
  )

  const withCookie = await request(port, '/__device/', { cookie: `${TOKEN_COOKIE}=${tokenA}` })
  check('4j. a later request with the cookie is allowed', withCookie.status === 200, `${withCookie.status}`)

  const stale = await request(port, '/__device/?k=deadbeef', { cookie: `${TOKEN_COOKIE}=${tokenA}` })
  check('4k. a stale link next to a valid cookie still works', stale.status === 200, `${stale.status}`)

  const otherCookie = await request(port, '/__device/', { cookie: `${TOKEN_COOKIE}=wrong` })
  check('4l. a wrong cookie is refused', otherCookie.status === 403, `${otherCookie.status}`)

  const unrelated = await request(port, '/__device/', { cookie: 'other=1' })
  check('4m. an unrelated cookie is refused', unrelated.status === 403, `${unrelated.status}`)

  const cookieNoK = await request(port, '/__device/events', { cookie: `${TOKEN_COOKIE}=${tokenA}` })
  check('4n. the cookie covers the whole device subtree', cookieNoK.status === 200, `${cookieNoK.status}`)
})

// A second token must not accept the first token's cookie.
await withGuard(tokenB, async (port) => {
  const crossed = await request(port, '/__device/', { cookie: `${TOKEN_COOKIE}=${tokenA}` })
  check("4o. another session's cookie is refused", crossed.status === 403, `${crossed.status}`)
})

let guardRejectsEmpty = false
try {
  tokenGuard('')
} catch {
  guardRejectsEmpty = true
}
check('4p. an empty token is rejected at construction', guardRejectsEmpty, 'tokenGuard("") throws')

// ---------------------------------------------------------------------------
// 5–6. QR matrix and SVG path
// ---------------------------------------------------------------------------

const url = 'http://192.168.1.7:7456/__device/?k=abc'
const matrix = qrMatrix(url)
const rows = matrix.length
const square = matrix.every((row) => row.length === rows)
check('5. qrMatrix returns a square matrix', square, `${rows} rows, all equal: ${square}`)
check('5b. the size is a legal version 1–10 size', rows >= 21 && rows <= 57 && (rows - 17) % 4 === 0, `${rows} modules`)
check('5c. the matrix has both colours', matrix.some((row) => row.some(Boolean)) && matrix.some((row) => row.some((c) => !c)), 'dark and light cells present')

const path = qrPath(matrix)
check('6. qrPath is a non-empty path starting with M', path.length > 0 && path.startsWith('M'), `${path.length} chars`)
check('6b. qrPath uses the 1×1 square form', path.includes('h1v1h-1z'), path.slice(0, 40))
check(
  '6c. one square per dark module',
  path.split('M').length - 1 === matrix.reduce((sum, row) => sum + row.filter(Boolean).length, 0),
  `${path.split('M').length - 1} squares`,
)

// ---------------------------------------------------------------------------
// 7. Bit-for-bit parity with the original MIT implementation
// ---------------------------------------------------------------------------

check(
  '7. the MIT fixture exists',
  existsSync(ORIGINAL_QR),
  existsSync(ORIGINAL_QR) ? ORIGINAL_QR : `tried: ${ORIGINAL_QR_CANDIDATES.join(', ')}`,
)

if (existsSync(ORIGINAL_QR)) {
  const original = await import(pathToFileURL(ORIGINAL_QR).href)

  /** Payloads chosen to span versions 2 → 8 rather than one lucky size. */
  const payloads = [
    'http://192.168.1.7:7456/__device/?k=abc',
    'http://10.0.0.2:7456/__device/?k=' + 'f'.repeat(64),
    'http://192.168.71.218:7456/__device/?k=' + 'a1b2c3d4'.repeat(16) + '&full=1',
  ]

  for (const [index, payload] of payloads.entries()) {
    const mine = qrMatrix(payload)
    const theirs = original.qrMatrix(payload)
    const sameShape = mine.length === theirs.length && mine.every((row, y) => row.length === theirs[y].length)
    let firstDiff = ''
    if (sameShape) {
      outer: for (let y = 0; y < mine.length; y++) {
        for (let x = 0; x < mine[y].length; x++) {
          if (mine[y][x] !== theirs[y][x]) {
            firstDiff = `first difference at (${x},${y})`
            break outer
          }
        }
      }
    } else {
      firstDiff = `shape ${mine.length} vs ${theirs.length}`
    }
    check(
      `7${'abcdef'[index]} payload ${index + 1} matches the original bit for bit`,
      sameShape && firstDiff === '',
      firstDiff === '' ? `${mine.length}×${mine.length}, ${payload.length} bytes` : firstDiff,
    )
  }

  // Forcing each mask pins the data placement independently of the scoring
  // loop: if the penalty function drifted, only the auto-mask cases would move.
  const maskPayload = 'http://192.168.1.7:7456/__device/?k=abcdef0123456789'
  let maskMismatch = ''
  for (let mask = 0; mask < 8; mask++) {
    const mine = qrMatrix(maskPayload, mask)
    const theirs = original.qrMatrix(maskPayload, mask)
    const same =
      mine.length === theirs.length &&
      mine.every((row, y) => row.every((cell, x) => cell === theirs[y][x]))
    if (!same) maskMismatch = `mask ${mask} differs`
  }
  check('7g. all eight forced masks match the original', maskMismatch === '', maskMismatch || 'masks 0–7 identical')

  check(
    '7h. qrPath matches the original too',
    qrPath(qrMatrix(maskPayload)) === original.qrPath(original.qrMatrix(maskPayload)),
    'identical path data',
  )

  // Same overflow behaviour: the fixture's message is Chinese, so compare the
  // fact of throwing rather than the text.
  const tooLong = 'x'.repeat(400)
  let mineThrew = false
  let theirsThrew = false
  try {
    qrMatrix(tooLong)
  } catch {
    mineThrew = true
  }
  try {
    original.qrMatrix(tooLong)
  } catch {
    theirsThrew = true
  }
  check('7i. an over-long payload throws like the original', mineThrew && theirsThrew, `mine=${mineThrew} theirs=${theirsThrew}`)
}

// ---------------------------------------------------------------------------
// 8. Decode the matrix back to text with an independent decoder
// ---------------------------------------------------------------------------

/**
 * Bit-for-bit parity with the original proves the port agrees with its source.
 * It does not prove the source is right, and a self-consistently wrong encoder
 * would sail through section 7 and still print a QR that scans to nothing —
 * the worst possible failure for this feature, because the user only finds out
 * on the phone.
 *
 * So this section decodes the matrix the way a scanner would: read the format
 * word, verify it names EC level M and a legal mask, unmask the data region in
 * the spec's zigzag order, de-interleave the blocks, check the Reed–Solomon
 * syndromes are zero (a scanner rejects non-zero syndromes as uncorrectable),
 * then parse mode/length/payload and compare with the input string.
 *
 * The tables below are transcribed from ISO/IEC 18004 rather than imported from
 * `qr.ts`: a typo in the encoder's table must not be able to hide behind the
 * same typo here.
 */

/** Alignment-pattern centres per version (spec Table E.1). Version 1 has none. */
const SPEC_ALIGN = [
  [], [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34],
  [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50],
]

/** EC level M block structure per version: [ecPerBlock, blocks1, data1, blocks2, data2]. */
const SPEC_BLOCKS_M = [
  null,
  [10, 1, 16, 0, 0], [16, 1, 28, 0, 0], [26, 1, 44, 0, 0],
  [18, 2, 32, 0, 0], [24, 2, 43, 0, 0], [16, 4, 27, 0, 0],
  [18, 4, 31, 0, 0], [22, 2, 38, 2, 39], [22, 3, 36, 2, 37],
  [26, 4, 43, 1, 44],
]

/** GF(256) with the QR primitive polynomial 0x11D. */
const GF = (() => {
  const exp = new Array(512).fill(0)
  const log = new Array(256).fill(0)
  let x = 1
  for (let i = 0; i < 255; i++) {
    exp[i] = x
    log[x] = i
    x <<= 1
    if (x & 0x100) x ^= 0x11d
  }
  for (let i = 255; i < 512; i++) exp[i] = exp[i - 255]
  return { exp, log }
})()

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0
  return GF.exp[GF.log[a] + GF.log[b]]
}

/** `true` where a module belongs to a function pattern rather than the data stream. */
function functionMap(version) {
  const n = version * 4 + 17
  const map = Array.from({ length: n }, () => new Array(n).fill(false))
  const mark = (x, y) => {
    if (x >= 0 && x < n && y >= 0 && y < n) map[y][x] = true
  }
  // Finder patterns and their separators.
  for (const [ox, oy] of [[0, 0], [n - 7, 0], [0, n - 7]]) {
    for (let dy = -1; dy <= 7; dy++) for (let dx = -1; dx <= 7; dx++) mark(ox + dx, oy + dy)
  }
  // Timing patterns.
  for (let i = 0; i < n; i++) {
    mark(6, i)
    mark(i, 6)
  }
  // Alignment patterns, except the three that would sit on a finder.
  for (const cy of SPEC_ALIGN[version]) {
    for (const cx of SPEC_ALIGN[version]) {
      if ((cx === 6 && cy === 6) || (cx === 6 && cy === n - 7) || (cx === n - 7 && cy === 6)) continue
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) mark(cx + dx, cy + dy)
    }
  }
  // Both format-info copies plus the dark module.
  for (let i = 0; i <= 8; i++) {
    mark(8, i)
    mark(i, 8)
  }
  for (let i = 0; i < 8; i++) {
    mark(n - 1 - i, 8)
    mark(8, n - 1 - i)
  }
  // Version info (present from version 7 up).
  if (version >= 7) {
    for (let i = 0; i < 6; i++) {
      for (let j = 0; j < 3; j++) {
        mark(n - 11 + j, i)
        mark(i, n - 11 + j)
      }
    }
  }
  return map
}

/** The mask predicate the spec defines for a given (row, col). */
function maskBit(mask, row, col) {
  switch (mask) {
    case 0: return (row + col) % 2 === 0
    case 1: return row % 2 === 0
    case 2: return col % 3 === 0
    case 3: return (row + col) % 3 === 0
    case 4: return (Math.floor(row / 2) + Math.floor(col / 3)) % 2 === 0
    case 5: return ((row * col) % 2) + ((row * col) % 3) === 0
    case 6: return (((row * col) % 2) + ((row * col) % 3)) % 2 === 0
    case 7: return (((row + col) % 2) + ((row * col) % 3)) % 2 === 0
    default: throw new RangeError(`bad mask ${mask}`)
  }
}

/**
 * The 15-bit format word for EC level M and one mask.
 *
 * EC level M has format bits `00`, so the five data bits are just the mask. The
 * 10-bit BCH remainder uses generator 0x537, and the whole word is XORed with
 * the spec's 0x5412 mask so an all-zero word is not a legal pattern.
 */
function formatWord(mask) {
  const data = (0 << 3) | mask
  let rem = data
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537)
  return ((data << 10) | rem) ^ 0x5412
}

/** Read the first format copy out of the matrix, as a 15-bit integer. */
function readFormat(matrix) {
  const at = (x, y) => (matrix[y][x] ? 1 : 0)
  const positions = []
  for (let i = 0; i <= 5; i++) positions.push([8, i])
  positions.push([8, 7], [8, 8], [7, 8])
  for (let i = 9; i < 15; i++) positions.push([14 - i, 8])
  let value = 0
  for (let i = 0; i < 15; i++) {
    const [x, y] = positions[i]
    value |= at(x, y) << i
  }
  return value
}

/** Walk the data region in the spec's two-column zigzag and collect codewords. */
function readCodewords(matrix, mask) {
  const n = matrix.length
  const version = (n - 17) / 4
  const fn = functionMap(version)
  const bits = []
  let dir = -1
  let y = n - 1
  for (let x = n - 1; x > 0; x -= 2) {
    if (x === 6) x = 5 // the vertical timing pattern is not a data column
    for (;;) {
      for (let i = 0; i < 2; i++) {
        const xx = x - i
        if (!fn[y][xx]) bits.push(matrix[y][xx] !== maskBit(mask, y, xx) ? 1 : 0)
      }
      y += dir
      if (y < 0 || y >= n) {
        y -= dir
        dir = -dir
        break
      }
    }
  }
  const codewords = []
  for (let i = 0; i + 8 <= bits.length; i += 8) {
    let value = 0
    for (let b = 0; b < 8; b++) value = (value << 1) | bits[i + b]
    codewords.push(value)
  }
  return codewords
}

/** Undo the block interleaving, recovering each block's data and EC codewords. */
function deinterleave(codewords, version) {
  const [ecPer, n1, d1, n2, d2] = SPEC_BLOCKS_M[version]
  const blocks = []
  for (let i = 0; i < n1 + n2; i++) blocks.push({ data: [], ec: [] })
  let p = 0
  const longest = Math.max(d1, d2)
  for (let i = 0; i < longest; i++) {
    for (let b = 0; b < blocks.length; b++) {
      if (i < (b < n1 ? d1 : d2)) blocks[b].data.push(codewords[p++])
    }
  }
  for (let i = 0; i < ecPer; i++) {
    for (let b = 0; b < blocks.length; b++) blocks[b].ec.push(codewords[p++])
  }
  return blocks
}

/**
 * A block is valid when its codeword polynomial vanishes at α^0 … α^(ec-1).
 *
 * The roots start at **α^0**, not α^1. That is a QR-specific quirk: most other
 * Reed–Solomon schemes (Data Matrix, PDF417, deep-space links) put the first
 * root at α^1, so a decoder borrowed from one of those rejects every valid QR
 * block. Verified against the worked example in ISO/IEC 18004 Annex I
 * (version 1-M, payload "01234567"): its published codewords satisfy
 * α^0 … α^9 and fail at α^10.
 */
function syndromesAreZero(block) {
  const poly = [...block.data, ...block.ec]
  for (let i = 0; i < block.ec.length; i++) {
    const alpha = GF.exp[i]
    let sum = 0
    for (const codeword of poly) sum = gfMul(sum, alpha) ^ codeword
    if (sum !== 0) return false
  }
  return true
}

/** Parse the byte-mode segment out of the concatenated data codewords. */
function decodePayload(blocks, version) {
  const stream = blocks.flatMap((block) => block.data)
  const bits = []
  for (const codeword of stream) for (let b = 7; b >= 0; b--) bits.push((codeword >> b) & 1)
  const take = (count) => {
    let value = 0
    for (let i = 0; i < count; i++) value = (value << 1) | bits.shift()
    return value
  }
  const mode = take(4)
  if (mode !== 0b0100) throw new Error(`expected byte mode 0100, got ${mode.toString(2).padStart(4, '0')}`)
  const count = take(version >= 10 ? 16 : 8)
  const bytes = []
  for (let i = 0; i < count; i++) bytes.push(take(8))
  return Buffer.from(bytes).toString('utf8')
}

/** Full decode: returns the text plus the facts a scanner relies on. */
function decodeMatrix(matrix) {
  const n = matrix.length
  if ((n - 17) % 4 !== 0) throw new Error(`${n} is not a legal QR size`)
  const version = (n - 17) / 4
  if (version < 1 || version > 10) throw new Error(`version ${version} outside 1–10`)

  const read = readFormat(matrix)
  const mask = [0, 1, 2, 3, 4, 5, 6, 7].find((candidate) => formatWord(candidate) === read)
  if (mask === undefined) {
    throw new Error(`format word 0x${read.toString(16)} is not EC level M with any legal mask`)
  }
  if (!matrix[n - 8][8]) throw new Error('the dark module at (8, n-8) is light')

  const blocks = deinterleave(readCodewords(matrix, mask), version)
  const bad = blocks.filter((block) => !syndromesAreZero(block)).length
  return { text: decodePayload(blocks, version), version, mask, blocks: blocks.length, badBlocks: bad }
}

/** Round-trip one payload and record the scanner-relevant facts. */
function checkRoundTrip(label, text) {
  const decoded = decodeMatrix(qrMatrix(text))
  check(
    `${label} decodes back to the exact text`,
    decoded.text === text,
    decoded.text === text
      ? `v${decoded.version} mask ${decoded.mask}, ${decoded.blocks} block(s), syndromes clean`
      : `got "${decoded.text.slice(0, 60)}…"`,
  )
  check(`${label} has zero Reed–Solomon syndromes`, decoded.badBlocks === 0, `${decoded.badBlocks} bad block(s)`)
}

checkRoundTrip('8a. short payload', 'http://192.168.1.7:7456/__device/?k=abc')
checkRoundTrip('8b. multi-block payload', 'http://10.0.0.2:7456/__device/?k=' + 'f'.repeat(64))
checkRoundTrip('8c. long payload', 'http://192.168.71.218:7456/__device/?k=' + 'a1b2c3d4'.repeat(16) + '&full=1')

// The real thing: a production-length token, at the size the panel will show.
const productionToken = makeToken()
const productionUrl = `http://192.168.71.218:7456/__device/?k=${productionToken}`
checkRoundTrip('8d. production-length URL', productionUrl)

// A wrong mask must be caught, not silently decoded: prove the format check bites.
const forced = qrMatrix('http://192.168.1.7:7456/__device/?k=abc', 5)
let forcedMask = -1
try {
  forcedMask = decodeMatrix(forced).mask
} catch {
  forcedMask = -1
}
check('8e. a forced mask is read back from the format word', forcedMask === 5, `mask ${forcedMask}`)

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------

const failed = checks.filter((entry) => !entry.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`)
if (failed.length > 0) {
  console.log('failed:')
  for (const entry of failed) console.log(`  - ${entry.label}${entry.detail === undefined ? '' : ` (${entry.detail})`}`)
  process.exitCode = 1
}
