/**
 * Model-facing tools for the MCP bridge — the **second layer** of the tool
 * layering.
 *
 * The 105 Cocos tools are never registered as 105 DSH tools. Instead:
 *
 * - `cocos_mcp_status` — inspect (and optionally start/stop/restart) the
 *   per-project daemon without running a tool call.
 * - `cocos_mcp_list` — search the server's tool catalog by keyword, so the
 *   model discovers one tool at a time instead of paying for the whole
 *   ~496 KB listing up front.
 * - `cocos_mcp_call` — the generic escape hatch: call any MCP tool by name.
 *
 * The high-frequency scene operations are wrapped as dedicated tools in
 * `./scene-tools.js`; everything else goes through this module.
 *
 * @module dsh-cocos-workbench/tools/mcp-tools
 */

import { defineTool } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-tools'
import type { Context } from '@deepseek-ai/cordis'
import { DaemonError, McpRpcError } from '../daemon/errors.js'
import type { McpToolInfo, McpToolOutcome } from '../daemon/types.js'
import type { DaemonStatus } from '../daemon/types.js'
import { getMcpService, hasMcpService } from '../mcp.js'
import { COCOS_MCP_CALL, COCOS_MCP_LIST, COCOS_MCP_STATUS } from '../gating/names.js'
import { failureHint } from '../prompt.js'
import { selectionOf } from '../workbench/project-selection.js'
import { NO_PROJECT_REASON, resolveProjectPath, workspaceKeyOfAgent } from './project.js'

/**
 * 这个调用能看见哪些 daemon。
 *
 * daemon 注册表是进程级的（`McpService.statuses()` 返回全部），而「哪些是我的」按工作区算：
 *
 * - 给了 `project`：只那一个；
 * - 有工作区且记着项目：只那一个；
 * - 有工作区但没记着项目：**一个都没有**。早先这里退化成「全部」，于是 B 工作区
 *   还没打开项目时，`cocos_mcp_status` 会列出 A 工作区的 daemon，`stop` 还能把它停掉；
 * - 拿不到工作区（旧壳、脚本）：全部，与改造前一致。
 *
 * @returns 可见的 daemon 状态；`undefined` 表示「要的是全部」。
 */
export function visibleDaemons(
  service: { statuses(): DaemonStatus[]; status(projectPath: string): DaemonStatus | undefined },
  requested: string | undefined,
  workspace: string | undefined,
): DaemonStatus[] {
  if (requested !== undefined) {
    const one = service.status(requested)
    return one === undefined ? [] : [one]
  }
  if (workspace === undefined) return service.statuses()
  const own = selectionOf(workspace)
  if (own === undefined || own === null) return []
  const one = service.status(own)
  return one === undefined ? [] : [one]
}

/** Shape of one status row as exposed to the model. */
interface StatusView {
  project: string
  state: string
  pid?: number
  port?: number
  url?: string
  restarts: number
  inflight: number
  lastError?: string
  logTail: string[]
}

/** Convert a daemon status into the tool's canonical output row. */
function statusView(status: {
  projectPath: string
  state: string
  pid?: number
  port?: number
  url?: string
  restarts: number
  inflight: number
  lastError?: string
  logTail: string[]
}): StatusView {
  const view: StatusView = {
    project: status.projectPath,
    state: status.state,
    restarts: status.restarts,
    inflight: status.inflight,
    logTail: status.logTail.slice(-15),
  }
  if (status.pid !== undefined) view.pid = status.pid
  if (status.port !== undefined) view.port = status.port
  if (status.url !== undefined) view.url = status.url
  if (status.lastError !== undefined) view.lastError = status.lastError
  return view
}

