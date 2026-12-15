/**
 * Model-facing scene tools — the **first layer** of the tool layering.
 *
 * The Cocos MCP server exposes 105 tools. Registering all of them would flood
 * the model's context with schemas it almost never needs, so only the four
 * high-frequency scene operations are registered directly:
 *
 * - `cocos_scene_create` — create a scene asset (`scene-create`).
 * - `cocos_scene_node` — create / update / delete one node
 *   (`scene-create-node-by-type`, `scene-update-node`, `scene-delete-node`,
 *   merged behind one `action` argument).
 * - `cocos_scene_batch` — the same node operations, many per call
 *   (`runOneNodeOperation` in a loop, stopping at the first failure).
 * - `cocos_scene_query` — read the open scene or one node
 *   (`scene-query-current`, `scene-query-node`).
 *
 * Everything else stays reachable through the escape hatch
 * (`cocos_mcp_call`) after discovery through `cocos_mcp_list`.
 *
 * Two server quirks these wrappers hide:
 *
 * 1. **`options` nesting.** Most Cocos tools declare a single `options`
 *    parameter, so the wire arguments are `{ options: {...} }`, not flat.
 * 2. **`db://` URLs.** Asset locations are `db://` URLs rooted at the project's
 *    asset database: a directory is `db://assets`, an asset is
 *    `db://assets/Main.scene`. Only `[A-Za-z0-9_-./]` may follow `db://`.
 *
 * @module dsh-cocos-workbench/tools/scene-tools
 */

