/**
 * The Run button's six routes: orchestration, build control, and preview.
 *
 * Every handler here is a thin projection over `run.ts` or a manager: the
 * business rules (freshness, the anti-loop failure rule, log windows) live in
 * `run.ts` where they can be read without HTTP in the way, and the wire shape
 * comes from `routes.ts` so `/state` and `/build/status` can never disagree
 * about what a build task looks like.
 *
 * Two contract notes the client depends on:
 *
 * - `POST /run` is **non-blocking**. `{ phase: 'building' }` means "poll
 *   `/build/status?taskId=…`", not "retry later": the task already exists.
 * - `GET /build/status` and `GET /build/log` are the polling surface, so they
 *   never throw for an unknown id — they answer an empty, total shape instead.
 *   `POST /build/cancel` is the one write that may miss: a task that already
 *   settled answers `assets.not-found`, and the client treats that as done.
 *
 * @module dsh-cocos-workbench/workbench/routes-run
 */

import type { IncomingMessage } from 'node:http'

import { getBuildManager, requireBuildManager } from '../build/manager.js'
import type { BuildTask } from '../build/types.js'
import { getPreviewManager, PreviewRejectedError, requirePreviewManager } from '../preview/manager.js'
import { resolveProjectPath } from '../tools/project.js'
import { sidFromQuery } from './routes-project.js'
import { selectionOf, workspaceKeyOfSession } from './project-selection.js'
import {
  defineRoute,
  err,
  getSessionState,
  readBody,
  toBuildView,
  toPreviewView,
  type WebServerContext,
} from './routes.js'
// The three codes come from the leaf module rather than `./run.js`: `RUN_CODES` below reads
// them while this module evaluates, and `run.ts` imports `routes.ts`, which imports this file.
import { RUN_BUILD_TIMEOUT, RUN_NO_PROJECT, RunRejectedError } from './run-codes.js'
import {
  assertLogInsideProject,
  clampTail,
  readLogTail,
  resolveRunPlatform,
  runProject,
  type RunView,
} from './run.js'
import {
  WB_CODES,
  type WorkbenchBuildView,
  type WorkbenchPreviewView,
} from './types.js'

/** Longest list `/build/status` returns when no task id is given. */
const RECENT_TASKS = 10

/** Request target parsed into path + query. */
function parseUrl(req: IncomingMessage): URL {
  return new URL(req.url ?? '/', 'http://127.0.0.1')
}

/** Turn a thrown rejection into the envelope the route wrapper will send. */
function toFailure(error: unknown): { ok: false; code: string; message: string; hint?: string } {
  if (error instanceof RunRejectedError) {
    return error.hint === undefined
      ? { ok: false, code: error.code, message: error.message }
      : { ok: false, code: error.code, message: error.message, hint: error.hint }
  }
  if (error instanceof PreviewRejectedError) {
    // The manager's message already names the directory and the command that
    // creates it, so the hint only adds the one action it cannot know.
    return {
      ok: false,
      code: error.code,
      message: error.message,
      hint: 'Run the project first (/run or /build); the preview only serves an existing build.',
    }
  }
  throw error
}

/** Read a JSON body as an object, tolerating an empty body. */
async function bodyObject(req: IncomingMessage): Promise<Record<string, unknown>> {
  const raw = await readBody(req)
  if (raw === undefined || raw === null) return {}
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new RunRejectedError(
      WB_CODES.bodyInvalid,
      'The request body must be a JSON object.',
      'Send `{}` when you have no arguments.',
    )
  }
  return raw as Record<string, unknown>
}

