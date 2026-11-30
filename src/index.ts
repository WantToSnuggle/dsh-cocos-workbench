/**
 * dsh-cocos-workbench — DeepSeek Harness plugin for Cocos Creator 4 projects.
 *
 * This entry owns the plugin lifecycle: it installs the per-project MCP daemon
 * service (which spawns `cocos start-mcp-server` children) and registers the
 * tool layers: the scene tools (`cocos_scene_*`), the catalog search
 * (`cocos_mcp_list`) and the raw escape hatch (`cocos_mcp_call`). Project
 * scaffolding and build/preview land in later tasks and reuse {@link McpService}
 * through `mcpCall`.
 *
 * @module dsh-cocos-workbench
 */

import { readFileSync } from 'node:fs'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { setBuildLogger, resetBuildLogger } from './build/logger.js'
import { disposeBuildManager, installBuildManager } from './build/manager.js'
import { configureEnvironmentDefaults } from './env/resolver.js'
import { registerCocosCommand } from './gating/command.js'
import { installGate } from './gating/gate.js'
import { COCOS_PING } from './gating/names.js'
import { disposeMcpService, installMcpService } from './mcp.js'
import { disposePreviewManager, installPreviewManager } from './preview/manager.js'
import { registerSystemPrompt } from './prompt.js'
import { registerBuildTools } from './tools/build-tools.js'
import { registerCreateTools } from './tools/create-tools.js'
import { registerConfigureEnvTools } from './tools/configure-env-tools.js'
import { registerDoctorTools } from './tools/doctor-tools.js'
import { registerFindEnvTools } from './tools/find-env-tools.js'
import { registerMcpTools } from './tools/mcp-tools.js'
import { registerPreviewTools } from './tools/preview-tools.js'
import { registerSceneTools } from './tools/scene-tools.js'
import {
  installWorkbenchRoutes,
  type ConnectionLike,
  type WebServerContext,
  type WebServerLike,
} from './workbench/routes.js'

/** Plugin display name; must match the `cordis.patch.yml` row `name`. */
export const name = 'dsh-cocos-workbench'

/**
 * Services this plugin needs before `apply` runs.
 *
 * `systemPrompt` is injected rather than looked up lazily: the Cocos section has
 * to be registered while `apply` runs, so a missing service is a load-time
 * failure (a pending plugin) instead of a session that silently lacks the
 * pipeline guidance.
 */
export const inject = ['tools', 'systemPrompt']

/** Plugin config as written in the `cordis.patch.yml` row. */
export interface Config {
  /** Set `false` to load the plugin without registering any tool. */
  enabled?: boolean
  /**
   * Default position of the per-session tool switch.
   *
   * `true` keeps the thirteen tools out of every session's tool list until that
   * session runs `/cocos on`; `false` (the default) registers them for everyone,
   * which is what a session that never touches the switch has always got. This
   * is independent of {@link Config.enabled}: `enabled: false` registers nothing
   * at all, while `hidden: true` registers everything and masks it per session.
   */
  hidden?: boolean
  /** Absolute path to the Cocos project used when a tool call omits one. */
  projectPath?: string
  /** Absolute path to the Node 24 binary. Defaults to the DSH-bundled runtime. */
  nodePath?: string
  /** Absolute path to the cocos-cli checkout (or its `dist/cli.js`). */
  cliPath?: string
  /**
   * Absolute path to the Engine SDK root. Wins over the project's
   * `settings/cocos.config.json` and the CLI's own `config.local.json`, matching
   * the CLI's `--engine-path` precedence.
   */
  enginePath?: string
  /** Preferred MCP server port; defaults to 9527 with a random fallback. */
  port?: number
  /** Handshake budget in ms; defaults to 60000 (cold start measures 30-40s). */
  startupTimeoutMs?: number
  /** Default per-tool-call timeout in ms; defaults to 120000. */
  callTimeoutMs?: number
}

/** Read the package version next to `lib/index.js` (or `src/index.ts` in dev). */
function readVersion(): string {
  try {
    const raw = readFileSync(new URL('../package.json', import.meta.url), 'utf8')
    const parsed = JSON.parse(raw) as { version?: unknown }
    return typeof parsed.version === 'string' ? parsed.version : '0.0.0'
  } catch {
    return '0.0.0'
  }
}

/** Resolved plugin version, read once at load time. */
export const version = readVersion()

/**
 * The `cocos_ping` tool: a load-time health probe.
 *
 * It performs no work beyond reporting the plugin identity, so a failed call is
 * unambiguous evidence that the plugin did not load or its tool did not
 * register.
 */
