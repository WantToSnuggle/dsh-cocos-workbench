/**
 * `GET /settings` and `POST /settings` — the settings page's host half.
 *
 * The route is deliberately thin. Everything that can corrupt a project lives in
 * {@link ./settings.ts} (read, recognise, validate, back up, atomic write,
 * re-read), and this file only decides three things:
 *
 * - **which project** the call is about (explicit `?project=` / body `project`,
 *   else the session default, else the plugin config — the same precedence every
 *   tool uses, through `resolveProjectPath`);
 * - **which half of the payload is a file write and which is session state**
 *   (the design resolution goes to `project.json`; platform and debug are this
 *   run's choices and never touch the disk);
 * - **how a domain refusal becomes a wire code** (`settings.invalid` for a bad
 *   value, `settings.write-failed` for a failed write, `settings.no-file` for a
 *   project that was never scaffolded).
 *
 * The read-only block is assembled here rather than in `routes.ts` because it is
 * a projection of things the panel shows but cannot change: engine and CLI
 * identity from the environment resolver's cache, the Node binary the plugin
 * would actually run Cocos with, and the newest build's cost. A probe failure
 * degrades those fields to placeholders instead of failing the page — a settings
 * form that refuses to open because the engine moved is worse than one that
 * shows "unknown".
 *
 * @module dsh-cocos-workbench/workbench/routes-settings
 */

import type { IncomingMessage, ServerResponse } from 'node:http'

import { peekEnvironment, resolveEnvironment } from '../env/resolver.js'
import type { EnvironmentSnapshot } from '../env/types.js'
import { NO_PROJECT_REASON, resolveProjectPath } from '../tools/project.js'
import { workspaceKeyOfSession } from './project-selection.js'
import { sidFromQuery } from './routes-project.js'
import {
  ROUTE_PREFIX,
  WorkbenchHttpError,
  err,
  getSessionState,
  json,
  latestBuildFor,
  methodOf,
  readBody,
  requireAdmitted,
  requireLoopback,
  setSessionState,
  toBuildView,
  type WebServerContext,
} from './routes.js'
import {
  readProjectSettings,
  validateResolution,
  writeDesignResolution,
  type DesignResolution,
} from './settings.js'
import {
  WB_CODES,
  WORKBENCH_PLATFORMS,
  isPreviewable,
} from './types.js'

/** The read-only facts the panel shows next to the editable ones. */
interface SettingsReadOnly {
  readonly engine: { readonly version: string | null; readonly path: string | null }
  readonly cli: { readonly version: string | null; readonly path: string | null }
  readonly node: { readonly version: string; readonly abi: number }
  readonly lastBuild: {
    readonly taskId: string
    readonly durationMs: number | null
    readonly sizeBytes: number | null
    readonly exitCode: number | null
  } | null
}

/** `GET /settings` payload. */
interface SettingsView {
  readonly project: string
  readonly file: string
  readonly designResolution: DesignResolution
  readonly platform: string
  readonly debug: boolean
  readonly platforms: readonly string[]
  /** Whether the selected platform's build output is a page a browser can load. */
  readonly previewable: boolean
  readonly version: string | null
  readonly readOnly: SettingsReadOnly
}

/** `POST /settings` payload. */
interface SettingsSaved {
  readonly saved: {
    readonly designResolution?: DesignResolution
    readonly platform?: string
    readonly debug?: boolean
  }
  /** Absolute backup path when the file was rewritten; null when only state moved. */
  readonly backupPath: string | null
  readonly file: string
  /** Present only when the value was accepted but is worth flagging. */
  readonly warning?: string
}

/**
 * The environment snapshot for the read-only block.
 *
 * Cache first: `/state` has almost always warmed it, and the panel polls both.
 * A cold cache pays for one probe, which then serves every other route.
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

/** Project the environment and the newest build onto the read-only block. */
async function readOnlyFor(projectPath: string): Promise<SettingsReadOnly> {
  const snapshot = await environmentFor()
  const build = latestBuildFor(projectPath)
  const view = build === null ? null : toBuildView(build)

  const node = snapshot?.node
  return {
    engine: {
      version: snapshot?.engine.version ?? null,
      path: snapshot?.engine.path ?? null,
    },
    cli: {
      version: snapshot?.cli?.version ?? null,
      path: snapshot?.cli?.root ?? null,
    },
    // The resolver always yields a path, but `version` and `abi` are absent when
    // the binary could not be executed — which is exactly what `cocos_doctor`
    // reports. The panel shows "unknown" rather than inventing a number.
    node: {
      version: node?.version ?? 'unknown',
      abi: node?.abi === undefined ? 0 : Number(node.abi),
    },
    lastBuild: view === null
      ? null
      : {
        taskId: view.taskId,
        durationMs: view.durationMs,
        sizeBytes: view.sizeBytes,
        exitCode: view.exitCode,
      },
  }
}

