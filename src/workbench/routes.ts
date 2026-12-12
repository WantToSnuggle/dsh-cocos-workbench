/**
 * The workbench's host half: every `/plugins/dsh-cocos-workbench/*` route, plus the
 * helpers that make a route impossible to write unsafely.
 *
 * The three gates that used to be copy-pasted into every handler — method
 * check, loopback check, and the try/catch that turns a throw into a JSON 500 —
 * live in {@link defineRoute} and nowhere else. `dsh-connect-craft` learned this
 * the hard way: sixteen hand-written copies of `requireLoopback` meant a
 * forgotten one was a real DNS-rebinding surface with no compile error. Here a
 * handler physically cannot skip a gate because it never sees the raw
 * `ServerResponse` until the gates have passed.
 *
 * The `webServer` service is treated as optional. It is reached through
 * `ctx.inject(['webServer', 'connection'], …)` in `index.ts`, not through the plugin's own
 * `inject` list: the desktop profile may not host a web server at all, and a
 * hard dependency there would take the eleven Cocos tools down with the panel.
 * `connection` 同样软依赖，但方向相反：宿主给不出 DSH 访问校验，就一条路由都不注册。
 *
 * **Adding an error code touches three places.** `WB_CODES` in `types.ts`, the
 * {@link STATUS_BY_CODE} table in this file, and the local `statusForCode()` in
 * whichever route module can produce that code (`routes-settings.ts` has one).
 * The table here is typed as `Record<WorkbenchCode, number>`, so a new member
 * without a status is a compile error rather than a silent 200 — that guard was
 * added after `settings.no-file` shipped answering 200 through this file and 409
 * through `routes-settings.ts`, depending on which mapping the caller used.
 *
 * @module dsh-cocos-workbench/workbench/routes
 */

