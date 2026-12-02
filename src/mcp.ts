/**
 * Public MCP facade used by the rest of the plugin.
 *
 * Later tasks (scene tools, `cocos_mcp_call`, `cocos_build`, `cocos_create`) must
 * not touch {@link CocosDaemon} or {@link McpClient} directly: they call
 * `mcpCall(name, args)` / `mcpListTools()` here, so process lifecycle, restart
 * budget and health checks stay in one place.
 *
 * @module dsh-cocos-workbench/mcp
 */

import { DaemonRegistry } from './daemon/manager.js'
import type { DaemonOptions } from './daemon/manager.js'
import { McpRpcError, McpTransportError } from './daemon/errors.js'
import type { McpCallOptions, DaemonStatus, McpToolInfo, McpToolOutcome } from './daemon/types.js'

/** Construction options for the service. */
export interface McpServiceOptions extends Omit<DaemonOptions, 'projectPath'> {
  /** Project used when a call does not name one. */
  defaultProjectPath?: string
}

/** What {@link McpService.stopForEnvironmentChange} did, and what it refused to do. */
export interface DaemonReclaim {
  /** Projects whose daemon was stopped; the next call spawns a new process. */
  stopped: string[]
  /** Projects left running because a call is in flight (e.g. a build). */
  kept: { projectPath: string; state: string; inflight: number }[]
}

/**
 * Project-scoped MCP access with per-project daemons.
 *
 * One instance lives on the plugin fiber; `dispose()` (wired to `ctx.effect`)
 * tears down every spawned process tree.
 */
export class McpService {
  readonly #registry: DaemonRegistry
  readonly #defaults: Omit<DaemonOptions, 'projectPath'>
  #defaultProjectPath: string | undefined
  #disposed = false

  constructor(options: McpServiceOptions = {}) {
    const { defaultProjectPath, ...defaults } = options
    this.#defaults = defaults
    this.#defaultProjectPath = defaultProjectPath
    this.#registry = new DaemonRegistry(defaults)
  }

  /** Project used when a call omits `projectPath`. */
  get defaultProjectPath(): string | undefined {
    return this.#defaultProjectPath
  }

  /** Change the fallback project (e.g. after `cocos_create`). */
  setDefaultProjectPath(projectPath: string | undefined): void {
    this.#defaultProjectPath = projectPath
  }

