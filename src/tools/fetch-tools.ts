/**
 * `cocos_fetch` — 从 GitHub 取文件：自动挑镜像、校验、失败换下一个。
 *
 * 背景（`docs/cocos-install-session-review-plan.md`）：本机直连 GitHub 只有 50–60 KB/s，
 * `raw.githubusercontent.com` 还经常拒绝连接，一次安装光下载就花了 35 分钟。公开镜像节点
 * 的可用率又很低——40 个样本里 12 个可用，另有 4 个返回 HTTP 200 但内容是提示页。所以这里
 * 不写死任何镜像：每次都先测速，下载后按字节校验，任何一项不过就换下一条线路。
 *
 * 两种用法：
 * - 单文件：`url` + `dest`（可选 `expectedBytes`）。
 * - 仓库子目录：`tree` = { repo, ref, prefix, destDir }。用 git/trees API 取清单，把 `prefix/`
 *   下的每个 blob 下到 `destDir/`，逐个按清单里的 size 校验。引擎的
 *   native/external/emscripten 就是这么补的：整仓归档几百 MB，子目录只要 14.5 MB。
 *
 * 两条边界：
 * - 只访问 github.com / codeload.github.com / raw.githubusercontent.com / api.github.com，
 *   镜像前缀只拼在这些地址前面；重定向手动跟随，每一跳都要求 https 且主机在允许名单里；
 * - 只写安装根之下的路径，且总是先写 `.part`、校验通过后再改名，失败不留半成品。
 *
 * 信任链（镜像是不受信任的第三方，所以完整性不能靠它）：
 * - 单文件模式下，可执行、归档、脚本类文件必须带 `expectedSha256` 才允许走镜像，没有哈希只走直连
 *   （直连是到 GitHub 自身的 TLS）；其它文件不带哈希也可以走镜像，带了就校验。
 * - 子目录模式的清单固定从 api.github.com 直连取，每个文件下载后按清单里的 git blob SHA-1 校验，
 *   所以文件本身可以放心走镜像。
 * - 写入途中一旦超过期望大小（或硬上限）立即中止，镜像没法用无限流把盘写满。
 *
 * 取消与超时：每个请求的 signal 都与 `exec.signal` 合并，调用方取消后不会再有请求在飞。
 *
 * @module dsh-cocos-workbench/tools/fetch-tools
 */

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { Context } from '@deepseek-ai/cordis'
import { installRootPath } from '../env/install-root.js'
import { profileDirectory } from '../env/profile.js'
import { COCOS_FETCH } from '../gating/names.js'

/** 允许访问的主机。镜像前缀只拼在这些地址前面。 */
const ALLOWED_HOSTS: ReadonlySet<string> = new Set([
  'github.com',
  'codeload.github.com',
  'raw.githubusercontent.com',
  'api.github.com',
])

/**
 * 实测可用、吞吐靠前的镜像（2026-11-30 在本机网络测得）。
 * 运行时仍会测速，这里只是抓不到节点列表时的兜底。
 */
export const BUILTIN_MIRRORS: readonly string[] = [
  'https://gh-proxy.com/',
  'https://ghproxy.monkeyray.net/',
  'https://git.tangbai.cc/',
  'https://ghfast.top/',
  'https://fastgit.cc/',
  'https://ghproxy.imciel.com/',
  'https://gh.monlor.com/',
]

/** moretools.app 的 GitHub 加速节点页。节点直接写在 HTML 里，抓下来就能用。 */
const MIRROR_INDEX_URL = 'https://www.moretools.app/zh-CN/github-proxy'
/** 节点页自己（含它的跳转）允许出现的主机。 */
const INDEX_HOSTS: ReadonlySet<string> = new Set(['www.moretools.app', 'moretools.app'])

/** 镜像缓存文件名，放在 DSH profile 目录下。 */
const MIRROR_CACHE_FILE = 'gh-mirrors.json'

/** 镜像缓存与进程内索引的存活时间。 */
const MIRROR_CACHE_MS = 24 * 60 * 60 * 1000
const MIRROR_INDEX_TIMEOUT_MS = 20_000

/** 从节点页最多取多少个节点参与测速。 */
const INDEX_LIMIT = 24

/** 测速：每条线路最多看这么多字节、等这么久；同时测几条。 */
const PROBE_BYTES = 64 * 1024
const PROBE_TIMEOUT_MS = 4_000
const PROBE_CONCURRENCY = 16

/** 测速通过的线路里，按吞吐取前几名优先尝试完整下载。 */
const RANKED_LIMIT = 3

/** 直连满足其一就不必再测镜像。 */
const FAST_ENOUGH_BYTES_PER_SECOND = 1024 * 1024
const FAST_ENOUGH_SMALL_FILE_MS = 2_000

/**
 * 下载开始这么久之后，平均速度还低于这个值，就放弃这条线路换下一个。
 * 测速只看前 64 KB，看不出一条线路能持续多快；镜像的吞吐又随时段大幅波动
 * （同一个节点先后测到 16 MB/s 与 244 KB/s），所以下载中途也要有一次判断。
 * 最后一条线路不放弃，免得全部偏慢时把能用的也丢掉。
 */
const SLOW_AFTER_MS = 20_000
const SLOW_BYTES_PER_SECOND = 200 * 1024

/** 单个请求的默认超时。 */
const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000

/** 子目录模式：单个文件的超时、并发数与文件数上限。 */
const TREE_FILE_TIMEOUT_MS = 2 * 60 * 1000
const TREE_CONCURRENCY = 6
const TREE_FILE_LIMIT = 500

/** 没有期望大小时的硬上限：镜像没法用一个无限流把盘写满。 */
const DEFAULT_MAX_BYTES = 4 * 1024 * 1024 * 1024
/** git/trees 清单的上限；大仓库的 recursive 清单也只有几 MB。 */
const LISTING_MAX_BYTES = 64 * 1024 * 1024
/** 节点页的上限，读够了就停。 */
const INDEX_PAGE_MAX_BYTES = 5 * 1024 * 1024

/** 手动跟随重定向时最多走几跳。 */
const MAX_REDIRECTS = 5

/**
 * 受保护的扩展名：可执行文件、归档、脚本与源码。这类内容进了引擎或编辑器就会被编译执行，
 * 所以经不受信任的镜像下载之前必须知道它应该长什么样（`expectedSha256`）。
 */
