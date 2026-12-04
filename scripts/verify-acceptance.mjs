/**
 * End-to-end acceptance test for dsh-cocos-workbench — design doc §10, all seven criteria.
 *
 * This is deliberately not a unit test: every criterion is exercised through the
 * model-facing tool registry against a brand-new project under `test-projects/`,
 * and the browser criterion is checked by driving headless Edge over CDP. A Cocos
 * 3D scene renders a black canvas, so HTTP 200 proves nothing about rendering —
 * the probe asks the running engine for `cc.director.getScene()`.
 *
 *   §10.1 `cocos_doctor` returns structured state and names what is missing
 *         (a missing project, then a *measured* wrong-ABI Node forced in through
 *         `nodePath` against an existing project, so only the ABI can fail).
 *   §10.2 "build a 3D empty project called X" → a real, buildable `.scene`.
 *   §10.3 "build web-mobile" → `build/web-mobile/index.html`, and the reported
 *         `sizeBytes`/`durationMs` match the disk and the wall clock.
 *   §10.4 the `cocos_preview` URL really renders.
 *   §10.5 "add a cube" → the node lands in the `.scene` file, survives a
 *         rebuild, and is visible to the runtime in the rebuilt preview.
 *   §10.6 a wrong `platform` returns a builder exit code and an error summary,
 *         not a success.
 *   §10.7 after DSH exits, no Cocos process and no preview port survive.
 *
 * §10.7 is scoped to *this run*, not to the machine. A baseline snapshot of every
 * `start-mcp-server` process is taken before the first tool call, and every leak
 * assertion only judges processes that (a) were not in that baseline and (b) point
 * at this run's project. An earlier revision asserted "no Cocos process anywhere",
 * which turns red whenever any other DSH session is alive — it measured the
 * machine, not this plugin — and then killed those foreign daemons, which is
 * worse. A self-check proves the narrowed detector still fires on a real leak of
 * ours, so the guard did not get weaker, only narrower.
 *
 * Run with: npm run verify:acceptance
 * Artifacts: .qa-artifacts/acceptance/ (report.json, screenshots)
 *
 * 退出码：0 全部准则通过；1 有准则没通过（断言失败，或者中途抛异常没跑完，都算）；
 * 2 前提不满足；3 一条检查都没执行。做不了的断言记成 SKIP，单独计数，不算通过。
 */

import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { ToolRuntime } from '@deepseek-ai/dsh-tools'

import * as plugin from '../lib/index.js'
import { ENGINE_ROOT as ENGINE_ROOT_FROM_INSTALL } from './shared/install.mjs'
import { runProcess } from '../lib/env/process.js'
import { findBrowser, killTree, launchBrowser } from './shared/browser.mjs'
import { Cdp } from './shared/cdp.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = resolve(HERE, '..')
// Overridable: the literals are the author's dev machine layout. Point the env
// vars at your own checkouts — see README「验证」for the expected layout.
const ENGINE_ROOT = ENGINE_ROOT_FROM_INSTALL
const TEST_PROJECTS = process.env.COCOS_TEST_PROJECTS ?? 'E:/A08_AIGC/game/OpenCocos/test-projects'
/** Forward slashes on purpose: this is what a model writes in a tool call. */
const PROJECT = process.env.ACCEPTANCE_PROJECT ?? `${TEST_PROJECTS}/Acceptance3D`
const SCENE_NAME = 'AcceptanceScene'
/**
 * An existing, healthy project used by §10.1 as the *control* for the ABI check.
 *
 * §10.1's own project (`PROJECT`) deliberately does not exist yet, so running the
 * doctor against it mixes "the ABI is wrong" with "the path is missing" and the
 * two cannot be told apart. Forcing a bad node against a project that really is
 * there isolates the ABI clash: `errors` must name NODE_MODULE_VERSION and must
 * not contain a single path complaint.
 */
const CONTROL_PROJECT = `${TEST_PROJECTS}/HelloCocos`
const PLATFORM = 'web-mobile'
const ARTIFACTS = join(PLUGIN_ROOT, '.qa-artifacts', 'acceptance')
const BUILD_TIMEOUT_MS = 900_000
/**
 * The module ABI the DSH-bundled Node 24 reports, and therefore the only one
 * that can load Cocos native modules. §10.1 asserts against this number rather
 * than against the host's, so the check means the same thing on every machine.
 *
 * It is the design contract, not a machine detail: the plugin exists because
 * Cocos native modules need ABI 137. If DSH ever ships a runtime with a different
 * ABI, `findNodeWithOtherAbi` may hand back the bundled binary itself and
 * "1b: nodeAbiMatch is false" turns red — loud, which is the point. The doctor's
 * own `nodeExpectedAbi` is read from the binary, so nothing else goes stale.
 */
const EXPECTED_ABI = '137'

mkdirSync(ARTIFACTS, { recursive: true })

/** Criterion verdicts, in §10 order. */
const criteria = new Map()
const checks = []
/** 没能做出的断言：既不算通过也不算失败，单独计数，免得机器上缺一个前提就读成一片绿。 */
const skips = []

