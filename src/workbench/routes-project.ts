/**
 * `GET /projects` and `POST /project`: the project picker's two host halves.
 *
 * Both entries the user asked for — the top-bar "choose a folder…" button and
 * the session's candidate list — end at `POST /project`, so there is exactly one
 * place that decides whether a directory may become the active project. That
 * decision is {@link isCocosProjectDir}, shared with the scanner, which is why a
 * folder the list offers can never be refused by the button and vice versa.
 *
 * Three rules shape the rest of this file:
 *
 * - **Nothing here throws.** `GET /projects` runs while the panel is drawing; a
 *   500 there reads as "the picker is broken" even when the real answer is "this
 *   host has no working directory service". Every failure becomes an empty list
 *   with a `reason` and the same 200 the success path uses.
 * - **The workspace root is soft-read.** `sessions` and `workingDirectory` are
 *   host services this plugin does not depend on. Reading them through
 *   `ctx.get()` means a desktop profile without them still gets the picker (with
 *   the process default) instead of losing the whole route group.
 * - **The choice is session memory only.** `POST /project` writes the MCP
 *   service's default and the environment defaults; it never touches
 *   `cordis.patch.yml`. Restart the host and the configured project is back,
 *   which is what "this session only" has to mean.
 *
 * One code is deliberately never raised here: `projects.unavailable` (409). The
 * design's §8.1 and its error table disagree on the "no workspace root" case —
 * §8.1 says an empty list with a `reason`, the table says 409 — and this module
 * follows §8.1, because a 409 would leave the panel with nothing to draw and no
 * explanation, while the user's actual next step ("type the path") works either
 * way. The code stays in `WB_CODES`/`STATUS_BY_CODE` so a future hard failure
 * (a root that exists but cannot be enumerated at all) has a wire value already
 * agreed with the client; inventing a different one later would be the breaking
 * change the table's comment warns about.
 *
 * @module dsh-cocos-workbench/workbench/routes-project
 */

import { readdirSync, statSync } from 'node:fs'
import { dirname, normalize, resolve } from 'node:path'

import type { Gate } from '../gating/gate.js'
import { pickNativeFolder, type NativePickOutcome } from './native-picker.js'
import { stopUnusedPreviews } from './preview-lifecycle.js'
import { PROCESS_SCOPE, rememberSelection, workspaceKeyOfSession } from './project-selection.js'
import { scanWorkspaceProjects, isCocosProjectDir, type ProjectCandidate } from './project-scan.js'
import {
  defineRoute,
  readBody,
  statePayload,
  WorkbenchHttpError,
  type WebServerContext,
} from './routes.js'
import { WB_CODES, type WorkbenchState } from './types.js'

/**
 * The `sessions` service, as much of it as this route uses.
 *
 * Declared structurally rather than imported: `@deepseek-ai/dsh-session` is not
 * a dependency of this plugin, and importing it just for a type would make a
 * soft dependency hard at the bundler level.
 *
 * `get(id)` is the real lookup. An earlier version declared `scope(sid)` — a
 * method the host does not have — so every call threw and the `catch` below
 * swallowed it, which made `rootSource` answer `'default'` for every session on
 * a real host while the fakes (which offered the same invented method) passed.
 * The host's `SessionStore` exposes `get`, `list`, `create`, `fork`, `flush`,
 * `prepare`/`enter`/`announce` and no `scope` at all; `verify-project-picker.mjs`
 * group 4B now boots the genuine store and asserts both facts.
 */
export interface SessionsLike {
  get(id: string): unknown
  list(): unknown[]
}

/**
 * The `workingDirectory` service, as much of it as this route uses.
 *
 * `get(session)` answers the root the session was opened in — the host projects
 * it from `session.header.cwd`, with no filesystem I/O — and `defaultDirectory`
 * is the process-wide fallback for a host that has sessions but no root for this
 * one (and for a request with no `sid` at all).
 *
 * The declared return is `string | undefined` rather than the host's `string`:
 * this is a soft read of a service this plugin does not own, so a header with no
 * `cwd` must fall through to the reason branch instead of becoming a root.
 */
interface WorkingDirectoryLike {
  get(session: unknown): string | undefined
  readonly defaultDirectory: string | undefined
}