const PROTECTED_EXTENSIONS: ReadonlySet<string> = new Set([
  // 二进制与库
  'exe', 'dll', 'node', 'pyd', 'so', 'dylib', 'wasm', 'lib', 'a', 'sys', 'scr', 'com', 'msi', 'jar', 'class',
  // 归档：里面装的通常就是上面这些
  'zip', '7z', 'rar', 'tar', 'gz', 'tgz', 'xz', 'bz2', 'deb', 'rpm', 'apk', 'appimage',
  // 脚本与源码
  'bat', 'cmd', 'ps1', 'sh', 'vbs', 'js', 'mjs', 'cjs', 'ts', 'py',
])

/** 目标文件的扩展名是否属于受保护的那一类（`.tar.gz` 看最后一段，`.d.ts` 算 `.ts`）。 */
export function isProtectedDest(dest: string): boolean {
  return PROTECTED_EXTENSIONS.has(extname(dest).toLowerCase().replace(/^\./, ''))
}

/**
 * 镜像主机是否可能是公网地址。只做字面判断：IP 形式落在环回、私有、链路本地、未指定、
 * 组播与保留段上的，以及 `localhost`，一律不算。域名解析到内网的情况这里看不出来，
 * 由重定向逐跳复查兜底。
 */
export function isPublicMirrorHost(host: string): boolean {
  const name = host.toLowerCase()
  if (name === 'localhost' || name.endsWith('.localhost')) return false
  if (name.startsWith('[') && name.endsWith(']')) {
    // IPv6 字面量：只放过全球单播地址（2000::/3）。
    const body = name.slice(1, -1)
    return /^[23][0-9a-f]{3}:/.test(body)
  }
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(name)
  if (match === null) return true
  const first = Number(match[1])
  const second = Number(match[2])
  if (first === 0 || first === 10 || first === 127) return false
  if (first === 169 && second === 254) return false
  if (first === 172 && second >= 16 && second <= 31) return false
  if (first === 192 && second === 168) return false
  if (first === 100 && second >= 64 && second <= 127) return false
  return first < 224
}

/** 有些镜像与 GitHub 的 API 对没有 UA 的请求直接拒绝。 */
const USER_AGENT = 'dsh-cocos-workbench/cocos_fetch'

/** `fetch` 的类型，测试时可以换成本地桩。 */
type Fetch = typeof fetch

/** 测试注入点。 */
export interface FetchDeps {
  /** 替换全局 `fetch`。 */
  readonly fetch?: Fetch
  /** 替换镜像池（内置 + 节点页）。给出后不再访问节点页。 */
  readonly mirrors?: readonly string[]
  /** 下载开始多久之后判断线路是否太慢。只给验证脚本把等待缩短用。 */
  readonly slowAfterMs?: number
  /** 没有期望大小时的硬上限。只给验证脚本把它调小用。 */
  readonly maxBytes?: number
}

/** 一条线路：空前缀是直连。 */
interface Route {
  prefix: string
  label: string
}

const DIRECT: Route = { prefix: '', label: 'direct' }

/** 什么都知道不了的下载（比如清单本身）：只按状态码、长度和文件头校验。 */
const NO_INTEGRITY: Expected = { bytes: null, sha256: null, gitBlobSha1: null }

/** 一次测速的结果。 */
interface Probe {
  label: string
  ok: boolean
  /** 响应体在字节上限内就读完了（小文件）。 */
  completed: boolean
  http: number | null
  bytes: number
  elapsedMs: number
  reason: string | null
}

/** 一次完整下载尝试的结果，原样进输出。 */
interface Attempt {
  mirror: string
  http: number | null
  bytes: number
  verdict: string
}

interface Failure {
  ok: false
  http: number | null
  bytes: number
  verdict: string
}

interface Success {
  ok: true
  http: number
  bytes: number
  verdict: 'verified'
  elapsedMs: number
}

type Outcome = Failure | Success

/** 下载中途因速度太低主动放弃。 */
class SlowRoute extends Error {
  constructor(bytes: number, elapsedMs: number) {
    super(`too slow: ${Math.round(bytes / 1024 / (elapsedMs / 1000))} KB/s after ${Math.round(elapsedMs / 1000)}s`)
    this.name = 'SlowRoute'
  }
}

/** 这一条线路下载中途要不要因为慢而放弃。 */
interface SlowPolicy {
  giveUpWhenSlow: boolean
  slowAfterMs: number
}

/** 子目录模式里一个文件的结果。 */
interface FileOutcome {
  path: string
  bytes: number
  ok: boolean
  mirror: string | null
  verdict: string | null
}

/** git/trees API 清单里要下载的一条。 */
interface TreeFile {
  path: string
  bytes: number
  /** 清单给出的 git blob SHA-1；清单缺它或格式不对时为 null，这种文件不下载。 */
  sha: string | null
}

/** 重定向指向了不允许的地址；记成这条线路的失败原因。 */
class RedirectRefused extends Error {
  constructor(message: string) {
    super(`redirect refused: ${message}`)
    this.name = 'RedirectRefused'
  }
}

/** 写入途中超过了大小上限。 */
class TooLarge extends Error {
  constructor(readonly bytes: number, readonly cap: number) {
    super(`size cap exceeded: more than ${cap} bytes`)
    this.name = 'TooLarge'
  }
}

/** 这条线路上允许出现的主机：GitHub 自身，加上（镜像线路）镜像自己的主机。 */
function allowedHostsFor(route: Route): ReadonlySet<string> {
  if (route.prefix === '') return ALLOWED_HOSTS
  const mirrorHost = new URL(route.prefix).hostname.toLowerCase()
  return new Set([...ALLOWED_HOSTS, mirrorHost])
}

/**
 * 发请求并逐跳复查重定向。
 *
 * `fetch` 默认自己跟随重定向，跟到哪儿没人管：镜像完全可以 302 到内网地址或另一个主机。
 * 这里改成手动跟随，每一跳都要求 https，且主机在 `allowedHosts` 里；不满足就抛
 * {@link RedirectRefused}，并且不会去碰那个地址。
 */
async function fetchChecked(
  fetchImpl: Fetch,
  url: string,
  init: RequestInit,
  allowedHosts: ReadonlySet<string>,
): Promise<Response> {
  let current = url
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const response = await fetchImpl(current, { ...init, redirect: 'manual' })
    if (response.status < 300 || response.status >= 400 || response.status === 304) return response
    const location = response.headers.get('location')
    await response.body?.cancel()
    // 没有 Location 的 3xx 当普通响应交回去，由调用方按状态码拒绝。
    if (location === null) return response
    let next: URL
    try {
      next = new URL(location, current)
    } catch {
      throw new RedirectRefused(`malformed Location: ${location.slice(0, 80)}`)
    }
    const host = next.hostname.toLowerCase()
    if (next.protocol !== 'https:' || !allowedHosts.has(host)) {
      throw new RedirectRefused(`not allowed to follow to ${next.protocol}//${host}`)
    }
    current = next.toString()
  }
  throw new RedirectRefused(`more than ${MAX_REDIRECTS} redirects`)
}

