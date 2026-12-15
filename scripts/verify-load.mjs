/**
 * Load-time verification for dsh-cocos-workbench without booting DSH.
 *
 * Builds a real Cordis root context, installs the two services the plugin
 * depends on (`systemPrompt` from @deepseek-ai/dsh-system-prompt and `tools`
 * from @deepseek-ai/dsh-tools), loads this plugin exactly as the DSH loader
 * would (`ctx.plugin(module)`), and then asserts that `cocos_ping` is registered
 * and callable through the registry.
 *
 * This proves the things a skeleton must prove:
 *   1. the package entry resolves and exposes `name` / `inject` / `apply`;
 *   2. Cordis accepts `inject: ['tools']` and runs `apply` once the service is
 *      available;
 *   3. the registered tool passes registry validation and dispatches;
 *   4. the tool layering holds: the three scene tools plus the three MCP bridge
 *      tools are registered, and the 105-tool MCP catalog is NOT.
 *
 * Run with: npm run verify:load
 */

import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { ToolRuntime } from '@deepseek-ai/dsh-tools'

import * as plugin from '../lib/index.js'
import { BUILD_NOTICE_SOURCE } from '../lib/build/notice-source.js'
import { resolveProjectPath } from '../lib/tools/project.js'
import { resolve } from 'node:path'

/**
 * The tools this plugin registers today: the layer 0 environment check, the
 * layer 1a project scaffold, the layer 1 scene tools and the layer 2 bridge.
 * The build/preview tools belong to other tasks and are asserted by their own
 * verifiers, so this list stays scoped to what `apply` registers.
 */
const LAYERED_TOOLS = [
  'cocos_doctor',
  'cocos_create',
  'cocos_scene_create',
  'cocos_scene_node',
  'cocos_scene_batch',
  'cocos_scene_query',
  'cocos_mcp_status',
  'cocos_mcp_list',
  'cocos_mcp_call',
]