const pingTool = defineTool({
  name: COCOS_PING,
  description:
    'Check that the dsh-cocos-workbench plugin is loaded. Returns the plugin name, version and '
    + 'runtime Node version. Call this once when a Cocos Creator task starts, before any '
    + 'other cocos_* tool, to confirm the plugin is available in this session.',
  parameters: {},
  output: {
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        name: { type: 'string', description: 'Plugin package name.' },
        version: { type: 'string', description: 'Plugin package version.' },
        node: { type: 'string', description: 'Node.js runtime version executing the plugin.' },
        pid: { type: 'integer', description: 'Host process id, useful to confirm the DSH process was restarted.' },
      },
    },
    render(_args, value) {
      return [{
        type: 'text',
        text: `dsh-cocos-workbench ${value.version} loaded (node ${value.node}, pid ${value.pid})`,
      }]
    },
  },
  async execute() {
    return {
      name: name,
      version,
      node: process.version,
      pid: process.pid,
    }
  },
  presentCall() {
    return { card: 'generic', title: 'cocos_ping', kind: 'read' }
  },
})

/**
 * Plugin entry: install the MCP daemon service and register the tool set.
 *
 * The daemon service is registered as a lifecycle effect, so unloading or
 * reloading the plugin kills every spawned `cocos start-mcp-server` process tree
 * (Windows needs `taskkill /T /F`; see `daemon/process-tree.ts`). No server is
 * started at load time — the first tool call boots it, keeping session startup
 * free of a 30-40s engine init.
 *
 * @param ctx — the plugin context provided by the Cordis loader.
 * @param config — row config from `cordis.patch.yml`.
 */
