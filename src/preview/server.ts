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
import { HeadlessShell, START_TIMEOUT_MS } from './headless.js'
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
  type: 'building' | 'rebuilt' | 'failed' | 'ping' | 'agent' | 'activity'
  at?: number
  sizeBytes?: number
  errorLine?: string
  /** `type: 'agent'` 时的指令本体。 */
  command?: AgentCommand
  /** `type: 'activity'` 时：这个壳所属的工作区现在有没有会话在跑。 */
  running?: boolean
}

/**
 * 「这个壳所属的工作区现在有没有会话在跑」的来源。
 *
 * 由插件层注入，预览服务器自己不 import `activity.ts`：那会把宿主事件
 * （`agent/status`）拖进一个本该能单独起服务的模块，也让 `verify-*` 没法只
 * 起一个预览服务器就把这条链路测完。
 */
export interface ActivitySource {
  /** 会话 id（壳连流时带的 `sid`）属于哪个工作区；解析不出就是 `undefined`。 */
  workspaceOf(sessionId: string): string | undefined
  /** 这个工作区现在有没有会话在跑。 */
  isRunning(key: string): boolean
  /** 订阅工作区活动翻转；返回退订函数。 */
  subscribe(listener: (key: string) => void): () => void
}

/** agent 上报体的大小上限：一张 480 宽的 JPEG 截图 base64 之后只有几十 KB。 */
const AGENT_BODY_LIMIT = 4 * 1024 * 1024

/** 壳多久没上报就视为已经不在了。SSE 每 20 秒 ping 一次，这里留了两次的余量。 */
const AGENT_SHELL_TTL_MS = 45_000

/**
 * agent 多久没有新请求就结束会话；真人输入随之解锁。
 *
 * 5 分钟不是随便给的：一次 web-mobile 构建实测 2 分 41 秒，而 `cocos_game` 的
 * `run` 会先等构建完再起壳。原来定 60 秒，构建还没完空闲计时就到了，后台壳被
 * `endAgentSession('idle')` 收掉，构建完 `act` 又开一个新浏览器——一次构建就能
 * 留下一个 60 MB 的 profile 目录。这里必须比构建长。
 */
const AGENT_IDLE_MS = 5 * 60_000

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
  /**
   * 执行前先把壳切到这个方向。
   *
   * 有些游戏按横竖屏出两套排布，而壳的方向原来只有面板上的按钮能改：agent 想验横屏，
   * 只能靠游戏自己留的调试键。带上这一位就能直接切，切完再截图。
   */
  orientation?: 'landscape' | 'portrait'
  /**
   * 执行前把画面切成铺满 / 留边。
   *
   * 留边时 `view.getVisibleSize()` 恒等于设计分辨率（引擎 NO_BORDER 的语义），
   * 靠可见尺寸判方向的游戏因此永远走不到另一套布局——这是「横屏一直改不通」的根因。
   * 铺满会重设设计分辨率，只对响应 resize 的游戏正确，所以默认不动。
   */
  fill?: boolean
  /**
   * 暂停 / 恢复游戏逻辑。
   *
   * 这是**状态**不是一次性动作：给了 `true` 之后，后续每一步输入都在暂停态下执行，
   * 直到显式给 `false`。暂停走 `director.pause()`，只停逻辑、不停渲染——画面还在，
   * 截图能拿到定格的那一帧；`game.pause` 会连渲染一起停，画布变黑，对「停下来看清楚」
   * 没有帮助。
   */
  paused?: boolean
  /**
   * 时间缩放，1 是原速，壳侧夹到 0.05–4。
   *
   * 走 `scheduler.setTimeScale`：director.tick 收到的 dt 先被它乘一遍，组件 update、
   * tween、动画计时器全都跟着变。上界压在 4，因为再高物理步长会被拉大，开始穿模，
   * 「同一场游戏跑快了」的前提就不成立了。
   */
  timeScale?: number
}