import { defineTool } from '@deepseek-ai/dsh-tools'
import type { InferArgs, JsonValue, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { Context } from '@deepseek-ai/cordis'
import type { McpToolOutcome } from '../daemon/types.js'
import { getMcpService } from '../mcp.js'
import { COCOS_SCENE_BATCH, COCOS_SCENE_CREATE, COCOS_SCENE_NODE, COCOS_SCENE_QUERY } from '../gating/names.js'
import { describeError } from './mcp-tools.js'
import { NO_PROJECT_REASON, resolveProjectPath, workspaceKeyOfAgent } from './project.js'

/**
 * `NodeType` values accepted by `scene-create-node-by-type`.
 *
 * Mirrors `src/core/scene/common/node.ts` in cocos-cli; the server rejects any
 * other spelling, so the enum is closed here as well.
 */
const NODE_TYPES = [
  'Empty',
  'Terrain',
  'Camera',
  'Sprite',
  'SpriteSplash',
  'Graphics',
  'Label',
  'Mask',
  'Particle',
  'TiledMap',
  'Capsule',
  'Cone',
  'Cube',
  'Cylinder',
  'Plane',
  'Quad',
  'Sphere',
  'Torus',
  'Button',
  'Canvas',
  'EditBox',
  'Layout',
  'PageView',
  'ProgressBar',
  'RichText',
  'ScrollView',
  'Slider',
  'Toggle',
  'ToggleGroup',
  'VideoPlayer',
  'WebView',
  'Widget',
  'Light-Directional',
  'Light-Sphere',
  'Light-Spot',
  'Light-Probe-Group',
  'Light-Reflection-Probe',
] as const

/** Render budget for one scene payload; deeper queries stay on the escape hatch. */
const RENDER_LIMIT = 6_000

/** Most operations one `cocos_scene_batch` call takes; the rest go into another call. */
const MAX_BATCH_OPERATIONS = 200

/** Wall-clock budget for a whole batch; every operation still has its own `timeoutMs`. */
const BATCH_BUDGET_MS = 600_000

/**
 * Slack between the batch's own budget and the host-level deadline declared on
 * the tool, so the batch normally stops itself and still reports `applied`.
 */
const BATCH_HOST_SLACK_MS = 30_000

/**
 * The per-node fields `cocos_scene_node` takes, in one place.
 *
 * `cocos_scene_batch` builds its `operations.items` from this same object and
 * {@link BatchOperation} is derived from it, so the single-node schema, the
 * batched schema and the TS type cannot drift apart — a field added or reworded
 * here lands on both tools at once.
 */
const NODE_OPERATION_FIELDS = {
  action: {
    type: 'string',
    required: true,
    enum: ['create', 'update', 'delete'],
    description: 'Operation to perform: create, update or delete.',
  },
  path: {
    type: 'string',
    required: true,
    description:
      'Node path. For "create": the parent path ("/" = scene root, "Canvas" is child of root), or the '
      + 'sibling anchor when insertSide is set. For "update"/"delete": the node path itself.',
  },
  nodeType: {
    type: 'string',
    enum: NODE_TYPES,
    description: 'Node type for "create" (required there), e.g. "Sprite", "Label", "Canvas", "Empty".',
  },
  name: {
    type: 'string',
    description: 'Node name for "create"; new name for "update". Characters / \\ : * ? " < > | are not allowed.',
  },
  insertSide: {
    type: 'string',
    enum: ['before', 'after'],
    description: 'For "create": insert beside the sibling at `path` instead of appending inside it.',
  },
  workMode: {
    type: 'string',
    enum: ['2d', '3d'],
    description: 'For "create": 2D or 3D node mode. Defaults to the project/scene mode.',
  },
  keepWorldTransform: {
    type: 'boolean',
    description: 'For "create"/"delete": preserve the world transform across the operation.',
  },
  position: {
    type: 'object',
    additionalProperties: false,
    properties: {
      x: { type: 'number', description: 'X in local space.' },
      y: { type: 'number', description: 'Y in local space.' },
      z: { type: 'number', description: 'Z in local space.' },
    },
    description: 'Position for "create" (initial) or "update" (new value).',
  },
  rotation: {
    type: 'object',
    additionalProperties: false,
    properties: {
      x: { type: 'number', description: 'Euler angle around X, in degrees.' },
      y: { type: 'number', description: 'Euler angle around Y, in degrees.' },
      z: { type: 'number', description: 'Euler angle around Z, in degrees.' },
    },
    description: 'Euler rotation (degrees) for "update".',
  },
  scale: {
    type: 'object',
    additionalProperties: false,
    properties: {
      x: { type: 'number', description: 'X scale.' },
      y: { type: 'number', description: 'Y scale.' },
      z: { type: 'number', description: 'Z scale.' },
    },
    description: 'Local scale for "update".',
  },
  active: { type: 'boolean', description: 'For "update": node active flag.' },
  layer: { type: 'integer', description: 'For "update": layer bitmask the node belongs to.' },
  mobility: {
    type: 'integer',
    enum: [0, 1, 2],
    description: 'For "update": 0 = Static, 1 = Stationary, 2 = Movable.',
  },
} as const satisfies ParameterSchemaSpec

/** One node operation, exactly as {@link NODE_OPERATION_FIELDS} describes it. */
type BatchOperation = InferArgs<typeof NODE_OPERATION_FIELDS>

/** Flattened Cocos result envelope, shared by the three scene tools. */
interface SceneOutcome {
  ok: boolean
  tool: string
  code?: number
  reason?: string
  data?: JsonValue
  text?: string
}

/** Output schema shared by every scene tool (kept literal for the validator). */
const SCENE_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean', description: 'True when the Cocos operation reported success (code < 400).' },
    tool: { type: 'string', description: 'Underlying MCP tool that was invoked.' },
    code: { type: 'integer', description: 'Business status code from the Cocos result envelope (200 = success).' },
    reason: { type: 'string', description: 'Failure reason from the Cocos result envelope.' },
    data: { type: 'json', description: 'Business payload returned by the Cocos tool.' },
    text: { type: 'string', description: 'Raw server text, set only when there is no structured payload.' },
  },
} as const

/** Project one MCP outcome onto the scene tools' output shape. */
function toSceneOutcome(tool: string, outcome: McpToolOutcome): SceneOutcome {
  const output: SceneOutcome = { ok: outcome.ok, tool }
  if (outcome.code !== undefined) output.code = outcome.code
  if (outcome.reason !== undefined) output.reason = outcome.reason
  if (outcome.data !== undefined) output.data = outcome.data as JsonValue
  else if (outcome.text !== '') output.text = outcome.text
  return output
}

