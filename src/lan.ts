/**
 * LAN reachability for the device shell: one address to listen on, one token to
 * keep it private.
 *
 * The preview server itself binds loopback and stays there (design §7 non-goal
 * 2: "不在 `127.0.0.1` 之外的地址上默认监听"). When the user asks for the phone
 * view, the plugin opens a *second* listener on exactly one LAN address and
 * guards it with a token — so this module answers two questions and nothing
 * else:
 *
 * - **Which address?** {@link lanAddress} returns a single concrete IPv4 string,
 *   never `0.0.0.0`. `os.networkInterfaces()` on the machine this was written on
 *   reports `169.254.83.107` (Tailscale link-local) *first*, then `WLAN`, then
 *   two VMware host-only adapters and two Hyper-V switches. Picking the first
 *   entry would hand the phone an address it cannot reach, and binding
 *   `0.0.0.0` would expose the build to every network the machine is on. So the
 *   list is filtered and ranked, and the ranking prefers a real Wi-Fi or wired
 *   adapter on a private subnet.
 * - **Is this request allowed?** {@link tokenGuard} turns a 128-bit-hex token
 *   into a request predicate: the first visit carries `?k=<token>` and gets a
 *   cookie, later visits carry only the cookie, and anything else is refused
 *   with a 403 that says nothing about the secret.
 *
 * Both are pure functions over their inputs so `scripts/verify-lan-qr.mjs` can
 * drive them with injected interfaces and a throwaway HTTP server.
 *
 * @module dsh-cocos-workbench/lan
 */