/** Where the list's root came from — the client shows this as provenance. */
type RootSource = 'session' | 'default' | 'none'

/** Case-insensitive, separator-normalised comparison for Windows paths. */
function samePath(a: string, b: string): boolean {
  return normalize(a).toLowerCase() === normalize(b).toLowerCase()
}

/** The `GET /projects` payload. */
export interface ProjectsPayload {
  /** Candidates, newest `package.json` first, root project pinned to slot 0. */
  readonly projects: ProjectCandidate[]
  /** The directory that was scanned, or `null` when there was none. */
  readonly root: string | null
  /** Which rule picked `root`. */
  readonly rootSource: RootSource
  /** True when the item cap or the time budget cut the walk short. */
  readonly truncated: boolean
  /** Why the list is empty or incomplete, in words the panel can show. */
  readonly reason?: string
}

/** Read a host service without requiring it, tolerating a throwing getter. */
export function softService<T>(ctx: WebServerContext, name: string): T | undefined {
  try {
    return ctx.get?.(name) as T | undefined
  } catch {
    // A service whose availability predicate throws is, for this route, absent.
    return undefined
  }
}

/** The `GET /project/browse` payload: one directory level for the folder picker. */
export interface BrowsePayload {
  /** The workspace root the picker starts from, or `null` when the host has none. */
  readonly root: string | null
  /** The directory being listed, or `null` when no starting point could be resolved. */
  readonly path: string | null
  /** The parent directory, or `null` at a filesystem root. */
  readonly parent: string | null
  /** Subdirectories, sorted by name; `isProject` marks a Cocos project folder. */
  readonly dirs: readonly { readonly name: string; readonly path: string; readonly isProject: boolean }[]
  /** Why there is nothing to list, in words the picker can show. */
  readonly reason?: string
}

/** Hidden entries and dependency trees are noise in a project picker. */
function isBrowsableDirName(name: string): boolean {
  return !name.startsWith('.') && name !== 'node_modules'
}

/** List the immediate subdirectories of `dir`, flagging the Cocos project folders. */
function listSubdirectories(dir: string): BrowsePayload['dirs'] {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch (error) {
    throw new WorkbenchHttpError(WB_CODES.projectInvalid,
      `Cannot read ${dir}: ${error instanceof Error ? error.message : String(error)}`,
      { hint: 'Check the folder permissions, or pick a different folder.', status: 400 })
  }
  const dirs: { name: string; path: string; isProject: boolean }[] = []
  for (const entry of entries) {
    let isDirectory = entry.isDirectory()
    if (!isDirectory && entry.isSymbolicLink()) {
      try {
        isDirectory = statSync(resolve(dir, entry.name)).isDirectory()
      } catch {
        isDirectory = false
      }
    }
    if (!isDirectory || !isBrowsableDirName(entry.name)) continue
    const full = resolve(dir, entry.name)
    dirs.push({ name: entry.name, path: full, isProject: isCocosProjectDir(full).ok })
  }
  dirs.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }))
  return dirs
}

/**
 * Resolve the directory to scan.
 *
 * The session's own working directory wins over the process default because the
 * user's question is "which projects are near *this* conversation", and a session
 * opened in another folder would otherwise list the wrong tree. Every step is
 * optional: any missing or throwing piece simply falls through to the next
 * source, ending at `none` with a reason.
 *
 * Falling back is not silent. When the caller asked for a specific session and
 * that session could not supply a root, the answer says so in `reason` while
 * still listing the default directory — otherwise the panel shows candidates
 * from a directory the user never mentioned with no hint that the session was
 * ignored, which is the failure mode this whole module exists to avoid.
 */