/** Failure shape for local validation and transport errors. */
function failure(tool: string, reason: string): SceneOutcome {
  return { ok: false, tool, reason }
}

/** One-line/JSON renderer shared by the scene tools. */
function renderSceneOutcome(_args: unknown, value: SceneOutcome) {
  if (!value.ok) {
    const code = value.code === undefined ? '' : ` (code ${value.code})`
    return [{ type: 'text' as const, text: `${value.tool} failed${code}: ${value.reason ?? 'no reason given'}` }]
  }
  const header = `${value.tool} ok${value.code === undefined ? '' : ` (code ${value.code})`}`
  const payload = value.data === undefined
    ? (value.text ?? '')
    : JSON.stringify(value.data, null, 2)
  const body = payload.length > RENDER_LIMIT
    ? `${payload.slice(0, RENDER_LIMIT)}\n… (truncated; call cocos_mcp_call with a narrower query for the rest)`
    : payload
  return [{ type: 'text' as const, text: `${header}\n${body}` }]
}

/**
 * Call one MCP tool, converting a thrown RPC/transport error into a result.
 *
 * Business failures already come back as `ok: false`; this only catches the
 * JSON-RPC layer (unknown tool, zod argument rejection, dead server), whose
 * message is passed through verbatim because it carries the zod issue array.
 */
async function callScene(
  tool: string,
  args: Record<string, unknown>,
  options: { project?: string; workspace?: string; timeoutMs?: number; signal?: AbortSignal },
): Promise<SceneOutcome> {
  // 项目在这里解析，不在 `McpService` 里：`#defaultProjectPath` 是**全进程一份**的，
  // 让场景工具落到它上面，A 工作区选的项目会被 B 工作区的 `cocos_scene_*` 静默用掉。
  // `resolveProjectPath()` 会先看本工作区的记录，再退回配置默认值。
  const projectPath = resolveProjectPath(options.project, options.workspace)
  if (projectPath === undefined) return failure(tool, NO_PROJECT_REASON)

  const callOptions: { projectPath: string; timeoutMs?: number; signal?: AbortSignal } = { projectPath }
  if (options.timeoutMs !== undefined) callOptions.timeoutMs = options.timeoutMs
  if (options.signal !== undefined) callOptions.signal = options.signal
  try {
    const outcome = await getMcpService().mcpCall(tool, args, callOptions)
    return toSceneOutcome(tool, outcome)
  } catch (error) {
    return failure(tool, describeError(error))
  }
}

/** Drop `undefined` entries so the server sees only the arguments we mean. */
function compact(source: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined) out[key] = value
  }
  return out
}

/** `cocos_scene_create`: create a scene asset from a Cocos template. */
const sceneCreateTool = defineTool({
  name: COCOS_SCENE_CREATE,
  description:
    'Create a new scene asset in a Cocos Creator project (MCP tool `scene-create`). '
    + '`dbURL` is the target folder as an asset-database URL: the project asset root is `db://assets`, '
    + 'a subfolder is `db://assets/scenes`. Only characters A-Z a-z 0-9 _ - . / may follow `db://`. '
    + '`baseName` is the asset name without the `.scene` extension. `templateType` picks the template: '
    + '"2d" (UI scene, the default), "3d" (3D scene) or "quality" (high-quality pipeline). '
    + 'Returns {assetName, assetUuid, assetUrl, assetType}; use assetUrl with `cocos_mcp_call` → '
    + '`scene-open` to open it. Creating a scene does NOT open it.',
  parameters: {
    baseName: {
      type: 'string',
      required: true,
      description: 'Scene asset name without extension, e.g. "Main". Must be unique in the target folder.',
    },
    dbURL: {
      type: 'string',
      description: 'Target folder as a db:// URL. Defaults to "db://assets" (the project asset root).',
    },
    templateType: {
      type: 'string',
      enum: ['2d', '3d', 'quality'],
      description: 'Scene template. Defaults to "2d".',
    },
    project: {
      type: 'string',
      description: 'Absolute path to the Cocos project. Defaults to the session project.',
    },
    timeoutMs: {
      type: 'integer',
      description: 'Timeout in milliseconds. Defaults to 120000.',
    },
  },
  output: {
    schema: SCENE_OUTPUT_SCHEMA,
    render: renderSceneOutcome,
  },
  async execute(args, exec) {
    const dbURL = args.dbURL ?? 'db://assets'
    if (!dbURL.startsWith('db://')) {
      return failure('scene-create', `dbURL must start with "db://" (for example "db://assets"), got "${dbURL}".`)
    }
    return callScene(
      'scene-create',
      { options: compact({ dbURL, baseName: args.baseName, templateType: args.templateType }) },
      { project: args.project, workspace: workspaceKeyOfAgent(exec.agent), timeoutMs: args.timeoutMs, signal: exec.signal },
    )
  },
  presentCall(args) {
    // 新建一个场景资产文件，不是「跑一个动作」。
    return { card: 'generic', title: `cocos_scene_create ${args.baseName}`, kind: 'edit' }
  },
})

