/**
 * 项目切换时的预览清理。
 *
 * 放在这里而不是 `project-selection.ts`：那个模块是纯数据表（一张 Map + 几个存取函数），
 * 一旦它 import 预览管理器，纯数据模块就反向依赖了预览子系统，而预览管理器又依赖构建
 * 管理器、活动追踪和资源监听——整条链都会被拖进任何只想读「当前项目是哪个」的调用方。
 *
 * 规则只有一条，但两个入口（`POST /project` 和 `cocos_create`）必须完全一致：
 * **只收掉没有任何工作区记着的预览**。判据取全进程，不取当前工作区——A 工作区正在看的
 * 预览，不该因为 B 工作区切了一次项目就消失。
 *
 * @module dsh-cocos-workbench/workbench/preview-lifecycle
 */

import { normalize } from 'node:path'

import { getPreviewManager } from '../preview/manager.js'
import { selectedProjects } from './project-selection.js'

/** Case-insensitive, separator-normalised comparison for Windows paths. */
export function samePath(a: string, b: string): boolean {
  return normalize(a).toLowerCase() === normalize(b).toLowerCase()
}

/**
 * 收掉「已经没有任何工作区记着」的预览。
 *
 * 早先 `cocos_create` 调的是 `stopExcept(projectPath)`——「除它以外全关」是进程级语义，
 * 一次创建就能关掉别的工作区的预览。这个函数是那条路径的正确版本。
 *
 * @returns 关掉的预览数量。
 */
export async function stopUnusedPreviews(): Promise<number> {
  const manager = getPreviewManager()
  if (manager === undefined) return 0
  const stillUsed = selectedProjects()
  let stopped = 0
  for (const status of manager.list()) {
    const used = stillUsed.some(path => samePath(path, status.projectPath))
    if (!used) stopped += await manager.stop(status.projectPath, status.platform)
  }
  return stopped
}
