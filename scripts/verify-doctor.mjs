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
 *   5. half-installed CLI — a checkout without `config.local.json` and without
 *      `static/tools` must produce `setup:cli` and `download-tools`;
 *   6. missing project — the CLI's ENOENT is merged into `errors`, and the tool
 *      still returns a complete report instead of throwing;
 *   7. no CLI anywhere — the repair step must be *configuration guidance*
 *      naming the profile's `cordis.patch.yml` and a pasteable `cocos4` YAML
 *      snippet, never a fake `cd <dir> && set \`cliPath\`` command;
 *   8. CLI found, engine missing — the guidance discusses only `enginePath`;
 *   9. fix kinds — `runnable` and the `cd`-prefix rendering come from the same
 *      fact (`argv`), so they cannot drift apart;
 *  10. cache — a repeat call is served from cache, `refresh: true` re-probes;
 *  11. no DSH environment — the ABI reference degrades by layout recognition.
 *
 * Run with: npm run verify:doctor
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { ToolRuntime } from '@deepseek-ai/dsh-tools'

import * as plugin from '../lib/index.js'
import { describeFixLocation, isRunnableFix, profilePatchPath, suggestFixes } from '../lib/env/fixes.js'
import { abiForNodeVersion, nodeCandidates, resolveNode } from '../lib/env/node.js'
import { resolveEnvironment } from '../lib/env/resolver.js'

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

/** True when a suggestion's cwd is the given directory. */
function runsIn(value, directory, command) {
  return (value?.fixes ?? []).some(
    (fix) => fix.command.includes(command) && samePath(fix.cwd, directory),
  )
}

try {
  // ── 1. Healthy machine ───────────────────────────────────────────────────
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
  check('healthy: the toolchain is complete', healthy.value?.toolchainComplete === true)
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
  check(
    'healthy: probe history is exposed for debugging',
    Array.isArray(healthy.value?.probes) && healthy.value.probes.some((probe) => probe.ok === true),
    `${healthy.value?.probes?.length} probes`,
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
    'half-engine: the missing declarations point at build:declaration in the ENGINE checkout',
    runsIn(halfEngine.value, fakeEngine, 'build:declaration'),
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
  check(
    'half-cli: a missing config.local.json suggests setup:cli in the CLI checkout',
    runsIn(bareCli.value, fakeCli, 'setup:cli'),
    commandsOf(bareCli.value).find((command) => command.includes('setup:cli')),
  )
  check(
    'half-cli: a missing static/tools suggests download-tools in the CLI checkout',
    runsIn(bareCli.value, fakeCli, 'download-tools'),
    commandsOf(bareCli.value).find((command) => command.includes('download-tools')),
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
  const noCliEnv = await resolveEnvironment({
    projectPath: PROJECT,
    pluginRoot: join(scratch, 'plugin-nowhere'),
    refresh: true,
  })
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
  rmSync(scratch, { recursive: true, force: true })
}

const failed = checks.filter((entry) => !entry.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`)
if (failed.length > 0) {
  console.error('FAILED:', failed.map((entry) => entry.label).join('; '))
  process.exitCode = 1
}