/** `cocos_scene_node`: create, update or delete one node in the open scene. */
const sceneNodeTool = defineTool({
  name: COCOS_SCENE_NODE,
  description:
    'Create, update or delete ONE node in the scene that is currently open in the Cocos editor. '
    + 'Pick the operation with `action`:\n'
    + '- "create" → `scene-create-node-by-type`. `path` is the PARENT path ("/" is the scene root, '
    + '"Canvas" is a child of the root); pass `insertSide` ("before"/"after") to instead place the new '
    + 'node beside the sibling at `path`. `nodeType` is required (e.g. "Sprite", "Label", "Canvas", '
    + '"Camera", "Empty"). Missing intermediate nodes are created automatically.\n'
    + '- "update" → `scene-update-node`. `path` is the node itself; supply `name` to rename and/or any of '
    + '`position`, `rotation` (Euler angles, degrees), `scale`, `active`, `layer`, `mobility`.\n'
    + '- "delete" → `scene-delete-node`. `path` is the node itself.\n'
    + 'Paths are node paths only — never append a component type (not "Canvas/Node1/cc.Label"); use '
    + '`cocos_mcp_call` → `scene-query-component` for components. Names may not contain / \\ : * ? " < > |. '
    + 'A scene must be open first (`scene-open`); node creation returns the new node path.',
  parameters: {
    ...NODE_OPERATION_FIELDS,
    project: {
      type: 'string',
      description: 'Absolute path to the Cocos project. Defaults to the session project.',
    },
    timeoutMs: { type: 'integer', description: 'Timeout in milliseconds. Defaults to 120000.' },
  },
  output: {
    schema: SCENE_OUTPUT_SCHEMA,
    render: renderSceneOutcome,
  },
  async execute(args, exec) {
    const options = {
      project: args.project,
      workspace: workspaceKeyOfAgent(exec.agent),
      timeoutMs: args.timeoutMs,
      signal: exec.signal,
    }

    // 与 `cocos_scene_batch` 走同一个函数、同一个 schema：两边各写一份的话，
    // 往一边加字段另一边就悄悄落后了，而它们的参数是同一套。
    return runOneNodeOperation(args as unknown as BatchOperation, options)
  },
  presentCall(args) {
    // kind 是 DSH 里与 MCP 工具注解对等的东西：UI 与策略层据此决定怎么呈现、要不要拦。
    // delete 是破坏性的，报 execute 会让「删除一个节点」和「跑一次构建」看起来同权。
    const kind = args.action === 'delete' ? 'delete' : args.action === 'update' ? 'edit' : 'execute'
    return { card: 'generic', title: `cocos_scene_node ${args.action} ${args.path}`, kind }
  },
})