/** 读文本响应，但最多读 `maxBytes`，读够就停，不让一个超大响应占满内存。 */
async function readTextCapped(response: Response, maxBytes: number): Promise<string> {
  const declared = response.headers.get('content-length')
  if (declared !== null && /^\d+$/.test(declared) && Number(declared) > maxBytes) throw new TooLarge(Number(declared), maxBytes)
  if (response.body === null) return ''
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let bytes = 0
  for (;;) {
    const chunk = await reader.read()
    if (chunk.done) break
    bytes += chunk.value.byteLength
    if (bytes > maxBytes) {
      await reader.cancel().catch(() => undefined)
      throw new TooLarge(bytes, maxBytes)
    }
    chunks.push(chunk.value)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/** 一次下载的失败原因是不是内容层面的：大小、哈希或文件头不对。 */
function isContentFailure(verdict: string): boolean {
  return /mismatch|truncated|HTML page|empty response|not a |bad signature|not JSON/.test(verdict)
}

/** git 对一个 blob 的 SHA-1：`"blob <size>\0"` 加内容，和 git/trees 清单里的 `sha` 同一口径。 */
function gitBlobSha1(body: Buffer): string {
  return createHash('sha1').update(`blob ${body.length}\0`).update(body).digest('hex')
}

/**
 * 把 GitHub 地址规范化，非 GitHub 地址返回 null。
 *
 * codeload 的 `/zip/refs/tags/x` 形式改写成 `github.com/<o>/<r>/archive/refs/tags/x.zip`：
 * 镜像普遍只认后者，直连两种都认。
 */
export function normalizeGitHubUrl(raw: string): string | null {
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    return null
  }
  if (parsed.protocol !== 'https:') return null
  const archive = /^\/([^/]+)\/([^/]+)\/(zip|tar\.gz|legacy\.tar\.gz)\/refs\/(heads|tags)\/(.+)$/.exec(parsed.pathname)
  if (parsed.hostname === 'codeload.github.com') {
    if (archive === null) return null
    const owner = archive[1] ?? ''
    const repo = archive[2] ?? ''
    const extension = archive[3] === 'zip' ? 'zip' : 'tar.gz'
    const kind = archive[4] ?? ''
    const name = archive[5] ?? ''
    return `https://github.com/${owner}/${repo}/archive/refs/${kind}/${name}.${extension}`
  }
  if (!ALLOWED_HOSTS.has(parsed.hostname)) return null
  parsed.hash = ''
  return parsed.toString()
}

/**
 * 看文件头判断拿到的是不是要的东西。
 *
 * 这一步是给「HTTP 200 但内容是提示页」和「连接中途断掉只剩半个文件」准备的：
 * 实测有镜像对任何地址都回一个 200 的页面，直连 raw 也会把 `.d.ts` 截断后仍返回 200。
 */
export function inspectHead(head: Buffer, fileName: string): string | null {
  const text = head.toString('utf8', 0, Math.min(head.length, 1024)).trimStart().toLowerCase()
  if (text.startsWith('<!doctype html') || text.startsWith('<html')) {
    return 'the response is an HTML page, not the requested file'
  }
  const extension = extname(fileName).toLowerCase()
  if (extension === '.zip') {
    const zip = head.length >= 4 && head[0] === 0x50 && head[1] === 0x4b && head[2] === 0x03 && head[3] === 0x04
    return zip ? null : 'not a zip archive (bad signature)'
  }
  if (extension === '.gz' || extension === '.tgz') {
    const gzip = head.length >= 2 && head[0] === 0x1f && head[1] === 0x8b
    return gzip ? null : 'not a gzip stream (bad signature)'
  }
  if (extension === '.json') {
    return text.startsWith('{') || text.startsWith('[') ? null : 'not JSON'
  }
  return null
}

/** 节点页里会出现、但不是镜像的主机（示例地址、页面自己的链接、GitHub 本身）。 */
const NOT_A_MIRROR: readonly string[] = [
  'example.com',
  'example.org',
  'example.net',
  'github.com',
  'githubusercontent.com',
  'moretools.app',
  'gitee.com',
  'npmjs.com',
]

function isExcludedHost(host: string): boolean {
  return NOT_A_MIRROR.some((domain) => host === domain || host.endsWith(`.${domain}`))
}

/** 从节点页 HTML 里取出镜像前缀，去掉示例地址与内置已有的。 */
export function parseMirrorIndex(html: string): string[] {
  const found: string[] = []
  for (const match of html.matchAll(/<span[^>]*font-mono[^>]*>\s*(https:\/\/[^<\s]+)\s*<\/span>/gi)) {
    const url = match[1]
    if (url === undefined) continue
    const prefix = url.endsWith('/') ? url : `${url}/`
    let host: string
    try {
      host = new URL(prefix).hostname.toLowerCase()
    } catch {
      continue
    }
    if (isExcludedHost(host) || !isPublicMirrorHost(host) || BUILTIN_MIRRORS.includes(prefix) || found.includes(prefix)) continue
    found.push(prefix)
    if (found.length >= INDEX_LIMIT) break
  }
  return found
}

/** `path` 是否落在 `root` 之内（不含 `root` 本身）。 */
function insideOf(root: string, path: string): string | null {
  if (!isAbsolute(path)) return null
  const absolute = resolve(path)
  const rel = relative(resolve(root), absolute)
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null
  return absolute
}

/** 候选线路：直连在前，镜像按主机名去重；内网与环回地址的"镜像"不要。 */
function buildRoutes(mirrors: readonly string[]): Route[] {
  const routes: Route[] = [DIRECT]
  const seen = new Set<string>()
  for (const prefix of mirrors) {
    let host: string
    try {
      host = new URL(prefix).hostname
    } catch {
      continue
    }
    if (seen.has(host) || !isPublicMirrorHost(host)) continue
    seen.add(host)
    routes.push({ prefix, label: host })
  }
  return routes
}

function isHtmlType(contentType: string | null): boolean {
  return contentType !== null && /text\/html/i.test(contentType)
}

/** 失败原因：先区分调用方取消与超时，再带上原始错误。 */
function describeError(error: unknown, signal: AbortSignal, timeout: AbortSignal): string {
  if (signal.aborted) return 'cancelled'
  if (timeout.aborted) return 'timeout'
  if (error instanceof Error) return `${error.name}: ${error.message}`.slice(0, 200)
  return String(error).slice(0, 200)
}

/** 有限的并发。 */
async function mapLimit<T, R>(items: readonly T[], limit: number, task: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length)
  let next = 0
  const workers: Promise<void>[] = []
  for (let worker = 0; worker < Math.min(limit, items.length); worker++) {
    workers.push((async () => {
      for (;;) {
        const index = next++
        const item = items[index]
        if (item === undefined) return
        results[index] = await task(item)
      }
    })())
  }
  await Promise.all(workers)
  return results
}

