/**
 * `GET /assets` and `GET /assets/raw`: the resource page's two reads.
 *
 * The work here is deliberately thin, because the interesting parts live one
 * layer down: {@link listAssets} owns the three path gates and the `.meta`
 * parsing, and `defineRoute`/`defineRawRoute` own the method gate, the loopback
 * gate and the envelope. What is left is argument plumbing and one translation:
 *
 * - an {@link AssetsError} becomes a {@link WorkbenchHttpError} so the **single**
 *   code→status mapping in `routes.ts` stays the only place that decides 400 vs
 *   404 vs 413. Re-deriving it here would mean two tables to keep in step, and
 *   the one that drifts is always the one nobody re-read.
 * - `/assets/raw` answers bytes, so it uses `defineRawRoute`; the size refusal
 *   still comes back as a JSON envelope (design §8.5: the thumbnail budget is a
 *   route failure, not a truncated image the browser renders as broken).
 *
 * @module dsh-cocos-workbench/workbench/routes-assets
 */

import type { IncomingMessage, ServerResponse } from 'node:http'

import { hasMcpService, mcpCall } from '../mcp.js'
import { NO_PROJECT_REASON, resolveProjectPath } from '../tools/project.js'
import { assertHasAssets, scanAssetUsage, UsageError, type AssetUsageReport } from './asset-usage.js'
import {
  AssetsError,
  listAssets,
  MAX_UPLOAD_BYTES,
  readAsset,
  writeAsset,
  type AssetImport,
  type AssetsListing,
  type AssetWrite,
} from './assets.js'
import { defineRawRoute, defineRoute, WorkbenchHttpError, type WebServerContext } from './routes.js'
import { workspaceKeyOfSession } from './project-selection.js'
import { sidFromQuery } from './routes-project.js'
import { WB_CODES } from './types.js'

/** The query parameters both routes read. */
interface AssetQuery {
  /** Absolute project path, or the session default when omitted. */
  project?: string
  /** Directory or file, relative to the project root; defaults to `assets`. */
  path?: string
}

/**
 * How long one `assets-refresh` may take.
 *
 * The first call in a session boots the MCP daemon (30–40 s), and every later
 * one still has to let the editor's asset database walk the directory. Ten
 * seconds would time out the cold start and report "not imported" for a file
 * that is about to be imported a second later.
 */
const REFRESH_TIMEOUT_MS = 60_000

/**
 * Read `?project=` and `?path=` off the request URL.
 *
 * A whitespace-only `project` counts as absent, not as a path: `?project=%20`
 * is what an empty input box in the panel sends, and resolving it would put the
 * session default out of reach exactly when the user meant "use the default".
 * `routes-settings.ts` and `routes-run.ts` already trim, so this keeps the three
 * routes reading the same parameter the same way.
 */
function queryOf(req: IncomingMessage): AssetQuery {
  // The base is a placeholder: only the search string is read, and a relative
  // URL keeps the parser from rejecting a Host-less request.
  const url = new URL(req.url ?? '/', 'http://127.0.0.1')
  const project = url.searchParams.get('project')
  const path = url.searchParams.get('path')
  return {
    ...(project === null || project.trim() === '' ? {} : { project }),
    ...(path === null ? {} : { path }),
  }
}

/**
 * Resolve the project for one request, or throw the documented `no-project`.
 *
 * The 409 (not 404) matters: the route exists and the request is well-formed,
 * but there is nothing selected to read from. The message and hint are the ones
 * `/settings` sends — {@link NO_PROJECT_REASON} names all three ways to fix it —
 * because a panel that shows one wording for the settings page and another for
 * the resource page reads as two different bugs.
 */
