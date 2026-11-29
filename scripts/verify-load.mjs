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
