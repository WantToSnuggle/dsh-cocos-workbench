/**
 * End-to-end check for the explicit engine reclaim (the workbench's 「停止引擎」
 * button, `POST /engine/stop`).
 *
 * Unlike `verify-gating.mjs`, this one really spawns a Cocos MCP server: the
 * whole point of the feature is killing a real process tree, so a stub proves
 * nothing. It therefore needs a compiled engine + CLI (`cocos_doctor` must pass)
 * and takes ~30 s for the cold start.
 *
 * The sequence is the one the user described:
 *
 *   1. nothing is running after load                     → no process
 *   2. a tool that needs the engine runs                 → one process
 *   3. switching the tools off for the workspace         → process survives
 *   4. 「停止引擎」                                        → process gone
 *   5. the same tool again                               → process back (on demand)
 *
 * Step 3 goes through the real `POST /tools`: hiding the tools is the cheap
 * half (a restriction on the agent scope) and must never cost a 20-30 s cold
 * start. Killing the engine is a separate, deliberate button.
 *
 * 两处隔离，都是为了让这个脚本可以放心地在开发机上跑：
 *
 * - profile 指到一次性目录。`POST /tools` 会把工作区开关落盘到 `<profile>/cocos-switch.json`，
 *   不隔离的话，在 DSH 的 shell 里跑（环境里带着 `DSH_PROFILE_DIR`）就会把真实工作区的
 *   Cocos 工具写成"关"，而且不还原。
 * - 进程按命令行里的项目路径精确匹配（`scripts/shared/daemons.mjs`），不按目录叶名。
 *
 * 夹具项目不存在时一条检查都跑不了，脚本以退出码 3 结束，而不是零检查绿过。
 *
 * Run with: npm run verify:reclaim
 */

import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { bindScopeParent, createScope } from '@deepseek-ai/dsh-scope'

import * as plugin from '../lib/index.js'
import { getMcpService, hasMcpService } from '../lib/mcp.js'
import { reclaimEngines } from '../lib/reclaim.js'
import { ROUTE_PREFIX } from '../lib/workbench/routes.js'
import { daemonsForProject } from './shared/daemons.mjs'
import { bootHost, post } from './fake-webserver.mjs'

const checks = []
const PROJECT = process.env.RECLAIM_PROJECT ?? 'E:/A08_AIGC/game/OpenCocos/test-projects/HelloCocos'
/** 会话 id；它的工作区就是项目所在的目录（只当字符串键用）。 */
const SID = 'reclaim-e2e'