export function apply(ctx: Context, config: Config = {}): void {
  if (config.enabled === false) {
    ctx.logger('dsh-cocos-workbench').info('disabled by config; no tool registered')
    return
  }

  const logger = ctx.logger('dsh-cocos-workbench')

  // The session switch. Built before the prompt section and before the tools:
  // the section asks it whether to stay quiet, and the gate has to exist before
  // the first agent can be created. It stays inert (`ready` is false) until
  // every tool name below is registered, because `tools.restrict()` rejects a
  // name that is not in the registry yet.
  const gate = installGate(ctx, {
    hidden: config.hidden === true,
    warn: (message) => logger.warn(message),
  })
  ctx.effect(() => () => gate.dispose(), 'dsh-cocos-workbench.gate')
  const disposeCommand = registerCocosCommand(ctx, gate)
  ctx.effect(() => () => disposeCommand(), 'dsh-cocos-workbench.command')

  // The Env Resolver is the single source of truth for "which Node / CLI /
  // engine". Install the config overrides before anything else can probe, so the
  // doctor tool and the daemon agree by construction.
  configureEnvironmentDefaults({
    ...(config.projectPath === undefined ? {} : { projectPath: config.projectPath }),
    ...(config.nodePath === undefined ? {} : { nodePath: config.nodePath }),
    ...(config.cliPath === undefined ? {} : { cliPath: config.cliPath }),
    ...(config.enginePath === undefined ? {} : { enginePath: config.enginePath }),
  })

  const daemonOptions: Parameters<typeof installMcpService>[0] = {
    ...(config.projectPath === undefined ? {} : { defaultProjectPath: config.projectPath }),
    ...(config.nodePath === undefined ? {} : { nodePath: config.nodePath }),
    ...(config.cliPath === undefined ? {} : { cliPath: config.cliPath }),
    ...(config.enginePath === undefined ? {} : { enginePath: config.enginePath }),
    ...(config.port === undefined ? {} : { preferredPort: config.port }),
    ...(config.startupTimeoutMs === undefined ? {} : { startupTimeoutMs: config.startupTimeoutMs }),
    ...(config.callTimeoutMs === undefined ? {} : { callTimeoutMs: config.callTimeoutMs }),
  }

  // The effect owns the service lifetime: disposing the plugin stops every
  // daemon. Installation itself is synchronous, so the tools below are usable
  // as soon as `apply` returns.
  ctx.effect(() => {
    setBuildLogger({
      debug: (message, ...args) => logger.debug(message, ...args),
      info: (message, ...args) => logger.info(message, ...args),
      warn: (message, ...args) => logger.warn(message, ...args),
    })
    installMcpService(daemonOptions)
    // Builds outlive the tool call that started them, so the manager is a
    // service with its own lifetime: it must be installed here (not lazily in
    // the tool) so a reload aborts in-flight builds instead of orphaning them.
    installBuildManager({
      ...(config.callTimeoutMs === undefined ? {} : { timeoutMs: Math.max(config.callTimeoutMs, 60_000) }),
    })
    // Previews are listening sockets, so they must be owned by the same effect:
    // a plugin reload has to close every port, not just drop the references.
    installPreviewManager()
    return async () => {
      await disposePreviewManager()
      await disposeBuildManager()
      await disposeMcpService()
      resetBuildLogger()
      logger.info('MCP daemons stopped; preview servers closed; build manager disposed')
    }
  }, 'dsh-cocos-workbench.daemon')

  // The prompt section comes before the tools: it tells the model the pipeline
  // order and the traps, which is what makes thirteen tools enough instead of
  // registering the server's ~105 MCP tools individually.
  registerSystemPrompt(ctx, (scope) => gate.isHidden(scope))

  ctx.tools.register(pingTool)
  // Layer 0: the environment self-check. It comes first because every other
  // tool's failure mode is "the environment is wrong", and this is the one that
  // says which part.
  registerDoctorTools(ctx)
  // Layer 1a: from nothing to a buildable project. It runs `cocos create` and
  // then creates the one scene a project needs before `cocos build` accepts it,
  // so it is the entry point of the "one sentence to a running artefact" chain.
  registerCreateTools(ctx)
  // Layer 1: the three scene tools the model reaches for first. They wrap the
  // MCP scene operations so the model never has to learn the `options` shape.
  registerSceneTools(ctx)
  // Layer 1b: the asynchronous build. It returns a task id immediately and
  // pushes the outcome back into the session, because a web-mobile build takes
  // minutes — far longer than any tool call should block.
  registerBuildTools(ctx)
  // Layer 1c: the preview server. It serves the build output `cocos_build` just
  // produced, so it sits right after it: build → preview is the last two steps
  // of the "one sentence to a running artefact" chain.
  registerPreviewTools(ctx)
  // Layer 2: status, catalog search and the raw MCP escape hatch. The 105 MCP
  // tools are never registered individually.
  registerMcpTools(ctx)
  // Layer 3: closing the loop on the environment. `cocos_find_env` validates
  // paths the user names, `cocos_configure_env` persists one and re-probes, so a
  // missing checkout is a two-call fix instead of a hand-edited YAML file. They
  // come last because they are the answer to the failure `cocos_doctor` reports.
  registerFindEnvTools(ctx)
  registerConfigureEnvTools(ctx)

  // Every name the gate denies is registered now, so a mask computed from a
  // half-built registry can be replaced by the real one. Doing this last is the
  // whole point of the switch being a restriction rather than a registration
  // decision: the thirteen tools are always registered, and a hidden session only
  // stops seeing them.
  gate.markReady()

  // The workbench routes are a *soft* dependency: `webServer` is a host service
  // that the desktop profile may not provide at all. Reaching it through
  // `ctx.inject` instead of the plugin's own `inject` list means a host without
  // it leaves this child fiber pending and the thirteen tools above unaffected —
  // whereas a hard dependency would fail the whole plugin to assemble and take
  // the tool chain down with the panel.
  // `connection` 放在同一个 inject 里：每条路由都先过宿主的 DSH 访问校验，宿主给不出
  // 这个服务（或它没有 `requestRejection`）就一条路由都不注册。
  try {
    ctx.inject(['webServer', 'connection'], (webCtx) => {
      const scoped = webCtx as unknown as { webServer?: WebServerLike; connection?: ConnectionLike }
      if (scoped.webServer === undefined || typeof scoped.webServer.register !== 'function') return
      if (scoped.connection === undefined || typeof scoped.connection.requestRejection !== 'function') {
        logger.warn('workbench unavailable: the host connection service has no requestRejection (DSH too old)')
        return
      }
      installWorkbenchRoutes(scoped as WebServerContext)
      logger.info('workbench routes registered under /plugins/dsh-cocos-workbench')
    })
  } catch (error) {
    // A host whose context has no `inject` at all still gets the tools.
    logger.warn('workbench unavailable: %s', error instanceof Error ? error.message : String(error))
  }

  logger.info(
    'dsh-cocos-workbench %s loaded; cocos_ping, cocos_doctor, cocos_create, cocos_scene_create, cocos_scene_node, '
    + 'cocos_scene_query, cocos_build, cocos_preview, cocos_mcp_status, cocos_mcp_list, '
    + 'cocos_mcp_call, cocos_find_env, cocos_configure_env registered',
    version,
  )
}
