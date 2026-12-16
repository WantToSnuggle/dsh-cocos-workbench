/**
 * 方案A：由插件宿主进程拉起一个独立子进程，弹出 Windows 原生“选择文件夹”
 * 对话框，并把初始目录定位到当前会话的工作区。
 *
 * 子进程只负责 COM 对话框，结果通过 IPC 回传，因此阻塞的 Show 不会卡住宿主
 * 事件循环。任何一步不可用（非 Windows、找不到宿主自带的 koffi、子进程启动
 * 或运行失败）都返回 supported:false，由客户端退回应用内目录浏览弹窗。
 *
 * @module dsh-cocos-workbench/workbench/native-picker
 */

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 一次原生目录选择的结果。 */
export interface NativePickOutcome {
  /** 宿主是否具备弹出系统目录选择器的能力（false 时客户端回退应用内弹窗）。 */
  readonly supported: boolean
  /** 用户选中的目录；取消时为 null。 */
  readonly path: string | null
  /** supported 为 false 时的原因，便于排查。 */
  readonly reason?: string
}

const WORKER_PATH = fileURLToPath(new URL('./native-picker-worker.js', import.meta.url))

/** 按可靠性从高到低列出可能藏着 koffi 的绝对路径。 */
function candidateKoffiPaths(): string[] {
  const found: string[] = []
  const push = (value: string | null | undefined): void => {
    if (typeof value === 'string' && value.length > 0 && !found.includes(value)) found.push(value)
  }
  // 插件自身的解析链（profile 的 node_modules 可能提升过 koffi）。
  try {
    push(createRequire(import.meta.url).resolve('koffi'))
  } catch {
    // 继续找宿主自带的 koffi。
  }
  // 宿主入口（cli.js）的解析链：DSH 自带 koffi，插件无需声明原生依赖。
  const entry = process.argv[1]
  if (typeof entry === 'string' && entry.length > 0) {
    try {
      push(createRequire(resolve(entry)).resolve('koffi'))
    } catch {
      // 继续。
    }
  }
  // Electron 运行时的资源目录（桌面宿主里 argv[1] 可能不是 JS 文件）。
  const resources = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
  if (typeof resources === 'string' && resources.length > 0) {
    push(join(resources, 'app.asar', 'dsh', 'node_modules', 'koffi', 'index.cjs'))
    push(join(resources, 'app', 'dsh', 'node_modules', 'koffi', 'index.cjs'))
  }
  return found
}

/** 定位宿主自带的 koffi；找不到返回 null。 */
export function resolveKoffiPath(): string | null {
  for (const candidate of candidateKoffiPaths()) {
    if (existsSync(candidate)) return candidate
  }
  return null
}

/**
 * 弹出系统“选择文件夹”对话框。
 * @param initialDir - 对话框打开时定位到的目录（通常是当前会话的工作区）。
 * @param title - 对话框标题。
 * @returns supported=false 表示本宿主用不了系统对话框，调用方应回退应用内弹窗。
 */
export function pickNativeFolder(initialDir: string | null, title: string): Promise<NativePickOutcome> {
  if (process.platform !== 'win32') {
    return Promise.resolve({ supported: false, path: null, reason: '原生目录选择器仅支持 Windows。' })
  }
  const koffiPath = resolveKoffiPath()
  if (koffiPath === null) {
    return Promise.resolve({ supported: false, path: null, reason: '未找到宿主自带的 koffi，无法弹出系统对话框。' })
  }
  // SHCreateItemFromParsingName 不认正斜杠路径：先规范成 Windows 本机路径再交给子进程。
  const startDir = typeof initialDir === 'string' && initialDir.trim().length > 0 ? resolve(initialDir) : null

  return new Promise<NativePickOutcome>((resolvePromise) => {
    let settled = false
    const finish = (outcome: NativePickOutcome): void => {
      if (settled) return
      settled = true
      resolvePromise(outcome)
    }

    let child
    try {
      child = spawn(process.execPath, [WORKER_PATH], {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', DSH_COCOS_KOFFI: koffiPath },
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        windowsHide: true,
      })
    } catch (error) {
      finish({
        supported: false,
        path: null,
        reason: `无法启动系统选择器进程：${error instanceof Error ? error.message : String(error)}`,
      })
      return
    }

    child.on('message', (message: unknown) => {
      if (message === null || typeof message !== 'object') return
      const msg = message as { kind?: unknown; path?: unknown; message?: unknown }
      if (msg.kind === 'done') {
        finish({ supported: true, path: typeof msg.path === 'string' && msg.path.length > 0 ? msg.path : null })
      } else if (msg.kind === 'error') {
        finish({ supported: false, path: null, reason: typeof msg.message === 'string' ? msg.message : '系统目录选择器出错。' })
      }
      // 'showing' 只是状态通知，不需要处理。
    })
    child.on('error', (error) => {
      finish({ supported: false, path: null, reason: `系统选择器进程出错：${error.message}` })
    })
    child.on('exit', (code, signal) => {
      finish({ supported: false, path: null, reason: `系统选择器进程提前退出（code=${String(code)}, signal=${String(signal)}）。` })
    })
    child.send({ title, initialDir: startDir }, (error) => {
      if (error) finish({ supported: false, path: null, reason: `无法向系统选择器进程发送参数：${error.message}` })
    })
  })
}
