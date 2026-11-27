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

import { getBuildManager } from '../build/manager.js'
import type { BuildTask } from '../build/types.js'
import { PreviewServer, type DeviceRebuildResult } from './server.js'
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

    const key = previewKey(request.projectPath, request.platform)
    const existing = this.#servers.get(key)
    if (existing !== undefined && existing.status().state === 'listening') {
      return existing.status()
    }
    const pending = this.#starting.get(key)
    if (pending !== undefined) return pending

    const root = assertServable(request.projectPath, request.platform)
    const server = new PreviewServer({
      projectPath: request.projectPath,
      platform: request.platform,
      root,
      ...(request.port === undefined ? {} : { port: request.port }),
      // The shell asks for a rebuild through its own route; the hook is injected
      // so the preview server never imports the build manager itself.
      requestBuild: async () => this.#requestBuild(request.projectPath, request.platform),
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
      this.#watchers.get(key)?.resume()
      if (task.phase === 'success') {
        server.broadcast({ type: 'rebuilt', at: task.finishedAt ?? Date.now(), sizeBytes: task.sizeBytes })
      } else {
        // A failed build keeps the previous good frame on the phone: only the
        // status changes, so a typo in a script does not blank the screen.
        server.broadcast({ type: 'failed', errorLine: task.errorLine ?? task.reason ?? 'Build failed.' })
      }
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
   * Stop one server, or every server when no pair is named.
   *
   * Idempotent: stopping an unknown pair is a no-op that reports `false`.
   */
  async stop(projectPath?: string, platform?: string): Promise<number> {
    const targets: PreviewServer[] = []
    if (projectPath === undefined) {
      targets.push(...this.#servers.values())
    } else {
      const keys = platform === undefined
        ? [...this.#servers.keys()].filter(key => key.startsWith(
          `${resolve(projectPath).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()}::`,
        ))
        : [previewKey(projectPath, platform)]
      for (const key of keys) {
        const server = this.#servers.get(key)
        if (server !== undefined) targets.push(server)
      }
    }

    let stopped = 0
    for (const server of targets) {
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
    if (projectPath === undefined) this.#stopLive()
    return stopped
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
