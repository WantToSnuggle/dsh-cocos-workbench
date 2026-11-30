/**
 * 工作区级工具开关的持久记录。
 *
 * 开关是「这个工作区要不要 Cocos 工具」的属性，所以要跨会话、跨进程重启存在——这是它取代
 * 按会话的 WeakMap ledger 的全部理由。记录落在 `<profile>/cocos-switch.json`，按规范化后的
 * 工作区路径分键；文件里没有的工作区跟随 `config.hidden`。
 *
 * 四条约定，每条对应一种已经踩过或可预见的事故：
 *
 * 1. **目录先问宿主，再退回环境变量。** `DSH_PROFILE_DIR` / `DSH_PROFILE` 是宿主
 *    （`ctx.shellEnv`）注入到每次 *shell 调用*里的，宿主主进程的 `process.env` 里不一定有；
 *    `ctx.get('profileContext').dir` 才是宿主自己持有的 profile 目录。
 * 2. **一个实例一份记录。** 状态放在 `createWorkspaceStore()` 的闭包里而不是模块级：每个
 *    gate 在第一次用到时读一次文件，所以「写入 → 新实例 → 仍然生效」就是持久化的证明，
 *    测试不需要重置钩子，多个插件实例也不会串。
 * 3. **内存先生效，磁盘尽量跟上。** 写不进磁盘（目录不可写、没有 profile 目录）时开关在
 *    本进程内照常工作，只是 `isPersisted()` 为 `false`——面板据此提示「重启后会丢失」，
 *    而不是让开关整个失效。
 * 4. **读不懂的文件当空的，但不静默。** 损坏的 JSON 不值得让所有会话起不来，但要留一条
 *    warning，否则「所有工作区都回到了默认」看起来就像插件坏了。
 *
 * @module dsh-cocos-workbench/gating/store
 */

import { readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, normalize } from 'node:path'

import { profileDirectory } from '../env/profile.js'

/** 记录文件名，相对 profile 目录。 */
export const SWITCH_FILE_NAME = 'cocos-switch.json'

/** 文档格式版本；字段或语义变化时递增。 */
const SWITCH_VERSION = 1

/** 一份持久记录。 */
export interface WorkspaceStore {
  /** 读一个工作区的显式记录；`undefined` 表示未记录，跟随 `config.hidden`。 */
  lookup(key: string): boolean | undefined
  /** 记录（或改写）一个工作区，并尽量落盘。 */
  write(key: string, enabled: boolean): void
  /** 记录文件的位置；`null` 表示找不到 profile 目录，只在内存里。 */
  readonly file: string | null
  /** 写入是否会跨重启保留。没有目录、或最近一次写入失败时为 `false`。 */
  isPersisted(): boolean
}

/** `createWorkspaceStore()` 的入参。 */
export interface StoreOptions {
  /** 插件上下文，只用来读宿主的 `profileContext` 服务；测试宿主可以没有它。 */
  readonly ctx?: { get?: (name: string) => unknown }
  /** 警告的去处；不传则静默。 */
  readonly warn?: (message: string) => void
}

/**
 * 把一个目录路径变成记录文件里的键。
 *
 * 与 `workbench/routes.ts` 的 `samePath` 同一条规则：分隔符、尾斜杠、大小写都不影响身份。
 * 大小写必须折叠——实测同一个工作区的会话头里盘符既有 `E:\` 也有 `e:\`，不折叠就是两个键。
 */