function check(label, ok, detail) {
  checks.push({ label, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail === undefined ? '' : ` — ${detail}`}`)
}

/**
 * 本项目（按命令行里的项目路径精确匹配）的每一个 `cocos start-mcp-server` 的 pid。
 *
 * 以前按目录叶名用 `-like` 匹配：任何叶名同为 `HelloCocos` 的项目都算，别的目录里同名的 daemon
 * 会让这里的计数凭空多一个；PowerShell 偶发失败时又被当成零个。现在走
 * `scripts/shared/daemons.mjs`，和清理脚本同一套匹配，列不到进程就抛错而不是当作零个。
 */
function daemonPids() {
  return daemonsForProject(PROJECT).map((row) => row.pid)
}

function mintAgent(ctx, standingKey, header) {
  const agent = { session: { header, append: async () => {} } }
  const scope = createScope(ctx, agent)
  bindScopeParent(agent, standingKey)
  agent.ctx = scope.ctx.extend({ agent })
  return { agent }
}

async function main() {
  if (!existsSync(`${PROJECT}/package.json`)) {
    console.log(`SKIP  ${PROJECT} does not exist; set RECLAIM_PROJECT to a Cocos project`)
    console.log('\n0 checks executed — nothing was verified (exit code 3)')
    process.exitCode = 3
    return
  }

  // profile 指到一次性目录，`POST /tools` 的落盘就不会碰到真实 profile。
  const profileDir = mkdtempSync(join(tmpdir(), 'verify-reclaim-'))
  const savedProfile = {
    DSH_PROFILE_DIR: process.env.DSH_PROFILE_DIR,
    DSH_HOME: process.env.DSH_HOME,
    DSH_PROFILE: process.env.DSH_PROFILE,
  }
  process.env.DSH_PROFILE_DIR = profileDir
  delete process.env.DSH_HOME
  delete process.env.DSH_PROFILE

  check('nothing runs before the plugin is loaded', daemonPids().length === 0, `${daemonPids().length} process(es)`)

  // `hidden: false` 让工具对这个会话默认可见；这里要测的是进程的生死，不是开关的默认值。
  const h = await bootHost(plugin, { hidden: false }, { sessions: { rows: [{ id: SID, cwd: dirname(PROJECT) }] } })
  const standingKey = {}
  const standing = createScope(h.ctx, standingKey)
  const { agent } = mintAgent(h.ctx, standingKey, { id: SID, cwd: dirname(PROJECT) })
  await h.ctx.parallel('agent/created', { agent })

  try {
    check('loading the plugin starts no engine', daemonPids().length === 0, `${daemonPids().length} process(es)`)

    // 2. A call that needs the engine: `cocos_mcp_status { action: "start" }` is
    //    `healthCheck`, which does `tools/list` against a live server.
    const mcpStatus = h.ctx.tools.schemas(agent).find((schema) => schema.name === 'cocos_mcp_status')
    check('the reclaim fixture can reach cocos_mcp_status', mcpStatus !== undefined, mcpStatus?.name)
    const tool = h.ctx.tools.get('cocos_mcp_status', agent)
    const started = await tool.execute({ action: 'start', project: PROJECT }, { signal: AbortSignal.timeout(180_000) })
    const running = daemonPids()
    check(
      'a tool that needs the engine really spawns one',
      running.length === 1,
      `${running.length} process(es): ${running.join(',') || 'none'}`,
    )
    check(
      'the tool reports the daemon it talked to',
      running.length === 0 || JSON.stringify(started).includes('pid'),
      JSON.stringify(started).slice(0, 160),
    )

    // 3. Switching the tools off must not touch the process.
    const switchedOff = await post(h.port, `${ROUTE_PREFIX}/tools`, { sid: SID, enabled: false })
    check('switching the tools off answers 200', switchedOff.status === 200, String(switchedOff.status))
    check(
      'switching the tools off hides them for the session',
      h.ctx.tools.schemas(agent).filter((schema) => schema.name.startsWith('cocos_')).length === 0,
    )
    check(
      'switching the tools off leaves the engine running',
      daemonPids().length === 1,
      `${daemonPids().length} process(es) after`,
    )

    // 4. 「停止引擎」 kills it.
    const stopped = await post(h.port, `${ROUTE_PREFIX}/engine/stop`, {})
    const after = daemonPids()
    check('「停止引擎」 kills the engine process tree', after.length === 0, `${after.length} process(es) left`)
    check(
      'the reply names what it stopped',
      stopped.status === 200 && /Stopped \d+ MCP daemon/.test(String(stopped.body?.data?.text)),
      stopped.body?.data?.text,
    )

    // 5. The service is still usable — a reclaim must not be a dispose.
    check('the MCP service survives a reclaim', hasMcpService() && getMcpService().statuses().length === 0)
    const again = await tool.execute({ action: 'start', project: PROJECT }, { signal: AbortSignal.timeout(180_000) })
    check(
      'the next call that needs the engine starts a fresh one',
      daemonPids().length === 1,
      `${daemonPids().length} process(es): ${JSON.stringify(again).slice(0, 120)}`,
    )

    // 6. The reclaim helper on its own, and the idle case it must report honestly.
    const report = await reclaimEngines()
    check('reclaimEngines() refuses while a build is running → no build here', report.blockedBy.length === 0)
    check('reclaimEngines() counts the daemon it killed', report.daemons === 1, `daemons=${report.daemons}`)
    check('nothing survives the reclaim', daemonPids().length === 0, `${daemonPids().length} process(es)`)
    const idle = await reclaimEngines()
    check('a second reclaim is a no-op, not an error', idle.daemons === 0 && idle.blockedBy.length === 0)
  } finally {
    await standing.dispose()
    await h.fiber.dispose()
    await h.webServerFiber.dispose()
    restoreProfile(savedProfile)
    rmSync(profileDir, { recursive: true, force: true })
  }

  check('unloading the plugin leaves no engine behind', daemonPids().length === 0, `${daemonPids().length} process(es)`)

  const failed = checks.filter((entry) => !entry.ok)
  console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`)
  if (failed.length > 0) {
    console.error(`\n${failed.length} FAILED:`)
    for (const entry of failed) console.error(`  - ${entry.label}${entry.detail === undefined ? '' : ` — ${entry.detail}`}`)
    process.exitCode = 1
  }
}

/** 把三个 profile 变量恢复成脚本启动时的样子。 */
function restoreProfile(saved) {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
}

await main()
