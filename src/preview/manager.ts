/**
 * Lifecycle owner for preview servers.
 *
 * One server per `(project, platform)` pair, created on demand and kept alive
 * until the plugin unloads. Keeping it a manager rather than a bare `Map` in the
 * tool gives three things the tool cannot:
 *
 * - **Disposal is guaranteed.** `dispose()` closes every socket, so a plugin
 *   reload never leaves a listening port behind.
 * - **Double-start is idempotent.** Asking to preview the same build twice
 *   returns the running server instead of leaking a second one on a new port.
 * - **The failure message is actionable.** A missing build output is the most
 *   common way this tool is called, so it names the exact directory and the
 *   command that creates it.
 *
 * @module dsh-cocos-workbench/preview/manager
 */

import { existsSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { getActivity } from '../activity.js'
import { getBuildManager } from '../build/manager.js'
import type { BuildTask } from '../build/types.js'
import { PreviewServer, type ActivitySource, type DeviceRebuildResult } from './server.js'
import { createAssetWatcher, type AssetWatcher } from './watcher.js'
import type { PreviewRequest, PreviewStatus } from './types.js'

/** Raised when a preview request cannot be honoured; `code` is machine-readable. */
export class PreviewRejectedError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'PreviewRejectedError'
    this.code = code
  }
}

/** Directory a platform's build output lands in. */
export function previewRootOf(projectPath: string, platform: string): string {
  return join(projectPath, 'build', platform)
}

/** Canonical key for the `(project, platform)` pair. */
function previewKey(projectPath: string, platform: string): string {
  const normalised = resolve(projectPath).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  return `${normalised}::${platform.toLowerCase()}`
}

/** Platform ids name one directory under `build/`: no separators, no leading dot. */
const PLATFORM_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

/**
 * Whether `platform` is shaped like a platform id (`web-mobile`, `android`, …).
 *
 * The id is joined straight into `build/<platform>`, so a value with a path
 * separator or a leading dot would name a directory outside the build output
 * and turn the preview into a server for whatever sits there.
 */
export function isPlatformId(platform: string): boolean {
  return PLATFORM_ID.test(platform)
}

/**
 * Verify that a build output exists and looks like a servable site.
 *
 * @throws {PreviewRejectedError} with code `preview.no-build` when the directory
 * is missing, or `preview.no-index` when it exists but has no `index.html`.
 */
function assertServable(projectPath: string, platform: string): string {
  const root = previewRootOf(projectPath, platform)
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    throw new PreviewRejectedError(
      'preview.no-build',
      `No build output at ${root}. Run \`cocos_build\` with platform "${platform}" first; `
      + 'the preview only serves an existing build.',
    )
  }
  const index = join(root, 'index.html')
  if (!existsSync(index)) {
    throw new PreviewRejectedError(
      'preview.no-index',
      `The build output at ${root} has no index.html, so it is not a web build that can be `
      + `previewed. Platform "${platform}" may produce a native build; use "web-mobile" or "web-desktop".`,
    )
  }
  return root
}

/**
 * 把插件的活动追踪器适配成预览服务器要的形状。
 *
 * 每次开预览时现取，而不是在 manager 构造时抓一次：插件重载会换掉追踪器，
 * 抓死的那个引用会指向已经 dispose 的实例，描边就再也不转了。
 */
function activitySource(): ActivitySource | undefined {
  const tracker = getActivity()
  if (tracker === undefined) return undefined
  return {
    workspaceOf: (sessionId) => tracker.workspaceOfSession(sessionId),
    isRunning: (key) => tracker.isRunning(key),
    subscribe: (listener) => tracker.subscribe((change) => listener(change.key)),
  }
}

/** Owns every preview server in this plugin instance. */
export class PreviewManager {
  #servers = new Map<string, PreviewServer>()
  #starting = new Map<string, Promise<PreviewStatus>>()
  #watchers = new Map<string, AssetWatcher>()
  #unsubscribe = new Map<string, () => void>()
  #disposed = false

