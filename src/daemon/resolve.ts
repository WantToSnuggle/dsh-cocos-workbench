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
 * The function stays **synchronous** so the start path can fail fast on a missing
 * binary or CLI script. It therefore uses the *candidate lists* rather than the
 * verified resolution, which makes `nodePath` here only the first candidate that
 * *exists* — the daemon does not spawn that one as-is. Before spawning it runs the
 * Node it will use through the Env Resolver (`resolveNode`, see
 * `CocosDaemon.#verifiedNodePath`), which executes the binary and refuses the
 * start on an ABI mismatch: the ~120 ms is negligible next to a cold start.
 *
 * 引擎同理：配置了 `enginePath` 时，由 Env Resolver 的同步探测（`../env/engine.js`，
 * 只 stat 加读一个 package.json）给出真正要固定的引擎，见 {@link resolveLaunchPaths}。
 *
 * @module dsh-cocos-workbench/daemon/resolve
 */

import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { resolveCli } from '../env/cli.js'
import { resolveEngine } from '../env/engine.js'
import { nodeCandidates } from '../env/node.js'
import { DaemonStartError } from './errors.js'

/** Where the daemon finds its executable and CLI script. */
export interface LaunchPaths {
  /** Absolute path to the first Node candidate that exists (see the module doc). */
  nodePath: string
  /** Absolute path to `cocos-cli/dist/cli.js`. */
  cliPath: string
  /**
   * 要通过 CLI 的全局 `--engine-path` 固定的 Engine SDK 根目录。
   *
   * 插件配置没有指定引擎时为 `undefined`：此时由 CLI 按它自己的顺序解析
   * （项目设置 → `config.local.json` → `packages/engine`）。
   */
  enginePath?: string
}

/** Extra lookup inputs, normally supplied by the plugin config. */
export interface ResolveHints {
  /** Explicit Node binary; wins over everything. */
  nodePath?: string
  /** Explicit CLI script or CLI package root. */
  cliPath?: string
  /** Directory containing this plugin, used for sibling probing. */
  pluginRoot?: string
  /** 插件配置里的 Engine SDK 根目录；会被校验，不会原样透传给 CLI。 */
  enginePath?: string
  /** 其 `settings/cocos.config.json` 可能指定引擎的项目。 */
  projectPath?: string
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
  const launch: LaunchPaths = { nodePath, cliPath: cliOutcome.resolution.script }

  // 配置了引擎就固定它，好让 server 不会和 Env Resolver 选到不同的引擎——但固定的是
  // *解析后*的引擎，不是配置里的原始值。这里跑的是与 cocos_doctor / cocos_create 相同
  // 的探测：已不存在的 config.enginePath 被跳过，由下一个候选顶上。把失效值原样交给
  // CLI，正是“doctor 报 OK、daemon 却报 Cannot use Engine SDK at …”的来源。
  if (hints.enginePath !== undefined) {
    const engine = resolveEngine({
      enginePath: hints.enginePath,
      cliRoot: cliOutcome.resolution.root,
      configLocalEnginePath: cliOutcome.resolution.configLocal.enginePath,
      ...(hints.projectPath === undefined ? {} : { projectPath: hints.projectPath }),
    })
    // 到处都找不到可用的引擎：保留配置值，让 CLI 自己的报错点名操作者指定的目录。
    launch.enginePath = engine.resolution.path ?? hints.enginePath
  }
  return launch
}

/** This plugin's root directory, derived from the compiled module location. */
function defaultPluginRoot(): string {
  // <plugin>/lib/daemon/resolve.js → <plugin>
  return fileURLToPath(new URL('../../', import.meta.url))
}
