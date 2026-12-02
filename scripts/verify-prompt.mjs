/**
 * Verification for the system-prompt section and the failure playbook.
 *
 * The section is only useful if it reaches the assembled prompt, so this script
 * does not stop at "the section was registered": it loads the plugin into a real
 * Cordis context, calls `ctx.systemPrompt.assemble()`, and inspects the rendered
 * text the model would actually receive.
 *
 * What it proves:
 *   1. the plugin now injects `systemPrompt` (and the service is required, not
 *      optional — a session without it must fail loudly rather than go silent);
 *   2. exactly one section is contributed, at an order inside the tool-guidance
 *      band (100-199), after the persona;
 *   3. the rendered text stays within the 30-line budget from design §8.7;
 *   4. the text carries the six pipeline steps, the three traps, and a pointer
 *      to `cocos_mcp_list` — and does NOT enumerate the 105 MCP tools;
 *   5. all ten failure modes from design §9 are present, each with a fix;
 *   6. the section follows the environment: once a snapshot exists, the engine
 *      version and path appear;
 *   7. unloading the plugin removes the section again.
 *
 * Run with: npm run verify:prompt
 */

import { Context } from '@deepseek-ai/cordis'
import SystemPrompt, { renderPrompt } from '@deepseek-ai/dsh-system-prompt'
import { ToolRuntime } from '@deepseek-ai/dsh-tools'

import * as plugin from '../lib/index.js'
import {
  FAILURE_PLAYBOOK,
  MAX_PROMPT_LINES,
  PROMPT_ORDER,
  PROMPT_SECTION_NAME,
  buildCocosPromptText,
  explainFailure,
  failureHint,
} from '../lib/prompt.js'

