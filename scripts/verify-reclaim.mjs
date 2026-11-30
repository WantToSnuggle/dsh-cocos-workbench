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
 * Run with: npm run verify:reclaim
 */

import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname } from 'node:path'

import { bindScopeParent, createScope } from '@deepseek-ai/dsh-scope'

import * as plugin from '../lib/index.js'
import { getMcpService, hasMcpService } from '../lib/mcp.js'
import { reclaimEngines } from '../lib/reclaim.js'
import { ROUTE_PREFIX } from '../lib/workbench/routes.js'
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
 * Every live `cocos start-mcp-server` pid for this project, from a Windows snapshot.
 *
 * Matched on the project's **directory name**, not its full path: PowerShell's
 * `-like` does not treat `\` as an escape character, so a path filter built from
 * `replace(/\//g, '\\')` silently matches nothing (observed: the daemon was
 * `state: "ready"` while this returned zero pids). The directory name is
 * distinctive enough, and scoping to it still keeps another session's daemon from
 * making this test red — the lesson from `verify-daemon.mjs`.
 */
function daemonPids() {
  const leaf = PROJECT.replace(/\\/g, '/').split('/').filter((part) => part.length > 0).pop()
  const script = [
    "Get-CimInstance Win32_Process -Filter \"Name = 'node.exe'\"",
    '| Where-Object { $_.CommandLine -like "*start-mcp-server*" }',
    `| Where-Object { $_.CommandLine -like "*${leaf}*" }`,
    '| ForEach-Object { $_.ProcessId }',
  ].join(' ')
  try {
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8',
      timeout: 30_000,
      windowsHide: true,
    })
    return out.split(/\s+/).map((line) => Number.parseInt(line, 10)).filter((n) => Number.isInteger(n) && n > 0)
  } catch {
    return []
  }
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
    return
  }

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

await main()
