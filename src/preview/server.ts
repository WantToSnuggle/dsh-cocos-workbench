/**
 * The static preview server.
 *
 * A Cocos web build is a plain static site: `index.html` pulls `style.css`, a
 * SystemJS bundle graph under `src/`, the engine under `cocos-js/`, and asset
 * bundles under `assets/`. Serving it correctly therefore comes down to four
 * things, and this module exists to get exactly those right:
 *
 * 1. **Directory URLs end in `/`.** `index.html` uses relative references
 *    (`style.css`, `System.import('./index.js')`). A directory served without a
 *    trailing slash makes the browser resolve those against the parent, so we
 *    redirect instead of answering directly.
 * 2. **`.js` and `.wasm` carry real MIME types.** See `./mime.ts`.
 * 3. **Nothing outside the document root is reachable.** Lexical containment
 *    plus a `realpath` check, so `..`, absolute paths, encoded separators and
 *    symlinks all fail closed.
 * 4. **The port is chosen without a race.** We bind and retry on `EADDRINUSE`
 *    rather than probe-then-bind, because a probe closes the socket before the
 *    server claims it.
 *
 * @module dsh-cocos-workbench/preview/server
 */

import { createReadStream, existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { extname, isAbsolute, join, resolve, sep } from 'node:path'

import { contentTypeFor } from './mime.js'
import { injectTouchPolyfill } from './inject.js'
import { DEFAULT_EVENTS_PATH, DEFAULT_GAME_BASE_PATH, renderDevicePage } from './device.js'
import { lanAddress, makeToken, tokenGuard } from '../lan.js'
import { qrMatrix, qrPath } from './qr.js'
import type { BuildTask } from '../build/types.js'
import type { PreviewStatus } from './types.js'

/**
 * First port we try.
 *
 * 7456 is the port the Cocos Creator editor's own preview server uses, so it is
 * the natural first guess for a Cocos project; if the editor is open we simply
 * walk upwards.
 */
export const DEFAULT_PREVIEW_PORT = 7456

/** How many consecutive ports to try before asking the OS for one. */
const PORT_SCAN_LIMIT = 24

/** Files larger than this are streamed with a smaller high-water mark. */
const LARGE_FILE_BYTES = 4 * 1024 * 1024

/**
 * Base path of the phone-shell pages.
 *
 * Everything under here is served by the preview server itself rather than from
 * the build output, because none of it exists in the build: the shell page, its
 * live-reload event stream, and the touch-enabled copy of the game.
 */
export const DEVICE_PREFIX = '/__device'

/** How often an idle event stream is pinged so a proxy cannot close it. */
const SSE_PING_MS = 20_000

/** Design resolution used when the project settings cannot be read. */
const FALLBACK_DESIGN = { width: 960, height: 640 }

/** One message pushed to the phone shell over its event stream. */
export interface DeviceEvent {
  type: 'building' | 'rebuilt' | 'failed' | 'ping' | 'agent'
  at?: number
  sizeBytes?: number
  errorLine?: string
  /** `type: 'agent'` 时的指令本体。 */
  command?: AgentCommand
}

/** agent 上报体的大小上限：一张 480 宽的 JPEG 截图 base64 之后只有几十 KB。 */
const AGENT_BODY_LIMIT = 4 * 1024 * 1024

/** 壳多久没上报就视为已经不在了。SSE 每 20 秒 ping 一次，这里留了两次的余量。 */
const AGENT_SHELL_TTL_MS = 45_000

/** agent 多久没有新请求就结束会话；真人输入随之解锁。 */
const AGENT_IDLE_MS = 60_000

/**
 * 一步 agent 操作。
 *
 * 坐标在 `normalized` 空间是画布的 0–1（y 向下），在 `design` 空间是设计分辨率像素（y 向上，
 * 与 UI 节点的世界坐标同一个数）。
 */
export interface AgentStep {
  type: 'move' | 'down' | 'drag' | 'up' | 'click' | 'key' | 'wait'
  x?: number
  y?: number
  /** `move` / `drag` 的时长，毫秒。 */
  durationMs?: number
  /** `key` 的 `KeyboardEvent.code`，例如 `Space`、`KeyR`、`Enter`。 */
  code?: string
  /** `key`：省略时按下再抬起；`true` 只按下；`false` 只抬起。 */
  down?: boolean
  /** `key` 按住多久再抬起，毫秒。 */
  holdMs?: number
  /** `click` 的次数：1 或 2。 */
  count?: number
  /** `wait` 的时长，毫秒。 */
  ms?: number
}

/** 一次观测要带回什么。 */
export interface AgentObserve {
  /** 引擎画完一帧后截图（JPEG，最长边不超过 `maxSide`）。 */
  screenshot?: boolean
  /** 场景树里活动节点的摘要。 */
  scene?: boolean
  /** 自上一次观测以来游戏打印的日志和未捕获的错误。 */
  logs?: boolean
  maxSide?: number
}

/** Host 经 SSE 下发给壳的一条 agent 指令。 */
export interface AgentCommand {
  /** 配对号；壳的结果上报原样带回。只有 `control` 的消息为 0。 */
  seq: number
  /** `start`：锁定真人输入并显示 agent 光标；`stop`：解锁并隐藏。 */
  control?: 'start' | 'stop'
  steps?: readonly AgentStep[]
  observe?: AgentObserve
  /** 坐标空间，默认 `normalized`。 */
  space?: 'normalized' | 'design'
  /** 步骤做完后等引擎跑几帧再观测，毫秒。 */
  settleMs?: number
}

/** 一个连着事件流的壳。 */
export interface AgentShellInfo {
  readonly id: string
  /** `workbench`：嵌在工作台 iframe 里，会应答 agent 指令；`standalone`：单独打开的页面，只显示不回答。 */
  readonly role: 'workbench' | 'standalone'
  readonly since: number
  readonly lastSeen: number
  readonly visible: boolean
  readonly gameReady: boolean
  readonly sceneName: string | null
}

/** `/state` 里给面板的会话摘要。 */
export interface AgentSessionView {
  readonly active: boolean
  /** 本次会话里 agent 已完成的请求数。 */
  readonly step: number
  readonly since: number | null
  /** 上一次会话怎么结束的：`stop` / `user` / `idle` / `shell`。 */
  readonly lastReason: string | null
  /** Host 正在等一个工作台壳出现（`cocos_game run` 的等待期），面板据此切到预览。 */
  readonly wantsShell: boolean
  /** 当前连着的壳的数量。 */
  readonly shells: number
}

/** 壳对一条 agent 指令的回答。 */
export interface AgentResult {
  readonly seq: number
  readonly ok: boolean
  readonly code?: string
  readonly message?: string
  /** 实际执行的步骤数。 */
  readonly applied: number
  readonly shell: {
    readonly id: string
    readonly visible: boolean
    readonly gameReady: boolean
    readonly sceneName: string | null
    readonly fps: number | null
    readonly buildStamp: string | null
    readonly canvasWidth: number
    readonly canvasHeight: number
    readonly visibleWidth: number
    readonly visibleHeight: number
  }
  readonly scene?: readonly unknown[]
  readonly probe?: unknown
  readonly logs?: { readonly lines: readonly string[]; readonly errors: readonly string[]; readonly truncated: boolean }
  readonly screenshot?: { readonly dataUrl: string; readonly width: number; readonly height: number } | null
}

/** agent 请求没能完成；`code` 是给模型看的稳定错误码。 */
export class AgentRequestError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'AgentRequestError'
    this.code = code
  }
}