/** `cocos_scene_query`: read the open scene, or one node inside it. */
const sceneQueryTool = defineTool({
  name: COCOS_SCENE_QUERY,
  description:
    'Read the scene that is currently open in the Cocos editor. Pick the scope with `target`:\n'
    + '- "current" (default) → `scene-query-current`: the open scene/prefab itself. Returns its name, '
    + 'prefab info and children. When no scene is open the call still succeeds but returns no data and '
    + 'reason "No scene is currently open.".\n'
    + '- "node" → `scene-query-node`: one node. `path` is a node path such as "Canvas/Button" ("/" is the '
    + 'root). Set `includeChildren` to get child identifiers and `includeComponents` to get the component '
    + 'list. Never append a component type to the path.\n'
    + 'Use this before `cocos_scene_node` to confirm a path exists. For component details use '
    + '`cocos_mcp_call` → `scene-query-component`.',
  parameters: {
    target: {
      type: 'string',
      enum: ['current', 'node'],
      description: 'What to read: "current" (default) = open scene, "node" = one node at `path`.',
    },
    path: {
      type: 'string',
      description: 'Node path for target "node", e.g. "Canvas" or "Canvas/Button". "/" is the scene root.',
    },
    includeChildren: {
      type: 'boolean',
      description: 'For target "node": include the child node identifiers. Defaults to false.',
    },
    includeComponents: {
      type: 'boolean',
      description: 'For target "node": include the component identifiers. Defaults to false.',
    },
    project: {
      type: 'string',
      description: 'Absolute path to the Cocos project. Defaults to the session project.',
    },
    timeoutMs: { type: 'integer', description: 'Timeout in milliseconds. Defaults to 120000.' },
  },
  output: {
    schema: SCENE_OUTPUT_SCHEMA,
    render: renderSceneOutcome,
  },
  async execute(args, exec) {
    const options = {
      project: args.project,
      workspace: workspaceKeyOfAgent(exec.agent),
      timeoutMs: args.timeoutMs,
      signal: exec.signal,
    }
    if ((args.target ?? 'current') === 'current') {
      return callScene('scene-query-current', {}, options)
    }
    if (args.path === undefined || args.path.trim() === '') {
      return failure('scene-query-node', 'target "node" requires `path`, e.g. "Canvas/Button" ("/" is the root).')
    }
    const queryOptions = compact({
      path: args.path,
      includeChildren: args.includeChildren,
      includeComponents: args.includeComponents,
    })
    return callScene('scene-query-node', { options: queryOptions }, options)
  },
  presentCall(args) {
    const scope = (args.target ?? 'current') === 'current' ? 'current' : `node ${args.path}`
    return { card: 'generic', title: `cocos_scene_query ${scope}`, kind: 'read' }
  },
})

/** Per-operation record in the batch answer. */
interface BatchEntry {
  index: number
  action: string
  /** Path the operation targeted; for create that is the PARENT (or sibling anchor), not the new node. */
  path: string
  /** Real path of the node a successful create made; absent for every other case. */
  createdPath?: string
  ok: boolean
  code?: number
  reason?: string
  /** Raw server text, kept for an operation that answered without a structured payload. */
  text?: string
  data?: JsonValue
}

/** What `cocos_scene_batch` returns. */
interface BatchOutcome {
  ok: boolean
  applied: number
  total: number
  stoppedAt?: number
  reason?: string
  results: BatchEntry[]
}

