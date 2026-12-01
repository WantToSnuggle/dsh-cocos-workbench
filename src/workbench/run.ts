/**
 * The Run button's orchestration: is the build fresh, build if not, then serve.
 *
 * The whole design is a *two-phase* answer, and the reason is the clock: a
 * `web-mobile` build measures 11–35 s here and up to 2m41s on a cold cache, far
 * past any request budget a browser page should hold open. So `POST /run` never
 * waits for a build. It either says "I started one, here is its taskId" or "the
 * output is already fresh, here is a URL". The client polls
 * `GET /build/status` and calls `/run` again when the build settles; the second
 * call finds a fresh `index.html` and answers with the URL in milliseconds.
 *
 * Freshness is deliberately coarse (design §8.3): no dependency graph, just
 * "is any file under `assets/` newer than `build/<platform>/index.html`". A
 * false "needs build" costs one build; a false "fresh" shows the user a stale
 * frame, so the comparison is biased towards rebuilding.
 *
 * @module dsh-cocos-workbench/workbench/run
 */

import { open, readdir, stat } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'

import { DEFAULT_BUILD_TIMEOUT_MS, getBuildManager, requireBuildManager } from '../build/manager.js'
import type { BuildTask } from '../build/types.js'
import { isPlatformId, requirePreviewManager } from '../preview/manager.js'
import { resolveProjectPath } from '../tools/project.js'
import { getSessionState } from './routes.js'
import { WB_CODES } from './types.js'

/** Used when neither the request nor the panel picked a platform. */
export const DEFAULT_RUN_PLATFORM = 'web-mobile'

/**
 * The `no-project` code as the frozen route contract names it.
 *
 * `WB_CODES.noProject` is `'no-project'`, but design §8.3 step 1 and the route
 * contract both spell this one `run.no-project`. The `run.` prefix is how the
 * *server* groups the orchestration domain apart from the request domain (see
 * `statusFor` in `routes.ts`: `run.*` answers 200, request errors answer 4xx).
 * The client does not parse the prefix — it reads `body.ok` / `body.code` /
 * `body.message` and nothing else. Keeping the literal here, next to the only
 * throw that uses it, makes the divergence from the shared table visible.
 */
export const RUN_NO_PROJECT = 'run.no-project'

/**
 * Reported when a build for this project has already spent its time budget.
 *
 * `/run` never waits, so this only fires in the window between the manager's
 * deadline and the task settling. It exists because the alternative answer —
 * `{ phase: 'building' }` forever — is exactly the "the spinner never stops"
 * failure in design §9.
 */
export const RUN_BUILD_TIMEOUT = 'run.build-timeout'

/**
 * Directories the freshness walk refuses to descend into.
 *
 * `assets/` cannot normally contain any of these, but a project that once
 * extracted an engine or a node_modules inside its assets tree would otherwise
 * turn one click into a multi-second directory crawl.
 */
const SKIP_DIRECTORIES = new Set(['node_modules', '.git', 'library', 'temp', 'build'])

/**
 * Raised when the run cannot start at all; `code` is the wire code.
 *
 * A local class rather than `WorkbenchHttpError` because `routes.ts` imports
 * this module: reusing that class would make the cycle load-order sensitive
 * instead of merely live-binding sensitive.
 */
export class RunRejectedError extends Error {
  readonly code: string
  readonly hint: string | undefined

  constructor(code: string, message: string, hint?: string) {
    super(message)
    this.name = 'RunRejectedError'
    this.code = code
    this.hint = hint
  }
}

/** What the caller asked the Run button to do. */
export interface RunRequest {
  /** Project override; falls back to the session default, then the config. */
  project?: string
  /** Platform override; falls back to the panel's selection. */
  platform?: string
  /** Rebuild even when the output looks fresh. */
  force?: boolean
}

/**
 * The three answers `POST /run` can give.
 *
 * `building` is not an error and not a result: it is a promise that the client
 * should poll. `failed` exists so a build that already failed for this exact
 * content does not get restarted on every click — see {@link runProject}.
 */
