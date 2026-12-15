/**
 * 手工端到端验证：`cocos_scene_batch` 在真实项目上跑一遍。
 *
 * 这个脚本不进 `npm run verify`（它需要一个开着的 Cocos 项目），
 * 放在 scripts/ 下作为「怀疑批量工具坏了」时的第一现场工具：
 * 建 5 个节点、改 3 个、验一次中途失败即停、再清理干净。
 *
 * 用法（必须用 DSH 内置的 Node 24，系统 Node 25 的 ABI 会让 Cocos 原生模块崩）：
 *   & "D:\B01_software\DSH\resources\runtime\primary-runtime\dependencies\node\bin\node.exe" `
 *     scripts\probe-scene-batch.mjs "E:\...\HelloCocos"
 */

import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { ToolRuntime } from '@deepseek-ai/dsh-tools'

import * as plugin from '../lib/index.js'

const project = process.argv[2]
if (project === undefined) {
  console.error('用法：node scripts/probe-scene-batch.mjs <项目绝对路径>')
  process.exit(2)
}

const ctx = new Context()
await ctx.plugin(SystemPrompt)
await ctx.plugin(ToolRuntime)
// 工具开关默认关着，这里显式打开，否则 execute 会被挡在门外。
await ctx.plugin(plugin, { enabled: true })

const tools = ctx.tools
if (tools === undefined) {
  console.error('tools 服务没起来')
  process.exit(1)
}

/** 把工具结果压成一行文本，失败时能直接看出原因。 */
const textOf = result => result.content.map(block => (block.type === 'text' ? block.text : '')).join('\n')

// 这个进程会拉起**自己的** MCP daemon（manager 每次 pickFreePort 都新起一个），
// 它和 DSH 会话里那个 daemon 各自有一份编辑器，场景状态不共享。
// 所以这里必须自己先开场景，否则第一条就会得到 "the scene is not opened"。
{
  const t = Date.now()
  const opened = await tools.execute({
    callId: 'probe-open',
    name: 'cocos_mcp_call',
    arguments: { name: 'scene-open', arguments: { options: { dbURLOrUUID: 'db://assets/Main.scene' } }, project },
    signal: AbortSignal.timeout(180_000),
  })
  const text = textOf(opened)
  console.log(`\n[0] 打开 Main.scene —— ${Date.now() - t} ms（含 daemon 冷启动）`)
  if (!text.includes('code 200')) {
    console.error(text)
    process.exit(1)
  }
}

const run = async (callId, operations) => {
  const t = Date.now()
  const result = await tools.execute({
    callId,
    name: 'cocos_scene_batch',
    arguments: { operations, project },
    signal: AbortSignal.timeout(120_000),
  })
  return { text: textOf(result), ms: Date.now() - t }
}

let failed = false
const say = (ok, text) => {
  console.log(`    ${ok ? '✓' : '✗'} ${text}`)
  if (!ok) failed = true
}

// --- 1. 一次建 5 个节点 -----------------------------------------------------
const stamp = Date.now().toString(36).slice(-4)
const createOps = Array.from({ length: 5 }, (_, i) => ({
  action: 'create',
  path: 'Canvas',
  nodeType: 'Empty',
  name: `BatchProbe${stamp}_${i}`,
  position: { x: i * 40, y: 0, z: 0 },
}))
const created = []
{
  const { text, ms } = await run('probe-batch-1', createOps)
  console.log(`\n[1] 批量建 5 个节点 —— ${ms} ms`)
  console.log(text.split('\n').map(line => `    ${line}`).join('\n'))
  say(text.includes('applied 5/5'), '5 个全部落地')
  // 渲染出来的必须是**新节点**的路径。以前这里打印的是父路径 Canvas，
  // 照着删就会把 Canvas 整个删掉——这条断言就是防这个的。
  // 注意不能用 `create Canvas\b`：s 与 / 之间就是词边界，会把正确的
  // `create Canvas/BatchProbe_0` 也判成失败。父路径那行 Canvas 后面是行尾。
  say(
    !/^\s+ok\s+#\d+ create Canvas$/m.test(text) && /create Canvas\/BatchProbe/.test(text),
    'create 显示的是新节点路径，不是父路径',
  )
  for (const line of text.split('\n')) {
    const match = /ok\s+#\d+ create (\S+)/.exec(line)
    if (match !== null && match[1].includes('/')) created.push(match[1])
  }
  say(created.length === 5, `拿回 ${created.length} 个节点路径`)
}

// --- 2. 一次改 3 个 --------------------------------------------------------
if (created.length >= 3) {
  const { text, ms } = await run(
    'probe-batch-2',
    created.slice(0, 3).map((path, i) => ({ action: 'update', path, position: { x: 100 + i, y: 200, z: 0 } })),
  )
  console.log(`\n[2] 批量改 3 个节点 —— ${ms} ms`)
  console.log(text.split('\n').map(line => `    ${line}`).join('\n'))
  say(text.includes('applied 3/3'), '3 个全部改到')
}

// --- 3. 首个失败即停 -------------------------------------------------------
{
  const { text, ms } = await run('probe-batch-3', [
    { action: 'update', path: created[0] ?? 'Canvas', active: true },
    { action: 'update', path: 'Canvas/ThisNodeDoesNotExist', active: true },
    { action: 'update', path: created[1] ?? 'Canvas', active: false },
  ])
  console.log(`\n[3] 中途失败必须停在出错那条 —— ${ms} ms`)
  console.log(text.split('\n').map(line => `    ${line}`).join('\n'))
  say(text.includes('stopped after 1/3'), '停在 #1，第三条没有执行')
  // 第三条若被执行，会把 created[1] 关掉；它没跑，所以那条记录不该出现。
  say(!text.includes('#2 update'), '失败之后的条目没有结果记录')
}

// --- 4. 清理 ---------------------------------------------------------------
if (created.length > 0) {
  const { text, ms } = await run('probe-batch-4', created.map(path => ({ action: 'delete', path })))
  console.log(`\n[4] 清理 ${created.length} 个节点 —— ${ms} ms`)
  console.log(text.split('\n').map(line => `    ${line}`).join('\n'))
  say(text.includes(`applied ${created.length}/${created.length}`), '清理干净')
}

console.log('\n单次 MCP 往返约 630 ms：上面每组都只花一次往返 + 一轮模型。')
console.log(failed ? '结果：有断言失败' : '结果：全部通过')
process.exit(failed ? 1 : 0)
