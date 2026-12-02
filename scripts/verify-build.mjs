/**
 * Verification of the asynchronous build tool (`cocos_build`).
 *
 * Three layers, all against real data:
 *
 *   A. pure functions — the builder-log parser and the two-code verdict logic,
 *      driven by the real logs already sitting in the test project;
 *   B. the plugin — a real Cordis context, the real tool registry, and two real
 *      builds through the resident MCP daemon: one that succeeds and one that
 *      fails on an empty project so the error-line recovery is exercised;
 *   C. the cold path — `node <cli> build` invoked directly, because that is the
 *      fallback a broken daemon relies on.
 *
 * A `web-mobile` build measures 2m41s here, so this script takes minutes.
 *
 * Leak assertions are instance-scoped, not machine-wide. An earlier revision
 * asserted "no `start-mcp-server` process exists anywhere on this machine", which
 * turns red whenever *any* other DSH session is alive — it says nothing about this
 * script's own hygiene. Each check now takes a baseline snapshot first
 * (`BASELINE` / `baselinePids`) and asserts only that (a) the daemons this run
 * started are dead, and (b) no daemon is left behind for the two projects this
 * run touches. A real leak of ours still fails: `ourDaemonPids` comes from the
 * plugin's own statuses, and `leakedDaemons()` filters on those project paths.
 *
 * Run with: npm run verify:build
 */

import { execFileSync, spawn } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'

import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { ToolRuntime } from '@deepseek-ai/dsh-tools'

import * as plugin from '../lib/index.js'
import { getMcpService, hasMcpService } from '../lib/mcp.js'
import { getBuildManager, requireBuildManager } from '../lib/build/manager.js'
import { DEFAULT_MCP_PORT } from '../lib/daemon/port.js'
import { McpClient } from '../lib/daemon/client.js'
import { McpTimeoutError, McpTransportError } from '../lib/daemon/errors.js'
import { runMcpBuild } from '../lib/build/transport-mcp.js'
import { runProcess } from '../lib/env/process.js'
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
import {
  BuildExitCode,
  cliFailureLine,
  verdictFromCli,
  verdictFromMcp,
} from '../lib/build/outcome.js'
import {
  diagnose,
  findLatestLog,
  logDirectoryOf,
  parseLog,
  readLogDiagnosis,
} from '../lib/build/log.js'
import {
  directorySize,
  formatBytes,
  formatDuration,
  resolveProjectUrl,
} from '../lib/build/fs.js'
import { runCliBuild } from '../lib/build/transport-cli.js'
import { BUILD_NOTICE_SOURCE } from '../lib/build/notice-source.js'
import { configureEnvironmentDefaults, environmentDefaults } from '../lib/env/resolver.js'
import { NO_PROJECT_REASON, resolveProjectPath } from '../lib/tools/project.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = resolve(HERE, '..')
const TEST_PROJECT = process.env.COCOS_TEST_PROJECT
  ?? 'E:\\A08_AIGC\\game\\OpenCocos\\test-projects\\HelloCocos'
const STARTUP_TIMEOUT_MS = Number(process.env.COCOS_STARTUP_TIMEOUT_MS ?? 180_000)
const BUILD_TIMEOUT_MS = Number(process.env.COCOS_BUILD_TIMEOUT_MS ?? 600_000)
/** `web-mobile` measured at 2m41s; leave room for a cold daemon on top. */
const BUILD_WAIT_MS = Number(process.env.COCOS_BUILD_WAIT_MS ?? 600_000)