/** 测一条线路：看状态码、内容类型，再读最多 {@link PROBE_BYTES} 估吞吐。 */
async function probe(fetchImpl: Fetch, route: Route, url: string, signal: AbortSignal): Promise<Probe> {
  const started = Date.now()
  const timeout = AbortSignal.timeout(PROBE_TIMEOUT_MS)
  const finish = (ok: boolean, http: number | null, bytes: number, reason: string | null, completed = false): Probe => ({
    label: route.label,
    ok,
    completed,
    http,
    bytes,
    elapsedMs: Date.now() - started,
    reason,
  })
  try {
    const response = await fetchChecked(fetchImpl, route.prefix + url, {
      signal: AbortSignal.any([signal, timeout]),
      headers: { 'user-agent': USER_AGENT },
    }, allowedHostsFor(route))
    if (response.status !== 200) {
      await response.body?.cancel()
      return finish(false, response.status, 0, `HTTP ${response.status}`)
    }
    if (isHtmlType(response.headers.get('content-type'))) {
      await response.body?.cancel()
      return finish(false, 200, 0, 'HTML page')
    }
    if (response.body === null) return finish(false, 200, 0, 'no body')
    const reader = response.body.getReader()
    let bytes = 0
    let completed = false
    while (bytes < PROBE_BYTES) {
      const chunk = await reader.read()
      if (chunk.done) {
        completed = true
        break
      }
      bytes += chunk.value?.byteLength ?? 0
    }
    if (!completed) await reader.cancel().catch(() => undefined)
    return finish(true, 200, bytes, null, completed)
  } catch (error) {
    if (error instanceof RedirectRefused) return finish(false, null, 0, error.message)
    return finish(false, null, 0, describeError(error, signal, timeout))
  }
}

function bytesPerSecond(probed: Probe): number {
  return probed.elapsedMs === 0 ? 0 : (probed.bytes / probed.elapsedMs) * 1000
}

/** 直连够快就不折腾镜像：大文件看吞吐，小文件看是否很快读完。 */
function directIsGoodEnough(probed: Probe): boolean {
  if (!probed.ok) return false
  return bytesPerSecond(probed) >= FAST_ENOUGH_BYTES_PER_SECOND
    || (probed.completed && probed.elapsedMs <= FAST_ENOUGH_SMALL_FILE_MS)
}

/**
 * 决定尝试顺序。先只测直连：够快就不去打扰镜像；不够快再并发测全部镜像，通过的
 * 前几名排前面，没通过的排在后面——测速失败不等于下载一定失败。
 */
async function rankRoutes(
  fetchImpl: Fetch,
  url: string,
  routes: Route[],
  allowMirror: boolean,
  signal: AbortSignal,
): Promise<{ ordered: Route[]; probes: Probe[] }> {
  const direct = await probe(fetchImpl, DIRECT, url, signal)
  if (!allowMirror || signal.aborted || directIsGoodEnough(direct)) return { ordered: routes, probes: [direct] }
  const rest = await mapLimit(routes.slice(1), PROBE_CONCURRENCY, (route) => probe(fetchImpl, route, url, signal))
  const probes = [direct, ...rest]
  const passed = new Set(
    probes
      .filter((entry) => entry.ok)
      .sort((a, b) => bytesPerSecond(b) - bytesPerSecond(a))
      .slice(0, RANKED_LIMIT)
      .map((entry) => entry.label),
  )
  const ordered = [...routes.filter((route) => passed.has(route.label)), ...routes.filter((route) => !passed.has(route.label))]
  return { ordered, probes }
}

/** 一次下载要知道的"应该长什么样"：期望大小、SHA-256（单文件模式）、git blob SHA-1（子目录模式）。 */
interface Expected {
  bytes: number | null
  sha256: string | null
  gitBlobSha1: string | null
}

/**
 * 下载一条线路：流式写 `.part`，校验都过才改名。写入途中超过期望大小（或硬上限）即中止。
 */