  /** Resolve the project for one call, or throw a message the model can act on. */
  #projectFor(options: McpCallOptions): string {
    const projectPath = options.projectPath ?? this.#defaultProjectPath
    if (projectPath === undefined || projectPath === '') {
      throw new McpTransportError(
        'No Cocos project is selected for this MCP call. Pass `project` (an absolute project path) or run '
        + '`cocos_create` first so a project becomes the session default.',
      )
    }
    return projectPath
  }

  /** Daemon for one project, starting nothing. */
  daemonFor(projectPath: string) {
    return this.#registry.get(projectPath)
  }

  /**
   * Call one Cocos MCP tool.
   *
   * @param name — MCP tool name, e.g. `scene-create`.
   * @param args — tool arguments. Note that many Cocos tools take a single
   *   `options` object: `scene-create` requires
   *   `{ options: { dbURL, baseName, templateType } }`.
   * @param options — project, timeout, cancellation.
   * @returns the normalised outcome (`ok`, `code`, `data`, `text`).
   * @throws {McpRpcError} with the server's own message, including the zod issue
   *   array for argument validation failures.
   */
  async mcpCall(
    name: string,
    args: Record<string, unknown> = {},
    options: McpCallOptions = {},
  ): Promise<McpToolOutcome> {
    this.#assertAlive()
    const projectPath = this.#projectFor(options)
    const daemon = this.#registry.get(projectPath)
    const callOptions: { timeoutMs?: number; signal?: AbortSignal } = {}
    if (options.timeoutMs !== undefined) callOptions.timeoutMs = options.timeoutMs
    if (options.signal !== undefined) callOptions.signal = options.signal
    return daemon.call(name, args, callOptions)
  }

  /**
   * `tools/list` through the project's daemon.
   *
   * @param options — project, timeout, and whether to bypass the cache.
   */
  async mcpListTools(options: McpCallOptions & { force?: boolean } = {}): Promise<McpToolInfo[]> {
    this.#assertAlive()
    const projectPath = this.#projectFor(options)
    return this.#registry.get(projectPath).listTools(options.force ?? false)
  }

  /**
   * Health check with the daemon's readiness semantics, starting the server when
   * needed.
   *
   * This deliberately reuses {@link CocosDaemon.checkReady} instead of
   * `tools/list`: "healthy" has to mean the same thing here as it does for the
   * `starting → ready` transition, otherwise the status tool could report a
   * daemon as healthy while the daemon itself still refuses to serve calls.
   *
   * @param projectPath — project to probe; defaults to the session project.
   */
  async healthCheck(projectPath?: string): Promise<DaemonStatus> {
    this.#assertAlive()
    const daemon = this.#registry.get(projectPath ?? this.#projectFor({}))
    return daemon.checkReady()
  }

  /** Status of one daemon (or the session default), without starting anything. */
  status(projectPath?: string): DaemonStatus | undefined {
    const target = projectPath ?? this.#defaultProjectPath
    if (target === undefined) return undefined
    // 按注册表的键找，而不是比较原始字符串：同一个项目换个分隔符或大小写写法，
    // 精确比较会找不到它，`cocos_mcp_status` 就报 "0 daemon(s) known"。
    return this.#registry.find(target)?.status()
  }

  /** Status of every daemon this session has created. */
  statuses(): DaemonStatus[] {
    return this.#registry.statuses()
  }

  /**
   * Stop one project's server, keeping the restart budget.
   *
   * Looks the daemon up without creating one: a `stop` for a project that never
   * had a daemon must not leave an idle entry behind (that is what `statuses()`
   * would then report as a known daemon).
   */
  async stop(projectPath?: string): Promise<void> {
    const target = projectPath ?? this.#defaultProjectPath
    if (target === undefined) return
    const daemon = this.#registry.find(target)
    if (daemon !== undefined) await daemon.stop()
  }

  /**
   * Stop every daemon this session owns, **without** disposing the service.
   *
   * This is the difference between `/cocos off --stop` and unloading the plugin:
   * disposal makes the service refuse all later calls (`#disposed`), while this
   * only drops the processes. The registry forgets the daemons, so the next
   * tool call builds a fresh one and spawns a new server on demand — which is
   * exactly what the user asked for ("only `/cocos on` should make it run").
   *
   * Unlike {@link stop}, this deliberately does not go through `registry.get()`:
   * that would *create* an idle entry for a project that has no daemon, and the
   * reclaim is supposed to leave nothing behind.
   */
  async stopAll(): Promise<void> {
    this.#assertAlive()
    await this.#registry.stopAll()
  }

  /**
   * Drop the daemons that were spawned with the environment as it was **before**
   * a path change, so the next tool call starts a server that sees the new one.
   *
   * Every daemon is launched with `start-mcp-server … --engine-path <engine>`
   * (see {@link CocosDaemon}), and `ensureRunning` reuses a `ready` client
   * without re-reading the environment. Reusing them after `cocos_configure_env`
   * is how "I pointed it at the new checkout and it still fails" starts: the
   * error comes from a checkout the user already replaced.
   *
   * A daemon that is serving a call right now is **left alone**: a build holds
   * `busy` for its whole duration (the MCP call is awaited), and killing it would
   * turn a legitimate five-minute build into a transport failure. Those entries
   * come back in {@link DaemonReclaim.kept} so the caller can say so instead of
   * silently doing nothing.
   *
   * Unlike {@link stopAll} this keeps the registry entries (they are stopped, not
   * forgotten), so a later `statuses()` still shows the project as `idle`.
   */
  async stopForEnvironmentChange(): Promise<DaemonReclaim> {
    this.#assertAlive()
    const stopped: string[] = []
    const kept: DaemonReclaim['kept'] = []
    for (const entry of this.#registry.statuses()) {
      if (entry.state === 'busy' || entry.state === 'starting' || entry.inflight > 0) {
        kept.push({ projectPath: entry.projectPath, state: entry.state, inflight: entry.inflight })
        continue
      }
      // `stop` looks the entry up without creating one, so no idle daemon is
      // created for a project that never had one.
      await this.stop(entry.projectPath)
      stopped.push(entry.projectPath)
    }
    return { stopped, kept }
  }

  /** Force a restart of one project's server, resetting the restart budget. */
  async restart(projectPath?: string): Promise<DaemonStatus> {
    this.#assertAlive()
    const target = projectPath ?? this.#projectFor({})
    return this.#registry.get(target).restart()
  }

  /** Kill every daemon's process tree; safe to call twice. */
  async dispose(): Promise<void> {
    if (this.#disposed) return
    this.#disposed = true
    await this.#registry.stopAll()
  }

  /** Throw when used after disposal, so a stale tool cannot resurrect a process. */
  #assertAlive(): void {
    if (this.#disposed) {
      throw new McpTransportError('The dsh-cocos-workbench MCP service has been disposed; the plugin was unloaded.')
    }
  }
}

