/**
 * `/docs`, `/docs/file`, `/docs/create`, `/docs/ensure`, `/docs/delete`,
 * `/docs/rename`, `/docs/copy`: the document page's requests.
 *
 * Thin on purpose. Everything that can touch the disk lives in
 * {@link ./docs.ts} — the name gate, the size caps, the backup, the atomic
 * write, the delete that copies before removing. What is left here is argument
 * plumbing and one translation: a {@link DocsError} becomes a
 * {@link WorkbenchHttpError} so the **single** code→status mapping in
 * `routes.ts` stays the only place that decides 400 vs 404 vs 409.
 *
 * `GET /docs` and `GET /docs/file` are separate routes rather than one with a
 * mode flag: the list is polled whenever the page opens and the file is read
 * whenever a name is clicked, and a single route would have to re-derive which
 * of the two it is on every call.
 *
 * @module dsh-cocos-workbench/workbench/routes-docs
 */

import type { IncomingMessage, ServerResponse } from 'node:http'

import { NO_PROJECT_REASON, resolveProjectPath } from '../tools/project.js'
import {
  DESIGN_DIR,
  DocsError,
  copyDoc,
  createDoc,
  ensureDesignDir,
  listDocs,
  readDoc,
  removeDoc,
  renameDoc,
  writeDoc,
  type DesignDoc,
  type DesignDocListing,
  type DesignDocRemoval,
  type DesignDocRename,
  type DesignDocWrite,
} from './docs.js'
import {
  ROUTE_PREFIX,
  WorkbenchHttpError,
  defineRoute,
  err,
  json,
  methodOf,
  readBody,
  requireAdmitted,
  requireLoopback,
  type WebServerContext,
} from './routes.js'
import { workspaceKeyOfSession } from './project-selection.js'
import { sidFromQuery } from './routes-project.js'
import { WB_CODES } from './types.js'

/** Read one query parameter, treating a blank value as absent. */
function queryValue(req: IncomingMessage, key: string): string | undefined {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1')
  const value = url.searchParams.get(key)
  return value === null || value.trim() === '' ? undefined : value
}

/**
 * Resolve the project for one request, or throw the documented `no-project`.
 *
 * 409, not 404: the route exists and the request is well-formed, but there is
 * nothing selected to read from. The message and hint are the ones `/settings`
 * and `/assets` send, so one wording covers all three pages.
 */
function requireProject(ctx: WebServerContext, req: IncomingMessage, requested: string | undefined): string {
  // 按会话所属工作区解析，和 /assets、/settings 一致。
  const workspace = workspaceKeyOfSession(ctx, sidFromQuery(req))
  const project = resolveProjectPath(requested, workspace)
  if (project === undefined) {
    throw new WorkbenchHttpError(WB_CODES.noProject, 'No Cocos project is selected.', {
      hint: NO_PROJECT_REASON,
    })
  }
  return project
}

/** The `name` query parameter, or a body-invalid refusal naming what is missing. */
function requireName(req: IncomingMessage): string {
  const name = queryValue(req, 'name')
  if (name === undefined) {
    throw new WorkbenchHttpError(WB_CODES.bodyInvalid, 'The `name` query parameter is required.', {
      hint: 'Pass ?name=<file>.md, for example ?name=%E8%AE%BE%E8%AE%A1%E6%96%87%E6%A1%A3.md.',
      status: 400,
    })
  }
  return name
}

/**
 * Read a string field out of an already-parsed JSON body.
 *
 * The body shape is validated here rather than in `docs.ts` because this module
 * is the one that knows what the wire looks like; `docs.ts` only ever sees a
 * string it can treat as a name.
 */
function stringField(body: unknown, key: string): string | undefined {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return undefined
  const value = (body as Record<string, unknown>)[key]
  return typeof value === 'string' ? value : undefined
}

/** Translate one domain refusal into the wire envelope's error type. */
function wire(error: unknown): never {
  if (error instanceof DocsError) {
    throw new WorkbenchHttpError(error.code, error.message, error.hint === undefined ? undefined : { hint: error.hint })
  }
  throw error
}

// ---------------------------------------------------------------------------
// Handlers.
// ---------------------------------------------------------------------------

/** `GET /docs` — the file list, or `exists: false` for a project without one. */
function listHandler(ctx: WebServerContext, req: IncomingMessage): DesignDocListing {
  const project = requireProject(ctx, req, queryValue(req, 'project'))
  try {
    return listDocs(project)
  } catch (error) {
    wire(error)
  }
}

/** `GET /docs/file?name=` — one document's text. */
function readHandler(ctx: WebServerContext, req: IncomingMessage): DesignDoc {
  const project = requireProject(ctx, req, queryValue(req, 'project'))
  const name = requireName(req)
  try {
    return readDoc(project, name)
  } catch (error) {
    wire(error)
  }
}