async function download(
  fetchImpl: Fetch,
  route: Route,
  url: string,
  dest: string,
  expected: Expected,
  maxBytes: number,
  timeoutMs: number,
  signal: AbortSignal,
  policy: SlowPolicy,
): Promise<Outcome> {
  const started = Date.now()
  const part = `${dest}.part`
  const timeout = AbortSignal.timeout(timeoutMs)
  const fail = (http: number | null, bytes: number, verdict: string): Failure => ({ ok: false, http, bytes, verdict })
  // 期望大小已知时就用它当上限；否则用硬上限。
  const cap = expected.bytes ?? maxBytes
  const sha256 = expected.sha256 === null ? null : createHash('sha256')
  // git blob 的哈希以 `"blob <size>\0"` 开头，所以必须先知道大小；没有大小就不算它。
  const blobSha1 = expected.gitBlobSha1 === null || expected.bytes === null
    ? null
    : createHash('sha1').update(`blob ${expected.bytes}\0`)
  let handle: Awaited<ReturnType<typeof open>> | null = null
  let bytes = 0
  let http: number | null = null
  try {
    const response = await fetchChecked(fetchImpl, route.prefix + url, {
      signal: AbortSignal.any([signal, timeout]),
      headers: { 'user-agent': USER_AGENT },
    }, allowedHostsFor(route))
    http = response.status
    if (response.status !== 200) {
      await response.body?.cancel()
      return fail(http, 0, `HTTP ${response.status}`)
    }
    if (isHtmlType(response.headers.get('content-type'))) {
      await response.body?.cancel()
      return fail(http, 0, 'HTML page')
    }
    if (response.body === null) return fail(http, 0, 'no body')
    await mkdir(dirname(dest), { recursive: true })
    handle = await open(part, 'w')
    const reader = response.body.getReader()
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      const piece = chunk.value ?? new Uint8Array(0)
      bytes += piece.byteLength
      // 上限在写入途中就生效：镜像没法用一个无限流把盘写满。
      if (bytes > cap) {
        await reader.cancel().catch(() => undefined)
        throw new TooLarge(bytes, cap)
      }
      await handle.write(piece)
      sha256?.update(piece)
      blobSha1?.update(piece)
      const elapsed = Date.now() - started
      if (policy.giveUpWhenSlow && elapsed >= policy.slowAfterMs && (bytes / elapsed) * 1000 < SLOW_BYTES_PER_SECOND) {
        throw new SlowRoute(bytes, elapsed)
      }
    }
    await handle.close()
    handle = null
    // 校验一：响应声明的长度与实际一致（连接中途断开时两者不等，而状态码仍是 200）。
    const declared = response.headers.get('content-length')
    if (declared !== null && /^\d+$/.test(declared) && Number(declared) !== bytes) {
      return fail(http, bytes, `truncated: Content-Length ${declared} but received ${bytes}`)
    }
    // 校验二：调用方给出的期望大小（写入途中超限的那部分已经在循环里拦下了）。
    if (expected.bytes !== null && expected.bytes !== bytes) {
      return fail(http, bytes, `size mismatch: expected ${expected.bytes} but received ${bytes}`)
    }
    // 校验三：不是空文件。
    if (bytes === 0) return fail(http, 0, 'empty response')
    // 校验四：文件头。
    const head = Buffer.allocUnsafe(Math.min(bytes, 512))
    const readerHandle = await open(part, 'r')
    try {
      await readerHandle.read(head, 0, head.length, 0)
    } finally {
      await readerHandle.close()
    }
    const problem = inspectHead(head, dest)
    if (problem !== null) return fail(http, bytes, problem)
    // 校验五：SHA-256（单文件模式下调用方给了才校验）。
    if (sha256 !== null && expected.sha256 !== null) {
      const actual = sha256.digest('hex')
      if (actual !== expected.sha256) return fail(http, bytes, `sha256 mismatch: expected ${expected.sha256} but got ${actual}`)
    }
    // 校验六：git blob SHA-1（子目录模式，清单直连取回，是这一路的信任锚）。
    if (blobSha1 !== null && expected.gitBlobSha1 !== null) {
      const actual = blobSha1.digest('hex')
      if (actual !== expected.gitBlobSha1) {
        return fail(http, bytes, `sha mismatch: the listing says ${expected.gitBlobSha1} but got ${actual}`)
      }
    }
    await rename(part, dest)
    return { ok: true, http: 200, bytes, verdict: 'verified', elapsedMs: Date.now() - started }
  } catch (error) {
    if (error instanceof SlowRoute) return fail(http, bytes, error.message)
    if (error instanceof TooLarge) {
      // 期望大小已知时，超限就是大小不符，用同一个说法让模型一眼看懂。
      return fail(http, bytes, expected.bytes === null
        ? `${error.message} (aborted after ${bytes} bytes)`
        : `size mismatch: expected ${expected.bytes} but received more than ${cap} (aborted at ${bytes} bytes)`)
    }
    if (error instanceof RedirectRefused) return fail(http, 0, error.message)
    return fail(http, bytes, describeError(error, signal, timeout))
  } finally {
    if (handle !== null) await handle.close().catch(() => undefined)
    // 成功时 `.part` 已改名，这里的删除只会清掉失败留下的半成品。
    await rm(part, { force: true }).catch(() => undefined)
  }
}

/** 读取磁盘上的镜像缓存；没有或过期都返回 null。 */
function readMirrorCache(): { fetchedAt: number; mirrors: string[] } | null {
  const { path } = profileDirectory()
  if (path === null) return null
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(path, MIRROR_CACHE_FILE), 'utf8'))
    if (typeof parsed !== 'object' || parsed === null) return null
    const record = parsed as { fetchedAt?: unknown; mirrors?: unknown }
    if (typeof record.fetchedAt !== 'number' || !Array.isArray(record.mirrors)) return null
    if (Date.now() - record.fetchedAt > MIRROR_CACHE_MS) return null
    return { fetchedAt: record.fetchedAt, mirrors: record.mirrors.filter((entry): entry is string => typeof entry === 'string') }
  } catch {
    return null
  }
}

interface IndexCache {
  at: number
  mirrors: string[]
}

let indexCache: IndexCache | undefined

/** 从节点页补充镜像。抓不到、解析不出都静默返回空列表，内置的那几个照常可用。 */
async function loadIndexMirrors(fetchImpl: Fetch, signal: AbortSignal): Promise<string[]> {
  if (indexCache !== undefined && Date.now() - indexCache.at < MIRROR_CACHE_MS) return indexCache.mirrors
  const cached = readMirrorCache()
  if (cached !== null) {
    indexCache = { at: cached.fetchedAt, mirrors: cached.mirrors }
    return cached.mirrors
  }
  const timeout = AbortSignal.timeout(MIRROR_INDEX_TIMEOUT_MS)
  try {
    const response = await fetchChecked(fetchImpl, MIRROR_INDEX_URL, {
      signal: AbortSignal.any([signal, timeout]),
      headers: { 'user-agent': USER_AGENT },
    }, INDEX_HOSTS)
    if (response.status !== 200) return []
    const mirrors = parseMirrorIndex(await readTextCapped(response, INDEX_PAGE_MAX_BYTES))
    indexCache = { at: Date.now(), mirrors }
    const { path } = profileDirectory()
    if (path !== null) {
      await writeFile(join(path, MIRROR_CACHE_FILE), JSON.stringify({ fetchedAt: indexCache.at, mirrors })).catch(
        () => undefined,
      )
    }
    return mirrors
  } catch {
    return []
  }
}