const checks = []
function check(label, ok, detail) {
  checks.push({ label, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`)
}

/**
 * Load the plugin into a fresh context and return the pieces the checks need.
 *
 * `hidden: false`：这里测的是提示段本身的措辞，不是工作区开关。下面有一次不带 scope 的
 * `assemble()`——没有会话就没有工作区可查，缺省（隐藏）下那一段会是空串。
 */
async function load(config = { enabled: true, hidden: false }) {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  const fiber = await ctx.plugin(plugin, config)
  return { ctx, fiber }
}

/** The section this plugin contributed to an assembly, by name. */
function sectionOf(assembly, name = PROMPT_SECTION_NAME) {
  return assembly.sections.find((section) => section.name === name)
}

// 1. Module shape.
check(
  'inject requests the systemPrompt service',
  Array.isArray(plugin.inject) && plugin.inject.includes('systemPrompt'),
  `inject=${JSON.stringify(plugin.inject)}`,
)
check(
  'inject still requests the tools service',
  Array.isArray(plugin.inject) && plugin.inject.includes('tools'),
)

// 2. The section reaches the real assembly.
const { ctx, fiber } = await load()

const assembly = await ctx.systemPrompt.assemble()
const section = sectionOf(assembly)
check('the Cocos section is in the assembly', section !== undefined, section?.name)

const prompt = renderPrompt(assembly)
check(
  'the rendered prompt carries the section',
  prompt.includes('## Cocos Creator 4 (dsh-cocos-workbench)'),
  `${prompt.length} chars`,
)

// 3. Ordering: tool guidance band, after the persona.
const persona = assembly.sections.find((entry) => entry.name.startsWith('deployment:'))
const orderIndex = assembly.sections.findIndex((entry) => entry.name === PROMPT_SECTION_NAME)
const personaIndex = persona === undefined ? -1 : assembly.sections.findIndex((entry) => entry.name === persona.name)
check(
  'the section sits in the tool-guidance order band',
  PROMPT_ORDER >= 100 && PROMPT_ORDER <= 199,
  `order=${PROMPT_ORDER}`,
)
check(
  'the section renders after the persona',
  personaIndex === -1 || orderIndex > personaIndex,
  `persona index ${personaIndex}, cocos index ${orderIndex}`,
)

// 4. Budget and content.
const text = section?.text ?? ''
const lines = text.split('\n')
check(
  `the section stays within ${MAX_PROMPT_LINES} lines`,
  lines.length <= MAX_PROMPT_LINES,
  `${lines.length} lines`,
)

for (const [step, tool] of [
  ['1.', 'cocos_doctor'],
  ['2.', 'cocos_configure_env'],
  ['3.', 'cocos_create'],
  ['4.', 'cocos_scene_create'],
  ['5.', 'cocos_build'],
  ['6.', 'cocos_preview'],
  ['7.', 'cocos_game'],
]) {
  check(`the pipeline names step ${step} ${tool}`, text.includes(`${step} ${tool}`), tool)
}

check(
  'the traps name the empty startScene failure',
  text.includes('startScene("")') && text.includes('exit 34'),
)
check(
  'the traps forbid the system Node',
  text.includes('system Node') && text.includes('ABI 137') && text.includes('ABI 141'),
)
check(
  'the traps forbid shell string paths',
  text.includes('spaces and Chinese characters'),
)
check(
  'the section points at cocos_mcp_list',
  text.includes('cocos_mcp_list') && text.includes('cocos_mcp_call'),
)
check(
  'the section does not enumerate the MCP catalog',
  !/scene-create-node-by-type\b/.test(text) && !/\bscene-add-component\b/.test(text),
  'no raw MCP tool names',
)

// 5. The failure playbook (design §9).
check('the playbook has all ten modes', FAILURE_PLAYBOOK.length === 10, `${FAILURE_PLAYBOOK.length} modes`)
const EXPECTED_IDS = [
  'system-node',
  'engine-uncompiled',
  'toolchain-missing',
  'empty-project',
  'port-conflict',
  'daemon-crash',
  'build-timeout',
  'path-encoding',
  'platform-unregistered',
  'declaration-silent',
]
for (const id of EXPECTED_IDS) {
  const mode = FAILURE_PLAYBOOK.find((entry) => entry.id === id)
  check(
    `failure mode ${id} is complete`,
    mode !== undefined
      && mode.symptom.length > 0
      && mode.cause.length > 0
      && mode.fix.length > 0
      && mode.automatic.length > 0,
    mode?.fix,
  )
}
check(
  'every failure mode is summarised in the section',
  FAILURE_PLAYBOOK.every((mode) => text.includes(mode.fix)),
  `${FAILURE_PLAYBOOK.length} fixes`,
)
// 工具链是可选项：只有构建真的因缺可执行文件失败才提这条，而且要先问用户。
{
  const mode = FAILURE_PLAYBOOK.find((entry) => entry.id === 'toolchain-missing')
  check(
    'the toolchain repair is gated on a real build failure and asks the user first',
    mode !== undefined
      && mode.symptom.startsWith('a build fails')
      && !mode.symptom.includes('`static/tools` is incomplete')
      && mode.fix.includes('ask the user first'),
    `${mode?.symptom} → ${mode?.fix}`,
  )
}

// 6. Recognition: the playbook can be applied to a real error string.
const NODE_ABI_ERROR = "Error: The module was compiled against a different Node.js version using "
  + 'NODE_MODULE_VERSION 137. This version of Node.js requires NODE_MODULE_VERSION 141.'
check(
  'a NODE_MODULE_VERSION error maps to the system-node mode',
  explainFailure(NODE_ABI_ERROR)?.id === 'system-node',
)
check(
  'the hint carries the repair command',
  failureHint(NODE_ABI_ERROR).includes('unset `nodePath`'),
  failureHint(NODE_ABI_ERROR),
)
check(
  'a startScene error maps to the empty-project mode',
  explainFailure('Build parameter startScene("") validation failed')?.id === 'empty-project',
)
check(
  'an EADDRINUSE error maps to the port-conflict mode',
  explainFailure('Error: listen EADDRINUSE: address already in use 127.0.0.1:9527')?.id === 'port-conflict',
)
check(
  'an unrelated error maps to nothing',
  explainFailure('Something entirely unexpected happened') === undefined,
)
check(
  'an unrelated error produces no hint',
  failureHint('Something entirely unexpected happened') === '',
)

// 7. The section follows the environment once a probe has run.
const beforeProbe = buildCocosPromptText()
check(
  'before probing, the engine line says so',
  beforeProbe.includes('not probed yet'),
)

const { resolveEnvironment } = await import('../lib/env/resolver.js')
const snapshot = await resolveEnvironment({ timeoutMs: 60_000 })
const afterProbe = buildCocosPromptText()
check(
  'after probing, the engine version and path appear',
  snapshot.engine.path !== null
    && afterProbe.includes(snapshot.engine.path)
    && (snapshot.engine.version === null || afterProbe.includes(snapshot.engine.version)),
  snapshot.engine.path === null ? 'no engine found on this machine' : `${snapshot.engine.path} v${snapshot.engine.version}`,
)
check(
  'the probed section still fits the line budget',
  afterProbe.split('\n').length <= MAX_PROMPT_LINES,
  `${afterProbe.split('\n').length} lines`,
)

// 8. Unloading removes the section.
await fiber.dispose()
const afterDispose = await ctx.systemPrompt.assemble()
check(
  'dispose removes the section from the assembly',
  sectionOf(afterDispose) === undefined,
)
check(
  'dispose leaves the persona in place',
  afterDispose.sections.some((entry) => entry.name.startsWith('deployment:')),
)

// Summary.
const failed = checks.filter((entry) => !entry.ok)
console.log('')
console.log(`${checks.length - failed.length}/${checks.length} checks passed`)
if (failed.length > 0) {
  console.log('')
  for (const entry of failed) console.log(`FAILED: ${entry.label}${entry.detail ? ` — ${entry.detail}` : ''}`)
  process.exitCode = 1
}