import { readFileSync, statSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'

import type { Context } from '@deepseek-ai/cordis'

import { getActivity } from '../activity.js'
import { directorySize } from '../build/fs.js'
import { getBuildManager } from '../build/manager.js'
import type { BuildTask } from '../build/types.js'
import { describeInstallRoot } from '../env/install-root.js'
import { peekEnvironment, resolveEnvironment } from '../env/resolver.js'
import type { EnvironmentSnapshot } from '../env/types.js'
import type { Gate } from '../gating/gate.js'
import { getPreviewManager, isPlatformId, previewRootOf } from '../preview/manager.js'
import type { AgentSessionView } from '../preview/server.js'
import type { PreviewStatus } from '../preview/types.js'
import { resolveProjectPath } from '../tools/project.js'
import { workspaceKeyOfSession } from './project-selection.js'
import { registerAssetsRoutes } from './routes-assets.js'
import { registerDocsRoutes } from './routes-docs.js'
import { registerProjectRoutes, sidFromQuery } from './routes-project.js'
import { registerRunRoutes } from './routes-run.js'
import { registerSceneRoutes } from './routes-scene.js'
import { registerSettingsRoutes } from './routes-settings.js'
import { registerToolsRoutes, toolsViewFor } from './routes-tools.js'
import {
  WB_CODES,
  WORKBENCH_PLATFORMS,
  isPreviewable,
  type WorkbenchBuildOutputView,
  type WorkbenchBuildView,
  type WorkbenchCode,
  type WorkbenchResult,
  type WorkbenchSessionState,
  type WorkbenchState,
} from './types.js'

/** Every workbench route hangs off this prefix. */
export const ROUTE_PREFIX = '/plugins/dsh-cocos-workbench'

/** Body limit for the JSON routes; the settings payload is a few hundred bytes. */
const DEFAULT_BODY_LIMIT = 64 * 1024

/**
 * The `webServer` service, described structurally.
 *
 * Importing `@deepseek-ai/dsh-host-webserver` would make it a hard dependency of
 * the plugin, which is exactly what the soft injection exists to avoid — the
 * package is not installed in this workspace and a host without it must still
 * load the tools.
 */
export interface WebServerLike {
  register(route: {
    kind: 'exact' | 'prefix'
    path: string
    handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>
  }): () => void
}

/**
 * The `connection` service, described structurally for the same reason.
 *
 * `requestRejection` 是宿主的 DSH 访问校验：Host/Origin 栅栏挡 DNS 重绑定和跨站调用，
 * 浏览器凭据（登录 cookie）或 API 凭据区分「DSH 页面」和「别的页面」。宿主自己的
 * 路由也是先问它（`@deepseek-ai/dsh-host-open-in-app`）。
 */
export interface ConnectionLike {
  /** 宿主的拒绝状态码（401 未认证 / 403 不可信）；`undefined` 表示放行。 */
  requestRejection(req: IncomingMessage): number | undefined
}

/** The scoped context `ctx.inject(['webServer', 'connection'], …)` hands to the callback. */
export type WebServerContext = Context & { webServer: WebServerLike; connection: ConnectionLike }

/** One route's business half: given the request, produce a payload or throw. */
export interface RouteSpec<T> {
  method: 'GET' | 'POST'
  /** Path *below* {@link ROUTE_PREFIX}, e.g. `/state`. */
  path: string
  run: (req: IncomingMessage, res: ServerResponse) => WorkbenchResult<T> | Promise<WorkbenchResult<T>>
}

/** One route whose handler owns the whole response (binary bodies, redirects). */
export interface RawRouteSpec {
  method: 'GET' | 'POST'
  path: string
  run: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>
}

// ---------------------------------------------------------------------------
// The per-process session state the panel reads and writes.
// ---------------------------------------------------------------------------

/**
 * What the user picked in the panel this run — **per workspace**.
 *
 * 这份状态曾经是模块级的单个对象。那意味着「在 A 工作区选了 android」会让 B 工作区的
 * 面板也显示 android，和项目选择串成同一个问题。现在按工作区分开存，键是
 * `workspaceKey(session.header.cwd)`；解析不出工作区（没有 sid、会话已失效）时用
 * {@link PROCESS_SCOPE} 这一格，所以没有 sid 的老调用点行为不变。
 *
 * 仍然不落盘：这是「这一轮在面板里选了什么」，重启后回到默认值才是对的。
 */
const DEFAULT_SESSION_STATE: WorkbenchSessionState = { platform: 'web-mobile', debug: false }

/** 解析不出工作区时的那格键。与真实工作区键不会撞：归一化后不会是空串。 */
const PROCESS_SCOPE = ''

/** 工作区 → 面板选择。 */
const sessionStateByWorkspace = new Map<string, WorkbenchSessionState>()

/**
 * 读面板选择。
 *
 * @param workspace — 归一化后的工作区键；不传则读进程那一格（老行为）。
 */
export function getSessionState(workspace?: string): WorkbenchSessionState {
  const source = sessionStateByWorkspace.get(workspace ?? PROCESS_SCOPE) ?? DEFAULT_SESSION_STATE
  return { platform: source.platform, debug: source.debug }
}

/**
 * Replace the session selection.
 *
 * Both fields are optional so a settings save can change the platform without
 * touching `debug`. An empty string is rejected rather than stored: a blank
 * platform would reach `cocos_build` as `-p ''`.
 *
 * @param workspace — 归一化后的工作区键；不传则写进程那一格（老行为）。
 */
export function setSessionState(patch: Partial<WorkbenchSessionState>, workspace?: string): WorkbenchSessionState {
  const key = workspace ?? PROCESS_SCOPE
  // 首次写入时以默认值为底，这样只改 platform 的保存不会把 debug 冲掉。
  const sessionState = sessionStateByWorkspace.get(key) ?? { ...DEFAULT_SESSION_STATE }
  sessionStateByWorkspace.set(key, sessionState)
  if (patch.platform !== undefined && patch.platform.trim() !== '') {
    const platform = patch.platform.trim()
    // 平台会被直接拼成 build/<platform>，并且每次 /state 都对那个目录做同步统计：
    // 带分隔符或以点开头的值不是平台，存进来之后轮询会反复占住宿主的事件循环。
    if (!isPlatformId(platform)) {
      throw new WorkbenchHttpError(
        WB_CODES.settingsInvalid,
        `"${platform}" is not a platform id (letters, digits, "-", "_" and "."), for example "web-mobile".`,
        { hint: 'Pick one of the platforms the panel offers.', status: 400 },
      )
    }
    sessionState.platform = platform
  }
  if (patch.debug !== undefined) sessionState.debug = patch.debug
  return { platform: sessionState.platform, debug: sessionState.debug }
}

// ---------------------------------------------------------------------------
// Response and request helpers.
// ---------------------------------------------------------------------------

/** Build a failed-envelope value. */
export function err(code: string, message: string, hint?: string): WorkbenchResult<never> {
  return hint === undefined ? { ok: false, code, message } : { ok: false, code, message, hint }
}

/**
 * Write one JSON body and end the response.
 *
 * `cache-control: no-store` is unconditional: every route here answers from live
 * process state, and a cached `/state` would show the previous build forever.
 */
export function json(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
  })
  res.end(payload)
}