/** Errors re-exported for callers that need to distinguish failure shapes. */
export { McpRpcError, McpTransportError }
export type { DaemonStatus, McpCallOptions, McpToolInfo, McpToolOutcome }

/** Process-wide instance, installed by the plugin's `apply`. */
let active: McpService | undefined

/**
 * Install the session's MCP service.
 *
 * Called once from the plugin entry; later modules read it back through
 * {@link getMcpService}. A previous instance is disposed in the background so a
 * plugin reload cannot leak a server process, without delaying tool
 * registration behind a process teardown.
 *
 * @param options — daemon defaults and the session's default project.
 */
export function installMcpService(options: McpServiceOptions = {}): McpService {
  const previous = active
  active = new McpService(options)
  if (previous !== undefined) void previous.dispose()
  return active
}

/**
 * Read the installed service.
 *
 * @throws when the plugin has not been applied (or was unloaded), so a stale
 *   caller cannot silently spawn a new daemon.
 */
export function getMcpService(): McpService {
  if (active === undefined) {
    throw new McpTransportError(
      'dsh-cocos-workbench is not active in this session, so no Cocos MCP server can be started. '
      + 'Enable the plugin (config.enabled=true) and retry.',
    )
  }
  return active
}

/** Whether a service is installed (for diagnostics tools that must not throw). */
export function hasMcpService(): boolean {
  return active !== undefined
}

/**
 * Call one Cocos MCP tool through the session's daemon.
 *
 * Thin wrapper so later modules can `import { mcpCall } from '../mcp.js'`.
 *
 * @param name — MCP tool name.
 * @param args — tool arguments.
 * @param options — project, timeout, cancellation.
 */
export function mcpCall(
  name: string,
  args: Record<string, unknown> = {},
  options: McpCallOptions = {},
): Promise<McpToolOutcome> {
  return getMcpService().mcpCall(name, args, options)
}

/**
 * `tools/list` through the session's daemon.
 *
 * @param options — project, timeout, cache bypass.
 */
export function mcpListTools(
  options: McpCallOptions & { force?: boolean } = {},
): Promise<McpToolInfo[]> {
  return getMcpService().mcpListTools(options)
}

/** Tear the service down and kill every spawned process tree. */
export async function disposeMcpService(): Promise<void> {
  const current = active
  active = undefined
  if (current !== undefined) await current.dispose()
}
