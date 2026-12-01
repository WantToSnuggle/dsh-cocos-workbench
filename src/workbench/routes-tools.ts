/**
 * `POST /tools` 与 `POST /engine/stop`：工作台里那个开关的 Host 半。
 *
 * 三件事只在这里决定：
 *
 * - **哪个工作区。** 请求带的是会话 id（`sid`），不是路径：工作区由会话头上的 `cwd` 决定，
 *   客户端说了不算。解析不了就回 `tools.no-workspace`（409），**不退回宿主默认目录**——
 *   那会让「给工作区 A 开」悄悄变成「给 dsh-web 进程目录开」。
 * - **写完立刻重算。** `gate.setWorkspaceEnabled()` 会对所有已知 agent 重算，所以同一工作区
 *   的其它会话在下一步就看到新工具表；这里不直接碰 `restrict()`。
 * - **停止引擎与开关无关。** 关掉开关只是遮挡工具（便宜、随时切），不杀进程；要杀进程走
 *   `POST /engine/stop`，代价是下一次需要引擎的调用要冷启动。
 *
 * @module dsh-cocos-workbench/workbench/routes-tools
 */

import { describeReclaim, reclaimEngines } from '../reclaim.js'
import type { Gate } from '../gating/gate.js'
import { workspaceKey } from '../gating/store.js'
import { getPreviewManager } from '../preview/manager.js'
import {
  defineRoute,
  readBody,
  statePayload,
  WorkbenchHttpError,
  type WebServerContext,
} from './routes.js'
import { sidFromQuery, softService, type SessionsLike } from './routes-project.js'
import {
  WB_CODES,
  type WorkbenchEngineStopView,
  type WorkbenchState,
  type WorkbenchToolsView,
} from './types.js'

/** 会话 → 工作区的解析结果：要么有键，要么有面板能原样显示的原因。 */
export type WorkspaceResolution =
  | { readonly key: string; readonly cwd: string }
  | { readonly key: null; readonly cwd: null; readonly reason: string }

/** `noWorkspace` 时给用户的下一步。 */
const NO_WORKSPACE_HINT = 'Open a conversation in this workspace, then switch again from the Cocos workbench.'

function noWorkspace(reason: string): WorkspaceResolution {
  return { key: null, cwd: null, reason }
}

/**
 * 一个会话所属的工作区。
 *
 * 读的是会话头上的 `cwd`，与 gate 对 agent 做的事完全一样，所以面板显示的状态和模型
 * 实际拿到的工具表不可能对不上。每一步都可能缺席（没有 `sessions` 服务、sid 已失效、
 * 头上没有 `cwd`），缺席时给出原因而不是猜一个目录。
 */
export function workspaceOfSession(ctx: WebServerContext, sid: string | undefined): WorkspaceResolution {
  if (sid === undefined) {
    return noWorkspace('The request carries no session id, so there is no workspace to resolve.')
  }
  const sessions = softService<SessionsLike>(ctx, 'sessions')
  if (sessions === undefined || typeof sessions.get !== 'function') {
    return noWorkspace('This host exposes no session store, so the workspace of a session cannot be resolved.')
  }
  let session: unknown
  try {
    session = sessions.get(sid)
  } catch (error) {
    return noWorkspace(`The session lookup failed: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (session === undefined || session === null) {
    return noWorkspace(`No session has the id "${sid}".`)
  }
  const cwd = (session as { header?: { cwd?: unknown } }).header?.cwd
  if (typeof cwd !== 'string' || cwd === '') {
    return noWorkspace(`Session "${sid}" records no working directory.`)
  }
  return { key: workspaceKey(cwd), cwd }
}

/**
 * 画开关需要的一切，由 Host 一次算好。
 *
 * @param gate - gate 句柄：记录与配置默认值都从它读。
 * @param sid - 会话 id；`undefined` 时返回 `null`，面板据此收起开关。
 */
export function toolsViewFor(ctx: WebServerContext, gate: Gate, sid: string | undefined): WorkbenchToolsView | null {
  if (sid === undefined) return null
  const workspace = workspaceOfSession(ctx, sid)
  if (workspace.key === null) {
    return { enabled: false, workspace: null, cwd: null, source: 'config', persisted: gate.isPersisted(), reason: workspace.reason }
  }
  const recorded = gate.workspaceEnabled(workspace.key)
  return {
    enabled: recorded === undefined ? gate.defaultMode() === 'visible' : recorded,
    workspace: workspace.key,
    cwd: workspace.cwd,
    source: recorded === undefined ? 'config' : 'workspace',
    persisted: gate.isPersisted(),
  }
}

/** 请求体里的 `sid`，空白当缺席。 */
function sidOf(fields: Record<string, unknown>): string | undefined {
  const value = fields['sid']
  if (typeof value !== 'string' || value.trim() === '') return undefined
  return value.trim()
}

/**
 * 注册两条路由。
 *
 * @param gate - `apply()` 里建好的 gate；开关的写入只经它。
 * @returns 移除两条路由的 disposer。
 */
export function registerToolsRoutes(ctx: WebServerContext, gate: Gate): () => void {
  const disposeSwitch = defineRoute<WorkbenchState>(ctx, {
    method: 'POST',
    path: '/tools',
    run: async (req) => {
      const body = await readBody(req)
      if (typeof body !== 'object' || body === null || Array.isArray(body)) {
        throw new WorkbenchHttpError(WB_CODES.bodyInvalid, 'The request body must be a JSON object.', {
          hint: 'Send { sid: "<session id>", enabled: true | false }.',
          status: 400,
        })
      }
      const fields = body as Record<string, unknown>
      const enabled = fields['enabled']
      if (typeof enabled !== 'boolean') {
        throw new WorkbenchHttpError(
          WB_CODES.bodyInvalid,
          `"enabled" must be a boolean; got ${enabled === undefined ? 'nothing' : JSON.stringify(enabled)}.`,
          { hint: 'Send true or false.', status: 400 },
        )
      }

      // 先解析再写：工作区解析不了时一个字节都不能动，否则「没开成」会被记到别的工作区头上。
      const sid = sidOf(fields)
      const workspace = workspaceOfSession(ctx, sid)
      if (workspace.key === null) {
        throw new WorkbenchHttpError(WB_CODES.toolsNoWorkspace, workspace.reason, {
          hint: NO_WORKSPACE_HINT,
          status: 409,
        })
      }

      gate.setWorkspaceEnabled(workspace.key, enabled)
      // 关掉开关的同时收掉预览（进程内的 HTTP 服务，便宜）：关闭态不再画预览，留着就是
      // 一个面板看不见、资源一变还自动重建的孤儿。只靠面板自己收不够——面板刷新后不记得
      // 有这个预览。守护进程不在这里动，那仍是 `POST /engine/stop` 的事。
      if (!enabled) await getPreviewManager()?.stop()
      // 响应就是新的 `/state`：面板拿到即可画，不必再拉一次。
      return { ok: true as const, data: await statePayload(ctx, gate, sid) }
    },
  })

  const disposeStop = defineRoute<WorkbenchEngineStopView>(ctx, {
    method: 'POST',
    path: '/engine/stop',
    run: async () => {
      const report = await reclaimEngines()
      return {
        ok: true as const,
        data: {
          daemons: report.daemons,
          previews: report.previews,
          blockedBy: [...report.blockedBy],
          text: describeReclaim(report),
        },
      }
    },
  })

  return () => {
    disposeSwitch()
    disposeStop()
  }
}
