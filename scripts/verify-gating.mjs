/**
 * 工作区级工具开关（`src/gating/`）的验证。
 *
 * 每条断言都对着模型看到的那份可见性解析结果（`ctx.tools.schemas(scope)`）做，宿主是真实的
 * Cordis scope，按宿主的方式搭——不对着 gate 自己的账本断言。开关一律经真实的
 * `POST /tools` 写入：那是产品里唯一的写入口，绕开它去调 gate 就等于没测路由。
 *
 * scope 拓扑是宿主真实的那一个，而不是设计稿假设的那一个：
 * `@deepseek-ai/dsh-agent-presets` 把每个 agent 的 scope 都挂在 preset 的 standing
 * composition 下（`mount()` / `composeFrom()` 都调 `bindScopeParent(agentKey, standing.key)`），
 * 所以父 agent 和它的子 agent 在那个 standing scope 下是*兄弟*。加在父 scope 上的 restriction
 * 到不了子——下面有断言——这正是 gate 要给每个 agent 的 scope 各自戴一层 mask 的原因。
 *
 * 持久化：每个宿主用一个一次性的 profile 目录（`DSH_PROFILE_DIR`），所以这个脚本既不会读、
 * 也不会写开发机真实的 `<profile>/cocos-switch.json`——哪怕它是在 DSH 的 shell 工具里跑的
 * （那时宿主会把 `DSH_PROFILE_DIR` 注入到环境里）。
 *
 * Run with: npm run verify:gating
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { CommandRuntime } from '@deepseek-ai/dsh-commands'
import { bindScopeParent, createScope, scopeChainOf } from '@deepseek-ai/dsh-scope'

import * as plugin from '../lib/index.js'
import { GATEABLE_TOOLS, GATEABLE_TOOL_COUNT } from '../lib/gating/names.js'
import { SWITCH_FILE_NAME, workspaceKey } from '../lib/gating/store.js'
import { ROUTE_PREFIX, statusTable } from '../lib/workbench/routes.js'
import { WB_CODES } from '../lib/workbench/types.js'
import { bootHost, post, request } from './fake-webserver.mjs'

const checks = []
function check(label, ok, detail) {
  checks.push({ label, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail === undefined ? '' : ` — ${detail}`}`)
}

/** Names of the Cocos tools one scope can see, sorted. */
function cocosNames(ctx, scope) {
  return ctx.tools
    .schemas(scope)
    .map((schema) => schema.name)
    .filter((name) => name.startsWith('cocos_'))
    .sort()
}

/** 两个互不相干的工作区；只当字符串键用，不需要真的存在。 */
const WS_A = 'E:/work/game-a'
const WS_B = 'E:/work/game-b'

/** 一次性 profile 目录的根；每个宿主在下面占一个子目录。 */
const PROFILE_ROOT = mkdtempSync(join(tmpdir(), 'verify-gating-'))
let profileSeq = 0
/** 宿主用来定位 profile 的三个变量，降级用例会临时删掉它们。 */
const PROFILE_VARS = ['DSH_PROFILE_DIR', 'DSH_HOME', 'DSH_PROFILE']

/**
 * 起一个隔离的宿主：全部替身服务 + 插件 + preset 的 standing scope。
 *
 * @param config - 插件那一行的 config。
 * @param options - `profileDir` 复用一个已有的 profile 目录（重启往返用）；`inMemory` 删掉
 *   全部 profile 变量，模拟宿主给不出目录的情形。
 */
async function host(config = {}, options = {}) {
  if (options.inMemory) {
    for (const name of PROFILE_VARS) delete process.env[name]
  } else {
    process.env.DSH_PROFILE_DIR = options.profileDir ?? join(PROFILE_ROOT, `p${(profileSeq += 1)}`)
    // 真实宿主的 profile 目录一定存在（它靠这个目录解析 node_modules）；记录文件写不进
    // 一个不存在的目录，所以替身也必须先把目录建出来，否则每条用例都在测降级路径。
    mkdirSync(process.env.DSH_PROFILE_DIR, { recursive: true })
  }
  const h = await bootHost(plugin, config, { extraServices: [CommandRuntime] })
  const standingKey = {}
  const standing = createScope(h.ctx, standingKey)
  return { ...h, standingKey, standing, profileDir: process.env.DSH_PROFILE_DIR ?? null }
}