function requireProject(ctx: WebServerContext, req: IncomingMessage, requested: string | undefined): string {
  // 按会话所属工作区解析：A 工作区选中的项目不能被 B 工作区的资源面板读到。
  const workspace = workspaceKeyOfSession(ctx, sidFromQuery(req))
  const project = resolveProjectPath(requested, workspace)
  if (project === undefined) {
    // No explicit `status`: `statusFor` in `routes.ts` already maps `noProject`
    // to 409, and keeping the one table authoritative is why this module
    // translates instead of re-deriving.
    throw new WorkbenchHttpError(
      WB_CODES.noProject,
      'No Cocos project is selected.',
      { hint: NO_PROJECT_REASON },
    )
  }
  return project
}

/** Re-throw an {@link AssetsError} as the HTTP-layer error, keeping its code. */
function asHttpError(error: unknown): never {
  if (error instanceof AssetsError) {
    throw new WorkbenchHttpError(error.code, error.message, {
      ...(error.hint === undefined ? {} : { hint: error.hint }),
    })
  }
  throw error
}

// ---------------------------------------------------------------------------
// GET /assets
// ---------------------------------------------------------------------------

/** List one directory of the project's `assets/` tree. */
function registerListRoute(ctx: WebServerContext): () => void {
  return defineRoute<AssetsListing>(ctx, {
    method: 'GET',
    path: '/assets',
    run: (req) => {
      const query = queryOf(req)
      try {
        return { ok: true as const, data: listAssets({ projectRoot: requireProject(ctx, req, query.project), path: query.path }) }
      } catch (error) {
        asHttpError(error)
      }
    },
  })
}

// ---------------------------------------------------------------------------
// GET /assets/raw
// ---------------------------------------------------------------------------

/**
 * Serve one asset file.
 *
 * `cache-control: no-cache` (not `no-store`) on purpose: a thumbnail is worth
 * the browser's conditional revalidation, but a re-import must not be served
 * from cache — `no-cache` allows storing while forcing a check, which is exactly
 * the semantics of "this file changes when the user re-imports it".
 */
function registerRawRoute(ctx: WebServerContext): () => void {
  return defineRawRoute(ctx, {
    method: 'GET',
    path: '/assets/raw',
    run: (req: IncomingMessage, res: ServerResponse) => {
      const query = queryOf(req)
      let file
      try {
        file = readAsset({ projectRoot: requireProject(ctx, req, query.project), path: query.path })
      } catch (error) {
        asHttpError(error)
      }

      res.writeHead(200, {
        'content-type': file.contentType,
        'content-length': file.size,
        'cache-control': 'no-cache',
        'last-modified': new Date(file.mtimeMs).toUTCString(),
        // 面板与宿主**同源**（都在 http://127.0.0.1:<port>/），所以一个落进
        // assets/ 的 .html 或 .svg 若被浏览器当成页面渲染，里面的脚本就跑在
        // 宿主的源上。agent 往 assets/ 写文件是常态，用户点开看一眼也常态。
        //   nosniff       —— 不许浏览器按内容猜类型，把 text/plain 之类解释成 HTML
        //   CSP sandbox   —— 即使类型真是 text/html，也不给脚本、不给同源
        // 两者都不影响 <img src> 加载图片：沙箱只约束「当文档渲染」的情形。
        'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'none'; sandbox",
      })
      res.end(file.buffer)
    },
  })
}

// ---------------------------------------------------------------------------
// POST /assets/upload
// ---------------------------------------------------------------------------

/**
 * Read the request body as raw bytes, refusing anything over `limitBytes`.
 *
 * `readBody` in `routes.ts` cannot be used: it parses JSON, and an image is not
 * JSON. The streaming check is the same one — a route that buffers 400 MB before
 * deciding it is too large has already lost the argument with the heap.
 */
async function readBytes(req: IncomingMessage, limitBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string)
    size += buffer.length
    if (size > limitBytes) {
      throw new WorkbenchHttpError(
        WB_CODES.assetsTooLarge,
        `The upload exceeds ${limitBytes} bytes.`,
        { hint: 'Copy large files with the file system instead of the panel.', status: 413 },
      )
    }
    chunks.push(buffer)
  }
  return Buffer.concat(chunks)
}

