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

import { NO_PROJECT_REASON, resolveProjectPath } from '../tools/project.js'
import {
  AssetsError,
  listAssets,
  readAsset,
  type AssetsListing,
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
      })
      res.end(file.buffer)
    },
  })
}

// ---------------------------------------------------------------------------
// Entry point.
// ---------------------------------------------------------------------------

/**
 * Register both asset routes.
 *
 * Replaces the W1 placeholder wholesale; the export signature is unchanged, so
 * `routes.ts` needs no edit.
 *
 * @param ctx — the scoped context carrying `webServer`.
 * @returns a disposer removing every route registered here.
 */
export function registerAssetsRoutes(ctx: WebServerContext): () => void {
  const disposers = [registerListRoute(ctx), registerRawRoute(ctx)]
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
