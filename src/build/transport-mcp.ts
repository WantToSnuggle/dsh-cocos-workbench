/**
 * The MCP build transport: `builder-build` through the resident daemon.
 *
 * This is the preferred path. It keeps the asset database warm, so a rebuild is
 * far cheaper than a cold CLI run, and it is the only path that reports
 * `custom.previewUrl`.
 *
 * @module dsh-cocos-workbench/build/transport-mcp
 */

import { hasMcpService, getMcpService } from '../mcp.js'
import { DaemonStartError, McpTimeoutError, McpTransportError } from '../daemon/errors.js'
import type { McpToolOutcome } from '../daemon/types.js'
import { verdictFromMcp, type BuildVerdict } from './outcome.js'

/** Name of the Cocos CLI MCP tool that builds a project. */
export const BUILD_TOOL = 'builder-build'

/** What the MCP transport needs to run one build. */
export interface McpBuildInput {
  projectPath: string
  platform: string
  /** `SchemaBuildOption` fields, already validated by the caller. */
  options: Record<string, unknown>
  /** Absolute log path requested from the builder. */
  logDest: string
  /** Time budget in ms. */
  timeoutMs: number
  /** Aborts the underlying HTTP request. */
  signal?: AbortSignal
}

/** Outcome of one MCP build attempt. */
export interface McpBuildOutcome {
  /** `false` when the daemon is unavailable and the caller should fall back. */
  available: boolean
  verdict?: BuildVerdict
  /** Raw tool outcome, kept for diagnostics. */
  raw?: McpToolOutcome
  /** Why the MCP path could not be used. */
  unavailableReason?: string
}

/**
 * Whether the MCP path can even be attempted.
 *
 * Cheap and non-throwing: the daemon may be installed but not yet started, and
 * a build is the one call where paying a 20s cold start is acceptable — the
 * caller decides, this function only reports whether a service exists.
 */
export function mcpBuildAvailable(): boolean {
  return hasMcpService()
}

/**
 * Run one build through `builder-build`.
 *
 * The daemon is asked to start on demand: `mcpCall` triggers `ensureRunning`,
 * and its 120s startup budget is comfortably inside the build budget.
 */
export async function runMcpBuild(input: McpBuildInput): Promise<McpBuildOutcome> {
  if (!hasMcpService()) {
    return { available: false, unavailableReason: 'the Cocos MCP service is not installed' }
  }

  // `SchemaBuildOption` is a discriminated union keyed on `platform`, so the
  // options object must carry it too — omitting it fails zod validation with
  // -32602 before the builder ever runs.
  //
  // `logDest` is a runtime option honoured by `normalizeBuildLogDest`, so the
  // exact log path is known up front instead of guessed from a timestamp.
  const options: Record<string, unknown> = {
    ...input.options,
    platform: input.platform,
    logDest: input.logDest,
  }
  if (options['taskName'] === undefined) options['taskName'] = input.platform

  const args = { platform: input.platform, options }

  let outcome: McpToolOutcome
  try {
    outcome = await getMcpService().mcpCall(BUILD_TOOL, args, {
      projectPath: input.projectPath,
      timeoutMs: input.timeoutMs,
      ...(input.signal ? { signal: input.signal } : {}),
    })
  } catch (error) {
    // 超时不等于没路：daemon 多半还在跑这次构建，再起一个 CLI 构建会和它抢同一个项目。
    // 所以按「构建超时」定案，不回退。
    if (error instanceof McpTimeoutError) {
      return {
        available: true,
        verdict: { ok: false, code: 'build.timeout', reason: error.message },
      }
    }
    // A transport failure means the daemon died or never came up, and a start
    // failure means the toolchain could not boot the server; both are exactly
    // the case the cold CLI path exists for.
    if (error instanceof McpTransportError) {
      return { available: false, unavailableReason: error.message }
    }
    if (error instanceof DaemonStartError) {
      return { available: false, unavailableReason: error.message }
    }
    throw error
  }

  return { available: true, verdict: verdictFromMcp(outcome), raw: outcome }
}
