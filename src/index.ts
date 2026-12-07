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
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import { FileSystemSkillProvider } from '@deepseek-ai/dsh-skill-filesystem'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { setBuildLogger, resetBuildLogger } from './build/logger.js'
import { disposeActivity, installActivity } from './activity.js'
import { disposeBuildManager, installBuildManager } from './build/manager.js'
import { configureEnvironmentDefaults } from './env/resolver.js'
import { installGate } from './gating/gate.js'
import { COCOS_PING } from './gating/names.js'
import { disposeMcpService, installMcpService } from './mcp.js'
import { disposePreviewManager, installPreviewManager } from './preview/manager.js'
import { registerSystemPrompt } from './prompt.js'
import { registerBuildTools } from './tools/build-tools.js'
import { registerCreateTools } from './tools/create-tools.js'
import { registerConfigureEnvTools } from './tools/configure-env-tools.js'
import { registerDoctorTools } from './tools/doctor-tools.js'
import { registerFetchTools } from './tools/fetch-tools.js'
import { registerFindEnvTools } from './tools/find-env-tools.js'
import { registerGameTools } from './tools/game-tools.js'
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
 *
 * `skills` 刻意**不在**这里：技能是加分项，宿主没有 `@deepseek-ai/dsh-skill`
 * 时应该少一个技能，而不是让整行插件挂起、15 个工具一起消失。它在 `apply` 里用
 * `ctx.inject(['skills'], …)` 做软依赖，和下面 `webServer` 同一套路。
 */
export const inject = ['tools', 'systemPrompt']

/**
 * 随包发布的技能目录。
 *
 * `lib/index.js` 在包根下一层，所以 `../skills` 从模块 URL 出发正好落在
 * `<包>/skills`，不管装在哪里。写死相对路径是有意的：用 `process.cwd()` 会随
 * 会话工作区漂移，用绝对路径会让包不可移动。
 */
const SKILLS_DIR = fileURLToPath(new URL('../skills', import.meta.url))