/** Renderer for the batch answer: one line per operation, failures spelled out. */
function renderBatchOutcome(_args: unknown, value: BatchOutcome) {
  // 还没跑任何一条就失败（比如 operations 是空数组）：说清原因即可，
  // 别拼出「停在 #undefined」这种读不懂的话。
  if (value.results.length === 0) {
    return [{ type: 'text' as const, text: `cocos_scene_batch failed: ${value.reason ?? 'no operations ran'}` }]
  }
  const head = value.ok
    ? `applied ${value.applied}/${value.total} operations`
    : `stopped after ${value.applied}/${value.total} operations (operation #${value.stoppedAt} failed: ${value.reason ?? 'no reason given'})`
  const lines = value.results.map((entry) => {
    const mark = entry.ok ? 'ok  ' : 'FAIL'
    const code = entry.code === undefined ? '' : ` (code ${entry.code})`
    const why = entry.ok ? '' : ` — ${entry.reason ?? entry.text ?? 'no reason given'}`
    // create 的 `path` 是**父路径**，不是新节点。照搬会打印出五条一样的
    // `create Canvas`，调用方只能自己再去查一遍；更糟的是照着这一行删东西会
    // 删掉父节点。结构化结果里另给了 `createdPath`，这里也只认它。
    const target = entry.action === 'create'
      ? (entry.createdPath ?? `${entry.path} → (new node)`)
      : entry.path
    return `  ${mark} #${entry.index} ${entry.action} ${target}${code}${why}`
  })
  // 与单节点工具同一个预算：一次几百条结果时别把整段文本顶进上下文。
  const kept: string[] = []
  let used = head.length
  for (const line of lines) {
    if (used + line.length + 1 > RENDER_LIMIT) break
    kept.push(line)
    used += line.length + 1
  }
  const omitted = lines.length - kept.length
  const tail = omitted === 0
    ? ''
    : `\n… (truncated: ${omitted} more result line(s) omitted; every record is still in the structured results)`
  return [{ type: 'text' as const, text: [head, ...kept].join('\n') + tail }]
}

/** Pull the new node's path out of a `scene-create-node-by-type` payload. */
function createdPathOf(data: JsonValue | undefined): string | undefined {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return undefined
  const path = (data as Record<string, unknown>).path
  return typeof path === 'string' && path !== '' ? path : undefined
}

/**
 * `cocos_scene_batch`: apply many node operations in one call.
 *
 * Why this exists: one MCP round trip measured at ~630 ms, and each
 * `cocos_scene_node` call is one round trip **plus** one model turn. Building a
 * menu with eight buttons therefore costs eight turns and five seconds of pure
 * transport. Batching makes it one turn.
 *
 * It stops at the first failure instead of pressing on. There is no transaction
 * across MCP calls, so a batch that keeps going after an error leaves the scene
 * in a state nobody planned; the honest answer is which operation broke and what
 * had already been applied, so the caller can decide whether to fix the rest or
 * undo by hand. The alternative — silently skipping failures — would report
 * success for a half-built scene.
 */