/**
 * Import one file into a directory of `assets/`.
 *
 * **The bytes are the body, the destination is the query string.** A JSON body
 * carrying base64 was the alternative: it costs 33 % more bytes, forces the
 * browser to build a second copy of every file in memory, and buys nothing —
 * neither `path` nor `name` is binary. One file per request keeps the failure
 * reporting per file, which is what a multi-file drop needs anyway.
 *
 * `name` is deliberately **not** defaulted from `path`: a request that forgets
 * it should fail loudly, not write a file named after a directory.
 */
function registerUploadRoute(ctx: WebServerContext): () => void {
  return defineRoute<AssetWrite>(ctx, {
    method: 'POST',
    path: '/assets/upload',
    run: async (req) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const name = url.searchParams.get('name') ?? ''
      const query = queryOf(req)
      // The project is resolved before the body is read: a request with no
      // project selected should be refused without pulling 8 MB off the wire.
      const projectRoot = requireProject(ctx, req, query.project)
      const data = await readBytes(req, MAX_UPLOAD_BYTES)
      try {
        const written = writeAsset({ projectRoot, path: query.path ?? 'assets', name, data })
        return {
          ok: true as const,
          data: { ...written, imported: await importWritten(projectRoot, query.path ?? 'assets', written.path) },
        }
      } catch (error) {
        asHttpError(error)
      }
    },
  })
}

/**
 * Ask Cocos to import whatever is sitting in `dir`, and pull the new UUIDs out.
 *
 * Writing bytes into `assets/` does not make an asset: the editor's database
 * owns the `.meta` file that carries the UUID, and without one nothing can
 * reference the picture — a scene stores `{"__uuid__": "…@f9941"}`, so an
 * un-imported file is invisible to every consumer.
 *
 * `assets-refresh` is used rather than `assets-import-asset` because the file is
 * already at its final path; import-asset would copy it a second time.
 *
 * **Every failure here is swallowed on purpose.** The upload itself succeeded —
 * the bytes are on disk where the user put them — and turning a working upload
 * into a failed request because the editor happened to be closed would be a
 * worse outcome than telling the panel "not imported yet". The caller renders
 * the absence of {@link AssetImport} as that exact state.
 */
async function importWritten(projectRoot: string, dir: string, writtenPath: string): Promise<AssetImport | undefined> {
  if (!hasMcpService()) return undefined
  const url = 'db://' + dir.split(/[\\/]/).filter(part => part !== '').join('/')
  try {
    const outcome = await mcpCall('assets-refresh', { dir: url }, { projectPath: projectRoot, timeoutMs: REFRESH_TIMEOUT_MS })
    if (!outcome.ok) return undefined
    // `assets-refresh` answers `null`; the UUID has to be read back per file.
    return await readBackImport(projectRoot, dir, writtenPath)
  } catch {
    return undefined
  }
}

/**
 * Read the UUIDs Cocos assigned to the most recent file in `dir`.
 *
 * The refresh tells us *that* the directory was imported, not *what* the import
 * produced, so the identifiers come from `assets-query-asset-info`. Picking the
 * newest file is safe here because this runs immediately after a single write
 * into a directory the user just chose — the alternative, threading the exact
 * file name through, buys nothing and would need the same call anyway.
 */