export function workspaceKey(path: string): string {
  return normalize(path).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

/** 宿主的 profile 目录：先问 `profileContext`，再退回环境变量。 */
function resolveDirectory(ctx: StoreOptions['ctx']): string | null {
  try {
    const profile = typeof ctx?.get === 'function'
      ? (ctx.get('profileContext') as { dir?: unknown } | undefined)
      : undefined
    const dir = profile?.dir
    if (typeof dir === 'string' && dir.trim() !== '') return dir
  } catch {
    // 宿主没有这个服务，或它的可用性判定抛了：环境变量那条路还在下面。
  }
  return profileDirectory().path
}

/** 去掉会让 `JSON.parse` 失败的 UTF-8 BOM。 */
function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

/** 错误的文本形式，用于 warning。 */
function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 读磁盘上的文档；读不到、读不懂都返回空记录并（必要时）留一条 warning。 */
function load(file: string, warn: (message: string) => void): Map<string, boolean> {
  const entries = new Map<string, boolean>()

  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    // ENOENT 是正常的初始状态：还没有任何工作区开过，不必警告。
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      warn(`could not read ${file}: ${describe(error)}`)
    }
    return entries
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(stripBom(text)) as unknown
  } catch (error) {
    warn(`${file} is not valid JSON and was ignored: ${describe(error)}`)
    return entries
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    warn(`${file} does not contain a JSON object and was ignored.`)
    return entries
  }

  const workspaces = (parsed as { workspaces?: unknown }).workspaces
  if (workspaces === undefined) return entries
  if (workspaces === null || typeof workspaces !== 'object' || Array.isArray(workspaces)) {
    warn(`${file}: "workspaces" is not an object and was ignored.`)
    return entries
  }
  for (const [key, value] of Object.entries(workspaces as Record<string, unknown>)) {
    if (typeof value === 'boolean') entries.set(key, value)
  }
  return entries
}

/**
 * 建一份工作区记录。
 *
 * 目录与文件都在第一次用到时才解析，所以构造它不需要任何 I/O；这也是 `installGate()` 可以在
 * 宿主服务尚未全部就绪时调用它的原因。
 *
 * @param options - 插件上下文（找 profile 目录用）与 warning 的去处。
 * @returns 记录的读写接口。
 */
export function createWorkspaceStore(options: StoreOptions = {}): WorkspaceStore {
  const warn = options.warn ?? (() => {})

  /** 磁盘文档的内存镜像；`undefined` 表示还没读过。 */
  let entries: Map<string, boolean> | undefined
  let resolved = false
  let directory: string | null = null
  /** 最近一次落盘是否成功；`undefined` 表示还没写过。 */
  let lastWrite: boolean | undefined

  function fileOf(): string | null {
    if (!resolved) {
      directory = resolveDirectory(options.ctx)
      resolved = true
    }
    return directory === null ? null : join(directory, SWITCH_FILE_NAME)
  }

  function ensureLoaded(): Map<string, boolean> {
    if (entries !== undefined) return entries
    const file = fileOf()
    entries = file === null ? new Map<string, boolean>() : load(file, warn)
    return entries
  }

  /** 把内存镜像写回磁盘；返回是否成功。 */
  function flush(): boolean {
    const file = fileOf()
    if (file === null) return false
    // 键排序：一次开关在 diff 里就是一行的增删，而不是整份文件重排。
    const workspaces: Record<string, boolean> = {}
    for (const key of [...ensureLoaded().keys()].sort()) {
      workspaces[key] = ensureLoaded().get(key) === true
    }
    const text = `${JSON.stringify({ version: SWITCH_VERSION, workspaces }, null, 2)}\n`
    const temp = `${file}.tmp`
    try {
      writeFileSync(temp, text, 'utf8')
      // rename 在 NTFS 和 POSIX 上都是原子的：并发读者只会看到旧文档或新文档。
      renameSync(temp, file)
      return true
    } catch (error) {
      warn(`could not persist the Cocos tool switch to ${file}: ${describe(error)}`)
      try {
        unlinkSync(temp)
      } catch {
        // 没留下临时文件就没什么可清的。
      }
      return false
    }
  }

  return {
    lookup(key: string): boolean | undefined {
      return ensureLoaded().get(key)
    },
    write(key: string, enabled: boolean): void {
      ensureLoaded().set(key, enabled)
      lastWrite = flush()
    },
    get file(): string | null {
      return fileOf()
    },
    isPersisted(): boolean {
      return fileOf() !== null && lastWrite !== false
    },
  }
}