/** The `project` query parameter, if the caller sent one. */
function projectFromQuery(req: IncomingMessage): string | undefined {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1')
  const value = url.searchParams.get('project')
  return value === null || value.trim() === '' ? undefined : value
}

/** A failure envelope for "nothing is selected", carrying the standard hint. */
function noProject(): never {
  throw new WorkbenchHttpError(WB_CODES.noProject, 'No Cocos project is selected.', {
    hint: NO_PROJECT_REASON,
    status: 409,
  })
}

// ---------------------------------------------------------------------------
// GET /settings
// ---------------------------------------------------------------------------

async function readSettings(ctx: WebServerContext, req: IncomingMessage): Promise<SettingsView> {
  // 工作区键：项目、平台、调试开关都按它取，和 `/state` 同一套判据。
  const workspace = workspaceKeyOfSession(ctx, sidFromQuery(req))
  const project = resolveProjectPath(projectFromQuery(req), workspace)
  if (project === undefined) noProject()

  // `readProjectSettings` throws `settings.no-file` / `settings.invalid`; the
  // route wrapper turns those into the documented envelopes, so the real path
  // and the real reason reach the user unchanged.
  const settings = readProjectSettings(project)
  const session = getSessionState(workspace)

  return {
    project,
    file: settings.file,
    designResolution: settings.designResolution,
    platform: session.platform,
    debug: session.debug,
    platforms: WORKBENCH_PLATFORMS,
    previewable: isPreviewable(session.platform),
    version: settings.version,
    readOnly: await readOnlyFor(project),
  }
}

// ---------------------------------------------------------------------------
// POST /settings
// ---------------------------------------------------------------------------

/** Narrow an unknown body field to a resolution-shaped record, or undefined. */
function resolutionFrom(value: unknown): { width?: unknown; height?: unknown } | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  return { width: record['width'], height: record['height'] }
}

async function saveSettings(ctx: WebServerContext, req: IncomingMessage): Promise<SettingsSaved> {
  const body = await readBody(req)
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new WorkbenchHttpError(WB_CODES.bodyInvalid, 'The request body must be a JSON object.', {
      hint: 'Send { designResolution?: { width, height }, platform?: string, debug?: boolean }.',
      status: 400,
    })
  }
  const fields = body as Record<string, unknown>

  const requestedProject = typeof fields['project'] === 'string' ? fields['project'] : undefined
  // 平台/调试是**这个工作区**的选择：A 工作区保存 android 不该让 B 工作区也变成 android。
  const workspace = workspaceKeyOfSession(ctx, sidFromQuery(req))
  const project = resolveProjectPath(requestedProject, workspace)
  if (project === undefined) noProject()

  const resolution = resolutionFrom(fields['designResolution'])
  const platform = fields['platform']
  const debug = fields['debug']

  if (resolution === undefined && platform === undefined && debug === undefined) {
    throw new WorkbenchHttpError(
      WB_CODES.bodyInvalid,
      'Nothing to save: the body carries no designResolution, platform or debug.',
      { hint: 'Send at least one of those three fields.', status: 400 },
    )
  }
  if (platform !== undefined && typeof platform !== 'string') {
    throw new WorkbenchHttpError(
      WB_CODES.settingsInvalid,
      `platform must be a string; got ${JSON.stringify(platform)}.`,
      { hint: `Use one of ${WORKBENCH_PLATFORMS.join(', ')}, or any other Cocos platform id.`, status: 400 },
    )
  }
  if (debug !== undefined && typeof debug !== 'boolean') {
    throw new WorkbenchHttpError(
      WB_CODES.settingsInvalid,
      `debug must be a boolean; got ${JSON.stringify(debug)}.`,
      { hint: 'Send true or false.', status: 400 },
    )
  }

  // Validate before any write: an out-of-range width must cost an error message,
  // not a rewritten project. `validateResolution` throws `settings.invalid` with
  // the offending value and the allowed range in the message.
  const nextResolution = resolution === undefined ? undefined : validateResolution(resolution)

  const saved: {
    designResolution?: DesignResolution
    platform?: string
    debug?: boolean
  } = {}

  let backupPath: string | null = null
  let file: string
  let warning: string | undefined

  if (nextResolution !== undefined) {
    const written = writeDesignResolution(project, nextResolution)
    backupPath = written.backupPath
    file = written.file
    saved.designResolution = written.designResolution
  } else {
    // Nothing is being written, but the response still names the file the panel
    // would write next, and a project without one is worth reporting now rather
    // than on the first save attempt.
    file = readProjectSettings(project).file
  }

  if (platform !== undefined || debug !== undefined) {
    const next = setSessionState({
      ...(platform === undefined ? {} : { platform }),
      ...(debug === undefined ? {} : { debug }),
    }, workspace)
    if (platform !== undefined) {
      saved.platform = next.platform
      // The design doc (section 6.7) passes unknown platform ids through to
      // `cocos build`, which has a literal schema for ten of them and a generic
      // shape for the rest. Flagging it here is what stops a typo from looking
      // supported.
      if (!(WORKBENCH_PLATFORMS as readonly string[]).includes(next.platform)) {
        warning = 'platform not in KNOWN_PLATFORMS'
      }
    }
    if (debug !== undefined) saved.debug = next.debug
  }

  return {
    saved,
    backupPath,
    file,
    ...(warning === undefined ? {} : { warning }),
  }
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