function resolveRoot(ctx: WebServerContext, sid: string | undefined): {
  root: string | null
  rootSource: RootSource
  reason?: string
} {
  const sessions = softService<SessionsLike>(ctx, 'sessions')
  const workingDirectory = softService<WorkingDirectoryLike>(ctx, 'workingDirectory')

  // Why the session branch did not answer, kept for the fallback's `reason`.
  let sessionMiss: string | undefined

  if (sid !== undefined) {
    if (sessions === undefined) {
      sessionMiss = 'this host exposes no session store'
    } else if (workingDirectory === undefined) {
      sessionMiss = 'this host exposes no working directory service'
    } else {
      try {
        const session = sessions.get(sid)
        if (session === undefined || session === null) {
          sessionMiss = `no live session has the id "${sid}"`
        } else {
          const root = workingDirectory.get(session)
          if (typeof root === 'string' && root.length > 0) return { root, rootSource: 'session' }
          sessionMiss = `session "${sid}" records no working directory`
        }
      } catch (error) {
        // A bad sid must not fail the list; fall through to the process default.
        sessionMiss = `the session lookup failed: ${error instanceof Error ? error.message : String(error)}`
      }
    }
  }

  if (workingDirectory !== undefined) {
    try {
      const fallback = workingDirectory.defaultDirectory
      if (typeof fallback === 'string' && fallback.length > 0) {
        return {
          root: fallback,
          rootSource: 'default',
          ...(sessionMiss === undefined
            ? {}
            : { reason: `Could not use the session working directory (${sessionMiss}), so these candidates come from the host default directory ${fallback}.` }),
        }
      }
    } catch {
      // Same reasoning as above.
    }
  }

  return {
    root: null,
    rootSource: 'none',
    reason: sessionMiss === undefined
      ? 'This host exposes neither a session working directory nor a default one, '
        + 'so there is no workspace to list projects from. Type the path instead.'
      : `Could not use the session working directory (${sessionMiss}), and this host exposes `
        + 'no default directory either, so there is no workspace to list projects from. '
        + 'Type the path instead.',
  }
}

/**
 * Find a usable workspace from the host's *live* sessions.
 *
 * Why this exists: a right-sidebar tab keeps its mount across sessions
 * (`keepMounted`). On reopen it can hold a sid that is no longer in the host's
 * session store. `resolveRoot` then falls back to the host default directory —
 * on the Web GUI that is the `dsh-web` process folder, which never contains
 * Cocos projects — so the panel showed an empty list with a long English reason
 * even though the user's workspace was full of them.
 *
 * This is deliberately a *second* choice: an explicit sid that resolves still
 * wins, and the fallback is only used when the default scan finds nothing. A
 * session whose cwd is not a real directory is skipped rather than advertised.
 */
function activeSessionWorkspace(ctx: WebServerContext): { root: string; scan: ReturnType<typeof scanWorkspaceProjects> } | null {
  const sessions = softService<SessionsLike>(ctx, 'sessions')
  const workingDirectory = softService<WorkingDirectoryLike>(ctx, 'workingDirectory')
  if (sessions === undefined || workingDirectory === undefined || typeof sessions.list !== 'function') return null
  let listed: unknown[]
  try {
    listed = sessions.list()
  } catch {
    return null
  }
  if (!Array.isArray(listed)) return null
  // More than one session can be live (subagents, other workspaces). Return the
  // first whose cwd is a real directory *and* actually yields a Cocos project,
  // so a stale tab lands on the workspace with projects rather than whichever
  // session happens to be first in the store.
  for (const session of listed) {
    let root: string | undefined
    try {
      root = workingDirectory.get(session)
      if (typeof root !== 'string' || root.length === 0 || !statSync(root).isDirectory()) continue
    } catch {
      continue
    }
    try {
      const scan = scanWorkspaceProjects(root)
      if (scan.projects.length > 0) return { root, scan }
    } catch {
      // A live session whose workspace vanished between stat and scan; next.
    }
  }
  return null
}

/** Read `sid` from the query string, treating blank as absent. */
export function sidFromQuery(req: { url?: string }): string | undefined {
  const raw = new URL(req.url ?? '/', 'http://127.0.0.1').searchParams.get('sid')
  return raw === null || raw.trim().length === 0 ? undefined : raw.trim()
}

/**
 * Join up to two non-empty explanations into one sentence for the panel.
 *
 * The panel has one hint line, so two facts have to arrive as one string; the
 * join is explicit here rather than at the call site so a future third reason
 * cannot silently replace the first.
 */
function combineReasons(...reasons: readonly (string | undefined)[]): string | undefined {
  const kept = reasons.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0)
  return kept.length === 0 ? undefined : kept.join(' ')
}

