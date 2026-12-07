/**
 * One answer to "which project does this call act on?".
 *
 * Every tool that takes an optional `project` used to answer that question its
 * own way, and two of them (`cocos_build`, `cocos_preview`) never asked the MCP
 * service — so `cocos_create` then `cocos_build` failed with "No Cocos project
 * is selected" even though `cocos_create` had just announced the project as the
 * session default. The MCP tools worked only because `McpService.#projectFor`
 * did the fallback internally.
 *
 * Precedence, highest first:
 *
 * 1. the `project` argument of this call;
 * 2. the **workspace**'s remembered selection — 见 `workbench/project-selection.ts`。
 *    这一层是本模块存在的第二个理由：项目选择曾经是进程级单例，导致 A 工作区打开的
 *    项目在 B 工作区的面板里显示成「当前项目」。记录里还可能是 `null`，意思是
 *    「这个工作区明确没有打开项目」，那必须在这里停住：继续往下走就会拿另一个工作区的
 *    项目顶上，而那正是这次要修掉的 bug。
 * 3. `config.projectPath` from the environment resolver — the **explicit** default
 *    written in the plugin config, which is the same for every workspace by design;
 * 4. the MCP service's session default, for a caller that names no workspace at all.
 *
 * 第 4 层只在**调用方说不出工作区**时生效（没有 `exec.agent` 的验证脚本、非 agent 宿主）。
 * 它不能给一个说得出工作区的调用兜底：`cocos_create` 与 `POST /project` 都往那里写过，
 * 那是**运行时选择**，一旦被别的工作区读到就是这次的 bug。
 *
 * @module dsh-cocos-workbench/tools/project
 */

import { isAbsolute } from 'node:path'

import { environmentDefaults } from '../env/resolver.js'
import { workspaceKey } from '../gating/store.js'
import { getMcpService, hasMcpService } from '../mcp.js'
import { PROCESS_SCOPE, selectionOf } from '../workbench/project-selection.js'

/**
 * 把一个路径归一化成工作区键。
 *
 * **必须**转调 `gating/store.ts` 的 `workspaceKey()`，不能自己写一份等价的字符串处理：
 * 面板侧（`workspaceKeyOfSession`）用它算键并写入记录，工具侧（`workspaceKeyOfAgent`）
 * 用这个函数读同一条记录。两份实现只要在 `normalize()` 这一步有差别（`..`、重复分隔符、
 * 尾斜杠），同一个会话在两边就是两个键，写进去的项目工具永远读不到——而那种失败是静默的。
 *
 * 早先这里有一份手写实现，注释说「为了不让工具层依赖 gating」，那个理由不成立：
 * `gating/store.ts` 顶层只 import `node:fs` / `node:path` / `env/profile.js`，`workspaceKey()`
 * 是纯函数，读 profile 目录的是同模块的另一个函数，只在被调用时执行。没有循环依赖，
 * 也没有额外的 I/O。
 */
export function normalizeWorkspaceKey(path: string): string {
  return workspaceKey(path)
}

/**
 * 从一个 agent 上取工作区键。
 *
 * 工具的 `execute(args, exec)` 里 `exec.agent` 是唯一能拿到会话的地方；会话头上的
 * `cwd` 就是工作区，与 `gating/gate.ts` 和 `activity.ts` 读的是同一个字段。
 * 拿不到就返回 `undefined`，解析于是退回进程级默认值。
 *
 * @param agent — `exec.agent`，可能缺席（验证脚本、非 agent 宿主）。
 */
export function workspaceKeyOfAgent(agent: unknown): string | undefined {
  if (typeof agent !== 'object' || agent === null) return undefined
  const cwd = (agent as { session?: { header?: { cwd?: unknown } } }).session?.header?.cwd
  if (typeof cwd !== 'string' || cwd === '') return undefined
  return normalizeWorkspaceKey(cwd)
}

/**
 * Resolve the project for one tool call, or `undefined` when nothing was chosen.
 *
 * @param requested — the call's own `project` argument, if it had one.
 * @param workspace — 归一化后的工作区键；给了就只在这个工作区的记录里找默认值。
 *   缺席时退回进程级默认值，与改造前的行为一致。
 */
export function resolveProjectPath(requested: string | undefined, workspace?: string): string | undefined {
  // 显式参数永远最高：它是一次调用的意图，不受任何记录影响。
  if (requested !== undefined && requested.trim() !== '') {
    return isAbsolute(requested) ? requested : undefined
  }

  const key = workspace ?? PROCESS_SCOPE
  const remembered = selectionOf(key)
  // `null` 是「这个工作区明确没有项目」，必须停住。
  if (remembered === null) return undefined
  if (remembered !== undefined) return isAbsolute(remembered) ? remembered : undefined

  // 有工作区上下文但没有记录：只认配置文件里的显式默认（它对每个工作区都一样，
  // 不构成串扰），绝不认运行时写进去的 MCP default——那是别的会话的选择。
  if (workspace !== undefined) {
    const configured = environmentDefaults().projectPath
    if (configured === undefined || configured.trim() === '' || !isAbsolute(configured)) return undefined
    return configured
  }

  // 没有工作区上下文（旧壳、curl、拿不到 `exec.agent` 的工具调用）：保持改造前的链路，
  // 进程级 MCP default 优先，其次配置文件。
  let session: string | undefined
  if (hasMcpService()) {
    try {
      session = getMcpService().defaultProjectPath
    } catch {
      // The service exists but is disposed mid-call; fall through to config.
      session = undefined
    }
  }

  const candidate = session ?? environmentDefaults().projectPath
  // 相对路径一律当作"没有项目"：它会被按进程工作目录解析，而 DSH 的工作目录取决于怎么启动，
  // 解析出来的多半不是调用方想要的那个项目。
  if (candidate === undefined || candidate.trim() === '' || !isAbsolute(candidate)) return undefined
  return candidate
}

/** The message to return when {@link resolveProjectPath} found nothing. */
export const NO_PROJECT_REASON =
  'No Cocos project is selected, or `project` was not an absolute path. Pass `project` with an absolute '
  + 'path, run `cocos_create` first (it makes the project the session default), or set `projectPath` in the '
  + 'dsh-cocos-workbench plugin config.'