/** 一个连着事件流的壳。 */
export interface AgentShellInfo {
  readonly id: string
  /** `workbench`：嵌在工作台 iframe 里，会应答 agent 指令；`standalone`：单独打开的页面，只显示不回答。 */
  readonly role: 'workbench' | 'standalone'
  /**
   * 这个壳是不是后台壳（插件自己拉起的无头浏览器）。
   *
   * 后台壳与面板壳都报 `role: 'workbench'`，但收尾方式相反：面板重新可见时后台壳
   * 必须让位，否则两个壳同时在线，一条指令两边各动一遍。
   */
  readonly headless: boolean
  /**
   * 这个壳属于哪个会话（`''` = 壳没报，或老版本壳）。
   *
   * 同一个项目可以同时开在两个会话里，它们共用一个预览服务器；没有这一位，
   * `workbenchShell()` 只能挑第一个，试玩指令就会落到别人那一屏。
   */
  readonly owner: string
  readonly since: number
  readonly lastSeen: number
  readonly visible: boolean
  readonly gameReady: boolean
  readonly sceneName: string | null
  /**
   * 这个壳现在的方向（`landscape` / `portrait`）。
   *
   * 面板与后台壳是同一份游戏的两个载体，方向必须一致：面板竖屏时拉起的后台壳若按默认
   * 横屏起来，同一份游戏在两处会摆出两套排布，截图和 `space:"design"` 的坐标都对不上。
   */
  readonly orientation: 'landscape' | 'portrait'
  /**
   * 画面是铺满还是按设计比例留边。
   *
   * 留边时 `view.getVisibleSize()` 恒等于设计分辨率（引擎 NO_BORDER 的语义），
   * 靠可见尺寸判方向的游戏因此永远走不到另一套布局——模型需要这一位才能判断
   * 自己看到的尺寸是不是真的跟容器走。
   */
  readonly fill: boolean
  /**
   * 游戏逻辑是否被 agent 暂停着。
   *
   * 模型要先知道这一位，才分得清「画面没动」是自己上一轮按了暂停，还是游戏卡死了。
   */
  readonly paused: boolean
  /** 当前时间缩放，1 是原速。 */
  readonly timeScale: number
  /**
   * 下面这些是壳每次上报都会带的运行时数值。
   *
   * 以前注册表只留了身份与状态，`cocos_game run` 拿到的壳没有 fps 与画布尺寸，
   * 模型据此以为游戏没在渲染。老壳不报这些时保留上一次的值（没有就是 null / 0）。
   */
  readonly fps: number | null
  readonly buildStamp: string | null
  readonly canvasWidth: number
  readonly canvasHeight: number
  readonly visibleWidth: number
  readonly visibleHeight: number
  /**
   * 逐帧指标，与壳左下角状态条同源：帧 / 逻辑 / 物理 / 渲染 / 呈现耗时，以及
   * DrawCall、实例、三角面、纹理与缓冲占用。
   *
   * `null` 表示这一项取不到（换帧后还没攒到第一帧，或引擎没报），不是 0——
   * 报 0 会让模型以为这一帧真的没花时间，从而得出「性能没问题」的结论。
   */
  readonly metrics: AgentMetrics | null
}

/**
 * 一帧的可观测指标。
 *
 * 除 `fps` 外全部可能为 `null`；`null` 与 `0` 语义不同，消费方必须分开处理。
 *
 * 类型别名而不是 interface：工具运行时要求输出值满足 `JsonValue`，只有 type 别名
 * 会拿到隐式索引签名（同 `GameShell`、`DeviceState` 的写法）。
 */
