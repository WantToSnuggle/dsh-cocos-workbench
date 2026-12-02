/**
 * Environment-layer verification for dsh-cocos-workbench.
 *
 * The Env Resolver and `cocos_doctor` are the tools every other tool leans on
 * when something goes wrong, so they are verified against the *real* machine
 * plus a set of deliberately broken ones. Each scenario builds a fresh Cordis
 * context (the resolver caches per-process, and `configureEnvironmentDefaults`
 * is load-time state), calls the tool exactly as the agent loop would, and
 * asserts on the structured output.
 *
 * There is no search machinery any more. A location is either given (plugin
 * config or environment variable), found under the fixed install root, or found
 * at one of the conventional spots next to the plugin, so the scenarios below
 * assert that fixed chain instead of a walk: no root, no depth, no remembered
 * hit.
 *
 * Scenarios:
 *   1. healthy machine — finds the bundled Node 24 (ABI 137), the CLI, the
 *      engine and the toolchain, and reports `ok: true`;
 *   2. machine-level only (no project) — still reports `ok: true` and omits
 *      `project`;
 *   3. ABI reference — an explicit `nodePath` pointing at the bundled binary
 *      must still yield a real `expectedAbi`/`abiMatch` (it used to collapse to
 *      `null`, silently skipping the anti-fallback guard), and a system Node
 *      must be an *error* rather than a silent fallback (design §8.2). Asserted
 *      on both host ABIs, so neither runtime can skip the real check;
 *   4. half-installed engine — an engine tree that was never compiled must
 *      produce the `compiler:engine` and `build:declaration` commands, each with
 *      its own working directory;
 *   5. half-installed CLI — a checkout without `config.local.json` gets
 *      guidance for that file (no `setup:cli` runs it: the script only reads
 *      it), and a checkout without `static/tools` gets `download-tools`;
 *   6. missing project — the CLI's ENOENT is merged into `errors`, and the tool
 *      still returns a complete report instead of throwing;
 *   9. no CLI anywhere — the repair step must be *configuration guidance*
 *      naming the profile's `cordis.patch.yml` and a pasteable `cocos4` YAML
 *      snippet, never a fake `cd <dir> && set \`cliPath\`` command;
 *   9b. renamed install — that snippet names the row the profile really has,
 *      and omits `name:` when there is no row to read the name from;
 *  10. CLI found, engine missing — the guidance discusses only `enginePath`;
 *  11. empty probe list — the engine error explains *why* nothing was probed
 *      instead of ending in a bare `probed: `;
 * 11b. probe rows — a rejected candidate is listed with its reason, next to the
 *      one that answered, so a miss can be read end to end;
 *  12. fix kinds — `runnable` and the `cd`-prefix rendering come from the same
 *      fact (`argv`), so they cannot drift apart;
 *  20. fixed install root — `DSH_DATA_ROOT` naming a directory that holds
 *      `cocos-cli-main` and `engine-src` makes both resolve from it, tagged
 *      `fixed-root`, without a single configured path;
 *  21. install root missing — the path is still reported (a repair instruction
 *      needs a target), no drive is enumerated while `DSH_DATA_ROOT` is set, the
 *      answer is memoized, and `cocos_doctor` exposes the whole thing;
 *  22. preferred drive missing — with the preferred drive's root absent the install
 *      root moves to the first drive that does exist and says so (`enumerated`),
 *      while an install that already exists elsewhere is still found and a host
 *      that has the preferred drive is untouched. Driven through the real resolver
 *      with a virtual drive tree, because this host's preferred drive cannot be
 *      removed; the pure rule has its own suite in `verify-install-root.mjs`;
 *   7. cache — a repeat call is served from cache, `refresh: true` re-probes;
 *   8. no DSH environment — the ABI reference degrades by layout recognition.
 *
 * Run with: npm run verify:doctor
 */
import fs from 'node:fs'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { ToolRuntime } from '@deepseek-ai/dsh-tools'

import * as plugin from '../lib/index.js'
import { describeFixLocation, isRunnableFix, profilePatchPath, suggestFixes } from '../lib/env/fixes.js'
import { abiForNodeVersion, nodeCandidates, resolveNode } from '../lib/env/node.js'
import { clearEnvironmentCache, configureEnvironmentDefaults, resolveEnvironment } from '../lib/env/resolver.js'
import { readPatchRowPaths, writePatchRowPaths } from '../lib/env/patch-row.js'
import { localOverridesPath } from '../lib/env/profile.js'
import * as envConfig from '../lib/env/env-config.js'
import {
  describeInstallRoot,
  FIXED_CLI_DIR,
  FIXED_ENGINE_DIR,
  OTHER_DRIVES,
  PREFERRED_DRIVE,
  pickInstallDrive,
  resetInstallRootCache,
  resolveInstallRoot,
} from '../lib/env/install-root.js'