const checks = []
function check(label, ok, detail) {
  checks.push({ label, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail === undefined ? '' : ` — ${detail}`}`)
}

function textOf(result) {
  return result.content.map((block) => (block.type === 'text' ? block.text : `[${block.type}]`)).join('\n')
}

async function runTool(ctx, name, args, options = {}) {
  const startedAt = Date.now()
  const result = await ctx.tools.execute({
    callId: `verify-build-${Math.random().toString(36).slice(2)}`,
    name,
    arguments: args,
    ...(options.agent === undefined ? {} : { agent: options.agent }),
    signal: AbortSignal.timeout(options.timeoutMs ?? 240_000),
  })
  return {
    result,
    text: textOf(result),
    // A plain copy of the structured value: the runtime hands back a frozen
    // JsonValue, and these assertions only read it.
    value: JSON.parse(JSON.stringify(result.value ?? {})),
    isError: result.isError === true,
    elapsedMs: Date.now() - startedAt,
  }
}

/**
 * Every Cocos MCP daemon on this machine, as `{ pid, ppid, command }`.
 *
 * This is a *machine-wide* view on purpose: it is only ever compared against a
 * baseline or narrowed to one project. Asserting `length === 0` on it is the
 * false red this script used to have — any other live DSH session (the reviewer's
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

function isAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** A stand-in for the agent loop: records what the build manager pushes. */
function fakeAgent(status = 'idle') {
  const captured = []
  return {
    captured,
    status,
    followup(message) {
      captured.push({ via: 'followup', message })
    },
    inject(message) {
      captured.push({ via: 'inject', message })
    },
  }
}

// ============================================================ A. pure functions
console.log('\n--- A. builder log parsing and outcome normalisation\n')

const LOG_DIR = logDirectoryOf(TEST_PROJECT)
check('the builder log directory is where the CLI puts it', LOG_DIR === join(TEST_PROJECT, 'temp', 'builder', 'log'), LOG_DIR)

// The two historical failures are real output of a project without a scene; they
// are the exact input the error-line recovery must handle. 运行时从日志目录里找，不写死两个
// 带时间戳的文件名：日志目录一清理，脚本在读文件那一行就 ENOENT 崩掉。失败的那份取最新一份
// 诊断出 startScene 校验失败的，成功的那份取最新一份没有错误行且进度到 90 的。
function findBuildLogs(logDir) {
  const names = readdirSync(logDir).filter((name) => /^web-mobile-build-.*\.log$/.test(name)).sort().reverse()
  let failed
  let success
  for (const name of names) {
    const file = join(logDir, name)
    const diagnosis = readLogDiagnosis(file)
    if (failed === undefined && diagnosis?.errorLine?.includes('startScene("") validation failed') === true) failed = file
    if (success === undefined && diagnosis?.errorLine === undefined && (diagnosis?.progress ?? 0) >= 90) success = file
  }
  return { failed, success }
}
const foundLogs = findBuildLogs(LOG_DIR)
const FAILED_LOG = foundLogs.failed ?? ''
const SUCCESS_LOG = foundLogs.success ?? ''
check('a recorded failing log is available', existsSync(FAILED_LOG), FAILED_LOG || 'none found under ' + LOG_DIR)
check('a recorded successful log is available', existsSync(SUCCESS_LOG), SUCCESS_LOG || 'none found under ' + LOG_DIR)

const failedDiagnosis = readLogDiagnosis(FAILED_LOG)
check(
  'the failing log yields the real error line, not a summary',
  failedDiagnosis?.errorLine?.includes('startScene("") validation failed') === true,
  failedDiagnosis?.errorLine,
)
check(
  'the error line is lifted out of a log of 2 kB, not echoed whole',
  typeof failedDiagnosis?.errorLine === 'string' && failedDiagnosis.errorLine.length < 200,
  `${failedDiagnosis?.errorLine?.length ?? 0} chars`,
)
check(
  'the useless "Build failed" footer is not offered as the reason',
  (failedDiagnosis?.errorLines ?? []).every((line) => !/^❌ Build failed for /.test(line)),
  (failedDiagnosis?.errorLines ?? []).join(' | ').slice(0, 160),
)

const successDiagnosis = readLogDiagnosis(SUCCESS_LOG)
check(
  'the successful log reports no error line',
  successDiagnosis?.errorLine === undefined,
  successDiagnosis?.errorLine ?? 'none',
)
check(
  'progress is recovered from the progress bar',
  typeof successDiagnosis?.progress === 'number' && successDiagnosis.progress >= 90,
  `progress ${successDiagnosis?.progress}`,
)
check(
  'both log prefix formats parse to the same levels',
  parseLog('[2026-11-17T09:35:21.595Z] [ERROR] boom')[0]?.level === 'error'
    && parseLog('[17:35:21.595] ERROR (7504): boom')[0]?.level === 'error',
  `${parseLog('[17:35:21.595] ERROR (7504): boom')[0]?.message}`,
)

const failingEntries = parseLog(readFileSync(FAILED_LOG, 'utf8'))
const failingSummary = diagnose(failingEntries)
check(
  'diagnose keeps the parameter-validation reason above the generic failure',
  failingSummary.errorLine?.includes('startScene') === true,
  failingSummary.errorLine,
)

check('findLatestLog prefers the requested platform', (() => {
  const found = findLatestLog(TEST_PROJECT, 'web-mobile')
  return found !== undefined && found.startsWith(join(LOG_DIR, 'web-mobile-'))
})(), findLatestLog(TEST_PROJECT, 'web-mobile'))

// --- the two-code envelope. `code: 200` is the tool call, `data.code` the build.
const mcpSuccess = verdictFromMcp({
  ok: true,
  code: 200,
  data: { code: BuildExitCode.SUCCESS, dest: 'project://build/web-mobile' },
})
check(
  'a successful MCP result is accepted on the inner code',
  mcpSuccess.ok && mcpSuccess.exitCode === 0 && mcpSuccess.dest === 'project://build/web-mobile',
  `ok=${mcpSuccess.ok} code=${mcpSuccess.exitCode} dest=${mcpSuccess.dest}`,
)

const mcpCleanFailure = verdictFromMcp({
  ok: false,
  code: 500,
  data: { code: BuildExitCode.BUILD_FAILED, reason: 'Build failed!' },
  reason: 'Build failed!',
})
check(
  'a clean build failure is a build failure, not a transport error',
  !mcpCleanFailure.ok && mcpCleanFailure.exitCode === 34 && mcpCleanFailure.code === 'build.failed',
  `ok=${mcpCleanFailure.ok} exit=${mcpCleanFailure.exitCode} class=${mcpCleanFailure.code}`,
)

const mcpParamError = verdictFromMcp({ ok: false, code: 500, data: { code: BuildExitCode.PARAM_ERROR, reason: 'bad platform' } })
check(
  'exit code 32 is classified as a parameter error',
  mcpParamError.code === 'build.param-invalid' && mcpParamError.exitCode === 32,
  `${mcpParamError.code} exit=${mcpParamError.exitCode}`,
)

const mcpLegacy = verdictFromMcp({ ok: true, code: 200, data: { code: BuildExitCode.LEGACY_SUCCESS, dest: 'project://build/web-mobile' } })
check(
  'the Creator-era success code 36 counts as success',
  mcpLegacy.ok && mcpLegacy.exitCode === 36,
  `ok=${mcpLegacy.ok} exit=${mcpLegacy.exitCode}`,
)

const mcpToolError = verdictFromMcp({ ok: false, code: 500, reason: 'Tool execution failed (builder-build): boom' })
check(
  'a tool-level failure with no build result is a tool error',
  mcpToolError.code === 'build.tool-error' && mcpToolError.exitCode === undefined,
  `${mcpToolError.code} reason=${mcpToolError.reason?.slice(0, 60)}`,
)

const mcpEmpty = verdictFromMcp({ ok: true, code: 200, data: null })
check(
  'an empty payload is "no result", which is what triggers the CLI fallback',
  mcpEmpty.code === 'build.no-result',
  mcpEmpty.code,
)

// The envelope must not be mistaken for a build result: `code: 200` is not a
// builder code, and `code: 500` is not "build failed".
const envelopeOnly = verdictFromMcp({ ok: true, code: 200, value: { code: 200, data: null }, raw: { result: { code: 200, data: null } } })
check(
  'a bare transport envelope is not read as a build verdict',
  envelopeOnly.code === 'build.no-result' && envelopeOnly.exitCode === undefined,
  `${envelopeOnly.code} exit=${envelopeOnly.exitCode}`,
)

// --- the CLI verdicts
const cliSuccess = verdictFromCli({ exitCode: 0, stdout: '✓ Build completed successfully! Build Dest: project://build/web-mobile' })
check(
  'the CLI success line yields both the code and the dest',
  cliSuccess.ok && cliSuccess.exitCode === 0 && cliSuccess.dest === 'project://build/web-mobile',
  `ok=${cliSuccess.ok} dest=${cliSuccess.dest}`,
)
const cliTimeout = verdictFromCli({ exitCode: null, timedOut: true })
check('a timed-out CLI run is a timeout, not a build failure', cliTimeout.code === 'build.timeout', cliTimeout.code)
const cliAborted = verdictFromCli({ exitCode: null, aborted: true })
check('a cancelled CLI run is an abort', cliAborted.code === 'build.aborted', cliAborted.code)
const cliSpawn = verdictFromCli({ exitCode: null, spawnError: 'ENOENT node' })
check('a spawn failure is reported as such', cliSpawn.code === 'build.spawn-failed', cliSpawn.code)
check(
  'a thrown CLI error is recovered from stderr',
  cliFailureLine({ stderr: 'Failed to build project: Error: Unsupported platform foo' })
    === 'Error: Unsupported platform foo',
  cliFailureLine({ stderr: 'Failed to build project: Error: Unsupported platform foo' }),
)

// --- path and formatting helpers
check(
  'project:// addresses resolve to the real output directory',
  resolveProjectUrl(TEST_PROJECT, 'project://build/web-mobile') === join(TEST_PROJECT, 'build', 'web-mobile'),
  resolveProjectUrl(TEST_PROJECT, 'project://build/web-mobile'),
)
check('an absolute dest passes through', resolveProjectUrl(TEST_PROJECT, 'C:/tmp/out') === 'C:/tmp/out')
check('a foreign protocol is rejected', resolveProjectUrl(TEST_PROJECT, 'db://assets/x') === undefined)
check('byte sizes read like a human wrote them', formatBytes(45 * 1024 * 1024) === '45.0 MB', formatBytes(45 * 1024 * 1024))
check('durations read like a human wrote them', formatDuration(161_000) === '2m41s', formatDuration(161_000))

// ================================================== B. the tool against a project
console.log('\n--- B. cocos_build against a real project\n')

/**
 * An empty project: the test project's settings but no assets at all. This is
 * the "one sentence to a project, then build" case, which fails on startScene
 * validation — exactly the path that has to recover the real error line.
 *
 * The manifest gets its own uuid: two projects sharing one uuid would share the
 * engine's asset-db cache directory and cross-contaminate the two builds.
 */
const EMPTY_PROJECT = join(PLUGIN_ROOT, '.dsh-verify', 'empty-project')
rmSync(EMPTY_PROJECT, { recursive: true, force: true })
mkdirSync(join(EMPTY_PROJECT, 'assets'), { recursive: true })
cpSync(join(TEST_PROJECT, 'settings'), join(EMPTY_PROJECT, 'settings'), { recursive: true })
const emptyManifest = JSON.parse(readFileSync(join(TEST_PROJECT, 'package.json'), 'utf8'))
emptyManifest.name = 'EmptyProject'
emptyManifest.uuid = '1c0f8f5a-0000-4b1e-9a3d-000000000001'
writeFileSync(join(EMPTY_PROJECT, 'package.json'), `${JSON.stringify(emptyManifest, null, 4)}\n`)
check(
  'the empty-project fixture is a project without a scene',
  existsSync(join(EMPTY_PROJECT, 'package.json')) && readdirSync(join(EMPTY_PROJECT, 'assets')).length === 0,
  EMPTY_PROJECT,
)

/**
 * Baseline snapshot, taken before this script spawns anything.
 *
 * The old assertion here was `mcpServerProcesses().length === 0` — machine-wide.
 * That goes red whenever *any* other DSH session is running (the reviewer's own
 * session included) and has nothing to do with this script's hygiene. The guard
 * that actually matters is instance-scoped: every daemon this run spawns must be
 * gone afterwards, and no daemon may be left behind for the two projects this run
 * touches. `baselinePids` is what separates "ours" from "somebody else's".
 */
const BASELINE = cocosDaemons()
const baselinePids = new Set(BASELINE.map((row) => row.pid))
const ourProjects = [TEST_PROJECT, EMPTY_PROJECT]

/** Daemons for our projects that did not exist before this run started. */
function leakedDaemons() {
  const rows = cocosDaemons().filter((row) => !baselinePids.has(row.pid))
  return ourProjects.flatMap((project) => daemonsForProject(project, rows))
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
 * still fail — then proves it goes quiet once that process is gone. Without this,
 * a typo in `normPath` could quietly make every leak check unfalsifiable.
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

const ctx = new Context()
await ctx.plugin(SystemPrompt)
await ctx.plugin(ToolRuntime)
const fiber = await ctx.plugin(plugin, {
  enabled: true,
  projectPath: TEST_PROJECT,
  port: DEFAULT_MCP_PORT,
  startupTimeoutMs: STARTUP_TIMEOUT_MS,
})

check('cocos_build is registered', ctx.tools.get('cocos_build') !== undefined)
check('cocos_build is visible to the model', ctx.tools.schemas().some((schema) => schema.name === 'cocos_build'))
const buildSchema = ctx.tools.schemas().find((schema) => schema.name === 'cocos_build')
check(
  'the schema advertises the start/status/cancel actions',
  JSON.stringify(buildSchema).includes('cancel') && JSON.stringify(buildSchema).includes('start'),
  JSON.stringify(buildSchema?.parameters?.properties?.action ?? {}).slice(0, 160),
)
check('the build manager is installed with the plugin', getBuildManager() !== undefined)

// --- an MCP call that runs out of its budget is a timeout, not "no MCP path" ----
//
// 超时以前以 transport 错误冒出来，而 transport 错误正是回退 CLI 的信号：daemon 多半还在
// 跑这次构建，又一个 CLI 构建对着同一个项目起来了。现在超时是单独的错误类型，构建按
// `build.timeout` 定案，不碰 CLI。这里不起真 daemon：客户端对着一个不应答的套接字，
// 服务层用替身。
const silentServer = createServer(() => {})
await new Promise((listening) => silentServer.listen(0, '127.0.0.1', listening))
const silentPort = silentServer.address().port
let clientTimeout
try {
  await new McpClient(`http://127.0.0.1:${silentPort}/mcp`).callTool('builder-build', {}, { timeoutMs: 300 })
} catch (error) {
  clientTimeout = error
}
await new Promise((closed) => {
  silentServer.closeAllConnections?.()
  silentServer.close(() => closed())
})
check(
  'a call that runs out of its time budget throws McpTimeoutError',
  clientTimeout instanceof McpTimeoutError && clientTimeout instanceof McpTransportError && clientTimeout.code === 'mcp.timeout',
  `${clientTimeout?.constructor?.name} code=${clientTimeout?.code} ${String(clientTimeout?.message).slice(0, 90)}`,
)
const stubbedService = getMcpService()
const realMcpCall = stubbedService.mcpCall
const timeoutInput = {
  projectPath: TEST_PROJECT,
  platform: 'web-mobile',
  options: {},
  logDest: join(LOG_DIR, 'web-mobile-timeout-probe.log'),
  timeoutMs: 300,
}
try {
  stubbedService.mcpCall = async () => {
    throw new McpTimeoutError('MCP request "tools/call" did not answer within 300ms', { url: 'stub' })
  }
  const timedOut = await runMcpBuild(timeoutInput)
  check(
    'a timed-out MCP build is a verdict, not an unavailable path',
    timedOut.available === true && timedOut.verdict?.ok === false && timedOut.verdict?.code === 'build.timeout',
    `available=${timedOut.available} code=${timedOut.verdict?.code} unavailable=${timedOut.unavailableReason ?? '-'}`,
  )
  const settledTimeout = await new Promise((resolveFinish) => {
    const off = getBuildManager().on('finish', (task) => { off(); resolveFinish(task) })
    getBuildManager().start({ projectPath: TEST_PROJECT, platform: 'web-mobile', options: {}, timeoutMs: 300 })
  })
  check(
    'a timed-out MCP build settles as build.timeout without falling back to the CLI',
    settledTimeout.phase === 'failed'
      && settledTimeout.failureCode === 'build.timeout'
      && settledTimeout.transport === 'mcp'
      && settledTimeout.notes.every((note) => !note.includes('falling back to the CLI')),
    `phase=${settledTimeout.phase} code=${settledTimeout.failureCode} transport=${settledTimeout.transport} notes=${JSON.stringify(settledTimeout.notes)}`,
  )
  stubbedService.mcpCall = async () => {
    throw new McpTransportError('MCP request to http://127.0.0.1:1/mcp failed: connect ECONNREFUSED 127.0.0.1:1')
  }
  const unreachable = await runMcpBuild(timeoutInput)
  check(
    'a daemon that cannot be reached still hands the build to the CLI',
    unreachable.available === false && /ECONNREFUSED/.test(unreachable.unavailableReason ?? ''),
    String(unreachable.unavailableReason),
  )
} finally {
  stubbedService.mcpCall = realMcpCall
}

// --- a timed-out child takes its descendants with it ------------------------
// `cocos build` 会再拉一个 scene worker。超时或取消时只杀直接子进程，那个孙进程会留下来占着
// 项目的 temp/，下一次构建就是 EPERM。这里用一个会再拉孙进程的脚本验证整棵树都被收走。
{
  const treeDir = mkdtempSync(join(tmpdir(), 'dsh-cocos-workbench-tree-'))
  try {
    const pidFile = join(treeDir, 'grandchild.pid')
    const grandchild = join(treeDir, 'grandchild.js')
    writeFileSync(grandchild, 'process.stdout.write(String(process.pid)); setInterval(() => {}, 1000)')
    const parent = join(treeDir, 'parent.js')
    writeFileSync(parent, 'const { spawn } = require(\'node:child_process\'); const fs = require(\'node:fs\'); '
      + `const g = spawn(process.execPath, [${JSON.stringify(grandchild)}], { stdio: ['ignore', 'pipe', 'inherit'] }); `
      + `g.stdout.on('data', (c) => fs.writeFileSync(${JSON.stringify(pidFile)}, String(c))); setInterval(() => {}, 1000)`)
    const killed = await runProcess(process.execPath, [parent], { timeoutMs: 2_000 })
    await new Promise((wait) => setTimeout(wait, 700))
    let grandchildPid = 0
    try {
      grandchildPid = Number(readFileSync(pidFile, 'utf8'))
    } catch {
      // the grandchild never announced itself
    }
    const alive = grandchildPid > 0 && isAlive(grandchildPid)
    if (alive) {
      // 失败时自己收拾残局，不给后面的构建留一个占着东西的进程。
      try { execFileSync('taskkill', ['/PID', String(grandchildPid), '/T', '/F'], { stdio: 'ignore' }) } catch { /* best effort */ }
    }
    check(
      'a timed-out child is killed together with its descendants',
      killed.timedOut === true && grandchildPid > 0 && !alive,
      `timedOut=${killed.timedOut} exit=${killed.exitCode} grandchild ${grandchildPid || '?'} alive=${String(alive)}`,
    )
  } finally {
    rmSync(treeDir, { recursive: true, force: true })
  }
}

// The schema is the only contract the model can see, so the `ok` / `succeeded`
// descriptions must spell out that a failed build is a failed outcome.
const outputSchema = ctx.tools.get('cocos_build')?.output?.schema ?? {}
const okDescription = outputSchema?.properties?.ok?.description ?? ''
const succeededDescription = outputSchema?.properties?.succeeded?.description ?? ''
check(
  'the output schema says `ok` is false for a failed build too',
  okDescription.includes('failed') && okDescription.includes('rejected'),
  okDescription,
)
check(
  'the output schema points at `succeeded` for an unambiguous success test',
  succeededDescription.includes('exit code 0') && succeededDescription.includes('`ok`'),
  succeededDescription,
)
check(
  'the output schema declares `succeeded` as an optional boolean',
  outputSchema?.properties?.succeeded?.type === 'boolean' && outputSchema?.properties?.succeeded?.required !== true,
  JSON.stringify(outputSchema?.properties?.succeeded ?? {}),
)

// --- which project does this call act on? the fallback chain, level by level
//
// The real bug behind these checks: `cocos_create` called setDefaultProjectPath()
// and announced "now the session default", then `cocos_build` without a `project`
// argument answered "No Cocos project is selected" — because the build and preview
// tools only consulted the environment resolver and never asked the MCP service.
// The chain is now one function (tools/project.ts), so it is pinned here instead
// of inside each tool.
const savedDefaults = environmentDefaults()
const GHOST_PROJECT = join(PLUGIN_ROOT, '.dsh-verify', 'no-such-session-default')
try {
  check(
    'the no-project reason tells the model how to recover',
    NO_PROJECT_REASON.includes('cocos_create') && NO_PROJECT_REASON.includes('projectPath'),
    NO_PROJECT_REASON,
  )
  // Level 1: the argument of this call beats every default.
  check(
    'an explicit `project` argument wins over the session default',
    resolveProjectPath(TEST_PROJECT) === TEST_PROJECT,
    resolveProjectPath(TEST_PROJECT),
  )

  // Strip the config default so the MCP service is the only possible source —
  // exactly the state `cocos_create` leaves behind, since it only ever calls
  // setDefaultProjectPath() and never touches the environment resolver.
  configureEnvironmentDefaults({})
  // The service was seeded from `config.projectPath`, so it has to be cleared too
  // before "neither source names a project" is a true statement.
  getMcpService().setDefaultProjectPath(undefined)
  check(
    'the config default is gone, so only the MCP service can answer',
    environmentDefaults().projectPath === undefined,
    JSON.stringify(environmentDefaults()),
  )
  check(
    'nothing resolves while neither source names a project',
    resolveProjectPath(undefined) === undefined,
    String(resolveProjectPath(undefined)),
  )
  getMcpService().setDefaultProjectPath(GHOST_PROJECT)
  check(
    'the MCP session default is used when the call omits `project`',
    resolveProjectPath(undefined) === GHOST_PROJECT,
    resolveProjectPath(undefined),
  )

  // And the tool must reach the same conclusion. The ghost path does not exist, so
  // a resolved project produces "Project directory does not exist" — a message
  // that can only be built *after* the fallback found a path. Getting the
  // no-project rejection instead is precisely the old bug.
  const ghostBuild = await runTool(ctx, 'cocos_build', { action: 'start', platform: 'web-mobile' })
  check(
    'cocos_build falls back to the session default instead of rejecting the call',
    ghostBuild.isError === false
      && ghostBuild.text.includes('does not exist')
      && !ghostBuild.text.includes('No Cocos project is selected'),
    ghostBuild.text.split('\\n')[0],
  )
  const ghostPreview = await runTool(ctx, 'cocos_preview', { action: 'start', platform: 'web-mobile' })
  check(
    'cocos_preview falls back to the session default too',
    ghostPreview.isError === false
      && ghostPreview.text.includes('does not exist')
      && !ghostPreview.text.includes('No Cocos project is selected'),
    ghostPreview.text.split('\\n')[0],
  )
} finally {
  configureEnvironmentDefaults(savedDefaults)
  getMcpService().setDefaultProjectPath(TEST_PROJECT)
}

// --- rejections happen without touching the toolchain
const badProject = await runTool(ctx, 'cocos_build', { action: 'start', project: join(PLUGIN_ROOT, 'no-such-project') })
check(
  'a missing project directory is rejected immediately',
  badProject.isError === false && badProject.text.includes('does not exist'),
  badProject.text.split('\n')[0],
)
const unknownTask = await runTool(ctx, 'cocos_build', { action: 'status', taskId: 'build-nope' })
check(
  'an unknown task id is rejected with a hint',
  unknownTask.text.includes('No build task with id') && unknownTask.text.includes('without a taskId'),
  unknownTask.text.split('\n')[0],
)
const cancelWithoutId = await runTool(ctx, 'cocos_build', { action: 'cancel' })
check(
  'cancel without a task id explains what is missing',
  cancelWithoutId.text.includes('requires `taskId`'),
  cancelWithoutId.text.split('\n')[0],
)
const emptyPlatform = await runTool(ctx, 'cocos_build', { action: 'start', platform: '   ' })
check('an empty platform is rejected', emptyPlatform.text.includes('must not be empty'), emptyPlatform.text.split('\n')[0])
const badOptions = await runTool(ctx, 'cocos_build', { action: 'start', options: '[1,2,3]' })
check(
  'a non-object options value is rejected before any work starts',
  badOptions.text.includes('`options` must be a JSON object'),
  badOptions.text.split('\n')[0],
)
const tinyTimeout = await runTool(ctx, 'cocos_build', { action: 'start', timeoutMs: 500 })
check('an absurdly small timeout is rejected', tinyTimeout.text.includes('at least 10000'), tinyTimeout.text.split('\n')[0])

// --- the real build
const agent = fakeAgent('idle')
const started = await runTool(ctx, 'cocos_build', { action: 'start', platform: 'web-mobile', timeoutMs: BUILD_TIMEOUT_MS }, { agent })
const startView = JSON.parse(JSON.stringify(started.result.value ?? {}))
check('start returns without waiting for the build', started.elapsedMs < 5_000, `${started.elapsedMs}ms`)
check(
  'start answers {taskId, status:"running"}',
  typeof startView.taskId === 'string' && startView.status === 'running',
  `taskId=${startView.taskId} status=${startView.status}`,
)
check(
  'start names the transport it will use',
  startView.transport === 'mcp' || startView.transport === 'cli',
  startView.transport,
)
check(
  'start tells the model the result will be pushed',
  started.text.includes('running') && started.text.includes('pushed into this conversation'),
  started.text.split('\n').slice(0, 2).join(' | '),
)

const taskId = startView.taskId
const busy = await runTool(ctx, 'cocos_build', { action: 'start', platform: 'web-mobile' })
check(
  'a second build for the same project is refused while one runs',
  busy.text.includes('already running') && busy.text.includes(taskId),
  busy.text.split('\n')[0],
)

const runningList = await runTool(ctx, 'cocos_build', { action: 'status' })
check(
  'status lists the running task',
  runningList.text.includes(taskId) && runningList.text.includes('running'),
  runningList.text.split('\n')[0],
)

const buildStartedAt = Date.now()
let settled
while (Date.now() - buildStartedAt < BUILD_WAIT_MS) {
  const manager = getBuildManager()
  const task = manager?.get(taskId)
  if (task !== undefined && task.phase !== 'running') {
    settled = task
    break
  }
  await new Promise((wait) => setTimeout(wait, 2_000))
}
const buildElapsedMs = Date.now() - buildStartedAt
console.log(`\n--- build ${taskId}: ${(buildElapsedMs / 1000).toFixed(1)}s, phase ${settled?.phase ?? 'still running'}\n`)

check('the build settled inside the budget', settled !== undefined, `${(buildElapsedMs / 1000).toFixed(1)}s`)
check('the build succeeded', settled?.phase === 'success', settled?.phase ?? 'unknown')
check('the builder reported exit code 0', settled?.exitCode === 0, `exitCode ${settled?.exitCode}`)
check('the dest is the project-protocol address', settled?.dest === 'project://build/web-mobile', settled?.dest)
check(
  'the dest resolves to a real directory on disk',
  settled?.outputDir !== undefined && existsSync(settled.outputDir),
  settled?.outputDir,
)
check(
  'the output size is measured, not assumed',
  typeof settled?.sizeBytes === 'number' && settled.sizeBytes > 1_000_000,
  `${settled?.sizeBytes} bytes (${formatBytes(settled?.sizeBytes ?? 0)})`,
)
check(
  'the measured size matches a direct walk of the directory',
  settled?.outputDir !== undefined && directorySize(settled.outputDir).bytes === settled.sizeBytes,
  `${directorySize(settled.outputDir ?? '').bytes} vs ${settled?.sizeBytes}`,
)
// Lower bound was 30s when builds took 34s early on; this machine's cached
// incremental build now settles in ~18s. Keep a floor to reject a fake instant
// build, but below the observed real duration.
check(
  'the duration is plausible for a real build',
  typeof settled?.durationMs === 'number' && settled.durationMs > 10_000,
  formatDuration(settled?.durationMs ?? 0),
)
check(
  'the transport used was the resident MCP daemon',
  settled?.transport === 'mcp',
  settled?.transport,
)
check(
  'the requested log path was honoured by the builder',
  settled?.logPath !== undefined && existsSync(settled.logPath),
  settled?.logPath,
)
check(
  'the log lives under temp/builder/log',
  settled?.logPath !== undefined && settled.logPath.startsWith(LOG_DIR),
  settled?.logPath,
)

// --- the asynchronous notice
check('the completion notice was pushed, not polled', agent.captured.length === 1, `${agent.captured.length} message(s)`)
const notice = agent.captured[0]
check(
  'an idle agent is woken with followup()',
  notice?.via === 'followup',
  notice?.via ?? 'none',
)
const noticeText = notice?.message?.content?.[0]?.text ?? ''
check(
  'the notice says the build succeeded',
  noticeText.includes('build succeeded'),
  noticeText.split('\n')[0],
)
check(
  'the notice carries dest, size and duration',
  noticeText.includes('dest: project://build/web-mobile')
    && noticeText.includes('size:')
    && noticeText.includes('duration:'),
  noticeText.split('\n').slice(1, 5).join(' | '),
)
// Session format v4 requires a producer-owned source kind: `kind === 'plugin'`
// is refused at admission, so the notice must carry the plugin's own kind and
// no private `plugin` field. Comparing against the exported constant keeps this
// assertion from drifting away from what `BuildManager` actually stamps.
const noticeSource = notice?.message?.source
check(
  'the notice is attributed to the plugin',
  noticeSource?.kind === BUILD_NOTICE_SOURCE.kind
    && noticeSource.kind === 'plugin:dsh-cocos-workbench'
    && noticeSource.plugin === undefined,
  JSON.stringify(noticeSource),
)
check(
  'the notice stays short instead of dumping the log',
  noticeText.split('\n').length <= 8,
  `${noticeText.split('\n').length} lines`,
)

// --- status after the fact
const settledStatus = await runTool(ctx, 'cocos_build', { action: 'status', taskId })
check(
  'status reports the settled task with its output',
  settledStatus.text.includes('succeeded') && settledStatus.text.includes('build/web-mobile'),
  settledStatus.text.split('\n').slice(0, 3).join(' | '),
)
check(
  'a succeeded build reports ok:true and succeeded:true',
  settledStatus.value.ok === true && settledStatus.value.succeeded === true,
  `ok=${settledStatus.value.ok} succeeded=${settledStatus.value.succeeded} status=${settledStatus.value.status}`,
)
const listAfter = await runTool(ctx, 'cocos_build', { action: 'status' })
check(
  'status without an id reports no running build',
  listAfter.text.includes('No build is running'),
  listAfter.text.split('\n')[0],
)

// --- the failing build: an empty project must report the real reason
const failingAgent = fakeAgent('idle')
const failingStart = await runTool(
  ctx,
  'cocos_build',
  { action: 'start', project: EMPTY_PROJECT, platform: 'web-mobile', timeoutMs: BUILD_TIMEOUT_MS },
  { agent: failingAgent },
)
const failingView = JSON.parse(JSON.stringify(failingStart.result.value ?? {}))
check(
  'the empty-project build also returns a task handle immediately',
  typeof failingView.taskId === 'string' && failingView.status === 'running',
  `taskId=${failingView.taskId} ${failingStart.elapsedMs}ms`,
)

const failingStartedAt = Date.now()
let failing
while (Date.now() - failingStartedAt < 300_000) {
  const task = getBuildManager()?.get(failingView.taskId)
  if (task !== undefined && task.phase !== 'running') {
    failing = task
    break
  }
  await new Promise((wait) => setTimeout(wait, 1_000))
}
console.log(`\n--- failing build ${failingView.taskId}: ${((Date.now() - failingStartedAt) / 1000).toFixed(1)}s, phase ${failing?.phase ?? 'still running'}\n`)

check('the empty-project build settled', failing !== undefined, failing?.phase ?? 'still running')
check('the empty-project build failed', failing?.phase === 'failed', failing?.phase ?? 'unknown')
check(
  'the failure carries the builder exit code 34',
  failing?.exitCode === BuildExitCode.BUILD_FAILED,
  `exitCode ${failing?.exitCode}`,
)
check(
  'the failure names the real cause (startScene validation)',
  failing?.errorLine?.includes('startScene("") validation failed') === true,
  failing?.errorLine,
)
check(
  'the failure points at the builder log',
  failing?.logPath !== undefined && failing.logPath.startsWith(join(EMPTY_PROJECT, 'temp', 'builder', 'log')),
  failing?.logPath,
)
check(
  'the failure does not retry on the CLI after a real build failure',
  (failing?.notes ?? []).every((note) => !note.includes('falling back to the CLI')),
  (failing?.notes ?? []).join(' | ') || 'no notes',
)
check(
  'the failure notice carries the error line and the log path',
  (() => {
    const text = failingAgent.captured[0]?.message?.content?.[0]?.text ?? ''
    return text.includes('build failed') && text.includes('startScene') && text.includes('log:')
  })(),
  (failingAgent.captured[0]?.message?.content?.[0]?.text ?? '').split('\n').slice(0, 4).join(' | '),
)

// The regression this repair exists for: a failed build must not report `ok`.
const failedStatus = await runTool(ctx, 'cocos_build', { action: 'status', taskId: failingView.taskId })
check(
  'a failed build reports ok:false and succeeded:false',
  failedStatus.value.ok === false && failedStatus.value.succeeded === false,
  `ok=${failedStatus.value.ok} succeeded=${failedStatus.value.succeeded} status=${failedStatus.value.status}`,
)
const failedList = await runTool(ctx, 'cocos_build', { action: 'status' })
check(
  'a listing whose latest task failed also reports ok:false',
  failedList.value.ok === false,
  `ok=${failedList.value.ok} status=${failedList.value.status} tasks=${(failedList.value.tasks ?? []).length}`,
)

// ------------------------------------------------------- stop the daemons first
// Two projects were built, so two daemons may be up: stop every one of them, not
// just the session default, or the cold-path test would silently reuse a daemon.
// The pids are recorded first: they are the only pids this script can be held
// responsible for.
const ourDaemonPids = (hasMcpService() ? getMcpService().statuses() : [])
  .map((status) => status.pid)
  .filter((pid) => typeof pid === 'number')
for (const status of hasMcpService() ? getMcpService().statuses() : []) {
  await getMcpService().stop(status.projectPath)
}
await new Promise((wait) => setTimeout(wait, 1_500))
check(
  'every daemon this script started is gone before the cold-path test',
  ourDaemonPids.length > 0 && ourDaemonPids.every((pid) => !isAlive(pid)),
  `stopped pids=${JSON.stringify(ourDaemonPids)} stillAlive=${JSON.stringify(ourDaemonPids.filter((pid) => isAlive(pid)))}`,
)
check(
  'no daemon for our projects leaked into the cold-path test',
  leakedDaemons().length === 0,
  describe(leakedDaemons()),
)

// =============================================================== C. the cold path
console.log('\n--- C. the cold CLI fallback\n')

const cliLogDest = join(EMPTY_PROJECT, 'temp', 'builder', 'log', 'web-mobile-build-cli-verify.log')
rmSync(cliLogDest, { force: true })
const cliStartedAt = Date.now()
const cliOutcome = await runCliBuild({
  projectPath: EMPTY_PROJECT,
  platform: 'web-mobile',
  options: {},
  logDest: cliLogDest,
  timeoutMs: BUILD_TIMEOUT_MS,
})
const cliElapsedMs = Date.now() - cliStartedAt
console.log(`\n--- cold CLI build: ${(cliElapsedMs / 1000).toFixed(1)}s, exit ${cliOutcome.run.exitCode}\n`)

check('the cold path resolved the Node 24 runtime and the CLI', cliOutcome.nodePath !== undefined && cliOutcome.cliPath !== undefined, `${cliOutcome.nodePath} + ${cliOutcome.cliPath}`)
check(
  'the cold path reports the builder exit code 34',
  cliOutcome.verdict.exitCode === BuildExitCode.BUILD_FAILED,
  `exitCode ${cliOutcome.verdict.exitCode}`,
)
check(
  'the cold path wrote the log where we asked',
  existsSync(cliLogDest) && statSync(cliLogDest).size > 0,
  existsSync(cliLogDest) ? `${statSync(cliLogDest).size} bytes` : 'missing',
)
const cliDiagnosis = readLogDiagnosis(cliLogDest)
check(
  'the cold path log yields the same real cause',
  cliDiagnosis?.errorLine?.includes('startScene("") validation failed') === true,
  cliDiagnosis?.errorLine,
)

// ============================================================== D. unload cleanup
console.log('\n--- D. unload cleanup\n')

await fiber.dispose()
check('dispose unregisters cocos_build', ctx.tools.get('cocos_build') === undefined)
check('dispose removes the build manager', getBuildManager() === undefined)
check('dispose removes the MCP service', hasMcpService() === false)
await new Promise((wait) => setTimeout(wait, 1_500))
check(
  'no MCP server process this script started survives the unload',
  ourDaemonPids.every((pid) => !isAlive(pid)),
  `pids=${JSON.stringify(ourDaemonPids)} stillAlive=${JSON.stringify(ourDaemonPids.filter((pid) => isAlive(pid)))}`,
)
check(
  'no daemon for our projects survives the unload',
  leakedDaemons().length === 0,
  describe(leakedDaemons()),
)
check(
  'the tool refuses to start work once the plugin is unloaded',
  (() => {
    try {
      requireBuildManager()
      return false
    } catch (error) {
      return error?.code === 'build.unavailable'
    }
  })(),
  'requireBuildManager throws build.unavailable',
)

const failed = checks.filter((entry) => !entry.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`)
if (failed.length > 0) {
  console.error('FAILED:', failed.map((entry) => entry.label).join('; '))
  process.exitCode = 1
}