/** `cocos_mcp_status`: report daemon state, optionally acting on it. */
const statusTool = defineTool({
  name: COCOS_MCP_STATUS,
  description:
    'Report the Cocos MCP server (daemon) state for one project or for every project this session '
    + 'touched. The daemon is the long-lived `cocos start-mcp-server` process that exposes the scene '
    + 'and asset tools. Actions: "status" (default) only reports; "start" boots the server and waits '
    + 'for the MCP handshake (cold start takes 30-40s, so this can take a minute); "stop" kills the '
    + 'process tree; "restart" stops then starts and resets the automatic-restart budget. Use this '
    + 'after a failure to see the captured log tail before retrying.',
  parameters: {
    project: {
      type: 'string',
      description: 'Absolute path to the Cocos project. Defaults to the session project.',
    },
    action: {
      type: 'string',
      enum: ['status', 'start', 'stop', 'restart'],
      description: 'What to do. Defaults to "status".',
    },
  },
  output: {
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ok: { type: 'boolean', description: 'True when the requested action completed.' },
        message: { type: 'string', description: 'One-line human summary.' },
        daemons: {
          type: 'array',
          description: 'State of each known daemon.',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              project: { type: 'string', description: 'Project path.' },
              state: { type: 'string', description: 'idle | starting | ready | busy | stopping | failed.' },
              pid: { type: 'integer', description: 'OS pid of the server process.' },
              port: { type: 'integer', description: 'Listening port.' },
              url: { type: 'string', description: 'MCP endpoint URL.' },
              restarts: { type: 'integer', description: 'Automatic restarts used so far.' },
              inflight: { type: 'integer', description: 'Tool calls currently in flight.' },
              lastError: { type: 'string', description: 'Last failure message, if any.' },
              logTail: {
                type: 'array',
                description: 'Last captured output lines from the server process.',
                items: { type: 'string' },
              },
            },
          },
        },
      },
    },
    render(_args, value) {
      const lines = [value.message ?? 'status']
      for (const daemon of value.daemons ?? []) {
        const where = daemon.port === undefined ? 'not listening' : `port ${daemon.port}`
        lines.push(`- ${daemon.project ?? '?'}: ${daemon.state ?? '?'} (${where}, restarts ${daemon.restarts ?? 0})`)
        if (daemon.lastError !== undefined) lines.push(`  last error: ${daemon.lastError}`)
        for (const line of (daemon.logTail ?? []).slice(-5)) lines.push(`  | ${line}`)
      }
      // A daemon that died for a recognisable reason gets its repair command.
      // Newline, not space: explainFailure scans line by line, and a single-line blob
      // would make one logTail entry's WARN accuse a successful status.
      const hint = failureHint(lines.join('\n'))
      if (hint !== '') lines.push(hint)
      return [{ type: 'text', text: lines.join('\n') }]
    },
  },
  async execute(args, exec) {
    if (!hasMcpService()) {
      return {
        ok: false,
        message: 'dsh-cocos-workbench is not active in this session (plugin disabled or unloaded).',
        daemons: [],
      }
    }
    const service = getMcpService()
    const action = args.action ?? 'status'
    // 工作区隔离：与 `cocos_mcp_list` / `cocos_mcp_call` 走同一套解析——
    // 显式 `project` > 本工作区记着的项目 > 配置文件里的显式默认。
    //
    // 这里曾经写成「有工作区才解析、否则一律 undefined」，于是没有 `exec.agent`
    // 的调用（手工 Context 起插件的验证脚本、旧壳）即使插件配置了 `projectPath`
    // 也会被判成「没选项目」，`action: 'start'` 直接失败。
    const workspace = workspaceKeyOfAgent(exec.agent)
    const target = resolveProjectPath(args.project, workspace)

    try {
      if (action === 'stop') {
        await service.stop(target)
      } else if (action === 'restart') {
        if (target === undefined) {
          return { ok: false, message: `restart failed: ${NO_PROJECT_REASON}`, daemons: [] }
        }
        await service.restart(target)
      } else if (action === 'start') {
        if (target === undefined) {
          return { ok: false, message: `start failed: ${NO_PROJECT_REASON}`, daemons: [] }
        }
        await service.healthCheck(target)
      }
      const daemons = visibleDaemons(service, target, workspace).map(statusView)
      return {
        ok: true,
        message: `${action}: ${daemons.length} daemon(s) known`,
        daemons,
      }
    } catch (error) {
      const daemons = visibleDaemons(service, target, workspace).map(statusView)
      return {
        ok: false,
        message: `${action} failed: ${describeError(error)}`,
        daemons,
      }
    }
  },
  presentCall(args) {
    return { card: 'generic', title: `cocos_mcp_status ${args.action ?? 'status'}`, kind: 'read' }
  },
})

/** Tool-name prefixes the server groups its catalog by, longest first. */
const TOOL_GROUPS = [
  'reference-image',
  'configuration',
  'particle',
  'builder',
  'system',
  'prefab',
  'assets',
  'file',
  'scene',
] as const

/** Description budget per row, so a keyword search cannot flood the context. */
const DESCRIPTION_LIMIT = 160

/**
 * `cocos_mcp_call` 是逃生口，一次调用可能带回整棵场景树：结构化输出超过这个长度就截断，
 * 并在结尾标明原长度。
 */