/** Plugin config as written in the `cordis.patch.yml` row. */
export interface Config {
  /** Set `false` to load the plugin without registering any tool. */
  enabled?: boolean
  /**
   * 没有在「Cocos 工作台」里开过开关的工作区，工具默认可见还是隐藏。
   *
   * 缺省 `true`：15 个工具和 Cocos 提示段对每个工作区都是关的，直到在工作台里打开一次。
   * 那个选择记在 `<profile>/cocos-switch.json` 里，按工作区区分，跨重启保留。
   * 写 `false` 则全局可见、不看开关——给没有工作台可点的宿主（没有 `webServer`）留的出口。
   * 与 {@link Config.enabled} 无关：`enabled: false` 一个工具都不注册；`hidden` 全部注册、
   * 按工作区遮挡。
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

  // 随包发布的技能走宿主自己的技能注册表，而不是让用户手动拷到 `~/.dsh/skills/`。
  // 复用标准文件系统 provider，所以发现、frontmatter 解析、SKILL.md 加载都跟项目级
  // 技能完全一样，插件却仍然自带内容。
  //
  // 走 `ctx.inject` 而不是插件的 `inject` 列表：`skills` 是宿主服务，缺失时应该只是
  // 少一个技能，而不是整行插件挂起——那样 15 个工具会一起消失。
  //
  // 注册落在**全局层**：这一行挂在 profile 根，`ctx` 就是根上下文，每个 agent preset
  // 都看得到。`includeDefaultRoots: false` 是关键——否则这个 provider 会把自己的名字
  // 挂到 `~/.dsh/skills/`、项目 `.dsh/skills/` 等默认根上，跟宿主内置的 `filesystem`
  // provider 重复发现同一批技能，日志里刷一片「higher-priority skill already exists」。
  //
  // 同一层里重名由 rank 决出：本目录是 `custom`（rank 300），高于用户级
  // `~/.dsh/skills/`（rank 400）。所以用户自己那份 game-design 不会打架——装了插件
  // 就以插件版为准。
  try {
    ctx.inject(['skills'], (skillsCtx) => {
      skillsCtx.skills.registerProvider((control) => {
        return new FileSystemSkillProvider(skillsCtx, control, {
          providerName: 'cocos-workbench',
          includeDefaultRoots: false,
          customSkillDirs: [SKILLS_DIR],
        })
      })
      logger.info('bundled skills registered from %s', SKILLS_DIR)
    })
  } catch (error) {
    // 宿主没有 `inject`，或者技能服务缺席：工具链照旧。
    logger.warn('bundled skills unavailable: %s', error instanceof Error ? error.message : String(error))
  }

  // The workspace switch. Built before the prompt section and before the tools:
  // the section asks it whether to stay quiet, and the gate has to exist before
  // the first agent can be created. It stays inert (`ready` is false) until
  // every tool name below is registered, because `tools.restrict()` rejects a
  // name that is not in the registry yet.
  const gate = installGate(ctx, {
    hidden: config.hidden !== false,
    warn: (message) => logger.warn(message),
  })
  ctx.effect(() => () => gate.dispose(), 'dsh-cocos-workbench.gate')

  // 工作区活动状态：手机壳的渐变描边靠它决定转不转。装得早，是因为壳连上来时
  // 可能已经有会话在跑，晚装就漏掉那一段。它和 gate 读同一个 `cwd`、走同一个
  // `workspaceKey()`，两边的「工作区」才是同一个东西。
  const activity = installActivity(ctx, { warn: (message) => logger.warn(message) })
  ctx.effect(() => () => disposeActivity(), 'dsh-cocos-workbench.activity')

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
  // order and the traps, which is what makes fifteen tools enough instead of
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
  // Layer 1d: the agent playtest. It drives the very preview `cocos_preview`
  // serves — through the workbench shell the user is looking at — so the model
  // can test what it built and the user can watch it play.
  registerGameTools(ctx)
  // Layer 2: status, catalog search and the raw MCP escape hatch. The 105 MCP
  // tools are never registered individually.
  registerMcpTools(ctx)
  // Layer 3: closing the loop on the environment. `cocos_find_env` validates
  // paths the user names, `cocos_configure_env` persists one and re-probes, so a
  // missing checkout is a two-call fix instead of a hand-edited YAML file. They
  // come last because they are the answer to the failure `cocos_doctor` reports.
  registerFindEnvTools(ctx)
  registerConfigureEnvTools(ctx)
  // 环境安装时的下载：直连 GitHub 慢且不稳，它挑镜像并校验（见 docs/cocos-install-session-review-plan.md）。
  registerFetchTools(ctx)

  // Every name the gate denies is registered now, so a mask computed from a
  // half-built registry can be replaced by the real one. Doing this last is the
  // whole point of the switch being a restriction rather than a registration
  // decision: the fifteen tools are always registered, and a hidden session only
  // stops seeing them.
  gate.markReady()

  // The workbench routes are a *soft* dependency: `webServer` is a host service
  // that the desktop profile may not provide at all. Reaching it through
  // `ctx.inject` instead of the plugin's own `inject` list means a host without
  // it leaves this child fiber pending and the fifteen tools above unaffected —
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
      installWorkbenchRoutes(scoped as WebServerContext, gate)
      logger.info('workbench routes registered under /plugins/dsh-cocos-workbench')
    })
  } catch (error) {
    // A host whose context has no `inject` at all still gets the tools.
    logger.warn('workbench unavailable: %s', error instanceof Error ? error.message : String(error))
  }

  logger.info(
    'dsh-cocos-workbench %s loaded; cocos_ping, cocos_doctor, cocos_create, cocos_scene_create, cocos_scene_node, '
    + 'cocos_scene_query, cocos_build, cocos_preview, cocos_game, cocos_mcp_status, cocos_mcp_list, '
    + 'cocos_mcp_call, cocos_find_env, cocos_configure_env, cocos_fetch registered',
    version,
  )
}