/** 清单里的 `prefix/` 下的 blob；路径有一点点不对就整个拒绝。 */
function selectTreeFiles(value: unknown, prefix: string, destDir: string): { files: TreeFile[]; truncated: boolean } | null {
  if (typeof value !== 'object' || value === null) return null
  const record = value as { tree?: unknown; truncated?: unknown }
  if (!Array.isArray(record.tree)) return null
  const files: TreeFile[] = []
  for (const entry of record.tree) {
    if (typeof entry !== 'object' || entry === null) continue
    const item = entry as { path?: unknown; size?: unknown; type?: unknown; sha?: unknown }
    if (item.type !== 'blob' || typeof item.path !== 'string' || typeof item.size !== 'number') continue
    if (!item.path.startsWith(`${prefix}/`)) continue
    const relativePath = item.path.slice(prefix.length + 1)
    if (relativePath === '' || relativePath.includes('\0') || relativePath.split('/').includes('..')) continue
    if (insideOf(destDir, resolve(destDir, relativePath)) === null) continue
    // 清单里的 sha 是这一路的信任锚；格式不对的当作没有，这个文件就不下。
    const sha = typeof item.sha === 'string' && /^[0-9a-f]{40}$/.test(item.sha) ? item.sha : null
    files.push({ path: join(destDir, ...relativePath.split('/')), bytes: item.size, sha })
  }
  return { files, truncated: record.truncated === true }
}