/** The request method, uppercased; `GET` when the carrier did not set one. */
export function methodOf(req: IncomingMessage): string {
  return (req.method ?? 'GET').toUpperCase()
}

/** A handler-level failure carrying the wire code the envelope should use. */
export class WorkbenchHttpError extends Error {
  readonly code: string
  readonly hint: string | undefined
  readonly status: number | undefined

  constructor(code: string, message: string, options: { hint?: string; status?: number } = {}) {
    super(message)
    this.name = 'WorkbenchHttpError'
    this.code = code
    this.hint = options.hint
    this.status = options.status
  }
}

const LOOPBACK_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])

/**
 * True when the request provably came from this machine.
 *
 * Two checks, because the first one alone does not stop DNS rebinding: a page
 * served from `evil.example` can point a hostname at `127.0.0.1`, in which case
 * `remoteAddress` *is* loopback while the `Host` header still says
 * `evil.example`. Checking the header against the listener is what makes the
 * route loopback-*only* rather than merely loopback-*reachable*.
 */
function isLoopbackRequest(req: IncomingMessage): boolean {
  const remote = req.socket?.remoteAddress
  if (remote === undefined || !LOOPBACK_ADDRESSES.has(remote)) return false

  const host = req.headers.host
  if (host === undefined || host === '') return false
  const bare = host.startsWith('[')
    ? host.slice(1, host.indexOf(']'))
    : host.replace(/:\d+$/, '')
  if (bare === 'localhost') return true
  if (LOOPBACK_ADDRESSES.has(bare)) return true
  // The socket's own local address is loopback here, so a Host header naming it
  // is this listener being addressed directly.
  const local = req.socket?.localAddress
  return local !== undefined && bare === local
}

/**
 * Reject anything that is not a same-machine request.
 *
 * Writes the 403 itself and returns `false`, so a caller can `return` on it.
 */
export function requireLoopback(req: IncomingMessage, res: ServerResponse): boolean {
  if (isLoopbackRequest(req)) return true
  json(res, 403, err(WB_CODES.notLoopback, 'loopback only', 'Call this route from the DSH page on this machine.'))
  return false
}

/**
 * 先过宿主的 DSH 访问校验，再谈其他。
 *
 * {@link requireLoopback} 挡得住别的机器，挡不住同一台机器上浏览器里开着的任意
 * 网页——它们的请求同样来自回环地址。能区分「DSH 页面」和「别的页面」的只有宿主
 * 签发的凭据，所以每条路由都先问 `connection.requestRejection`，并且排在方法闸门
 * 之前：未授权的调用方连 405 都不该拿到。
 *
 * 应答与宿主自带路由一致——宿主给的状态码加空响应体，不带任何路由信息。
 *
 * Writes the rejection itself and returns `false`, so a caller can `return` on it.
 */
export function requireAdmitted(ctx: WebServerContext, req: IncomingMessage, res: ServerResponse): boolean {
  const rejection = ctx.connection.requestRejection(req)
  if (rejection === undefined) return true
  res.statusCode = rejection
  res.end()
  return false
}

/**
 * Read and parse a JSON request body.
 *
 * Rejects over {@link DEFAULT_BODY_LIMIT} bytes *while streaming*, not after
 * buffering the whole thing: a route that accepted a 500 MB body before
 * deciding it was too large has already lost.
 */
