/**
 * The daemon's view of the two paths it needs to spawn the MCP server: the Node
 * 24 binary and the cocos-cli entry script.
 *
 * This module no longer has its own probe order. It delegates to the Env
 * Resolver (`../env/node.js`, `../env/cli.js`), which owns the single probe
 * order the whole plugin shares — otherwise the daemon and `cocos_doctor` could
 * disagree about which Node or which checkout is in use, and the daemon would be
 * the one that silently picked the system Node.
 *
 * The function stays **synchronous** because the daemon calls it from inside its
 * start path, where awaiting a full environment probe (which spawns a Node
 * process to verify the ABI) would add ~120 ms to every cold start for a check
 * the resolver already performed. It therefore uses the *candidate lists* rather
 * than the verified resolution: existence is enough to spawn, and a binary that
 * exists but cannot run produces a clear `daemon.start-failed` with the child's
 * stderr attached.
 *
 * @module dsh-cocos-workbench/daemon/resolve
 */

import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { resolveCli } from '../env/cli.js'
import { nodeCandidates } from '../env/node.js'
import { DaemonStartError } from './errors.js'

/** Where the daemon finds its executable and CLI script. */
export interface LaunchPaths {
  /** Absolute path to the Node 24 binary. */
  nodePath: string
  /** Absolute path to `cocos-cli/dist/cli.js`. */
  cliPath: string
}

/** Extra lookup inputs, normally supplied by the plugin config. */
export interface ResolveHints {
  /** Explicit Node binary; wins over everything. */
  nodePath?: string
  /** Explicit CLI script or CLI package root. */
  cliPath?: string
  /** Directory containing this plugin, used for sibling probing. */
  pluginRoot?: string
}

/**
 * Resolve the Node binary and CLI script, or throw a diagnostic error.
 *
 * @param hints — explicit overrides from plugin config plus a plugin-root hint.
 */
export function resolveLaunchPaths(hints: ResolveHints = {}): LaunchPaths {
  const nodeAttempts = nodeCandidates(hints.nodePath)
  const nodePath = nodeAttempts.find((entry) => existsSync(entry.candidate))?.candidate
  if (nodePath === undefined) {
    throw new DaemonStartError(
      'Cannot find the DSH-bundled Node 24 runtime. Set `nodePath` in the plugin config. '
      + 'Do not point it at the system Node: Cocos native modules are built for Node 24 and fail on Node 25 '
      + 'with NODE_MODULE_VERSION 137 vs 141.',
      { tried: nodeAttempts.map((entry) => entry.candidate) },
    )
  }

  const pluginRoot = hints.pluginRoot ?? defaultPluginRoot()
  const cliOutcome = resolveCli(hints.cliPath, pluginRoot)
  if (cliOutcome.resolution === null) {
    throw new DaemonStartError(
      cliOutcome.error ?? 'Cannot find the cocos-cli entry script (dist/cli.js).',
      { tried: cliOutcome.attempts.map((entry) => entry.candidate) },
    )
  }
  return { nodePath, cliPath: cliOutcome.resolution.script }
}

/** This plugin's root directory, derived from the compiled module location. */
function defaultPluginRoot(): string {
  // <plugin>/lib/daemon/resolve.js → <plugin>
  return fileURLToPath(new URL('../../', import.meta.url))
}