function check(label, ok, detail) {
  checks.push({ label, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail === undefined ? '' : ` — ${detail}`}`)
  return ok
}

function skip(label, reason) {
  skips.push({ label, reason })
  console.log(`SKIP  ${label} — ${reason}`)
}

/** The criterion whose section is executing, so a throw can be attributed. */
let active

function criterion(id, title) {
  criteria.set(id, { id, title, passed: true, evidence: [], failures: [], assertions: 0 })
  const row = criteria.get(id)
  const handle = {
    evidence(note) {
      row.evidence.push(note)
      console.log(`  · [${id}] ${note}`)
    },
    ok(label, ok, detail) {
      row.assertions += 1
      check(`§10.${id} ${label}`, ok, detail)
      if (!ok) row.passed = false, row.failures.push(`${label}${detail === undefined ? '' : ` — ${detail}`}`)
      return ok
    },
    /** 机器上缺一个前提，这条断言做不了：不算通过，单独计数。 */
    skipped(label, reason) {
      skip(`§10.${id} ${label}`, reason)
    },
    /**
     * 把异常记成准则失败，报告不至于丢。同时登记成一条失败的检查：退出码和 report.json 的
     * failures 都从 checks 来，只记在准则上就会出现"摘要 FAIL、退出码 0"。
     */
    broke(error) {
      row.passed = false
      row.assertions += 1
      row.failures.push(`threw before finishing: ${error?.stack ?? error}`)
      check(`§10.${id} finished without throwing`, false, `threw before finishing: ${error?.message ?? error}`)
    },
  }
  active = handle
  return handle
}

/**
 * Run one criterion section, attributing any throw to that criterion.
 *
 * The seven criteria are independent: a failure in one must not stop the rest
 * from producing evidence, so each section is guarded separately.
 */
async function guard(handle, body) {
  active = handle
  try {
    await body()
  } catch (error) {
    handle.broke(error)
  }
}

// ── helpers ──────────────────────────────────────────────────────────────────

/** Load the plugin into a fresh Cordis context. */
async function loadPlugin(config = {}) {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  const fiber = await ctx.plugin(plugin, { enabled: true, enginePath: ENGINE_ROOT, ...config })
  return { ctx, fiber }
}

/** Call one tool the way the agent loop would. */
async function runTool(ctx, name, args, timeoutMs = 600_000) {
  const startedAt = Date.now()
  const result = await ctx.tools.execute({
    callId: `acceptance-${Math.random().toString(36).slice(2, 8)}`,
    name,
    arguments: args,
    signal: AbortSignal.timeout(timeoutMs),
  })
  const text = result.content.map((block) => (block.type === 'text' ? block.text : `[${block.type}]`)).join('\n')
  return {
    text,
    isError: result.isError === true,
    value: JSON.parse(JSON.stringify(result.value ?? {})),
    elapsedMs: Date.now() - startedAt,
  }
}

/** Sum of every regular file below `root`, in bytes — the build's own metric. */
function directorySize(root) {
  let total = 0
  const stack = [root]
  while (stack.length > 0) {
    const current = stack.pop()
    let entries
    try {
      entries = readdirSync(current, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const path = join(current, entry.name)
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) stack.push(path)
      else if (entry.isFile()) total += statSync(path).size
    }
  }
  return total
}

/** Wait for a build task to settle, polling through the tool surface. */
async function waitForBuild(ctx, taskId, budgetMs) {
  const startedAt = Date.now()
  let last
  while (Date.now() - startedAt < budgetMs) {
    await new Promise((done) => setTimeout(done, 3_000))
    last = await runTool(ctx, 'cocos_build', taskId === undefined ? { action: 'status' } : { action: 'status', taskId }, 60_000)
    const status = last.value?.status
    if (status !== 'running' && status !== 'idle') return { settled: last, waitedMs: Date.now() - startedAt }
  }
  return { settled: last, waitedMs: Date.now() - startedAt, timedOut: true }
}

/** `true` when nothing is listening on the port. */
function isPortFree(port) {
  return new Promise((done) => {
    const probe = createServer()
    probe.unref()
    probe.once('error', () => done(false))
    probe.listen(port, '127.0.0.1', () => probe.close(() => done(true)))
  })
}

/** Every `node` executable on PATH, deduplicated, in discovery order.
 *
 * `scripts/verify-create.mjs` carries the same two helpers: each verification
 * script is meant to run on its own, so neither imports the other. Keep them in
 * sync — the measurement rule is the point, not the copy.
 */
async function nodeCandidatesOnPath() {
  const found = []
  const add = (value) => {
    const path = String(value ?? '').trim()
    if (path === '') return
    if (found.some((existing) => existing.toLowerCase() === path.toLowerCase())) return
    found.push(path)
  }

  // `where node` on Windows, `which -a node` elsewhere: the platform's own
  // resolution rules (PATHEXT, shims) without hard-coding a location.
  const lister = process.platform === 'win32' ? 'where' : 'which'
  const listerArgs = process.platform === 'win32' ? ['node'] : ['-a', 'node']
  const listed = await runProcess(lister, listerArgs, { timeoutMs: 20_000 })
  for (const line of listed.stdout.split(/\r?\n/)) add(line)

  // Direct PATH scan as a fallback, so the result does not depend on `where` /
  // `which` existing. Only real executables are kept: a `.cmd` shim is not a
  // node we can spawn.
  const extensions = process.platform === 'win32' ? ['.exe'] : ['']
  const separator = process.platform === 'win32' ? ';' : ':'
  for (const dir of String(process.env.PATH ?? '').split(separator)) {
    if (dir === '') continue
    for (const extension of extensions) {
      const candidate = join(dir, `node${extension}`)
      if (existsSync(candidate)) add(candidate)
    }
  }

  // The host itself is a candidate too: on a wrong-ABI host it is the one we
  // want, and it is always spawnable.
  add(process.execPath)
  return found
}

/**
 * Find a node whose module ABI is *not* `expectedAbi`, by measuring each
 * candidate instead of assuming anything about the host.
 *
 * §10.1 needs a node that cannot load Cocos native modules, to force in through
 * `nodePath`. Using `process.execPath` as the "bad" node was wrong — under the
 * DSH-bundled Node 24 (ABI 137, the plugin's real runtime) it is the *good* one,
 * so the ABI assertions were silently skipped on exactly the runtime that ships.
 *
 * When no such binary exists the caller skips the scenario, but it must say so
 * out loud with the measurements that led there: a silent skip would turn a
 * missing machine prerequisite into a green check.
 */
async function findNodeWithOtherAbi(expectedAbi) {
  const measured = []
  for (const path of await nodeCandidatesOnPath()) {
    const probe = await runProcess(path, ['-e', 'process.stdout.write(process.versions.modules)'], {
      timeoutMs: 20_000,
    })
    const abi = probe.stdout.trim()
    if (!/^\d+$/.test(abi)) {
      measured.push(`${path} -> unreadable (${probe.spawnError ?? `exit ${probe.exitCode}`})`)
      continue
    }
    if (abi !== expectedAbi) {
      console.log(`bad node: ${path} reports ABI ${abi} (expected ${expectedAbi})`)
      return { path, abi, measured }
    }
    measured.push(`${path} -> ABI ${abi}`)
  }
  console.log(`no ABI-mismatched node found. measured: ${measured.join(', ') || 'none'}`)
  return { path: undefined, abi: undefined, measured }
}

/**
 * Node processes that belong to the Cocos CLI, as `{ pid, ppid, command }`.
 *
 * Matched by command line, not by counting `node.exe`: the host runs its own
 * node services (billion-context, codegraph) and they are not ours to judge.
 *
 * This is a *machine-wide* view on purpose. It is never asserted on directly:
 * any other live DSH session (this reviewer's own session included) keeps a Cocos
 * daemon of its own, and an earlier revision that asserted `length === 0` here
 * turned red for exactly that reason while saying nothing about our own hygiene.
 * It is only ever compared against the baseline taken before this script starts.
 */
function cocosProcesses() {
  return new Promise((done) => {
    const child = spawn('powershell', [
      '-NoProfile',
      '-Command',
      "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Select-Object ProcessId,ParentProcessId,CommandLine | ConvertTo-Json -Compress",
    ], { stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    child.stdout.on('data', (chunk) => { out += chunk.toString() })
    child.once('exit', () => {
      let rows = []
      try {
        const parsed = JSON.parse(out.trim() || '[]')
        rows = Array.isArray(parsed) ? parsed : [parsed]
      } catch {
        rows = []
      }
      done(rows
        .filter((row) => typeof row?.CommandLine === 'string')
        .filter((row) => /start-mcp-server|cocos-cli/i.test(row.CommandLine))
        .map((row) => ({ pid: row.ProcessId, ppid: row.ParentProcessId, command: row.CommandLine })))
    })
  })
}

/** Path comparison that ignores separators, quoting and case (Windows). */
function normPath(text) {
  return String(text).replace(/"/g, '').replace(/\//g, '\\').toLowerCase()
}

function describeProcesses(rows) {
  return JSON.stringify(rows.map((row) => ({ pid: row.pid, ppid: row.ppid, cmd: String(row.command).slice(0, 110) })))
}

function isAlive(pid) {
  return new Promise((done) => {
    const child = spawn('powershell', ['-NoProfile', '-Command', `if (Get-Process -Id ${pid} -ErrorAction SilentlyContinue) { 'yes' } else { 'no' }`], { stdio: ['ignore', 'pipe', 'ignore'] })
    let out = ''
    child.stdout.on('data', (chunk) => { out += chunk.toString() })
    child.once('exit', () => done(out.trim() === 'yes'))
    child.once('error', () => done(false))
  })
}

// ── CDP probe: does the preview URL actually render? ─────────────────────────

async function cdpProbe(url, outPng, waitMs = 25_000) {
  // 浏览器位置可以被环境变量覆盖，不再写死作者机器上的安装路径。
  const browser = findBrowser()
  if (browser === null) throw new Error('no Chromium browser found for the CDP probe: set COCOS_LIVE_BROWSER to msedge.exe or chrome.exe')
  const profile = mkdtempSync(join(tmpdir(), 'accept-profile-'))
  const logs = []
  const errors = []
  let child
  let cdp
  try {
    // spawn 失败、超时、提前退出三种情况 launchBrowser 都会先杀掉进程树再抛错。
    const launched = await launchBrowser(browser, profile, { windowSize: '900,600' })
    child = launched.child
    cdp = await Cdp.attach(launched.wsUrl)
    cdp.on('Runtime.consoleAPICalled', (params) => {
      logs.push(`[${params.type}] ${params.args.map((a) => a.value ?? a.description ?? a.type).join(' ')}`)
    })
    cdp.on('Runtime.exceptionThrown', (params) => {
      errors.push(params.exceptionDetails.exception?.description ?? params.exceptionDetails.text)
    })
    cdp.on('Log.entryAdded', ({ entry }) => {
      const line = `${entry.source}: ${entry.text}${entry.url === undefined ? '' : ` (${entry.url})`}`
      if (entry.level === 'error') errors.push(line)
      else logs.push(line)
    })
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' })
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true })
    await cdp.send('Runtime.enable', {}, sessionId)
    await cdp.send('Log.enable', {}, sessionId)
    await cdp.send('Network.enable', {}, sessionId)
    await cdp.send('Page.enable', {}, sessionId)
    await cdp.send('Page.navigate', { url }, sessionId)
    await new Promise((done) => setTimeout(done, waitMs))

    const probe = await cdp.send('Runtime.evaluate', {
      expression: `(() => {
        const cc = window.cc
        const out = {
          hasCC: typeof cc !== 'undefined',
          canvas: !!document.getElementById('GameCanvas'),
          title: document.title,
        }
        try {
          if (cc && cc.director) {
            const scene = cc.director.getScene()
            out.scene = scene ? scene.name : null
            out.children = scene ? scene.children.map((node) => node.name) : []
            out.descendants = scene
              ? (() => {
                  const names = []
                  const walk = (node) => { for (const child of node.children) { names.push(child.name); walk(child) } }
                  walk(scene)
                  return names
                })()
              : []
            out.ready = cc.game ? cc.game.frameTime > 0 : null
          }
        } catch (error) { out.err = String(error) }
        return out
      })()`,
      returnByValue: true,
    }, sessionId)

    const shot = await cdp.send('Page.captureScreenshot', { format: 'png' }, sessionId)
    writeFileSync(outPng, Buffer.from(shot.data, 'base64'))

    return { probe: probe.result.value ?? {}, logs, errors, screenshot: outPng }
  } finally {
    cdp?.close()
    // 先收走整棵进程树（浏览器还带着 GPU 进程），再删 profile。
    if (child !== undefined && child.exitCode === null) killTree(child.pid)
    try { rmSync(profile, { recursive: true, force: true }) } catch {}
  }
}

// ── the run ──────────────────────────────────────────────────────────────────

const startedAll = Date.now()

if (existsSync(PROJECT)) {
  console.error(`Refusing to run: ${PROJECT} already exists. Delete it first — this test needs a clean project.`)
  process.exit(2)
}

/**
 * Baseline snapshot, taken before this script spawns anything.
 *
 * §10.7 is about *our* processes: after DSH exits, the daemon this run started and
 * the port it bound must be gone. It is not about the machine. Any other live DSH
 * session (the reviewer's own session included) keeps a Cocos daemon of its own,
 * and an earlier revision of this file asserted "no `start-mcp-server` anywhere on
 * this machine", which went red for that reason alone — and then killed those
 * foreign daemons, which is worse. Everything below is scoped to
 * `ours = not in the baseline AND pointed at this run's project`.
 */
const BASELINE = await cocosProcesses()
const baselinePids = new Set(BASELINE.map((row) => row.pid))
const projectNeedle = normPath(PROJECT)

/** Cocos processes that did not exist before this run and belong to our project. */
async function ourProcesses() {
  const rows = await cocosProcesses()
  return rows
    .filter((row) => !baselinePids.has(row.pid))
    .filter((row) => normPath(row.command).includes(projectNeedle))
}

console.log(`baseline: ${BASELINE.length} foreign Cocos process(es) already running (ignored by §10.7)`)

// 前提：这份验收要在 test-projects/ 下新建一个项目。目录写不了时（典型的是命令跑在只允许写
// 仓库的沙箱里），后面每条准则都会以 EPERM/ENOENT 连锁失败，还要把各处超时等满才结束。所以
// 一开始就试一下，不行直接按「前提不满足」（退出码 2）退出。
{
  const probe = join(TEST_PROJECTS, `.acceptance-write-probe-${process.pid}`)
  try {
    mkdirSync(probe)
    rmSync(probe, { recursive: true, force: true })
  } catch (error) {
    console.error(`precondition not met: cannot create a directory under ${TEST_PROJECTS}`
      + ` (${error instanceof Error ? error.message : String(error)}).`)
    console.error('This acceptance run creates a fresh project there; run it with write access to that directory.')
    process.exit(2)
  }
}

/**
 * Self-check: the narrowed §10.7 detector must still fire on a real leak.
 *
 * Scoping the assertion to "ours" is only safe if "ours" actually matches
 * something. This spawns a throwaway process shaped exactly like a daemon for this
 * project and proves the detector sees it — so a genuine leak would still turn
 * §10.7 red — then proves it goes quiet once the process is killed. Without this,
 * a typo in `normPath` could silently make §10.7 unfalsifiable.
 */
{
  const decoy = spawn(process.execPath, [
    '-e', 'setInterval(() => {}, 1_000)',
    'start-mcp-server', '-j', PROJECT, '-p', '0',
  ], { stdio: 'ignore' })
  try {
    await new Promise((done) => setTimeout(done, 1_500))
    const detected = await ourProcesses()
    const sawDecoy = detected.some((row) => row.pid === decoy.pid)
    check(
      'the §10.7 detector still fires on a real leak of ours (self-check)',
      sawDecoy,
      `decoy pid ${decoy.pid} detected=${sawDecoy} of ${detected.length} matched`,
    )
  } finally {
    killTree(decoy.pid)
  }
  await new Promise((done) => setTimeout(done, 1_500))
  const afterReap = await ourProcesses()
  check(
    'the §10.7 detector goes quiet once the leak is killed (self-check)',
    afterReap.length === 0,
    `${afterReap.length} process(es) of ours remain`,
  )
}

// ═══ §10.1 cocos_doctor ═════════════════════════════════════════════════════
const c1 = criterion(1, 'cocos_doctor reports structured state and names what is missing')
{
  const { ctx } = await loadPlugin({})
  try {
    // 1a — a project directory that does not exist yet: the failure must show up
    // in `errors`, with a `fixes` entry that says what to do about it.
    const missing = await runTool(ctx, 'cocos_doctor', { project: PROJECT }, 300_000)
    console.log(`\n--- [1a] cocos_doctor (missing project) ---\n${missing.text}\n`)
    c1.evidence(`missing-project: ok=${missing.value?.ok} errors=${JSON.stringify(missing.value?.errors ?? []).slice(0, 300)}`)
    c1.ok('1a: returns a report instead of throwing', missing.isError === false)
    c1.ok(
      '1a: names the missing project in errors',
      (missing.value?.errors ?? []).some((error) => /ENOENT|no such|does not exist/i.test(String(error))),
      (missing.value?.errors ?? [])[0]?.slice(0, 160),
    )
    c1.ok('1a: the verdict is not "ok"', missing.value?.ok === false, `ok=${missing.value?.ok}`)
    c1.ok(
      '1a: offers a fix',
      Array.isArray(missing.value?.fixes) && missing.value.fixes.length > 0,
      JSON.stringify(missing.value?.fixes ?? []).slice(0, 220),
    )
    c1.ok(
      '1a: the structured machine pieces are present',
      typeof missing.value?.nodePath === 'string'
      && typeof missing.value?.nodeAbi === 'string'
      && Array.isArray(missing.value?.requiredFiles)
      && missing.value.requiredFiles.length > 0,
      `abi=${missing.value?.nodeAbi} requiredFiles=${missing.value?.requiredFiles?.length}`,
    )

    // 1b — the same machine with a wrong-ABI Node forced in: the clash must be
    // an error, not a silent fallback.
    //
    // The bad node is *measured*, never assumed: `process.execPath` is the good
    // node whenever the host already is the bundled Node 24, which silently
    // voided this whole scenario on the shipping runtime. The doctor also runs
    // against an existing project here, so the only thing that can put an error
    // in `errors` is the ABI itself.
    const badNode = await findNodeWithOtherAbi(EXPECTED_ABI)
    c1.evidence(
      badNode.path === undefined
        ? `no wrong-ABI node on this machine; §10.1 ABI scenario skipped. measured: ${badNode.measured.join(', ') || 'none'}`
        : `wrong-ABI node: ${badNode.path} reports ABI ${badNode.abi} (expected ${EXPECTED_ABI})`,
    )
    // 这两种情况是机器上缺前提，断言做不了：记成 SKIP（单独计数），不再记成一条通过的检查。
    if (badNode.path === undefined) {
      c1.skipped(
        `1b: no node with an ABI other than ${EXPECTED_ABI} exists on this machine`,
        `measured: ${badNode.measured.join(', ') || 'none'}`,
      )
    } else if (!existsSync(CONTROL_PROJECT)) {
      c1.skipped(
        '1b: the control project is missing',
        `${CONTROL_PROJECT} does not exist, so the ABI clash cannot be isolated from a path error`,
      )
    } else {
      const { ctx: brokenCtx } = await loadPlugin({ nodePath: badNode.path })
      try {
        const systemNode = await runTool(
          brokenCtx,
          'cocos_doctor',
          { project: CONTROL_PROJECT, refresh: true },
          300_000,
        )
        console.log(`\n--- [1b] cocos_doctor (wrong-ABI Node forced) ---\n${systemNode.text}\n`)
        const errors = (systemNode.value?.errors ?? []).map((error) => String(error))
        c1.evidence(
          `wrong-abi-node: nodePath=${badNode.path} reported=${systemNode.value?.nodeAbi}`
          + ` expected=${systemNode.value?.nodeExpectedAbi} match=${systemNode.value?.nodeAbiMatch}`
          + ` ok=${systemNode.value?.ok}`,
        )
        c1.ok('1b: the toolchain is rejected', systemNode.value?.ok === false, `ok=${systemNode.value?.ok}`)
        c1.ok('1b: nodeAbiMatch is false', systemNode.value?.nodeAbiMatch === false, `match=${systemNode.value?.nodeAbiMatch}`)
        c1.ok(
          '1b: the reported ABI differs from the expected one',
          typeof systemNode.value?.nodeAbi === 'string'
          && systemNode.value?.nodeAbi !== systemNode.value?.nodeExpectedAbi,
          `abi=${systemNode.value?.nodeAbi} expected=${systemNode.value?.nodeExpectedAbi}`,
        )
        c1.ok(
          '1b: the ABI clash is spelled out',
          errors.some((error) => error.includes('NODE_MODULE_VERSION')),
          errors[0]?.slice(0, 200),
        )
        c1.ok(
          '1b: nothing complains about the project path',
          !errors.some((error) => /ENOENT|no such|does not exist/i.test(error)),
          errors.find((error) => /ENOENT|no such|does not exist/i.test(error))?.slice(0, 200),
        )
        c1.ok(
          '1b: the fix says how to get out of it',
          (systemNode.value?.fixes ?? []).length > 0,
          JSON.stringify(systemNode.value?.fixes ?? []).slice(0, 240),
        )
      } finally {
        await brokenCtx.fiber.dispose()
      }
    }
  } finally {
    await ctx.fiber.dispose()
  }
}

// ═══ §10.2 … §10.6 share one warm plugin instance ════════════════════════════
const c2 = criterion(2, 'a 3D project with a buildable .scene')
const c3 = criterion(3, 'web-mobile build output and honest size/duration')
const c4 = criterion(4, 'the cocos_preview URL opens and renders')
const c5 = criterion(5, 'a node added to the scene survives a rebuild and renders')
const c6 = criterion(6, 'a wrong platform reports an exit code and an error summary')
const c7 = criterion(7, 'no Cocos process or port survives DSH exit')

let sharedCtx
let sharedFiber
let sceneFile
let daemonPid
let daemonPort

{
  const loaded = await loadPlugin({})
  sharedCtx = loaded.ctx
  sharedFiber = loaded.fiber
}

try {
  // ── §10.2 ─────────────────────────────────────────────────────────────────
  await guard(c2, async () => {
    const created = await runTool(sharedCtx, 'cocos_create', {
      project: PROJECT,
      type: '3d',
      sceneName: SCENE_NAME,
      templateType: '3d',
    }, 900_000)
    console.log(`\n--- [2] cocos_create ---\n${created.text}\n`)

    sceneFile = join(PROJECT, 'assets', `${SCENE_NAME}.scene`)
    const metaFile = `${sceneFile}.meta`

    c2.evidence(`create: ok=${created.value?.ok} buildable=${created.value?.buildable} created=${created.value?.created} duration=${created.value?.durationMs}ms`)
    c2.evidence(`sceneFile: ${created.value?.sceneFile} exists=${existsSync(sceneFile)} meta=${existsSync(metaFile)}`)
    c2.ok('2: the call succeeds', created.value?.ok === true, `ok=${created.value?.ok}`)
    c2.ok('2: the project is reported buildable', created.value?.buildable === true, `buildable=${created.value?.buildable}`)
    c2.ok('2: the directory was created fresh', created.value?.created === true, `created=${created.value?.created}`)
    c2.ok('2: the project is 3D', created.value?.type === '3d', String(created.value?.type))
    c2.ok('2: assets/ holds the .scene file', existsSync(sceneFile), sceneFile)
    c2.ok(
      '2: the .scene has a .meta carrying a uuid',
      existsSync(metaFile) && /"uuid"\s*:\s*"[0-9a-f-]{20,}"/i.test(readFileSync(metaFile, 'utf8')),
      metaFile,
    )

    if (existsSync(sceneFile)) {
      const raw = readFileSync(sceneFile, 'utf8')
      const types = (JSON.parse(raw) ?? []).map((row) => row?.__type__).filter(Boolean)
      c2.evidence(`.scene: ${raw.length} bytes, __type__ rows: ${types.slice(0, 8).join(', ')} …`)
      c2.ok('2: the scene is a cc.SceneAsset', types.includes('cc.SceneAsset'), String(types[0]))
      c2.ok('2: the scene carries a cc.Scene node', types.includes('cc.Scene'), types.join(','))
    }
    })

    // ── §10.3 ─────────────────────────────────────────────────────────────────
  await guard(c3, async () => {
    const daemon = await runTool(sharedCtx, 'cocos_mcp_status', { project: PROJECT, action: 'start' }, 300_000)
    const daemonRow = (daemon.value?.daemons ?? [])[0] ?? {}
    daemonPid = daemonRow.pid
    daemonPort = daemonRow.port
    console.log(`\n--- [3] cocos_mcp_status start ---\n${daemon.text}\n`)
    c3.evidence(`daemon: state=${daemonRow.state} pid=${daemonRow.pid} port=${daemonRow.port} restarts=${daemonRow.restarts}`)
    c3.ok('3: the MCP daemon reaches "ready"', daemonRow.state === 'ready', `state=${daemonRow.state}`)

    const startedAt = Date.now()
    const started = await runTool(sharedCtx, 'cocos_build', { action: 'start', project: PROJECT, platform: PLATFORM }, 120_000)
    console.log(`\n--- [3] cocos_build start ---\n${started.text}\n`)
    c3.ok(
      '3: the build call returns a task handle immediately',
      typeof started.value?.taskId === 'string' && started.value?.status === 'running',
      `task=${started.value?.taskId} status=${started.value?.status} in ${started.elapsedMs}ms`,
    )

    const { settled, waitedMs, timedOut } = await waitForBuild(sharedCtx, started.value?.taskId, BUILD_TIMEOUT_MS)
    const buildTask = settled?.value ?? {}
    console.log(`\n--- [3] cocos_build settled ---\n${settled?.text}\n`)
    c3.evidence(`settled: ok=${buildTask.ok} status=${buildTask.status} transport=${buildTask.transport} exit=${buildTask.exitCode} size=${buildTask.sizeBytes} duration=${buildTask.durationMs}ms wall=${Date.now() - startedAt}ms`)
    c3.ok('3: the build settles inside the budget', timedOut !== true, `waited ${waitedMs}ms`)
    c3.ok('3: the build succeeds', buildTask.ok === true && buildTask.status === 'success', `ok=${buildTask.ok} status=${buildTask.status}`)
    c3.ok('3: succeeded is true for a good build', buildTask.succeeded === true, `succeeded=${buildTask.succeeded}`)
    c3.ok('3: it went through the resident MCP daemon', buildTask.transport === 'mcp', String(buildTask.transport))

    const buildDir = join(PROJECT, 'build', PLATFORM)
    const indexPath = join(buildDir, 'index.html')
    c3.ok('3: build/web-mobile/index.html exists', existsSync(indexPath), indexPath)
    if (existsSync(indexPath)) {
      const html = readFileSync(indexPath, 'utf8')
      // The web-mobile template boots through SystemJS: index.html declares
      // <canvas id="GameCanvas"> and System.import('./index.js'). `application.js`
      // is the native/desktop entry and is never referenced by this template.
      const boots = html.includes('GameCanvas') && /System\.import\(\s*['"]\.\/index\.js/.test(html)
      c3.evidence(`index.html: ${html.length} bytes, GameCanvas=${html.includes('GameCanvas')}, System.import('./index.js')=${/System\.import/.test(html)}`)
      c3.ok('3: index.html boots the Cocos loader', boots, `${html.length} bytes`)
      c3.ok('3: the entry module index.js is on disk', existsSync(join(buildDir, 'index.js')), join(buildDir, 'index.js'))
    }

    const onDisk = directorySize(buildDir)
    c3.evidence(`size: tool=${buildTask.sizeBytes} disk=${onDisk} delta=${Math.abs((buildTask.sizeBytes ?? 0) - onDisk)}`)
    c3.ok('3: the reported size matches the disk', buildTask.sizeBytes === onDisk, `tool=${buildTask.sizeBytes} disk=${onDisk}`)

    const wall = Date.now() - startedAt
    const reported = buildTask.durationMs ?? 0
    c3.evidence(`duration: tool=${reported}ms wall=${wall}ms delta=${Math.abs(reported - wall)}ms`)
    c3.ok('3: the reported duration is a real elapsed time', reported > 1_000, `${reported}ms`)
    c3.ok(
      '3: the reported duration matches the wall clock',
      Math.abs(reported - wall) < Math.max(5_000, wall * 0.1),
      `tool=${reported} wall=${wall}`,
    )
    })

    // ── §10.4 ─────────────────────────────────────────────────────────────────
  await guard(c4, async () => {
    const preview = await runTool(sharedCtx, 'cocos_preview', { action: 'start', project: PROJECT, platform: PLATFORM }, 120_000)
    const previewUrl = preview.value?.url
    console.log(`\n--- [4] cocos_preview start ---\n${preview.text}\n`)
    c4.evidence(`preview: ok=${preview.value?.ok} url=${previewUrl} port=${preview.value?.port} root=${preview.value?.root}`)
    c4.ok('4: preview starts', preview.value?.ok === true, `ok=${preview.value?.ok}`)
    c4.ok('4: a loopback URL is returned', typeof previewUrl === 'string' && previewUrl.startsWith('http://127.0.0.1:'), String(previewUrl))

    if (typeof previewUrl === 'string') {
      const response = await fetch(previewUrl)
      const html = await response.text()
      c4.evidence(`GET / → ${response.status} ${response.headers.get('content-type')} ${html.length} bytes`)
      c4.ok('4: GET / answers 200', response.status === 200, String(response.status))
      c4.ok('4: the served page is the built index.html', html.includes('GameCanvas') && html.includes('index.js'), `${html.length} bytes`)
      // A forward-slash `project` argument must not trip the traversal guard.
      c4.ok('4: a forward-slash project path is served, not rejected', !html.includes('Path traversal'), 'no traversal error in body')

      const rendered = await cdpProbe(previewUrl, join(ARTIFACTS, 'criterion4-preview.png'), 25_000)
      console.log(`\n--- [4] CDP probe ---\n${JSON.stringify(rendered.probe, null, 2)}\n`)
      c4.evidence(`CDP: hasCC=${rendered.probe.hasCC} canvas=${rendered.probe.canvas} scene=${rendered.probe.scene} children=${JSON.stringify(rendered.probe.children)} ready=${rendered.probe.ready}`)
      c4.evidence(`CDP console: ${rendered.logs.slice(0, 5).join(' | ')}`)
      c4.ok('4: the engine booted in the browser', rendered.probe.hasCC === true && rendered.probe.canvas === true)
      c4.ok('4: a scene is running', typeof rendered.probe.scene === 'string' && rendered.probe.scene.length > 0, String(rendered.probe.scene))
      c4.ok('4: the game loop advanced', rendered.probe.ready === true, `ready=${rendered.probe.ready}`)
      // A favicon 404 is the browser's own request, not a plugin failure.
    const realErrors = rendered.errors.filter((line) => !/favicon/i.test(String(line)))
      c4.ok('4: no runtime errors besides favicon', realErrors.length === 0, realErrors.slice(0, 3).join(' | '))
      c4.evidence(`screenshot: ${rendered.screenshot}`)
    }

    // The build rewrites this directory, so the server must go before the rebuild.
    const stopped = await runTool(sharedCtx, 'cocos_preview', { action: 'stop', project: PROJECT, platform: PLATFORM }, 60_000)
    c4.evidence(`preview stop before rebuild: ok=${stopped.value?.ok}`)
    })

    // ── §10.5 ─────────────────────────────────────────────────────────────────
  await guard(c5, async () => {
    const opened = await runTool(sharedCtx, 'cocos_mcp_call', {
      name: 'scene-open',
      arguments: { options: { dbURLOrUUID: `db://assets/${SCENE_NAME}.scene` } },
      project: PROJECT,
    }, 300_000)
    console.log(`\n--- [5] scene-open ---\n${opened.text}\n`)
    c5.evidence(`scene-open: ok=${opened.value?.ok} code=${opened.value?.code}`)
    c5.ok('5: the scene opens in the editor', opened.value?.ok === true && opened.value?.code === 200, `code=${opened.value?.code}`)

    const nodeCreated = await runTool(sharedCtx, 'cocos_scene_node', {
      action: 'create',
      path: '/',
      nodeType: 'Cube',
      name: 'QaCube',
      workMode: '3d',
      project: PROJECT,
    }, 300_000)
    console.log(`\n--- [5] cocos_scene_node create ---\n${nodeCreated.text}\n`)
    c5.evidence(`create node: ok=${nodeCreated.value?.ok} code=${nodeCreated.value?.code}`)
    c5.ok('5: the cube node is created', nodeCreated.value?.ok === true && nodeCreated.value?.code === 200, `code=${nodeCreated.value?.code}`)

    const queried = await runTool(sharedCtx, 'cocos_scene_query', {
      target: 'node',
      path: 'QaCube',
      includeChildren: true,
      includeComponents: true,
      project: PROJECT,
    }, 120_000)
    console.log(`\n--- [5] cocos_scene_query ---\n${queried.text}\n`)
    c5.ok('5: the open scene reports the node', queried.value?.ok === true, `code=${queried.value?.code}`)

    // Scene edits are not persisted until scene-save — this is the step that makes
    // the change survive the build.
    const saved = await runTool(sharedCtx, 'cocos_mcp_call', {
      name: 'scene-save',
      arguments: { options: {} },
      project: PROJECT,
    }, 300_000)
    console.log(`\n--- [5] scene-save ---\n${saved.text}\n`)
    c5.ok('5: scene-save succeeds', saved.value?.ok === true && saved.value?.code === 200, `code=${saved.value?.code}`)

    const raw = existsSync(sceneFile) ? readFileSync(sceneFile, 'utf8') : ''
    c5.evidence(`.scene on disk: ${raw.length} bytes, contains "QaCube"=${raw.includes('QaCube')}`)
    c5.ok('5: the node reached the .scene file on disk', raw.includes('QaCube'))

    const rebuild = await runTool(sharedCtx, 'cocos_build', { action: 'start', project: PROJECT, platform: PLATFORM }, 120_000)
    const rebuildOutcome = await waitForBuild(sharedCtx, rebuild.value?.taskId, BUILD_TIMEOUT_MS)
    console.log(`\n--- [5] rebuild settled ---\n${rebuildOutcome.settled?.text}\n`)
    c5.evidence(`rebuild: ok=${rebuildOutcome.settled?.value?.ok} status=${rebuildOutcome.settled?.value?.status} size=${rebuildOutcome.settled?.value?.sizeBytes} duration=${rebuildOutcome.settled?.value?.durationMs}`)
    c5.ok(
      '5: the rebuild succeeds',
      rebuildOutcome.timedOut !== true && rebuildOutcome.settled?.value?.ok === true,
      `ok=${rebuildOutcome.settled?.value?.ok}`,
    )

    const preview2 = await runTool(sharedCtx, 'cocos_preview', { action: 'start', project: PROJECT, platform: PLATFORM }, 120_000)
    c5.ok('5: preview restarts on the new build', preview2.value?.ok === true, String(preview2.value?.url))
    if (typeof preview2.value?.url === 'string') {
      const rendered = await cdpProbe(preview2.value.url, join(ARTIFACTS, 'criterion5-preview.png'), 25_000)
      console.log(`\n--- [5] CDP probe ---\n${JSON.stringify(rendered.probe, null, 2)}\n`)
      const names = [...(rendered.probe.children ?? []), ...(rendered.probe.descendants ?? [])]
      c5.evidence(`CDP: scene=${rendered.probe.scene} nodes=${JSON.stringify(names)}`)
      c5.ok('5: the rebuilt preview runs the scene', typeof rendered.probe.scene === 'string' && rendered.probe.scene.length > 0, String(rendered.probe.scene))
      c5.ok('5: the added node is present at runtime', names.includes('QaCube'), JSON.stringify(names))
      await runTool(sharedCtx, 'cocos_preview', { action: 'stop', project: PROJECT, platform: PLATFORM }, 60_000)
    }
    })

    // ── §10.6 ─────────────────────────────────────────────────────────────────
  await guard(c6, async () => {
    const bad = await runTool(sharedCtx, 'cocos_build', {
      action: 'start',
      project: PROJECT,
      platform: 'web-not-a-platform',
    }, 120_000)
    console.log(`\n--- [6] cocos_build (bad platform) start ---\n${bad.text}\n`)
    c6.evidence(`start: ok=${bad.value?.ok} status=${bad.value?.status} task=${bad.value?.taskId}`)

    const badOutcome = await waitForBuild(sharedCtx, bad.value?.taskId, 480_000)
    const badValue = badOutcome.settled?.value ?? {}
    console.log(`\n--- [6] cocos_build (bad platform) settled ---\n${badOutcome.settled?.text}\n`)
    c6.evidence(`settled: ok=${badValue.ok} succeeded=${badValue.succeeded} status=${badValue.status} exitCode=${badValue.exitCode} errorLine=${String(badValue.errorLine).slice(0, 240)}`)
    c6.ok('6: the task settles', badOutcome.timedOut !== true, `status=${badValue.status}`)
    c6.ok('6: the tool does not claim success', badValue.ok === false && badValue.status === 'failed', `ok=${badValue.ok} status=${badValue.status}`)
    // `succeeded` is the unambiguous flag a model should read; it must never be
    // true for a build that failed (regression guard for the t11 fix).
    c6.ok('6: succeeded is false for a failed build', badValue.succeeded === false, `succeeded=${badValue.succeeded}`)
    c6.ok('6: a non-zero exit code is reported', typeof badValue.exitCode === 'number' && badValue.exitCode !== 0, `exitCode=${badValue.exitCode}`)
    c6.ok('6: an error summary is reported', typeof badValue.errorLine === 'string' && badValue.errorLine.length > 0, String(badValue.errorLine).slice(0, 180))
    const badText = badOutcome.settled?.text ?? ''
    c6.ok(
      '6: the rendered text reads as failure, not success',
      /fail/i.test(badText) && !/^\S.*\bsuccess\b/i.test(badText.split('\n')[0]),
      badText.split('\n')[0],
    )
    })
  } finally {
    // ── §10.7 (part 1): disposing the plugin is what unloading DSH does ───────
    await sharedFiber.dispose()

    if (daemonPid !== undefined) {
      await new Promise((done) => setTimeout(done, 2_000))
      const alive = await isAlive(daemonPid)
      c7.evidence(`daemon pid ${daemonPid} (port ${daemonPort}) alive after plugin dispose = ${alive}`)
      c7.ok('7: disposing the plugin kills the daemon it started', alive === false, `pid ${daemonPid}`)
    }
    if (daemonPort !== undefined) {
      const free = await isPortFree(daemonPort)
      c7.evidence(`daemon port ${daemonPort} free after dispose = ${free}`)
      c7.ok('7: the daemon port is released', free, `port ${daemonPort}`)
    }

    // Instance-scoped, not machine-wide: only processes this run created *and*
    // that point at this run's project are ours to judge (and to reap).
    const afterDispose = await ourProcesses()
    const foreignAfterDispose = (await cocosProcesses()).filter((row) => !afterDispose.some((own) => own.pid === row.pid))
    c7.evidence(`our Cocos processes after in-process dispose = ${describeProcesses(afterDispose)}`)
    c7.evidence(`baseline (foreign) Cocos processes still running, not ours = ${foreignAfterDispose.length}`)
    c7.ok(
      '7: no Cocos process of ours outlives the plugin instance',
      afterDispose.length === 0,
      `${afterDispose.length} process(es) of ours${afterDispose.length === 0 ? '' : `: ${describeProcesses(afterDispose)}`}`,
    )
    for (const row of afterDispose) killTree(row.pid)
  }

  // ═══ §10.7 (part 2): a real DSH tree, disposed and then hard-killed ═════════
  await guard(c7, async () => {
    const home = join(PLUGIN_ROOT, '.dsh-verify', `acceptance-home-${process.pid}-${Date.now().toString(36)}`)
    const overlay = join(PLUGIN_ROOT, '.dsh-verify', `acceptance-overlay-${process.pid}.yml`)
    /** 最近一次 runChild 起的 DSH 子进程；finally 靠它收尾。 */
    let running

    /** Run the real-DSH child and return what it reported. */
    async function runChild(mode) {
      const child = spawn(process.execPath, [
        join(HERE, 'acceptance-dsh-child.mjs'),
        '--mode', mode,
        '--project', PROJECT,
        '--platform', PLATFORM,
        '--home', home,
        '--overlay', overlay,
      ], { stdio: ['ignore', 'pipe', 'pipe'] })
      // 断言走到一半抛了，finally 也要能把它的整棵进程树收走。
      running = child

      let out = ''
      let err = ''
      child.stdout.on('data', (chunk) => { out += chunk.toString() })
      child.stderr.on('data', (chunk) => { err += chunk.toString() })

      const result = await new Promise((done) => {
        // 超时要杀整棵树：只 kill 直接子进程的话，它拉起的 daemon 和预览服务会留在机器上。
        const timer = setTimeout(() => { killTree(child.pid); done({ timedOut: true, out, err }) }, 480_000)
        const report = () => {
          const match = /CHILD_RESULT (\{.*\})/.exec(out)
          return match ? JSON.parse(match[1]) : null
        }
        if (mode === 'hold') {
          const poll = setInterval(() => {
            if (out.includes('CHILD_HOLDING')) {
              clearInterval(poll)
              clearTimeout(timer)
              done({ report: report(), out, err, holding: true })
            }
          }, 300)
          // 没等到 CHILD_HOLDING 就退出了（启动失败之类）也要结算：否则这个 Promise 永远不完成，脚本挂死。
          child.once('exit', (code) => { clearInterval(poll); clearTimeout(timer); done({ code, report: report(), out, err, holding: false }) })
        } else {
          child.once('exit', (code) => {
            clearTimeout(timer)
            done({ code, report: report(), out, err })
          })
        }
      })
      return { child, ...result }
    }

    try {
      // 7a — the graceful path: disposing the tree is what quitting DSH does.
      const graceful = await runChild('graceful')
      console.log(`\n--- [7a] real DSH child (graceful) ---\n${graceful.out.slice(-2500)}\n`)
      const report = graceful.report
      c7.evidence(`graceful child: dshPid=${report?.dshPid} daemon=${JSON.stringify(report?.daemon)} preview=${JSON.stringify(report?.preview)} exit=${graceful.code}`)
      c7.ok('7a: a real DSH tree boots with the plugin mounted', report !== null)
      c7.ok('7a: the daemon starts inside that tree', report?.daemon?.ok === true, `state=${report?.daemon?.state}`)
      c7.ok('7a: the preview server starts inside that tree', report?.preview?.ok === true, String(report?.preview?.url))

      await new Promise((done) => setTimeout(done, 2_500))
      // Two independent ways of asking the same question, because either one alone
      // can lie: the pid the child reported (direct, no filtering involved) and the
      // narrowed process scan (catches a daemon that re-parented under a new pid).
      const childDaemonPid = report?.daemon?.pid
      // 子进程没报出 pid 或端口时不能算过：值缺失本身就是失败，否则下面两条断言恒真。
      const childDaemonAlive = typeof childDaemonPid === 'number' ? await isAlive(childDaemonPid) : null
      const survivors = await ourProcesses()
      const port = report?.preview?.port
      const portFree = typeof port === 'number' ? await isPortFree(port) : null
      c7.evidence(`after graceful exit: child daemon pid ${childDaemonPid} alive=${childDaemonAlive}; our Cocos processes=${describeProcesses(survivors)} preview port ${port} free=${portFree}`)
      c7.ok('7a: the daemon pid the child reported is dead', childDaemonAlive === false, `pid ${childDaemonPid}`)
      c7.ok('7a: no Cocos MCP server of ours survives DSH exit', survivors.length === 0, `${survivors.length} process(es) of ours`)
      c7.ok('7a: the preview port is released', portFree, `port ${port}`)

      // 7b — the rude path: DSH is killed outright. A daemon it leaves behind is
      // recorded (and reaped) because a real crash would leave it too.
      const hard = await runChild('hold')
      console.log(`\n--- [7b] real DSH child (hard kill) ---\n${hard.out.slice(-2500)}\n`)
      c7.ok('7b: the child reported its pids before being killed', hard.report !== null)
      if (hard.report !== null) {
        killTree(hard.child.pid)
        await new Promise((done) => setTimeout(done, 2_500))
        const orphans = await ourProcesses()
        c7.evidence(`after SIGKILL of DSH: surviving Cocos processes of ours=${describeProcesses(orphans)}`)
        c7.evidence(orphans.length === 0
          ? 'hard kill leaves nothing behind'
          : 'hard kill orphans are expected (no cleanup handler runs on SIGKILL); reaping them now')
        for (const row of orphans) killTree(row.pid)
        const hardDaemonPid = hard.report.daemon?.pid
        await new Promise((done) => setTimeout(done, 1_500))
        // 同 7a：值缺失不算过。
        const hardDaemonAlive = typeof hardDaemonPid === 'number' ? await isAlive(hardDaemonPid) : null
        const hardPort = hard.report.preview?.port
        const hardFree = typeof hardPort === 'number' ? await isPortFree(hardPort) : null
        c7.evidence(`after reaping: child daemon pid ${hardDaemonPid} alive=${hardDaemonAlive}; preview port ${hardPort} free=${hardFree}`)
        c7.ok('7b: the daemon pid the child reported is gone after reaping', hardDaemonAlive === false, `pid ${hardDaemonPid}`)
        c7.ok('7b: the preview port is released after a hard kill too', hardFree === true, `port ${hardPort}`)
      }
    } finally {
      // 硬杀分支的收尾必须无条件执行：子进程还在等（hold 模式）、报告为空、或者断言中途抛了，
      // 都不能把一整棵 DSH 进程树和它的 daemon 留在机器上。
      try {
        if (running !== undefined && running.exitCode === null) killTree(running.pid)
        await new Promise((done) => setTimeout(done, 2_500))
        const leftovers = await ourProcesses()
        for (const row of leftovers) killTree(row.pid)
        c7.evidence(`leftover Cocos processes of ours after the hard-kill branch (reaped)=${describeProcesses(leftovers)}`)
      } finally {
        try { rmSync(home, { recursive: true, force: true }) } catch {}
        try { rmSync(overlay, { force: true }) } catch {}
      }
    }
  })

  // ═══ report ═════════════════════════════════════════════════════════════════
  const elapsed = Date.now() - startedAll
  const failedChecks = checks.filter((entry) => !entry.ok)
  const verdicts = [...criteria.values()]
  writeFileSync(join(ARTIFACTS, 'report.json'), `${JSON.stringify({
    generatedAt: new Date().toISOString(),
    project: PROJECT,
    platform: PLATFORM,
    elapsedMs: elapsed,
    checks: { total: checks.length, passed: checks.length - failedChecks.length, failed: failedChecks.length, skipped: skips.length },
    criteria: verdicts,
    failures: failedChecks,
    skips,
  }, null, 2)}\n`)

  console.log('\n================ acceptance summary ================')
  for (const row of verdicts) {
    console.log(`${row.passed ? 'PASS' : 'FAIL'}  §10.${row.id}  ${row.title}`)
    for (const note of row.evidence) console.log(`        · ${note}`)
    for (const note of row.failures) console.log(`        ✗ ${note}`)
  }
  for (const entry of skips) console.log(`SKIP     ${entry.label} — ${entry.reason}`)
  const passed = checks.length - failedChecks.length
  console.log(`\n${passed}/${checks.length} checks passed in ${(elapsed / 1000).toFixed(1)}s${skips.length > 0 ? `; ${skips.length} skipped (not counted as passed)` : ''}`)
  console.log(`report: ${join(ARTIFACTS, 'report.json')}`)
  // 退出码跟着准则走：一条准则没通过（断言失败，或者中途抛异常没跑完）脚本就是失败。
  const failedCriteria = verdicts.filter((row) => row.passed !== true)
  if (failedChecks.length > 0 || failedCriteria.length > 0) {
    console.error('FAILED:', [...failedChecks.map((entry) => entry.label), ...failedCriteria.map((row) => `§10.${row.id}`)].join('; '))
    process.exitCode = 1
  } else if (checks.length === 0) {
    // 一条检查都没执行不可能是绿：用 3 和"有检查失败"（1）、"前提不满足"（2）区分开。
    console.error('NOT RUN: no check executed')
    process.exitCode = 3
  }