export async function readBody(req: IncomingMessage, limitBytes = DEFAULT_BODY_LIMIT): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0

  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string)
    size += buffer.length
    if (size > limitBytes) {
      throw new WorkbenchHttpError(
        WB_CODES.bodyTooLarge,
        `Request body exceeds ${limitBytes} bytes.`,
        { status: 413 },
      )
    }
    chunks.push(buffer)
  }

  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (text === '') return undefined
  try {
    return JSON.parse(text) as unknown
  } catch (error) {
    throw new WorkbenchHttpError(
      WB_CODES.bodyInvalid,
      error instanceof Error ? error.message : String(error),
      { hint: 'Send a JSON object as the request body.', status: 400 },
    )
  }
}

/**
 * The HTTP status every {@link WB_CODES} member answers when the throw did not
 * name one.
 *
 * Typed `Record<WorkbenchCode, number>`, so adding a member to `WB_CODES`
 * without deciding its status is a compile error here. That is the guard: the
 * previous `switch` had a `default: return 200`, and `settings.no-file` fell
 * through it for weeks while `routes-settings.ts`'s own copy answered 409 — the
 * same code meant two different things depending on which file sent it.
 *
 * Domain outcomes answer 200 on purpose. `run.build-failed` and
 * `run.build-timeout` describe a build the *request* successfully started, so
 * the request succeeded and the failure lives in the payload the client
 * branches on; turning them into 4xx/5xx would make `fetch` reject and cost the
 * client the parsed body. Only problems with the request itself get a 4xx, and
 * only a broken host gets a 5xx.
 *
 * Codes that are *not* `WB_CODES` members — `run.no-project`,
 * `preview.disposed`, `preview.unavailable`, `build.*`, the raw `env.*` codes —
 * still reach {@link statusFor} because route modules throw their own string
 * codes. Those deliberately keep the 200 default below: they are domain
 * outcomes owned by another module, and this table is the workbench's
 * vocabulary, not a registry of every string that can appear on the wire.
 */
const STATUS_BY_CODE: Record<WorkbenchCode, number> = {
  // Nothing to act on yet.
  [WB_CODES.noProject]: 409,
  [WB_CODES.settingsNoFile]: 409,
  [WB_CODES.previewNoBuild]: 409,
  [WB_CODES.previewNoIndex]: 409,
  // There is nothing to scan: the workspace root could not be resolved.
  [WB_CODES.projectsUnavailable]: 409,
  // 没有会话能解析出工作区，开关无处落笔。
  [WB_CODES.toolsNoWorkspace]: 409,
  // The request itself was malformed.
  [WB_CODES.bodyInvalid]: 400,
  [WB_CODES.settingsInvalid]: 400,
  [WB_CODES.assetsOutsideProject]: 400,
  [WB_CODES.assetsInvalidName]: 400,
  [WB_CODES.docsInvalidName]: 400,
  [WB_CODES.docsOutsideProject]: 400,
  [WB_CODES.projectInvalid]: 400,
  [WB_CODES.bodyTooLarge]: 413,
  [WB_CODES.assetsTooLarge]: 413,
  [WB_CODES.docsTooLarge]: 413,
  [WB_CODES.assetsNotFound]: 404,
  [WB_CODES.docsNotFound]: 404,
  // The project has no `game-design/` yet — "nothing to edit", like settings.
  [WB_CODES.docsNoDir]: 409,
  // The name is taken; the request was fine, the target was not free.
  [WB_CODES.docsExists]: 409,
  // 索引是别的文档派生出来的，写它会被下一次保存覆盖掉。
  [WB_CODES.docsIndexGenerated]: 409,
  [WB_CODES.methodNotAllowed]: 405,
  [WB_CODES.notLoopback]: 403,
  // The host could not do what was asked.
  [WB_CODES.assetsWriteFailed]: 500,
  [WB_CODES.internal]: 500,
  [WB_CODES.settingsWriteFailed]: 500,
  [WB_CODES.docsWriteFailed]: 500,
  // Domain outcomes: the request worked, the build did not.
  [WB_CODES.runBuildFailed]: 200,
  [WB_CODES.runBuildTimeout]: 200,
}