async function readBackImport(projectRoot: string, dir: string, writtenPath: string): Promise<AssetImport | undefined> {
  try {
    const listing = await listAssets({ projectRoot, path: dir })
    // 先按**刚写入的那个文件**找。以前取「目录里 mtime 最新的带 meta 文件」，
    // 目录里同时有别的文件在导入时就会认错：两个面板各传一张图，第二个请求
    // 回来拿到的是第一个的 uuid，面板于是把 A 的 uuid 说成 B 的。
    // 找不到（编辑器还没写出 .meta）才退回最新那个，好过什么都不报。
    const exact = listing.entries.find(entry => entry.path === writtenPath)
    const newest = exact !== undefined && exact.meta !== undefined
      ? exact
      : listing.entries
        .filter(entry => entry.kind === 'file' && entry.meta !== undefined)
        .sort((a, b) => (b.mtimeMs ?? 0) - (a.mtimeMs ?? 0))[0]
    if (newest === undefined || newest.meta?.uuid === undefined) return undefined
    const info = await mcpCall('assets-query-asset-info', { urlOrUUID: newest.path }, {
      projectPath: projectRoot,
      timeoutMs: REFRESH_TIMEOUT_MS,
    })
    if (!info.ok) return { uuid: newest.meta.uuid, importer: newest.meta.importer }
    return parseAssetInfo(info.value, newest.meta.uuid, newest.meta.importer)
  } catch {
    return undefined
  }
}

/** Pull `uuid` / `importer` / sub-asset UUIDs out of an `assets-query-asset-info` answer. */
function parseAssetInfo(value: unknown, fallbackUuid: string, fallbackImporter: string): AssetImport {
  const import_: AssetImport = { uuid: fallbackUuid, importer: fallbackImporter }
  const root = Array.isArray(value) ? value[0] : value
  if (root === null || typeof root !== 'object') return import_
  const record = root as Record<string, unknown>
  const subAssets: Record<string, string> = {}
  const subs = record.subAssets
  if (subs !== null && typeof subs === 'object') {
    for (const [key, raw] of Object.entries(subs as Record<string, unknown>)) {
      if (raw === null || typeof raw !== 'object') continue
      const sub = raw as Record<string, unknown>
      const uuid = typeof sub.uuid === 'string' ? sub.uuid : undefined
      const name = typeof sub.name === 'string' ? sub.name : key
      if (uuid !== undefined) subAssets[name] = uuid
    }
  }
  return {
    uuid: typeof record.uuid === 'string' ? record.uuid : fallbackUuid,
    importer: typeof record.importer === 'string' ? record.importer : fallbackImporter,
    ...(Object.keys(subAssets).length === 0 ? {} : { subAssets }),
  }
}

// ---------------------------------------------------------------------------
// GET /assets/usage
// ---------------------------------------------------------------------------

/**
 * Report which assets are referenced by something and which are not.
 *
 * One scan of the whole tree, not one query per asset: the panel needs the whole
 * answer to draw a badge on every card, and 2000 assets cost 193 ms — a single
 * request is cheaper than 2000 round trips would be even if each were free.
 *
 * The scan is synchronous. That is acceptable because it is bounded
 * ({@link MAX_SCAN_ENTRIES}) and it is the only work this route does; moving it
 * to a worker would buy latency on a path that already answers in milliseconds.
 */
function registerUsageRoute(ctx: WebServerContext): () => void {
  return defineRoute<AssetUsageReport>(ctx, {
    method: 'GET',
    path: '/assets/usage',
    run: (req) => {
      const query = queryOf(req)
      const projectRoot = requireProject(ctx, req, query.project)
      try {
        assertHasAssets(projectRoot)
        return { ok: true as const, data: scanAssetUsage({ projectRoot }) }
      } catch (error) {
        if (error instanceof UsageError) {
          throw new WorkbenchHttpError(error.code, error.message, {
            ...(error.hint === undefined ? {} : { hint: error.hint }),
          })
        }
        throw error
      }
    },
  })
}

// ---------------------------------------------------------------------------
// Entry point.
// ---------------------------------------------------------------------------

/**
 * Register the asset routes.
 *
 * Replaces the W1 placeholder wholesale; the export signature is unchanged, so
 * `routes.ts` needs no edit.
 *
 * @param ctx — the scoped context carrying `webServer`.
 * @returns a disposer removing every route registered here.
 */
export function registerAssetsRoutes(ctx: WebServerContext): () => void {
  const disposers = [registerListRoute(ctx), registerRawRoute(ctx), registerUploadRoute(ctx), registerUsageRoute(ctx)]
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