const sceneBatchTool = defineTool({
  name: COCOS_SCENE_BATCH,
  description:
    'Apply many node operations in one call, in order, stopping at the first failure. Use this instead of '
    + 'repeating `cocos_scene_node`: each single call costs a model turn plus a ~0.6 s editor round trip, so '
    + 'building a panel with eight buttons is eight turns one way and one turn here.\n'
    + '`operations` is an array; every entry takes the same NODE fields as `cocos_scene_node` '
    + '(`action`, `path`, `nodeType`, `name`, `position`, ...). `project` and `timeoutMs` stay on the call — '
    + 'an entry carrying any other key is rejected. Operations run sequentially, so a later entry '
    + 'may address a node an earlier entry created.\n'
    + 'Stops at the first failure and reports `applied` (how many landed), `stoppedAt` (the failing index) and '
    + 'one result per operation. There is no rollback — whatever ran before the failure stays applied, so fix '
    + 'the failing entry and re-run only the operations after it.\n'
    + 'Paths are node paths only — never append a component type (not "Canvas/Node1/cc.Label"); use '
    + '`cocos_mcp_call` → `scene-query-component` for components. A scene must be open first (`scene-open`).',
  parameters: {
    operations: {
      type: 'array',
      required: true,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: NODE_OPERATION_FIELDS,
        description: 'One node operation; the node fields are exactly the ones `cocos_scene_node` takes.',
      },
      description: `Operations to apply in order, at most ${MAX_BATCH_OPERATIONS} per call. Each entry takes the `
        + 'node fields of `cocos_scene_node`; `project` and `timeoutMs` belong to the call, not to an entry.',
    },
    project: {
      type: 'string',
      description: 'Absolute path to the Cocos project. Defaults to the session project.',
    },
    timeoutMs: {
      type: 'integer',
      description: `Timeout per operation in milliseconds. Defaults to 120000; the whole batch also stops at a `
        + `${BATCH_BUDGET_MS / 60_000}-minute budget.`,
    },
  },
  output: {
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ok: { type: 'boolean', description: 'True only when every operation succeeded.' },
        applied: { type: 'integer', description: 'How many operations were applied before stopping.' },
        total: { type: 'integer', description: 'How many operations were requested.' },
        stoppedAt: { type: 'integer', description: 'Index of the operation that failed; absent when all succeeded.' },
        reason: { type: 'string', description: 'Failure reason of the operation that stopped the batch.' },
        results: {
          type: 'array',
          description: 'One record per operation that ran, in order.',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              index: { type: 'integer', description: 'Position in the requested list, 0-based.' },
              action: { type: 'string', description: 'Operation that ran.' },
              path: { type: 'string', description: 'Node path it targeted; for create that is the parent (or sibling anchor), not the new node.' },
              createdPath: { type: 'string', description: 'Path of the node a successful create made; absent otherwise.' },
              ok: { type: 'boolean', description: 'Whether this operation succeeded.' },
              code: { type: 'integer', description: 'Business status code from the Cocos envelope.' },
              reason: { type: 'string', description: 'Failure reason for this operation.' },
              text: { type: 'string', description: 'Raw server text, set only when the operation returned no structured payload.' },
              data: { type: 'json', description: 'Payload returned by the Cocos tool, e.g. the new node path.' },
            },
          },
        },
      },
    },
    render: renderBatchOutcome,
  },
  // 宿主级兜底：比整批自己的预算宽一截，所以正常情况下是批量自己停下来并报出
  // `applied` / `stoppedAt`，而不是被宿主掐掉、丢掉已经落地的那部分信息。
  timeoutMs: BATCH_BUDGET_MS + BATCH_HOST_SLACK_MS,
  async execute(args, exec) {
    const raw = args.operations
    if (!Array.isArray(raw) || raw.length === 0) {
      return { ok: false, applied: 0, total: 0, reason: '`operations` must be a non-empty array.', results: [] } as BatchOutcome
    }
    if (raw.length > MAX_BATCH_OPERATIONS) {
      return {
        ok: false,
        applied: 0,
        total: raw.length,
        reason: `\`operations\` has ${raw.length} entries; one batch takes at most ${MAX_BATCH_OPERATIONS}. `
          + 'Split it and re-run the parts.',
        results: [],
      } as BatchOutcome
    }

    const options = {
      project: args.project,
      workspace: workspaceKeyOfAgent(exec.agent),
      timeoutMs: args.timeoutMs,
      signal: exec.signal,
    }

    // 整批自己的预算：`timeoutMs` 是**每条**的，宿主级 deadline 又比它宽一截，
    // 所以到点之后不再发下一条，剩下的按「停在第几条」如实报出去。
    const deadline = Date.now() + BATCH_BUDGET_MS
    const results: BatchEntry[] = []
    for (let index = 0; index < raw.length; index += 1) {
      const entry = raw[index] as unknown as BatchOperation
      const base: BatchEntry = { index, action: String(entry.action), path: String(entry.path), ok: false }
      const remaining = deadline - Date.now()
      if (remaining <= 0) {
        const reason = `batch time budget of ${BATCH_BUDGET_MS} ms ran out before operation #${index}`
        results.push({ ...base, reason })
        return { ok: false, applied: index, total: raw.length, stoppedAt: index, reason, results } as BatchOutcome
      }
      let outcome: SceneOutcome
      try {
        // 调用方给了每条超时才往下压；没给就走服务默认值，不去覆盖 `callTimeoutMs` 配置。
        const perCall = options.timeoutMs === undefined ? undefined : Math.min(options.timeoutMs, remaining)
        outcome = await runOneNodeOperation(entry, { ...options, timeoutMs: perCall })
      } catch (error) {
        outcome = failure('cocos_scene_batch', describeError(error))
      }
      const record: BatchEntry = { ...base, ok: outcome.ok }
      if (outcome.code !== undefined) record.code = outcome.code
      if (outcome.reason !== undefined) record.reason = outcome.reason
      if (outcome.text !== undefined) record.text = outcome.text
      if (outcome.data !== undefined) record.data = outcome.data
      // create 的 `path` 是父路径；新节点的真实路径单独给，结构化结果与渲染都认它。
      if (outcome.ok && base.action === 'create') {
        const created = createdPathOf(outcome.data)
        if (created !== undefined) record.createdPath = created
      }
      results.push(record)

      if (!outcome.ok) {
        // 没有事务：已经落地的操作留在场景里，如实报出停在第几条，
        // 调用方才能决定是补跑后面的还是手工回退。
        return {
          ok: false,
          applied: index,
          total: raw.length,
          stoppedAt: index,
          reason: outcome.reason ?? outcome.text ?? 'operation failed',
          results,
        } as BatchOutcome
      }
    }

    return { ok: true, applied: raw.length, total: raw.length, results } as BatchOutcome
  },
  presentCall(args) {
    const operations = Array.isArray(args.operations) ? args.operations : []
    const actions = operations.map(op => (op as { action?: unknown }).action)
    // 与 `cocos_scene_node` 同一套语义：delete 是破坏性的，create 是「跑一个动作」，
    // 其余是改。整批按最重的那一类呈现。
    const onlyCreates = operations.length > 0 && actions.every(action => action === 'create')
    return {
      card: 'generic',
      title: `cocos_scene_batch ${operations.length} operation${operations.length === 1 ? '' : 's'}`,
      kind: actions.includes('delete') ? 'delete' : onlyCreates ? 'execute' : 'edit',
    }
  },
})

