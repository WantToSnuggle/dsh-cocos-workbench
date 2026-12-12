/**
 * 场景页的三条路由：`GET /scene/list`、`GET /scene/tree`、`POST /scene/select`。
 *
 * 和 `routes-assets.ts` 一样，这一层只做三件事：读参数、解析项目、把
 * {@link SceneError} 翻成 {@link WorkbenchHttpError}。路径闸、解析和建树都在
 * {@link readSceneTree} 里；信封、方法闸和 loopback 闸在 `defineRoute` 里。
 * 这样 `routes.ts` 那张 code→status 表仍然是唯一的 400 / 404 / 413 决定点。
 *
 * @module dsh-cocos-workbench/workbench/routes-scene
 */

import type { IncomingMessage } from 'node:http'

import { NO_PROJECT_REASON, resolveProjectPath } from '../tools/project.js'
import {
  rememberSceneSelection,
  sceneSelectionOf,
  workspaceKeyOfSession,
} from './project-selection.js'
import { defineRoute, readBody, WorkbenchHttpError, type WebServerContext } from './routes.js'
import { sidFromQuery } from './routes-project.js'
import { listScenes, readSceneTree, SceneError, type SceneList, type SceneTree } from './scene.js'
import { WB_CODES } from './types.js'

/** 三条路由都读的查询参数。 */
interface SceneQuery {
  /** 绝对项目路径；省略时用会话默认项目。 */
  project?: string
  /** 相对项目根的路径，例如 `assets/Main.scene`。 */
  path?: string
  /** `'1'` 时跳过缩略图索引缓存（「重新读取」按钮用）。 */
  fresh?: string
}

/**
 * 读 `?project=` 与 `?path=`。
 *
 * 空白 `project` 当缺席处理，理由和 `routes-assets.ts` 的 `queryOf` 一致：
 * `?project=%20` 就是面板上空输入框发出的内容，把它当路径解析会让「用默认
 * 项目」在用户最需要它的时候失效。
 */
function queryOf(req: IncomingMessage): SceneQuery {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1')
  const project = url.searchParams.get('project')
  const path = url.searchParams.get('path')
  const fresh = url.searchParams.get('fresh')
  return {
    ...(project === null || project.trim() === '' ? {} : { project }),
    ...(path === null ? {} : { path }),
    ...(fresh === '1' ? { fresh } : {}),
  }
}

/**
 * 解析这次请求的项目，解析不出就抛 `no-project`（409）。
 *
 * 按会话所属工作区解析：A 工作区选中的项目不能被 B 工作区的场景页读到。
 */
function requireProject(ctx: WebServerContext, req: IncomingMessage, requested: string | undefined): string {
  const workspace = workspaceKeyOfSession(ctx, sidFromQuery(req))
  const project = resolveProjectPath(requested, workspace)
  if (project === undefined) {
    throw new WorkbenchHttpError(
      WB_CODES.noProject,
      'No Cocos project is selected.',
      { hint: NO_PROJECT_REASON },
    )
  }
  return project
}

/** 把 {@link SceneError} 换成带 code 的 HTTP 层错误，其余原样抛出。 */
function asHttpError(error: unknown): never {
  if (error instanceof SceneError) {
    throw new WorkbenchHttpError(error.code, error.message, {
      ...(error.hint === undefined ? {} : { hint: error.hint }),
    })
  }
  throw error
}

// ---------------------------------------------------------------------------
// GET /scene/list
// ---------------------------------------------------------------------------

/**
 * 列出项目里所有 `.scene`，连同「上次看的是哪个」。
 *
 * 选中项由服务端返回而不是客户端自己存：它按工作区记在
 * `project-selection.ts` 里，刷新页面不该丢（验收第 7 条）。
 */
function registerListRoute(ctx: WebServerContext): () => void {
  return defineRoute<SceneList>(ctx, {
    method: 'GET',
    path: '/scene/list',
    run: (req) => {
      const query = queryOf(req)
      try {
        const projectRoot = requireProject(ctx, req, query.project)
        const selected = sceneSelectionOf(workspaceKeyOfSession(ctx, sidFromQuery(req)), projectRoot)
        return { ok: true as const, data: listScenes({ projectRoot, selected }) }
      } catch (error) {
        asHttpError(error)
      }
    },
  })
}

// ---------------------------------------------------------------------------
// GET /scene/tree
// ---------------------------------------------------------------------------

/** 读一个场景 / 预制体，返回展开好的节点树。 */
function registerTreeRoute(ctx: WebServerContext): () => void {
  return defineRoute<SceneTree>(ctx, {
    method: 'GET',
    path: '/scene/tree',
    run: (req) => {
      const query = queryOf(req)
      try {
        return {
          ok: true as const,
          data: readSceneTree({
            projectRoot: requireProject(ctx, req, query.project),
            path: query.path,
            // ?fresh=1 绕过缩略图索引缓存：「重新读取」按钮要的是磁盘现在的样子。
            fresh: query.fresh === '1',
          }),
        }
      } catch (error) {
        asHttpError(error)
      }
    },
  })
}

// ---------------------------------------------------------------------------
// POST /scene/select
// ---------------------------------------------------------------------------

/**
 * 记住这个工作区在这个项目里看的是哪个场景。
 *
 * 走 POST 而不是把 `?path=` 挂到 `/scene/list` 上：`/scene/list` 是只读的，
 * 一个 GET 顺手改服务端状态会让缓存、重放和「刷新一下」都变成写操作。
 *
 * 只存路径，不校验文件是否还在——`listScenes` 会做那件事，一个已经不存在的
 * 记录会自动退化成「没选过」。
 */
function registerSelectRoute(ctx: WebServerContext): () => void {
  return defineRoute<{ path: string }>(ctx, {
    method: 'POST',
    path: '/scene/select',
    run: async (req) => {
      const query = queryOf(req)
      const projectRoot = requireProject(ctx, req, query.project)
      const body = await readBody(req)
      const record = typeof body === 'object' && body !== null && !Array.isArray(body)
        ? body as Record<string, unknown>
        : {}
      const path = typeof record.path === 'string' ? record.path.trim() : ''
      if (path === '') {
        throw new WorkbenchHttpError(WB_CODES.bodyInvalid, 'The request body must carry a non-empty "path".', {
          hint: 'Send { "path": "assets/Main.scene" } — the value /scene/list returns for each scene.',
          status: 400,
        })
      }
      rememberSceneSelection(workspaceKeyOfSession(ctx, sidFromQuery(req)), projectRoot, path)
      return { ok: true as const, data: { path } }
    },
  })
}

/**
 * 注册场景页的三条路由。
 *
 * 每条各自 `defineRoute`，一个路径只注册一次：同一路径注册两次会让宿主静默
 * 覆盖前一个处理器，症状是其中一条 404 而日志里什么都没有。所以装到一半失败
 * 时先收掉已经装上的那些，否则调用方以为整组没装上，宿主里却留着半个组。
 */
export function registerSceneRoutes(ctx: WebServerContext): () => void {
  const disposers: Array<() => void> = []
  try {
    disposers.push(registerListRoute(ctx))
    disposers.push(registerTreeRoute(ctx))
    disposers.push(registerSelectRoute(ctx))
  } catch (error) {
    for (const dispose of disposers) {
      try {
        dispose()
      } catch {
        // 已经自己注销掉的处理器不该挡住剩下的清理。
      }
    }
    throw error
  }
  return () => {
    for (const dispose of disposers) {
      try {
        dispose()
      } catch {
        // 同上。
      }
    }
  }
}