/** 给模型读的错误说明，一处写死，工具与路由都从这里取。 */
export const AGENT_MESSAGES = {
  idle: 'The preview server is not listening; call cocos_game with action "run" first.',
  absent: 'No workbench shell is showing this preview. Open the Cocos workbench tab in the right sidebar '
    + '(the panel switches to the preview by itself) and try again.',
  hidden: 'The workbench preview is hidden because another tab or window is in front, so the game is paused. '
    + 'Ask the user to bring the workbench back into view, then try again.',
  busy: 'Another cocos_game request is still running in the shell; wait for it to finish.',
  timeout: 'The workbench shell did not answer in time. It may be frozen or reloading; try again.',
  stopped: 'The agent playtest session is over.',
  user: 'The user stopped the agent playtest from the workbench.',
} as const

/** What `GET /__device/state` reports. */
export interface DeviceState {
  ready: boolean
  building: boolean
  lastBuiltAt: number | null
  lastError: string | null
  designWidth: number
  designHeight: number
  deviceUrl: string
  /** `http://<lan-ip>:<port>/__device/?k=…` while the device view is open. */
  lanUrl: string | null
}

/** What opening the device view returns. */
export interface LanSession {
  url: string
  port: number
  /** SVG path data for the QR code of {@link url}. */
  qr: string
}

/** How long the device view stays open without a request before closing. */
const LAN_IDLE_MS = 30 * 60 * 1000

/** Headers sent on every response. */
function commonHeaders(): Record<string, string> {
  return {
    // A preview exists to show the *current* build. A rebuild must be visible on
    // reload, so never let the browser reuse a cached copy.
    'Cache-Control': 'no-cache, no-store, must-revalidate',
    'X-Content-Type-Options': 'nosniff',
    // The served content is generated by the local Cocos toolchain; a strict
    // referrer policy keeps asset URLs out of any external request the game makes.
    'Referrer-Policy': 'no-referrer',
  }
}

/** Result of resolving a request path against the document root. */
type ResolvedTarget =
  | { kind: 'file'; absolute: string; size: number; mtimeMs: number }
  | { kind: 'directory'; absolute: string; hasIndex: boolean }
  | { kind: 'missing'; reason: string }
  | { kind: 'forbidden'; reason: string }

/**
 * Percent-decode a URL path.
 *
 * Returns `undefined` for malformed escapes, which is a 400 rather than a
 * best-effort decode: a half-decoded path is exactly how traversal bypasses
 * happen.
 */
function decodePath(rawPath: string): string | undefined {
  try {
    return decodeURIComponent(rawPath)
  } catch {
    return undefined
  }
}

/**
 * Lexically contain `candidate` inside `root`.
 *
 * **Both sides are normalised** before the comparison. A root that arrives with
 * a trailing separator, with mixed `/` and `\` separators, or with a `..`
 * segment still names the same directory, but its text would not be a prefix of
 * the resolved candidate — the server would then refuse a file that is plainly
 * inside the root. Resolving both sides makes the test depend on the directory
 * the paths denote rather than on how the caller spelled them.
 *
 * The separator boundary is kept explicit so that `/root-evil` is not accepted
 * for root `/root`: a bare `startsWith` would treat them as nested.
 */
function isInside(root: string, candidate: string): boolean {
  const base = resolve(root)
  const target = resolve(candidate)
  if (target === base) return true
  const prefix = base.endsWith(sep) ? base : base + sep
  return target.startsWith(prefix)
}