/**
 * Every {@link WB_CODES} member and the status it answers.
 *
 * Exported for `scripts/verify-workbench.mjs`, which asserts that the table is
 * total — a code that is missing from it would fall into the 200 default and
 * silently claim success, which is exactly the `settings.no-file` bug.
 */
export function statusTable(): Readonly<Record<WorkbenchCode, number>> {
  return STATUS_BY_CODE
}

/**
 * Map a failure code to the HTTP status the client will see.
 *
 * A code outside {@link STATUS_BY_CODE} keeps the 200 default (see the table's
 * comment for why those exist); a code *inside* it can never reach the default.
 */
function statusFor(code: string, override: number | undefined): number {
  if (override !== undefined) return override
  const known = (STATUS_BY_CODE as Record<string, number | undefined>)[code]
  return known ?? 200
}

/** Write a failed envelope with the status its code implies. */
function fail(res: ServerResponse, code: string, message: string, hint?: string, status?: number): void {
  json(res, statusFor(code, status), err(code, message, hint))
}

// ---------------------------------------------------------------------------
// Route registration.
// ---------------------------------------------------------------------------

/**
 * Register one JSON route behind the four shared gates.
 *
 * DSH 访问校验排在最前：未授权的调用方什么都拿不到，连 405 也不给。
 *
 * The order matters: the method check answers 405 before the loopback check, so
 * a wrong-method probe from another machine learns nothing about the route
 * table. Both run before the handler, and the handler's throw is caught here so
 * no route can answer with an empty 500.
 *
 * @returns the disposer removing the route.
 */
export function defineRoute<T>(ctx: WebServerContext, spec: RouteSpec<T>): () => void {
  return ctx.webServer.register({
    kind: 'exact',
    path: ROUTE_PREFIX + spec.path,
    handler: async (req, res) => {
      if (!requireAdmitted(ctx, req, res)) return
      if (methodOf(req) !== spec.method) {
        json(res, 405, err(WB_CODES.methodNotAllowed, `Method ${methodOf(req)} is not allowed on ${spec.path}.`,
          `Use ${spec.method} ${ROUTE_PREFIX}${spec.path}.`))
        return
      }
      if (!requireLoopback(req, res)) return

      let result: WorkbenchResult<T>
      try {
        result = await spec.run(req, res)
      } catch (error) {
        if (error instanceof WorkbenchHttpError) {
          fail(res, error.code, error.message, error.hint, error.status)
          return
        }
        // The message is passed through verbatim: rewriting a Node errno string
        // into "something went wrong" costs the user the one detail that names
        // the fix.
        fail(res, WB_CODES.internal, error instanceof Error ? error.message : String(error))
        return
      }

      if (result.ok) {
        json(res, 200, result)
      } else {
        fail(res, result.code, result.message, result.hint)
      }
    },
  })
}

/**
 * Register one route whose handler owns the response bytes.
 *
 * Only the binary/large-body routes need this (asset thumbnails); everything
 * else goes through {@link defineRoute} so it inherits the envelope. The gates
 * still run, which is the point.
 *
 * @returns the disposer removing the route.
 */
export function defineRawRoute(ctx: WebServerContext, spec: RawRouteSpec): () => void {
  return ctx.webServer.register({
    kind: 'exact',
    path: ROUTE_PREFIX + spec.path,
    handler: async (req, res) => {
      if (!requireAdmitted(ctx, req, res)) return
      if (methodOf(req) !== spec.method) {
        json(res, 405, err(WB_CODES.methodNotAllowed, `Method ${methodOf(req)} is not allowed on ${spec.path}.`,
          `Use ${spec.method} ${ROUTE_PREFIX}${spec.path}.`))
        return
      }
      if (!requireLoopback(req, res)) return
      try {
        await spec.run(req, res)
      } catch (error) {
        if (res.headersSent) {
          res.destroy()
          return
        }
        if (error instanceof WorkbenchHttpError) {
          fail(res, error.code, error.message, error.hint, error.status)
          return
        }
        fail(res, WB_CODES.internal, error instanceof Error ? error.message : String(error))
      }
    },
  })
}

// ---------------------------------------------------------------------------
// Projection helpers used by /state (and reused by the run/settings routes).
// ---------------------------------------------------------------------------