/** One string field from a body, or `undefined` when absent/blank/not a string. */
function stringField(body: Record<string, unknown>, key: string): string | undefined {
  const value = body[key]
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

/** One boolean field from a body; only a real `true` enables it. */
function trueField(body: Record<string, unknown>, key: string): boolean {
  return body[key] === true
}

/** One object field from a body, or `undefined` when it is not a plain object. */
function objectField(body: Record<string, unknown>, key: string): Record<string, unknown> | undefined {
  const value = body[key]
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

// ---------------------------------------------------------------------------
// POST /run
// ---------------------------------------------------------------------------

/** `POST /run` — decide, start or serve; never waits for a build. */
function registerRun(ctx: WebServerContext): () => void {
  return defineRoute<RunView>(ctx, {
    method: 'POST',
    path: '/run',
    run: async (req) => {
      const body = await bodyObject(req)
      const project = stringField(body, 'project')
      const platform = stringField(body, 'platform')

      const workspace = workspaceKeyOfSession(ctx, sidFromQuery(req))

      try {
        const view = await runProject({
          ...(project === undefined ? {} : { project }),
          ...(platform === undefined ? {} : { platform }),
          ...(workspace === undefined ? {} : { workspace }),
          force: trueField(body, 'force'),
        })
        return { ok: true as const, data: view }
      } catch (error) {
        return toFailure(error)
      }
    },
  })
}

// ---------------------------------------------------------------------------
// POST /build
// ---------------------------------------------------------------------------

/** What `POST /build` answers: enough to poll, nothing more. */
interface BuildStartView {
  readonly taskId: string
  readonly phase: string
  readonly platform: string
}

/** `POST /build` — start a build unconditionally and hand back its id. */
function registerBuildStart(ctx: WebServerContext): () => void {
  return defineRoute<BuildStartView>(ctx, {
    method: 'POST',
    path: '/build',
    run: async (req) => {
      const body = await bodyObject(req)
      const requested = stringField(body, 'project')
      const workspace = workspaceKeyOfSession(ctx, sidFromQuery(req))
      const projectPath = resolveProjectPath(requested, workspace)
      if (projectPath === undefined) {
        return err(
          RUN_NO_PROJECT,
          'No Cocos project is selected, so there is nothing to build.',
          'Create a project first (cocos_create), or pass `project` with an absolute path.',
        )
      }

      try {
        // 平台解析放在 try 里：它拒绝的值是请求错误（settings.invalid → 400），落到外面会被当成 500。
        const platform = resolveRunPlatform(stringField(body, 'platform'), workspace)
        const options = objectField(body, 'options') ?? {}

        // The session's debug switch is merged under the caller's options so an
        // explicit `{ debug: false }` from the panel wins over the stored one.
        const task = requireBuildManager().start({
          projectPath,
          platform,
          options: { debug: getSessionState(workspace).debug, ...options },
        })
        return { ok: true as const, data: { taskId: task.taskId, phase: task.phase, platform: task.platform } }
      } catch (error) {
        return toFailure(error)
      }
    },
  })
}

// ---------------------------------------------------------------------------
// GET /build/status
// ---------------------------------------------------------------------------

/** Answers either one task or the recent list, never both. */
interface BuildStatusView {
  readonly task?: WorkbenchBuildView
  readonly tasks?: readonly WorkbenchBuildView[]
  readonly active?: readonly WorkbenchBuildView[]
}

/** Newest-first merge of running and settled tasks, deduplicated by id. */
function recentTasks(projectPath: string | undefined): BuildTask[] {
  const manager = getBuildManager()
  if (manager === undefined) return []

  const norm = (value: string): string => value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  const wanted = projectPath === undefined ? undefined : norm(projectPath)
  const matches = (task: BuildTask): boolean => wanted === undefined || norm(task.projectPath) === wanted

  const seen = new Set<string>()
  const merged: BuildTask[] = []
  for (const task of [...manager.running(), ...manager.settled()]) {
    if (!matches(task) || seen.has(task.taskId)) continue
    seen.add(task.taskId)
    merged.push(task)
  }
  // Running tasks are appended in start order and settled ones newest-first, so
  // a plain sort by start time is what makes the list readable.
  merged.sort((a, b) => b.startedAt - a.startedAt)
  return merged
}

/**
 * `GET /build/status` — the polling surface.
 *
 * An unknown `taskId` answers 404 with the `assets.not-found` code rather than a
 * fabricated task: the client passed an id the server never issued, and silently
 * reporting "still running" would hang the panel forever.
 */
function registerBuildStatus(ctx: WebServerContext): () => void {
  return defineRoute<BuildStatusView>(ctx, {
    method: 'GET',
    path: '/build/status',
    run: (req) => {
      const url = parseUrl(req)
      const requested = url.searchParams.get('taskId')?.trim() ?? ''
      const manager = getBuildManager()

      if (requested !== '') {
        const task = manager?.get(requested)
        if (task === undefined) {
          return err(
            WB_CODES.assetsNotFound,
            `No build task with id "${requested}" exists in this session.`,
            'Call /build/status without a taskId to list the recent tasks.',
          )
        }
        return { ok: true as const, data: { task: toBuildView(task) } }
      }

      const projectParam = url.searchParams.get('project')?.trim() ?? ''
      const workspace = workspaceKeyOfSession(ctx, sidFromQuery(req))
      const projectPath = projectParam === ''
        ? resolveProjectPath(undefined, workspace)
        : resolveProjectPath(projectParam, workspace)
      const tasks = recentTasks(projectPath)
      const active = tasks.filter(task => task.phase === 'running')

      return {
        ok: true as const,
        data: {
          tasks: tasks.slice(0, RECENT_TASKS).map(toBuildView),
          active: active.map(toBuildView),
        },
      }
    },
  })
}

// ---------------------------------------------------------------------------
// GET /build/log
// ---------------------------------------------------------------------------

/** One log tail as the wire sees it. */
interface BuildLogView {
  readonly logPath: string | null
  readonly lines: readonly string[]
  readonly total: number
}

/**
 * `GET /build/log` — the last `tail` lines of a task's builder log.
 *
 * A missing task, a task that never wrote a log, and an unreadable file all
 * answer the same total shape with `logPath: null`. That is deliberate: "there
 * is nothing to read" is the common case (a build that died before creating its
 * log) and it is not an error the panel should paint red.
 */
function registerBuildLog(ctx: WebServerContext): () => void {
  return defineRoute<BuildLogView>(ctx, {
    method: 'GET',
    path: '/build/log',
    run: async (req) => {
      const url = parseUrl(req)
      const requested = url.searchParams.get('taskId')?.trim() ?? ''
      const tail = clampTail(Number(url.searchParams.get('tail') ?? Number.NaN))

      const empty: BuildLogView = { logPath: null, lines: [], total: 0 }
      if (requested === '') return { ok: true as const, data: empty }

      const task = getBuildManager()?.get(requested)
      if (task?.logPath === undefined) return { ok: true as const, data: empty }

      try {
        assertLogInsideProject(task.projectPath, task.logPath)
      } catch (error) {
        return toFailure(error)
      }

      const read = await readLogTail(task.logPath, tail)
      return {
        ok: true as const,
        data: { logPath: task.logPath, lines: read.lines, total: read.total },
      }
    },
  })
}

// ---------------------------------------------------------------------------
// POST /preview and POST /preview/stop
// ---------------------------------------------------------------------------

/** `POST /preview` — serve an existing build output. */
function registerPreviewStart(ctx: WebServerContext): () => void {
  return defineRoute<WorkbenchPreviewView>(ctx, {
    method: 'POST',
    path: '/preview',
    run: async (req) => {
      const body = await bodyObject(req)
      const workspace = workspaceKeyOfSession(ctx, sidFromQuery(req))
      const projectPath = resolveProjectPath(stringField(body, 'project'), workspace)
      if (projectPath === undefined) {
        return err(
          RUN_NO_PROJECT,
          'No Cocos project is selected, so there is nothing to preview.',
          'Create a project first (cocos_create), or pass `project` with an absolute path.',
        )
      }

      // 平台解析放在 try 里：它拒绝的值是请求错误（settings.invalid → 400），落到外面会被当成 500。
      try {
        const platform = resolveRunPlatform(stringField(body, 'platform'), workspace)
        const status = await requirePreviewManager().start({ projectPath, platform })
        return { ok: true as const, data: toPreviewView(status) }
      } catch (error) {
        return toFailure(error)
      }
    },
  })
}

/** `POST /preview/stop` — close one server, or every server when unnamed. */
function registerPreviewStop(ctx: WebServerContext): () => void {
  return defineRoute<{ readonly stopped: number }>(ctx, {
    method: 'POST',
    path: '/preview/stop',
    run: async (req) => {
      const body = await bodyObject(req)
      const requested = stringField(body, 'project')
      const platform = stringField(body, 'platform')

      try {
        const manager = requirePreviewManager()
        const workspace = workspaceKeyOfSession(ctx, sidFromQuery(req))
        // 没写项目时只停**本工作区**记得的那个项目：Stop 按钮没有自己的项目，
        // 但把别的工作区的预览一起关掉，就是 B 工作区点了按钮、A 工作区的页面白了。
        let target = requested
        if (target === undefined && workspace !== undefined) {
          const own = selectionOf(workspace)
          if (own !== undefined && own !== null) target = own
        }
        // 三种情况必须分开，否则会误伤或误空：
        // - 拿不到工作区（旧壳、`curl`、无 `sessions` 服务）：退回旧的「全都停」，
        //   否则不带 sid 的调用方点了 Stop 什么都不会发生；
        // - 有工作区且有记录：只停那一个；
        // - 有工作区但没记录：停 0 个。这时「不知道停哪个」和「全都停」是两件事。
        if (target === undefined) {
          if (workspace !== undefined) return { ok: true as const, data: { stopped: 0 } }
          return { ok: true as const, data: { stopped: await manager.stop() } }
        }
        const projectPath = resolveProjectPath(target, workspace)
        if (projectPath === undefined) return { ok: true as const, data: { stopped: 0 } }
        const stopped = await manager.stop(projectPath, platform)
        return { ok: true as const, data: { stopped } }
      } catch (error) {
        return toFailure(error)
      }
    },
  })
}

// ---------------------------------------------------------------------------
// POST /build/cancel
// ---------------------------------------------------------------------------

/** What `POST /build/cancel` answers. */
interface BuildCancelView {
  readonly taskId: string
  readonly cancelled: boolean
}

/**
 * `POST /build/cancel` — abort one in-flight build.
 *
 * The manager aborts through the task's own controller, so the build settles as a
 * failure a moment later; the client does not wait for that and returns to idle
 * right away. An id that is not running answers `assets.not-found` — the same code
 * `/build/status` uses for an unknown task — rather than pretending to succeed.
 */
function registerBuildCancel(ctx: WebServerContext): () => void {
  return defineRoute<BuildCancelView>(ctx, {
    method: 'POST',
    path: '/build/cancel',
    run: async (req) => {
      const body = await bodyObject(req)
      const taskId = stringField(body, 'taskId')
      // 走 `err()` 而不是抛：路由包装只认 `WorkbenchHttpError` 的状态码，别的异常一律
      // 变成 500 internal——请求写错应该是 400。
      if (taskId === undefined) {
        return err(
          WB_CODES.bodyInvalid,
          'The request body must carry the taskId of the build to cancel.',
          'Send { taskId: "<id from /build>" }.',
        )
      }

      // 与 `/build/status` 一样防御性地读：管理器还没装上时也没有任务可取消，答 404。
      const cancelled = getBuildManager()?.cancel(taskId) === true
      if (!cancelled) {
        return err(
          WB_CODES.assetsNotFound,
          `No build task with id "${taskId}" is running in this session.`,
          'Call /build/status without a taskId to list the running tasks.',
        )
      }
      return { ok: true as const, data: { taskId, cancelled } }
    },
  })
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

/**
 * `POST /playtest/stop` — the user's way out of an agent playtest session.
 *
 * 试玩期间面板的操作都被锁住，这一条路由是唯一的出口：结束会话，壳随之解锁真人输入。
 *
 * 带 `sid` 时只结束那一屏的会话：同一个项目的两个会话共用一个预览服务器，面板上的
 * 「停止」不该把别人正在跑的试玩一起收掉。不带时按全局结束，保持旧行为。
 */
function registerPlaytestStop(ctx: WebServerContext): () => void {
  return defineRoute<{ readonly stopped: boolean }>(ctx, {
    method: 'POST',
    path: '/playtest/stop',
    run: async (req) => {
      const body = await bodyObject(req)
      // 会话 id 走查询参数，与 `/state` 同一套解析：面板本来就在用它。
      const sid = sidFromQuery(req)
      const workspace = workspaceKeyOfSession(ctx, sid)
      const projectPath = resolveProjectPath(stringField(body, 'project'), workspace)
      try {
        const platform = resolveRunPlatform(stringField(body, 'platform'), workspace)
        const server = projectPath === undefined ? undefined : getPreviewManager()?.serverFor(projectPath, platform)
        // 没有会话时也照实回答：按钮点早了不算错。
        return { ok: true as const, data: { stopped: server?.endAgentSession('user', sid) ?? false } }
      } catch (error) {
        return toFailure(error)
      }
    },
  })
}

/**
 * Register the run/build/preview routes.
 *
 * @param ctx — the scoped context carrying `webServer`.
 * @returns a disposer that removes every route registered here.
 */
export function registerRunRoutes(ctx: WebServerContext): () => void {
  const disposers = [
    registerRun(ctx),
    registerBuildStart(ctx),
    registerBuildStatus(ctx),
    registerBuildLog(ctx),
    registerBuildCancel(ctx),
    registerPreviewStart(ctx),
    registerPreviewStop(ctx),
    registerPlaytestStop(ctx),
  ]
  return () => {
    for (const dispose of disposers) {
      try {
        dispose()
      } catch {
        // A route whose owner already unregistered itself must not stop the rest.
      }
    }
  }
}

/**
 * The `run.*` codes this module can put on the wire.
 *
 * Exported so the verification script asserts the exact strings the client was
 * promised instead of re-typing them.
 */
export const RUN_CODES = {
  noProject: RUN_NO_PROJECT,
  buildTimeout: RUN_BUILD_TIMEOUT,
} as const