export type RunView =
  | { readonly phase: 'building'; readonly taskId: string; readonly platform: string }
  | {
    readonly phase: 'ready'
    readonly url: string
    readonly port: number
    readonly platform: string
    readonly rebuilt: boolean
  }
  | {
    readonly phase: 'failed'
    readonly taskId: string
    readonly exitCode: number | null
    readonly errorLine: string | null
    readonly logPath: string | null
  }

/** Why the freshness check reached its answer; surfaced in logs, not on the wire. */
export interface FreshnessVerdict {
  readonly needsBuild: boolean
  /** Human-readable justification, e.g. "no build output" or "assets newer". */
  readonly reason: string
  /** Mtime of `build/<platform>/index.html`, or null when it does not exist. */
  readonly indexMtimeMs: number | null
  /** Newest file mtime under `assets/`; 0 when the tree is empty or missing. */
  readonly assetsMtimeMs: number
}

/** Path comparison that tolerates separators and a trailing slash. */
function samePath(a: string, b: string): boolean {
  const norm = (value: string): string => value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  return norm(a) === norm(b)
}

/**
 * True when `candidate` resolves to a path at or below `root`.
 *
 * Same rule as `src/preview/server.ts`: both sides are normalised first, then a
 * separator-bounded prefix is compared so `/a/bc` is not inside `/a/b`.
 */
export function isInside(root: string, candidate: string): boolean {
  const base = resolve(root)
  const target = resolve(candidate)
  if (target === base) return true
  const prefix = base.endsWith(sep) ? base : base + sep
  return target.startsWith(prefix)
}

/**
 * Newest mtime of any *file* under `dir`, recursively; 0 when nothing is found.
 *
 * Directories do not count: a directory's mtime moves when a child is created,
 * which would make the tree look newer than the output for reasons the user did
 * not cause. Symlinks are skipped rather than followed, so a link back into the
 * project cannot make the walk infinite.
 */
export async function newestMtime(dir: string): Promise<number> {
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return 0
  }

  const stamps = await Promise.all(entries.map(async (entry): Promise<number> => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (SKIP_DIRECTORIES.has(entry.name)) return 0
      return newestMtime(path)
    }
    if (!entry.isFile()) return 0
    try {
      const info = await stat(path)
      return info.mtimeMs
    } catch {
      // A file that vanished mid-walk is simply not evidence of a change.
      return 0
    }
  }))

  let newest = 0
  for (const stamp of stamps) if (stamp > newest) newest = stamp
  return newest
}

/** Mtime of one file, or null when it is missing or not a file. */
async function fileMtime(path: string): Promise<number | null> {
  try {
    const info = await stat(path)
    return info.isFile() ? info.mtimeMs : null
  } catch {
    return null
  }
}

/**
 * Decide whether `build/<platform>` still reflects `assets/`.
 *
 * Strictly greater on the asset side: a build writes `index.html` after reading
 * the assets, so an equal stamp means "built from this content".
 */
export async function checkFreshness(projectPath: string, platform: string): Promise<FreshnessVerdict> {
  const indexMtimeMs = await fileMtime(join(projectPath, 'build', platform, 'index.html'))
  const assetsMtimeMs = await newestMtime(join(projectPath, 'assets'))
  if (indexMtimeMs === null) {
    // `assetsMtimeMs` 照常算出来：没有产物时 anti-loop 规则要靠它判断「失败之后资源
    // 改过没有」。以前这里直接给 0，上一次失败的 finishedAt 恒大于它，新项目首建
    // 失败后无论怎么改资源，点「运行」都只回那次旧失败，永远不会重建。
    return {
      needsBuild: true,
      reason: `no build output at build/${platform}/index.html`,
      indexMtimeMs: null,
      assetsMtimeMs,
    }
  }
  if (assetsMtimeMs > indexMtimeMs) {
    return {
      needsBuild: true,
      reason: 'assets are newer than the build output',
      indexMtimeMs,
      assetsMtimeMs,
    }
  }

  return {
    needsBuild: false,
    reason: 'the build output is at least as new as every asset',
    indexMtimeMs,
    assetsMtimeMs,
  }
}

