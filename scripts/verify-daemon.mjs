/**
 * End-to-end verification of the dsh-cocos-workbench daemon layer and MCP client.
 *
 * This boots a real Cordis context, loads the plugin exactly as the DSH loader
 * would, and then drives the model-facing tools against a **real**
 * `cocos start-mcp-server` child process for the test project:
 *
 *   layer 1 — `cocos_scene_create`, `cocos_scene_node`, `cocos_scene_batch`, `cocos_scene_query`
 *   layer 2 — `cocos_mcp_status`, `cocos_mcp_list`, `cocos_mcp_call`
 *
 * It also checks the module-level `mcpCall` / `mcpListTools` facade that later
 * tasks build on.
 *
 * The cold start spends its time in engine init and scene-worker startup, so the
 * whole run takes a minute or more. Every assertion below is evidence from the
 * live server — nothing is mocked.
 *
 * Leak and port assertions are *instance-scoped*, not machine-wide. An earlier
 * revision asserted "no `start-mcp-server` process exists anywhere on this
 * machine" and "port 9527 is free", which goes red whenever any other DSH
 * session (or a parallel verifier) keeps a daemon of its own — a false red that
 * has nothing to do with this script's hygiene. The same defect was fixed in
 * `verify-build.mjs` / `verify-acceptance.mjs`; this file is the remaining
 * instance. Now: a baseline snapshot is taken before anything is spawned, and
 * only daemons that (a) are not in that baseline and (b) point at this run's
 * project count as ours. Port 9527 is *preferred*, never required — the plugin
 * is supposed to step aside when another session holds it.
 *
 * Run with: npm run verify:daemon
 */

import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:net'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { ToolRuntime } from '@deepseek-ai/dsh-tools'

import * as plugin from '../lib/index.js'
import { getMcpService, hasMcpService, mcpCall, mcpListTools } from '../lib/mcp.js'
import { DEFAULT_MCP_PORT, isPortFree, pickFreePort } from '../lib/daemon/port.js'
import { resolveLaunchPaths } from '../lib/daemon/resolve.js'
import { CocosDaemon, READY_PROBE_INTERVAL_MS } from '../lib/daemon/manager.js'
import { DaemonStartError } from '../lib/daemon/errors.js'
import { resolveNode } from '../lib/env/node.js'
import * as processTree from '../lib/daemon/process-tree.js'
import { daemonsForProject as exactDaemonsForProject } from './shared/daemons.mjs'
import { killTree } from './shared/browser.mjs'

// 主流程里任何一个 await 抛了，顶层 await 的异常会直接结束进程，后面的 finally 走不到，本次
// 拉起的 daemon 就留在了机器上。退出时同步地把它们收掉（exit 里只能做同步的事）。
process.on('exit', () => {
  if (!hasMcpService()) return
  for (const status of getMcpService().statuses()) {
    if (typeof status.pid === 'number' && isAlive(status.pid)) killTree(status.pid)
  }
})
import { cleanupDaemons } from './cleanup-daemons.mjs'

const TEST_PROJECT = process.env.COCOS_TEST_PROJECT
  ?? 'E:\\A08_AIGC\\game\\OpenCocos\\test-projects\\HelloCocos'
/** Cold start measured on this machine; the plugin default stays at 60s. */
const STARTUP_TIMEOUT_MS = Number(process.env.COCOS_STARTUP_TIMEOUT_MS ?? 180_000)