/**
 * 造一个 agent，做法与 `dsh-agent-loop` + `dsh-agent-presets` 一致：以 agent 为键的 scope，
 * 挂到 preset 的 standing composition 下，ctx 同时带着 scope 和 `agent` 属性。
 *
 * 同时把它登记成 `sessions` 服务里的一条会话，于是路由可以经 `sid` 解析出它的工作区——
 * 真实宿主里会话头上的 `cwd` 就是这么来的。
 */
function mintAgent(h, header) {
  const agent = { session: { header, append: async () => {} } }
  const scope = createScope(h.ctx, agent)
  bindScopeParent(agent, h.standingKey)
  agent.ctx = scope.ctx.extend({ agent })
  return agent
}

/** 造一个带工作区的人类会话。 */
function mintIn(h, id, cwd) {
  h.sessions.add(id, cwd)
  return mintAgent(h, cwd === undefined ? { id } : { id, cwd })
}

/** Announce an agent the way the registry does, so the gate hears about it. */
async function announce(ctx, agent) {
  await ctx.parallel('agent/created', { agent })
}

/** 经真实的 `POST /tools` 翻开关，返回新的 `/state`。 */
async function switchTools(h, sid, cwd, enabled) {
  h.sessions.add(sid, cwd)
  const response = await post(h.port, `${ROUTE_PREFIX}/tools`, { sid, enabled })
  if (response.status !== 200) throw new Error(`POST /tools answered ${response.status}: ${response.text}`)
  return response.body.data
}

/** `GET /state?sid=` 里的 `tools` 那一位。 */
async function toolsOf(h, sid) {
  const response = await request(h.port, `${ROUTE_PREFIX}/state?sid=${encodeURIComponent(sid)}`)
  if (response.status !== 200) throw new Error(`GET /state answered ${response.status}: ${response.text}`)
  return response.body.data.tools
}

/** The Cocos section of one prompt assembly, or '' when it is suppressed. */
function cocosSection(assembly) {
  return assembly.sections.find((section) => section.name === 'dsh-cocos-workbench:cocos')?.text ?? ''
}

async function teardown(h) {
  await h.standing.dispose()
  await h.fiber.dispose()
  await h.webServerFiber.dispose()
}