/**
 * 记住的项目路径背后还有目录吗；没有就当作「未选择项目」。
 *
 * `/state` 是面板判断「有没有项目」的唯一来源，而它读的是一段内存里记着的路径。
 * 用户把项目文件夹删掉之后，这段路径仍然指向一个不存在的目录，面板于是停在项目界面：
 * 运行和构建对着空目录跑，切项目又只能切回同一个坏值，「创建项目」入口也不会出现。
 *
 * 存在性只在这里判断，不改 `resolveProjectPath`：那个函数把显式传入的路径原样交给
 * 具体操作，好让 `cocos_build` 报出 "Project directory does not exist" 这种准确错误
 * （`verify-build.mjs` 钉住了这个行为）。工作台问的是另一个问题——「这个项目现在还能
 * 操作吗」——路径不在了，答案就是没有项目。
 */
function projectOnDisk(projectPath: string | null): string | null {
  if (projectPath === null) return null
  try {
    return statSync(projectPath).isDirectory() ? projectPath : null
  } catch {
    // 目录被删掉、改名，或所在的盘已经拔掉：三种情况对面板都是「没有项目」。
    return null
  }
}

/** `name` from `<project>/package.json`, or null when it cannot be read. */
export function readProjectName(projectPath: string | null): string | null {
  if (projectPath === null) return null
  try {
    const raw = JSON.parse(readFileSync(join(projectPath, 'package.json'), 'utf8')) as unknown
    if (raw !== null && typeof raw === 'object') {
      const name = (raw as { name?: unknown }).name
      if (typeof name === 'string' && name.trim() !== '') return name
    }
  } catch {
    // A project without a readable package.json still has a path worth showing.
  }
  return null
}

/** Project one build task onto the wire shape. */
export function toBuildView(task: BuildTask): WorkbenchBuildView {
  return {
    taskId: task.taskId,
    platform: task.platform,
    phase: task.phase,
    startedAt: task.startedAt,
    finishedAt: task.finishedAt ?? null,
    durationMs: task.durationMs ?? null,
    sizeBytes: task.sizeBytes ?? null,
    exitCode: task.exitCode ?? null,
    errorLine: task.errorLine ?? null,
    logPath: task.logPath ?? null,
  }
}

/** The task the panel should show: in-flight for this project, else the newest. */
export function latestBuildFor(projectPath: string | null): BuildTask | null {
  const manager = getBuildManager()
  if (manager === undefined) return null
  const matches = (task: BuildTask): boolean =>
    projectPath === null || samePath(task.projectPath, projectPath)

  const running = manager.running().filter(matches).at(-1)
  if (running !== undefined) return running
  return manager.settled().find(matches) ?? null
}

/** Path comparison that tolerates separators and a trailing slash. */
function samePath(a: string, b: string): boolean {
  const norm = (value: string): string =>
    value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  return norm(a) === norm(b)
}

/** Project one preview server onto the wire shape. */
export function toPreviewView(status: PreviewStatus): {
  url: string | null
  port: number | null
  state: string
} {
  return {
    url: status.url === '' ? null : status.url,
    port: status.port === 0 ? null : status.port,
    state: status.state,
  }
}

/** Size and servable-stamp of `<project>/build/<platform>`. */
export function readBuildOutput(
  projectPath: string | null,
  platform: string,
): WorkbenchBuildOutputView | null {
  if (projectPath === null) return null
  const dir = previewRootOf(projectPath, platform)
  let dirStat
  try {
    dirStat = statSync(dir)
  } catch {
    return null
  }
  if (!dirStat.isDirectory()) return null

  // The stamp is index.html's time when it exists: that is the file whose age
  // decides whether the served page is stale, and the directory's own mtime
  // changes when an unrelated sibling is written.
  let mtimeMs = dirStat.mtimeMs
  try {
    mtimeMs = statSync(join(dir, 'index.html')).mtimeMs
  } catch {
    // No index.html yet — the directory stamp is the best available answer.
  }

  return { dir, sizeBytes: directorySize(dir).bytes, mtimeMs }
}

