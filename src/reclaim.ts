/**
 * Explicit engine reclaim: stop every background process the plugin owns.
 *
 * This is the counterpart to the user's rule "nothing should run in the
 * background; only switching the tools on should make it run". The plugin never reclaims on
 * a timer — there is no idle timeout anywhere — so the only ways a Cocos process
 * dies are plugin unload, `cocos_mcp_status { action: "stop" }`, `cocos_preview
 * { action: "stop" }`, and this module, reached through the workbench's
 * 「停止引擎」button (`POST /engine/stop`).
 *
 * Three kinds of process exist, and they are independent:
 *
 * - **MCP daemons** (`cocos start-mcp-server`): spawned lazily by any
 *   `cocos_scene_*` / `cocos_mcp_*` call, plus `cocos_build` when it takes the
 *   MCP transport. Killing them is the main point of the reclaim.
 * - **Preview HTTP servers**: in-process, no engine, but they hold a port and
 *   keep serving a build directory. Cheap to close, so they close too.
 * - **Build tasks** (`build/transport-cli.ts` child processes): **not** killed
 *   here. A running build owns a child process and a partly written output
 *   directory; killing it mid-flight leaves the project in a state the user did
 *   not ask for. Instead the reclaim is refused while a build is running, and the
 *   refusal names the task ids.
 *
 * @module dsh-cocos-workbench/reclaim
 */

import { getBuildManager } from './build/manager.js'
import type { BuildTask } from './build/types.js'
import { hasMcpService, getMcpService } from './mcp.js'
import { getPreviewManager } from './preview/manager.js'

/** What one reclaim actually did, safe to print verbatim. */
export interface ReclaimReport {
  /** Daemons whose process tree was killed. */
  readonly daemons: number
  /** Preview HTTP servers that were listening and are now closed. */
  readonly previews: number
  /** Build task ids that prevented the reclaim; empty when it went through. */
  readonly blockedBy: readonly string[]
}

/** Whether the reclaim was refused. */
export function isBlocked(report: ReclaimReport): boolean {
  return report.blockedBy.length > 0
}

/**
 * Build tasks that make a reclaim unsafe.
 *
 * Exported for the tests: the rule is "any running task blocks the reclaim", not
 * "a task of this project blocks it", because the daemon registry is shared by
 * every project in the session.
 */
export function blockingTasks(): BuildTask[] {
  const manager = getBuildManager()
  if (manager === undefined) return []
  return manager.running()
}

/**
 * Stop every background process the plugin owns.
 *
 * Refuses (and changes nothing) while a build is running, so a reclaim can never
 * be the reason an output directory is half written. Otherwise the previews close
 * first — they are the cheap, synchronous end — and the daemons are killed last,
 * because killing a daemon is what can take a few hundred milliseconds per
 * process tree on Windows (`taskkill /T /F`).
 *
 * @returns what was stopped, or which builds refused it.
 */
export async function reclaimEngines(): Promise<ReclaimReport> {
  const blockedBy = blockingTasks().map((task) => task.taskId)
  if (blockedBy.length > 0) {
    return { daemons: 0, previews: 0, blockedBy }
  }

  let previews = 0
  const previewManager = getPreviewManager()
  if (previewManager !== undefined) {
    previews = await previewManager.stop()
  }

  let daemons = 0
  if (hasMcpService()) {
    const service = getMcpService()
    // Count before stopping: `stopAll()` clears the registry, so the count has to
    // be taken from the snapshot. A daemon that was idle (created but never
    // spawned) is not counted — nothing ran, nothing was killed.
    daemons = service.statuses().filter((entry) => daemonRan(entry)).length
    await service.stopAll()
  }

  return { daemons, previews, blockedBy: [] }
}

/** Whether a daemon snapshot describes a process that actually exists. */
function daemonRan(entry: { state: string; pid?: number }): boolean {
  return entry.pid !== undefined && entry.state !== 'idle' && entry.state !== 'failed'
}

/**
 * Render the reclaim half of the 「停止引擎」reply.
 *
 * Kept next to the logic rather than in the route that calls it so the wording
 * and the behaviour cannot drift apart.
 *
 * @param report — the outcome of {@link reclaimEngines}.
 */
export function describeReclaim(report: ReclaimReport): string {
  if (isBlocked(report)) {
    const list = report.blockedBy.join(', ')
    return `Engine processes were kept: build ${report.blockedBy.length === 1 ? 'task' : 'tasks'} `
      + `${list} ${report.blockedBy.length === 1 ? 'is' : 'are'} still running. `
      + 'A build owns a child process and a partly written output directory, so it is not killed. '
      + 'Use `cocos_build { action: "status", taskId }` to watch it, then stop the engine again.'
  }
  if (report.daemons === 0 && report.previews === 0) {
    return 'No engine process was running, so nothing had to be stopped.'
  }
  return `Stopped ${report.daemons} MCP daemon(s) and ${report.previews} preview server(s); `
    + 'the next Cocos tool call that needs the engine will start it again.'
}