const checks = []
function check(label, ok, detail) {
  checks.push({ label, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`)
}

// 1. Module shape.
check('exports name', plugin.name === 'dsh-cocos-workbench', `name=${plugin.name}`)
check('exports apply', typeof plugin.apply === 'function')
check('exports version', typeof plugin.version === 'string', `version=${plugin.version}`)
check(
  'inject requests the tools service',
  Array.isArray(plugin.inject) && plugin.inject.includes('tools'),
  `inject=${JSON.stringify(plugin.inject)}`,
)

// 2. Load into a real Cordis context.
const ctx = new Context()
// Service plugins must finish starting before a dependent plugin can resolve
// its `inject`; each `ctx.plugin` returns a thenable fiber.
await ctx.plugin(SystemPrompt)
await ctx.plugin(ToolRuntime)
check('tools service is available', typeof ctx.tools === 'object')

// `ctx.plugin` returns a thenable fiber; awaiting it resolves once the plugin's
// injected services are available and `apply` has run.
const fiber = await ctx.plugin(plugin, { enabled: true })

// 3. The tool must be registered on the shared registry.
const definition = ctx.tools.get('cocos_ping')
check('cocos_ping is registered', definition !== undefined)
check('registry validates the definition', definition?.name === 'cocos_ping')
check(
  'schema is exposed to the model',
  ctx.tools.schemas().some((schema) => schema.name === 'cocos_ping'),
)

// 4. Dispatch it the way the agent loop would.
const result = await ctx.tools.execute({
  callId: 'verify-load-1',
  name: 'cocos_ping',
  arguments: {},
  signal: AbortSignal.timeout(10_000),
})
const text = result.content.map((block) => (block.type === 'text' ? block.text : `[${block.type}]`)).join('\n')
console.log(`\n--- cocos_ping result ---\n${text}\n`)
check('cocos_ping reports the plugin version', text.includes(plugin.version), text.split('\n')[0])

// 5. Tool layering: the exact model-visible surface, nothing more.
const schemas = ctx.tools.schemas().map((schema) => schema.name).sort()
check(
  'every layered tool is registered',
  LAYERED_TOOLS.every((name) => schemas.includes(name)),
  schemas.join(', '),
)
check(
  'cocos_mcp_list_tools was renamed to the contracted cocos_mcp_list',
  !schemas.includes('cocos_mcp_list_tools'),
)
check(
  'the MCP catalog is not registered as individual tools',
  !schemas.includes('scene-create') && !schemas.includes('scene-query-current'),
)

// 5b. `cocos_doctor` surface: it must be reachable and expose exactly the four
// knobs the resolver takes. The order is asserted sorted, so adding a knob is a
// deliberate edit here rather than a silent widening of the surface.
const doctorSchema = ctx.tools.schemas().find((schema) => schema.name === 'cocos_doctor')
check('cocos_doctor is registered', doctorSchema !== undefined)
check(
  'cocos_doctor takes project/enginePath/refresh/timeoutMs',
  JSON.stringify(Object.keys(doctorSchema?.parameters.properties ?? {}).sort())
    === JSON.stringify([
      'enginePath',
      'project',
      'refresh',
      'timeoutMs',
    ]),
  Object.keys(doctorSchema?.parameters.properties ?? {}).join(', '),
)
check(
  'cocos_doctor declares its structured output',
  // `schemas()` exposes only the model-visible surface (name/description/
  // parameters); the output schema lives on the registered definition.
  ctx.tools.get('cocos_doctor')?.output?.schema?.properties?.requiredFilesPass?.type === 'boolean'
  && ctx.tools.get('cocos_doctor')?.output?.schema?.properties?.fixes?.items?.properties?.cwd?.type === 'string',
  doctorSchema === undefined ? 'missing' : 'ok',
)

// 5c. `cocos_create` surface: it must expose the scaffold knobs, and its
// description has to carry the two facts a model cannot infer — that the CLI
// writes no assets/ and that an existing project is never overwritten.
const createSchema = ctx.tools.schemas().find((schema) => schema.name === 'cocos_create')
check('cocos_create is registered', createSchema !== undefined)
check(
  'cocos_create requires the target project directory',
  createSchema?.parameters.required?.includes('project') === true,
  JSON.stringify(createSchema?.parameters.required),
)
check(
  'cocos_create takes the scaffold and scene knobs',
  JSON.stringify(Object.keys(createSchema?.parameters.properties ?? {}).sort())
    === JSON.stringify(['project', 'sceneName', 'sceneTimeoutMs', 'skipScene', 'templateType', 'timeoutMs', 'type']),
  Object.keys(createSchema?.parameters.properties ?? {}).join(', '),
)
check(
  'cocos_create restricts type to 2d/3d',
  createSchema?.parameters.properties?.type?.enum?.join(',') === '2d,3d',
  JSON.stringify(createSchema?.parameters.properties?.type?.enum),
)
check(
  'cocos_create restricts templateType to the scene templates',
  createSchema?.parameters.properties?.templateType?.enum?.join(',') === '2d,3d,quality',
  JSON.stringify(createSchema?.parameters.properties?.templateType?.enum),
)
check(
  'cocos_create explains why the scaffold alone is not buildable',
  createSchema?.description?.includes('startScene') === true
    && createSchema?.description?.includes('NO assets/') === true,
  createSchema?.description?.slice(0, 80),
)
check(
  'cocos_create declares its structured output',
  ctx.tools.get('cocos_create')?.output?.schema?.properties?.buildable?.type === 'boolean'
  && ctx.tools.get('cocos_create')?.output?.schema?.properties?.sceneUrl?.type === 'string',
  createSchema === undefined ? 'missing' : 'ok',
)

const sceneCreateSchema = ctx.tools.schemas().find((schema) => schema.name === 'cocos_scene_create')
const sceneNodeSchema = ctx.tools.schemas().find((schema) => schema.name === 'cocos_scene_node')
const sceneBatchSchema = ctx.tools.schemas().find((schema) => schema.name === 'cocos_scene_batch')
const sceneQuerySchema = ctx.tools.schemas().find((schema) => schema.name === 'cocos_scene_query')
const listSchema = ctx.tools.schemas().find((schema) => schema.name === 'cocos_mcp_list')
const callSchema = ctx.tools.schemas().find((schema) => schema.name === 'cocos_mcp_call')

check(
  'cocos_scene_create exposes baseName as required',
  sceneCreateSchema !== undefined
    && sceneCreateSchema.parameters.required?.includes('baseName') === true,
  JSON.stringify(sceneCreateSchema?.parameters.required),
)
check(
  'cocos_scene_node exposes the action discriminator',
  sceneNodeSchema?.parameters.properties?.action?.enum?.join(',') === 'create,update,delete',
  JSON.stringify(sceneNodeSchema?.parameters.properties?.action?.enum),
)
check(
  'cocos_scene_node accepts every NodeType for create',
  Array.isArray(sceneNodeSchema?.parameters.properties?.nodeType?.enum)
    && sceneNodeSchema.parameters.properties.nodeType.enum.includes('Canvas')
    && sceneNodeSchema.parameters.properties.nodeType.enum.includes('Light-Reflection-Probe'),
  `${sceneNodeSchema?.parameters.properties?.nodeType?.enum?.length} node types`,
)
check(
  'cocos_scene_query defaults to the current scene',
  sceneQuerySchema?.parameters.properties?.target?.enum?.join(',') === 'current,node',
  JSON.stringify(sceneQuerySchema?.parameters.properties?.target?.enum),
)
check(
  'cocos_scene_batch takes an operations array, not a single node',
  sceneBatchSchema?.parameters.required?.includes('operations') === true
    && sceneBatchSchema?.parameters.properties?.operations?.type === 'array'
    && sceneBatchSchema?.parameters.properties?.path === undefined,
  JSON.stringify(sceneBatchSchema?.parameters.required),
)
check(
  'cocos_scene_batch accepts the same per-node fields as cocos_scene_node',
  (() => {
    const single = Object.keys(sceneNodeSchema?.parameters.properties ?? {})
    const batched = Object.keys(sceneBatchSchema?.parameters.properties?.operations?.items?.properties ?? {})
    // 单节点工具有的 action/path/nodeType/name/position...，批量项里都得有，
    // 否则「照搬过去」这件事就不成立，模型只能靠猜。
    const missing = single.filter((key) => !batched.includes(key) && key !== 'project' && key !== 'timeoutMs')
    return missing.length === 0
  })(),
  `missing: ${Object.keys(sceneNodeSchema?.parameters.properties ?? {})
    .filter((key) => !Object.keys(sceneBatchSchema?.parameters.properties?.operations?.items?.properties ?? {}).includes(key)
      && key !== 'project' && key !== 'timeoutMs')
    .join(',') || '(none)'}`,
)
check(
  'cocos_mcp_list takes a keyword, not a filter',
  listSchema?.parameters.properties?.keyword !== undefined
    && listSchema?.parameters.properties?.filter === undefined,
  Object.keys(listSchema?.parameters.properties ?? {}).join(','),
)
check(
  'cocos_mcp_call takes name plus arguments',
  callSchema?.parameters.required?.includes('name') === true
    && callSchema?.parameters.properties?.arguments !== undefined
    && callSchema?.parameters.properties?.args === undefined,
  Object.keys(callSchema?.parameters.properties ?? {}).join(','),
)

// 6. The scene tools reject bad input locally, before touching the daemon.
const missingDbURL = await ctx.tools.execute({
  callId: 'verify-load-2',
  name: 'cocos_scene_create',
  arguments: { baseName: 'Nope', dbURL: 'assets' },
  signal: AbortSignal.timeout(10_000),
})
const badDbURLText = missingDbURL.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n')
check(
  'cocos_scene_create rejects a dbURL without the db:// scheme',
  badDbURLText.includes('must start with "db://"'),
  badDbURLText.split('\n')[0],
)

const missingNodeType = await ctx.tools.execute({
  callId: 'verify-load-3',
  name: 'cocos_scene_node',
  arguments: { action: 'create', path: '/' },
  signal: AbortSignal.timeout(10_000),
})
const missingNodeTypeText = missingNodeType.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n')
check(
  'cocos_scene_node requires nodeType for create',
  missingNodeTypeText.includes('requires `nodeType`'),
  missingNodeTypeText.split('\n')[0],
)

const emptyUpdate = await ctx.tools.execute({
  callId: 'verify-load-4',
  name: 'cocos_scene_node',
  arguments: { action: 'update', path: 'Canvas' },
  signal: AbortSignal.timeout(10_000),
})
const emptyUpdateText = emptyUpdate.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n')
check(
  'cocos_scene_node requires a change for update',
  emptyUpdateText.includes('needs at least one change'),
  emptyUpdateText.split('\n')[0],
)

const missingPath = await ctx.tools.execute({
  callId: 'verify-load-5',
  name: 'cocos_scene_query',
  arguments: { target: 'node' },
  signal: AbortSignal.timeout(10_000),
})
const missingPathText = missingPath.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n')
check(
  'cocos_scene_query requires path for target "node"',
  missingPathText.includes('requires `path`'),
  missingPathText.split('\n')[0],
)

// 批量工具的空数组必须在本地就挡下来：放下去会得到一句「0 个操作都成功了」，
// 模型会以为改过了。
const emptyBatch = await ctx.tools.execute({
  callId: 'verify-load-5b',
  name: 'cocos_scene_batch',
  arguments: { operations: [] },
  signal: AbortSignal.timeout(10_000),
})
const emptyBatchText = emptyBatch.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n')
check(
  'cocos_scene_batch rejects an empty operations array',
  emptyBatchText.includes('non-empty array'),
  emptyBatchText.split('\n')[0],
)

// `cocos_create` rejects an unusable scene name before it spawns anything, so
// this check never touches the disk or the daemon.
const badSceneName = await ctx.tools.execute({
  callId: 'verify-load-6',
  name: 'cocos_create',
  arguments: { project: 'E:/nope/never-created', sceneName: 'Main.scene' },
  signal: AbortSignal.timeout(10_000),
})
const badSceneNameText = badSceneName.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n')
check(
  'cocos_create rejects a scene name that already carries the extension',
  badSceneNameText.includes('without the ".scene" extension'),
  badSceneNameText.split('\n')[0],
)
check(
  'cocos_create reports a local rejection without an error result',
  badSceneName.isError === false && badSceneName.value?.buildable === false,
  `isError=${badSceneName.isError} buildable=${badSceneName.value?.buildable}`,
)

// stop 不带 project、会话和配置里也没有项目时必须拒绝：以前它会调用无参的 stop()，
// 把所有项目的预览一起关掉。这里只看返回值，不碰任何真实的预览。
const blindStop = await ctx.tools.execute({
  callId: 'verify-load-7',
  name: 'cocos_preview',
  arguments: { action: 'stop' },
  signal: AbortSignal.timeout(10_000),
})
const blindStopText = blindStop.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n')
check(
  'cocos_preview stop with no project anywhere is rejected instead of stopping every preview',
  blindStop.isError === false && blindStop.value?.ok === false && blindStop.value?.action === 'stop',
  blindStopText.split('\n')[0],
)
check(
  'the rejected stop names the missing project as the reason',
  blindStopText.includes('No Cocos project is selected'),
  blindStopText.split('\n')[0],
)

// cocos_create 会关掉其它项目的预览（行为保留），工具描述里必须明说，模型才知道要重新起。
const createToolSchema = ctx.tools.schemas().find((schema) => schema.name === 'cocos_create')
check(
  'cocos_create says in its description that it closes the previews of other projects',
  typeof createToolSchema?.description === 'string'
  && createToolSchema.description.includes('closes the previews of every other project'),
  typeof createToolSchema?.description === 'string' ? `${createToolSchema.description.length} chars` : 'no schema',
)
const previewToolSchema = ctx.tools.schemas().find((schema) => schema.name === 'cocos_preview')
check(
  'cocos_preview says in its description that stop needs a project',
  typeof previewToolSchema?.description === 'string' && previewToolSchema.description.includes('with none it is rejected'),
  typeof previewToolSchema?.description === 'string' ? `${previewToolSchema.description.length} chars` : 'no schema',
)

// 相对路径的 project 一律当作"没有项目"：它会被按进程工作目录解析，而 DSH 的工作目录取决于怎么启动。
const ABSOLUTE_PROJECT = resolve('/', 'abs', 'dir')
check(
  'a relative project path is rejected rather than resolved against the working directory',
  resolveProjectPath('relative/dir') === undefined && resolveProjectPath('./here') === undefined,
  `relative/dir -> ${String(resolveProjectPath('relative/dir'))}`,
)
check(
  'an absolute project path is taken as-is',
  resolveProjectPath(ABSOLUTE_PROJECT) === ABSOLUTE_PROJECT,
  String(resolveProjectPath(ABSOLUTE_PROJECT)),
)

// cocos_mcp_call 是逃生口：以前把 data 全量 JSON 给模型，没有上限。结构化输出超过 20000 字符
// 要截断并标注。直接调 render，不碰任何 MCP 服务。
const callRender = ctx.tools.get('cocos_mcp_call')?.output?.render
const renderCall = (value) => (typeof callRender === 'function'
  ? callRender({ name: 'scene-dump', arguments: {} }, value).map((block) => (block.type === 'text' ? block.text : '')).join('\n')
  : '')
const bigData = { rows: Array.from({ length: 2000 }, (_, index) => ({ id: index, name: `node-${index}`, path: 'db://assets/main.scene' })) }
const bigText = renderCall({ ok: true, name: 'scene-dump', code: 200, data: bigData, text: '' })
const bigJsonLength = JSON.stringify(bigData, null, 2).length
check(
  'cocos_mcp_call caps a structured payload at 20000 characters',
  typeof callRender === 'function' && bigJsonLength > 20000 && bigText.length < bigJsonLength && bigText.length <= 20000 + 200,
  `json=${bigJsonLength} rendered=${bigText.length}`,
)
check(
  'cocos_mcp_call marks a capped payload as truncated and keeps its head',
  /truncated/i.test(bigText) && bigText.startsWith('scene-dump ok (code 200)\n{\n  "rows": [') && bigText.includes('"id": 1999') === false,
  bigText.slice(-140).replace(/\n/g, ' | '),
)
const smallText = renderCall({ ok: true, name: 'scene-dump', code: 200, data: { count: 3 }, text: '' })
check(
  'cocos_mcp_call leaves a small structured payload whole',
  smallText === 'scene-dump ok (code 200)\n{\n  "count": 3\n}',
  smallText,
)

// 6b. The build completion notice's message source is a v4 producer-owned kind.
// Session format v4 refuses `kind === 'plugin'` at admission, so the shape has
// to be pinned here in one place: a non-empty own kind, no private `plugin`
// field, and a frozen constant so a caller cannot mutate the identity in place.
const noticeSource = BUILD_NOTICE_SOURCE
check(
  'the build notice source is a frozen producer-owned kind, not the retired plugin wrapper',
  typeof noticeSource?.kind === 'string'
    && noticeSource.kind.length > 0
    && noticeSource.kind !== 'plugin'
    && /^plugin:/.test(noticeSource.kind)
    && noticeSource.plugin === undefined
    && Object.isFrozen(noticeSource) === true
    && Object.keys(noticeSource).join(',') === 'kind',
  `kind=${noticeSource?.kind} keys=${Object.keys(noticeSource ?? {}).join(',')} frozen=${Object.isFrozen(noticeSource)}`,
)

// 7. Unloading must unregister every tool.
await fiber.dispose()
check('dispose unregisters cocos_ping', ctx.tools.get('cocos_ping') === undefined)
check('dispose unregisters cocos_doctor', ctx.tools.get('cocos_doctor') === undefined)
check('dispose unregisters cocos_create', ctx.tools.get('cocos_create') === undefined)
check('dispose unregisters the scene tools', ctx.tools.get('cocos_scene_node') === undefined)
check('dispose unregisters the MCP bridge tools', ctx.tools.get('cocos_mcp_call') === undefined)

const failed = checks.filter((entry) => !entry.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`)
if (failed.length > 0) {
  console.error('FAILED:', failed.map((entry) => entry.label).join('; '))
  process.exitCode = 1
}