/** Strip query and fragment, keep the leading slash. */
function pathnameOf(url: string | undefined): string {
  const raw = url ?? '/'
  const cut = raw.search(/[?#]/)
  return cut < 0 ? raw : raw.slice(0, cut)
}

/** A usable CSS pixel count, or `undefined` when the value cannot be one. */
function positiveSide(value: number | undefined): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  const rounded = Math.round(value)
  return rounded > 0 ? rounded : undefined
}

/** Where the editor stores the project's design resolution. */
const PROJECT_SETTINGS = join('settings', 'v2', 'packages', 'project.json')

/**
 * Read the design resolution straight out of the project settings.
 *
 * `workbench/settings.ts` already parses this file, but importing it here would
 * close a cycle (`settings` → `routes` → `preview/manager` → `server`), so the
 * two fields needed for layout are read locally instead. Anything unexpected
 * falls back to {@link FALLBACK_DESIGN}: a wrong aspect ratio is a cosmetic
 * problem, and it must never stop the preview from starting.
 */
function readDesignResolution(projectPath: string): { width: number; height: number } {
  try {
    const raw = JSON.parse(readFileSync(join(projectPath, PROJECT_SETTINGS), 'utf8')) as unknown
    if (typeof raw !== 'object' || raw === null) return { ...FALLBACK_DESIGN }
    const general = (raw as Record<string, unknown>)['general']
    if (typeof general !== 'object' || general === null) return { ...FALLBACK_DESIGN }
    const resolution = (general as Record<string, unknown>)['designResolution']
    if (typeof resolution !== 'object' || resolution === null) return { ...FALLBACK_DESIGN }
    const record = resolution as Record<string, unknown>
    return {
      width: positiveSide(record['width'] as number | undefined) ?? FALLBACK_DESIGN.width,
      height: positiveSide(record['height'] as number | undefined) ?? FALLBACK_DESIGN.height,
    }
  } catch {
    return { ...FALLBACK_DESIGN }
  }
}

export interface PreviewServerOptions {
  /** Absolute project path (reported in {@link PreviewStatus}). */
  projectPath: string
  /** Platform whose output directory is served. */
  platform: string
  /** Document root: the absolute build output directory. */
  root: string
  /** Explicit port, or `undefined` to scan from {@link DEFAULT_PREVIEW_PORT}. */
  port?: number
  /** Bind address; loopback only by default. */
  host?: string
  /**
   * Design resolution of the project, used to size the phone shell.
   *
   * Read by the manager (which already parses `settings/v2/packages/project.json`)
   * rather than here, so this module never has to reach into the workbench layer.
   */
  designWidth?: number
  designHeight?: number
  /**
   * Ask for a rebuild, e.g. after an asset changed on disk.
   *
   * Injected instead of importing the build manager, so the preview server stays
   * testable and cannot drag `build/manager` (and its daemon) into a unit test.
   * The callback must not block: it either starts a build or reports why not.
   */
  requestBuild?: () => Promise<DeviceRebuildResult>
}

/** Outcome of asking for a rebuild from `POST /__device/rebuild`. */
export interface DeviceRebuildResult {
  ok: boolean
  taskId?: string
  /** Machine-readable reason when `ok` is false, e.g. `build.busy`. */
  code?: string
  message?: string
}

/**
 * One preview server bound to one build output directory.
 *
 * Create, `start()`, then `stop()`. `start()` resolves only once the socket is
 * listening, so the URL it reports is already usable.
 */
export class PreviewServer {
  readonly projectPath: string
  readonly platform: string
  readonly root: string
  readonly dest: string

  #host: string
  #requestedPort: number | undefined
  #server: Server | undefined
  #state: PreviewStatus['state'] = 'starting'
  #port = 0
  #startedAt = Date.now()
  #requests = 0
  #bytesServed = 0
  #lastPath: string | undefined
  #lastError: string | undefined
  #notes: string[] = []

  /** Open phone-shell event streams, keyed by nothing: they are all equal. */
  #deviceStreams = new Set<ServerResponse>()
  /** Last build outcome the shell was told about. */
  #deviceBuiltAt: number | null = null
  #deviceError: string | null = null
  #deviceBuilding = false
  #devicePing: NodeJS.Timeout | undefined

  /**
   * The device view: a *second* listening socket on the LAN address.
   *
   * A separate server rather than rebinding: loopback access has to keep working
   * for the workbench panel, and the LAN socket carries a token the loopback one
   * must not require. Same request handler, so the routes are identical.
   */
  #lanServer: Server | undefined
  #lanPort = 0
  /** 局域网监听绑定的那一个地址；`''` 表示没开。 */
  #lanHost = ''
  #lanToken = ''
  #lanUrl: string | null = null
  #lanIdleTimer: NodeJS.Timeout | undefined

  /** Design resolution handed to the phone shell. */
  #designWidth: number
  #designHeight: number
  /** Injected rebuild hook; absent means `POST /__device/rebuild` is refused. */
  #requestBuild: (() => Promise<DeviceRebuildResult>) | undefined

  // -- agent 试玩 -------------------------------------------------------------
  /** 连着事件流并上报过的壳，按它自己生成的 id 记。 */
  #agentShells = new Map<string, AgentShellInfo>()
  /** 在途的 agent 请求，按配对号记。同一时刻最多一条。 */
  #agentPending = new Map<number, {
    resolve: (result: AgentResult) => void
    reject: (error: AgentRequestError) => void
    timer: NodeJS.Timeout
    signal: AbortSignal | undefined
    onAbort: (() => void) | undefined
  }>()
  #agentSeq = 0
  #agentActive = false
  #agentStep = 0
  #agentSince: number | null = null
  #agentLastReason: string | null = null
  #agentIdleTimer: NodeJS.Timeout | undefined
  #agentWantsShell = false

  constructor(options: PreviewServerOptions) {
    this.projectPath = options.projectPath
    this.platform = options.platform
    this.root = options.root
    this.dest = `project://build/${options.platform}`
    this.#host = options.host ?? '127.0.0.1'
    this.#requestedPort = options.port
    // An explicit value wins; otherwise the project settings decide, so the
    // phone shell matches the aspect ratio the game was designed for.
    const design = readDesignResolution(options.projectPath)
    this.#designWidth = positiveSide(options.designWidth) ?? design.width
    this.#designHeight = positiveSide(options.designHeight) ?? design.height
    this.#requestBuild = options.requestBuild
  }

  /** Current port (0 until listening). */
  get port(): number {
    return this.#port
  }

  /** `http://127.0.0.1:<port>/` while listening, otherwise `''`. */
  get url(): string {
    return this.#state === 'listening' ? `http://${this.#host}:${this.#port}/` : ''
  }

  /** Snapshot for tools and diagnostics. */
  status(): PreviewStatus {
    return {
      projectPath: this.projectPath,
      platform: this.platform,
      root: this.root,
      dest: this.dest,
      url: this.url,
      port: this.#port,
      state: this.#state,
      startedAt: this.#startedAt,
      requests: this.#requests,
      bytesServed: this.#bytesServed,
      ...(this.#lastPath === undefined ? {} : { lastPath: this.#lastPath }),
      ...(this.#lastError === undefined ? {} : { lastError: this.#lastError }),
      notes: [...this.#notes],
    }
  }

  /**
   * Bind the socket.
   *
   * Tries the requested port, else `7456, 7457, …` up to {@link PORT_SCAN_LIMIT}
   * candidates, else port `0` (OS-assigned). Only `EADDRINUSE` moves to the next
   * candidate; every other error is a real failure and is rethrown with the
   * platform's message intact.
   *
   * @throws when the socket cannot be bound at all, or the root is not a directory.
   */
  async start(): Promise<PreviewStatus> {
    if (this.#state === 'listening') return this.status()
    if (!existsSync(this.root) || !statSync(this.root).isDirectory()) {
      this.#state = 'failed'
      this.#lastError = `Preview document root is not a directory: ${this.root}`
      throw new Error(this.#lastError)
    }

    const server = createServer((request, response) => {
      void this.#handle(request, response).catch((error: unknown) => {
        this.#lastError = error instanceof Error ? error.message : String(error)
        if (!response.headersSent) {
          this.#sendText(response, 500, 'Preview server error')
        } else {
          response.destroy()
        }
      })
    })

    const candidates = this.#requestedPort === undefined
      ? [...Array.from({ length: PORT_SCAN_LIMIT }, (_, index) => DEFAULT_PREVIEW_PORT + index), 0]
      : [this.#requestedPort]

    let lastError: Error | undefined
    for (const candidate of candidates) {
      try {
        await this.#listen(server, candidate)
        lastError = undefined
        break
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code !== 'EADDRINUSE') {
          this.#state = 'failed'
          this.#lastError = error instanceof Error ? error.message : String(error)
          throw error
        }
        lastError = error instanceof Error ? error : new Error(String(error))
        if (candidate === 0) break
      }
    }

    if (lastError !== undefined) {
      this.#state = 'failed'
      this.#lastError = lastError.message
      throw new Error(`No free port for the Cocos preview server: ${lastError.message}`)
    }

    const address = server.address() as AddressInfo | null
    this.#port = address?.port ?? 0
    this.#server = server
    this.#state = 'listening'
    this.#startedAt = Date.now()
    if (this.#requestedPort === undefined && this.#port !== DEFAULT_PREVIEW_PORT) {
      this.#notes.push(`port ${DEFAULT_PREVIEW_PORT} was busy; bound ${this.#port} instead`)
    }
    return this.status()
  }

  #listen(server: Server, port: number, host: string = this.#host): Promise<void> {
    return new Promise<void>((resolveListen, rejectListen) => {
      const onError = (error: Error): void => {
        server.removeListener('listening', onListening)
        rejectListen(error)
      }
      const onListening = (): void => {
        server.removeListener('error', onError)
        resolveListen()
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(port, host)
    })
  }

  /**
   * Close the socket. Idempotent, and never throws: disposal must not be able to
   * fail a plugin unload.
   */
  async stop(): Promise<void> {
    const server = this.#server
    this.#server = undefined
    if (this.#state !== 'closed') this.#state = 'closed'
    // agent 会话先收尾：壳收到 stop 会自己解锁，在途的请求不能等到超时。
    this.#resetAgent()
    // Phone shells hold long-lived event streams; closing them first is what
    // lets `close()` finish instead of waiting for a socket timeout.
    this.#closeDeviceStreams()
    // The LAN socket outlives nothing: an unloaded plugin must stop exposing the
    // build directory on the network, so it is closed here rather than only in
    // `closeLan()`.
    await this.closeLan()
    if (server === undefined) return
    await new Promise<void>((resolveClose) => {
      server.close(() => resolveClose())
      // Sockets kept alive by a browser tab would otherwise hold `close()` open
      // for the keep-alive timeout, which outlives the plugin unload.
      server.closeAllConnections?.()
    })
  }

  /** Resolve one request path against the document root. */
  #resolveTarget(pathname: string): ResolvedTarget {
    const decoded = decodePath(pathname)
    if (decoded === undefined) return { kind: 'missing', reason: 'Malformed percent-encoding in the request path.' }
    // A NUL byte truncates the path in most syscalls; refuse it outright.
    if (decoded.includes('\0')) return { kind: 'forbidden', reason: 'NUL byte in the request path.' }
    // Windows treats both separators as separators; normalise so `\..\` cannot
    // slip past a check written for `/`.
    const normalised = decoded.replace(/\\/g, '/')
    if (normalised.split('/').includes('..')) {
      return { kind: 'forbidden', reason: 'Path traversal is not allowed.' }
    }
    // Reject drive-absolute and UNC forms before joining.
    if (isAbsolute(normalised) && !normalised.startsWith('/')) {
      return { kind: 'forbidden', reason: 'Absolute paths are not allowed.' }
    }

    const candidate = resolve(join(this.root, `.${normalised.startsWith('/') ? normalised : `/${normalised}`}`))
    if (!isInside(this.root, candidate)) {
      return { kind: 'forbidden', reason: 'Path traversal is not allowed.' }
    }
    if (!existsSync(candidate)) return { kind: 'missing', reason: `Not found: ${pathname}` }

    // Symlinks inside the build output would otherwise escape the root after the
    // lexical check above.
    let real: string
    try {
      real = realpathSync(candidate)
    } catch {
      return { kind: 'missing', reason: `Not found: ${pathname}` }
    }
    let rootReal: string
    try {
      rootReal = realpathSync(this.root)
    } catch {
      rootReal = this.root
    }
    if (!isInside(rootReal, real)) {
      return { kind: 'forbidden', reason: 'Path escapes the build output directory.' }
    }

    const stats = statSync(real)
    if (stats.isDirectory()) {
      const index = join(real, 'index.html')
      return { kind: 'directory', absolute: real, hasIndex: existsSync(index) }
    }
    if (!stats.isFile()) return { kind: 'missing', reason: `Not a regular file: ${pathname}` }
    return { kind: 'file', absolute: real, size: stats.size, mtimeMs: stats.mtimeMs }
  }

  async #handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    this.#requests += 1
    const pathname = pathnameOf(request.url)
    this.#lastPath = pathname

    // The phone shell lives beside the build output, not inside it, so it is
    // dispatched before the static path resolution below.
    if (pathname === DEVICE_PREFIX || pathname.startsWith(`${DEVICE_PREFIX}/`)) {
      await this.#handleDevice(request, response, pathname)
      return
    }

    const method = request.method ?? 'GET'
    if (method !== 'GET' && method !== 'HEAD') {
      response.writeHead(405, { ...commonHeaders(), Allow: 'GET, HEAD', 'Content-Type': 'text/plain; charset=utf-8' })
      response.end(method === 'HEAD' ? undefined : `Method ${method} is not allowed; this is a read-only preview.\n`)
      return
    }
    const bodyless = method === 'HEAD'

    // 静态文件同样认 Host：把别人的域名解析到 127.0.0.1 的页面读不到 /__device/*，但读得走
    // 构建产物本身。只认 Host、不认 Origin——iframe、<img>、<script> 加载静态资源时都可能
    // 带着别的 Origin，那不是攻击。
    if (!this.#deviceRequestAdmitted(request, false)) {
      this.#sendText(response, 403, 'Refused: the Host does not name this server.\n', bodyless)
      return
    }

    const target = this.#resolveTarget(pathname)
    if (target.kind === 'forbidden') {
      this.#sendText(response, 403, `${target.reason}\n`, bodyless)
      return
    }
    if (target.kind === 'missing') {
      this.#sendText(response, 404, `${target.reason}\n`, bodyless)
      return
    }

    if (target.kind === 'directory') {
      // Redirect so relative references inside index.html resolve against this
      // directory rather than its parent.
      if (!pathname.endsWith('/')) {
        const query = (request.url ?? '').slice(pathname.length)
        response.writeHead(301, { ...commonHeaders(), Location: `${pathname}/${query}` })
        response.end()
        return
      }
      if (!target.hasIndex) {
        this.#sendText(response, 404, `No index.html in ${pathname}\n`, bodyless)
        return
      }
      const index = join(target.absolute, 'index.html')
      const stats = statSync(index)
      this.#sendFile(request, response, index, stats.size, stats.mtimeMs, bodyless)
      return
    }

    this.#sendFile(request, response, target.absolute, target.size, target.mtimeMs, bodyless)
  }

  #sendText(
    response: ServerResponse,
    status: number,
    text: string,
    bodyless = false,
    extra: Record<string, string> = {},
  ): void {
    const payload = Buffer.from(text, 'utf8')
    response.writeHead(status, {
      ...commonHeaders(),
      ...extra,
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Length': String(payload.byteLength),
    })
    response.end(bodyless ? undefined : payload)
  }

  #sendFile(
    request: IncomingMessage,
    response: ServerResponse,
    absolute: string,
    size: number,
    mtimeMs: number,
    bodyless: boolean,
  ): void {
    const contentType = contentTypeFor(extname(absolute))
    const headers: Record<string, string> = {
      ...commonHeaders(),
      'Content-Type': contentType,
      'Last-Modified': new Date(mtimeMs).toUTCString(),
      // Single-range support is what lets a browser seek within a large asset
      // (the web-mobile engine bundle is ~33 MB) instead of re-downloading it.
      'Accept-Ranges': 'bytes',
    }

    const range = parseRange(request.headers.range, size)
    if (range === 'invalid') {
      response.writeHead(416, { ...headers, 'Content-Range': `bytes */${size}`, 'Content-Length': '0' })
      response.end()
      return
    }

    const start = range === undefined ? 0 : range.start
    const end = range === undefined ? Math.max(size - 1, 0) : range.end
    const length = size === 0 ? 0 : end - start + 1

    if (range !== undefined) headers['Content-Range'] = `bytes ${start}-${end}/${size}`
    headers['Content-Length'] = String(length)
    response.writeHead(range === undefined ? 200 : 206, headers)

    if (bodyless || size === 0) {
      response.end()
      return
    }

    const stream = createReadStream(absolute, {
      start,
      end,
      highWaterMark: size > LARGE_FILE_BYTES ? 256 * 1024 : 64 * 1024,
    })
    stream.on('data', (chunk: Buffer | string) => {
      this.#bytesServed += typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.byteLength
    })
    stream.on('error', () => {
      // The headers are already out; the only honest recovery is to cut the
      // connection so the browser reports a failed load instead of a truncated one.
      response.destroy()
    })
    // 客户端中途断开（刷新、换帧取消加载）时 pipe 只会解除管道，不会关掉源流：
    // 不手动销毁，每个没传完的大文件就漏一个文件句柄，直到进程退出才释放。
    response.on('close', () => {
      if (!stream.destroyed) stream.destroy()
    })
    stream.pipe(response)
  }

  // ---------------------------------------------------------------- phone shell

  /** Tell every connected phone shell about a build event. */
  broadcast(event: DeviceEvent): void {
    if (event.type === 'building') {
      this.#deviceBuilding = true
      this.#deviceError = null
    } else if (event.type === 'rebuilt') {
      this.#deviceBuilding = false
      this.#deviceBuiltAt = event.at ?? Date.now()
      this.#deviceError = null
    } else if (event.type === 'failed') {
      this.#deviceBuilding = false
      this.#deviceError = event.errorLine ?? 'Build failed.'
    }
    if (this.#deviceStreams.size === 0) return
    // 只发命名帧。壳同时挂了 `onmessage` 和按类型的监听，裸 `data:` 帧与命名帧各发
    // 一份时，每个事件都会被处理两遍：一次 rebuilt 触发两次换帧，后一次把刚加载好的
    // 游戏再重载一遍。只发命名帧，两种监听里只有按类型的那一个会响应。
    const named = `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`
    for (const stream of this.#deviceStreams) stream.write(named)
  }

  /** What the shell reports through `GET /__device/state`. */
  deviceState(): DeviceState {
    return {
      ready: this.#state === 'listening',
      building: this.#deviceBuilding,
      lastBuiltAt: this.#deviceBuiltAt,
      lastError: this.#deviceError,
      designWidth: this.#designWidth,
      designHeight: this.#designHeight,
      deviceUrl: this.#state === 'listening' ? `${this.url}${DEVICE_PREFIX.slice(1)}/` : '',
      lanUrl: this.#lanUrl,
    }
  }

  /**
   * Open the device view: a second socket on the LAN address, gated by a token.
   *
   * @returns the URL to show (and encode as a QR code) plus the SVG path of that
   *   code. Repeated calls reuse the open view rather than piling up sockets.
   * @throws when there is no LAN address to listen on — a laptop with only a
   *   loopback or a link-local interface genuinely cannot serve a phone.
   */
  async openLan(): Promise<LanSession> {
    if (this.#lanUrl !== null && this.#lanServer !== undefined) {
      return { url: this.#lanUrl, port: this.#lanPort, qr: this.qrPath() }
    }
    const address = lanAddress()
    if (address === '') {
      throw new Error(
        'No LAN IPv4 address to serve on. Connect this machine to the same Wi-Fi or Ethernet as the phone '
        + '(a link-local 169.254.x.x or a virtual adapter does not count), then try again.',
      )
    }

    const token = makeToken()
    const guard = tokenGuard(token)
    const server = createServer((request, response) => {
      // The guard answers a bad request itself and returns false, so nothing
      // else runs for it. A good one has had its cookie set by now.
      if (!guard(request, response)) return
      this.#touchLanIdle()
      void this.#handle(request, response).catch((error: unknown) => {
        this.#lastError = error instanceof Error ? error.message : String(error)
        if (!response.headersSent) this.#sendText(response, 500, 'Preview server error')
        else response.destroy()
      })
    })

    await this.#listen(server, 0, address)
    const bound = (server.address() as AddressInfo | null)?.port ?? 0
    this.#lanServer = server
    this.#lanPort = bound
    this.#lanHost = address
    this.#lanToken = token
    this.#lanUrl = `http://${address}:${bound}${DEVICE_PREFIX}/?k=${token}`
    this.#armLanIdle()
    this.#notes.push(`device view open on ${address}:${bound}`)
    return { url: this.#lanUrl, port: bound, qr: this.qrPath() }
  }

  /** Close the device view and invalidate its token. Idempotent. */
  async closeLan(): Promise<boolean> {
    const server = this.#lanServer
    const wasOpen = server !== undefined
    this.#lanServer = undefined
    this.#lanUrl = null
    this.#lanToken = ''
    this.#lanPort = 0
    this.#lanHost = ''
    if (this.#lanIdleTimer !== undefined) {
      clearTimeout(this.#lanIdleTimer)
      this.#lanIdleTimer = undefined
    }
    if (server === undefined) return false
    await new Promise<void>((resolveClose) => {
      server.close(() => resolveClose())
      server.closeAllConnections?.()
    })
    return wasOpen
  }

  /** The device view's URL while it is open, else `null`. */
  get lanUrl(): string | null {
    return this.#lanUrl
  }

  /** SVG path data for the device view's QR code; `''` when it is closed. */
  qrPath(): string {
    if (this.#lanUrl === null) return ''
    try {
      return qrPath(qrMatrix(this.#lanUrl))
    } catch {
      // A URL too long for the largest version is a display problem only; the
      // link itself still works when typed or shared.
      return ''
    }
  }

  #armLanIdle(): void {
    if (this.#lanIdleTimer !== undefined) clearTimeout(this.#lanIdleTimer)
    this.#lanIdleTimer = setTimeout(() => {
      // Nobody is looking: stop exposing a build directory on the network.
      this.#notes.push('device view closed after 30 minutes without a request')
      void this.closeLan()
    }, LAN_IDLE_MS)
    this.#lanIdleTimer.unref?.()
  }

  #touchLanIdle(): void {
    if (this.#lanServer === undefined) return
    this.#armLanIdle()
  }

  /**
   * 是否接受这次对手机壳路由的请求；静态路径（`#handle`）也用它，只取其中的 Host 那一条。
   *
   * 浏览器里的任何网页都能向 `127.0.0.1:<port>` 发请求：GET 的响应读不到，但一个
   * 「简单 POST」不需要预检就会到达——不设防的话，一个陌生页面就能反复触发 Cocos 构建，
   * 或者把局域网监听打开；DNS 重绑定则连 GET 的响应都读得到（`/state` 里带着
   * 局域网链接和它的口令）。所以这里认两件事：
   *
   * - `Host` 必须是本服务实际监听的地址：回环监听认 `127.0.0.1` / `localhost`，局域网
   *   监听只认它绑定的那一个地址。挡 DNS 重绑定。
   * - 写请求若带了 `Origin`，必须与 `Host` 同源。挡跨站。不带 `Origin` 的调用方
   *   （curl、脚本）只过第一条。
   */
  #deviceRequestAdmitted(request: IncomingMessage, write: boolean): boolean {
    const host = (request.headers.host ?? '').trim().toLowerCase()
    if (host === '') return false
    const port = request.socket.localPort
    const authority = (name: string): string =>
      `${name.includes(':') && !name.startsWith('[') ? `[${name}]` : name}:${port}`
    const allowed = new Set<string>()
    if (this.#state === 'listening' && port === this.#port) {
      for (const name of new Set([this.#host.toLowerCase(), '127.0.0.1', 'localhost'])) {
        allowed.add(authority(name))
      }
    }
    if (this.#lanServer !== undefined && port === this.#lanPort) allowed.add(authority(this.#lanHost))
    if (!allowed.has(host)) return false
    if (!write) return true
    const origin = request.headers.origin
    return origin === undefined || origin.trim().toLowerCase() === `http://${host}`
  }

  async #handleDevice(request: IncomingMessage, response: ServerResponse, pathname: string): Promise<void> {
    const method = request.method ?? 'GET'
    const bodyless = method === 'HEAD'
    if (!this.#deviceRequestAdmitted(request, method !== 'GET' && method !== 'HEAD')) {
      this.#sendText(
        response,
        403,
        'Refused: the Host does not name this server, or the request is cross-site.\n',
        bodyless,
      )
      return
    }

    if (pathname === `${DEVICE_PREFIX}/game` || pathname.startsWith(`${DEVICE_PREFIX}/game/`)) {
      if (method !== 'GET' && method !== 'HEAD') {
        this.#sendText(response, 405, `Method ${method} is not allowed here.\n`, bodyless, { Allow: 'GET, HEAD' })
        return
      }
      this.#serveDeviceGame(request, response, pathname, bodyless)
      return
    }

    if (pathname === `${DEVICE_PREFIX}/events`) {
      if (method !== 'GET') {
        this.#sendText(response, 405, `Method ${method} is not allowed here.\n`, bodyless, { Allow: 'GET' })
        return
      }
      this.#openDeviceStream(request, response)
      return
    }

    if (pathname === `${DEVICE_PREFIX}/state`) {
      if (method !== 'GET' && method !== 'HEAD') {
        this.#sendText(response, 405, `Method ${method} is not allowed here.\n`, bodyless, { Allow: 'GET, HEAD' })
        return
      }
      const payload = Buffer.from(JSON.stringify(this.deviceState()), 'utf8')
      response.writeHead(200, {
        ...commonHeaders(),
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': String(payload.byteLength),
      })
      response.end(bodyless ? undefined : payload)
      return
    }

    if (pathname === `${DEVICE_PREFIX}/rebuild`) {
      if (method !== 'POST') {
        this.#sendText(response, 405, `Method ${method} is not allowed here.\n`, bodyless, { Allow: 'POST' })
        return
      }
      await this.#requestDeviceRebuild(request, response)
      return
    }

    // The device view is opt-in: the plugin never listens on a LAN address until
    // this is called, so a laptop on a shared network is not exposed by default.
    if (pathname === `${DEVICE_PREFIX}/lan`) {
      if (method !== 'POST') {
        this.#sendText(response, 405, `Method ${method} is not allowed here.\n`, bodyless, { Allow: 'POST' })
        return
      }
      await this.#toggleLan(response, true)
      return
    }

    if (pathname === `${DEVICE_PREFIX}/lan/stop`) {
      if (method !== 'POST') {
        this.#sendText(response, 405, `Method ${method} is not allowed here.\n`, bodyless, { Allow: 'POST' })
        return
      }
      await this.#toggleLan(response, false)
      return
    }

    // 壳对 agent 指令的回答。只有工作台那个壳会发，也只在本机 socket 上收。
    if (pathname === `${DEVICE_PREFIX}/agent`) {
      if (method !== 'POST') {
        this.#sendText(response, 405, `Method ${method} is not allowed here.\n`, bodyless, { Allow: 'POST' })
        return
      }
      this.#handleAgentReport(request, response, bodyless)
      return
    }

    if (pathname === `${DEVICE_PREFIX}/` || pathname === DEVICE_PREFIX) {
      if (method !== 'GET' && method !== 'HEAD') {
        this.#sendText(response, 405, `Method ${method} is not allowed here.\n`, bodyless, { Allow: 'GET, HEAD' })
        return
      }
      const html = renderDevicePage({
        designWidth: this.#designWidth,
        designHeight: this.#designHeight,
        // `device.ts` defaults to `/game/`, which is where a standalone shell
        // would live. Here the shell is served from `/__device/`, so the game
        // and the event stream have to be named with the prefix too, or the
        // iframe would request a path the build output does not contain.
        gameBasePath: `${DEVICE_PREFIX}${DEFAULT_GAME_BASE_PATH}`,
        eventsPath: `${DEVICE_PREFIX}/events`,
        agentPath: `${DEVICE_PREFIX}/agent`,
      })
      const payload = Buffer.from(html, 'utf8')
      response.writeHead(200, {
        ...commonHeaders(),
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': String(payload.byteLength),
      })
      response.end(bodyless ? undefined : payload)
      return
    }

    this.#sendText(response, 404, `Not found: ${pathname}\n`, bodyless)
  }

  /**
   * Serve one file of the game under `/__device/game/`.
   *
   * The path is re-rooted onto the build output and then handed to the very same
   * {@link #resolveTarget} used by the plain preview, so the three path guards
   * (lexical, resolved, realpath) apply unchanged.
   */
  #serveDeviceGame(
    request: IncomingMessage,
    response: ServerResponse,
    pathname: string,
    bodyless: boolean,
  ): void {
    const suffix = pathname.slice(`${DEVICE_PREFIX}/game`.length)
    const inner = suffix === '' || suffix === '/' ? '/' : suffix
    const target = this.#resolveTarget(inner)
    if (target.kind === 'forbidden') {
      this.#sendText(response, 403, `${target.reason}\n`, bodyless)
      return
    }
    if (target.kind === 'missing') {
      this.#sendText(response, 404, `${target.reason}\n`, bodyless)
      return
    }
    if (target.kind === 'directory') {
      if (!inner.endsWith('/')) {
        response.writeHead(301, { ...commonHeaders(), Location: `${DEVICE_PREFIX}/game${inner}/` })
        response.end()
        return
      }
      if (!target.hasIndex) {
        this.#sendText(response, 404, `No index.html in ${inner}\n`, bodyless)
        return
      }
      this.#sendDeviceFile(request, response, join(target.absolute, 'index.html'), bodyless)
      return
    }
    this.#sendDeviceFile(request, response, target.absolute, bodyless)
  }

  /** Like {@link #sendFile}, but an HTML entry gets the touch polyfill injected. */
  #sendDeviceFile(
    request: IncomingMessage,
    response: ServerResponse,
    absolute: string,
    bodyless: boolean,
  ): void {
    if (extname(absolute).toLowerCase() !== '.html') {
      const stats = statSync(absolute)
      this.#sendFile(request, response, absolute, stats.size, stats.mtimeMs, bodyless)
      return
    }
    // The engine reads the touch capability once, while its modules initialise,
    // so the polyfill has to be in the document from the start: patching it in
    // the client or appending a script at the end is too late.
    let html: string
    try {
      html = injectTouchPolyfill(readFileSync(absolute, 'utf8'))
    } catch {
      this.#sendText(response, 404, `Not found: ${absolute}\n`, bodyless)
      return
    }
    const payload = Buffer.from(html, 'utf8')
    response.writeHead(200, {
      ...commonHeaders(),
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': String(payload.byteLength),
    })
    response.end(bodyless ? undefined : payload)
  }

  /** Hold one event stream open for a phone shell. */
  #openDeviceStream(request: IncomingMessage, response: ServerResponse): void {
    response.writeHead(200, {
      ...commonHeaders(),
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      // A proxy that buffers would hold every event until the stream closed.
      'X-Accel-Buffering': 'no',
    })
    // Tell the shell where it stands right away, so a reload does not have to
    // wait for the next build to learn the current state.
    const hello: DeviceEvent = { type: this.#deviceBuilding ? 'building' : this.#deviceError === null ? 'ping' : 'failed' }
    if (hello.type === 'failed') hello.errorLine = this.#deviceError ?? undefined
    response.write(`data: ${JSON.stringify(hello)}\n\n`)

    this.#deviceStreams.add(response)
    this.#ensureDevicePing()

    const detach = (): void => {
      this.#deviceStreams.delete(response)
      if (this.#deviceStreams.size === 0) this.#stopDevicePing()
    }
    request.on('close', detach)
    response.on('close', detach)
    response.on('error', detach)
  }

  #ensureDevicePing(): void {
    if (this.#devicePing !== undefined) return
    this.#devicePing = setInterval(() => {
      if (this.#deviceStreams.size === 0) {
        this.#stopDevicePing()
        return
      }
      const frame = `event: ping\ndata: ${JSON.stringify({ type: 'ping', at: Date.now() })}\n\n`
      for (const stream of this.#deviceStreams) stream.write(frame)
    }, SSE_PING_MS)
    // An idle phone must never keep the plugin process alive on its own.
    this.#devicePing.unref?.()
  }

  #stopDevicePing(): void {
    if (this.#devicePing === undefined) return
    clearInterval(this.#devicePing)
    this.#devicePing = undefined
  }

  /** Close every open event stream; called on `stop()` so disposal cannot hang. */
  #closeDeviceStreams(): void {
    this.#stopDevicePing()
    for (const stream of this.#deviceStreams) {
      try {
        stream.end()
      } catch {
        // The socket is already gone; nothing to release.
      }
    }
    this.#deviceStreams.clear()
  }

  /** Answer `POST /__device/lan` and `POST /__device/lan/stop`. */
  async #toggleLan(response: ServerResponse, open: boolean): Promise<void> {
    let payload: string
    let status = 200
    if (open) {
      try {
        const session = await this.openLan()
        payload = JSON.stringify({ ok: true, url: session.url, port: session.port, qr: session.qr })
      } catch (error) {
        // "No LAN address" is a state the user can fix by joining the right
        // network, so it is a 409 with the reason, not a 500.
        status = 409
        payload = JSON.stringify({ ok: false, code: 'lan.unavailable', message: error instanceof Error ? error.message : String(error) })
      }
    } else {
      const stopped = await this.closeLan()
      payload = JSON.stringify({ ok: true, stopped })
    }
    const body = Buffer.from(payload, 'utf8')
    response.writeHead(status, { ...commonHeaders(), 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': String(body.byteLength) })
    response.end(body)
  }

  async #requestDeviceRebuild(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const callback = this.#requestBuild
    if (callback === undefined) {
      const payload = Buffer.from(
        JSON.stringify({ ok: false, code: 'build.unavailable', message: 'This preview server was started without a build hook.' }),
        'utf8',
      )
      response.writeHead(409, { ...commonHeaders(), 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': String(payload.byteLength) })
      response.end(payload)
      return
    }
    // The body is intentionally ignored: a rebuild has no parameters the shell
    // could meaningfully set, and reading it would only add a way to hang.
    request.resume()
    let result: DeviceRebuildResult
    try {
      result = await callback()
    } catch (error) {
      result = { ok: false, code: 'build.failed', message: error instanceof Error ? error.message : String(error) }
    }
    const payload = Buffer.from(JSON.stringify(result), 'utf8')
    response.writeHead(result.ok ? 202 : 409, {
      ...commonHeaders(),
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': String(payload.byteLength),
    })
    response.end(payload)
  }

  // ------------------------------------------------------------------ agent playtest

  /**
   * 连着的壳，过期的先清掉。
   *
   * 一个壳正常离开时会发 `bye`，但崩溃或断网不会；SSE 的 ping 每轮都会让它续命，
   * 所以超过 {@link AGENT_SHELL_TTL_MS} 没动静的一定已经不在了。
   */
  agentShells(): AgentShellInfo[] {
    const now = Date.now()
    const live: AgentShellInfo[] = []
    for (const [id, shell] of this.#agentShells) {
      if (now - shell.lastSeen > AGENT_SHELL_TTL_MS) this.#agentShells.delete(id)
      else live.push(shell)
    }
    return live
  }

  /** 第一个能应答 agent 指令的壳：优先可见且游戏已就绪的那个。 */
  workbenchShell(): AgentShellInfo | undefined {
    const shells = this.agentShells().filter((shell) => shell.role === 'workbench')
    return shells.find((shell) => shell.visible && shell.gameReady) ?? shells[0]
  }

  /** `/state` 给面板的会话摘要。 */
  agentSession(): AgentSessionView {
    return {
      active: this.#agentActive,
      step: this.#agentStep,
      since: this.#agentSince,
      lastReason: this.#agentLastReason,
      wantsShell: this.#agentActive || this.#agentWantsShell,
      shells: this.agentShells().length,
    }
  }

  /** `cocos_game run` 等壳出现期间置位，面板据此切到预览；`false` 只清这一位。 */
  setAgentWantsShell(wants: boolean): void {
    this.#agentWantsShell = wants
  }

  /**
   * 把一条指令下发给工作台壳，等它的回答。
   *
   * 同一时刻只允许一条在途：两路鼠标事件交错会互相抢引擎里同一个 0 号触点。
   * `signal` 中止时立刻撤下在途请求，让工具体尽快落地。
   */
  agentRequest(
    command: Omit<AgentCommand, 'seq'>,
    options: { timeoutMs: number; signal?: AbortSignal },
  ): Promise<AgentResult> {
    if (this.#state !== 'listening') {
      return Promise.reject(new AgentRequestError('preview.idle', AGENT_MESSAGES.idle))
    }
    if (this.#agentPending.size > 0) {
      return Promise.reject(new AgentRequestError('agent.busy', AGENT_MESSAGES.busy))
    }
    const shell = this.workbenchShell()
    if (shell === undefined || this.#deviceStreams.size === 0) {
      return Promise.reject(new AgentRequestError('shell.absent', AGENT_MESSAGES.absent))
    }
    if (!shell.visible) return Promise.reject(new AgentRequestError('shell.hidden', AGENT_MESSAGES.hidden))

    this.#armAgentSession()
    const seq = ++this.#agentSeq
    const payload: AgentCommand = { ...command, seq }
    return new Promise<AgentResult>((resolveRequest, rejectRequest) => {
      const timer = setTimeout(() => {
        this.#agentPending.delete(seq)
        rejectRequest(new AgentRequestError('shell.timeout', AGENT_MESSAGES.timeout))
      }, options.timeoutMs)
      timer.unref?.()
      const signal = options.signal
      const onAbort = (): void => {
        const pending = this.#agentPending.get(seq)
        if (pending === undefined) return
        this.#agentPending.delete(seq)
        clearTimeout(pending.timer)
        pending.reject(new AgentRequestError('ABORTED', 'The cocos_game call was cancelled.'))
      }
      this.#agentPending.set(seq, { resolve: resolveRequest, reject: rejectRequest, timer, signal, onAbort })
      signal?.addEventListener('abort', onAbort, { once: true })
      this.broadcast({ type: 'agent', command: payload })
    })
  }

  /**
   * 结束 agent 会话：壳收到 `stop` 后解锁真人输入。
   *
   * @returns 是否真的结束了一个进行中的会话。
   */
  endAgentSession(reason: 'stop' | 'user' | 'idle' | 'shell'): boolean {
    this.#agentWantsShell = false
    if (this.#agentIdleTimer !== undefined) {
      clearTimeout(this.#agentIdleTimer)
      this.#agentIdleTimer = undefined
    }
    if (!this.#agentActive) return false
    this.#agentActive = false
    this.#agentLastReason = reason
    const message = reason === 'user' ? AGENT_MESSAGES.user : AGENT_MESSAGES.stopped
    this.#rejectAgentPending(new AgentRequestError('agent.stopped', message))
    this.broadcast({ type: 'agent', command: { seq: 0, control: 'stop' } })
    return true
  }

  /** 新会话的第一条指令先让壳进入锁定态；之后每条指令都续一次空闲计时。 */
  #armAgentSession(): void {
    if (!this.#agentActive) {
      this.#agentActive = true
      this.#agentSince = Date.now()
      this.#agentLastReason = null
      this.broadcast({ type: 'agent', command: { seq: 0, control: 'start' } })
    }
    if (this.#agentIdleTimer !== undefined) clearTimeout(this.#agentIdleTimer)
    this.#agentIdleTimer = setTimeout(() => {
      this.#agentIdleTimer = undefined
      this.endAgentSession('idle')
    }, AGENT_IDLE_MS)
    this.#agentIdleTimer.unref?.()
  }

  #rejectAgentPending(error: AgentRequestError): void {
    for (const [seq, pending] of [...this.#agentPending]) {
      this.#agentPending.delete(seq)
      clearTimeout(pending.timer)
      if (pending.onAbort !== undefined) pending.signal?.removeEventListener('abort', pending.onAbort)
      pending.reject(error)
    }
  }

  /** 服务器要关了：会话、在途请求、壳登记一样不留。 */
  #resetAgent(): void {
    this.#agentWantsShell = false
    if (this.#agentIdleTimer !== undefined) {
      clearTimeout(this.#agentIdleTimer)
      this.#agentIdleTimer = undefined
    }
    if (this.#agentActive) {
      this.#agentActive = false
      this.#agentLastReason = 'shell'
      // 流还开着就先告诉壳解锁；已经断了的话，壳会在流断开时自己解锁。
      this.broadcast({ type: 'agent', command: { seq: 0, control: 'stop' } })
    }
    this.#rejectAgentPending(new AgentRequestError('preview.idle', AGENT_MESSAGES.idle))
    this.#agentShells.clear()
  }

  /** `POST /__device/agent`：壳的登记、心跳、回答与停止请求。 */
  #handleAgentReport(request: IncomingMessage, response: ServerResponse, bodyless: boolean): void {
    if (request.socket.localPort !== this.#port) {
      this.#sendText(response, 403, 'Refused: agent reports are accepted on the loopback server only.\n', bodyless)
      return
    }
    readJsonBody(request, AGENT_BODY_LIMIT).then(
      (body) => {
        const payload = Buffer.from(JSON.stringify({ ok: this.#ingestAgentReport(body) }), 'utf8')
        response.writeHead(200, {
          ...commonHeaders(),
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': String(payload.byteLength),
        })
        response.end(payload)
      },
      (error: unknown) => {
        const code = error instanceof AgentRequestError ? error.code : 'body.invalid'
        this.#sendText(response, code === 'body.too-large' ? 413 : 400, `Refused: ${code}\n`, bodyless)
      },
    )
  }

  /** 收下一份上报并更新登记。辨认不了的上报原样丢弃。 */
  #ingestAgentReport(body: unknown): boolean {
    if (typeof body !== 'object' || body === null || Array.isArray(body)) return false
    const report = body as Record<string, unknown>
    const id = typeof report.shellId === 'string' ? report.shellId.slice(0, 64) : ''
    if (id === '') return false
    const type = report.type

    if (type === 'bye') {
      this.#agentShells.delete(id)
      if (this.#agentActive) {
        this.#rejectAgentPending(new AgentRequestError('shell.absent', AGENT_MESSAGES.absent))
        this.endAgentSession('shell')
      }
      return true
    }
    // 壳里「停止」按钮：与面板上的停止是同一个动作。
    if (type === 'abort') {
      this.endAgentSession('user')
      return true
    }
    if (type !== 'hello' && type !== 'ping' && type !== 'ready' && type !== 'result') return false

    const previous = this.#agentShells.get(id)
    const sceneName = typeof report.sceneName === 'string' ? report.sceneName.slice(0, 80) : null
    this.#agentShells.set(id, {
      id,
      role: report.role === 'workbench' ? 'workbench' : 'standalone',
      since: previous === undefined ? Date.now() : previous.since,
      lastSeen: Date.now(),
      visible: report.visible === true,
      gameReady: report.gameReady === true,
      sceneName: sceneName ?? previous?.sceneName ?? null,
    })

    if (type === 'hello' && this.#agentActive) {
      // 流重连，或第二个工作台窗口：把当前的锁定态补发给它。
      this.broadcast({ type: 'agent', command: { seq: 0, control: 'start' } })
    }

    if (type === 'result') {
      const pending = this.#agentPending.get(Number(report.seq))
      // 迟到的回答（已超时或已取消）没有人在等：丢弃。
      if (pending === undefined) return true
      this.#agentPending.delete(Number(report.seq))
      clearTimeout(pending.timer)
      if (pending.onAbort !== undefined) pending.signal?.removeEventListener('abort', pending.onAbort)
      this.#agentStep += 1
      this.#armAgentSession()
      pending.resolve(agentResultOf(report))
    }
    return true
  }
}

/** 读一个 JSON 请求体，超过 `limit` 字节就拒绝。 */
function readJsonBody(request: IncomingMessage, limit: number): Promise<unknown> {
  return new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = []
    let size = 0
    request.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > limit) {
        request.destroy()
        rejectBody(new AgentRequestError('body.too-large', `The report exceeds ${limit} bytes.`))
        return
      }
      chunks.push(chunk)
    })
    request.on('error', (error: Error) => rejectBody(error))
    request.on('end', () => {
      try {
        resolveBody(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch {
        rejectBody(new AgentRequestError('body.invalid', 'The report is not JSON.'))
      }
    })
  })
}

function finiteNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((line): line is string => typeof line === 'string').slice(0, 120) : []
}

/** 把壳的回答整理成 {@link AgentResult}；缺的字段补成「没有」，不猜。 */
function agentResultOf(report: Record<string, unknown>): AgentResult {
  const shellRaw = typeof report.shell === 'object' && report.shell !== null
    ? (report.shell as Record<string, unknown>)
    : {}
  const shotRaw = typeof report.screenshot === 'object' && report.screenshot !== null
    ? (report.screenshot as Record<string, unknown>)
    : null
  const rawData = shotRaw === null ? undefined : shotRaw.dataUrl
  const dataUrl = typeof rawData === 'string' && /^data:image\/jpeg;base64,[A-Za-z0-9+/]+=*$/.test(rawData)
    ? rawData
    : null
  const logsRaw = typeof report.logs === 'object' && report.logs !== null
    ? (report.logs as Record<string, unknown>)
    : null
  return {
    seq: Number(report.seq),
    ok: report.ok === true,
    ...(typeof report.code === 'string' ? { code: report.code } : {}),
    ...(typeof report.message === 'string' ? { message: report.message } : {}),
    applied: Number.isInteger(report.applied) && Number(report.applied) > 0 ? Number(report.applied) : 0,
    shell: {
      id: typeof shellRaw.id === 'string' ? shellRaw.id : '',
      visible: shellRaw.visible === true,
      gameReady: shellRaw.gameReady === true,
      sceneName: typeof shellRaw.sceneName === 'string' ? shellRaw.sceneName : null,
      fps: typeof shellRaw.fps === 'number' && Number.isFinite(shellRaw.fps) ? Math.round(shellRaw.fps) : null,
      buildStamp: typeof shellRaw.buildStamp === 'string' ? shellRaw.buildStamp : null,
      canvasWidth: finiteNumber(shellRaw.canvasWidth),
      canvasHeight: finiteNumber(shellRaw.canvasHeight),
      visibleWidth: finiteNumber(shellRaw.visibleWidth),
      visibleHeight: finiteNumber(shellRaw.visibleHeight),
    },
    ...(Array.isArray(report.scene) ? { scene: report.scene.slice(0, 80) } : {}),
    ...('probe' in report ? { probe: report.probe } : {}),
    ...(logsRaw === null ? {} : {
      logs: {
        lines: stringArray(logsRaw.lines),
        errors: stringArray(logsRaw.errors),
        truncated: logsRaw.truncated === true,
      },
    }),
    ...(dataUrl === null ? {} : {
      screenshot: {
        dataUrl,
        width: finiteNumber(shotRaw?.width),
        height: finiteNumber(shotRaw?.height),
      },
    }),
  }
}

/**
 * Parse a `Range` header for a single byte range.
 *
 * @returns `undefined` when the header is absent or unusable (serve the whole
 * file), `'invalid'` when it is syntactically a range but unsatisfiable (416),
 * else the inclusive bounds.
 */
export function parseRange(
  header: string | undefined,
  size: number,
): { start: number; end: number } | 'invalid' | undefined {
  if (header === undefined || header.trim() === '') return undefined
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (match === null) return undefined
  const rawStart = match[1] ?? ''
  const rawEnd = match[2] ?? ''
  if (rawStart === '' && rawEnd === '') return undefined

  if (rawStart === '') {
    // Suffix range: the last N bytes.
    const suffix = Number(rawEnd)
    if (!Number.isFinite(suffix) || suffix <= 0) return 'invalid'
    if (size === 0) return 'invalid'
    return { start: Math.max(size - suffix, 0), end: size - 1 }
  }

  const start = Number(rawStart)
  if (!Number.isFinite(start) || start >= size) return 'invalid'
  if (rawEnd === '') return { start, end: size - 1 }
  const end = Number(rawEnd)
  if (!Number.isFinite(end) || end < start) return 'invalid'
  return { start, end: Math.min(end, size - 1) }
}