/** The `POST /project` body, once validated. */
function requestedPath(body: unknown): string {
  if (body === undefined || body === null || typeof body !== 'object') {
    throw new WorkbenchHttpError(WB_CODES.projectInvalid,
      'The request body must be a JSON object with a "path" field.',
      { hint: 'Send {"path":"<absolute or relative directory>"}.', status: 400 })
  }
  const value = (body as { path?: unknown }).path
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new WorkbenchHttpError(WB_CODES.projectInvalid,
      'The "path" field must be a non-empty string.',
      { hint: 'Send {"path":"<absolute or relative directory>"}.', status: 400 })
  }
  return value.trim()
}

/**
 * Turn a requested path into an absolute, existing directory.
 *
 * `statSync` rather than `existsSync` because the three failures need different
 * words: absent, present-but-a-file, and unreadable are not the same mistake and
 * the hint has to say which one happened.
 */
function existingDirectory(input: string): string {
  const absolute = resolve(input)
  let stats
  try {
    stats = statSync(absolute)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    throw new WorkbenchHttpError(WB_CODES.projectInvalid,
      code === 'ENOENT'
        ? `There is nothing at ${absolute}.`
        : `Cannot read ${absolute}: ${error instanceof Error ? error.message : String(error)}`,
      {
        hint: code === 'ENOENT'
          ? 'Check the path for a typo. The folder must already exist.'
          : 'Check the folder permissions, or pick a different folder.',
        status: 400,
      })
  }
  if (!stats.isDirectory()) {
    throw new WorkbenchHttpError(WB_CODES.projectInvalid,
      `${absolute} is a file, not a directory.`,
      { hint: 'Pick the folder that contains the project, not a file inside it.', status: 400 })
  }
  return absolute
}

/**
 * Register the project routes.
 *
 * @param gate - 工具开关的句柄：`POST /project` 的响应是整份 `/state`，其中开关状态要经它读。
 * @returns the disposer removing both.
 */