/**
 * The status a failure code implies when the throw did not name one.
 *
 * Mirrors `statusFor` in `routes.ts`, which is module-private. Only the codes
 * this file can produce are listed; anything else falls through to 200, which is
 * the same default `routes.ts` uses (a domain outcome is a successful request
 * with a failing payload).
 *
 * `settings.no-file` answers 409 like the other "there is nothing to edit yet"
 * outcomes. It is now a real {@link WB_CODES} member, so the copy of this
 * mapping in `routes.ts` still falls through to 200 for it: the read and write
 * paths of `/settings` go through this function, so nothing regresses, but that
 * shared copy is worth aligning the next time `routes.ts` is open.
 */
function statusForCode(code: string): number {
  switch (code) {
    case WB_CODES.noProject:
    case WB_CODES.settingsNoFile:
      return 409
    case WB_CODES.bodyInvalid:
    case WB_CODES.settingsInvalid:
    case WB_CODES.assetsOutsideProject:
      return 400
    case WB_CODES.bodyTooLarge:
      return 413
    case WB_CODES.methodNotAllowed:
      return 405
    case WB_CODES.notLoopback:
      return 403
    case WB_CODES.internal:
    case WB_CODES.settingsWriteFailed:
      return 500
    default:
      return 200
  }
}

/**
 * Run one method branch of `/settings`, converting its throw into the wire
 * envelope.
 *
 * The method gate already ran (see {@link registerSettingsRoutes}); the loopback
 * gate runs here, first, exactly as `defineRoute` orders it. The envelope
 * conversion is copied from `defineRoute` for the same reason: the route cannot
 * use it, but must behave identically.
 */
async function respond<T>(
  req: IncomingMessage,
  res: ServerResponse,
  run: (req: IncomingMessage) => Promise<T>,
): Promise<void> {
  if (!requireLoopback(req, res)) return

  let data: T
  try {
    data = await run(req)
  } catch (error) {
    if (error instanceof WorkbenchHttpError) {
      json(res, error.status ?? statusForCode(error.code), err(error.code, error.message, error.hint))
      return
    }
    // Passed through verbatim: rewriting a Node errno string into "something
    // went wrong" costs the user the one detail that names the fix.
    json(res, 500, err(WB_CODES.internal, error instanceof Error ? error.message : String(error)))
    return
  }
  json(res, 200, { ok: true as const, data })
}

/**
 * Register `/settings` once, serving `GET` and `POST` from one handler.
 *
 * `defineRoute` cannot be used here: DSH's `webServer.register` keys its table on
 * `(kind, path)` and throws on a second registration of the same path, so two
 * `defineRoute` calls would leave the route missing entirely (the throw happens
 * inside the plugin's soft-inject boundary). One registration, method dispatch
 * inside the handler, and a 405 that names *both* served methods.
 *
 * @returns a disposer removing the route.
 */
export function registerSettingsRoutes(ctx: WebServerContext): () => void {
  return ctx.webServer.register({
    kind: 'exact',
    path: ROUTE_PREFIX + '/settings',
    handler: async (req, res) => {
      if (!requireAdmitted(ctx, req, res)) return
      const method = methodOf(req)
      if (method === 'GET') {
        await respond(req, res, inner => readSettings(ctx, inner))
        return
      }
      if (method === 'POST') {
        await respond(req, res, inner => saveSettings(ctx, inner))
        return
      }
      json(res, 405, err(WB_CODES.methodNotAllowed, `Method ${method} is not allowed on /settings.`,
        `Use GET or POST ${ROUTE_PREFIX}/settings.`))
    },
  })
}