const checks = []
/** 跳过的检查：不算通过，单独计数。 */
let skips = 0
function check(label, ok, detail) {
  checks.push({ label, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail === undefined ? '' : ` — ${detail}`}`)
}
function skip(label, why) {
  skips += 1
  console.log(`SKIP  ${label} — ${why}`)
}

/** Flatten a tool result's content blocks into text. */
function textOf(result) {
  return result.content.map((block) => (block.type === 'text' ? block.text : `[${block.type}]`)).join('\n')
}

/** Run a registered tool through the real registry. */
async function runTool(ctx, name, args, timeoutMs = 240_000) {
  const result = await ctx.tools.execute({
    callId: `verify-daemon-${Math.random().toString(36).slice(2)}`,
    name,
    arguments: args,
    signal: AbortSignal.timeout(timeoutMs),
  })
  return { result, text: textOf(result), isError: result.isError === true }
}

/**
 * Every Cocos MCP daemon on this machine, as `{ pid, ppid, command }`.
 *
 * This is a *machine-wide* view on purpose: it is only ever compared against a
 * baseline or narrowed to one project. Asserting `length === 0` on it is the
 * false red this script used to have — any other live DSH session (a reviewer's
 * own session included) keeps a daemon of its own, and that is not a leak of ours.
 */
function cocosDaemons() {
  try {
    const raw = execFileSync('powershell', [
      '-NoProfile',
      '-Command',
      "Get-CimInstance Win32_Process -Filter \"name='node.exe'\" | Where-Object { $_.CommandLine -like '*start-mcp-server*' } | Select-Object ProcessId,ParentProcessId,CommandLine | ConvertTo-Json -Compress",
    ], { encoding: 'utf8', timeout: 30_000 })
    const parsed = JSON.parse(raw.trim() || '[]')
    const rows = Array.isArray(parsed) ? parsed : [parsed]
    return rows
      .filter((row) => typeof row?.CommandLine === 'string' && /\bstart-mcp-server\b/.test(row.CommandLine))
      .map((row) => ({ pid: row.ProcessId, ppid: row.ParentProcessId, command: row.CommandLine }))
  } catch {
    return []
  }
}

/** Path comparison that ignores separators, quoting and case (Windows). */
function normPath(text) {
  return String(text).replace(/"/g, '').replace(/\//g, '\\').toLowerCase()
}

/**
 * The daemons that belong to one project.
 *
 * 匹配走 `scripts/shared/daemons.mjs`：只认命令行里 `-j <path>` 给出的项目路径，规范化之后逐字
 * 相等才算。以前按路径子串匹配，`HelloCocos` 会把同前缀兄弟项目 `HelloCocos2` 的 daemon 也
 * 算成我们的，别的会话的进程就被报成「我们的泄漏」。下面的自检各起了一个这样的诱饵。
 */
function daemonsForProject(project, rows = cocosDaemons()) {
  return exactDaemonsForProject(project, rows)
}

function describe(rows) {
  return JSON.stringify(rows.map((row) => ({ pid: row.pid, ppid: row.ppid, cmd: String(row.command).slice(0, 120) })))
}

/** Is a pid still alive? */
function isAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** Poll a predicate until it holds or the budget runs out. */
async function waitFor(predicate, timeoutMs) {
  for (let waited = 0; waited < timeoutMs; waited += 100) {
    if (predicate()) return true
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  return predicate()
}

/** 一个进程的直接子进程（按 `ParentProcessId` 查，父进程已退出时也查得到）。 */
function directChildren(pid) {
  try {
    const raw = execFileSync('powershell', [
      '-NoProfile',
      '-Command',
      `Get-CimInstance -Query "SELECT ProcessId, Name FROM Win32_Process WHERE ParentProcessId=${pid}" | Select-Object ProcessId, Name | ConvertTo-Json -Compress`,
    ], { encoding: 'utf8', timeout: 30_000 })
    const parsed = JSON.parse(raw.trim() || '[]')
    const rows = Array.isArray(parsed) ? parsed : [parsed]
    return rows
      .filter((row) => typeof row?.ProcessId === 'number')
      .map((row) => ({ pid: row.ProcessId, name: String(row.Name ?? '') }))
  } catch {
    return []
  }
}

// ---------------------------------------------------------------- preconditions
check('test project exists', existsSync(TEST_PROJECT), TEST_PROJECT)

/**
 * `scene-create` fails with code 500 when the asset file is already on disk
 * ("... already exists, please use overwrite option ..."). This script creates
 * scenes by name, so a second run would fail on its own leftovers. Remove them
 * up front and the whole file stays idempotent.
 */
const LEFTOVER_SCENES = ['VerifyDaemonScene', 'VerifySceneToolScene', 'ProbeSceneTool']
const assetsDir = join(TEST_PROJECT, 'assets')
const removed = []
for (const baseName of LEFTOVER_SCENES) {
  for (const suffix of ['.scene', '.scene.meta']) {
    const target = join(assetsDir, `${baseName}${suffix}`)
    if (existsSync(target)) {
      rmSync(target, { force: true })
      removed.push(`${baseName}${suffix}`)
    }
  }
}
check(
  'leftover scenes from an earlier run are cleared',
  LEFTOVER_SCENES.every((baseName) => !existsSync(join(assetsDir, `${baseName}.scene`))),
  removed.length === 0 ? 'nothing to remove' : `removed ${removed.join(', ')}`,
)
const paths = resolveLaunchPaths({})
check('resolves the Node 24 runtime', existsSync(paths.nodePath), paths.nodePath)
check('resolves the cocos-cli entry', existsSync(paths.cliPath), paths.cliPath)
check('pins no engine when the config names none', paths.enginePath === undefined, String(paths.enginePath))

/**
 * 启动前的 ABI 校验。
 *
 * daemon 以前只看二进制在不在就 spawn：配置里的 `nodePath` 指向系统 Node 时，要等约 20 秒的
 * 冷启动之后才看到一句和 Node 版本毫无关系的原生模块崩溃。现在启动前先执行这个 Node 读
 * ABI，和 DSH 自带运行时不一致就拒绝启动，一个进程都不起。
 *
 * 这条检查要一份真实存在、能跑、但 ABI 不同的 Node 才证明得了什么——本机 PATH 上的系统
 * Node 就是。找不到这样的二进制时如实报 SKIP，不冒充通过。
 *
 * 基准和那份「ABI 不同的 Node」两个块都要用，所以算在块外。
 */
const abiReference = await resolveNode(undefined, 10_000)
const expectedAbi = abiReference.resolution?.abi ?? null
const wrongNode = expectedAbi === null ? undefined : await findNodeWithOtherAbi(expectedAbi)
{
  if (wrongNode === undefined) {
    skip(
      'a Node with the wrong ABI is refused before any process is spawned',
      `no Node on this machine reports an ABI other than ${expectedAbi ?? 'unknown'}`,
    )
  } else {
    const pidsBefore = new Set(daemonsForProject(TEST_PROJECT).map((row) => row.pid))
    const refused = new CocosDaemon({
      projectPath: TEST_PROJECT,
      preferredPort: undefined,
      startupTimeoutMs: 5_000,
      nodePath: wrongNode.path,
    })
    let refusal
    try {
      await refused.ensureRunning('ABI guard test')
    } catch (error) {
      refusal = error
    }
    const refusalText = String(refusal?.message).replace(/\s+/g, ' ')
    check(
      'a Node with the wrong ABI is refused before any process is spawned',
      refusal instanceof DaemonStartError
        && refusalText.includes('ABI')
        && refusalText.includes(wrongNode.abi)
        && expectedAbi !== null && refusalText.includes(expectedAbi)
        && refused.status().state === 'failed',
      `${wrongNode.path} (ABI ${wrongNode.abi} vs ${expectedAbi}) → ${refusalText.slice(0, 200)}`,
    )
    const fresh = daemonsForProject(TEST_PROJECT).filter((row) => !pidsBefore.has(row.pid))
    check(
      'the refused start left no process behind',
      fresh.length === 0 && refused.status().pid === undefined,
      `${fresh.length} new process(es); pid ${String(refused.status().pid)}`,
    )
    await refused.stop()
  }
}

// ---------------------------------------- 找不到基准时也拒绝启动，而不是照常启动
/**
 * 上面的校验要拿 DSH 自带运行时当基准。环境里一个基准都找不到时（没有 DSH 环境变量，`nodePath`
 * 也不在 DSH 安装布局里），解析器给出 `abiMatch === null`——以前这时照常启动，校验恰好在这种最
 * 说不清的环境里不管了。现在：拒绝启动，并说明无法确认 ABI。
 *
 * 这种情形在当前进程里造不出来（插件从 `process.execPath` 自己就能回溯到安装根），所以用子进程：
 * 拿那份 ABI 不同的 Node 启动，环境里去掉所有 `DSH_*` 变量，走一遍真实的启动流程。
 */
{
  const label = 'a start is refused when no DSH runtime can be found to compare the ABI against'
  if (wrongNode === undefined) {
    skip(label, `no Node on this machine reports an ABI other than ${expectedAbi ?? 'unknown'}`)
  } else {
    const scratch = mkdtempSync(join(tmpdir(), 'dsh-cocos-workbench-abi-baseline-'))
    const env = { ...process.env }
    for (const name of Object.keys(env)) {
      if (/^DSH_/i.test(name) || name === 'COCOS_DSH_PREFIX') delete env[name]
    }
    const libUrl = (relative) => new URL(`../lib/${relative}`, import.meta.url).href
    // 子进程里的脚本：先报出解析器给的 `abiMatch`（前提是否成立），再真的启动一次。
    // 看门狗是 ref 的定时器：不该起却起了的时候启动流程会一直耗着（握手等不到应答，重试用的
    // 又是 unref 的定时器，事件循环一空 Node 就以 unsettled top-level await 退出），有了它
    // 那种情形也能给出确定的 RESULT，并把拉起来的进程收掉。
    const script = [
      `const { CocosDaemon } = await import(${JSON.stringify(libUrl('daemon/manager.js'))})`,
      `const { DaemonStartError } = await import(${JSON.stringify(libUrl('daemon/errors.js'))})`,
      `const { resolveNode } = await import(${JSON.stringify(libUrl('env/node.js'))})`,
      'const probe = await resolveNode(process.execPath, 10_000)',
      "const report = (extra) => process.stdout.write('RESULT ' + JSON.stringify({ abiMatch: probe.resolution?.abiMatch ?? null, ...extra }) + '\\n')",
      `const daemon = new CocosDaemon({ projectPath: ${JSON.stringify(scratch)}, startupTimeoutMs: 5_000, nodePath: process.execPath })`,
      'const watchdog = setTimeout(async () => {',
      '  try { await daemon.stop() } catch { /* 收尾失败也要把结果说出去 */ }',
      '  report({ pending: true })',
      '  process.exit(4)',
      '}, 45_000)',
      'let error = null',
      "try { await daemon.ensureRunning('ABI baseline test') } catch (caught) { error = caught }",
      'clearTimeout(watchdog)',
      'const status = daemon.status()',
      'await daemon.stop()',
      'report({',
      '  started: error === null,',
      '  refused: error instanceof DaemonStartError,',
      '  code: error?.code ?? null,',
      '  message: error === null ? null : String(error.message).replace(/\\s+/g, " "),',
      '  state: status.state,',
      '  pid: status.pid ?? null,',
      '})',
    ].join('\n')
    let run
    let fresh = []
    try {
      run = spawnSync(wrongNode.path, ['--input-type=module', '--eval', script], {
        cwd: scratch,
        env,
        encoding: 'utf8',
        timeout: 120_000,
        windowsHide: true,
      })
      fresh = daemonsForProject(scratch)
    } finally {
      // 不该起却起了的时候 daemon 真的会被拉起来：兜底收掉，别把它留在机器上。
      for (const row of fresh) killTree(row.pid)
      rmSync(scratch, { recursive: true, force: true })
    }
    const line = String(run?.stdout ?? '').split(/\r?\n/).find((text) => text.startsWith('RESULT '))
    let result = null
    if (line !== undefined) {
      try {
        result = JSON.parse(line.slice('RESULT '.length))
      } catch {
        result = null
      }
    }
    if (result === null) {
      check(
        label,
        false,
        `the subprocess printed no result (exit ${String(run?.status)}): ${String(run?.stderr ?? run?.error?.message ?? '').slice(0, 300)}`,
      )
    } else if (result.abiMatch !== null) {
      skip(
        label,
        `cannot be built on this machine: even without DSH_* the resolver finds a runtime to compare against (abiMatch ${String(result.abiMatch)})`,
      )
    } else {
      const message = String(result.message)
      const detail = result.pending === true
        ? `not refused: the daemon was still trying to start 45 s later (abiMatch ${String(result.abiMatch)})`
        : `${wrongNode.path} (ABI ${wrongNode.abi}, abiMatch ${String(result.abiMatch)}) → ${message.slice(0, 240)}`
      check(
        label,
        result.pending !== true
          && result.started === false
          && result.refused === true
          && result.code === 'daemon.start-failed'
          && message.includes('ABI baseline')
          && message.includes('cannot be confirmed')
          && message.includes(String(wrongNode.abi))
          && result.state === 'failed',
        detail,
      )
      check(
        'the start refused for a missing ABI baseline left no process behind',
        result.pid === null && fresh.length === 0,
        `${fresh.length} process(es) for the scratch project; pid ${String(result.pid)}`,
      )
    }
  }
}

// -------------------------------- daemon 崩溃后留下的子孙进程会被收掉（父 → 子 → 孙夹具）
/**
 * `cocos start-mcp-server` 会再拉起 scene worker。daemon 自己崩溃时父进程已经退出，
 * `taskkill /T` 找不到它的子树，worker 就留在了机器上，继续占着项目的 temp/ 和端口。
 * 这里用三个普通 Node 进程搭同样的形状：只杀父进程，再看子、孙会不会被收掉。
 * 另起一棵做对照：创建时间早于「daemon 启动时刻」的子孙（这个 PID 前任主人的孩子）不能被误杀。
 *
 * 夹具的子进程必须 `detached`：实测（本机 Node 25 / 24，Windows）非 detached 的子进程会跟着
 * 父进程一起结束——父死子存这个前提要 detached 才造得出来，不然「收孤儿」永远看不到效果。
 */
{
  const fixture = mkdtempSync(join(tmpdir(), 'dsh-cocos-workbench-orphans-'))
  const script = join(fixture, 'tree.mjs')
  writeFileSync(script, [
    "import { spawn } from 'node:child_process'",
    "import { writeFileSync } from 'node:fs'",
    "import { join } from 'node:path'",
    "import { fileURLToPath } from 'node:url'",
    'const depth = Number(process.argv[2])',
    'const dir = process.argv[3]',
    'writeFileSync(join(dir, `pid-${depth}`), String(process.pid))',
    "if (depth > 0) spawn(process.execPath, [fileURLToPath(import.meta.url), String(depth - 1), dir], { stdio: 'ignore', windowsHide: true, detached: true })",
    'setInterval(() => {}, 1000)',
  ].join('\n'))
  const tree = []
  /** 起一棵三层树，等三个 pid 文件都出现；返回各层 pid 和父进程的启动时刻。 */
  const startTree = async () => {
    const dir = mkdtempSync(join(fixture, 'tree-'))
    const startedAt = Date.now()
    spawn(process.execPath, [script, '2', dir], { stdio: 'ignore', windowsHide: true })
    const pids = {}
    for (let waited = 0; waited < 15_000; waited += 100) {
      let complete = true
      for (const depth of [2, 1, 0]) {
        if (pids[depth] !== undefined) continue
        try {
          pids[depth] = Number(readFileSync(join(dir, `pid-${depth}`), 'utf8'))
        } catch {
          complete = false
        }
      }
      if (complete) break
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    tree.push(...[pids[2], pids[1], pids[0]].filter((pid) => typeof pid === 'number'))
    return { startedAt, parent: pids[2], child: pids[1], grandchild: pids[0] }
  }
  try {
    const first = await startTree()
    check(
      'the fixture tree came up (parent, child, grandchild)',
      [first.parent, first.child, first.grandchild].every((pid) => typeof pid === 'number' && isAlive(pid)),
      JSON.stringify(first),
    )
    // 只杀父进程，不杀树：这正是 daemon 意外崩溃后的形状（子进程是 detached 的，不会跟着死）。
    process.kill(first.parent)
    await waitFor(() => !isAlive(first.parent), 5_000)
    if (typeof processTree.killOrphanedDescendants !== 'function') {
      check(
        'killing only the parent leaves the child and grandchild to be reaped',
        false,
        'killOrphanedDescendants is not exported from lib/daemon/process-tree.js',
      )
    } else {
      const reaped = await processTree.killOrphanedDescendants(first.parent, first.startedAt)
      check(
        'killing only the parent leaves the child and grandchild to be reaped',
        reaped.killed.includes(first.child)
          && reaped.killed.includes(first.grandchild)
          && !isAlive(first.child)
          && !isAlive(first.grandchild),
        `reaped ${JSON.stringify(reaped.killed)}; child alive=${isAlive(first.child)}, grandchild alive=${isAlive(first.grandchild)}`
          + (reaped.failed.length === 0 ? '' : `; failed ${reaped.failed.join(' | ')}`),
      )
      const second = await startTree()
      process.kill(second.parent)
      await waitFor(() => !isAlive(second.parent), 5_000)
      // 假装 daemon 一小时后才启动：这些孩子就只可能是这个 PID 前任主人的，不能动。
      const untouched = await processTree.killOrphanedDescendants(second.parent, Date.now() + 3_600_000)
      check(
        'a descendant created before the daemon started is left alone (PID-reuse guard)',
        untouched.killed.length === 0 && isAlive(second.child) && isAlive(second.grandchild),
        `killed ${JSON.stringify(untouched.killed)}; child alive=${isAlive(second.child)}, grandchild alive=${isAlive(second.grandchild)}`,
      )
      const empty = await processTree.killOrphanedDescendants(second.grandchild, 0)
      check('a process with no children is a no-op', empty.killed.length === 0 && empty.failed.length === 0, JSON.stringify(empty))
    }
  } finally {
    for (const pid of tree) {
      try {
        execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' })
      } catch {
        // already gone
      }
    }
    rmSync(fixture, { recursive: true, force: true })
  }
}

/** 第一个能跑、且 ABI 不等于 `expectedAbi` 的 Node：当前进程的 Node 加上 PATH 上的每一个。 */
async function findNodeWithOtherAbi(expectedAbi) {
  const seen = new Set()
  const candidates = [process.execPath]
  for (const dir of (process.env.PATH ?? '').split(';')) {
    if (dir.trim() !== '') candidates.push(join(dir, 'node.exe'))
  }
  for (const candidate of candidates) {
    const key = candidate.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    if (!existsSync(candidate)) continue
    const outcome = await resolveNode(candidate, 10_000)
    const resolution = outcome.resolution
    if (resolution !== null && resolution.abi !== expectedAbi) return { path: resolution.path, abi: resolution.abi }
  }
  return undefined
}

// ------------------------------------------ spawn 失败要立刻报出来，带着操作系统的原因
/**
 * 工作目录不存在时 spawn 只有 `error`，没有 `exit`。以前握手轮询只盯 `exit`：要空转到启动预算
 * 耗尽，最后报「initialize 没应答」，真正的原因被盖掉。预算故意给 60 秒——报得快才算对。
 */
{
  const missingProject = join(tmpdir(), `dsh-cocos-workbench-no-such-project-${process.pid}`)
  const spawnFailed = new CocosDaemon({
    projectPath: missingProject,
    preferredPort: undefined,
    startupTimeoutMs: 60_000,
  })
  let spawnError
  const spawnStartedAt = Date.now()
  try {
    await spawnFailed.ensureRunning('spawn error test')
  } catch (error) {
    spawnError = error
  }
  const spawnText = String(spawnError?.message).replace(/\s+/g, ' ')
  check(
    'a spawn failure is reported at once, with the operating system reason',
    spawnError instanceof DaemonStartError
      && spawnText.includes('could not be spawned')
      && spawnText.includes('ENOENT')
      && Date.now() - spawnStartedAt < 10_000,
    `${Date.now() - spawnStartedAt}ms ${spawnText.slice(0, 200)}`,
  )
  check(
    'the failed spawn leaves the daemon failed with no process',
    spawnFailed.status().state === 'failed' && spawnFailed.status().pid === undefined,
    `state ${spawnFailed.status().state}`,
  )
  await spawnFailed.stop()
}

/**
 * 配置里的 `enginePath` 已不存在时，不能原样交给 CLI。
 *
 * 回归：`cordis.patch.yml` 里的 enginePath 指向一个已经搬走的目录，脚手架步骤经 Env
 * Resolver 兜底到了可用的引擎，daemon 却把失效路径拼进了 `--engine-path`，于是
 * `cocos_create` 报 `daemon.start-failed … Cannot use Engine SDK at …`，而
 * `cocos_doctor` 同时说 "Environment OK"。daemon 必须固定解析后的引擎。
 */
{
  const staleEngine = join(tmpdir(), `dsh-cocos-workbench-moved-away-${process.pid}`)
  const replaced = resolveLaunchPaths({ enginePath: staleEngine, projectPath: TEST_PROJECT })
  check(
    'a configured enginePath that no longer exists is replaced by the resolved engine',
    typeof replaced.enginePath === 'string'
      && normPath(replaced.enginePath) !== normPath(staleEngine)
      && existsSync(join(replaced.enginePath, 'package.json')),
    `stale ${staleEngine} → ${replaced.enginePath}`,
  )
  const kept = resolveLaunchPaths({ enginePath: replaced.enginePath, projectPath: TEST_PROJECT })
  check(
    'a configured enginePath that does exist is kept as is',
    typeof kept.enginePath === 'string' && normPath(kept.enginePath) === normPath(replaced.enginePath),
    kept.enginePath,
  )
}

/**
 * Clear our own project's leftover daemons before anything is spawned.
 *
 * A daemon that outlived an interrupted run keeps an asset database open on this
 * project. The next cold start then imports into the same `library/` and
 * `temp/asset-db` while the orphan is still writing, which is one of the ways the
 * "asset database half imported" symptom appears. Scoped to TEST_PROJECT: another
 * session's daemon is not ours to kill (t18).
 */
{
  const reaped = cleanupDaemons({ projectPath: TEST_PROJECT })
  check(
    'leftover daemons for this project are reaped before the cold start',
    reaped.remaining === 0,
    reaped.killed.length === 0
      ? 'none to reap'
      : `killed ${reaped.killed.join(',')}${reaped.failed.length === 0 ? '' : `, failed ${reaped.failed.join(',')}`}`,
  )
}

/**
 * Port 9527 is a *preference*, not a precondition.
 *
 * The plugin's contract (see `pickFreePort`) is "take 9527 when it is free,
 * otherwise take a random free port and still handshake". Asserting "9527 must
 * be free" contradicts that contract and goes red on any machine with another
 * live DSH session. The assertion below is true in both worlds and still
 * falsifiable: keep 9527 when free, step aside into the random band when not.
 */
const preferredPortFree = await isPortFree(DEFAULT_MCP_PORT)
const chosenPort = await pickFreePort(DEFAULT_MCP_PORT)
check(
  'pickFreePort keeps the preferred port when free, and steps aside when another session holds it',
  preferredPortFree
    ? chosenPort === DEFAULT_MCP_PORT
    : chosenPort !== DEFAULT_MCP_PORT && chosenPort >= 10_000 && chosenPort <= 60_000,
  preferredPortFree
    ? `port ${DEFAULT_MCP_PORT} was free, kept it`
    : `port ${DEFAULT_MCP_PORT} was taken by another session, picked ${chosenPort}`,
)

// Occupy a port so the fallback path is exercised for real.
const blocker = createServer()
await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve))
const busyPort = blocker.address().port
const busyDetected = (await isPortFree(busyPort)) === false
const fallbackPort = await pickFreePort(busyPort)
await new Promise((resolve) => blocker.close(resolve))
check('a listening port is detected as busy', busyDetected, `port ${busyPort}`)
check(
  'pickFreePort falls back to a random port when the preferred one is busy',
  fallbackPort !== busyPort && fallbackPort >= 10_000 && fallbackPort <= 60_000,
  `picked ${fallbackPort}`,
)
/**
 * Baseline snapshot, taken before this script spawns anything.
 *
 * The old assertion here was `mcpServerProcesses().length === 0` — machine-wide.
 * That goes red whenever *any* other DSH session is running (the reviewer's own
 * session included) and has nothing to do with this script's hygiene. The guard
 * that actually matters is instance-scoped: every daemon this run spawns must be
 * gone afterwards, and no daemon may be left behind for the project this run
 * drives. `baselinePids` is what separates "ours" from "somebody else's".
 */
const BASELINE = cocosDaemons()
const baselinePids = new Set(BASELINE.map((row) => row.pid))

/** Daemons for our project that did not exist before this run started. */
function leakedDaemons() {
  const rows = cocosDaemons().filter((row) => !baselinePids.has(row.pid))
  return daemonsForProject(TEST_PROJECT, rows)
}

check(
  'nothing of ours is running before the test (machine-wide baseline ignored)',
  leakedDaemons().length === 0,
  `baseline has ${BASELINE.length} foreign daemon(s); ours=0`,
)

/**
 * Self-check: the narrowed detector must still fire on a real leak of ours.
 *
 * Narrowing an assertion to "ours" is only safe while "ours" still matches
 * something. This spawns a throwaway process shaped exactly like a daemon for
 * TEST_PROJECT and proves `leakedDaemons()` sees it — so a genuine leak would
 * still fail — then proves it goes quiet once that process is gone. Without
 * this, a typo in `normPath` could quietly make every leak check unfalsifiable.
 */
{
  const decoy = spawn(process.execPath, [
    '-e', 'setInterval(() => {}, 1_000)',
    'start-mcp-server', '-j', TEST_PROJECT, '-p', '0',
  ], { stdio: 'ignore' })
  // 同前缀的兄弟项目不是我们的：路径只差一个后缀，按子串匹配会被算进来（于是别人会话的进程
  // 被当成我们的泄漏），按 `-j` 精确匹配就不会。它必须一直在场却从不被计入。
  const sibling = spawn(process.execPath, [
    '-e', 'setInterval(() => {}, 1_000)',
    'start-mcp-server', '-j', `${TEST_PROJECT}-sibling`, '-p', '0',
  ], { stdio: 'ignore' })
  try {
    await new Promise((wait) => setTimeout(wait, 1_500))
    const detected = leakedDaemons()
    const sawDecoy = detected.some((row) => row.pid === decoy.pid)
    check(
      'the leak detector still fires on a real leak of ours (self-check)',
      sawDecoy,
      `decoy pid ${decoy.pid} detected=${sawDecoy} of ${detected.length} matched`,
    )
    check(
      'a daemon of a sibling project that only shares our path prefix is never counted as ours (self-check)',
      detected.every((row) => row.pid !== sibling.pid),
      `sibling pid ${sibling.pid} counted=${detected.some((row) => row.pid === sibling.pid)}`,
    )
  } finally {
    for (const pid of [decoy.pid, sibling.pid]) {
      try { execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' }) } catch { /* already gone */ }
    }
  }
  await new Promise((wait) => setTimeout(wait, 1_500))
  const afterReap = leakedDaemons()
  check(
    'the leak detector goes quiet once the leak is killed (self-check)',
    afterReap.length === 0,
    `${afterReap.length} daemon(s) of ours remain`,
  )
}

// ------------------------------------------------------------ load the plugin
/**
 * The port the *daemon* gets is judged against a probe taken right here, not
 * against `preferredPortFree` from the preconditions section: between the two
 * points this script spends ~3s on the decoy self-check and the plugin load. If
 * a foreign session releases 9527 in that window, the plugin correctly takes
 * 9527 while a stale snapshot would still demand a fallback port — a race that
 * would make the assertion flaky in the opposite direction. Probing here shrinks
 * the window to the microseconds between the probe and `pickFreePort`'s own
 * bind attempt, and both worlds stay assertable.
 */
const preferredPortFreeAtSpawn = await isPortFree(DEFAULT_MCP_PORT)

const ctx = new Context()
await ctx.plugin(SystemPrompt)
await ctx.plugin(ToolRuntime)
const fiber = await ctx.plugin(plugin, {
  enabled: true,
  projectPath: TEST_PROJECT,
  port: DEFAULT_MCP_PORT,
  startupTimeoutMs: STARTUP_TIMEOUT_MS,
})

// Scoped to the tools this task owns; other tasks add cocos_doctor and the
// create/build/preview tools, which their own verifiers assert.
const LAYERED_TOOLS = [
  'cocos_scene_create',
  'cocos_scene_node',
  'cocos_scene_query',
  'cocos_mcp_status',
  'cocos_mcp_list',
  'cocos_mcp_call',
]
const registered = LAYERED_TOOLS.filter((name) => ctx.tools.get(name) !== undefined)
check('every layered tool is registered', registered.length === LAYERED_TOOLS.length, registered.join(', '))
check('cocos_mcp_list replaced cocos_mcp_list_tools', ctx.tools.get('cocos_mcp_list_tools') === undefined)
check(
  'the 105-tool MCP catalog is not registered directly',
  ctx.tools.get('scene-create') === undefined && ctx.tools.get('scene-query-current') === undefined,
  `${ctx.tools.schemas().length} tools on the registry`,
)
check('the MCP service is installed', hasMcpService())

// ------------------------------------------------- state machine: idle → ready
const idleStatus = await runTool(ctx, 'cocos_mcp_status', { action: 'status' })
check(
  'status before first use reports no daemon',
  idleStatus.isError === false && idleStatus.text.includes('status: 0 daemon(s) known'),
  idleStatus.text.split('\n')[0],
)

// Kick off the cold start and watch the state machine from the side.
const states = new Set()
const startedAt = Date.now()
const startPromise = runTool(ctx, 'cocos_mcp_status', { action: 'start' })
const watcher = setInterval(() => {
  const [entry] = getMcpService().statuses()
  if (entry !== undefined) states.add(entry.state)
}, 10)
const startResult = await startPromise
const coldStartMs = Date.now() - startedAt
clearInterval(watcher)
states.add(getMcpService().statuses()[0]?.state ?? 'missing')
console.log(`\n--- cold start: ${(coldStartMs / 1000).toFixed(1)}s, states seen: ${[...states].join(' → ')}\n`)

check('start succeeded', startResult.isError === false, startResult.text.split('\n')[0])
check('state machine passed through starting', states.has('starting'), [...states].join(','))
check('state machine reached ready', states.has('ready'), [...states].join(','))
check(
  'cold start finished within the configured budget',
  coldStartMs < STARTUP_TIMEOUT_MS,
  `${(coldStartMs / 1000).toFixed(1)}s < ${(STARTUP_TIMEOUT_MS / 1000).toFixed(0)}s`,
)

const daemon = getMcpService().statuses()[0]
// --------------------------------------------- readiness probe is real, not luck
/**
 * The cold-start fix rests on the daemon waiting for the asset database, so the
 * evidence has to show that gate actually ran and actually saw something.
 *
 * Three durations are measured, never estimated:
 *
 *   A. spawn → handshake      (`handshakeMs`)  — how long the engine takes
 *   B. handshake → probe ok   (`readyProbeMs`) — the gap the fix is about
 *   C. ready → first build    (measured below)
 *
 * Measured on this machine: A ≈ 27 s, B ≈ 0.02 s (1 attempt), C ≈ 17 s. B being
 * tiny is the *finding*: by the time `initialize` is answered the import is
 * already done, so the probe observes readiness rather than triggering it. That
 * is recorded in `DEFAULT_READY_PROBE_TIMEOUT_MS`'s comment. What must not be
 * assumed is that B stays small — the retry loop is what makes the gate correct
 * on a slower machine, and the stub test further down proves that loop runs.
 */
check(
  'the daemon recorded how long the handshake took',
  typeof daemon?.handshakeMs === 'number' && daemon.handshakeMs > 0,
  `spawn → handshake: ${daemon?.handshakeMs === undefined ? 'unrecorded' : `${(daemon.handshakeMs / 1000).toFixed(2)}s`}`,
)
check(
  'the daemon ran the readiness probe at least once before reporting ready',
  typeof daemon?.readyProbeAttempts === 'number' && daemon.readyProbeAttempts >= 1,
  `${daemon?.readyProbeAttempts} attempt(s)`,
)
check(
  'the readiness probe is measured from the handshake, not from spawn',
  typeof daemon?.readyProbeMs === 'number' && daemon.readyProbeMs >= 0
    && typeof daemon?.handshakeMs === 'number' && daemon.readyProbeMs < daemon.handshakeMs,
  `handshake → probe ok: ${daemon?.readyProbeMs === undefined ? 'unrecorded' : `${(daemon.readyProbeMs / 1000).toFixed(2)}s`}`,
)
{
  const attempt = daemon?.readyProbeAttempts ?? 0
  console.log(
    `\\n--- readiness: spawn→handshake ${((daemon?.handshakeMs ?? 0) / 1000).toFixed(2)}s, `
    + `handshake→probe ${((daemon?.readyProbeMs ?? 0) / 1000).toFixed(2)}s (${attempt} attempt(s))\\n`,
  )
}

// Same conditional shape as the pickFreePort check above: the preferred port is
// used when free, otherwise the daemon must have stepped aside into the random
// band and still handshaken (it did — the cold start above already succeeded).
check(
  'daemon listens on the preferred port when free, or on a fallback port when another session holds it',
  preferredPortFreeAtSpawn
    ? daemon?.port === DEFAULT_MCP_PORT
    : typeof daemon?.port === 'number'
      && daemon.port !== DEFAULT_MCP_PORT
      && daemon.port >= 10_000
      && daemon.port <= 60_000,
  `port ${daemon?.port} (preferred ${DEFAULT_MCP_PORT} was ${preferredPortFreeAtSpawn ? 'free' : 'taken'} at spawn)`,
)
// A port number in a status object proves nothing; prove something is actually
// listening on it. This holds in both worlds and is what "handshake succeeded"
// ultimately rests on.
{
  const boundPort = daemon?.port
  const listening = typeof boundPort === 'number' ? (await isPortFree(boundPort)) === false : false
  check(
    'the daemon is really listening on the port it reports',
    listening,
    listening ? `port ${boundPort} is bound` : `port ${boundPort} is not bound`,
  )
}
check(
  'daemon reports the endpoint url for the port it actually bound',
  daemon?.url === `http://127.0.0.1:${daemon?.port}/mcp`,
  daemon?.url,
)
check('daemon reports a live pid', typeof daemon?.pid === 'number' && isAlive(daemon.pid), `pid ${daemon?.pid}`)
check('status output lists the daemon', startResult.text.includes(TEST_PROJECT), startResult.text.split('\n')[1])

// --------------------------------------------- layer 2: the catalog by keyword
// No keyword: group counts only. This is the cheap "what exists" probe, and it
// must not dump 105 tool names into the model's context.
const catalog = await runTool(ctx, 'cocos_mcp_list', {})
check('catalog probe returns the full tool count', catalog.text.includes('105 of 105'), catalog.text.split('\n')[0])
check(
  'the catalog probe groups tools instead of listing them',
  catalog.text.includes('groups:') && catalog.text.includes('scene') && catalog.text.includes('assets'),
  catalog.text.split('\n')[1],
)
// Grouping must be useful, not merely present. Measured against the live
// catalog: scene 36 / assets 36 / reference-image 8 / builder 7 / particle 6 /
// prefab 5 / file 4 / system 2 / configuration 1 = 105, and no bucket may be a
// one-tool orphan carved out of a real group (`apply-prefab-changes`,
// `revert-prefab`, `unpack-prefab`, `create-prefab-from-node` and
// `is-prefab-instance` all land in `prefab`).
const groupsLine = catalog.text.split('\n').find((line) => line.startsWith('groups:')) ?? ''
const buckets = groupsLine
  .replace(/^groups:\s*/, '')
  .split(',')
  .map((entry) => entry.trim().split(/\s+/))
  .filter((pair) => pair.length === 2)
  .map(([group, count]) => ({ group, count: Number(count) }))
const bucketOf = (name) => buckets.find((entry) => entry.group === name)?.count
check(
  'the measured groups are reported',
  bucketOf('scene') === 36 && bucketOf('assets') === 36 && bucketOf('reference-image') === 8
    && bucketOf('builder') === 7 && bucketOf('particle') === 6 && bucketOf('file') === 4
    && bucketOf('system') === 2 && bucketOf('configuration') === 1,
  groupsLine,
)
check(
  'verb-led prefab tools are folded into the prefab group',
  bucketOf('prefab') === 5
    && buckets.length === 9
    && buckets.reduce((sum, entry) => sum + entry.count, 0) === 105
    && !buckets.some((entry) => ['apply', 'revert', 'unpack', 'create', 'is', 'get'].includes(entry.group)),
  groupsLine,
)
check(
  'the catalog probe lists no individual tools',
  !catalog.text.includes('scene-create') && catalog.text.includes('Pass `keyword`'),
  catalog.text.split('\n').at(-1),
)

// Keyword search: names plus one-line descriptions, no schemas.
const prefabs = await runTool(ctx, 'cocos_mcp_list', { keyword: 'prefab' })
check('keyword search finds the prefab tools', prefabs.text.includes('create-prefab-from-node'), prefabs.text.split('\n')[1])
// "prefab" matches ~20 tools by name; each row is one line, so the whole
// answer stays well inside a context budget (compare 105 full schemas).
const prefabRows = prefabs.text.split('\n').filter((line) => line.startsWith('- '))
check(
  'keyword search stays a compact list of names',
  prefabRows.length > 0 && prefabRows.length < 30,
  `${prefabRows.length} matching tools`,
)
check(
  'keyword search omits schemas and points at includeSchema',
  !prefabs.text.includes('schema:') && prefabs.text.includes('includeSchema=true'),
  prefabs.text.split('\n').at(-1),
)

const sceneCreateEntry = await runTool(ctx, 'cocos_mcp_list', { keyword: 'scene-create', includeSchema: true })
check('keyword search with includeSchema finds scene-create', sceneCreateEntry.text.includes('scene-create'), sceneCreateEntry.text.split('\n')[1])
check(
  'includeSchema returns the options argument shape',
  sceneCreateEntry.text.includes('options') && sceneCreateEntry.text.includes('schema:'),
  sceneCreateEntry.text.split('\n')[2]?.slice(0, 120),
)

const noMatch = await runTool(ctx, 'cocos_mcp_list', { keyword: 'zzz-not-a-tool' })
check(
  'an unmatched keyword explains how to widen the search',
  noMatch.text.includes('No tool name') && noMatch.text.includes('broader keyword'),
  noMatch.text.split('\n').at(-1),
)

// --------------------------------------------------- busy state during a call
const busyStates = new Set()
const busyWatcher = setInterval(() => {
  const [entry] = getMcpService().statuses()
  if (entry !== undefined) busyStates.add(entry.state)
}, 2)
const sceneQuery = await runTool(ctx, 'cocos_mcp_call', { name: 'scene-query-current', arguments: {} })
clearInterval(busyWatcher)
check('scene-query-current succeeds', sceneQuery.isError === false, sceneQuery.text.split('\n')[0].slice(0, 120))
check('state machine entered busy during a call', busyStates.has('busy'), [...busyStates].join(','))
check(
  'state returns to ready after the call',
  getMcpService().statuses()[0]?.state === 'ready',
  getMcpService().statuses()[0]?.state,
)

// ----------------------------------------- zod argument errors pass through raw
const zodError = await runTool(ctx, 'cocos_mcp_call', { name: 'scene-create', arguments: {} })
check('missing options is reported as an error', zodError.isError === true)
check(
  'zod issue array is passed through verbatim',
  zodError.text.includes('invalid_type') && zodError.text.includes('"options"') && zodError.text.includes('Required'),
  zodError.text.replace(/\s+/g, ' ').slice(0, 220),
)
check(
  'error names the failing tool',
  zodError.text.includes('scene-create'),
  zodError.text.slice(0, 160),
)

const unknownTool = await runTool(ctx, 'cocos_mcp_call', { name: 'no-such-tool', arguments: {} })
check(
  'unknown tool error is passed through verbatim',
  unknownTool.isError === true && unknownTool.text.includes('Tool no-such-tool not found'),
  unknownTool.text.replace(/\s+/g, ' ').slice(0, 160),
)

// -------------------------------------------- a real mutation through the tool
const created = await runTool(ctx, 'cocos_mcp_call', {
  name: 'scene-create',
  arguments: { options: { dbURL: 'db://assets', baseName: 'VerifyDaemonScene', templateType: '2d' } },
})
check(
  'scene-create with options succeeds',
  created.isError === false && created.text.includes('scene-create ok (code 200)'),
  created.text.split('\n')[0],
)
check(
  'scene-create returns the created asset',
  created.text.includes('VerifyDaemonScene.scene') && created.text.includes('db://assets/VerifyDaemonScene.scene'),
  created.text.replace(/\s+/g, ' ').slice(0, 200),
)

// ------------------------------- layer 1: the scene tools, end to end for real
// Everything below goes through the ergonomic wrappers, never through
// `cocos_mcp_call`: these are the tools the model actually reaches for, so they
// must work against the live editor without the model knowing about `options`.

// `scene-query-current` before anything is open: success, but no scene.
const beforeOpen = await runTool(ctx, 'cocos_scene_query', { target: 'current' })
check(
  'querying with no scene open reports "No scene is currently open."',
  beforeOpen.isError === false && beforeOpen.text.includes('No scene is currently open.'),
  beforeOpen.text.replace(/\s+/g, ' ').slice(0, 160),
)

// Open the fixture scene through the escape hatch (scene-open has no wrapper).
const opened = await runTool(ctx, 'cocos_mcp_call', {
  name: 'scene-open',
  arguments: { options: { dbURLOrUUID: 'db://assets/Main.scene' } },
})
check('the fixture scene opens', opened.isError === false && opened.text.includes('Main.scene'), opened.text.split('\n')[0])

// cocos_scene_query target=current
const currentScene = await runTool(ctx, 'cocos_scene_query', { target: 'current' })
check(
  'cocos_scene_query reads the open scene',
  currentScene.isError === false && currentScene.text.includes('"name": "Main"'),
  currentScene.text.split('\n')[0],
)
check(
  'the open scene reports its children',
  currentScene.text.includes('Canvas'),
  currentScene.text.replace(/\s+/g, ' ').slice(0, 200),
)

// cocos_scene_query target=node
const rootNode = await runTool(ctx, 'cocos_scene_query', { target: 'node', path: '/', includeChildren: true })
check(
  'cocos_scene_query reads a node by path',
  rootNode.isError === false && rootNode.text.includes('"path": "/"'),
  rootNode.text.split('\n')[0],
)
const missingNode = await runTool(ctx, 'cocos_scene_query', { target: 'node', path: 'NoSuchNode' })
check(
  'querying a missing node surfaces the server error',
  missingNode.text.includes('node not found at path: NoSuchNode'),
  missingNode.text.split('\n')[0].slice(0, 140),
)

// cocos_scene_node action=create
const createdNode = await runTool(ctx, 'cocos_scene_node', {
  action: 'create',
  path: '/',
  nodeType: 'Empty',
  name: 'VerifySceneNode',
})
check(
  'cocos_scene_node creates a node',
  createdNode.isError === false && createdNode.text.includes('VerifySceneNode'),
  createdNode.text.split('\n')[0],
)

const createdQuery = await runTool(ctx, 'cocos_scene_query', {
  target: 'node',
  path: 'VerifySceneNode',
  includeComponents: true,
})
check(
  'the created node is readable with its properties',
  createdQuery.text.includes('"name": "VerifySceneNode"') && createdQuery.text.includes('"position"'),
  createdQuery.text.split('\n')[0],
)

// cocos_scene_node action=update (rename + transform in one call)
const updatedNode = await runTool(ctx, 'cocos_scene_node', {
  action: 'update',
  path: 'VerifySceneNode',
  name: 'VerifySceneNodeRenamed',
  position: { x: 1, y: 2, z: 3 },
})
check(
  'cocos_scene_node updates a node',
  updatedNode.isError === false && updatedNode.text.includes('VerifySceneNodeRenamed'),
  updatedNode.text.split('\n')[0],
)
const updatedQuery = await runTool(ctx, 'cocos_scene_query', { target: 'node', path: 'VerifySceneNodeRenamed' })
check(
  'the update is visible on read-back',
  updatedQuery.text.includes('"x": 1') && updatedQuery.text.includes('"z": 3'),
  updatedQuery.text.replace(/\s+/g, ' ').slice(0, 200),
)

// cocos_scene_node action=delete
const deletedNode = await runTool(ctx, 'cocos_scene_node', { action: 'delete', path: 'VerifySceneNodeRenamed' })
check(
  'cocos_scene_node deletes a node',
  deletedNode.isError === false && deletedNode.text.includes('VerifySceneNodeRenamed'),
  deletedNode.text.split('\n')[0],
)
const afterDelete = await runTool(ctx, 'cocos_scene_query', { target: 'node', path: 'VerifySceneNodeRenamed' })
check(
  'the deleted node is gone',
  afterDelete.text.includes('node not found at path'),
  afterDelete.text.split('\n')[0].slice(0, 140),
)

// cocos_scene_create (the wrapper, not the raw MCP tool)
const newScene = await runTool(ctx, 'cocos_scene_create', { baseName: 'VerifySceneToolScene', templateType: '2d' })
check(
  'cocos_scene_create creates a scene asset',
  newScene.isError === false
    && newScene.text.includes('scene-create ok (code 200)')
    && newScene.text.includes('VerifySceneToolScene.scene'),
  newScene.text.replace(/\s+/g, ' ').slice(0, 200),
)
check(
  'cocos_scene_create returns the asset url',
  newScene.text.includes('db://assets/VerifySceneToolScene.scene'),
  newScene.text.split('\n')[1]?.slice(0, 120),
)
const badDbURL = await runTool(ctx, 'cocos_scene_create', { baseName: 'Nope', dbURL: 'assets' })
check(
  'cocos_scene_create rejects a dbURL without the db:// scheme',
  badDbURL.text.includes('must start with "db://"'),
  badDbURL.text.split('\n')[0],
)

// ------------------------------------------------ module-level facade (t3 API)
const facadeTools = await mcpListTools({ projectPath: TEST_PROJECT })
check('mcpListTools() facade returns the catalog', facadeTools.length === 105, `${facadeTools.length} tools`)
const facadeCall = await mcpCall('scene-query-current', {}, { projectPath: TEST_PROJECT })
check('mcpCall() facade returns a normalised outcome', facadeCall.ok === true && facadeCall.code === 200, JSON.stringify(facadeCall.value ?? facadeCall.text).slice(0, 140))
let facadeError
try {
  await mcpCall('scene-create', {}, { projectPath: TEST_PROJECT })
} catch (error) {
  facadeError = error
}
check(
  'mcpCall() rethrows the JSON-RPC error untouched',
  facadeError?.rpcCode === -32602,
  `${facadeError?.name ?? 'no error'} rpcCode=${facadeError?.rpcCode}`,
)
check(
  'the rethrown error keeps the zod detail',
  typeof facadeError?.message === 'string' && facadeError.message.includes('"options"'),
  String(facadeError?.message).replace(/\s+/g, ' ').slice(0, 160),
)

// ------------------------------------------- C. ready → first real build works
/**
 * The whole point of the readiness gate: the *first* call after `ready` must not
 * read a half-imported database. A cold daemon used to answer `builder-build`
 * with `Build parameter startScene("") validation failed` and only succeed on a
 * retry, so the assertion here is that one build issued right after `ready`
 * finishes with code 200 and no such message.
 *
 * `COCOS_SKIP_BUILD=1` skips it (it costs ~15 s); the measured duration is
 * printed either way so a report can cite it.
 */
if (process.env.COCOS_SKIP_BUILD === '1') {
  console.log('\n--- C. build after ready: skipped (COCOS_SKIP_BUILD=1)\n')
} else {
  const buildStartedAt = Date.now()
  const build = await runTool(ctx, 'cocos_mcp_call', { name: 'builder-build', arguments: { platform: 'web-mobile', options: {} } }, 600_000)
  const buildMs = Date.now() - buildStartedAt
  check(
    'the first build after ready succeeds without a retry',
    build.isError === false && build.text.includes('code 200'),
    `${(buildMs / 1000).toFixed(2)}s — ${build.text.split('\n')[0].slice(0, 120)}`,
  )
  check(
    'that build did not report the half-imported-database symptom',
    !build.text.includes('startScene(') && !build.text.includes('can not find asset by uuid or url'),
    build.text.includes('startScene(') ? 'startScene validation failed' : 'no startScene complaint',
  )
  console.log(`\n--- C. ready → build finished: ${(buildMs / 1000).toFixed(2)}s\n`)
}

// ------------------------------------- the retry loop is reachable, not dead code
/**
 * The measured `readyProbeAttempts` above is `1`: on this machine the asset
 * database is already imported when the handshake is answered, so the retry
 * branch never executes in the happy path. That makes it *unproven* code — and
 * unproven code is where the next cold-start bug hides.
 *
 * This spawns one more daemon with a probe that always reports "not ready" and a
 * 2 s budget, then asserts the loop really retried (≈ budget / interval times)
 * and that the daemon ends up `failed` carrying the last probe's message rather
 * than silently reporting `ready`. Delete the retry loop in `#waitForAssetDb`
 * and this assertion goes red on `readyProbeAttempts`.
 */
{
  const stubMessage = 'stub probe: asset database still importing'
  const probeBudgetMs = 2_000
  const stub = new CocosDaemon({
    projectPath: TEST_PROJECT,
    preferredPort: undefined,
    startupTimeoutMs: STARTUP_TIMEOUT_MS,
    readyProbeTimeoutMs: probeBudgetMs,
    readyProbe: async () => stubMessage,
  })
  // Processes that already serve TEST_PROJECT (the main daemon above) must not be
  // mistaken for the stub's leftovers, so the comparison is against a snapshot
  // taken right before the stub spawns.
  const pidsBeforeStub = new Set(daemonsForProject(TEST_PROJECT).map((row) => row.pid))
  let stubError
  try {
    await stub.ensureRunning('stub retry test')
  } catch (error) {
    stubError = error
  }
  const stubStatus = stub.status()
  const expectedAttempts = Math.floor(probeBudgetMs / READY_PROBE_INTERVAL_MS)
  check(
    'a probe that never succeeds is retried, not tried once',
    (stubStatus.readyProbeAttempts ?? 0) >= Math.max(2, expectedAttempts - 1),
    `${stubStatus.readyProbeAttempts} attempt(s) over a ${probeBudgetMs}ms budget at ${READY_PROBE_INTERVAL_MS}ms`,
  )
  check(
    'a never-ready probe ends in failed, never ready',
    stubStatus.state === 'failed' && stubError !== undefined,
    `state ${stubStatus.state}`,
  )
  check(
    'the failure carries the last real probe message',
    typeof stubError?.message === 'string' && stubError.message.includes(stubMessage),
    String(stubError?.message).replace(/\s+/g, ' ').slice(0, 200),
  )
  check(
    'the failed daemon left no process behind',
    (() => {
      const fresh = daemonsForProject(TEST_PROJECT).filter((row) => !pidsBeforeStub.has(row.pid))
      return fresh.length === 0
    })(),
    'no process spawned by the stub survived its failed start',
  )
  await stub.stop()
}

// ------------------------------- two projects, two cold starts: no cross-wiring
/**
 * `DaemonRegistry` de-duplicates by project path *within* this process, so a
 * second project must get its own server — and that server must answer with the
 * second project's asset database, never the first one's. This is the assertion
 * that would catch the "create hits another project" suspicion directly.
 *
 * A throwaway project is built in a temp directory (its own `assets/`, copied
 * `settings/`) so nothing is shared with TEST_PROJECT except the engine.
 */
{
  const secondRoot = mkdtempSync(join(tmpdir(), 'dsh-cocos-workbench-second-'))
  cpSync(join(TEST_PROJECT, 'settings'), join(secondRoot, 'settings'), { recursive: true })
  mkdirSync(join(secondRoot, 'assets'), { recursive: true })
  writeFileSync(
    join(secondRoot, 'package.json'),
    JSON.stringify({ name: 'SecondProject', type: '3d', version: '4.0.0', uuid: '11111111-2222-4333-8444-555555555555', creator: { version: '4.0.0', dependencies: {} } }, null, 2),
  )
  // Ask the registry for the second project's daemon, exactly as every tool does,
  // so this also proves the registry keys daemons by project path.
  const second = getMcpService().daemonFor(secondRoot)
  try {
    // `checkReady()` resolves to a `DaemonStatus`; `ensureRunning()` resolves to the
    // `McpClient`, which has neither `port` nor `pid`.
    const secondStatus = await second.checkReady()
    const secondInfo = await second.call('assets-query-asset-info', { urlOrUUIDOrPath: 'db://assets' })
    const reportedFile = String(secondInfo.data?.file ?? '')
    const normalise = (text) => text.replace(/\\/g, '/').toLowerCase()
    check(
      'a second project gets its own daemon on its own port',
      secondStatus.port !== daemon?.port && typeof secondStatus.pid === 'number' && secondStatus.pid !== daemon?.pid,
      `port ${secondStatus.port}, pid ${secondStatus.pid}`,
    )
    check(
      'that daemon answers with its own asset database, not the first project\u2019s',
      normalise(reportedFile) === normalise(join(secondRoot, 'assets')),
      `reported ${reportedFile || '(none)'}`,
    )
    check(
      'the first project\u2019s asset path is not what the second daemon returns',
      normalise(reportedFile) !== normalise(join(TEST_PROJECT, 'assets')),
      `first=${join(TEST_PROJECT, 'assets')}`,
    )
    // The registry must now hold both projects, one daemon each.
    const known = getMcpService().statuses()
    check(
      'the registry keeps one daemon per project',
      known.length === 2
        && new Set(known.map((entry) => entry.projectPath.toLowerCase())).size === 2,
      `${known.length} daemon(s) known: ${known.map((entry) => `${entry.projectPath} (${entry.state})`).join(', ')}`,
    )
    // ── daemon 意外崩溃后，它留下的 scene worker 也要被收掉 ──────────────
    // 只杀 daemon 自己（taskkill 不带 /T）：父进程一退出，taskkill /T 就找不到这棵树了，
    // worker 以前就这么留在机器上。现在 exit 处理里会按 ParentProcessId 把子孙收掉。
    // 收不干净时 finally 兜底，别把 worker 留在机器上，也别让它占着 secondRoot 的 temp/。
    // 实测本机的 scene worker 是非 detached 拉起的，会跟着 daemon 一起退出，所以这条在本机
    // 看的是「状态变 failed、没有进程留下」；detached 孤儿的收取由上面的三层夹具证明。
    const crashedPid = second.status().pid
    const workers = typeof crashedPid === 'number' ? directChildren(crashedPid) : []
    try {
      if (typeof crashedPid !== 'number' || workers.length === 0) {
        skip(
          'a daemon that dies on its own takes its scene worker with it',
          `daemon pid ${String(crashedPid)} has ${workers.length} child process(es); nothing to reap`,
        )
      } else {
        execFileSync('taskkill', ['/PID', String(crashedPid), '/F'], { stdio: 'ignore' })
        const gone = await waitFor(() => workers.every((worker) => !isAlive(worker.pid)), 30_000)
        check(
          'a daemon that dies on its own takes its scene worker with it',
          gone && second.status().state === 'failed',
          `daemon pid ${crashedPid}; workers ${workers.map((worker) => `${worker.pid}(${worker.name}) alive=${isAlive(worker.pid)}`).join(', ')}; state ${second.status().state}`,
        )
      }
    } finally {
      for (const worker of workers) {
        try {
          execFileSync('taskkill', ['/PID', String(worker.pid), '/T', '/F'], { stdio: 'ignore' })
        } catch {
          // already gone
        }
      }
    }
  } finally {
    await second.stop()
    rmSync(secondRoot, { recursive: true, force: true })
  }
}

// ------------------------------------------------------ stop and verify cleanup
const pidBeforeStop = getMcpService().statuses()[0]?.pid
const stopped = await runTool(ctx, 'cocos_mcp_status', { action: 'stop' })
check('stop succeeds', stopped.isError === false, stopped.text.split('\n')[0])
check(
  'state returns to idle after stop',
  getMcpService().statuses()[0]?.state === 'idle',
  getMcpService().statuses()[0]?.state,
)
await new Promise((resolve) => setTimeout(resolve, 1_500))
check('the server process is gone', pidBeforeStop !== undefined && !isAlive(pidBeforeStop), `pid ${pidBeforeStop}`)
const residue = leakedDaemons()
check(
  'no MCP server process tree of ours is left behind',
  residue.length === 0,
  residue.length === 0 ? 'none' : describe(residue),
)

// ------------------------------------------------------------- unload cleanup
await fiber.dispose()
check('dispose unregisters the tools', ctx.tools.get('cocos_mcp_call') === undefined)
check('dispose removes the MCP service', hasMcpService() === false)
{
  const survivors = leakedDaemons()
  check(
    'no MCP server process of ours survives plugin unload',
    survivors.length === 0,
    survivors.length === 0 ? 'none' : describe(survivors),
  )
}

const failed = checks.filter((entry) => !entry.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed${skips === 0 ? '' : `, ${skips} skipped`} (cold start ${(coldStartMs / 1000).toFixed(1)}s)`)
if (failed.length > 0) {
  console.error('FAILED:', failed.map((entry) => entry.label).join('; '))
  process.exitCode = 1
}