export function registerProjectRoutes(ctx: WebServerContext, gate: Gate): () => void {
  const disposeBrowse = defineRoute<BrowsePayload>(ctx, {
    method: 'GET',
    path: '/project/browse',
    run: (req) => {
      const query = new URL(req.url ?? '/', 'http://127.0.0.1').searchParams
      const requested = (query.get('path') ?? '').trim()
      const { root, reason } = resolveRoot(ctx, sidFromQuery(req))
      if (requested.length > 0) {
        const dir = existingDirectory(requested)
        const parent = dirname(dir)
        return {
          ok: true as const,
          data: { root, path: dir, parent: parent === dir ? null : parent, dirs: listSubdirectories(dir) },
        }
      }
      if (root === null) {
        return {
          ok: true as const,
          data: { root: null, path: null, parent: null, dirs: [], ...(reason === undefined ? {} : { reason }) },
        }
      }
      let dir: string
      try {
        dir = existingDirectory(root)
      } catch (error) {
        return {
          ok: true as const,
          data: {
            root, path: null, parent: null, dirs: [],
            reason: error instanceof Error ? error.message : String(error),
          },
        }
      }
      const parent = dirname(dir)
      return {
        ok: true as const,
        data: { root, path: dir, parent: parent === dir ? null : parent, dirs: listSubdirectories(dir) },
      }
    },
  })

  // 方案A：由宿主进程弹 Windows 原生“选择文件夹”对话框，初始目录是当前会话的工作区。
  // 同一时刻只允许一个系统对话框：模态窗口叠多个没有意义。
  let pickingFolder = false
  const disposePickFolder = defineRoute<NativePickOutcome>(ctx, {
    method: 'POST',
    path: '/project/pick-folder',
    run: async (req) => {
      if (pickingFolder) return { ok: true as const, data: { supported: true, path: null } }
      pickingFolder = true
      try {
        const { root } = resolveRoot(ctx, sidFromQuery(req))
        return { ok: true as const, data: await pickNativeFolder(root, '选择项目文件夹') }
      } finally {
        pickingFolder = false
      }
    },
  })

  const disposeList = defineRoute<ProjectsPayload>(ctx, {
    method: 'GET',
    path: '/projects',
    run: (req) => {
      const { root, rootSource, reason: noRootReason } = resolveRoot(ctx, sidFromQuery(req))
      if (root === null) {
        return {
          ok: true as const,
          data: { projects: [], root: null, rootSource, truncated: false, reason: noRootReason },
        }
      }

      // `scanWorkspaceProjects` already swallows per-directory IO errors and
      // honours its own time budget; the try/catch is for the impossible case
      // (a root that disappears between resolve and read) so this route keeps
      // its "never a 500" promise.
      let scan
      try {
        scan = scanWorkspaceProjects(root)
      } catch (error) {
        return {
          ok: true as const,
          data: {
            projects: [],
            root,
            rootSource,
            truncated: false,
            reason: `Could not read ${root}: ${error instanceof Error ? error.message : String(error)}`,
          },
        }
      }

      // A sid that could not be resolved left us scanning the *host default*
      // directory. On the Web GUI that is the dsh-web process folder, which has
      // no Cocos projects, so the user saw an empty list even though their
      // workspace had several. Before giving up, scan a live session's workspace
      // as a second choice. Explicit, resolvable sids still win — this branch is
      // only reached when rootSource is 'default' or 'none' and the scan was
      // empty — so a host with sessions cannot silently lose the user's tree.
      if (scan.projects.length === 0 && rootSource !== 'session') {
        const live = activeSessionWorkspace(ctx)
        if (live !== null && (root === null || !samePath(live.root, root))) {
          const data: ProjectsPayload = {
            projects: live.scan.projects,
            root: live.root,
            rootSource: 'session',
            truncated: live.scan.truncated,
            // The named sid missed. Do NOT echo resolveRoot's reason here: it
            // says the candidates came from the host default directory, which
            // is false once this fallback wins — and the UI renders `reason`
            // verbatim, so that contradiction was visible to the user. State
            // plainly where these candidates actually came from instead.
            reason: `本会话的工作区当前不可用，已自动改用活动会话的工作区 ${live.root}。`,
          }
          return { ok: true as const, data }
        }
      }

      const data: ProjectsPayload = {
        projects: scan.projects,
        root,
        rootSource,
        truncated: scan.truncated,
        // Two different reasons can apply at once: the resolver's ("the session
        // you named could not supply a root, so this is the host default") and
        // the scanner's ("nothing found under this root"). Both are shown when
        // both exist — the first explains why the list is not the tree the user
        // expected, the second explains why it is empty. Dropping either leaves
        // the panel with a fact it cannot act on.
        ...(combineReasons(noRootReason, scan.reason) === undefined
          ? {}
          : { reason: combineReasons(noRootReason, scan.reason) }),
      }
      return { ok: true as const, data }
    },
  })

  const disposeSelect = defineRoute<WorkbenchState>(ctx, {
    method: 'POST',
    path: '/project',
    run: async (req) => {
      const body = await readBody(req)
      const absolute = existingDirectory(requestedPath(body))

      const verdict = isCocosProjectDir(absolute)
      if (!verdict.ok) {
        throw new WorkbenchHttpError(WB_CODES.projectInvalid,
          verdict.reason ?? `${absolute} is not a Cocos project.`,
          {
            hint: 'Pick the folder that contains package.json with a creator.version field.',
            status: 400,
          })
      }

      // 只写这个工作区的记录。
      //
      // 以前这里写的是两处进程级默认值（`McpService.#defaultProjectPath` 和
      // `environmentDefaults().projectPath`），于是「在 A 工作区打开了一个项目」等于
      // 「整个进程都打开了那个项目」：B 工作区打开工作台看到的是 A 的项目，连新建项目页
      // 都进不去。现在选择按工作区存，工具侧通过 `resolveProjectPath(…, workspace)` 读它。
      const workspace = workspaceKeyOfSession(ctx, sidFromQuery(req))
      rememberSelection(workspace ?? PROCESS_SCOPE, absolute)

      // 换了项目，这个工作区原来那个项目的预览就没人看了——但**只**收掉「没有任何工作区
      // 记着」的那些。别的工作区还在用的预览必须留着，否则 B 工作区切一次项目就把
      // A 工作区的预览关了。规则与 `cocos_create` 共用一份，见 `stopUnusedPreviews()`。
      await stopUnusedPreviews()

      return { ok: true as const, data: await statePayload(ctx, gate, sidFromQuery(req)) }
    },
  })

  return () => {
    disposeSelect()
    disposeList()
    disposeBrowse()
    disposePickFolder()
  }
}