const checks = []
function check(label, ok, detail) {
  checks.push({ label, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`)
}

/**
 * The project the whole team uses as the integration fixture.
 *
 * All three are overridable so the suite runs on a checkout that is not the
 * author's dev machine; the literals below are that machine's layout.
 */
const PROJECT = process.env.COCOS_TEST_PROJECT ?? 'E:/A08_AIGC/game/OpenCocos/test-projects/HelloCocos'
/** The real cocos-cli checkout on this machine. */
const CLI_ROOT = process.env.COCOS_CLI_ROOT ?? 'E:/A08_AIGC/game/OpenCocos/cocos-cli-main'
/** The real engine checkout on this machine. */
const ENGINE_ROOT = process.env.COCOS_ENGINE_ROOT ?? 'E:/A08_AIGC/game/OpenCocos/engine-src'

const scratch = mkdtempSync(join(tmpdir(), 'dsh-cocos-workbench-doctor-'))

/**
 * Keep the suite hermetic: every probe must see a throwaway profile.
 *
 * The profile's `cordis.patch.yml` is what the repair suggestions quote, so it
 * has to be a file this script owns; a real profile would make the expected
 * snippet depend on how the plugin happens to be installed. Pointing
 * `DSH_PROFILE_DIR` at the scratch tree keeps that deterministic.
 */
const PROFILE_DIR = join(scratch, 'profile')
mkdirSync(PROFILE_DIR, { recursive: true })
process.env.DSH_PROFILE_DIR = PROFILE_DIR

/**
 * Load the plugin into a fresh context and call `cocos_doctor` once.
 *
 * @param config — plugin config (becomes the resolver defaults).
 * @param args — tool arguments.
 */
async function runDoctor(config, args = {}) {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  const fiber = await ctx.plugin(plugin, { enabled: true, ...config })
  try {
    return await callDoctor(ctx, args)
  } finally {
    await fiber.dispose()
  }
}

/** Call any tool once on an already-loaded context. */
async function callTool(ctx, name, args) {
  const result = await ctx.tools.execute({
    callId: `verify-${name}-${Math.random().toString(36).slice(2, 8)}`,
    name,
    arguments: args,
    signal: AbortSignal.timeout(180_000),
  })
  return { result, value: result.value }
}

/** Load the plugin into a fresh context and run one callback against it. */
async function withPlugin(config, callback) {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  const fiber = await ctx.plugin(plugin, { enabled: true, ...config })
  try {
    return await callback(ctx)
  } finally {
    await fiber.dispose()
  }
}

/** Call `cocos_doctor` once on an already-loaded context. */
async function callDoctor(ctx, args = {}) {
  const result = await ctx.tools.execute({
    callId: `verify-doctor-${Math.random().toString(36).slice(2, 8)}`,
    name: 'cocos_doctor',
    arguments: args,
    signal: AbortSignal.timeout(180_000),
  })
  const text = result.content
    .map((block) => (block.type === 'text' ? block.text : `[${block.type}]`))
    .join('\n')
  return { result, text, value: result.value }
}

/** Collect the commands a report suggests. */
function commandsOf(value) {
  return (value?.fixes ?? []).map((fix) => `${fix.command} @ ${fix.cwd}`)
}

/**
 * Compare paths regardless of separator style.
 *
 * The report carries native separators (`\` on Windows); the fixtures in this
 * script are written with `/`. Both name the same directory.
 */
function samePath(left, right) {
  return typeof left === 'string'
    && left.replaceAll('\\', '/').toLowerCase() === right.replaceAll('\\', '/').toLowerCase()
}

/**
 * The real `statSync`, snapshotted before any scenario replaces it.
 *
 * `syncBuiltinESMExports()` rewrites the named ESM exports of `node:fs` from the
 * patched CJS object, so a live binding would drag a fake drive tree into the
 * assertions that are supposed to describe this host.
 */
const REAL_STAT_SYNC = statSync

/** Key a path the way the fake drive tree does: slashes, no trailing slash, folded case. */
function treePath(value) {
  return String(value).replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase()
}

/**
 * Run `body` while the real install-root lookup sees only the listed drives.
 *
 * The preferred drive decides the reported root and cannot be physically removed
 * from this host. That input reaches the code through `isDirectory()`, a thin
 * `statSync`, so replacing `fs.statSync` for the duration of a scenario makes the
 * *production* resolver run against a machine whose preferred drive is gone — no
 * copy of the logic, no stubbed module.
 *
 * The tree is closed: the listed paths are the only paths, and a miss throws
 * ENOENT. Falling through to the real filesystem would let a wrong expectation
 * borrow this host's real drive and pass for the wrong reason.
 *
 * @param entries — paths (drive roots, install directories) that must read as present.
 * @param body — scenario body; the real filesystem is restored in `finally`.
 */
async function withFakeDrives(entries, body) {
  const present = new Set(entries.map(treePath))
  const virtualDirectory = { isDirectory: () => true, isFile: () => false }
  fs.statSync = (target) => {
    if (present.has(treePath(target))) return virtualDirectory
    const error = new Error(`ENOENT: no such file or directory, stat '${String(target)}'`)
    error.code = 'ENOENT'
    throw error
  }
  syncBuiltinESMExports()
  try {
    return await body()
  } finally {
    fs.statSync = REAL_STAT_SYNC
    syncBuiltinESMExports()
  }
}

/** True when a suggestion's cwd is the given directory. */
function runsIn(value, directory, command) {
  return (value?.fixes ?? []).some(
    (fix) => fix.command.includes(command) && samePath(fix.cwd, directory),
  )
}

/**
 * Find the fix that tells the agent to *write* something under `directory`.
 *
 * A fix that merely mentions a command name is not enough: guidance text often
 * says which command does **not** perform the step ("`setup:cli` only reads
 * this file"), so matching on a substring alone would pass on a sentence that
 * states the opposite. Guidance is identified structurally instead — no
 * `agentAction`, hence nothing the runtime can execute — and the needle has to
 * appear in the instructions the agent is meant to follow.
 */
function guidanceIn(value, directory, needle) {
  return (value?.fixes ?? []).find(
    (fix) =>
      fix.agentAction === undefined
      && fix.command.includes(needle)
      && samePath(fix.cwd, directory),
  )
}

try {
  const healthy = await runDoctor({ projectPath: PROJECT })
  check('healthy: the tool does not fail', healthy.result.isError === false, healthy.text.split('\n')[0])
  check('healthy: ok is true', healthy.value?.ok === true, `errors=${JSON.stringify(healthy.value?.errors)}`)
  check(
    'healthy: the bundled Node 24 is selected, never the system Node',
    healthy.value?.nodeAbi === '137' && healthy.value?.nodeAbiMatch === true,
    `abi=${healthy.value?.nodeAbi} match=${healthy.value?.nodeAbiMatch} at ${healthy.value?.nodePath}`,
  )
  check(
    'healthy: the CLI is found',
    typeof healthy.value?.cliVersion === 'string' && healthy.value?.cliPath !== undefined,
    `${healthy.value?.cliVersion} at ${healthy.value?.cliPath}`,
  )
  check(
    'healthy: the engine is found and its required files pass',
    healthy.value?.engineVersion !== undefined && healthy.value?.requiredFilesPass === true,
    `${healthy.value?.engineVersion} (${healthy.value?.engineSource}) files=${healthy.value?.requiredFilesPass}`,
  )
  check(
    'healthy: every required-file row is present',
    Array.isArray(healthy.value?.requiredFiles)
    && healthy.value.requiredFiles.length > 0
    && healthy.value.requiredFiles.every((row) => row.present === true),
    `${healthy.value?.requiredFiles?.length} rows`,
  )
  // 工具链齐不齐是这台机器的事，不是代码对不对的事：没下载 static/tools 的 checkout 上它就该是
  // false。所以断言的是「结论和修复清单互相说得通」——齐的时候没有 download-tools 的修复，
  // 不齐的时候一定有。
  const toolchainFix = (healthy.value?.fixes ?? []).find((fix) => fix.command.includes('download-tools'))
  check(
    'healthy: the toolchain verdict and its repair list agree (complete → no download-tools fix; incomplete → one)',
    healthy.value?.toolchainComplete === true ? toolchainFix === undefined : toolchainFix !== undefined,
    `toolchainComplete=${String(healthy.value?.toolchainComplete)} fix=${toolchainFix === undefined ? 'none' : 'download-tools'}`,
  )
  check(
    'healthy: the CLI doctor ran and agreed',
    healthy.value?.doctor?.ran === true && healthy.value?.doctor?.ok === true,
    `exit=${healthy.value?.doctor?.exitCode}`,
  )
  check(
    'healthy: the unrecorded engine revision is a warning plus a repair command',
    (healthy.value?.warnings ?? []).some((warning) => warning.includes('revision'))
    && commandsOf(healthy.value).some((command) => command.includes('pack:engine-sdk')),
    commandsOf(healthy.value).join(' ; '),
  )
  // 可选修复必须在命令旁边写明“为什么可以不做”：文本里每条修复只有一行 `fix:`，模型会照着跑。
  const engineSdkFix = (healthy.value?.fixes ?? []).find((fix) => fix.command.includes('pack:engine-sdk'))
  check(
    'healthy: the engine-sdk.json repair is marked optional and says where the manifest comes from',
    typeof engineSdkFix?.hint === 'string'
      && engineSdkFix.hint.startsWith('optional')
      && engineSdkFix.hint.includes('.publish/sdk/cocos-engine-sdk-')
      && engineSdkFix.hint.includes('cocos_configure_env'),
    engineSdkFix?.hint?.slice(0, 120),
  )
  check(
    'healthy: the optional hint is printed right under the fix line in the message',
    typeof healthy.value?.message === 'string'
      && /\nfix: [^\n]*npm run pack:engine-sdk\n\s+optional[^\n]*engine-sdk\.json/.test(healthy.value.message),
  )
  check(
    'healthy: probe history is exposed for debugging',
    Array.isArray(healthy.value?.probes) && healthy.value.probes.some((probe) => probe.ok === true),
    `${healthy.value?.probes?.length} probes`,
  )
  // The explicit configuration is the baseline the search machinery must not
  // disturb: with `cliPath` / `enginePath` set, nothing else may win.
  const configured = await runDoctor({ projectPath: PROJECT, enginePath: ENGINE_ROOT, cliPath: CLI_ROOT })
  check(
    'baseline: an explicit cliPath / enginePath still wins over every probe',
    configured.value?.cliSource === 'config'
    && configured.value?.engineSource === 'config'
    && samePath(configured.value?.cliPath, CLI_ROOT)
    && samePath(configured.value?.enginePath, ENGINE_ROOT),
    `cli=${configured.value?.cliSource}@${configured.value?.cliPath} `
    + `engine=${configured.value?.engineSource}@${configured.value?.enginePath}`,
  )
  check(
    'baseline: the explicit configuration leaves the environment healthy',
    configured.value?.ok === true && configured.value?.requiredFilesPass === true,
    `ok=${configured.value?.ok} files=${configured.value?.requiredFilesPass}`,
  )

  // ── 2. Machine-level only ────────────────────────────────────────────────
  const machineOnly = await runDoctor({})
  check(
    'machine-only: ok without a project',
    machineOnly.value?.ok === true && machineOnly.value?.project === undefined,
    `project=${machineOnly.value?.project}`,
  )

  // ── 3. The ABI reference must never come from the caller's own choice ────
  // Regression guard for the reported defect. The reference used to be located
  // by taking the first non-config candidate out of `nodeCandidates(nodePath)`;
  // when `nodePath` *is* the bundled binary, de-duplication keeps only the
  // `config` label for that path, the remaining `known-prefix` candidates do not
  // exist, and the reference collapsed to null — so `expectedAbi`/`abiMatch`
  // became null and the anti-silent-fallback guard was skipped in exactly the
  // configuration it exists to police. This scenario runs on *both* host ABIs.
  const bundledPath = nodeCandidates().find((entry) => entry.source !== 'config')?.candidate
  const directProbe = await resolveNode(bundledPath, 30_000)
  check(
    'bundled-nodePath: the ABI reference survives an explicit nodePath',
    bundledPath !== undefined
    && directProbe.resolution?.expectedAbi === '137'
    && directProbe.resolution?.abiMatch === true,
    `nodePath=${bundledPath} expected=${directProbe.resolution?.expectedAbi} match=${directProbe.resolution?.abiMatch}`,
  )
  const bundledAsConfig = await runDoctor({ projectPath: PROJECT, nodePath: bundledPath })
  check(
    'bundled-nodePath: cocos_doctor reports the match instead of omitting it',
    bundledAsConfig.value?.nodeExpectedAbi === '137'
    && bundledAsConfig.value?.nodeAbiMatch === true
    && bundledAsConfig.value?.ok === true,
    `expected=${bundledAsConfig.value?.nodeExpectedAbi} match=${bundledAsConfig.value?.nodeAbiMatch} ok=${bundledAsConfig.value?.ok}`,
  )
  check(
    'abiForNodeVersion: the manifest version maps to a published ABI',
    abiForNodeVersion('24.21.0') === '137'
    && abiForNodeVersion('v25.2.1') === '141'
    && abiForNodeVersion(null) === null,
    `24.21.0→${abiForNodeVersion('24.21.0')} v25.2.1→${abiForNodeVersion('v25.2.1')}`,
  )

  // A system Node must be an error, not a fallback. Both branches assert: the
  // verifier is allowed to run on either host ABI, and neither host may skip the
  // real check (that skip is what hid the defect above).
  const hostAbi = process.versions.modules
  const systemNode = await runDoctor({ projectPath: PROJECT, nodePath: process.execPath })
  if (hostAbi === '137') {
    check(
      'system-node: this verifier runs on the bundled runtime, so its own path matches',
      systemNode.value?.nodeAbi === '137'
      && systemNode.value?.nodeAbiMatch === true
      && systemNode.value?.nodeExpectedAbi === '137',
      `host ABI ${hostAbi}, reported abi=${systemNode.value?.nodeAbi} expected=${systemNode.value?.nodeExpectedAbi}`,
    )
    check(
      'system-node: a matching Node does not block the environment',
      systemNode.value?.ok === true
      && !(systemNode.value?.errors ?? []).some((error) => error.includes('NODE_MODULE_VERSION')),
      (systemNode.value?.errors ?? [])[0],
    )
    check(
      'system-node: the CLI doctor still ran',
      systemNode.value?.doctor?.ran === true,
      `exit=${systemNode.value?.doctor?.exitCode}`,
    )
    check(
      'system-node: the tool still returns a report instead of throwing',
      systemNode.result.isError === false,
    )
  } else {
    check(
      'system-node: the ABI mismatch is reported',
      systemNode.value?.nodeAbiMatch === false && systemNode.value?.nodeAbi === hostAbi,
      `abi=${systemNode.value?.nodeAbi} expected=${systemNode.value?.nodeExpectedAbi}`,
    )
    check(
      'system-node: an explicitly configured bad Node blocks the environment',
      systemNode.value?.ok === false
      && (systemNode.value?.errors ?? []).some((error) => error.includes('NODE_MODULE_VERSION')),
      (systemNode.value?.errors ?? [])[0],
    )
    check(
      'system-node: the repair is to stop configuring nodePath',
      commandsOf(systemNode.value).some((command) => command.includes('nodePath')),
      commandsOf(systemNode.value)[0],
    )
    check(
      'system-node: the tool still returns a report instead of throwing',
      systemNode.result.isError === false,
    )
  }

  // ── 4. Half-installed engine: never compiled ─────────────────────────────
  const fakeEngine = join(scratch, 'engine-uncompiled')
  mkdirSync(fakeEngine, { recursive: true })
  writeFileSync(
    join(fakeEngine, 'package.json'),
    JSON.stringify({ name: 'cocos-creator', version: '4.0.0-beta.2' }),
  )
  const halfEngine = await runDoctor({ projectPath: PROJECT, enginePath: fakeEngine })
  check(
    'half-engine: an uncompiled engine blocks the environment',
    halfEngine.value?.ok === false
    && (halfEngine.value?.errors ?? []).some((error) => error.includes('incomplete')),
    (halfEngine.value?.errors ?? [])[0]?.slice(0, 120),
  )
  check(
    'half-engine: the missing loader points at compiler:engine in the CLI checkout',
    runsIn(halfEngine.value, CLI_ROOT, 'compiler:engine'),
    commandsOf(halfEngine.value).find((command) => command.includes('compiler:engine')),
  )
  check(
    'half-engine: the missing declarations point at build:declaration and warn that exit 0 proves nothing',
    runsIn(halfEngine.value, fakeEngine, 'build:declaration')
    // The bundler logs its failures without failing the npm script, so a green
    // exit code is the trap this文案 has to name. Pinned here because nothing
    // else in the suite reads the problem text.
    && (halfEngine.value?.fixes ?? []).some(
      (fix) => fix.command.includes('build:declaration') && /exit code 0 proves nothing/.test(fix.problem),
    ),
    commandsOf(halfEngine.value).find((command) => command.includes('build:declaration')),
  )
  check(
    'half-engine: every required file is reported missing',
    (halfEngine.value?.requiredFiles ?? []).length > 0
    && halfEngine.value.requiredFiles.every((row) => row.present === false),
    `${halfEngine.value?.requiredFiles?.length} rows`,
  )

  // ── 5. Half-installed CLI: no config.local.json, no static/tools ─────────
  const fakeCli = join(scratch, 'cli-bare')
  mkdirSync(join(fakeCli, 'dist'), { recursive: true })
  writeFileSync(join(fakeCli, 'package.json'), JSON.stringify({ name: 'cocos-cli', version: '0.2.0-beta.2' }))
  // A stub entry: the doctor subcommand is not implemented, so the CLI report
  // must be absent while the resolver report stays complete.
  writeFileSync(join(fakeCli, 'dist', 'cli.js'), 'process.exitCode = 1\n')
  const bareCli = await runDoctor({ projectPath: PROJECT, cliPath: fakeCli, enginePath: ENGINE_ROOT })
  check(
    'half-cli: the checkout is accepted but reported as unconfigured',
    bareCli.value?.cliPath === fakeCli,
    bareCli.value?.cliPath,
  )
  // `config.local.json` cannot be created by any npm script — `setup:cli` only
  // reads it — so the report must hand the agent the file's contents and its
  // location as guidance, not an executable `setup:cli` step.
  const configGuidance = guidanceIn(bareCli.value, fakeCli, 'config.local.json')
  check(
    'half-cli: a missing config.local.json is hand-create guidance, not a setup:cli run',
    configGuidance !== undefined && configGuidance.agentAction === undefined,
    configGuidance === undefined
      ? 'no fix in the CLI checkout mentions config.local.json'
      : `agentAction=${String(configGuidance.agentAction)} :: ${configGuidance.command.split('\n')[0]}`,
  )
  check(
    'half-cli: a missing static/tools suggests download-tools in the CLI checkout',
    runsIn(bareCli.value, fakeCli, 'download-tools'),
    commandsOf(bareCli.value).find((command) => command.includes('download-tools')),
  )
  // 工具链是可选项：约 500 MB 的下载不能成为 agent 的默认动作。
  const toolsFix = (bareCli.value?.fixes ?? []).find((fix) => fix.command.includes('download-tools'))
  check(
    'half-cli: the toolchain repair is optional and tells the agent to ask before downloading',
    typeof toolsFix?.hint === 'string'
      && toolsFix.hint.startsWith('optional')
      && toolsFix.hint.includes('download.cocos.com')
      && toolsFix.hint.includes('ask the user'),
    toolsFix?.hint?.slice(0, 120),
  )
  check(
    'half-cli: the toolchain gap never becomes an error',
    (bareCli.value?.errors ?? []).every((error) => !/toolchain|static\/tools/i.test(error)),
    (bareCli.value?.errors ?? []).join(' ; '),
  )
  check(
    'half-cli: the toolchain gap is a warning, not a blocker',
    bareCli.value?.toolchainComplete === false
    && (bareCli.value?.warnings ?? []).some((warning) => warning.includes('toolchain')),
  )
  check(
    'half-cli: a CLI that cannot report is recorded instead of thrown',
    bareCli.value?.doctor?.ran === false && bareCli.result.isError === false,
    bareCli.value?.doctor?.failure?.slice(0, 100),
  )

  // ── 6. A project that does not exist ─────────────────────────────────────
  const missing = await runDoctor({ projectPath: 'E:/nope/definitely-missing' })
  check(
    'missing-project: the CLI ENOENT is merged into errors',
    missing.value?.ok === false
    && (missing.value?.errors ?? []).some((error) => error.includes('ENOENT')),
    (missing.value?.errors ?? [])[0]?.slice(0, 120),
  )
  check('missing-project: the tool does not throw', missing.result.isError === false)

  // ── 9. Fix shape: no CLI anywhere ────────────────────────────────────────
  // A missing checkout cannot be produced through the tool on this machine: the
  // derived `plugin-sibling` candidate always finds the real `cocos-cli-main`
  // next to the plugin. So the *suggestion* layer is asserted directly, against
  // a snapshot with the same shape the probes produce (node ok, cli null, engine
  // null, nothing probed). That is exactly the state the user reported.
  const noCliSnapshot = {
    createdAt: Date.now(),
    durationMs: 0,
    project: null,
    node: {
      path: 'D:/dsh/resources/runtime/primary-runtime/dependencies/node/bin/node.exe',
      source: 'dsh-node-exe',
      version: 'v24.21.0',
      abi: '137',
      expectedVersion: '24.21.0',
      expectedAbi: '137',
      abiMatch: true,
      attempts: [],
    },
    nodeError: null,
    cli: null,
    cliError: 'Cannot find the cocos-cli checkout (a directory containing dist/cli.js).',
    engine: { path: null, version: null, revision: null, sdk: null, source: null, attempts: [], problems: [] },
    compatibility: null,
    requiredFiles: [],
    requiredFilesPass: false,
    toolchain: null,
    warnings: [],
    errors: [],
    ok: false,
    cache: 'fresh',
  }
  const noCliFixes = suggestFixes(noCliSnapshot)
  const cliFix = noCliFixes.find((fix) => fix.problem.includes('cocos-cli'))
  const cliRendered = cliFix === undefined ? '' : describeFixLocation(cliFix)
  check(
    'no-cli: a repair step is offered for the missing checkout',
    cliFix !== undefined,
    noCliFixes.map((fix) => fix.problem.slice(0, 40)).join(' ; '),
  )
  check(
    'no-cli: the repair step is guidance, not a runnable command',
    cliFix !== undefined && isRunnableFix(cliFix) === false,
    `runnable=${String(cliFix !== undefined && isRunnableFix(cliFix))}`,
  )
  check(
    'no-cli: the guidance names the profile cordis.patch.yml that holds the config',
    cliRendered.includes('cordis.patch.yml'),
    cliRendered.split('\n')[0],
  )
  check(
    'no-cli: the guidance carries a pasteable cocos4 YAML snippet with both paths',
    cliRendered.includes('- id: cocos4')
    && cliRendered.includes('cliPath:')
    && cliRendered.includes('enginePath:'),
    cliRendered.split('\n').slice(0, 8).join(' / '),
  )
  check(
    'no-cli: the guidance says what each path has to point at',
    cliRendered.includes('dist/cli.js') && cliRendered.includes('bin/.declarations/cc.d.ts'),
    `${cliRendered.includes('dist/cli.js')} / ${cliRendered.includes('bin/.declarations/cc.d.ts')}`,
  )
  check(
    'no-cli: the rendered fix never opens with a bogus `cd … &&`',
    !cliRendered.startsWith('cd ') && !cliRendered.includes('&& set '),
    cliRendered.split('\n')[0]?.slice(0, 80),
  )
  // The guidance has to name the file that actually holds the config, so its
  // cwd is the directory of the profile patch. That path is derived from
  // DSH_PROFILE_DIR / DSH_HOME, never hard-coded.
  const patchPath = profilePatchPath()
  check(
    'no-cli: the guidance is attributed to the directory holding that YAML',
    patchPath !== null && samePath(cliFix?.cwd, dirname(patchPath)),
    `${cliFix?.cwd} vs ${String(patchPath)}`,
  )

  // ── 9b. The snippet names the row that actually exists ───────────────────
  // The loader rejects a row whose `name:` does not match the installed package,
  // so the name is read back out of the profile instead of hardcoded. The row is
  // located by its stable `id`, which is what every patch layer overwrites by.
  const profilePatch = join(PROFILE_DIR, 'cordis.patch.yml')
  writeFileSync(profilePatch, '- id: cocos4\n  name: cocos-tools-fork\n  config:\n    enabled: true\n')
  try {
    const renamed = suggestFixes(noCliSnapshot)
    const renamedFix = renamed.find((fix) => fix.problem.includes('cocos-cli'))
    const renamedRendered = renamedFix === undefined ? '' : describeFixLocation(renamedFix)
    check(
      'no-cli: the snippet names the row the profile actually declares',
      renamedRendered.includes('- id: cocos4') && renamedRendered.includes('name: cocos-tools-fork'),
      renamedRendered.split('\n').filter((line) => line.includes('id:') || line.includes('name:')).join(' / '),
    )
    check(
      'no-cli: the snippet never contradicts the profile with the package name',
      !renamedRendered.includes('name: dsh-cocos-workbench'),
      renamedRendered.split('\n').find((line) => line.includes('name:'))?.trim(),
    )
  } finally {
    rmSync(profilePatch, { force: true })
  }
  // A row that merely shares a name prefix is not ours: the id decides, so a
  // lookalike must not be quoted as if it were this plugin's row.
  writeFileSync(profilePatch, '- id: other\n  name: dsh-cocos-something-else\n  config:\n    enabled: true\n')
  try {
    const neighbour = suggestFixes(noCliSnapshot)
    const neighbourFix = neighbour.find((fix) => fix.problem.includes('cocos-cli'))
    const neighbourRendered = neighbourFix === undefined ? '' : describeFixLocation(neighbourFix)
    check(
      'no-cli: a lookalike row is not mistaken for this plugin',
      neighbourRendered.includes('- id: cocos4') && !neighbourRendered.includes('dsh-cocos-something-else'),
      neighbourRendered.split('\n').slice(0, 3).join(' / '),
    )
  } finally {
    rmSync(profilePatch, { force: true })
  }
  // With no row to read, the name is genuinely unknown: this package's own name is
  // only correct for an unrenamed install, and the loader rejects a row whose
  // name does not match the installed package. So the snippet omits the line and
  // the note tells the user to fill it in rather than inventing one.
  check(
    'no-cli: a profile with no row omits the name line and says how to fill it in',
    cliRendered.includes('- id: cocos4')
    && !cliRendered.includes('name: dsh-cocos-workbench')
    && (cliFix?.note ?? '').includes('omits `name:`')
    && (cliFix?.note ?? '').includes('Fill it in'),
    `${cliRendered.split('\n').slice(0, 3).join(' / ')} :: ${(cliFix?.note ?? '').slice(0, 150)}`,
  )

  // ── 9c. The patch-row writer: YAML quoting, locating, insertion ──────────
  // 写进去的值要让 loader（一个真正的 YAML 解析器）读出同一个字符串，而不只是让本模块自己的
  // 宽松读取器读对。带 YAML 语法字符的路径写成单引号标量（里面唯一的规则：单引号写两遍）；
  // 普通路径保持原样，不给用户的文件平白加引号。
  const patchRowFile = '- id: cocos4\n  name: dsh-cocos-workbench\n  config:\n    enabled: true\n'
  const trickyPaths = [
    ['a path with ` #`', 'D:/cocos #1/cli', "cliPath: 'D:/cocos #1/cli'"],
    ['a path with a single quote', "D:/it's/cli", "cliPath: 'D:/it''s/cli'"],
    ['a path starting with `[`', '[work]/cli', "cliPath: '[work]/cli'"],
    ['a path with `: `', 'D:/a: b/cli', "cliPath: 'D:/a: b/cli'"],
  ]
  for (const [label, value, line] of trickyPaths) {
    writeFileSync(profilePatch, patchRowFile)
    try {
      const result = writePatchRowPaths({ cliPath: value })
      const text = readFileSync(profilePatch, 'utf8')
      check(`9c ${label} is written as a single-quoted YAML scalar and reads back whole`,
        result.written === true && result.row.cliPath === value && text.includes(`\n    ${line}\n`),
        text.split('\n').find((entry) => entry.includes('cliPath')))
    } finally {
      rmSync(profilePatch, { force: true })
    }
  }
  writeFileSync(profilePatch, patchRowFile)
  try {
    const plain = writePatchRowPaths({ cliPath: 'C:\\Program Files\\DSH\\cli' })
    const plainText = readFileSync(profilePatch, 'utf8')
    check('9c an ordinary path is written without quotes',
      plain.written === true && plainText.includes('\n    cliPath: C:\\Program Files\\DSH\\cli\n'),
      plainText.split('\n').find((entry) => entry.includes('cliPath')))
  } finally {
    rmSync(profilePatch, { force: true })
  }

  // 定位：只有 `config:` 的直接子键才是它的值。行一级的同名键、更深一层的同名键都不是。
  writeFileSync(profilePatch, [
    '- id: cocos4',
    '  name: dsh-cocos-workbench',
    '  cliPath: D:/row-level/cli',
    '  config:',
    '    enabled: true',
    '    nested:',
    '      cliPath: D:/nested/cli',
    '  enginePath: D:/row-level/engine',
    '',
  ].join('\n'))
  try {
    const located = readPatchRowPaths()
    check('9c a row-level or nested key of the same name is not read as the config value',
      located.exists === true && located.cliPath === null && located.enginePath === null,
      JSON.stringify(located))
    const inserted = writePatchRowPaths({ cliPath: 'D:/real/cli' })
    const patchLines = readFileSync(profilePatch, 'utf8').split('\n')
    check('9c a new key is inserted after the whole child subtree, not inside a nested key',
      inserted.written === true
        && patchLines.indexOf('    cliPath: D:/real/cli') === patchLines.indexOf('      cliPath: D:/nested/cli') + 1
        && patchLines.includes('  enginePath: D:/row-level/engine'),
      patchLines.join(' | '))
    check('9c the inserted key is read back as the config value',
      readPatchRowPaths().cliPath === 'D:/real/cli',
      JSON.stringify(readPatchRowPaths()))
  } finally {
    rmSync(profilePatch, { force: true })
  }

  // ── 9d. 手搭的快照没有和真实快照漂移 ─────────────────────────────────────
  // 9、10 两组喂给建议层的是手搭的快照。真实快照的形状一变（字段改名、嵌套换层），替身
  // 还停在旧形状上，建议层对着它恒绿。这里拿解析器真正产出的快照，逐字段核对手搭的那一份：
  // 手搭的每个字段在真实快照上都要在，且类型对得上（null 与对象互算兼容——同一字段在不同
  // 机器上一边是「找到了」一边是「没找到」）。
  const realSnapshot = await resolveEnvironment({ projectPath: PROJECT, refresh: true, timeoutMs: 30_000 })
  const shapeDrift = (handBuilt, real, path = '') => {
    const drift = []
    for (const [key, value] of Object.entries(handBuilt)) {
      const at = path === '' ? key : `${path}.${key}`
      if (!(key in real)) {
        drift.push(`${at} (missing on the real snapshot)`)
        continue
      }
      const actual = real[key]
      const bothObjects = value !== null && actual !== null
        && typeof value === 'object' && typeof actual === 'object' && !Array.isArray(value) && !Array.isArray(actual)
      if (bothObjects) {
        drift.push(...shapeDrift(value, actual, at))
        continue
      }
      if (value !== null && actual !== null && typeof value !== typeof actual) drift.push(`${at} (${typeof value} vs ${typeof actual})`)
    }
    return drift
  }
  const noCliDrift = shapeDrift(noCliSnapshot, realSnapshot)
  check('9d the hand-built no-CLI snapshot still has the real snapshot shape (no field drifted)',
    noCliDrift.length === 0, noCliDrift.join('; ') || 'no drift')
  // 建议层对真实快照也不能出错：这台机器上环境是什么样就是什么样，只要求「不抛、给回数组」。
  const realFixes = suggestFixes(realSnapshot)
  check('9d the fix layer answers a real resolver snapshot without throwing',
    Array.isArray(realFixes) && realFixes.every((fix) => typeof fix.problem === 'string'),
    `${realFixes.length} fix(es): ${realFixes.map((fix) => fix.problem.slice(0, 50)).join(' | ') || '(none)'}`)

  // ── 10. Fix shape: CLI found, engine missing ─────────────────────────────
  // Same reasoning: on this machine `<cli>/config.local.json` always supplies an
  // engine, so the "engine half is missing" state is asserted at the suggestion
  // layer with the real CLI root in place.
  const noEngineSnapshot = {
    ...noCliSnapshot,
    cli: {
      root: CLI_ROOT,
      script: join(CLI_ROOT, 'dist', 'cli.js'),
      version: '0.2.0-beta.2',
      source: 'plugin-sibling',
      configLocal: { path: join(CLI_ROOT, 'config.local.json'), present: true, enginePath: null },
      attempts: [],
    },
    cliError: null,
  }
  const noEngineFixes = suggestFixes(noEngineSnapshot)
  // 9d 的另一半：这份手搭的快照也要和真实快照对得上（见 9d）。
  const noEngineDrift = shapeDrift(noEngineSnapshot, realSnapshot)
  check('9d the hand-built no-engine snapshot still has the real snapshot shape (no field drifted)',
    noEngineDrift.length === 0, noEngineDrift.join('; ') || 'no drift')
  const engineFix = noEngineFixes.find((fix) => fix.problem.includes('Engine SDK'))
  const engineRendered = engineFix === undefined ? '' : describeFixLocation(engineFix)
  check(
    'no-engine: a repair step is offered for the missing engine',
    engineFix !== undefined,
    noEngineFixes.map((fix) => fix.problem.slice(0, 40)).join(' ; '),
  )
  check(
    'no-engine: the repair step is guidance that names enginePath',
    engineFix !== undefined && isRunnableFix(engineFix) === false && engineRendered.includes('enginePath:'),
    `runnable=${String(engineFix !== undefined && isRunnableFix(engineFix))}`,
  )
  check(
    'no-engine: the guidance does not re-litigate cliPath',
    !engineRendered.includes('cliPath:') && engineRendered.includes('already resolved'),
    engineRendered.split('\n')[0]?.slice(0, 90),
  )
  check(
    'no-engine: the guidance still names the profile cordis.patch.yml',
    engineRendered.includes('cordis.patch.yml'),
    engineRendered.split('\n')[0]?.slice(0, 90),
  )
  check(
    'no-engine: an empty probe list is explained instead of printed as `probed: `',
    engineFix !== undefined && !/Probed:\s*$/.test(engineFix.note ?? '') && (engineFix.note ?? '').includes('Nothing engine-shaped'),
    engineFix?.note?.slice(0, 100),
  )

  // ── 11. The resolver explains an empty engine probe list ─────────────────
  // With no CLI and no explicit enginePath there is genuinely nothing to probe.
  // The old error read `… probed: ` and stopped, which looks like a bug.
  // 「找不到 CLI」这个前提要造出来：装了引擎的机器上固定安装根就能回答 CLI，上面那句
  // resolve 照样找到一整套环境，根本不报错。所以这一段把 DSH_DATA_ROOT 指到一个空目录。
  const savedDataRootForProbe = process.env.DSH_DATA_ROOT
  process.env.DSH_DATA_ROOT = join(scratch, 'no-install-root')
  resetInstallRootCache()
  let noCliEnv
  try {
    noCliEnv = await resolveEnvironment({
      projectPath: PROJECT,
      pluginRoot: join(scratch, 'plugin-nowhere'),
      refresh: true,
    })
  } finally {
    if (savedDataRootForProbe === undefined) delete process.env.DSH_DATA_ROOT
    else process.env.DSH_DATA_ROOT = savedDataRootForProbe
    resetInstallRootCache()
    // 「什么都找不到」的快照不能留给后面的段落。
    clearEnvironmentCache()
  }
  const engineError = (noCliEnv.errors ?? []).find((error) => error.includes('Engine SDK'))
  check(
    'empty-probe: the engine error never ends in a bare `probed: `',
    engineError !== undefined && !/probed:\s*$/.test(engineError) && !engineError.endsWith('probed: '),
    engineError?.slice(-120),
  )
  check(
    'empty-probe: the engine error names the CLI dependency instead',
    engineError !== undefined && engineError.includes('cliPath first'),
    engineError?.slice(-120),
  )

  // ── 11b. Probe rows stay the debugging surface ───────────────────────────
  // A rejected candidate is only actionable if the report says *which* path was
  // tried and *why* it lost, so the rows are asserted as a pair: a bad
  // `cliPath` must appear as a failed row with a reason, and the conventional
  // sibling that then answered must appear next to it.
  const badCheckout = join(scratch, 'no-such-checkout')
  const probeDoctor = await runDoctor({ projectPath: PROJECT, cliPath: badCheckout })
  const probeRows = probeDoctor.value?.probes ?? []
  const rejectedRow = probeRows.find((probe) => samePath(probe.candidate, badCheckout))
  check(
    'probes: a rejected candidate is listed with the reason it lost',
    rejectedRow !== undefined
    && rejectedRow.ok === false
    && typeof rejectedRow.reason === 'string'
    && rejectedRow.reason.length > 0
    && rejectedRow.label === 'config.cliPath',
    `${rejectedRow?.label} ok=${String(rejectedRow?.ok)} reason=${String(rejectedRow?.reason).slice(0, 80)}`,
  )
  check(
    'probes: the candidate that did answer is listed too, so the pair reads end to end',
    probeRows.some((probe) => probe.ok === true)
    && probeRows.every(
      (probe) => typeof probe.label === 'string'
        && typeof probe.candidate === 'string'
        && (probe.ok === true || (typeof probe.reason === 'string' && probe.reason.length > 0)),
    ),
    `${probeRows.length} rows: ${probeRows.map((probe) => `${probe.label}:${probe.ok}`).join(', ')}`,
  )

  // ── 12. The two fix kinds stay distinguishable end to end ────────────────
  // `runnable` is what the model branches on, so it must come from the same fact
  // the renderer uses (`argv` present), not from a guess about the text.
  const healthySnapshot = await resolveEnvironment({ projectPath: PROJECT, refresh: true })
  const healthyRunnable = healthySnapshot.fixes.filter(isRunnableFix)
  const healthyGuidance = healthySnapshot.fixes.filter((fix) => !isRunnableFix(fix))
  check(
    'fix-kinds: every runnable fix renders with a cd prefix',
    healthyRunnable.length > 0 && healthyRunnable.every((fix) => describeFixLocation(fix).startsWith('cd ')),
    `${healthyRunnable.length} runnable / ${healthyGuidance.length} guidance`,
  )
  check(
    'fix-kinds: every guidance fix renders without a cd prefix',
    healthyGuidance.every((fix) => !describeFixLocation(fix).startsWith('cd ')),
    healthyGuidance.map((fix) => describeFixLocation(fix).split('\n')[0].slice(0, 50)).join(' ; ') || '(none)',
  )

  // ── 22. cocos_configure_env writes both files and re-probes ─────────────
  // The durable answer is the patch row, but it only takes effect on the next
  // profile load. So the tool writes the profile-local override as well, and the
  // check that matters is the one at the end: after a single call, a *fresh*
  // resolution must already answer with the new path. Both fixtures are
  // throwaway checkouts, so "found" cannot be the plugin's sibling layout.
  const cfgCli = join(scratch, 'cfg-cli')
  const cfgEngine = join(scratch, 'cfg-engine')
  mkdirSync(join(cfgCli, 'dist'), { recursive: true })
  writeFileSync(join(cfgCli, 'package.json'), JSON.stringify({ name: 'cocos-cli', version: '0.2.0-beta.7' }))
  writeFileSync(join(cfgCli, 'dist', 'cli.js'), 'process.exitCode = 1\n')
  mkdirSync(cfgEngine, { recursive: true })
  writeFileSync(join(cfgEngine, 'package.json'), JSON.stringify({ name: 'cocos-creator', version: '4.0.0-beta.7' }))
  const cfgPatch = join(PROFILE_DIR, 'cordis.patch.yml')
  const cfgLocal = localOverridesPath()
  writeFileSync(cfgPatch, '- id: cocos4\n  name: dsh-cocos-workbench\n  config:\n    enabled: true\n')
  try {
    const configured = await withPlugin({ projectPath: PROJECT }, async (ctx) =>
      callTool(ctx, 'cocos_configure_env', { cliPath: cfgCli, enginePath: cfgEngine }))
    check(
      'configure: the call succeeds and reports both files written',
      configured.value?.ok === true
      && configured.value?.written?.localFile === 'yes'
      && configured.value?.written?.patchFile === 'yes',
      JSON.stringify(configured.value?.written),
    )
    check(
      'configure: nothing is shadowed when the row was writable',
      configured.value?.shadowedBy === null,
      String(configured.value?.shadowedBy),
    )
    check(
      'configure: the same call already answers with the new paths',
      samePath(configured.value?.env?.cli?.path, cfgCli)
      && configured.value?.env?.cli?.source === 'local-override'
      && samePath(configured.value?.env?.engine?.path, cfgEngine)
      && configured.value?.env?.engine?.source === 'local-override',
      `${configured.value?.env?.cli?.source} / ${configured.value?.env?.engine?.source}`,
    )
    check(
      'configure: the local override carries the values and their shadow',
      cfgLocal !== null
      && existsSync(cfgLocal)
      && JSON.parse(readFileSync(cfgLocal, 'utf8')).schemaVersion === 1
      && samePath(JSON.parse(readFileSync(cfgLocal, 'utf8')).cliPath, cfgCli)
      && samePath(JSON.parse(readFileSync(cfgLocal, 'utf8')).shadow?.cliPath, cfgCli),
      cfgLocal === null ? 'no profile' : readFileSync(cfgLocal, 'utf8').replaceAll('\n', ' ').slice(0, 160),
    )
    const rowAfterConfigure = readPatchRowPaths()
    check(
      'configure: the patch row holds the same two paths',
      rowAfterConfigure.exists === true
      && samePath(rowAfterConfigure.cliPath, cfgCli)
      && samePath(rowAfterConfigure.enginePath, cfgEngine),
      JSON.stringify(rowAfterConfigure),
    )
    check(
      'configure: the patch file keeps the row it edited and its other keys',
      readFileSync(cfgPatch, 'utf8').includes('name: dsh-cocos-workbench')
      && readFileSync(cfgPatch, 'utf8').includes('    enabled: true'),
      readFileSync(cfgPatch, 'utf8').replaceAll('\n', ' / ').slice(0, 160),
    )

    // ── 23. A hand edit of the row retires the local override ──────────────
    // The local file is a mirror, never a second opinion: once the row moves, the
    // row is the newer answer and the mirror must delete itself instead of
    // quietly winning. This is the whole reason the shadow field exists.
    const cfgCli2 = join(scratch, 'cfg-cli-2')
    mkdirSync(join(cfgCli2, 'dist'), { recursive: true })
    writeFileSync(join(cfgCli2, 'package.json'), JSON.stringify({ name: 'cocos-cli', version: '0.2.0-beta.8' }))
    writeFileSync(join(cfgCli2, 'dist', 'cli.js'), 'process.exitCode = 1\n')
    writeFileSync(
      cfgPatch,
      `- id: cocos4\n  name: dsh-cocos-workbench\n  config:\n    enabled: true\n    cliPath: ${cfgCli2}\n    enginePath: ${cfgEngine}\n`,
    )
    clearEnvironmentCache()
    const afterHandEdit = await resolveEnvironment({ projectPath: PROJECT, refresh: true })
    check(
      'superseded: the local override is deleted once the row was edited',
      cfgLocal !== null && !existsSync(cfgLocal),
      cfgLocal === null ? 'no profile' : `exists=${String(existsSync(cfgLocal))}`,
    )
    check(
      'superseded: the report says the row won, instead of dropping the file silently',
      afterHandEdit.warnings.some((warning) => warning.includes('superseded') || warning.includes('edited by hand')),
      afterHandEdit.warnings.join(' | ').slice(0, 200),
    )
    check(
      'superseded: the edited row is what the next load will read',
      samePath(readPatchRowPaths().cliPath, cfgCli2),
      String(readPatchRowPaths().cliPath),
    )

    // ── 24. cocos_find_env validates exactly what it was handed ────────────
    // No walk, no scan: one real checkout and one empty directory must produce
    // one acceptance and one refusal that names the missing marker file.
    const emptyDir = join(scratch, 'not-a-checkout')
    mkdirSync(emptyDir, { recursive: true })
    const found = await withPlugin({ projectPath: PROJECT }, async (ctx) =>
      callTool(ctx, 'cocos_find_env', { candidates: [cfgCli, emptyDir], kind: 'cli' }))
    check(
      'find-env: the real checkout is accepted as a candidate',
      found.value?.ok === true
      && (found.value?.found ?? []).some((entry) => entry.kind === 'cli'
        && samePath(entry.path, cfgCli)
        && entry.matchedBy === 'candidate'),
      JSON.stringify(found.value?.found),
    )
    check(
      'find-env: the empty directory is refused with the marker it lacks',
      (found.value?.rejected ?? []).some((entry) => samePath(entry.candidate, emptyDir)
        && entry.kind === 'cli'
        && entry.reason === 'dist/cli.js not found'),
      JSON.stringify(found.value?.rejected),
    )
    // A user who pastes the *parent* of the checkouts is the common case, so the
    // fixed subdirectory names are tested too — and only those names, not a walk.
    const parentRoot = join(scratch, 'parent-root')
    const parentCli = join(parentRoot, FIXED_CLI_DIR)
    mkdirSync(join(parentCli, 'dist'), { recursive: true })
    writeFileSync(join(parentCli, 'package.json'), JSON.stringify({ name: 'cocos-cli', version: '0.2.0-beta.7' }))
    writeFileSync(join(parentCli, 'dist', 'cli.js'), 'process.exitCode = 1\n')
    const parentLookup = await withPlugin({ projectPath: PROJECT }, async (ctx) =>
      callTool(ctx, 'cocos_find_env', { candidates: [parentRoot], kind: 'cli' }))
    check(
      'find-env: a parent directory is resolved through its fixed subdirectory',
      (parentLookup.value?.found ?? []).some((entry) => entry.kind === 'cli'
        && samePath(entry.path, parentCli)
        && entry.matchedBy === 'candidate-child'),
      JSON.stringify(parentLookup.value?.found),
    )

    // ── 25. An unwritable row still leaves a working answer ────────────────
    // A read-only profile is the normal state on a locked-down machine, and it
    // must not make the tool useless: the local override still carries the value,
    // and the report has to say that the row did not move.
    writeFileSync(cfgPatch, '- id: cocos4\n  name: dsh-cocos-workbench\n  config:\n    enabled: true\n')
    chmodSync(cfgPatch, 0o444)
    let readOnlyResult
    try {
      readOnlyResult = await withPlugin({ projectPath: PROJECT }, async (ctx) =>
        callTool(ctx, 'cocos_configure_env', { cliPath: cfgCli2 }))
    } finally {
      chmodSync(cfgPatch, 0o666)
    }
    check(
      'read-only row: the patch write is reported as failed, not hidden',
      readOnlyResult?.value?.written?.patchFile === 'failed',
      JSON.stringify(readOnlyResult?.value?.written),
    )
    check(
      'read-only row: shadowedBy names the row that did not move',
      typeof readOnlyResult?.value?.shadowedBy === 'string'
      && readOnlyResult.value.shadowedBy.includes('cordis.patch.yml'),
      String(readOnlyResult?.value?.shadowedBy).slice(0, 160),
    )
    check(
      'read-only row: the local override still answers in this session',
      samePath(readOnlyResult?.value?.env?.cli?.path, cfgCli2)
      && readOnlyResult?.value?.env?.cli?.source === 'local-override',
      `${readOnlyResult?.value?.env?.cli?.source} at ${readOnlyResult?.value?.env?.cli?.path}`,
    )
    // ── 26. 兼容性校验在写入之前：不通过就一个字节都不写 ─────────────────
    // 以前是先写两份文件、再重探测，`compatibilityPassed` 只用来算输出字段——一个
    // CLI 明确不支持的引擎版本照样被写进 profile，之后的构建才失败。现在写之前先按
    // 「将要生效的合并值」探一遍：引擎版本已知、且不在 CLI 支持范围内 → 拒绝，两份文件
    // 一个字节都不动。fixture 引擎写 3.8.7（Creator 3.x），内置策略是 ~4.0.0。
    const cfgEngineBad = join(scratch, 'cfg-engine-3-8')
    mkdirSync(cfgEngineBad, { recursive: true })
    writeFileSync(join(cfgEngineBad, 'package.json'), JSON.stringify({ name: 'cocos-creator', version: '3.8.7' }))
    const patchBeforeRefusal = readFileSync(cfgPatch, 'utf8')
    const localBeforeRefusal = cfgLocal !== null && existsSync(cfgLocal) ? readFileSync(cfgLocal, 'utf8') : null
    const backupsBefore = readdirSync(PROFILE_DIR).filter((name) => name.includes('.bak-')).length
    const incompatible = await withPlugin({ projectPath: PROJECT }, async (ctx) =>
      callTool(ctx, 'cocos_configure_env', { enginePath: cfgEngineBad }))
    check(
      'incompatible: the call is refused before anything is written',
      incompatible.value?.ok === false
      && incompatible.value?.written?.localFile === 'skipped'
      && incompatible.value?.written?.patchFile === 'skipped',
      JSON.stringify(incompatible.value?.written),
    )
    check(
      'incompatible: the message names the engine version and the supported range',
      String(incompatible.value?.message).includes('3.8.7')
      && String(incompatible.value?.message).includes('Nothing was written')
      && String(incompatible.value?.message).includes('~4.0.0'),
      String(incompatible.value?.message).split('\n').slice(0, 3).join(' / ').slice(0, 220),
    )
    const backupsAfter = readdirSync(PROFILE_DIR).filter((name) => name.includes('.bak-')).length
    check(
      'incompatible: neither file changed and no backup was created',
      readFileSync(cfgPatch, 'utf8') === patchBeforeRefusal
      && (localBeforeRefusal === null
        ? cfgLocal === null || !existsSync(cfgLocal)
        : cfgLocal !== null && existsSync(cfgLocal) && readFileSync(cfgLocal, 'utf8') === localBeforeRefusal)
      && backupsAfter === backupsBefore,
      `patch unchanged=${readFileSync(cfgPatch, 'utf8') === patchBeforeRefusal}; backups ${backupsBefore} → ${backupsAfter}`,
    )
    check(
      'incompatible: the report still shows the engine it judged',
      incompatible.value?.env?.engine?.version === '3.8.7'
      && samePath(incompatible.value?.env?.engine?.path, cfgEngineBad)
      && incompatible.value?.env?.compatibilityPassed === false,
      JSON.stringify(incompatible.value?.env?.engine),
    )
    // 正对照：同一个调用换成受支持的引擎就写得进去，证明上面拦住的是兼容性而不是别的东西。
    const compatible = await withPlugin({ projectPath: PROJECT }, async (ctx) =>
      callTool(ctx, 'cocos_configure_env', { enginePath: cfgEngine }))
    check(
      'compatible engine: the same call writes and re-probes as before',
      compatible.value?.ok === true
      && compatible.value?.written?.localFile === 'yes'
      && compatible.value?.env?.engine?.version === '4.0.0-beta.7'
      && samePath(compatible.value?.env?.engine?.path, cfgEngine),
      JSON.stringify(compatible.value?.env?.engine),
    )

    // ── 27. pendingOverride：按「将要生效的值」探测，且不污染进程缓存 ────────
    clearEnvironmentCache()
    const cachedBefore = await resolveEnvironment({ projectPath: PROJECT, refresh: true })
    const pending = await resolveEnvironment({
      projectPath: PROJECT,
      refresh: true,
      pendingOverride: { cliPath: cfgCli, enginePath: cfgEngineBad },
    })
    check(
      'pending override: the preview resolves the values it was handed, not the file',
      samePath(pending.cli?.root, cfgCli)
      && samePath(pending.engine.path, cfgEngineBad)
      && pending.cli?.source === 'local-override'
      && pending.engine.source === 'local-override'
      && pending.engine.version === '3.8.7',
      `${pending.cli?.source} at ${pending.cli?.root}; engine ${pending.engine.version}`,
    )
    check(
      'pending override: the incompatible engine is exactly what the resolver flags',
      pending.errors.some((error) => error.includes('3.8.7') && error.includes('supported range')),
      pending.errors.join(' | ').slice(0, 200),
    )
    const cachedAfter = await resolveEnvironment({ projectPath: PROJECT })
    check(
      'pending override: the process cache still holds the pre-call answer',
      cachedAfter.cache === 'cached'
      && samePath(cachedAfter.cli?.root, cachedBefore.cli?.root)
      && samePath(cachedAfter.engine.path, cachedBefore.engine.path),
      `${cachedAfter.cache}: ${cachedAfter.cli?.root} / ${cachedAfter.engine.path}`,
    )
    const cleared = await resolveEnvironment({
      projectPath: PROJECT,
      refresh: true,
      pendingOverride: { cliPath: null, enginePath: null },
    })
    check(
      'pending override: null falls through to the row and the other candidates',
      cleared.cli?.source !== 'local-override' && cleared.engine.source !== 'local-override',
      `${cleared.cli?.source} / ${cleared.engine.source}`,
    )

    // ── 28. 回滚用的本地文件快照：恢复成原字节，原先没有文件就删掉 ──────────
    if (typeof envConfig.snapshotLocalOverrides !== 'function' || typeof envConfig.restoreLocalOverrides !== 'function') {
      check(
        'rollback: the local override snapshot restores the exact previous bytes',
        false,
        'snapshotLocalOverrides/restoreLocalOverrides are not exported from lib/env/env-config.js',
      )
    } else if (cfgLocal !== null) {
      const present = envConfig.snapshotLocalOverrides()
      writeFileSync(cfgLocal, '{"schemaVersion":1,"cliPath":null,"enginePath":null,"shadow":null}\n')
      const restored = envConfig.restoreLocalOverrides(present)
      check(
        'rollback: the local override snapshot restores the exact previous bytes',
        restored.restored === true && readFileSync(cfgLocal).equals(present.bytes),
        `restored=${restored.restored}; ${restored.reason ?? 'no reason'}`,
      )
      rmSync(cfgLocal, { force: true })
      const absent = envConfig.snapshotLocalOverrides()
      writeFileSync(cfgLocal, '{}\n')
      const dropped = envConfig.restoreLocalOverrides(absent)
      check(
        'rollback: a file that did not exist before the call is removed again',
        absent.bytes === null && dropped.restored === true && !existsSync(cfgLocal),
        `absent bytes=${String(absent.bytes)}; exists=${existsSync(cfgLocal)}`,
      )
    }
  } finally {
    // Later scenarios assert the fixed install root answers with nothing
    // configured, so this scenario must leave no override and no row behind.
    if (cfgLocal !== null) rmSync(cfgLocal, { force: true })
    rmSync(cfgPatch, { force: true })
    clearEnvironmentCache()
  }

  // ── 20. The fixed install root answers without any configuration ─────────
  // The product-level layout keeps both halves in one place, so a machine that
  // was set up that way needs no per-project paths at all. The fixture uses the
  // exported directory names, so the assertion fails if either constant moves.
  const fixedRoot = join(scratch, 'install-root')
  const fixedCli = join(fixedRoot, FIXED_CLI_DIR)
  const fixedEngine = join(fixedRoot, FIXED_ENGINE_DIR)
  mkdirSync(join(fixedCli, 'dist'), { recursive: true })
  writeFileSync(
    join(fixedCli, 'package.json'),
    JSON.stringify({ name: 'cocos-cli', version: '0.2.0-beta.9' }),
  )
  writeFileSync(join(fixedCli, 'dist', 'cli.js'), 'process.exitCode = 1\n')
  mkdirSync(fixedEngine, { recursive: true })
  writeFileSync(
    join(fixedEngine, 'package.json'),
    JSON.stringify({ name: 'cocos-creator', version: '4.0.0-beta.9' }),
  )
  // Nothing configured: the plugin config still carries whatever the previous
  // scenario installed, and "found without a configured path" has to mean it.
  configureEnvironmentDefaults({ projectPath: PROJECT })
  const savedDataRoot = process.env.DSH_DATA_ROOT
  process.env.DSH_DATA_ROOT = fixedRoot
  resetInstallRootCache()
  try {
    const fixedEnv = await resolveEnvironment({
      projectPath: PROJECT,
      pluginRoot: join(scratch, 'plugin-nowhere'),
      refresh: true,
    })
    check(
      'fixed-root: the CLI is found under the install root, with nothing configured',
      fixedEnv.cli !== null
      && samePath(fixedEnv.cli.root, fixedCli)
      && fixedEnv.cli.source === 'fixed-root',
      `${fixedEnv.cli?.source} at ${fixedEnv.cli?.root}`,
    )
    check(
      'fixed-root: the engine is found under the same root',
      fixedEnv.engine.path !== null
      && samePath(fixedEnv.engine.path, fixedEngine)
      && fixedEnv.engine.source === 'fixed-root',
      `${fixedEnv.engine.source} at ${fixedEnv.engine.path}`,
    )
    check(
      'fixed-root: the root is reported as present and attributed to the env',
      fixedEnv.installRoot.exists === true
      && samePath(fixedEnv.installRoot.path, fixedRoot)
      && fixedEnv.installRoot.scope === 'env',
      JSON.stringify(fixedEnv.installRoot),
    )
    check(
      'fixed-root: the probe rows name the stage that answered',
      fixedEnv.cliAttempts.some((row) => row.phase === 'fixed-root' && row.ok === true)
      && fixedEnv.engine.attempts.some((row) => row.phase === 'fixed-root' && row.ok === true),
      fixedEnv.cliAttempts
        .filter((row) => row.phase === 'fixed-root')
        .map((row) => `${row.label}:ok=${row.ok}`)
        .join(', '),
    )
  } finally {
    if (savedDataRoot === undefined) delete process.env.DSH_DATA_ROOT
    else process.env.DSH_DATA_ROOT = savedDataRoot
    resetInstallRootCache()
  }

  // ── 21. The install root is reported even when it does not exist ─────────
  // The path is what a repair instruction needs: "put the checkout here" is
  // actionable, "nothing found" is not. Enumeration is the expensive part, so it
  // must stay off while the env names the root, and the answer must be memoized.
  const missingRoot = join(scratch, 'no-install-root')
  process.env.DSH_DATA_ROOT = missingRoot
  resetInstallRootCache()
  try {
    const described = describeInstallRoot()
    check(
      'install-root: a missing root still names where the halves belong',
      described.exists === false
      && samePath(described.path, join(missingRoot, 'DSH-Data', 'cocos')),
      JSON.stringify(described),
    )
    const firstLookup = resolveInstallRoot()
    const secondLookup = resolveInstallRoot()
    check(
      'install-root: the answer is memoized for the process',
      firstLookup === secondLookup,
      `exists=${firstLookup.exists} enumerated=${firstLookup.enumerated}`,
    )
    check(
      'install-root: naming it through the env means no drive is enumerated',
      firstLookup.enumerated === false && firstLookup.scope === 'env',
      JSON.stringify(firstLookup),
    )
    const rootDoctor = await runDoctor({
      projectPath: PROJECT,
      cliPath: CLI_ROOT,
      enginePath: ENGINE_ROOT,
    })
    const segment = rootDoctor.value?.installRoot
    check(
      'install-root: cocos_doctor exposes the whole segment',
      segment !== undefined
      && typeof segment.path === 'string'
      && segment.exists === false
      && segment.scope === 'env'
      && typeof segment.enumerated === 'boolean'
      && (process.platform === 'win32'
        ? typeof segment.drive === 'string' && /^[A-Z]$/.test(segment.drive)
        : segment.drive === undefined),
      JSON.stringify(segment),
    )
    check(
      'install-root: a configured CLI and engine never reach the fixed root',
      (rootDoctor.value?.probes ?? []).every((row) => row.phase !== 'fixed-root'),
      (rootDoctor.value?.probes ?? [])
        .filter((row) => row.phase === 'fixed-root')
        .map((row) => row.label)
        .join(', ') || 'no fixed-root rows',
    )
  } finally {
    if (savedDataRoot === undefined) delete process.env.DSH_DATA_ROOT
    else process.env.DSH_DATA_ROOT = savedDataRoot
    resetInstallRootCache()
  }

  // A fully configured machine must never pay for the drive enumeration: on this
  // host nothing lives at a drive install root, so an enumeration that ran would
  // report `enumerated: true` here.
  //
  // Note what this asserts, because it is narrower than it looks: it is about an
  // *already resolved* environment, i.e. the case where both halves were named
  // explicitly and the drives therefore cannot change the answer. It does not say
  // the preferred drive exists here (this host does happen to have D:/, but the
  // assertion would still hold on a host that does not, since the configured CLI
  // and engine short-circuit the lookup either way). The switched-drive cases are
  // exercised deliberately in scenario 22 below; the rule itself, `pickInstallDrive`,
  // has its own suite in `scripts/verify-install-root.mjs`.
  const configuredEnv = await resolveEnvironment({
    projectPath: PROJECT,
    cliPath: CLI_ROOT,
    enginePath: ENGINE_ROOT,
    refresh: true,
  })
  check(
    'install-root: a resolved environment never enumerates drives',
    configuredEnv.installRoot.enumerated === false,
    JSON.stringify(configuredEnv.installRoot),
  )

  // The other half of that rule: once nothing is configured, the drives are the
  // last thing left, and they are consulted exactly once per process.
  // 装在首选盘上的机器根本不用枚举（首选根直接命中），只有首选根不存在时才去问别的盘。两
  // 种机器上各自的正确答案不同，按前提分支断言。
  delete process.env.DSH_DATA_ROOT
  resetInstallRootCache()
  try {
    const lastResort = resolveInstallRoot()
    const preferredInstalled = process.platform === 'win32' && existsSync(`${PREFERRED_DRIVE}:/DSH-Data/cocos`)
    check(
      'install-root: with nothing configured the preferred drive answers without enumeration when installed, otherwise the drives are consulted',
      process.platform === 'win32'
        ? lastResort.scope === 'drive' && lastResort.enumerated === !preferredInstalled
        : lastResort.scope === 'home',
      `preferredInstalled=${String(preferredInstalled)} ${JSON.stringify(lastResort)}`,
    )
    check(
      'install-root: the enumeration is not repeated on the next call',
      resolveInstallRoot() === lastResort,
      JSON.stringify(lastResort),
    )
  } finally {
    if (savedDataRoot !== undefined) process.env.DSH_DATA_ROOT = savedDataRoot
    resetInstallRootCache()
  }

  // ── 22. The preferred drive is missing: the root moves instead of lying ────
  // The bug this repairs: the install root was spelled `D:/DSH-Data/cocos`
  // unconditionally, so on a machine without a `D:` the agent was told to create
  // a directory on a drive that does not exist and every repair instruction was
  // dead on arrival. The switch is exercised through the *real* resolver, with
  // `fs.statSync` answering from a virtual tree (`withFakeDrives` above): the
  // preferred drive is physically present on this host, so this is the only way
  // to observe what the code does without it.
  //
  // NOTE: the assertions here are additive. Scenario 21 above still pins the
  // env-scope behaviour, and the configured-environment rule after it still pins
  // "no enumeration when both halves are named".
  delete process.env.DSH_DATA_ROOT
  clearEnvironmentCache()
  resetInstallRootCache()
  try {
    // (a) No D:, C: present, nothing installed anywhere yet.
    const switched = await withFakeDrives([`C:/`], async () => {
      resetInstallRootCache()
      return { described: describeInstallRoot(), resolved: resolveInstallRoot() }
    })

    check(
      'switched-root: without the preferred drive the root moves to the first drive that exists',
      switched.described.drive === 'C'
      && samePath(switched.described.path, 'C:/DSH-Data/cocos')
      && switched.described.scope === 'drive',
      JSON.stringify(switched.described),
    )
    check(
      'switched-root: the move is reported as an enumeration, so the client can explain it',
      switched.described.enumerated === true,
      JSON.stringify(switched.described),
    )
    check(
      'switched-root: the moved-to directory does not exist, so the instruction is to create it',
      switched.described.exists === false,
      JSON.stringify(switched.described),
    )
    check(
      'switched-root: the resolver agrees with the described root when nothing is installed',
      samePath(switched.resolved.path, switched.described.path)
      && switched.resolved.drive === switched.described.drive,
      `${JSON.stringify(switched.resolved)} vs ${JSON.stringify(switched.described)}`,
    )

    // (b) A whole toolchain still wins over the switched location: the switch picks
    // where a *new* install goes, it does not hide an install that already exists.
    const elsewhere = await withFakeDrives(['C:/', 'E:/', 'E:/DSH-Data/cocos'], async () => {
      resetInstallRootCache()
      return { described: describeInstallRoot(), resolved: resolveInstallRoot() }
    })
    check(
      'switched-root: an install that already exists on another drive is still found',
      elsewhere.resolved.exists === true
      && elsewhere.resolved.drive === 'E'
      && samePath(elsewhere.resolved.path, 'E:/DSH-Data/cocos'),
      JSON.stringify(elsewhere.resolved),
    )
    check(
      'switched-root: the described root still names the drive to create on, not the found one',
      elsewhere.described.drive === 'C'
      && samePath(elsewhere.described.path, 'C:/DSH-Data/cocos'),
      JSON.stringify(elsewhere.described),
    )
    check(
      'switched-root: drive and path never disagree after a switch',
      [switched.described, switched.resolved, elsewhere.described, elsewhere.resolved]
        .every((entry) => entry.drive === (/^([A-Za-z]):/.exec(entry.path)?.[1] ?? '').toUpperCase()),
      [switched.described, switched.resolved, elsewhere.described, elsewhere.resolved]
        .map((entry) => `${entry.drive}:${entry.path}`)
        .join(' | '),
    )

    // (c) The whole diagnostic report follows the switch, not just the env layer:
    // `cocos_doctor` is what an agent reads, so its installRoot segment — and the
    // message that quotes the root — have to name the drive it can actually use.
    const switchedDoctor = await withFakeDrives([`C:/`], async () => {
      resetInstallRootCache()
      return runDoctor({ projectPath: PROJECT })
    })
    check(
      'switched-root: cocos_doctor reports the switched root, not the preferred one',
      switchedDoctor.value?.installRoot?.drive === 'C'
      && samePath(switchedDoctor.value?.installRoot?.path, 'C:/DSH-Data/cocos')
      && switchedDoctor.value?.installRoot?.enumerated === true,
      JSON.stringify(switchedDoctor.value?.installRoot),
    )
    check(
      'switched-root: the guidance quotes the switched root, so the repair is runnable',
      switchedDoctor.text.includes('C:\\DSH-Data\\cocos')
      && !switchedDoctor.text.includes('D:\\DSH-Data\\cocos'),
      (switchedDoctor.text.split('\n').find((line) => line.includes('DSH-Data')) ?? '(no line mentions DSH-Data)').slice(0, 160),
    )

    // (d) The untouched case, through the same seam: with the preferred drive
    // present the reported root is exactly the pre-fix path and nothing is
    // enumerated. This is the control that keeps the fix from being a behaviour
    // change on healthy machines.
    const untouched = await withFakeDrives([`${PREFERRED_DRIVE}:/`], async () => {
      resetInstallRootCache()
      return describeInstallRoot()
    })
    check(
      'switched-root: with the preferred drive present the path and the flag are unchanged',
      untouched.drive === PREFERRED_DRIVE
      && samePath(untouched.path, `${PREFERRED_DRIVE}:/DSH-Data/cocos`)
      && untouched.enumerated === false,
      JSON.stringify(untouched),
    )

    // (e) The pure rule behind all of the above, pinned against the export the
    // production path uses. Order and short-circuiting are the contract.
    const probed = []
    const answered = pickInstallDrive((letter) => { probed.push(letter); return letter === 'C' })
    check(
      'switched-root: the rule asks the preferred drive first, then walks OTHER_DRIVES',
      answered === 'C' && probed[0] === PREFERRED_DRIVE && probed[1] === OTHER_DRIVES[0],
      `answered=${answered} probed=${probed.join(',')}`,
    )

    // (f) Negative control in-place: the pre-fix answer must be *false* on a host
    // without the preferred drive. If someone pins the drive again, this flips.
    check(
      'switched-root: the pre-fix answer (the preferred path on a host without it) does not happen',
      samePath(switched.described.path, `${PREFERRED_DRIVE}:/DSH-Data/cocos`) === false
      && switched.described.enumerated === true,
      JSON.stringify(switched.described),
    )
  } finally {
    if (savedDataRoot !== undefined) process.env.DSH_DATA_ROOT = savedDataRoot
    clearEnvironmentCache()
    resetInstallRootCache()
  }

  // ── 7. Cache and refresh ─────────────────────────────────────────────────
  // The resolver caches per process, so this scenario keeps one context alive
  // and calls the tool three times.
  const cacheCtx = new Context()
  await cacheCtx.plugin(SystemPrompt)
  await cacheCtx.plugin(ToolRuntime)
  const cacheFiber = await cacheCtx.plugin(plugin, {
    enabled: true,
    projectPath: PROJECT,
    enginePath: ENGINE_ROOT,
  })
  try {
    const first = await callDoctor(cacheCtx)
    check('cache: a first call probes', first.value?.cache === 'fresh', first.value?.cache)
    const second = await callDoctor(cacheCtx)
    check('cache: a repeat call is served from cache', second.value?.cache === 'cached', second.value?.cache)
    const refreshed = await callDoctor(cacheCtx, { refresh: true })
    check('cache: refresh re-probes', refreshed.value?.cache === 'fresh', refreshed.value?.cache)
  } finally {
    await cacheFiber.dispose()
  }

  // ── 8. No DSH environment at all ─────────────────────────────────────────
  // Worst case for the ABI reference: the variables that locate the install root
  // are gone and the runtime manifest cannot be read either. A `nodePath` that
  // itself sits in the runtime layout must still define the reference (layout
  // recognition), so the guard degrades rather than disappearing.
  const savedEnv = {}
  for (const name of ['DSH_NODE_EXECUTABLE', 'DSH_INSTALL_DIR', 'DSH_INSTALL_ROOT', 'COCOS_DSH_PREFIX', 'DSH_RUNTIME_DIR']) {
    savedEnv[name] = process.env[name]
    delete process.env[name]
  }
  try {
    const stripped = await resolveNode(bundledPath, 30_000)
    check(
      'no-dsh-env: a nodePath inside the runtime layout still defines the reference',
      stripped.resolution?.expectedAbi === '137' && stripped.resolution?.abiMatch === true,
      `expected=${stripped.resolution?.expectedAbi} match=${stripped.resolution?.abiMatch} bundled=${stripped.bundledPath}`,
    )
  } finally {
    for (const [name, value] of Object.entries(savedEnv)) {
      if (value !== undefined) process.env[name] = value
    }
  }

} finally {
  // 25 组把 profile 里的 patch 行设成过只读，它的备份也带着只读属性；Windows 上 rmSync 碰到
  // 只读文件直接 EPERM 抛出，摘要就再也打不出来。先把里面的文件都改回可写，再删。
  removeScratch(scratch)
}

/**
 * 删掉临时目录：先把目录和文件改回可写（Windows 上 rmSync 遇到只读条目直接 EPERM），删不掉
 * 也只警告一句——判定是上面的检查给的，不该被清理失败吞掉。
 */
function removeScratch(dir) {
  try {
    chmodSync(dir, 0o700)
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const child = join(dir, entry.name)
      if (entry.isDirectory()) removeScratch(child)
      else {
        try {
          chmodSync(child, 0o644)
        } catch {
          // 条目已经不在了
        }
      }
    }
  } catch {
    // 读不了目录内容：交给下面的 rmSync 再试一次
  }
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch (error) {
    console.warn(`(could not remove ${dir}: ${error?.code ?? error})`)
  }
}

const failed = checks.filter((entry) => !entry.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`)
if (failed.length > 0) {
  console.error('FAILED:', failed.map((entry) => entry.label).join('; '))
  process.exitCode = 1
}