export type AgentMetrics = {
  /** 整帧耗时（before_update → after_draw），毫秒。 */
  readonly frameMs: number | null
  /** 脚本逻辑耗时（before_update → after_update），毫秒。 */
  readonly logicMs: number | null
  /** 物理耗时（before_physics → after_physics），毫秒。 */
  readonly physicsMs: number | null
  /** 渲染提交耗时（before_draw → after_render），毫秒。 */
  readonly renderMs: number | null
  /** 呈现耗时（after_render → after_draw），毫秒。 */
  readonly presentMs: number | null
  readonly drawCalls: number | null
  readonly dispatches: number | null
  readonly instances: number | null
  readonly triangles: number | null
  /** 纹理显存占用，MB。 */
  readonly textureMb: number | null
  /** 缓冲显存占用，MB。 */
  readonly bufferMb: number | null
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
    /** 这个壳现在的方向；老壳不报时按横屏。 */
    readonly orientation: 'landscape' | 'portrait'
    /** 画面铺满还是留边；老壳不报时按留边。 */
    readonly fill: boolean
    /** 逐帧指标；老壳不报时为 `null`。 */
    readonly metrics: AgentMetrics | null
    /** 游戏逻辑是否被暂停着；老壳不报时按未暂停。 */
    readonly paused: boolean
    /** 时间缩放；老壳不报时按 1（原速）。 */
    readonly timeScale: number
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

/** 一条事件流属于谁：哪个会话、哪个壳。 */
interface StreamIdentity {
  /** 会话 id（`''` = 没报，比如从手机直接打开的独立页）。 */
  readonly owner: string
  /** 壳 id（`''` = 老壳没报）。同一会话可能同时有面板壳与后台壳在线，靠它分辨。 */
  readonly shellId: string
}

/**
 * The session and shell an event stream belongs to, read off its own request URL.
 *
 * The workbench panel puts `sid` in the shell's address, so both the event
 * stream and every agent report carry it without a second handshake. A shell
 * opened straight from a phone has no session and reports `''`.
 *
 * `shellId` is the second half: one session can have two shells online at once
 * (the panel iframe and the headless one it falls back to), and a command must
 * reach exactly one of them. Shells from before this parameter existed report
 * `''` and keep the old "everyone on this session" delivery.
 */
function streamIdentity(request: IncomingMessage): StreamIdentity {
  try {
    const params = new URL(request.url ?? '/', 'http://127.0.0.1').searchParams
    const owner = params.get('sid')
    const shellId = params.get('shellId')
    return {
      owner: owner === null ? '' : owner.slice(0, 128),
      shellId: shellId === null ? '' : shellId.slice(0, 64),
    }
  } catch {
    return { owner: '', shellId: '' }
  }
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
  /**
   * 「这个壳所属的工作区现在有没有会话在跑」的来源。
   *
   * 不传就是不支持（独立预览页、老调用点），壳上的描边永远不转——退回到加这个
   * 功能之前的样子，不会报错。
   */
  activity?: ActivitySource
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
  /** 工作区活动来源；`undefined` 表示这一屏不支持活动指示。 */
  #activity: ActivitySource | undefined
  /** 活动状态的退订函数，随 `stop()` 一起拆掉。 */
  #activityOff: (() => void) | undefined

  /**
   * Open phone-shell event streams.
   *
   * Keyed by stream, valued by the session **and** shell that opened it. Two
   * sessions can show the same project, so they share one server and one set of
   * streams: without the owner an agent command meant for one shell would reach
   * every shell on the port, and the wrong game would play. The shell id is the
   * second half of that: one session can have the panel iframe and the headless
   * fallback online together, and a command has to land on exactly one.
   */
  #deviceStreams = new Map<ServerResponse, StreamIdentity>()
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
  /**
   * 有一条请求正在「占位」——已通过并发检查、还在等壳，尚未进 `#agentPending`。
   *
   * 没有这一位的话，`agentRequest` 里 `#agentPending.size` 的检查和 `set` 之间隔着
   * 一次 `await`，两路并发调用会同时通过检查，然后一起下发。
   */
  #agentReserving = false
  #agentActive = false
  #agentStep = 0
  #agentSince: number | null = null
  #agentLastReason: string | null = null
  #agentIdleTimer: NodeJS.Timeout | undefined
  #agentWantsShell = false
  /** 谁在等壳（`run` 的等待期）。`null` = 没人认领，按全局报。 */
  #agentWantsOwner: string | null = null
  /**
   * 正在试玩的那个会话。
   *
   * 试玩是全局唯一的（一屏只有一双鼠标），但「谁在试玩」必须记下来：控制消息只发给
   * 它的壳，`/state` 也只对它报 active，别的会话的面板才不会跟着锁住。
   */
  #agentOwner: string | null = null
  /**
   * 正在试玩的那个壳。
   *
   * 一个会话可能同时有两个壳在线（面板 iframe 与后台壳）：控制消息只发给真正在
   * 应答的那一个，否则两个壳同时锁住、同时收指令，一条步骤会跑两遍。
   */
  #agentShellId: string | null = null
  /**
   * 面板里的壳看不见时顶上的后台壳。
   *
   * 面板跑在 DSH 宿主的 Electron 窗口里，窗口被挡住或最小化时渲染被节流，rAF 一停
   * 壳就自报 hidden。后台壳是同一张 `__device/` 页，只是换了个不被节流的载体，
   * 所以指令格式、上报格式、判据全都不变。
   */
  #headless = new HeadlessShell()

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
    this.#activity = options.activity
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
    this.#subscribeActivity()
    return this.status()
  }

  /**
   * 订阅工作区活动，翻转时通知所有壳。
   *
   * 每个壳只关心自己那个工作区，所以这里广播一个「哪个工作区变了」的信号，
   * 由 `#pushActivity` 按每个流的 `sid` 算出它该看到的值。
   */
  #subscribeActivity(): void {
    const activity = this.#activity
    if (activity === undefined || this.#activityOff !== undefined) return
    try {
      this.#activityOff = activity.subscribe((key) => this.#pushActivity(key))
    } catch (error) {
      this.#lastError = `activity subscription failed: ${String(error)}`
    }
  }

  /**
   * 把某个工作区的当前活动状态发给关心它的壳。
   *
   * @param key - 变化的工作区；`undefined` 表示「发给所有壳」（刚连上时用）。
   */
  #pushActivity(key: string | undefined): void {
    const activity = this.#activity
    if (activity === undefined || this.#deviceStreams.size === 0) return
    for (const [stream, identity] of this.#deviceStreams) {
      this.#writeActivity(stream, identity, key)
    }
  }

  /** 给一条刚连上的流补发它那个工作区的当前状态。 */
  #pushActivityTo(stream: ServerResponse, identity: StreamIdentity): void {
    this.#writeActivity(stream, identity, undefined)
  }

  /**
   * 写一条 activity 事件。
   *
   * @param key - 只发这个工作区；`undefined` 表示不筛，直接发这一条流自己的工作区。
   */
  #writeActivity(stream: ServerResponse, identity: StreamIdentity, key: string | undefined): void {
    const activity = this.#activity
    if (activity === undefined) return
    // 没有会话归属的壳（独立手机页）不属于任何工作区，也就没有活动可言。
    if (identity.owner === '') return
    const owner = activity.workspaceOf(identity.owner)
    if (owner === undefined) return
    if (key !== undefined && owner !== key) return
    const event: DeviceEvent = { type: 'activity', running: activity.isRunning(owner), at: Date.now() }
    try {
      stream.write(`event: activity\ndata: ${JSON.stringify(event)}\n\n`)
    } catch {
      // 流已经断了，`close` 事件会把它摘掉。
    }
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
    // 活动订阅跟着服务器走：留着它会在已经关掉的流上继续写。
    if (this.#activityOff !== undefined) {
      try {
        this.#activityOff()
      } catch {
        // 已经拆掉的订阅不需要收尾。
      }
      this.#activityOff = undefined
    }
    // 后台壳是本插件拉起的进程，插件一卸就得跟着走，不能留在用户机器上。
    this.#headless.stop()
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
    for (const stream of this.#deviceStreams.keys()) stream.write(named)
  }

  /**
   * Send an agent command to one shell.
   *
   * Build events are the same for everyone and stay on {@link broadcast}; a
   * playtest command is not — it drives a mouse. Two sessions can preview the
   * same project, so the command has to name its owner, or the shell that
   * happens to be first receives it and the wrong game plays. Within one session
   * there can also be two shells (the panel iframe and the headless fallback),
   * so the shell id picks which one: sending to both would run the steps twice
   * and fight over the same touch point.
   *
   * @param owner - the session the command belongs to (`''` reaches only shells
   *   that reported no session, which is what a standalone phone shell is).
   * @param shellId - the exact shell; `undefined` keeps the "every shell of this
   *   session" behaviour that an older shell needs.
   */
  #sendAgent(command: AgentCommand, owner: string, shellId?: string): void {
    if (this.#deviceStreams.size === 0) return
    const named = `event: agent\ndata: ${JSON.stringify({ type: 'agent', command })}\n\n`
    for (const [stream, identity] of this.#deviceStreams) {
      if (identity.owner !== owner) continue
      // 老壳不报 shellId：它连的那条流也没带，只能按会话发，保持旧行为。
      if (shellId !== undefined && identity.shellId !== '' && identity.shellId !== shellId) continue
      stream.write(named)
    }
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
        // 手机壳是给手机产物套的。web-desktop 的产物是浏览器窗口里的游戏，
        // 套一只手机等于告诉用户「这是手机布局」，而它并不是。
        chrome: this.platform.toLowerCase() === 'web-desktop' ? 'desktop' : 'phone',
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

    this.#deviceStreams.set(response, streamIdentity(request))
    this.#ensureDevicePing()
    // 连上就先告诉它这个工作区现在是什么状态，不用等下一次翻转。
    this.#pushActivityTo(response, streamIdentity(request))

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
      for (const stream of this.#deviceStreams.keys()) stream.write(frame)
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
    for (const stream of this.#deviceStreams.keys()) {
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

  /**
   * The shell that may answer agent commands for one session.
   *
   * Filtering by owner is what keeps two sessions on the same project apart: a
   * command for session A must never reach the shell showing session B.
   *
   * @param owner - the session asking. `undefined` keeps the old
   *   "any workbench shell" behaviour, which is what a caller without a session
   *   context (a standalone phone page, an older shell) still gets.
   */
  workbenchShell(owner?: string): AgentShellInfo | undefined {
    const workbench = this.agentShells().filter((shell) => shell.role === 'workbench')
    const shells = owner === undefined ? workbench : workbench.filter((shell) => shell.owner === owner)
    return shells.find((shell) => shell.visible && shell.gameReady) ?? shells[0]
  }

  /** 这个会话的面板壳（不是后台壳）；面板重新可见时用它判断要不要让后台壳让位。 */
  #panelShell(owner: string): AgentShellInfo | undefined {
    const shells = this.agentShells().filter((shell) => shell.role === 'workbench' && shell.owner === owner && !shell.headless)
    return shells.find((shell) => shell.visible && shell.gameReady) ?? shells[0]
  }

  /**
   * `/state` 给面板的会话摘要。
   *
   * @param owner - 问这个问题的会话。带上它，别的会话的试玩就不会把这一屏的
   *   面板也锁住；不带（老壳、独立手机页）仍按全局报，保持旧行为。
   */
  agentSession(owner?: string): AgentSessionView {
    // 会话归属分两段：真在试玩时是 #agentOwner；只在等壳（run 的等待期）时是
    // #agentWantsOwner。两段都要认，否则 run 等壳期间面板不切预览——那是回归。
    const claim = this.#agentActive ? this.#agentOwner : this.#agentWantsShell ? this.#agentWantsOwner : null
    // 没有归属（老壳、独立手机页、还没人认领）时按全局报，保持旧行为。
    const mine = owner === undefined || claim === null || claim === owner
    return {
      active: this.#agentActive && mine,
      step: mine ? this.#agentStep : 0,
      since: mine ? this.#agentSince : null,
      lastReason: mine ? this.#agentLastReason : null,
      wantsShell: mine && (this.#agentActive || this.#agentWantsShell),
      // 壳的数量也只数自己那一屏的：别的会话开着几个壳与这一屏无关。
      shells: owner === undefined
        ? this.agentShells().length
        : this.agentShells().filter((shell) => shell.owner === owner).length,
    }
  }

  /**
   * `cocos_game run` 等壳出现期间置位，面板据此切到预览；`false` 只清这一位。
   *
   * @param owner - 谁在等。带上它，别的会话的面板才不会被这一屏的等待状态带走。
   */
  setAgentWantsShell(wants: boolean, owner?: string): void {
    if (wants) {
      this.#agentWantsShell = true
      this.#agentWantsOwner = owner ?? null
      return
    }
    // 清的时候同样认归属：A 还在等壳，B 的一次 run 结束不能把 A 那一屏的等待状态
    // 一起清掉——面板据此切预览，清掉之后 A 的面板就不会再跟过去了。
    if (owner !== undefined && this.#agentWantsOwner !== null && this.#agentWantsOwner !== owner) return
    this.#agentWantsShell = false
    this.#agentWantsOwner = null
  }

  /**
   * 把一条指令下发给工作台壳，等它的回答。
   *
   * 同一时刻只允许一条在途：两路鼠标事件交错会互相抢引擎里同一个 0 号触点。
   * `signal` 中止时立刻撤下在途请求，让工具体尽快落地。
   *
   * 面板里的壳看不见（宿主窗口被挡住、最小化、切到后台）时，会先拉起一个后台壳顶上：
   * 那是同一张 `__device/` 页，只是换成不受宿主节流的无头浏览器，所以指令与上报格式
   * 都不变。`background: false` 可以关掉这个接管，让调用方自己处理 `shell.hidden`。
   */
  async agentRequest(
    command: Omit<AgentCommand, 'seq'>,
    options: { timeoutMs: number; signal?: AbortSignal; owner?: string; background?: boolean },
  ): Promise<AgentResult> {
    if (this.#state !== 'listening') {
      throw new AgentRequestError('preview.idle', AGENT_MESSAGES.idle)
    }
    // 这条检查必须和「占位」在同一个同步片段里完成：下面要 await 等壳，中间隔着
    // 一次挂起，两路并发调用会双双通过检查、双双下发，抢引擎里同一个 0 号触点。
    if (this.#agentReserving || this.#agentPending.size > 0) {
      throw new AgentRequestError('agent.busy', AGENT_MESSAGES.busy)
    }
    this.#agentReserving = true
    // 整条调用的预算从进函数就开始算：等壳（可能要拉一个无头浏览器）与等回答共用
    // 这一份，否则 `act` 的 timeoutMs 会变成「等壳 + 执行」两倍。
    const deadline = Date.now() + options.timeoutMs
    const owner = options.owner
    let shell: AgentShellInfo | undefined
    try {
      shell = await this.#ensureShell(
        owner,
        options.background !== false,
        Math.max(1000, deadline - Date.now()),
        options.signal,
      )
    } finally {
      this.#agentReserving = false
    }
    if (shell === undefined) {
      // 被取消时报「取消」，不要报成「没有壳」：调用方已经放弃这次调用了，
      // 回一句 shell.absent 会让模型以为工作台没开，去修一个不存在的问题。
      if (options.signal?.aborted === true) {
        throw new AgentRequestError('ABORTED', 'The cocos_game call was cancelled.')
      }
      throw new AgentRequestError('shell.absent', AGENT_MESSAGES.absent)
    }
    if (options.signal?.aborted === true) {
      throw new AgentRequestError('ABORTED', 'The cocos_game call was cancelled.')
    }
    if (!shell.visible) throw new AgentRequestError('shell.hidden', AGENT_MESSAGES.hidden)

    // 用壳自己报的 owner，而不是调用方传的那个：壳才是真正会动的那个，指令必须发到
    // 它连的那条流上，否则 `''`（独立手机页）与带会话的流会互相等不到回答。
    // shellId 同样重要：同一会话的面板壳与后台壳可能同时在线，只按会话发会让两边都跑。
    this.#armAgentSession(shell.owner, shell.id)
    const seq = ++this.#agentSeq
    const payload: AgentCommand = { ...command, seq }
    return new Promise<AgentResult>((resolveRequest, rejectRequest) => {
      const timer = setTimeout(() => {
        this.#agentPending.delete(seq)
        rejectRequest(new AgentRequestError('shell.timeout', AGENT_MESSAGES.timeout))
      }, Math.max(1000, deadline - Date.now()))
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
      this.#sendAgent(payload, shell.owner, shell.id)
    })
  }

  /**
   * 找一个现在能应答的壳，必要时把后台壳拉起来。
   *
   * 顺序是「面板优先」：面板里的壳看得见就用它，看得见的东西用户也能盯着；看不见或
   * 根本不在，才让后台壳顶上。没有 owner 时不做接管——那时连这是谁的会话都不知道，
   * 拉起一个无头浏览器只会是个没人认领的进程。
   *
   * @param budgetMs - 最多花多久等后台壳报到，由调用方的超时预算决定。
   * @param signal - 调用方被取消时立刻放弃等待，不再为一个没人要的结果拖满预算。
   * @returns 能用的壳；`undefined` 表示确实没有（没浏览器、起不来、超时、被取消）。
   */
  async #ensureShell(
    owner: string | undefined,
    allowBackground: boolean,
    budgetMs?: number,
    signal?: AbortSignal,
  ): Promise<AgentShellInfo | undefined> {
    // 只认面板壳：后台壳也是 role='workbench'，把它当成「面板看得见」会让它在下一句
    // 把自己收掉（见下面的 stop），于是每次调用都在重开浏览器。
    const panel = owner === undefined ? this.workbenchShell() : this.#panelShell(owner)
    if (panel !== undefined && panel.visible) {
      // 面板又看得见了：后台壳已经没用，收掉。不收的话同一会话会有两个壳同时在线，
      // 一条指令发下去两边都动，用户看着的那一屏与后台那一份各走一遍。
      if (this.#headless.running && this.#headless.owner === owner) this.#headless.stop()
      return panel
    }

    if (!allowBackground || owner === undefined || owner === '') return panel
    if (signal?.aborted === true) return panel

    // 后台壳进程还在，但它已经不报到了（游戏崩了、TTL 过期、页面卡死）：先收掉再重开。
    // 不收的话 start() 会因为「已经有一个在跑」而直接返回，这条会话就永远卡在 shell.absent。
    // 只在它已经跑够久（早该报到了）时才收，否则会把刚 spawn、还在冷启动的那个杀掉。
    if (this.#headless.owner === owner
      && this.workbenchShell(owner) === undefined
      && this.#headless.ageMs > START_TIMEOUT_MS) {
      this.#headless.stop()
    }

    // 后台壳报到之后自己会出现在 `#agentShells` 里，所以这里只需要问一句。
    await this.#headless.start(
      this.url,
      owner,
      () => {
        const shell = this.workbenchShell(owner)
        return shell !== undefined && shell.visible && shell.gameReady
      },
      budgetMs,
      signal,
      // 面板的方向就是后台壳的方向：面板竖屏时后台壳按横屏起来，同一份游戏会摆出
      // 两套排布，截图和 design 坐标都对不上。
      panel?.orientation ?? 'landscape',
    )
    // 等壳期间面板可能又变可见了：那时该用它，别把指令继续发给后台那份。
    const settled = owner === undefined ? undefined : this.#panelShell(owner)
    if (settled !== undefined && settled.visible && settled.gameReady) return settled
    return this.workbenchShell(owner)
  }

  /** 后台壳是不是正跑着（面板据此说明「现在跑在后台」）。 */
  get backgroundShellOwner(): string | undefined {
    return this.#headless.owner
  }

  /**
   * 让一个壳准备好接指令，必要时拉起后台壳。
   *
   * 给 `cocos_game run` 用：它原来只轮询面板里的壳，面板不可见时只能等到超时；
   * 现在会顺手把后台壳拉起来，用户切走也能继续。
   *
   * @param budgetMs - 等后台壳报到的上限，通常传调用方剩下的等待预算。
   * @param signal - 调用方取消时放弃等待。
   */
  async prepareShell(
    owner: string,
    allowBackground: boolean,
    budgetMs?: number,
    signal?: AbortSignal,
  ): Promise<AgentShellInfo | undefined> {
    return this.#ensureShell(owner, allowBackground, budgetMs, signal)
  }

  /**
   * 结束 agent 会话：壳收到 `stop` 后解锁真人输入。
   *
   * @param owner - 谁在要求结束。带上它，只有那一屏的会话会结束：同一个项目的两个会话
   *   共用一个服务器，`cocos_game stop` 或面板上的「停止」不该把别人的试玩一起收掉。
   *   不带（老壳、独立手机页）仍按全局结束，保持旧行为。
   * @returns 是否真的结束了一个进行中的会话。
   */
  endAgentSession(reason: 'stop' | 'user' | 'idle' | 'shell', owner?: string): boolean {
    // 谁在玩、谁在等，就是这一句「结束」的归属。别人来收一律不理会：连 wantsShell
    // 都不能清，那是别人那一屏的等待。没人在玩也没人在等时 claim 是 null，此时谁都
    // 可以走完流程——清的是本来就空的状态，没有误伤的对象。
    const claim = this.#agentActive ? this.#agentOwner : this.#agentWantsShell ? this.#agentWantsOwner : null
    if (owner !== undefined && claim !== null && claim !== owner) return false
    this.#agentWantsShell = false
    this.#agentWantsOwner = null
    if (this.#agentIdleTimer !== undefined) {
      clearTimeout(this.#agentIdleTimer)
      this.#agentIdleTimer = undefined
    }
    // 后台壳先收：`run` 等壳时拉起它之后并没有 arm（那时还没有指令要下发），
    // 所以「会话没 active」不代表没有后台浏览器在跑。只收自己那一屏的。
    this.#releaseHeadless(owner)
    if (!this.#agentActive) return false
    const activeOwner = this.#agentOwner ?? ''
    const shellId = this.#agentShellId ?? undefined
    this.#agentActive = false
    this.#agentOwner = null
    this.#agentShellId = null
    this.#agentLastReason = reason
    const message = reason === 'user' ? AGENT_MESSAGES.user : AGENT_MESSAGES.stopped
    this.#rejectAgentPending(new AgentRequestError('agent.stopped', message))
    this.#sendAgent({ seq: 0, control: 'stop' }, activeOwner, shellId)
    return true
  }

  /**
   * 收掉后台壳，只收属于这一屏的那个。
   *
   * @param owner - 要求收尾的会话；`undefined` 表示不问归属，谁都收（服务器关停时用）。
   */
  #releaseHeadless(owner: string | undefined): void {
    if (!this.#headless.running) return
    if (owner !== undefined && this.#headless.owner !== owner) return
    this.#headless.stop()
  }

  /** 新会话的第一条指令先让壳进入锁定态；之后每条指令都续一次空闲计时。 */
  #armAgentSession(owner: string, shellId: string): void {
    // 归属每次都同步：试玩中途可能从面板壳换成后台壳（用户切走再切回来），
    // 只记第一次的那个，收尾时的 stop 就会发给一个已经不玩的壳。
    this.#agentOwner = owner
    this.#agentShellId = shellId
    if (!this.#agentActive) {
      this.#agentActive = true
      this.#agentSince = Date.now()
      this.#agentLastReason = null
      this.#sendAgent({ seq: 0, control: 'start' }, owner, shellId)
    }
    if (this.#agentIdleTimer !== undefined) clearTimeout(this.#agentIdleTimer)
    this.#agentIdleTimer = setTimeout(() => {
      this.#agentIdleTimer = undefined
      // 构建期间不收：`run` 会先等构建完再起壳，这中间可能一个请求都没有。
      // 光靠 AGENT_IDLE_MS 定长是猜的——大项目构建能拖到 5 分钟以上。
      // 构建在跑就续一次，构建结束后的下一个空闲周期照常收尾。
      if (this.#deviceBuilding) {
        this.#armAgentSession(owner, shellId)
        return
      }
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
    this.#agentWantsOwner = null
    if (this.#agentIdleTimer !== undefined) {
      clearTimeout(this.#agentIdleTimer)
      this.#agentIdleTimer = undefined
    }
    if (this.#agentActive) {
      const owner = this.#agentOwner ?? ''
      const shellId = this.#agentShellId ?? undefined
      this.#agentActive = false
      this.#agentOwner = null
      this.#agentShellId = null
      this.#agentLastReason = 'shell'
      // 流还开着就先告诉壳解锁；已经断了的话，壳会在流断开时自己解锁。
      this.#sendAgent({ seq: 0, control: 'stop' }, owner, shellId)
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
    const owner = typeof report.owner === 'string' ? report.owner.slice(0, 128) : ''

    if (type === 'bye') {
      const gone = this.#agentShells.get(id)
      this.#agentShells.delete(id)
      // 只收自己那一屏的会话：别的会话的壳断开（关面板、切项目）不能把正在进行的
      // 试玩结束掉，否则 A 正玩着，B 关个标签页就把 A 的会话连同在途请求一起打掉。
      // 没登记过的壳（从没 hello 过）也保守按它自报的 owner 判断。
      const byeOwner = gone === undefined ? owner : gone.owner
      if (this.#agentActive && (this.#agentOwner === null || this.#agentOwner === byeOwner)) {
        this.#rejectAgentPending(new AgentRequestError('shell.absent', AGENT_MESSAGES.absent))
        this.endAgentSession('shell', byeOwner)
      }
      return true
    }
    // 壳里「停止」按钮：与面板上的停止是同一个动作，但同样只对自己那一屏生效。
    if (type === 'abort') {
      const abortOwner = this.#agentShells.get(id)?.owner ?? owner
      if (this.#agentOwner === null || this.#agentOwner === abortOwner) this.endAgentSession('user', abortOwner)
      return true
    }
    if (type !== 'hello' && type !== 'ping' && type !== 'ready' && type !== 'result') return false

    const previous = this.#agentShells.get(id)
    const sceneName = typeof report.sceneName === 'string' ? report.sceneName.slice(0, 80) : null
    this.#agentShells.set(id, {
      id,
      role: report.role === 'workbench' ? 'workbench' : 'standalone',
      owner,
      headless: report.headless === true,
      since: previous === undefined ? Date.now() : previous.since,
      lastSeen: Date.now(),
      visible: report.visible === true,
      gameReady: report.gameReady === true,
      sceneName: sceneName ?? previous?.sceneName ?? null,
      // 老壳不报这一位：沿用上一次的，没有就按默认横屏。
      orientation: report.orientation === 'portrait' ? 'portrait' : 'landscape',
      fill: report.fill === true,
      // 运行时数值：run 与 act 返回的壳必须是同一套字段，否则模型会以为游戏没在渲染。
      // 老壳不报时沿用上一次，没有就是 null / 0。
      fps: typeof report.fps === 'number' && Number.isFinite(report.fps)
        ? Math.round(report.fps)
        : previous?.fps ?? null,
      buildStamp: typeof report.buildStamp === 'string' ? report.buildStamp : previous?.buildStamp ?? null,
      canvasWidth: finiteNumber(report.canvasWidth) || previous?.canvasWidth || 0,
      canvasHeight: finiteNumber(report.canvasHeight) || previous?.canvasHeight || 0,
      visibleWidth: finiteNumber(report.visibleWidth) || previous?.visibleWidth || 0,
      visibleHeight: finiteNumber(report.visibleHeight) || previous?.visibleHeight || 0,
      // 老壳不报 metrics：沿用上一次的。与尺寸字段不同，这里不能用 `||`——指标全 null
      // 是合法状态（换帧后第一帧之前），折成「沿用旧值」会报出上一版构建的耗时。
      metrics: 'metrics' in report ? agentMetricsOf(report.metrics) : previous?.metrics ?? null,
      // 暂停是状态位，老壳不报时沿用上一次：壳重连的一瞬间若退回「未暂停」，
      // 模型会以为游戏在跑，而它其实还停着。`in` 判断区分「报了 false」与「没报」。
      paused: 'paused' in report ? report.paused === true : previous?.paused === true,
      // 时间缩放 1 是合法值，不能用 `||`：0 会被吃掉（虽然壳侧下界是 0.05，但不要靠它兜）。
      timeScale: typeof report.timeScale === 'number' && Number.isFinite(report.timeScale) && report.timeScale > 0
        ? report.timeScale
        : previous?.timeScale ?? 1,
    })

    if (type === 'hello' && this.#agentActive && this.#agentOwner === owner && this.#agentShellId === id) {
      // 流重连：把当前的锁定态补发回去。
      // 同一会话的另一个壳（面板与后台壳同时在线）不能收到：那会让两个壳同时锁住。
      this.#sendAgent({ seq: 0, control: 'start' }, owner, id)
    }

    if (type === 'result') {
      const pending = this.#agentPending.get(Number(report.seq))
      // 迟到的回答（已超时或已取消）没有人在等：丢弃。
      if (pending === undefined) return true
      // 只有收到指令的那个壳能应答。同一个会话的另一个壳（面板与后台壳同时在线）
      // 也可能在跑旧步骤，它的回答不能算作这一次的结果，否则坐标与截图都对不上。
      if (this.#agentOwner !== null && owner !== this.#agentOwner) return true
      if (this.#agentShellId !== null && this.#agentShellId !== id) return true
      this.#agentPending.delete(Number(report.seq))
      clearTimeout(pending.timer)
      if (pending.onAbort !== undefined) pending.signal?.removeEventListener('abort', pending.onAbort)
      this.#agentStep += 1
      this.#armAgentSession(owner, id)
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

/**
 * 读一个可空数值：非有限数一律当「没有」，`0` 保留。
 *
 * 与 {@link finiteNumber} 的区别是它不把缺失折成 0——指标的 `0` 与 `null` 语义不同，
 * 见 {@link AgentMetrics}。
 */
function nullableNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/**
 * 把壳报来的 `metrics` 整理成 {@link AgentMetrics}。
 *
 * 每一项独立解析：壳可能只报出一部分（老壳、引擎缺某个字段），缺的项留 `null` 而不是
 * 整块丢掉，否则一个字段缺失会让模型连「有指标可用」都看不到。整块缺失时才返回 `null`。
 */
function agentMetricsOf(raw: unknown): AgentMetrics | null {
  if (typeof raw !== 'object' || raw === null) return null
  const record = raw as Record<string, unknown>
  return {
    frameMs: nullableNumber(record.frameMs),
    logicMs: nullableNumber(record.logicMs),
    physicsMs: nullableNumber(record.physicsMs),
    renderMs: nullableNumber(record.renderMs),
    presentMs: nullableNumber(record.presentMs),
    drawCalls: nullableNumber(record.drawCalls),
    dispatches: nullableNumber(record.dispatches),
    instances: nullableNumber(record.instances),
    triangles: nullableNumber(record.triangles),
    textureMb: nullableNumber(record.textureMb),
    bufferMb: nullableNumber(record.bufferMb),
  }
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
      orientation: shellRaw.orientation === 'portrait' ? 'portrait' : 'landscape',
      fill: shellRaw.fill === true,
      metrics: agentMetricsOf(shellRaw.metrics),
      paused: shellRaw.paused === true,
      // 老壳不报时按原速：`0` 不是合法缩放，但也不能折成 undefined 交给下游。
      timeScale: typeof shellRaw.timeScale === 'number' && Number.isFinite(shellRaw.timeScale) && shellRaw.timeScale > 0
        ? shellRaw.timeScale
        : 1,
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