/** Resolve the project for a workbench request, or reject with `run.no-project`. */
export function resolveRunProject(requested: string | undefined): string {
  const projectPath = resolveProjectPath(requested)
  if (projectPath === undefined) {
    throw new RunRejectedError(
      RUN_NO_PROJECT,
      'No Cocos project is selected, so there is nothing to build or serve.',
      'Create a project first (cocos_create), or pass `project` with an absolute path.',
    )
  }
  return projectPath
}

/** Platform for a workbench request: argument, then the panel, then the default. */
export function resolveRunPlatform(requested: string | undefined): string {
  const candidate = requested ?? getSessionState().platform
  const trimmed = candidate.trim()
  const platform = trimmed === '' ? DEFAULT_RUN_PLATFORM : trimmed
  // 平台会被直接拼成 build/<platform>（产物目录、构建日志名都用它）：带分隔符或以点
  // 开头的值不是平台，而是一条通往项目之外的路径。
  if (!isPlatformId(platform)) {
    throw new RunRejectedError(
      WB_CODES.settingsInvalid,
      `"${platform}" is not a platform id. A platform names one directory under build/ `
      + '(letters, digits, "-", "_" and "."), for example "web-mobile".',
    )
  }
  return platform
}

/**
 * The newest settled failure for this exact `(project, platform)` pair.
 *
 * Scoped by platform on purpose: a failed `android` build must not stop the user
 * from running `web-mobile`.
 */
function latestFailure(projectPath: string, platform: string): BuildTask | undefined {
  const manager = getBuildManager()
  if (manager === undefined) return undefined
  return manager.settled().find(task =>
    task.phase === 'failed'
    && samePath(task.projectPath, projectPath)
    && task.platform === platform,
  )
}

/**
 * Run the project: reuse a fresh build, else start one and say so.
 *
 * The `failed` branch is the anti-loop rule. When the newest settled build for
 * this content already failed and the user changed nothing, starting another
 * build would reproduce the same failure after another full build cycle — so the
 * failure is returned as-is and the client can show the error line and log. Any
 * asset edit (which makes `assets/` newer than the failure) or `force: true`
 * clears the block and rebuilds.
 *
 * @throws {RunRejectedError} `no-project` when nothing is selected.
 * @throws {PreviewRejectedError} `preview.no-build` / `preview.no-index` when a
 *   fresh build exists but is not servable.
 */
export async function runProject(request: RunRequest = {}): Promise<RunView> {
  const projectPath = resolveRunProject(request.project)
  const platform = resolveRunPlatform(request.platform)
  const force = request.force === true

  const freshness = await checkFreshness(projectPath, platform)
  if (!freshness.needsBuild && !force) {
    const preview = await requirePreviewManager().start({ projectPath, platform })
    return { phase: 'ready', url: preview.url, port: preview.port, platform, rebuilt: false }
  }

  const manager = requireBuildManager()

  // A build already in flight for this project wins: starting a second one is
  // rejected by the manager anyway, and its platform is the one actually
  // building, which is what the client should report.
  const active = manager.activeFor(projectPath)
  if (active !== undefined) {
    const budget = DEFAULT_BUILD_TIMEOUT_MS
    if (Date.now() - active.startedAt > budget) {
      // The manager aborts at its own deadline, but the abort takes a moment to
      // unwind. Answering "building" in that window is the spinner that never
      // stops (design §9), so name the budget instead.
      throw new RunRejectedError(
        RUN_BUILD_TIMEOUT,
        `The build ${active.taskId} has been running for ${Math.round((Date.now() - active.startedAt) / 1000)}s, `
        + `past its ${Math.round(budget / 60_000)}-minute budget.`,
        `Read its log with /build/log?taskId=${active.taskId}, then retry.`,
      )
    }
    return { phase: 'building', taskId: active.taskId, platform: active.platform }
  }

  if (!force) {
    const failure = latestFailure(projectPath, platform)
    if (failure !== undefined && (failure.finishedAt ?? 0) > freshness.assetsMtimeMs) {
      return {
        phase: 'failed',
        taskId: failure.taskId,
        exitCode: failure.exitCode ?? null,
        errorLine: failure.errorLine ?? failure.reason ?? null,
        logPath: failure.logPath ?? null,
      }
    }
  }

  const session = getSessionState()
  const task = manager.start({
    projectPath,
    platform,
    options: { debug: session.debug },
  })
  return { phase: 'building', taskId: task.taskId, platform: task.platform }
}