async function main() {
  // ── 0. names.ts is the single source of truth for the gated set. ──
  {
    const h = await host()
    const registered = cocosNames(h.ctx, undefined)
    check(
      'GATEABLE_TOOLS covers every registered cocos_* tool and nothing else',
      JSON.stringify([...registered]) === JSON.stringify([...GATEABLE_TOOLS].sort()),
      `registered=${registered.length} gateable=${GATEABLE_TOOL_COUNT}`,
    )
    check(
      'the gated set has no duplicates',
      new Set(GATEABLE_TOOLS).size === GATEABLE_TOOL_COUNT,
      `${new Set(GATEABLE_TOOLS).size}`,
    )
    // 开关搬进了工作台，对话命令随之删除。这条守住「删了就是删了」：命令注册表里不该再
    // 有它，否则一个仍然存在的 `/cocos` 会让两套入口各说各话。
    const descriptors = h.ctx.get('commands').list({ id: 'descriptor-probe' })
    check(
      'no command named "cocos" is registered any more',
      descriptors.every((entry) => entry.name !== 'cocos'),
      descriptors.map((entry) => entry.name).filter((name) => /cocos/.test(name)).join(',') || '(none)',
    )
    await teardown(h)
  }

  // ── 1. 默认关闭：没开过的工作区看不到任何 Cocos 工具。 ──
  {
    const h = await host()
    const agent = mintIn(h, 'default', WS_A)
    await announce(h.ctx, agent)
    const names = cocosNames(h.ctx, agent)
    check('默认：一个没开过的工作区起步时零个 Cocos 工具', names.length === 0, names.join(', ') || '(none)')
    check(
      '默认：工具仍然全量注册在全局（不是按需注册）',
      cocosNames(h.ctx, undefined).length === GATEABLE_TOOL_COUNT,
      `${cocosNames(h.ctx, undefined).length}`,
    )
    const tools = await toolsOf(h, 'default')
    check(
      '默认：/state 报开关为关，来源是配置',
      tools.enabled === false && tools.source === 'config',
      JSON.stringify(tools),
    )
    check(
      '默认：/state 同时给出规范化后的键与原始 cwd',
      tools.workspace === workspaceKey(WS_A) && tools.cwd === WS_A,
      `${tools.workspace} | ${tools.cwd}`,
    )
    await teardown(h)
  }

  // ── 2. 开关本体：经真实路由开、关、反复开，都不留残留。 ──
  {
    const h = await host()
    const agent = mintIn(h, 'toggle', WS_A)
    await announce(h.ctx, agent)

    await switchTools(h, 'toggle', WS_A, true)
    check('开：这个工作区出现全部 15 个工具', cocosNames(h.ctx, agent).length === GATEABLE_TOOL_COUNT,
      `${cocosNames(h.ctx, agent).length}`)
    const on = await toolsOf(h, 'toggle')
    check('开：/state 报开关为开，来源是工作区记录', on.enabled === true && on.source === 'workspace', JSON.stringify(on))
    const result = await h.ctx.tools.execute({
      callId: 'verify-gating-ping',
      name: 'cocos_ping',
      arguments: {},
      signal: AbortSignal.timeout(10_000),
    })
    const text = result.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n')
    check('开：cocos_ping 仍然可以分发', text.includes(plugin.version), text.split('\n')[0])

    await switchTools(h, 'toggle', WS_A, false)
    check('关：零个 Cocos 工具留下', cocosNames(h.ctx, agent).length === 0, cocosNames(h.ctx, agent).join(', ') || '(none)')
    check('关：全局视图仍然是 15 个', cocosNames(h.ctx, undefined).length === GATEABLE_TOOL_COUNT)

    for (let i = 0; i < 5; i += 1) {
      await switchTools(h, 'toggle', WS_A, false)
      await switchTools(h, 'toggle', WS_A, true)
    }
    check(
      '五次关/开循环之后仍是完整的一组（没有泄漏的 mask）',
      cocosNames(h.ctx, agent).length === GATEABLE_TOOL_COUNT,
      `${cocosNames(h.ctx, agent).length}`,
    )
    for (let i = 0; i < 5; i += 1) await switchTools(h, 'toggle', WS_A, false)
    await switchTools(h, 'toggle', WS_A, true)
    check(
      '五次重复的关被一次开完全撤销',
      cocosNames(h.ctx, agent).length === GATEABLE_TOOL_COUNT,
      `${cocosNames(h.ctx, agent).length}`,
    )

    // 关掉之后走一步：pre-step 是 mask 的「安全网」，不能把关闭态修成开启态。
    await switchTools(h, 'toggle', WS_A, false)
    await h.ctx.waterfall('agent/pre-step', { agent }, () => ({ kind: 'enter' }))
    check('一次 pre-step 不会把关掉的工作区修成开启', cocosNames(h.ctx, agent).length === 0)

    // 落盘的形状：文件在 profile 目录下，键是规范化后的工作区路径。
    const file = join(h.profileDir, SWITCH_FILE_NAME)
    const onDisk = JSON.parse(readFileSync(file, 'utf8'))
    check(
      '记录落在 <profile>/cocos-switch.json，键是规范化后的工作区',
      onDisk.version === 1 && onDisk.workspaces[workspaceKey(WS_A)] === false,
      JSON.stringify(onDisk),
    )
    check('/state 说这个选择会跨重启保留', on.persisted === true, String(on.persisted))
    await teardown(h)
  }

  // ── 3. 两个工作区互不影响；同一工作区的多个会话一起变。 ──
  {
    const h = await host()
    const a = mintIn(h, 'session-a', WS_A)
    const a2 = mintIn(h, 'session-a2', WS_A)
    const b = mintIn(h, 'session-b', WS_B)
    for (const agent of [a, a2, b]) await announce(h.ctx, agent)
    check('两个工作区起步时都看不到工具', cocosNames(h.ctx, a).length === 0 && cocosNames(h.ctx, b).length === 0)

    await switchTools(h, 'session-a', WS_A, true)
    check('工作区 A 开：A 的会话看到 15 个', cocosNames(h.ctx, a).length === GATEABLE_TOOL_COUNT)
    check('工作区 A 开：B 的会话仍然是零个', cocosNames(h.ctx, b).length === 0)
    check(
      '工作区 A 开：A 的另一个会话在同一次调用里跟着变',
      cocosNames(h.ctx, a2).length === GATEABLE_TOOL_COUNT,
      `${cocosNames(h.ctx, a2).length}`,
    )

    await switchTools(h, 'session-a', WS_A, false)
    check(
      '工作区 A 关：A 的每个会话都重新隐藏',
      cocosNames(h.ctx, a).length === 0 && cocosNames(h.ctx, a2).length === 0,
    )
    await switchTools(h, 'session-b', WS_B, true)
    check(
      '工作区 B 开：A 不受影响，B 可见',
      cocosNames(h.ctx, a).length === 0 && cocosNames(h.ctx, b).length === GATEABLE_TOOL_COUNT,
    )
    const toolsB = await toolsOf(h, 'session-b')
    check('/state 给 B 的会话报的是 B 的 cwd', toolsB.cwd === WS_B, String(toolsB.cwd))
    await teardown(h)
  }

  // ── 4. 持久化：写入 → 卸载 → 新实例读同一个 profile → 仍然生效。 ──
  {
    const first = await host()
    const before = mintIn(first, 'before-restart', WS_A)
    await announce(first.ctx, before)
    await switchTools(first, 'before-restart', WS_A, true)
    check('重启前的宿主里工作区已开', cocosNames(first.ctx, before).length === GATEABLE_TOOL_COUNT)
    const profileDir = first.profileDir
    await teardown(first)

    // 新宿主、新会话、新 agent：可见只可能来自磁盘上的那份记录。
    const second = await host({}, { profileDir })
    const reborn = mintIn(second, 'after-restart', WS_A)
    const untouched = mintIn(second, 'untouched', WS_B)
    for (const agent of [reborn, untouched]) await announce(second.ctx, agent)
    check(
      '重启之后工作区仍然是开的',
      cocosNames(second.ctx, reborn).length === GATEABLE_TOOL_COUNT,
      `${cocosNames(second.ctx, reborn).length}`,
    )
    check('重启之后没开过的工作区仍然是关的', cocosNames(second.ctx, untouched).length === 0)
    const after = await toolsOf(second, 'after-restart')
    check('重启之后 /state 仍把状态归因到工作区记录', after.source === 'workspace' && after.enabled === true, JSON.stringify(after))
    await teardown(second)
  }

  // ── 5. 路径键归一：同一个目录的几种写法是同一条记录。 ──
  {
    const h = await host()
    await switchTools(h, 'key-source', WS_A, true)
    // 实测同一个工作区的会话头里盘符既有 `E:\` 也有 `e:\`；尾斜杠和分隔符同理。
    const spellings = ['E:\\WORK\\Game-A\\', 'e:/work/game-a', 'E:/work/game-a/']
    for (const [index, cwd] of spellings.entries()) {
      const agent = mintIn(h, `spelling-${index}`, cwd)
      await announce(h.ctx, agent)
      check(
        `"${cwd}" 解析到同一条工作区记录`,
        cocosNames(h.ctx, agent).length === GATEABLE_TOOL_COUNT,
        `${cocosNames(h.ctx, agent).length}`,
      )
    }
    check(
      'workspaceKey 折叠分隔符、尾斜杠与大小写',
      workspaceKey('E:\\WORK\\Game-A\\') === workspaceKey('e:/work/game-a'),
      `${workspaceKey('E:\\WORK\\Game-A\\')} vs ${workspaceKey('e:/work/game-a')}`,
    )
    const onDisk = JSON.parse(readFileSync(join(h.profileDir, SWITCH_FILE_NAME), 'utf8'))
    const keys = Object.keys(onDisk.workspaces)
    check('几种写法在文件里只占一个键', keys.length === 1 && keys[0] === 'e:/work/game-a', keys.join(', '))
    await teardown(h)
  }

  // ── 6. agent/pre-step 必须把 waterfall 交回去，否则每个 turn 都会死。 ──
  {
    const h = await host()
    const agent = mintIn(h, 'pre-step', WS_A)
    await announce(h.ctx, agent)
    const decision = await h.ctx.waterfall('agent/pre-step', { agent }, () => ({ kind: 'enter' }))
    check(
      'agent/pre-step 返回内置决策，而不是否决它',
      decision?.kind === 'enter',
      JSON.stringify(decision?.kind),
    )
    await switchTools(h, 'pre-step', WS_A, true)
    const visibleDecision = await h.ctx.waterfall('agent/pre-step', { agent }, () => ({ kind: 'enter' }))
    check(
      '工作区开着时 agent/pre-step 仍然返回 enter',
      visibleDecision?.kind === 'enter',
      JSON.stringify(visibleDecision?.kind),
    )
    check('工作区开着时 pre-step 不会把工具藏起来', cocosNames(h.ctx, agent).length === GATEABLE_TOOL_COUNT)

    // 安全网：一个从未广播过自己的 agent（插件加载时它已经在跑）也要在 pre-step 被戴上 mask。
    // 用一个没开过的工作区：WS_A 在上面已经开了，拿它测不出 mask。
    const unannounced = mintIn(h, 'unannounced', WS_B)
    const missed = await h.ctx.waterfall('agent/pre-step', { agent: unannounced }, () => ({ kind: 'enter' }))
    check(
      'agent/pre-step 给一个从未广播自己的 agent 戴上 mask',
      missed?.kind === 'enter' && cocosNames(h.ctx, unannounced).length === 0,
      `${missed?.kind}, ${cocosNames(h.ctx, unannounced).length} visible`,
    )
    await teardown(h)
  }

  // ── 7. config hidden: false：默认可见，但显式关闭仍然算数。 ──
  {
    const h = await host({ hidden: false })
    const agent = mintIn(h, 'visible-by-default', WS_A)
    await announce(h.ctx, agent)
    check('config hidden: false：没有记录的工作区起步可见', cocosNames(h.ctx, agent).length === GATEABLE_TOOL_COUNT)
    const before = await toolsOf(h, 'visible-by-default')
    check(
      'config hidden: false：/state 报开关为开，来源是配置',
      before.enabled === true && before.source === 'config',
      JSON.stringify(before),
    )
    await switchTools(h, 'visible-by-default', WS_A, false)
    check('config hidden: false：显式关掉仍然把这个工作区藏起来', cocosNames(h.ctx, agent).length === 0)
    const other = mintIn(h, 'other-ws', WS_B)
    await announce(h.ctx, other)
    check('config hidden: false：另一个工作区不受影响', cocosNames(h.ctx, other).length === GATEABLE_TOOL_COUNT)
    // 这个配置是给没有工作台可点的宿主留的出口：连工作区都解析不出的会话也必须可见。
    const noCwd = mintIn(h, 'no-cwd')
    await announce(h.ctx, noCwd)
    check('config hidden: false：没有 cwd 的会话跟随配置默认值', cocosNames(h.ctx, noCwd).length === GATEABLE_TOOL_COUNT)
    const tools = await toolsOf(h, 'no-cwd')
    check(
      'config hidden: false：/state 如实说这个会话解析不出工作区',
      tools.workspace === null && /no working directory/i.test(String(tools.reason)),
      JSON.stringify(tools),
    )
    check(
      'config hidden: false：不带 scope 的提示装配跟随配置默认值，带 Cocos 段',
      cocosSection(await h.ctx.systemPrompt.assemble({})).includes('Cocos Creator 4'),
    )
    await teardown(h)
  }

  // ── 8. 系统提示段跟随同一个决定。 ──
  {
    const h = await host()
    const agent = mintIn(h, 'prompt', WS_A)
    await announce(h.ctx, agent)
    const hiddenText = cocosSection(await h.ctx.systemPrompt.assemble({ scope: agent }))
    check('提示：工作区关着时 Cocos 段是空串', hiddenText === '', `${hiddenText.length} chars`)
    await switchTools(h, 'prompt', WS_A, true)
    const visibleText = cocosSection(await h.ctx.systemPrompt.assemble({ scope: agent }))
    check('提示：工作区开了之后 Cocos 段出现', visibleText.includes('Cocos Creator 4'), `${visibleText.length} chars`)
    const globalText = cocosSection(await h.ctx.systemPrompt.assemble({}))
    check(
      '提示：不带 scope 的装配没有工作区可查，跟随配置默认值（缺省即隐藏）',
      globalText === '',
      `${globalText.length} chars`,
    )
    await teardown(h)
  }

  // ── 9/10. 子 agent 带着与父相同的 cwd，所以与父一致。 ──
  for (const state of ['on', 'off']) {
    const h = await host()
    const parentId = `parent-${state}`
    const parent = mintIn(h, parentId, WS_A)
    // 与真实宿主的子 agent 会话头一致：有 cwd、origin、parentSession。
    const child = mintAgent(h, { id: `child-${state}`, cwd: WS_A, origin: 'subagent', parentSession: parentId })
    await announce(h.ctx, parent)
    await announce(h.ctx, child)
    if (state === 'on') await switchTools(h, parentId, WS_A, true)
    const expected = state === 'on' ? GATEABLE_TOOL_COUNT : 0
    check(
      `工作区 ${state}：子 agent 看到 ${expected} 个 Cocos 工具`,
      cocosNames(h.ctx, child).length === expected,
      `${cocosNames(h.ctx, child).length}`,
    )
    check(
      '子 scope 是父 scope 的兄弟，不是挂在它下面',
      !scopeChainOf(child).includes(parent) && scopeChainOf(child).includes(h.standingKey),
      scopeChainOf(child).length > 1 ? 'shares the standing scope' : 'no standing scope',
    )
    await teardown(h)
  }

  // ── 11. 先 spawn 子 agent，再翻工作区开关：子 agent 跟着变。 ──
  {
    const h = await host()
    const parent = mintIn(h, 'late-parent', WS_A)
    const child = mintAgent(h, { id: 'late-child', cwd: WS_A, origin: 'subagent', parentSession: 'late-parent' })
    await announce(h.ctx, parent)
    await announce(h.ctx, child)
    check('后翻：子 agent 起步时是隐藏的', cocosNames(h.ctx, child).length === 0)
    await switchTools(h, 'late-parent', WS_A, true)
    check(
      '后翻：工作区开了，子 agent 立刻可见',
      cocosNames(h.ctx, child).length === GATEABLE_TOOL_COUNT,
      `${cocosNames(h.ctx, child).length}`,
    )
    await switchTools(h, 'late-parent', WS_A, false)
    check(
      '后翻：工作区关了，子 agent 立刻重新隐藏',
      cocosNames(h.ctx, child).length === 0,
      `${cocosNames(h.ctx, child).length}`,
    )
    await teardown(h)
  }

  // ── 12. 头上没有 cwd 的 agent：子 agent 借父的，人类会话跟随配置默认值。 ──
  {
    const h = await host()
    const parent = mintIn(h, 'cwd-parent', WS_A)
    const child = mintAgent(h, { id: 'cwd-less-child', origin: 'subagent', parentSession: 'cwd-parent' })
    await announce(h.ctx, parent)
    await announce(h.ctx, child)
    check('没有 cwd 的子 agent 起步时与父一样隐藏', cocosNames(h.ctx, child).length === 0)
    await switchTools(h, 'cwd-parent', WS_A, true)
    check(
      '没有 cwd 的子 agent 借用父的工作区',
      cocosNames(h.ctx, child).length === GATEABLE_TOOL_COUNT,
      `${cocosNames(h.ctx, child).length}`,
    )

    const orphan = mintAgent(h, { id: 'orphan', origin: 'subagent', parentSession: 'nobody' })
    await announce(h.ctx, orphan)
    check(
      '父不明的子 agent 回落到配置默认值',
      cocosNames(h.ctx, orphan).length === 0,
      `${cocosNames(h.ctx, orphan).length}`,
    )
    const human = mintIn(h, 'no-cwd-human')
    await announce(h.ctx, human)
    check(
      '默认配置下没有工作区的会话是隐藏的',
      cocosNames(h.ctx, human).length === 0,
      `${cocosNames(h.ctx, human).length}`,
    )
    await teardown(h)
  }

  // ── 13. fork 出来的人类会话带着同一个 cwd，所以跟随同一个开关。 ──
  {
    const h = await host()
    const parent = mintIn(h, 'fork-parent', WS_A)
    // fork / resume 出来的会话同样带 parentSession，但它的 origin 不是 subagent。
    const fork = mintAgent(h, { id: 'fork-human', cwd: WS_A, parentSession: 'fork-parent' })
    h.sessions.add('fork-human', WS_A)
    await announce(h.ctx, parent)
    await announce(h.ctx, fork)
    // 经 fork 会话的 sid 翻开关：它与父在同一个工作区，所以两边一起变。
    await switchTools(h, 'fork-human', WS_A, true)
    check(
      '同一工作区里 fork 出的会话跟随同一个开关',
      cocosNames(h.ctx, parent).length === GATEABLE_TOOL_COUNT && cocosNames(h.ctx, fork).length === GATEABLE_TOOL_COUNT,
      `${cocosNames(h.ctx, parent).length} / ${cocosNames(h.ctx, fork).length}`,
    )
    await teardown(h)
  }

  // ── 14. 路由本身：输入校验、三道闸门的顺序、以及拒绝时不落盘。 ──
  {
    const h = await host()
    const file = join(h.profileDir, SWITCH_FILE_NAME)
    const bytesOf = () => (existsSync(file) ? readFileSync(file, 'utf8') : null)
    h.sessions.add('cwd-less')
    const before = bytesOf()

    const missing = await post(h.port, `${ROUTE_PREFIX}/tools`, { sid: 'nobody' })
    check(
      'POST /tools 不带 enabled 回 400 body.invalid-json',
      missing.status === 400 && missing.body?.code === WB_CODES.bodyInvalid,
      `${missing.status} ${missing.body?.code}`,
    )
    const notBoolean = await post(h.port, `${ROUTE_PREFIX}/tools`, { sid: 'nobody', enabled: 'yes' })
    check(
      'POST /tools 的 enabled 不是布尔回 400',
      notBoolean.status === 400 && notBoolean.body?.code === WB_CODES.bodyInvalid,
      `${notBoolean.status} ${notBoolean.body?.code}`,
    )
    const noSid = await post(h.port, `${ROUTE_PREFIX}/tools`, { enabled: true })
    check(
      'POST /tools 不带会话 id 回 409 tools.no-workspace',
      noSid.status === 409 && noSid.body?.code === WB_CODES.toolsNoWorkspace,
      `${noSid.status} ${noSid.body?.code}`,
    )
    const unknown = await post(h.port, `${ROUTE_PREFIX}/tools`, { sid: 'nobody', enabled: true })
    check(
      'POST /tools 带一个不存在的会话回 409 tools.no-workspace',
      unknown.status === 409 && unknown.body?.code === WB_CODES.toolsNoWorkspace,
      `${unknown.status} ${unknown.body?.code}`,
    )
    const noCwd = await post(h.port, `${ROUTE_PREFIX}/tools`, { sid: 'cwd-less', enabled: true })
    check(
      'POST /tools 遇到没有 cwd 的会话回 409 tools.no-workspace',
      noCwd.status === 409 && noCwd.body?.code === WB_CODES.toolsNoWorkspace,
      `${noCwd.status} ${noCwd.body?.code}`,
    )
    check('被拒绝的开关请求一个字节都不落盘', bytesOf() === before, String(before))

    const wrongMethod = await request(h.port, `${ROUTE_PREFIX}/tools`)
    check('GET /tools 回 405', wrongMethod.status === 405, String(wrongMethod.status))
    const foreign = await request(h.port, `${ROUTE_PREFIX}/tools`, { method: 'POST', headers: { host: 'evil.example' }, body: '{}' })
    check(
      '外来的 Host 头在 /tools 上回 403',
      foreign.status === 403 && foreign.body?.code === WB_CODES.notLoopback,
      `${foreign.status} ${foreign.body?.code}`,
    )

    const bare = await request(h.port, `${ROUTE_PREFIX}/state`)
    check('不带 sid 的 GET /state 把 tools 报成 null', bare.body?.data?.tools === null, JSON.stringify(bare.body?.data?.tools))
    check(
      'toolsNoWorkspace 在共享的状态表里是 409',
      statusTable()[WB_CODES.toolsNoWorkspace] === 409,
      String(statusTable()[WB_CODES.toolsNoWorkspace]),
    )

    const stop = await post(h.port, `${ROUTE_PREFIX}/engine/stop`, {})
    check(
      'POST /engine/stop 回 200 并如实报告它找到了什么',
      stop.status === 200 && /No engine process was running|Stopped \d+ MCP daemon/.test(String(stop.body?.data?.text)),
      stop.body?.data?.text,
    )
    const stopWrong = await request(h.port, `${ROUTE_PREFIX}/engine/stop`)
    check('GET /engine/stop 回 405', stopWrong.status === 405, String(stopWrong.status))
    await teardown(h)
  }

  // ── 15. 宿主给不出 profile 目录：开关在本进程内照常工作，只是不跨重启。 ──
  {
    const saved = Object.fromEntries(PROFILE_VARS.map((name) => [name, process.env[name]]))
    let h
    try {
      h = await host({}, { inMemory: true })
      const agent = mintIn(h, 'memory', WS_A)
      await announce(h.ctx, agent)
      await switchTools(h, 'memory', WS_A, true)
      check(
        '没有 profile 目录时开关在本进程内仍然生效',
        cocosNames(h.ctx, agent).length === GATEABLE_TOOL_COUNT,
        `${cocosNames(h.ctx, agent).length}`,
      )
      const tools = await toolsOf(h, 'memory')
      check(
        '/state 如实说这个选择不会跨重启保留',
        tools.enabled === true && tools.persisted === false,
        JSON.stringify(tools),
      )
    } finally {
      for (const name of PROFILE_VARS) {
        if (saved[name] === undefined) delete process.env[name]
        else process.env[name] = saved[name]
      }
      if (h) await teardown(h)
    }
  }

  // ── 卸载：路由随插件一起消失。 ──
  {
    const h = await host()
    const agent = mintIn(h, 'teardown', WS_A)
    await announce(h.ctx, agent)
    await switchTools(h, 'teardown', WS_A, true)
    check('卸载用例起步时工作区已开', cocosNames(h.ctx, agent).length === GATEABLE_TOOL_COUNT)
    await h.standing.dispose()
    await h.fiber.dispose()
    const gone = await request(h.port, `${ROUTE_PREFIX}/state`)
    check('卸载插件之后 /tools 那组路由也不在了', gone.status === 404, String(gone.status))
    await h.webServerFiber.dispose()
  }

  rmSync(PROFILE_ROOT, { recursive: true, force: true })

  const failed = checks.filter((entry) => !entry.ok)
  console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`)
  if (failed.length > 0) {
    console.error(`\n${failed.length} FAILED:`)
    for (const entry of failed) console.error(`  - ${entry.label}${entry.detail === undefined ? '' : ` — ${entry.detail}`}`)
    process.exitCode = 1
  }
}

await main()