/** `POST /docs/file` — save one document. */
function writeHandler(ctx: WebServerContext, req: IncomingMessage, body: unknown): DesignDocWrite {
  const project = requireProject(ctx, req, stringField(body, 'project'))
  const name = stringField(body, 'name')
  const content = stringField(body, 'content')
  if (name === undefined || name.trim() === '') {
    throw new WorkbenchHttpError(WB_CODES.bodyInvalid, 'The body needs a non-empty `name`.', {
      hint: 'Send { name: "设计文档.md", content: "..." }.',
      status: 400,
    })
  }
  // `content` is allowed to be an empty string — clearing a document is a save,
  // not a malformed request — but it must be present and must be a string, or a
  // typo in the field name would silently write an empty file.
  if (content === undefined) {
    throw new WorkbenchHttpError(WB_CODES.bodyInvalid, 'The body needs a `content` string.', {
      hint: 'Send { name: "设计文档.md", content: "..." }; an empty string clears the document.',
      status: 400,
    })
  }
  try {
    return writeDoc(project, name, content)
  } catch (error) {
    wire(error)
  }
}

/** `POST /docs/create` — a new, empty document (the directory is created too). */
function createHandler(ctx: WebServerContext, req: IncomingMessage, body: unknown): DesignDocWrite {
  const project = requireProject(ctx, req, stringField(body, 'project'))
  const name = stringField(body, 'name')
  if (name === undefined || name.trim() === '') {
    throw new WorkbenchHttpError(WB_CODES.bodyInvalid, 'The body needs a non-empty `name`.', {
      hint: 'Send { name: "新文档.md" }.',
      status: 400,
    })
  }
  const content = stringField(body, 'content') ?? ''
  try {
    return createDoc(project, name, content)
  } catch (error) {
    wire(error)
  }
}

/** `POST /docs/delete` — remove one document, keeping its bytes in `.backup/`. */
function deleteHandler(ctx: WebServerContext, req: IncomingMessage, body: unknown): DesignDocRemoval {
  const project = requireProject(ctx, req, stringField(body, 'project'))
  const name = stringField(body, 'name')
  if (name === undefined || name.trim() === '') {
    throw new WorkbenchHttpError(WB_CODES.bodyInvalid, 'The body needs a non-empty `name`.', {
      hint: 'Send { name: "设计文档.md" }.',
      status: 400,
    })
  }
  try {
    return removeDoc(project, name)
  } catch (error) {
    wire(error)
  }
}

/**
 * `POST /docs/rename` — change one document's name in place.
 *
 * Both names in one request: a rename is a single atomic step, and splitting it
 * into "create the new, delete the old" would make a failure in the middle leave
 * two copies of the text with no way for the page to know which is current.
 */
function renameHandler(ctx: WebServerContext, req: IncomingMessage, body: unknown): DesignDocRename {
  const project = requireProject(ctx, req, stringField(body, 'project'))
  const from = stringField(body, 'from')
  const to = stringField(body, 'to')
  if (from === undefined || from.trim() === '' || to === undefined || to.trim() === '') {
    throw new WorkbenchHttpError(WB_CODES.bodyInvalid, 'The body needs non-empty `from` and `to`.', {
      hint: 'Send { from: "旧名.md", to: "新名.md" }.',
      status: 400,
    })
  }
  try {
    return renameDoc(project, from, to)
  } catch (error) {
    wire(error)
  }
}

/** `POST /docs/copy` — duplicate one document under a new name. */
function copyHandler(ctx: WebServerContext, req: IncomingMessage, body: unknown): DesignDocWrite {
  const project = requireProject(ctx, req, stringField(body, 'project'))
  const from = stringField(body, 'from')
  const to = stringField(body, 'to')
  if (from === undefined || from.trim() === '' || to === undefined || to.trim() === '') {
    throw new WorkbenchHttpError(WB_CODES.bodyInvalid, 'The body needs non-empty `from` and `to`.', {
      hint: 'Send { from: "设计文档.md", to: "设计文档 副本.md" }.',
      status: 400,
    })
  }
  try {
    return copyDoc(project, from, to)
  } catch (error) {
    wire(error)
  }
}

/**
 * `POST /docs/ensure` — create `game-design/` when the project has none, then
 * answer with the fresh listing.
 *
 * Separate from `create` because the two make different promises: `create`
 * names a document and writes it, `ensure` only makes the folder and leaves the
 * naming to whoever comes next. A project scaffolded by `cocos create` already
 * has a template document; this is for the projects that predate the page.
 */
function ensureHandler(ctx: WebServerContext, req: IncomingMessage, body: unknown): DesignDocListing {
  const project = requireProject(ctx, req, stringField(body, 'project'))
  if (!ensureDesignDir(project)) {
    throw new WorkbenchHttpError(
      WB_CODES.docsWriteFailed,
      `Could not create the ${DESIGN_DIR}/ directory in ${project}.`,
      { hint: 'Check folder permissions for the project root.', status: 500 },
    )
  }
  try {
    return listDocs(project)
  } catch (error) {
    wire(error)
  }
}