/**
 * The environment snapshot for the status card.
 *
 * Reads the resolver's cache first (0 ms, and already populated whenever
 * `cocos_doctor` ran this session). Only a cold panel pays for a probe, and that
 * probe populates the same cache every other route reads, so it is paid once.
 * A probe failure is never fatal here: the card shows nulls instead of the panel
 * failing to render.
 */
async function environmentFor(): Promise<EnvironmentSnapshot | null> {
  const cached = peekEnvironment()
  if (cached !== undefined) return cached
  try {
    return await resolveEnvironment({ timeoutMs: 10_000 })
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// GET /state
// ---------------------------------------------------------------------------

/**
 * Build the whole status payload in one pass.
 *
 * Exported for `routes-project.ts` and `routes-tools.ts`: after `POST /project`
 * moves the active project, or `POST /tools` flips the switch, each answers with
 * this exact payload, so the client gets the new state in the same round trip
 * instead of a write followed by a `GET /state`. Sharing one builder is what
 * keeps the answers from drifting.
 *
 * @param gate - 工具开关的句柄，`tools` 那一位由它算。
 * @param sid - 会话 id。带了才解析得出工作区；没带时 `tools` 为 `null`。
 */
export async function statePayload(ctx: WebServerContext, gate: Gate, sid?: string): Promise<WorkbenchState> {
  // 工作区键是这个 payload 的分水岭：解析得出来，项目、平台、调试开关、工具开关全都按
  // 它取；解析不出来（没有 sid、会话已失效）才退回进程级默认值。以前这里固定写
  // `resolveProjectPath(undefined)`，于是每个会话都看到同一个项目——A 工作区打开的项目
  // 在 B 工作区显示成「当前项目」，B 连新建项目页都进不去。
  const workspace = workspaceKeyOfSession(ctx, sid)
  const project = projectOnDisk(resolveProjectPath(undefined, workspace) ?? null)
  const session = getSessionState(workspace)
  const snapshot = await environmentFor()
  // `describeInstallRoot`, never `resolveInstallRoot`: this runs on every poll of
  // a rendered panel, and the resolving form searches every drive's install root
  // when the preferred one is absent. The describing form only picks the drive —
  // one stat of the preferred drive root, and the roots of the other drives in
  // order when that root is missing — then one stat of the path itself. What it
  // publishes is where to install, which is the question the guide asks.
  const installRoot = describeInstallRoot()

  const previewManager = getPreviewManager()
  const preview: PreviewStatus | null = project === null || previewManager === undefined
    ? null
    : previewManager.get(project, session.platform) ?? null
  // agent 会话跟着这个项目、这个平台的预览服务器走，并按会话隔离：
  // 同一个项目的两个会话共用一个 server，只按项目查会把别人的试玩锁到这一屏。
  const playtest: AgentSessionView | null = project === null || previewManager === undefined
    ? null
    : previewManager.serverFor(project, session.platform)?.agentSession(sid) ?? null

  const lastBuild = latestBuildFor(project)

  return {
    project,
    projectName: readProjectName(project),
    platform: session.platform,
    debug: session.debug,
    platforms: WORKBENCH_PLATFORMS,
    previewable: isPreviewable(session.platform),
    installRoot,
    engine: {
      version: snapshot?.engine.version ?? null,
      path: snapshot?.engine.path ?? null,
    },
    cli: {
      version: snapshot?.cli?.version ?? null,
      path: snapshot?.cli?.root ?? null,
    },
    lastBuild: lastBuild === null ? null : toBuildView(lastBuild),
    preview: preview === null ? null : toPreviewView(preview),
    playtest,
    buildOutput: readBuildOutput(project, session.platform),
    tools: toolsViewFor(ctx, gate, sid),
    workspaceRunning: workspaceRunningFor(sid),
  }
}

/**
 * 会话 `sid` 所属的工作区里，此刻有没有会话在跑。
 *
 * 面板的占位机身靠它决定描边转不转。判据是**会话**，不是游戏：游戏没启动、
 * 会话正在答话，光圈照样转——这正是它存在的意义，用户想知道「这个工作区还
 * 在干活吗」。
 *
 * 没带 `sid` 时返回 `null`：没有会话就没有工作区可解析，返回 `false` 会被读成
 * 「查过了，没在跑」，那是另一种断言。`getActivity()` 在插件装好之前也是
 * `undefined`，同样按「不知道」处理。
 */
function workspaceRunningFor(sid: string | undefined): boolean | null {
  if (sid === undefined || sid === '') return null
  const activity = getActivity()
  if (activity === undefined) return null
  const key = activity.workspaceOfSession(sid)
  // 会话不在 tracker 里（刚起、还没上报过状态）也算「不知道」，不猜成不转。
  if (key === undefined) return null
  return activity.isRunning(key)
}

/** `GET /state` — everything the status card and the panel chrome need. */
function registerStateRoutes(ctx: WebServerContext, gate: Gate): () => void {
  return defineRoute<WorkbenchState>(ctx, {
    method: 'GET',
    path: '/state',
    run: (req) => statePayload(ctx, gate, sidFromQuery(req)).then(data => ({ ok: true as const, data })),
  })
}

// ---------------------------------------------------------------------------
// The install entry point.
// ---------------------------------------------------------------------------

/**
 * Register every workbench route on a host that provides `webServer`.
 *
 * Called from inside `ctx.inject(['webServer', 'connection'], …)`, so a host
 * without a web server never reaches this function and the eleven tools stay
 * available. 宿主没有 `connection`（给不出 DSH 访问校验）时同样到不了这里：
 * 宁可没有面板，也不留一条不校验的路由。
 *
 * **Registration is per-group and non-fatal.** `webServer.register` throws on a
 * duplicate `(kind, path)` — that is a composition-level contract in the host,
 * and a collision is a misconfiguration of exactly one group. If the groups were
 * built as an array literal of results, one throw would take the rest down with
 * it: the later `register*Routes` calls would never run, the disposers already
 * collected would be lost with the half-built array, and `ctx.effect` would
 * never register, so there would be no teardown hook either. That is not
 * hypothetical — it happened while `routes-settings.ts` briefly registered two
 * routes on one path, and the visible symptom was `/assets` answering 404 with
 * no error anywhere. The wrapper in `index.ts` cannot help: its `try/catch`
 * wraps the synchronous `ctx.inject(...)` call, while this function runs later,
 * inside the inject callback, long after that frame has returned.
 *
 * So: one thunk per group, one `try/catch` per group, the disposer collected
 * only on success, and the effect registered unconditionally afterwards.
 *
 * @param ctx — the scoped context that carries `webServer` and `connection`.
 * @param gate — `apply()` 里建好的工具开关；`/state` 读它，`POST /tools` 写它。
 */
export function installWorkbenchRoutes(ctx: WebServerContext, gate: Gate): void {
  const logger = ctx.logger('dsh-cocos-workbench')

  /**
   * The groups in registration order, as thunks.
   *
   * The name is what the warning names: "route group \"run\" failed" is
   * actionable, "a route failed" is not.
   */
  const groups: ReadonlyArray<readonly [name: string, register: (ctx: WebServerContext, gate: Gate) => () => void]> = [
    ['state', registerStateRoutes],
    ['project', registerProjectRoutes],
    ['run', registerRunRoutes],
    ['settings', registerSettingsRoutes],
    ['assets', registerAssetsRoutes],
    ['docs', registerDocsRoutes],
    ['scene', registerSceneRoutes],
    ['tools', registerToolsRoutes],
  ]

  const disposers: Array<() => void> = []
  for (const [name, register] of groups) {
    try {
      disposers.push(register(ctx, gate))
    } catch (error) {
      // The host's message is passed through verbatim: it names the colliding
      // path, which is the one detail that identifies the fix.
      logger.warn('workbench route group "%s" failed to register; the remaining groups still register: %s',
        name, error instanceof Error ? error.message : String(error))
    }
  }

  // Unconditional, and after the loop rather than around it: with every group
  // failed this is a legal no-op effect, and it means the teardown hook never
  // depends on a group having succeeded.
  ctx.effect(() => () => {
    for (const dispose of disposers) {
      try {
        dispose()
      } catch {
        // A route whose owner already unregistered itself must not stop the rest.
      }
    }
  }, 'dsh-cocos-workbench.workbench')
}