const STRUCTURED_OUTPUT_LIMIT = 20_000

/**
 * Group a tool name by catalog prefix, then by infix.
 *
 * Prefix alone is not enough: `apply-prefab-changes`, `revert-prefab` and
 * `unpack-prefab` are prefab tools whose names lead with a verb. Bucketing them
 * by their first segment would emit five meaningless one-tool groups instead of
 * one `prefab` group, which is exactly the signal the model needs.
 */
function groupOf(toolName: string): string {
  for (const group of TOOL_GROUPS) {
    if (toolName === group || toolName.startsWith(`${group}-`)) return group
  }
  for (const group of TOOL_GROUPS) {
    if (toolName.includes(`-${group}-`) || toolName.endsWith(`-${group}`)) return group
  }
  const head = toolName.split('-')[0]
  return head === undefined || head === '' ? 'other' : head
}

/** Count the catalog by group, biggest group first. */
function groupCounts(tools: readonly McpToolInfo[]): Array<{ group: string; count: number }> {
  const counts = new Map<string, number>()
  for (const tool of tools) {
    const group = groupOf(tool.name)
    counts.set(group, (counts.get(group) ?? 0) + 1)
  }
  return [...counts.entries()]
    .map(([group, count]) => ({ group, count }))
    .sort((left, right) => right.count - left.count || left.group.localeCompare(right.group))
}

/** `cocos_mcp_list`: discover the server's tool catalog by keyword. */
const listTool = defineTool({
  name: COCOS_MCP_LIST,
  description:
    'Search the Cocos MCP tool catalog by keyword and get back a short list of tool names with '
    + 'one-line descriptions — the discovery step before `cocos_mcp_call`. The server exposes about '
    + '105 tools grouped as scene (36), assets (36), reference-image (8), builder (7), particle (6), '
    + 'prefab (5), file (4), system (2) and configuration (1); the full catalog is deliberately NOT '
    + 'registered as individual DSH tools. Call this with a keyword such as "prefab", "particle", '
    + '"build" or "component" to find the exact tool name, then invoke it with `cocos_mcp_call`. '
    + 'Called with no keyword it returns only the group counts, which is the cheap way to see what '
    + 'exists. Set `includeSchema` for a keyword whose arguments you need to read exactly.',
  parameters: {
    keyword: {
      type: 'string',
      description:
        'Case-insensitive keyword matched against tool name, title and description, e.g. "prefab", '
        + '"particle", "scene-query" or "build". Omit it to get just the catalog group counts.',
    },
    project: {
      type: 'string',
      description: 'Absolute path to the Cocos project. Defaults to the session project.',
    },
    includeSchema: {
      type: 'boolean',
      description: 'Also return each match\'s full input JSON schema. Use only with a narrow keyword.',
    },
  },
  output: {
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        total: { type: 'integer', description: 'Total tools on the server.' },
        matched: { type: 'integer', description: 'Tools returned after matching the keyword.' },
        groups: {
          type: 'array',
          description: 'Catalog breakdown by tool-name prefix, biggest group first.',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              group: { type: 'string', description: 'Tool-name prefix, e.g. "scene" or "assets".' },
              count: { type: 'integer', description: 'Tools in that group.' },
            },
          },
        },
        tools: {
          type: 'array',
          description: 'Matching tools, name plus a shortened description.',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              name: { type: 'string', description: 'MCP tool name to pass to cocos_mcp_call.' },
              description: { type: 'string', description: 'What the tool does (shortened).' },
              inputSchema: { type: 'json', description: 'Input JSON Schema, only when includeSchema was requested.' },
            },
          },
        },
        note: { type: 'string', description: 'Guidance for the next step.' },
      },
    },
    render(_args, value) {
      const lines = [`${value.matched ?? 0} of ${value.total ?? 0} Cocos MCP tools`]
      const groups = value.groups ?? []
      if (groups.length > 0) {
        lines.push(`groups: ${groups.map((entry) => `${entry.group} ${entry.count}`).join(', ')}`)
      }
      for (const tool of value.tools ?? []) {
        const summary = tool.description === undefined ? '' : ` — ${tool.description.slice(0, DESCRIPTION_LIMIT)}`
        lines.push(`- ${tool.name}${summary}`)
        if (tool.inputSchema !== undefined) {
          lines.push(`  schema: ${JSON.stringify(tool.inputSchema).slice(0, 1_500)}`)
        }
      }
      if (value.note !== undefined) lines.push(value.note)
      return [{ type: 'text', text: lines.join('\n') }]
    },
  },
  async execute(args, exec) {
    const service = getMcpService()
    // 工作区隔离：不带 `project` 时按本工作区的记录解析，不落到进程级默认值。
    const projectPath = resolveProjectPath(args.project, workspaceKeyOfAgent(exec.agent))
    if (projectPath === undefined) {
      throw new Error(NO_PROJECT_REASON)
    }
    const all = await service.mcpListTools({ projectPath })
    const keyword = args.keyword?.trim().toLowerCase()
    const groups = groupCounts(all)
    const includeSchema = args.includeSchema === true

    if (keyword === undefined || keyword === '') {
      return {
        total: all.length,
        matched: all.length,
        groups,
        tools: [],
        note: 'Pass `keyword` (for example "prefab", "particle" or "scene-query") to list matching '
          + 'tool names, then call one with `cocos_mcp_call`.',
      }
    }

    const matched = all.filter((tool) => matches(tool, keyword))
    // Descriptions are shortened: a broad keyword can match dozens of tools.
    const tools = matched.map((tool) => {
      const row: { name: string; description?: string; inputSchema?: JsonValue } = { name: tool.name }
      if (tool.description !== undefined) row.description = tool.description.slice(0, DESCRIPTION_LIMIT)
      if (includeSchema && tool.inputSchema !== undefined) row.inputSchema = tool.inputSchema as JsonValue
      return row
    })

    const result: {
      total: number
      matched: number
      groups: typeof groups
      tools: typeof tools
      note?: string
    } = { total: all.length, matched: tools.length, groups, tools }
    if (tools.length === 0) {
      result.note = `No tool name, title or description contains "${keyword}". Try a broader keyword `
        + 'such as "scene", "assets", "prefab", "particle" or "builder".'
    } else if (!includeSchema) {
      result.note = 'Call again with includeSchema=true and this keyword to read the argument schemas, '
        + 'then invoke the tool with `cocos_mcp_call`.'
    }
    return result
  },
  presentCall(args) {
    const scope = args.keyword === undefined ? 'catalog' : `"${args.keyword}"`
    return { card: 'generic', title: `cocos_mcp_list ${scope}`, kind: 'read' }
  },
})