/** 造一个 `cocos_fetch`。`deps` 是给验证脚本换 `fetch` 与镜像池用的。 */
export function createFetchTool(deps: FetchDeps = {}) {
  const fetchImpl: Fetch = deps.fetch ?? fetch
  const slowAfterMs = deps.slowAfterMs === undefined ? SLOW_AFTER_MS : deps.slowAfterMs

  async function mirrors(signal: AbortSignal): Promise<readonly string[]> {
    if (deps.mirrors !== undefined) return deps.mirrors
    return [...BUILTIN_MIRRORS, ...(await loadIndexMirrors(fetchImpl, signal))]
  }

  const tool = defineTool({
    name: COCOS_FETCH,
    description:
      'Download a file from GitHub (repository archive, raw file or API response) to a path under the Cocos install '
      + 'root, or fetch a whole repository subdirectory. Direct GitHub access is slow and unreliable on this network, '
      + 'so the tool races a pool of public mirrors against the direct route, prefers the fastest route that passes a '
      + 'short probe, streams the download and verifies the bytes (HTTP 200, not an HTML page, declared length, '
      + 'expected size, file signature, and a hash whenever one is known), falling through to the next route on any '
      + 'mismatch. Mirrors are untrusted: an executable, archive or script file needs expectedSha256 before a mirror '
      + 'may serve it (without one it is fetched directly from GitHub), and a download stops as soon as it exceeds its '
      + 'expected size. Use it instead of curl for every GitHub download during an environment install. Mode 1: '
      + 'url + dest (+ expectedBytes, expectedSha256). Mode 2: tree { repo, ref, prefix, destDir } lists the '
      + 'repository directly through the git/trees API and downloads every blob under prefix/, each checked against '
      + 'the size and the git blob SHA-1 the listing gives — this is how the engine\'s native/external/emscripten '
      + 'directory is filled in. Only paths under the install root are written. Pass mirror=false to force the direct '
      + 'route.',
    parameters: {
      url: {
        type: 'string',
        description:
          'GitHub URL to download. codeload.github.com archive URLs are accepted and rewritten to the '
          + 'github.com/<owner>/<repo>/archive/... form mirrors understand.',
      },
      dest: {
        type: 'string',
        description: 'Absolute path to write, under the Cocos install root (D:\\DSH-Data\\cocos by default).',
      },
      expectedBytes: {
        type: 'integer',
        description: 'Size the file must have, when it is known (e.g. the size listed by the git/trees API).',
      },
      expectedSha256: {
        type: 'string',
        description:
          'SHA-256 the file must have (64 hex characters). Executables, archives and scripts (.exe .dll .node .wasm '
          + '.zip .tar.gz .js .ts ...) are only downloaded through a mirror when this is given; without it they use '
          + 'the direct route. For a GitHub release asset, the API lists it as the asset digest. Other file types '
          + 'may omit it.',
      },
      tree: {
        type: 'object',
        additionalProperties: false,
        properties: {
          repo: { type: 'string', required: true, description: 'Repository as owner/name, e.g. cocos/cocos-engine-external.' },
          ref: { type: 'string', required: true, description: 'Tag, branch or commit SHA.' },
          prefix: { type: 'string', required: true, description: 'Directory inside the repository to download, e.g. emscripten.' },
          destDir: { type: 'string', required: true, description: 'Absolute directory under the install root to mirror the files into.' },
        },
        description: 'Instead of url + dest: download every file under a repository directory.',
      },
      mirror: {
        type: 'boolean',
        default: true,
        description: 'Allow public mirrors. False forces the direct route. COCOS_FETCH_MIRROR=off in the host '
          + 'environment also forces the direct route.',
      },
      timeoutMs: {
        type: 'integer',
        description: 'Per-request budget in milliseconds. Defaults to 600000.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', description: 'True when every requested file was written and verified.' },
          message: { type: 'string', description: 'Human-readable summary: what was written, through which route, and why any route was rejected.' },
          path: { oneOf: [{ type: 'string' }, { type: 'null' }], description: 'The written file (single-file mode), else null.' },
          bytes: { type: 'integer', description: 'Bytes written.' },
          mirror: { oneOf: [{ type: 'string' }, { type: 'null' }], description: '"direct" or the mirror host that served the file; null when nothing was written.' },
          elapsedMs: { type: 'integer', description: 'Wall-clock time of the successful download (single-file mode).' },
          attempts: {
            type: 'array',
            description: 'Every route tried, in order, with the verdict that rejected it.',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                mirror: { type: 'string' },
                http: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
                bytes: { type: 'integer' },
                verdict: { type: 'string' },
              },
            },
          },
          files: {
            oneOf: [
              {
                type: 'array',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    path: { type: 'string' },
                    bytes: { type: 'integer' },
                    ok: { type: 'boolean' },
                    mirror: { oneOf: [{ type: 'string' }, { type: 'null' }] },
                    verdict: { oneOf: [{ type: 'string' }, { type: 'null' }] },
                  },
                },
              },
              { type: 'null' },
            ],
            description: 'Per-file outcomes (tree mode), else null.',
          },
          filesOk: { type: 'integer', description: 'Files written or already present with the right size (tree mode).' },
          filesFailed: { type: 'integer', description: 'Files that no route could deliver (tree mode).' },
        },
      },
      render(_args, value) {
        return [{ type: 'text', text: value.message ?? 'cocos_fetch produced no summary' }]
      },
    },
    async execute(args, exec) {
      const signal = exec.signal
      const timeoutMs = typeof args.timeoutMs === 'number' && args.timeoutMs > 0 ? Math.floor(args.timeoutMs) : DEFAULT_TIMEOUT_MS
      const maxBytes = deps.maxBytes ?? DEFAULT_MAX_BYTES
      const allowMirror = mirrorAllowed(args.mirror)
      // 哈希只认 64 位十六进制：别的写法直接拒绝，免得一个拼错的哈希把校验静默关掉。
      const expectedSha256 = typeof args.expectedSha256 === 'string' ? args.expectedSha256.trim().toLowerCase() : null
      const refused = (message: string) => ({
        ok: false,
        message,
        path: null,
        bytes: 0,
        mirror: null,
        elapsedMs: 0,
        attempts: [],
        files: null,
        filesOk: 0,
        filesFailed: 0,
      })
      const root = installRootPath()
      if (expectedSha256 !== null && !/^[0-9a-f]{64}$/.test(expectedSha256)) {
        return refused(`expectedSha256 must be 64 hex characters; got ${String(args.expectedSha256).slice(0, 80)}.`)
      }

      // 模式二：仓库子目录。
      if (args.tree !== undefined && args.tree !== null) {
        return fetchTree(fetchImpl, args.tree, root, await mirrors(signal), allowMirror, maxBytes, timeoutMs, signal, slowAfterMs)
      }

      // 模式一：单文件。
      if (typeof args.url !== 'string' || typeof args.dest !== 'string') {
        return refused('Pass either url + dest, or tree { repo, ref, prefix, destDir }.')
      }
      const url = normalizeGitHubUrl(args.url)
      if (url === null) return refused(`Only GitHub URLs are accepted (github.com, codeload.github.com, raw.githubusercontent.com, api.github.com): ${args.url}`)
      const dest = insideOf(root, args.dest)
      if (dest === null) return refused(`dest must be an absolute path under the install root ${root}: ${args.dest}`)
      const expectedBytes = typeof args.expectedBytes === 'number' && args.expectedBytes >= 0 ? args.expectedBytes : null

      // 信任链：受保护的那类文件（可执行、归档、脚本），没有哈希就不让镜像碰它。
      const mirrorPermitted = allowMirror && (expectedSha256 !== null || !isProtectedDest(dest))
      const policyNote = allowMirror && !mirrorPermitted
        ? ' Only the direct route is allowed for an executable, archive or script file without expectedSha256; pass expectedSha256 to allow mirrors.'
        : ''

      const routes = mirrorPermitted ? buildRoutes(await mirrors(signal)) : [DIRECT]
      const { ordered } = await rankRoutes(fetchImpl, url, routes, mirrorPermitted, signal)
      const attempts: Attempt[] = []
      const started = Date.now()
      for (const [index, route] of ordered.entries()) {
        const outcome = await download(fetchImpl, route, url, dest, { bytes: expectedBytes, sha256: expectedSha256, gitBlobSha1: null }, maxBytes, timeoutMs, signal, {
          giveUpWhenSlow: index < ordered.length - 1,
          slowAfterMs,
        })
        attempts.push({ mirror: route.label, http: outcome.http, bytes: outcome.bytes, verdict: outcome.verdict })
        if (outcome.ok) {
          return {
            ok: true,
            message: [
              `Downloaded ${outcome.bytes} bytes to ${dest} via ${route.label} in ${((Date.now() - started) / 1000).toFixed(1)}s.`,
              `Verified: HTTP 200, not HTML, declared length${expectedBytes === null ? '' : ', expected size'}${expectedSha256 === null ? '' : ', SHA-256'}, file signature.`,
              attempts.length > 1 ? `Earlier routes were rejected: ${attempts.slice(0, -1).map((entry) => `${entry.mirror} (${entry.verdict})`).join('; ')}.` : '',
            ].filter(Boolean).join(' '),
            path: dest,
            bytes: outcome.bytes,
            mirror: route.label,
            elapsedMs: Date.now() - started,
            attempts,
            files: null,
            filesOk: 1,
            filesFailed: 0,
          }
        }
        if (signal.aborted) break
      }
      return {
        ok: false,
        message: [
          `Download failed; nothing was written to ${dest}.`,
          attempts.length === 0
            ? 'No route was available.'
            : `Routes tried: ${attempts.map((entry) => `${entry.mirror} (${entry.verdict})`).join('; ')}.`,
          policyNote,
        ].filter(Boolean).join(' '),
        path: null,
        bytes: 0,
        mirror: null,
        elapsedMs: 0,
        attempts,
        files: null,
        filesOk: 0,
        filesFailed: 0,
      }
    },
    // 唯一没有 presentCall 的工具：缺了它，下载在 UI 上只剩一行通用标题，
    // 看不出下的是哪个仓库、写到哪里——而这两点正是事后要复核的东西。
    presentCall(args) {
      const tree = args.tree as { repo?: string; prefix?: string } | undefined
      const title = tree === undefined
        ? `cocos_fetch ${String(args.url ?? '')}`
        : `cocos_fetch ${tree.repo ?? ''} ${tree.prefix ?? ''}`.trim()
      // 写文件，不是读：kind 让 UI 用「产出物」而不是「查询」的方式呈现。
      return { card: 'generic', title, kind: 'fetch' }
    },
  })

  /** 子目录模式：取清单，再把每个 blob 下到 destDir。 */
  async function fetchTree(
    impl: Fetch,
    tree: { repo: unknown; ref: unknown; prefix: unknown; destDir: unknown },
    root: string,
    mirrorPool: readonly string[],
    allowMirror: boolean,
    maxBytes: number,
    budgetMs: number,
    signal: AbortSignal,
    slowAfterMs: number,
  ) {
    const empty = (message: string) => ({
      ok: false,
      message,
      path: null,
      bytes: 0,
      mirror: null,
      elapsedMs: 0,
      attempts: [],
      files: null,
      filesOk: 0,
      filesFailed: 0,
    })
    const repo = typeof tree.repo === 'string' ? tree.repo.trim() : ''
    const ref = typeof tree.ref === 'string' ? tree.ref.trim() : ''
    const prefix = typeof tree.prefix === 'string' ? tree.prefix.trim().replace(/^\/+|\/+$/g, '') : ''
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return empty(`tree.repo must look like owner/name: ${String(tree.repo)}`)
    if (ref === '' || prefix === '' || prefix.split('/').includes('..')) {
      return empty('tree.ref and tree.prefix must be non-empty; prefix is a directory path inside the repository.')
    }
    if (typeof tree.destDir !== 'string') return empty('tree.destDir must be a string.')
    const destDir = insideOf(root, tree.destDir)
    if (destDir === null) return empty(`tree.destDir must be an absolute path under the install root ${root}: ${String(tree.destDir)}`)

    const listingUrl = `https://api.github.com/repos/${repo}/git/trees/${encodeURIComponent(ref)}?recursive=1`
    // 清单是这一路的信任锚：固定从 api.github.com 直连取，不经过任何镜像。
    const scratch = join(tmpdir(), `dsh-cocos-fetch-${process.pid}-${Date.now()}.json`)
    const attempts: Attempt[] = []
    let listing: unknown
    const listed = await download(impl, DIRECT, listingUrl, scratch, NO_INTEGRITY, LISTING_MAX_BYTES, budgetMs, signal, {
      giveUpWhenSlow: false,
      slowAfterMs,
    })
    attempts.push({ mirror: DIRECT.label, http: listed.http, bytes: listed.bytes, verdict: listed.verdict })
    if (listed.ok) {
      try {
        listing = JSON.parse(await readFile(scratch, 'utf8'))
      } catch (error) {
        attempts[attempts.length - 1] = { mirror: DIRECT.label, http: listed.http, bytes: listed.bytes, verdict: `unreadable JSON: ${String(error).slice(0, 120)}` }
      }
    }
    await rm(scratch, { force: true }).catch(() => undefined)
    if (listing === undefined) {
      return {
        ...empty(`Could not read the tree listing of ${repo} at ${ref} (the listing is always fetched directly from api.github.com). Route tried: ${attempts.map((entry) => `${entry.mirror} (${entry.verdict})`).join('; ')}.`),
        attempts,
      }
    }
    const selected = selectTreeFiles(listing, prefix, destDir)
    if (selected === null) return { ...empty(`The tree listing of ${repo} at ${ref} has no tree array (wrong ref?).`), attempts }
    if (selected.files.length === 0) {
      // 前缀下一个文件都没匹配到时不能报 ok：调用方会以为整个目录已经拿到了
      return {
        ...empty(`The tree listing of ${repo} at ${ref} has nothing under ${prefix}/. Check tree.prefix: it is a directory path inside the repository.`),
        attempts,
      }
    }
    if (selected.files.length > TREE_FILE_LIMIT) {
      return { ...empty(`${selected.files.length} files under ${prefix}/; narrow tree.prefix (limit ${TREE_FILE_LIMIT}).`), attempts }
    }

    const blobUrl = (file: TreeFile): string =>
      `https://raw.githubusercontent.com/${repo}/${ref}/${prefix}/${relative(destDir, file.path).split(sep).join('/')}`
    // 文件本身可以走镜像：每个都有清单给的 git blob SHA-1 兜底。线路顺序按第一个文件测速来定。
    const routes = allowMirror ? buildRoutes(mirrorPool) : [DIRECT]
    const { ordered } = await rankRoutes(impl, blobUrl(selected.files[0]!), routes, allowMirror, signal)

    const outcomes = await mapLimit(selected.files, TREE_CONCURRENCY, async (file): Promise<FileOutcome> => {
      if (file.sha === null) {
        return { path: file.path, bytes: 0, ok: false, mirror: null, verdict: 'the listing gives no sha for this file, so its integrity cannot be verified' }
      }
      // 已经下好且与清单一致的文件跳过，重复调用不重复下载；大小相同但内容不符的要重下。
      const present = await stat(file.path)
        .then(async (info) => info.isFile() && info.size === file.bytes && gitBlobSha1(await readFile(file.path)) === file.sha)
        .catch(() => false)
      if (present) return { path: file.path, bytes: file.bytes, ok: true, mirror: 'existing', verdict: null }
      let verdict: string | null = null
      for (const [index, route] of ordered.entries()) {
        const outcome = await download(impl, route, blobUrl(file), file.path, { bytes: file.bytes, sha256: null, gitBlobSha1: file.sha }, maxBytes, Math.min(budgetMs, TREE_FILE_TIMEOUT_MS), signal, {
          giveUpWhenSlow: index < ordered.length - 1,
          slowAfterMs,
        })
        if (outcome.ok) return { path: file.path, bytes: outcome.bytes, ok: true, mirror: route.label, verdict: null }
        // 内容层面的失败（大小、哈希、文件头）比线路层面的失败（HTTP 码、超时）更能解释
        // "为什么没下到"，所以不被后面兜底线路的失败原因盖掉。
        if (verdict === null || (isContentFailure(outcome.verdict) && !isContentFailure(verdict))) verdict = outcome.verdict
        if (signal.aborted) break
      }
      return { path: file.path, bytes: 0, ok: false, mirror: null, verdict }
    })
    const failedFiles = outcomes.filter((entry) => !entry.ok)
    const totalBytes = outcomes.reduce((sum, entry) => sum + entry.bytes, 0)
    const truncatedNote = selected.truncated ? ' The listing was truncated by GitHub; some files may be missing.' : ''
    return {
      ok: failedFiles.length === 0,
      message: failedFiles.length === 0
        ? `Fetched ${outcomes.length} files (${totalBytes} bytes) under ${destDir} from ${repo}@${ref} ${prefix}/. Listing via direct; every file was checked against the git blob SHA-1 the listing gives.${truncatedNote}`
        : `${failedFiles.length} of ${outcomes.length} files under ${destDir} could not be fetched: ${failedFiles.slice(0, 10).map((entry) => relative(destDir, entry.path)).join(', ')}.${truncatedNote}`,
      path: null,
      bytes: totalBytes,
      mirror: DIRECT.label,
      elapsedMs: 0,
      attempts,
      files: outcomes.map((entry) => ({ path: entry.path, bytes: entry.bytes, ok: entry.ok, mirror: entry.mirror, verdict: entry.verdict })),
      filesOk: outcomes.length - failedFiles.length,
      filesFailed: failedFiles.length,
    }
  }

  return tool
}

/** `mirror` 参数为 false，或宿主环境里 `COCOS_FETCH_MIRROR` 是 off/0/false/no 时，只走直连。 */
function mirrorAllowed(arg: unknown): boolean {
  const env = process.env.COCOS_FETCH_MIRROR
  if (env !== undefined && /^(off|0|false|no)$/i.test(env.trim())) return false
  return arg !== false
}

/** 默认实例：全局 `fetch`，内置镜像 + 节点页。 */
export const fetchTool = createFetchTool()

/** Register the download tool on a context. */
export function registerFetchTools(ctx: Context): void {
  ctx.tools.register(fetchTool)
}