/**
 * Run one node operation, mirroring what `cocos_scene_node` does per action.
 *
 * Kept as a function so the batch and the single-node tool cannot drift: both
 * build the same `options` payload, so a field added to one shows up in both.
 */
async function runOneNodeOperation(
  entry: BatchOperation,
  options: { project?: string; workspace?: string; timeoutMs?: number; signal?: AbortSignal },
): Promise<SceneOutcome> {
  if (entry.action === 'create') {
    if (entry.nodeType === undefined) {
      return failure('scene-create-node-by-type', 'action "create" requires `nodeType`, e.g. "Sprite" or "Empty".')
    }
    const createOptions = compact({
      path: entry.path,
      nodeType: entry.nodeType,
      name: entry.name,
      insertSide: entry.insertSide,
      workMode: entry.workMode,
      keepWorldTransform: entry.keepWorldTransform,
      position: entry.position,
    })
    return callScene('scene-create-node-by-type', { options: createOptions }, options)
  }

  if (entry.action === 'update') {
    const properties = compact({
      position: entry.position,
      rotation: entry.rotation,
      scale: entry.scale,
      active: entry.active,
      layer: entry.layer,
      mobility: entry.mobility,
    })
    if (entry.name === undefined && Object.keys(properties).length === 0) {
      return failure(
        'scene-update-node',
        'action "update" needs at least one change: `name` or one of position/rotation/scale/active/layer/mobility.',
      )
    }
    const updateOptions = compact({
      path: entry.path,
      name: entry.name,
      properties: Object.keys(properties).length === 0 ? undefined : properties,
    })
    return callScene('scene-update-node', { options: updateOptions }, options)
  }

  if (entry.action === 'delete') {
    return callScene('scene-delete-node', { options: compact({ path: entry.path, keepWorldTransform: entry.keepWorldTransform }) }, options)
  }

  // 本地校验失败没有对应的 MCP 工具名；这个函数两个工具共用，不能写成其中一个的名字。
  return failure('scene-node-operation', `unknown action "${String(entry.action)}"; use create, update or delete.`)
}

/** Register the first-layer scene tools on a context. */
export function registerSceneTools(ctx: Context): void {
  ctx.tools.register(sceneCreateTool)
  ctx.tools.register(sceneNodeTool)
  ctx.tools.register(sceneQueryTool)
  ctx.tools.register(sceneBatchTool)
}