/** Does a tool match a lowercase keyword against name, title or description? */
function matches(tool: McpToolInfo, keyword: string): boolean {
  if (tool.name.toLowerCase().includes(keyword)) return true
  if (tool.title !== undefined && tool.title.toLowerCase().includes(keyword)) return true
  return tool.description !== undefined && tool.description.toLowerCase().includes(keyword)
}

/** `cocos_mcp_call`: invoke any MCP tool by name. */
const callTool = defineTool({
  name: COCOS_MCP_CALL,
  description:
    'Call any tool on the Cocos MCP server by name — the escape hatch to all ~105 scene, asset, '
    + 'prefab, particle, builder, file and reference-image operations that are not wrapped as dedicated '
    + 'DSH tools. Discover names with `cocos_mcp_list({keyword})`. Prefer `cocos_scene_create`, '
    + '`cocos_scene_node`, `cocos_scene_batch` and `cocos_scene_query` for scene work: they already flatten the `options` '
    + 'argument and validate paths. When calling directly, note that MOST Cocos tools take a single '
    + '`options` object rather than flat arguments — for example scene-create needs '
    + '{"options":{"dbURL":"db://assets","baseName":"MyScene","templateType":"2d"}} and scene-open needs '
    + '{"options":{"dbURLOrUUID":"db://assets/Main.scene"}}. Asset locations are db:// URLs rooted at '
    + '`db://assets`. Tools without parameters take {}. If you get an "Invalid arguments" error, read '
    + 'the returned zod issue list: it names the missing or wrongly typed property exactly.',
  parameters: {
    name: {
      type: 'string',
      required: true,
      description: 'MCP tool name, e.g. "scene-open", "scene-query-component" or "create-prefab-from-node".',
    },
    arguments: {
      type: 'object',
      additionalProperties: true,
      description:
        'Arguments object for the tool, usually {"options": {...}}. Use {} for tools that take none.',
    },
    project: {
      type: 'string',
      description: 'Absolute path to the Cocos project. Defaults to the session project.',
    },
    timeoutMs: {
      type: 'integer',
      description: 'Timeout in milliseconds. Defaults to 120000; builds may need several minutes.',
    },
  },
  output: {
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ok: { type: 'boolean', description: 'True when the tool reported success.' },
        name: { type: 'string', description: 'Tool that was called.' },
        code: { type: 'integer', description: 'Business status code from the Cocos result envelope.' },
        reason: { type: 'string', description: 'Human-readable reason from the Cocos result envelope.' },
        data: { type: 'json', description: 'Business payload from the Cocos result envelope.' },
        text: { type: 'string', description: 'Raw text content returned by the server.' },
      },
    },
    render(_args, value) {
      if (!value.ok) {
        const reason = value.reason ?? value.text
        const head = `${value.name} failed${value.code === undefined ? '' : ` (code ${value.code})`}: ${reason}`
        // A recognised failure mode carries its repair command, so the model
        // does not have to re-read the system prompt to know what to do next.
        // Same reason as the status render above: keep the boundary between the
        // transport reason and the payload text, so the line filter cannot discard
        // a real error just because it shared a line with a benign WARN.
        const hint = failureHint([value.reason ?? '', value.text].filter((s) => s !== '').join('\n'))
        return [{ type: 'text', text: hint === '' ? head : `${head}\n${hint}` }]
      }
      const payload = value.data === undefined
        ? value.text
        : clipStructured(JSON.stringify(value.data, null, 2))
      return [{ type: 'text', text: `${value.name} ok${value.code === undefined ? '' : ` (code ${value.code})`}\n${payload}` }]
    },
  },
  async execute(args, exec) {
    const service = getMcpService()
    // 工作区隔离：`cocos_mcp_call` 是 105 个工具的总入口，它要是落到进程级默认项目，
    // A 工作区选的项目就会被 B 工作区的调用静默用掉。
    const projectPath = resolveProjectPath(args.project, workspaceKeyOfAgent(exec.agent))
    if (projectPath === undefined) {
      throw new Error(NO_PROJECT_REASON)
    }
    const callOptions: { projectPath: string; timeoutMs?: number; signal?: AbortSignal } = {
      projectPath,
      signal: exec.signal,
    }
    if (args.timeoutMs !== undefined) callOptions.timeoutMs = args.timeoutMs

    const outcome = await service.mcpCall(
      args.name,
      (args.arguments ?? {}) as Record<string, unknown>,
      callOptions,
    )
    return toOutput(outcome)
  },
  presentCall(args) {
    return { card: 'generic', title: `cocos_mcp_call ${args.name}`, kind: 'execute' }
  },
})