// ---------------------------------------------------------------------------
// Registration.
// ---------------------------------------------------------------------------

/** Parse the request body as JSON, refusing anything else. */
async function readJson(req: IncomingMessage): Promise<unknown> {
  const body = await readBody(req)
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new WorkbenchHttpError(WB_CODES.bodyInvalid, 'The request body must be a JSON object.', {
      hint: 'Send { name: "...", content: "..." } with a JSON content-type.',
      status: 400,
    })
  }
  return body
}

/**
 * Run one branch and turn its throw into the wire envelope.
 *
 * The conversion is the same one `defineRoute` performs, repeated here because
 * these routes cannot use it (see {@link registerDocsRoutes}) but must answer
 * identically.
 */
async function respond<T>(res: ServerResponse, run: () => Promise<T> | T): Promise<void> {
  let data: T
  try {
    data = await run()
  } catch (error) {
    if (error instanceof WorkbenchHttpError) {
      json(res, error.status ?? 200, err(error.code, error.message, error.hint))
      return
    }
    // 原样透传：把 Node 的 errno 改写成「出错了」会丢掉用户唯一能据以行动的那句。
    json(res, 500, err(WB_CODES.internal, error instanceof Error ? error.message : String(error)))
    return
  }
  json(res, 200, { ok: true as const, data })
}

/**
 * Register `/docs` and `/docs/file` once each, serving both methods from one
 * handler.
 *
 * `defineRoute` cannot be used for either: DSH's `webServer.register` keys its
 * table on `(kind, path)` and throws on a second registration of the same path,
 * so a `GET /docs/file` and a `POST /docs/file` as two `defineRoute` calls would
 * leave **both** missing — the throw happens inside the plugin's soft-inject
 * boundary, which logs it and carries on. One registration per path, method
 * dispatch inside the handler, and a 405 that names both served methods.
 *
 * `/docs/create`, `/docs/ensure` and `/docs/delete` are POST-only, so they do
 * use `defineRoute`.
 *
 * @returns a disposer removing every route registered here.
 */
export function registerDocsRoutes(ctx: WebServerContext): () => void {
  const disposers: Array<() => void> = []

  disposers.push(ctx.webServer.register({
    kind: 'exact',
    path: ROUTE_PREFIX + '/docs',
    handler: async (req, res) => {
      if (!requireAdmitted(ctx, req, res)) return
      const method = methodOf(req)
      if (method !== 'GET') {
        json(res, 405, err(WB_CODES.methodNotAllowed, `Method ${method} is not allowed on /docs.`,
          `Use GET ${ROUTE_PREFIX}/docs.`))
        return
      }
      if (!requireLoopback(req, res)) return
      await respond(res, () => listHandler(ctx, req))
    },
  }))

  disposers.push(ctx.webServer.register({
    kind: 'exact',
    path: ROUTE_PREFIX + '/docs/file',
    handler: async (req, res) => {
      if (!requireAdmitted(ctx, req, res)) return
      const method = methodOf(req)
      if (method !== 'GET' && method !== 'POST') {
        json(res, 405, err(WB_CODES.methodNotAllowed, `Method ${method} is not allowed on /docs/file.`,
          `Use GET or POST ${ROUTE_PREFIX}/docs/file.`))
        return
      }
      if (!requireLoopback(req, res)) return
      if (method === 'GET') {
        await respond(res, () => readHandler(ctx, req))
        return
      }
      await respond(res, async () => writeHandler(ctx, req, await readJson(req)))
    },
  }))

  disposers.push(defineRoute(ctx, {
    path: '/docs/create',
    method: 'POST',
    run: async (req) => ({ ok: true as const, data: createHandler(ctx, req, await readJson(req)) }),
  }))

  disposers.push(defineRoute(ctx, {
    path: '/docs/ensure',
    method: 'POST',
    run: async (req) => ({ ok: true as const, data: ensureHandler(ctx, req, await readJson(req)) }),
  }))

  disposers.push(defineRoute(ctx, {
    path: '/docs/delete',
    method: 'POST',
    run: async (req) => ({ ok: true as const, data: deleteHandler(ctx, req, await readJson(req)) }),
  }))

  disposers.push(defineRoute(ctx, {
    path: '/docs/rename',
    method: 'POST',
    run: async (req) => ({ ok: true as const, data: renameHandler(ctx, req, await readJson(req)) }),
  }))

  disposers.push(defineRoute(ctx, {
    path: '/docs/copy',
    method: 'POST',
    run: async (req) => ({ ok: true as const, data: copyHandler(ctx, req, await readJson(req)) }),
  }))

  return () => {
    for (const dispose of disposers) {
      try {
        dispose()
      } catch {
        // 一个已经自己注销的路由不该拦住其余的。
      }
    }
  }
}
