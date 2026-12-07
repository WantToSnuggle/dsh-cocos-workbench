/**
 * 工作区级的「当前项目」。
 *
 * 以前这个选择是三处**进程级单例**：`routes.ts` 的 `sessionState`、`McpService` 的
 * `#defaultProjectPath`、以及环境解析器的 `defaults.projectPath`。于是「在 game 工作区
 * 打开了一个项目」就等于「整个进程都打开了那个项目」：换到别的工作区开会话、打开工作台，
 * 看到的是 A 工作区的项目，连「新建项目」页都进不去。用户的原话是「各个工作区要隔离，
 * 不能我在处理 A 工作区的项目，B 工作区的打开界面受影响」。
 *
 * 这个模块把那份状态从「进程」降到「工作区」：键是 `workspaceKey(session.header.cwd)`，
 * 与工具开关（`gating/store.ts`）和活动追踪（`activity.ts`）用的是同一套归一化规则，
 * 所以「面板认为的工作区」和「gate 认为的工作区」不可能对不上。
 *
 * 三条约定：
 *
 * 1. **内存表，不落盘。** 项目选择本来就是会话内存（见 `routes-project.ts` 的文件头），
 *    重启后回到 `config.projectPath`。落盘会把「这次打开的项目」变成永久配置，而用户
 *    从来没有要求过这个。
 * 2. **工作区键缺席时不猜。** 解析不出会话或 `cwd` 就返回 `undefined`，让调用方退回
 *    进程默认值；拿一个随便的目录顶上会让面板显示一个用户没打开过的项目。
 * 3. **子 agent 与父同键。** 会话头上的 `cwd` 父子相同，所以这条规则天然一致。
 *
 * @module dsh-cocos-workbench/workbench/project-selection
 */

import { workspaceKey } from '../gating/store.js'

/** 一个工作区记住的项目选择。`null` 表示「这个工作区明确没有项目」。 */
export type Selection = string | null

/**
 * 解析不出工作区时的保留键。
 *
 * 不带 `sid` 的请求（旧壳、`curl`、工具层拿不到 `exec.agent`）回到「全进程一份」的
 * 旧语义，而不是「什么都没记住」——否则这些调用方点一次项目，下一次请求就丢了。
 * 空串不会和任何真实工作区键冲突：`workspaceKey()` 的产物至少有一个字符。
 */
export const PROCESS_SCOPE = ''

/**
 * 工作区 → 当前项目。
 *
 * 值用 `Selection` 而不是 `string | undefined`：`undefined`（没有记录）与 `null`
 * （这个工作区明确没有项目）是两件事，前者要退回进程默认值，后者不能退——
 * 否则「在 B 工作区点了新建项目」会立刻被 A 工作区的默认值顶掉。
 */
const selections = new Map<string, Selection>()

/**
 * 读一个工作区的项目选择。
 *
 * @param key — 已归一化的工作区键；`undefined` 表示解析不出来。
 * @returns 记录的项目、`null`（明确没有）、或 `undefined`（没有记录）。
 */
export function selectionOf(key: string | undefined): Selection | undefined {
  if (key === undefined) return undefined
  return selections.get(key)
}

/** 记下一个工作区的项目选择。`null` 表示这个工作区没有打开任何项目。 */
export function rememberSelection(key: string, projectPath: Selection): void {
  selections.set(key, projectPath)
}

/** 忘掉一个工作区的选择（工作区被删掉、或测试要复位时用）。 */
export function forgetSelection(key: string): void {
  selections.delete(key)
}

/** 忘掉所有选择。测试用；生产路径上没有调用点。 */
export function forgetAllSelections(): void {
  selections.clear()
}

/**
 * 所有工作区当前记着的项目。
 *
 * 切项目时要收掉「已经没人看的预览」，而「没人看」现在的判据是**没有任何工作区**记着它。
 * 只看当前工作区是不够的：A 工作区的项目可能正在被 A 看着，B 工作区切项目不该把它关掉。
 */
export function selectedProjects(): string[] {
  const out: string[] = []
  for (const value of selections.values()) {
    if (value !== null && !out.includes(value)) out.push(value)
  }
  return out
}

/**
 * 一个会话属于哪个工作区。
 *
 * 与 `routes-tools.ts` 的 `workspaceOfSession()` 同一套判据，但这里只要键、不要原因：
 * 调用方（`statePayload`、各路由的项目解析）拿到 `undefined` 时退回进程默认值，
 * 而不是给用户看一段解释——那段解释由开关面板负责。
 *
 * @param ctx — 带 `sessions` 服务的宿主上下文。
 * @param sid — 会话 id。
 */
export function workspaceKeyOfSession(
  ctx: { get?: (name: string) => unknown },
  sid: string | undefined,
): string | undefined {
  if (sid === undefined || sid === '') return undefined
  let sessions: { get?: (id: string) => unknown } | undefined
  try {
    sessions = ctx.get?.('sessions') as { get?: (id: string) => unknown } | undefined
  } catch {
    return undefined
  }
  if (sessions === undefined || typeof sessions.get !== 'function') return undefined
  let session: unknown
  try {
    session = sessions.get(sid)
  } catch {
    return undefined
  }
  if (session === undefined || session === null) return undefined
  const cwd = (session as { header?: { cwd?: unknown } }).header?.cwd
  if (typeof cwd !== 'string' || cwd === '') return undefined
  return workspaceKey(cwd)
}