/** 截断超长的结构化输出，并在结尾标明原长度。 */
function clipStructured(payload: string): string {
  if (payload.length <= STRUCTURED_OUTPUT_LIMIT) return payload
  return `${payload.slice(0, STRUCTURED_OUTPUT_LIMIT)}\n… (truncated: the first ${STRUCTURED_OUTPUT_LIMIT} of ${payload.length} characters; `
    + 'narrow the query to see the rest)'
}

/** Project one outcome onto the tool's canonical output shape. */
function toOutput(outcome: McpToolOutcome): {
  ok: boolean
  name: string
  code?: number
  reason?: string
  data?: JsonValue
  text: string
} {
  const output: {
    ok: boolean
    name: string
    code?: number
    reason?: string
    data?: JsonValue
    text: string
  } = { ok: outcome.ok, name: outcome.name, text: outcome.text }
  if (outcome.code !== undefined) output.code = outcome.code
  if (outcome.reason !== undefined) output.reason = outcome.reason
  if (outcome.data !== undefined) output.data = outcome.data as JsonValue
  return output
}

/**
 * Render a daemon/MCP failure as one line.
 *
 * JSON-RPC messages are preserved verbatim: for argument validation the text is
 * the serialised zod issue array, which is exactly what the model needs.
 */
export function describeError(error: unknown): string {
  if (error instanceof McpRpcError) {
    return `MCP error ${error.rpcCode}: ${error.message}`
  }
  if (error instanceof DaemonError) {
    const tail = error.details?.logTail
    const suffix = Array.isArray(tail) && tail.length > 0
      ? ` | server log: ${tail.slice(-5).join(' | ')}`
      : ''
    return `${error.code}: ${error.message}${suffix}`
  }
  return error instanceof Error ? error.message : String(error)
}

/** Register the MCP bridge tools on a context. */
export function registerMcpTools(ctx: Context): void {
  ctx.tools.register(statusTool)
  ctx.tools.register(listTool)
  ctx.tools.register(callTool)
}