import { randomBytes, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { networkInterfaces } from 'node:os'
import type { NetworkInterfaceInfo } from 'node:os'

/** Cookie that carries the device token. */
export const TOKEN_COOKIE = 'dshcocos'

/**
 * Path the cookie is scoped to.
 *
 * Deliberately not `/`: the token only protects the device shell, and a cookie
 * that is sent with every request to the preview origin would leak the secret
 * into game asset requests, referrers and any log line that prints a request.
 */
export const TOKEN_PATH = '/__device'

/**
 * Token length in hex characters.
 *
 * The design doc says "128 位随机口令" and the task's acceptance criterion says
 * "长度 128 hex"; those two readings differ (128 bits is 32 hex characters). The
 * criterion is the one that gets checked, so the token is 128 hex characters =
 * 64 random bytes = 512 bits of entropy — the "at least 128 bits" intent holds
 * either way, and a longer token costs nothing but a slightly denser QR code.
 */
export const TOKEN_HEX_LENGTH = 128

/**
 * One network interface as {@link lanAddress} wants to see it.
 *
 * `os.networkInterfaces()` returns a record keyed by interface name; the name is
 * what tells `WLAN` apart from `docker0`, so it has to travel with the entry.
 * The field is optional and the parameter is widened from
 * `NetworkInterfaceInfo[]` to this type so tests can inject a name — a plain
 * `NetworkInterfaceInfo[]` still type-checks, it just loses the name signal and
 * falls back to address-only ranking.
 *
 * Spelled as an intersection rather than `interface … extends` because
 * `NetworkInterfaceInfo` is itself a union (`IPv4 | IPv6`), which an interface
 * cannot extend.
 */
export type LanInterface = NetworkInterfaceInfo & {
  /** Interface name, e.g. `WLAN` or `docker0`. */
  readonly name?: string
}

/**
 * Virtual adapters whose *name* starts with a well-known prefix.
 *
 * Verbatim from the design doc (§8.7 step 1). Anchored at the start on purpose:
 * `bridge` must not match a user's `MyBridge` adapter.
 */
const VIRTUAL_IFACE = /^(utun|bridge|vmnet|vbox|docker|veth|tailscale|zt|llw|awdl|anpi|ap\d)/i

/**
 * Virtual adapters whose name mentions the vendor anywhere.
 *
 * The anchored pattern above misses how Windows actually names these: this
 * machine reports `VMware Network Adapter VMnet1`, `VMware Network Adapter
 * VMnet8`, `vEthernet (Default Switch)` and `vEthernet (WSL (Hyper-V
 * firewall))`. All four are host-only switches that a phone can never reach, and
 * all four carry a private address, so the address filter alone would happily
 * return `192.168.40.1` and the QR code would point at a dead network.
 */
const VIRTUAL_IFACE_ANYWHERE =
  /(vmware|vmnet|virtualbox|vbox|docker|veth|hyper-?v|wsl|tailscale|zerotier|loopback|hamachi|radmin|npcap|tap-|tun\d)/i

/** Names that usually mean "the cable or the antenna", used for tie-breaking. */
const PREFERRED_IFACE =
  /^(wl|wlan|wi-?fi|eth\d|en\d|enp\d|eno\d|enx|以太网|无线)|(wlan|wi-?fi|wireless|ethernet|以太网|无线)/i

/** Dotted-quad IPv4, no leading-zero games. */
const DOTTED_QUAD = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/

/** Sentinel meaning "this interface is not a candidate at all". */
const REJECT = Number.POSITIVE_INFINITY

/** Whether the entry claims to be IPv4. Node 18 reports the family as a string, older ones as a number. */
function isIPv4(entry: LanInterface): boolean {
  const family: unknown = entry.family
  return family === 'IPv4' || family === 4
}

/** Whether `address` is a syntactically valid dotted quad with every octet in range. */
function isDottedQuad(address: string): boolean {
  const parts = DOTTED_QUAD.exec(address)
  if (parts === null) return false
  return parts.slice(1).every((part) => Number(part) <= 255)
}

/**
 * Score one interface; lower is better, {@link REJECT} means "never".
 *
 * Hard filters come first because they are correctness, not preference: an
 * address the phone cannot route to must not win no matter how it ranks.
 *
 * - `internal` and `127.*` are loopback: the phone is a different host.
 * - `169.254.*` is link-local (APIPA): assigned when DHCP failed, never routed.
 * - `0.0.0.0` is not an address a client can dial.
 * - virtual adapters: see the two patterns above.
 * - `172.17.*` and `172.31.*` are the default Docker bridge and the default
 *   Hyper-V/WSL switch (design §13.8 names both), so they are dropped unless the
 *   interface name says it is a real cable or antenna — a corporate LAN that
 *   happens to use `172.17/16` then still works.
 *
 * The surviving score is `subnet tier * 10 + adapter tier`, which encodes the
 * design's preference order: `192.168/16`, then `10/8`, then `172.16/12`, then
 * anything else, and within a subnet a Wi-Fi/wired adapter beats an unnamed one.
 */
function rankOf(entry: LanInterface): number {
  if (entry.internal) return REJECT
  if (!isIPv4(entry)) return REJECT

  const address = entry.address
  if (!isDottedQuad(address)) return REJECT
  if (address.startsWith('127.') || address.startsWith('169.254.') || address === '0.0.0.0') {
    return REJECT
  }

  const name = entry.name ?? ''
  if (VIRTUAL_IFACE.test(name) || VIRTUAL_IFACE_ANYWHERE.test(name)) return REJECT
  if (/^172\.(17|31)\./.test(address) && !PREFERRED_IFACE.test(name)) return REJECT

  const subnetTier = address.startsWith('192.168.')
    ? 1
    : address.startsWith('10.')
      ? 2
      : /^172\.(1[6-9]|2\d|3[01])\./.test(address)
        ? 3
        : 4
  const adapterTier = PREFERRED_IFACE.test(name) ? 0 : 1
  return subnetTier * 10 + adapterTier
}

/** Flatten `os.networkInterfaces()` into one list that keeps the interface name. */
function flatten(map: NodeJS.Dict<NetworkInterfaceInfo[]>): LanInterface[] {
  const out: LanInterface[] = []
  for (const [name, list] of Object.entries(map)) {
    for (const info of list ?? []) out.push({ ...info, name })
  }
  return out
}

/**
 * The single LAN IPv4 address the device shell should listen on.
 *
 * @param ifaces Interface list to rank. Omitted means "ask the OS", which is
 *   what production does; tests pass a fabricated list.
 * @returns A concrete address such as `192.168.71.218`, or `''` when nothing
 *   survives the filters. Empty is a real answer, not an error: a laptop with
 *   only a Tailscale link-local address genuinely has no LAN to serve, and the
 *   panel should say so instead of printing a URL that cannot work.
 */
export function lanAddress(ifaces?: readonly LanInterface[]): string {
  const entries = ifaces ?? flatten(networkInterfaces())
  let best = ''
  let bestRank = REJECT

  for (const entry of entries) {
    const rank = rankOf(entry)
    if (rank === REJECT) continue
    // Ties break on the address string so the answer does not depend on the
    // order the OS happened to enumerate interfaces in.
    if (rank < bestRank || (rank === bestRank && entry.address < best)) {
      best = entry.address
      bestRank = rank
    }
  }

  return best
}

/**
 * A fresh device token: {@link TOKEN_HEX_LENGTH} lowercase hex characters.
 *
 * `randomBytes` is the CSPRNG; the token is a bearer secret for a whole build
 * directory, so it must not come from `Math.random()`.
 */
export function makeToken(): string {
  return randomBytes(TOKEN_HEX_LENGTH / 2).toString('hex')
}

/** Compare two secrets without leaking their common prefix length through timing. */
function sameSecret(presented: string, expected: string): boolean {
  const a = Buffer.from(presented, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

/** Read `?k=` off a request target. */
function tokenFromQuery(target: string | undefined): string | undefined {
  if (target === undefined) return undefined
  const mark = target.indexOf('?')
  if (mark < 0) return undefined
  const value = new URLSearchParams(target.slice(mark + 1)).get('k')
  return value === null || value === '' ? undefined : value
}

/** Read the token cookie off a `Cookie` header. */
function tokenFromCookie(header: string | undefined): string | undefined {
  if (header === undefined) return undefined
  for (const part of header.split(';')) {
    const equals = part.indexOf('=')
    if (equals < 0) continue
    if (part.slice(0, equals).trim() !== TOKEN_COOKIE) continue
    const value = part.slice(equals + 1).trim()
    return value === '' ? undefined : value
  }
  return undefined
}

/**
 * Refuse the request: write a 403 whose body never hints at the secret.
 *
 * The hint names the two things that actually fix it — reopen the link the panel
 * printed, or re-enable the device view — because "403 Forbidden" alone leaves
 * the user with no next step.
 */
function forbid(res: ServerResponse): void {
  if (res.headersSent || res.writableEnded) {
    res.destroy()
    return
  }
  const body = JSON.stringify({
    error: 'forbidden',
    hint: 'Open the link the panel printed (it carries ?k=…), or turn the device view off and on again to get a new link.',
  })
  res.writeHead(403, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  })
  res.end(body)
}

/**
 * Build the request predicate that protects the device shell.
 *
 * Accept rules, in order:
 *
 * 1. `?k=<token>` matches → grant, and set the cookie so the next navigation
 *    (the shell reloads the iframe on every rebuild) does not need the query.
 * 2. the {@link TOKEN_COOKIE} cookie matches → grant, quietly.
 * 3. anything else → 403 and `false`.
 *
 * A stale link with a wrong `?k=` next to a valid cookie still passes: the
 * cookie is the session, the query is only the way in.
 *
 * @param token The value {@link makeToken} produced. Rejected eagerly when it is
 *   empty or non-hex — an empty token would make every request "correct".
 * @returns `true` when the caller should handle the request; `false` when this
 *   function already answered it with a 403.
 */
export function tokenGuard(token: string): (req: IncomingMessage, res: ServerResponse) => boolean {
  if (typeof token !== 'string' || !/^[0-9a-f]+$/i.test(token)) {
    throw new Error(
      'tokenGuard needs the hex token makeToken() produced; pass the token you generated, not an empty string.',
    )
  }
  const expected = Buffer.from(token, 'utf8')

  return (req, res) => {
    const fromQuery = tokenFromQuery(req.url)
    if (fromQuery !== undefined && sameSecret(fromQuery, expected.toString('utf8'))) {
      res.setHeader(
        'set-cookie',
        // No `Secure`: the device view is plain HTTP on a private address, and a
        // Secure cookie would never come back. `HttpOnly` keeps the token out of
        // the shell's scripts; `SameSite=Lax` still allows the top-level
        // navigation from the QR code while blocking cross-site subrequests.
        `${TOKEN_COOKIE}=${token}; Path=${TOKEN_PATH}; SameSite=Lax; HttpOnly`,
      )
      return true
    }

    const fromCookie = tokenFromCookie(req.headers.cookie)
    if (fromCookie !== undefined && sameSecret(fromCookie, expected.toString('utf8'))) return true

    forbid(res)
    return false
  }
}