// ---------------------------------------------------------------------------
// Build log reading (used by GET /build/log).
// ---------------------------------------------------------------------------

/** Bytes read from the end of a log; builder logs are ~50 KB, so this is whole-file. */
const LOG_WINDOW_BYTES = 256 * 1024

/** Default and maximum `tail` line counts. */
export const DEFAULT_LOG_TAIL = 50
export const MAX_LOG_TAIL = 500

/** Clamp a caller-supplied `tail` into the allowed range. */
export function clampTail(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw)) return DEFAULT_LOG_TAIL
  const rounded = Math.trunc(raw)
  if (rounded < 1) return 1
  return rounded > MAX_LOG_TAIL ? MAX_LOG_TAIL : rounded
}

/** One log tail: the lines asked for, plus how many the window held. */
export interface LogTail {
  readonly lines: string[]
  readonly total: number
}

/**
 * Read the last `tail` lines of a log without loading the whole file.
 *
 * The file is opened, sized, and only its last {@link LOG_WINDOW_BYTES} bytes are
 * read. A window that starts mid-line drops that first fragment, so no returned
 * line is ever a half sentence. `total` is the line count of the window — equal
 * to the file's line count whenever the file fits, which builder logs do.
 *
 * A missing or unreadable file answers an empty tail rather than throwing: the
 * common case is "the build failed before it created a log", and that is not an
 * error the panel should render as a red banner.
 */
export async function readLogTail(logPath: string, tail: number): Promise<LogTail> {
  let handle
  try {
    handle = await open(logPath, 'r')
  } catch {
    return { lines: [], total: 0 }
  }

  try {
    const info = await handle.stat()
    const size = info.size
    if (size === 0) return { lines: [], total: 0 }

    const windowBytes = Math.min(size, LOG_WINDOW_BYTES)
    const buffer = Buffer.alloc(windowBytes)
    await handle.read(buffer, 0, windowBytes, size - windowBytes)

    const all = buffer.toString('utf8').split(/\r?\n/)
    // A trailing newline yields one empty element; it is not a log line.
    while (all.length > 0 && all[all.length - 1] === '') all.pop()
    // The window began inside a line: that fragment is not a complete line.
    if (size > windowBytes && all.length > 0) all.shift()

    return { lines: all.slice(-tail), total: all.length }
  } catch {
    return { lines: [], total: 0 }
  } finally {
    await handle.close().catch(() => {
      // Closing a handle we already read is not worth reporting.
    })
  }
}

/**
 * Verify a log path really lives inside the project before reading it.
 *
 * The path comes from a `BuildTask` the manager created, so this cannot fire in
 * practice; it exists so a future change that lets a caller name a log path
 * cannot turn `/build/log` into an arbitrary-file reader.
 */
export function assertLogInsideProject(projectPath: string, logPath: string): void {
  if (!isInside(projectPath, logPath)) {
    throw new RunRejectedError(
      WB_CODES.assetsOutsideProject,
      `The build log path ${logPath} is outside the project ${projectPath}.`,
      'This is a bug in dsh-cocos-workbench: report it with the task id.',
    )
  }
}