  /** Every running or failed server, newest last. */
  list(): PreviewStatus[] {
    return [...this.#servers.values()].map(server => server.status())
  }

  /** Status for one `(project, platform)` pair, if a server exists. */
  get(projectPath: string, platform: string): PreviewStatus | undefined {
    return this.#servers.get(previewKey(projectPath, platform))?.status()
  }

  /**
   * The server for one `(project, platform)` pair, for callers that need more
   * than `status()` — `cocos_game` talks to the workbench shell through it.
   */
  serverFor(projectPath: string, platform: string): PreviewServer | undefined {
    return this.#servers.get(previewKey(projectPath, platform))
  }

  /** Status of the only server when exactly one is running, else `undefined`. */
  sole(): PreviewStatus | undefined {
    if (this.#servers.size !== 1) return undefined
    for (const server of this.#servers.values()) return server.status()
    return undefined
  }

  /**
   * Start (or reuse) the preview server for one build output.
   *
   * @throws {PreviewRejectedError} `preview.no-build` / `preview.no-index` when
   * the output is not servable, `preview.disposed` after unload, or the socket
   * error when the port cannot be bound.
   */
  async start(request: PreviewRequest): Promise<PreviewStatus> {
    if (this.#disposed) {
      throw new PreviewRejectedError(
        'preview.disposed',
        'The dsh-cocos-workbench preview manager has been disposed; the plugin was unloaded.',
      )
    }
    if (!isPlatformId(request.platform)) {
      throw new PreviewRejectedError(
        'preview.bad-platform',
        `"${request.platform}" is not a platform id. A platform names one directory under build/ `
        + '(letters, digits, "-", "_" and "."), for example "web-mobile".',
      )
    }

    const key = previewKey(request.projectPath, request.platform)
    const existing = this.#servers.get(key)
    if (existing !== undefined && existing.status().state === 'listening') {
      return existing.status()
    }
    const pending = this.#starting.get(key)
    if (pending !== undefined) return pending

    const root = assertServable(request.projectPath, request.platform)
    const activity = activitySource()
    const server = new PreviewServer({
      projectPath: request.projectPath,
      platform: request.platform,
      root,
      ...(request.port === undefined ? {} : { port: request.port }),
      // The shell asks for a rebuild through its own route; the hook is injected
      // so the preview server never imports the build manager itself.
      requestBuild: async () => this.#requestBuild(request.projectPath, request.platform),
      // 工作区活动：插件层装配好传进来，服务器只管按 `sid` 换算成「这一屏转不转」。
      ...(activity === undefined ? {} : { activity }),
    })

    const task = server.start().then((status) => {
      this.#servers.set(key, server)
      this.#starting.delete(key)
      this.#startLive(request.projectPath, request.platform, server, key)
      return status
    }, (error: unknown) => {
      this.#starting.delete(key)
      // Keep the failed server so `status` can explain why it is not listening.
      this.#servers.set(key, server)
      throw error
    })
    this.#starting.set(key, task)
    return task
  }

  /**
   * Start watching the project's assets and relaying build outcomes.
   *
   * Only the servers that are actually listening get a watcher: a rebuild is
   * pointless when nobody is looking at the result, and an idle watcher keeps a
   * directory handle open for no reason.
   */
  #startLive(projectPath: string, platform: string, server: PreviewServer, key: string): void {
    if (this.#disposed) return
    if (this.#watchers.has(key)) return

    const unsubscribe = this.#followBuilds(projectPath, platform, server, key)
    this.#unsubscribe.set(key, unsubscribe)

    const watcher = createAssetWatcher({
      assetsDir: join(projectPath, 'assets'),
      onChange: () => {
        // A rebuild while one is already running would be refused by the build
        // manager anyway; asking again would only produce noise in the shell.
        if (server.deviceState().building) return
        void this.#requestBuild(projectPath, platform)
      },
      onError: (error: Error) => {
        server.broadcast({ type: 'failed', errorLine: `asset watcher: ${error.message}` })
      },
    })
    this.#watchers.set(key, watcher)
  }

  /**
   * Mirror build manager events into the shell's event stream.
   *
   * Listening to the manager (rather than to one task) means a build started
   * from the panel, from `cocos_build`, or by the watcher all show up the same.
   */
  #followBuilds(projectPath: string, platform: string, server: PreviewServer, key: string): () => void {
    const manager = getBuildManager()
    if (manager === undefined) return () => {}

    const matches = (task: BuildTask): boolean =>
      task.platform === platform && resolve(task.projectPath) === resolve(projectPath)

    const offStart = manager.on('start', (task: BuildTask) => {
      if (!matches(task)) return
      // A rebuild means the watcher should stop reacting to the changes that
      // triggered it; it resumes when the build settles.
      this.#watchers.get(key)?.pause()
      server.broadcast({ type: 'building', at: task.startedAt })
    })

    const offFinish = manager.on('finish', (task: BuildTask) => {
      if (!matches(task)) return
      // 先把这次结果告诉壳，再恢复 watcher。顺序不能反：resume() 会同步补发暂停期间
      // 积压的变更，可能当场起下一次构建——那一次自己会广播 building。反过来的话，壳会
      // 在新构建进行中才收到「已重建」，把正在重写的产物切成活动帧，状态也停在「就绪」。
      if (task.phase === 'success') {
        server.broadcast({ type: 'rebuilt', at: task.finishedAt ?? Date.now(), sizeBytes: task.sizeBytes })
      } else {
        // A failed build keeps the previous good frame on the phone: only the
        // status changes, so a typo in a script does not blank the screen.
        server.broadcast({ type: 'failed', errorLine: task.errorLine ?? task.reason ?? 'Build failed.' })
      }
      this.#watchers.get(key)?.resume()
    })

    return () => {
      offStart()
      offFinish()
    }
  }

  /** Ask the build manager to rebuild one project. Never blocks the request. */
  async #requestBuild(projectPath: string, platform: string): Promise<DeviceRebuildResult> {
    const manager = getBuildManager()
    if (manager === undefined) {
      return { ok: false, code: 'build.unavailable', message: 'The build manager is not installed; the plugin is not active.' }
    }
    const active = manager.activeFor(projectPath)
    if (active !== undefined) {
      return {
        ok: false,
        code: 'build.busy',
        taskId: active.taskId,
        message: `A build is already running for this project (${active.taskId}, ${active.platform}).`,
      }
    }
    try {
      const task = manager.start({ projectPath, platform })
      return { ok: true, taskId: task.taskId }
    } catch (error) {
      return {
        ok: false,
        code: 'build.failed',
        message: error instanceof Error ? error.message : String(error),
      }
    }
  }

  /** Stop watching one server's project (or every server when unnamed). */
  #stopLive(key?: string): void {
    const keys = key === undefined ? [...this.#watchers.keys()] : [key]
    for (const candidate of keys) {
      this.#watchers.get(candidate)?.dispose()
      this.#watchers.delete(candidate)
      this.#unsubscribe.get(candidate)?.()
      this.#unsubscribe.delete(candidate)
    }
  }

  /**
   * 等在途的启动落地，再关掉 `wants` 选中的服务器。
   *
   * 先等 `#starting` 是必须的：否则 stop 看不到还在监听中的那一个、报 `stopped: 0`，
   * 随后它监听成功，而调用方（面板）已经回到空闲——这个服务器就再没人去关了。
   */
  async #stopMatching(wants: (key: string) => boolean): Promise<number> {
    for (const [key, pending] of [...this.#starting]) {
      if (wants(key)) await pending.catch(() => undefined)
    }

    let stopped = 0
    for (const [key, server] of [...this.#servers]) {
      if (!wants(key)) continue
      const wasListening = server.status().state === 'listening'
      await server.stop()
      if (wasListening) stopped += 1
    }
    for (const [key, server] of [...this.#servers]) {
      if (server.status().state === 'closed') {
        this.#stopLive(key)
        this.#servers.delete(key)
      }
    }
    return stopped
  }

  /**
   * Stop one server, or every server when no pair is named.
   *
   * Idempotent: stopping an unknown pair is a no-op that reports `false`.
   */
  async stop(projectPath?: string, platform?: string): Promise<number> {
    if (projectPath === undefined) {
      const stopped = await this.#stopMatching(() => true)
      this.#stopLive()
      return stopped
    }
    const scope = previewKey(projectPath, platform ?? '')
    return this.#stopMatching((key) => (platform === undefined ? key.startsWith(scope) : key === scope))
  }

  /**
   * Stop every server that is not serving `projectPath`.
   *
   * The workbench shows one project at a time. When that project changes, the
   * previous project's preview would otherwise keep listening with nobody
   * looking, and its asset watcher would keep rebuilding it on every edit.
   */
  async stopExcept(projectPath: string): Promise<number> {
    const keep = previewKey(projectPath, '')
    return this.#stopMatching((key) => !key.startsWith(keep))
  }

  /** Close every server and refuse further starts. */
  async dispose(): Promise<void> {
    this.#disposed = true
    await this.stop()
    this.#stopLive()
    this.#servers.clear()
    this.#starting.clear()
  }
}

let active: PreviewManager | undefined

/** Install a fresh manager, disposing any previous one in the background. */
export function installPreviewManager(): PreviewManager {
  const previous = active
  active = new PreviewManager()
  if (previous !== undefined) void previous.dispose()
  return active
}

/** The installed manager, or `undefined` when the plugin is not loaded. */
export function getPreviewManager(): PreviewManager | undefined {
  return active
}

/** The installed manager; throws when the plugin is not loaded. */
export function requirePreviewManager(): PreviewManager {
  if (active === undefined) {
    throw new PreviewRejectedError(
      'preview.unavailable',
      'The preview manager is not installed; the dsh-cocos-workbench plugin is not active.',
    )
  }
  return active
}

/** Dispose and uninstall the manager. Safe to call more than once. */
export async function disposePreviewManager(): Promise<void> {
  const current = active
  active = undefined
  if (current !== undefined) await current.dispose()
}
