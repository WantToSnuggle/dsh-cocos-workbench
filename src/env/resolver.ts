/**
 * Env Resolver — the single place that decides *which* Node, cocos-cli and
 * Engine SDK every other part of the plugin uses.
 *
 * Design §8.2 requires three things of this layer, and this module is where
 * they are enforced:
 *
 * 1. **One probe order, shared with the CLI** — config → project settings →
 *    the fixed install root → `config.local.json` → `packages/engine` →
 *    conventions. The order lives in the individual probe modules; this module
 *    composes them so the CLI's engine pointer is read *after* the CLI is found,
 *    and the project pointer is read before it.
 * 2. **No silent Node fallback** — the Node probe refuses to hand back a binary
 *    whose ABI differs from the DSH-bundled one without saying so. The
 *    resolution carries `abiMatch` so callers (and the doctor tool) can treat a
 *    mismatch as a hard error instead of a mysterious crash later.
 * 3. **In-process cache, with an explicit refresh** — probing spawns a Node
 *    process (~120 ms) and reads a dozen files, which is wasteful on every tool
 *    call but must not go stale when the user installs an engine mid-session.
 *    `resolveEnvironment({ refresh: true })` bypasses the cache.
 *
 * There is no remembered location and no upward search any more: this layer used
 * to walk a set of roots and pin whatever it hit in a profile-level file, which
 * spent a hundred directory probes to choose a location nobody had asked for.
 * What replaced it is the fixed install root (see `install-root.ts`): one path,
 * named in the repair instructions, that an agent can create without first
 * reading anything.
 *
 * @module dsh-cocos-workbench/env/resolver
 */

import { join } from 'node:path'
import { resolveCli, pluginRootFromModule } from './cli.js'
import {
  checkRequiredFiles,
  isExperimentalEngine,
  matchEngineVersion,
  readCompatibilityPolicy,
  requiredFilesPass,
  resolveEngine,
} from './engine.js'
import { suggestFixes } from './fixes.js'
import { describeInstallRoot, resolveInstallRoot } from './install-root.js'
import { resolveNode } from './node.js'
import { resolveToolchain } from './toolchain.js'
import type {
  EnvironmentSnapshot,
  ResolveEnvironmentOptions,
} from './types.js'

/** Default budget for one spawned probe (`node -e ...` takes ~120 ms cold). */
const DEFAULT_PROBE_TIMEOUT_MS = 15_000

/** Cached snapshot plus the options that produced it. */
interface CacheEntry {
  key: string
  snapshot: EnvironmentSnapshot
}

let cache: CacheEntry | undefined

/**
 * Plugin-config defaults, installed once at load time.
 *
 * Tools receive only their own arguments, so the config values (`cliPath`,
 * `enginePath`, `nodePath`, `projectPath`) have to reach the probe another way.
 * Keeping them here — instead of threading them through every tool — means a
 * tool call and the daemon always agree on which engine is in use.
 */
let defaults: ResolveEnvironmentOptions = {}

/** Install the plugin-config defaults; invalidates the cache when they change. */
export function configureEnvironmentDefaults(options: ResolveEnvironmentOptions): void {
  defaults = { ...options }
  cache = undefined
}

/** The currently installed defaults, for diagnostics. */
export function environmentDefaults(): ResolveEnvironmentOptions {
  return { ...defaults }
}

/**
 * Cache key: the probe outcome depends on the project, the explicit overrides
 * and the relevant environment variables. Anything else changing (a new engine
 * on disk) is what `refresh` is for.
 */
function cacheKey(options: ResolveEnvironmentOptions): string {
  return JSON.stringify([
    options.projectPath ?? null,
    options.cliPath ?? null,
    options.enginePath ?? null,
    options.nodePath ?? null,
    options.pluginRoot ?? null,
    // Every variable the probes consult, so exporting one of them invalidates
    // the cache instead of being served a stale snapshot.
    process.env.DSH_NODE_EXECUTABLE ?? null,
    process.env.DSH_INSTALL_DIR ?? null,
    process.env.DSH_RUNTIME_DIR ?? null,
    process.env.DSH_INSTALL_ROOT ?? null,
    // Read by the fixed-install-root probe, which looks under <DSH-Data>/cocos.
    process.env.DSH_DATA_ROOT ?? null,
    process.env.COCOS_DSH_PREFIX ?? null,
    process.env.COCOS_CLI_HOME ?? null,
    process.env.COCOS_CLI_PATH ?? null,
    process.env.COCOS_ENGINE_PATH ?? null,
    process.env.COCOS_DEV_WORKSPACE ?? null,
    process.env.USERPROFILE ?? null,
    process.env.HOME ?? null,
    process.env.LOCALAPPDATA ?? null,
    process.env.ProgramFiles ?? null,
    // The repair suggestions name the profile's `cordis.patch.yml`, so the
    // snapshot depends on where that profile lives too.
    process.env.DSH_PROFILE_DIR ?? null,
    process.env.DSH_HOME ?? null,
    process.env.DSH_PROFILE ?? null,
  ])
}

/** Drop the cached snapshot. Exported for tests and for `cocos_doctor --refresh`. */
export function clearEnvironmentCache(): void {
  cache = undefined
}

/** This plugin's root directory, derived from the compiled module location. */
export function defaultPluginRoot(): string {
  return pluginRootFromModule(import.meta.url)
}

/**
 * Probe the environment.
 *
 * Never throws for an unhealthy environment: a missing engine or a bad Node is a
 * *result* (`ok: false` plus `errors` and `fixes`), because the whole point of
 * the doctor tool is to report such states instead of failing to run.
 *
 * @param options — overrides, project path, refresh flag, cancellation.
 */
export async function resolveEnvironment(
  requested: ResolveEnvironmentOptions = {},
): Promise<EnvironmentSnapshot> {
  // Call-site options win; plugin config fills the rest. `refresh` and `signal`
  // are per-call by nature and never inherited.
  const options: ResolveEnvironmentOptions = {
    ...defaults,
    ...requested,
    ...(requested.signal === undefined ? {} : { signal: requested.signal }),
  }
  const key = cacheKey(options)
  // 「将要生效的值」的预探测既不是当前答案，也不能被当成当前答案写进缓存。
  const pending = options.pendingOverride !== undefined
  if (!pending && requested.refresh !== true && cache !== undefined && cache.key === key) {
    return { ...cache.snapshot, cache: 'cached' }
  }

  const startedAt = Date.now()
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS
  const pluginRoot = options.pluginRoot ?? defaultPluginRoot()
  const projectPath = options.projectPath === undefined ? null : options.projectPath

  const warnings: string[] = []
  const errors: string[] = []

  // ── Node ────────────────────────────────────────────────────────────────
  const nodeOutcome = await resolveNode(options.nodePath, timeoutMs, options.signal)
  const node = nodeOutcome.resolution
  if (node === null) {
    if (nodeOutcome.error !== null) errors.push(nodeOutcome.error)
  } else {
    if (node.abiMatch === false) {
      const message = `Node ${node.version ?? '?'} at ${node.path} reports NODE_MODULE_VERSION ${node.abi ?? '?'}, `
        + `but the DSH-bundled runtime reports ${node.expectedAbi ?? '?'}. Cocos native modules are built for the `
        + 'bundled ABI and will fail to load. Remove `nodePath` from the plugin config to use the bundled runtime.'
      if (node.source === 'config') errors.push(message)
      else warnings.push(message)
    }
    if (node.expectedVersion !== null && node.version !== undefined) {
      const expected = `v${node.expectedVersion}`
      if (node.version !== expected) {
        warnings.push(
          `Node ${node.version} at ${node.path} differs from the DSH runtime manifest version ${expected}. `
          + 'This is fine only if the binary is ABI-compatible with the Cocos native modules.',
        )
      }
    }
    if (node.probeError !== undefined) warnings.push(`Node probe: ${node.probeError}`)
  }

  // ── CLI ─────────────────────────────────────────────────────────────────
  // The fixed-root stage inside these probes uses `installRootPath()`, which never
  // looks inside a drive: on a machine installed elsewhere it costs one `stat` on a
  // path that is simply absent. On Windows that path may sit on a drive other than
  // the preferred one, because a drive root is tested first — one `stat` of `D:/`,
  // and the roots of the other drives only when `D:/` does not exist.
  const probeCli = (installRoot: string | undefined): ReturnType<typeof resolveCli> =>
    resolveCli(options.cliPath, pluginRoot, {
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      ...(installRoot === undefined ? {} : { installRoot }),
      ...(options.pendingOverride === undefined ? {} : { pendingOverride: options.pendingOverride.cliPath }),
    })
  const probeEngine = (
    cliRoot: string | null,
    configLocalEnginePath: string | undefined,
    installRoot: string | undefined,
  ): ReturnType<typeof resolveEngine> =>
    resolveEngine({
      ...(options.enginePath === undefined ? {} : { enginePath: options.enginePath }),
      cliRoot,
      ...(configLocalEnginePath === undefined ? {} : { configLocalEnginePath }),
      ...(options.projectPath === undefined ? {} : { projectPath: options.projectPath }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      ...(installRoot === undefined ? {} : { installRoot }),
      ...(options.pendingOverride === undefined ? {} : { pendingOverride: options.pendingOverride.enginePath }),
    })

  let cliOutcome = probeCli(undefined)
  let engineOutcome = probeEngine(
    cliOutcome.resolution?.root ?? null,
    cliOutcome.resolution?.configLocal.enginePath,
    undefined,
  )
  let installRoot = describeInstallRoot()

  // ── Last resort: an existing install root on another drive ──────────────
  // Searching the other drives for an install root is the most expensive step of
  // the whole probe, so it only runs here: the CLI *and* the engine both came up
  // empty, which means the answer is the last thing left that could help. The
  // result is memoized per process, so a second resolution pays nothing. Note this
  // is not the same question `installRootPath()` answered: that one picks a drive
  // whose root exists so a new install can be created there, this one looks for an
  // install that is already on disk somewhere else.
  if (cliOutcome.resolution === null && engineOutcome.resolution.path === null) {
    const preferred = installRoot
    const enumerated = resolveInstallRoot()
    // Report what actually happened: `enumerated` is the only thing that tells a
    // reader whether drives were consulted, and that is true even when the search
    // came back empty and the path did not move.
    installRoot = enumerated
    if (enumerated.exists && enumerated.path !== preferred.path) {
      const retriedCli = probeCli(enumerated.path)
      const retriedEngine = probeEngine(
        retriedCli.resolution?.root ?? null,
        retriedCli.resolution?.configLocal.enginePath,
        enumerated.path,
      )
      // Keep the story readable: the first pass already recorded the preferred
      // fixed root, and the retry records the one that actually exists, so the
      // retried rows replace the preferred-root row instead of doubling the list.
      cliOutcome = {
        ...retriedCli,
        attempts: [
          ...cliOutcome.attempts.filter((attempt) => attempt.phase !== 'fixed-root'),
          ...retriedCli.attempts,
        ],
        // Both passes read the same local override, so merge instead of letting
        // the retry replace the first pass's notes.
        warnings: [...new Set([...cliOutcome.warnings, ...retriedCli.warnings])],
      }
      engineOutcome = {
        ...retriedEngine,
        warnings: [...new Set([...engineOutcome.warnings, ...retriedEngine.warnings])],
        resolution: {
          ...retriedEngine.resolution,
          attempts: [
            ...engineOutcome.resolution.attempts.filter((attempt) => attempt.phase !== 'fixed-root'),
            ...retriedEngine.resolution.attempts,
          ],
        },
      }
      warnings.push(
        `The fixed install root was not at ${preferred.path}; it was found at ${enumerated.path}.`,
      )
    }
  }

  for (const note of cliOutcome.warnings) warnings.push(note)
  for (const note of engineOutcome.warnings) warnings.push(note)

  const cli = cliOutcome.resolution
  if (cli === null && cliOutcome.error !== null) errors.push(cliOutcome.error)
  if (cli !== null && cli.configLocal.parseError !== undefined) {
    warnings.push(`<cli>/config.local.json could not be parsed: ${cli.configLocal.parseError}`)
  }
  const engine = engineOutcome.resolution

  // ── Compatibility policy + required files ───────────────────────────────
  const compatibility = readCompatibilityPolicy(cli?.root ?? null)
  const requiredChecks = engine.path === null ? [] : checkRequiredFiles(engine.path, compatibility, 'web')
  const filesPass = requiredFilesPass(requiredChecks)

  if (engine.path === null) {
    // Name what was probed, and what could not be probed at all: with no CLI
    // checkout, config.local.json and packages/engine hang off it, so those
    // attempts are skipped rather than rejected. Saying "probed: " and nothing
    // else reads like a bug, so name the dependency.
    const probed = engine.attempts
      .filter((attempt) => attempt.skipped !== true)
      .map((attempt) => `${attempt.candidate} (${attempt.reason ?? 'ok'})`)
      .join(' | ')
    const skipped = engine.attempts
      .filter((attempt) => attempt.skipped === true)
      .map((attempt) => attempt.label)
    // Two of the engine candidates are computed from the CLI checkout. When that
    // checkout is missing they cannot be probed at all, so saying only
    // "probed: <nothing>" would read like a bug: name the dependency and the
    // first thing to fix.
    const cliDependency = cli === null
      ? ` The cocos-cli checkout was not found either, so ${skipped.length === 0 ? 'its candidates' : `${skipped.length} candidate(s) (${skipped.join(', ')})`} could not be probed at all. Resolve cliPath first.`
      : ''
    errors.push(
      'No Engine SDK was found. Cocos build and preview need a compiled engine; '
      + (probed === ''
        ? 'nothing engine-shaped could be probed'
        : `probed: ${probed}`)
      + '.'
      + cliDependency
      + (cliDependency === '' && skipped.length > 0
        ? ` Not probed at all: ${skipped.join(', ')}.`
        : ''),
    )
  } else {
    const missing = requiredChecks.filter((check) => !check.present)
    if (missing.length > 0) {
      // Not fatal for every operation (doctor itself succeeds), but the engine
      // cannot build, so it is an error rather than a warning.
      errors.push(
        `The engine at ${engine.path} is incomplete: missing ${missing.map((check) => `${check.file} (${check.profile})`).join(', ')}. `
        + 'See the fix commands for the exact build step.',
      )
    }
    if (engine.version !== null && !matchEngineVersion(engine.version, compatibility)) {
      errors.push(
        `Engine version ${engine.version} is outside the CLI's supported range (${compatibility.stable}). `
        + 'Builds will most likely fail; use a supported engine or update the CLI.',
      )
    } else if (engine.version !== null && isExperimentalEngine(engine.version, compatibility)) {
      warnings.push(`Engine ${engine.version} is marked experimental by the CLI compatibility policy.`)
    }
    if (engine.revision === null) {
      warnings.push(
        'engine-sdk.json is absent, so the engine revision is unrecorded. '
        + 'Builds still work, but the CLI cannot distinguish two source trees of the same version.',
      )
    }
    for (const problem of engine.problems) warnings.push(problem)
    if (engine.source === 'cli-packages') {
      warnings.push(`The engine was found at the CLI default location (${engine.path}); no explicit pointer is set.`)
    }
  }

  // ── Toolchain ───────────────────────────────────────────────────────────
  const toolchain = cli === null ? null : resolveToolchain(cli.root)
  if (toolchain !== null && !toolchain.complete) {
    const detail = toolchain.missing.length > 0
      ? `missing ${toolchain.missing.join(', ')}`
      : 'static/tools/manifest.json is missing or unreadable'
    warnings.push(`The CLI toolchain is incomplete (${detail}); texture compression and lightmap baking will fail.`)
  }

  // ── Assemble ────────────────────────────────────────────────────────────
  const partial: Omit<EnvironmentSnapshot, 'fixes'> = {
    createdAt: Date.now(),
    durationMs: 0,
    project: projectPath,
    node,
    nodeError: nodeOutcome.error,
    cli,
    cliError: cliOutcome.error,
    cliAttempts: cliOutcome.attempts,
    engine,
    compatibility,
    requiredFiles: requiredChecks,
    requiredFilesPass: filesPass,
    installRoot,
    toolchain,
    warnings,
    errors,
    ok: errors.length === 0,
    cache: 'fresh',
  }
  const snapshot: EnvironmentSnapshot = {
    ...partial,
    durationMs: Date.now() - startedAt,
    fixes: suggestFixes(partial),
  }

  if (!pending) cache = { key, snapshot }
  return snapshot
}

/** The most recent snapshot, or `undefined` when nothing was probed yet. */
export function peekEnvironment(): EnvironmentSnapshot | undefined {
  return cache?.snapshot
}

/**
 * Resolve the launch paths the MCP daemon needs, from the shared probe.
 *
 * This is the bridge between the Env Resolver and the daemon layer: the daemon
 * must not do its own (narrower) probing, because that is how a system Node
 * slipped in before.
 *
 * @param options — same overrides as {@link resolveEnvironment}.
 */
export async function resolveLaunchFromEnvironment(
  options: ResolveEnvironmentOptions = {},
): Promise<{ nodePath: string; cliPath: string; snapshot: EnvironmentSnapshot }> {
  const snapshot = await resolveEnvironment(options)
  const problems: string[] = []
  if (snapshot.node === null) problems.push(snapshot.nodeError ?? 'No usable Node runtime was found.')
  if (snapshot.node !== null && snapshot.node.abiMatch === false) {
    problems.push(
      `Node ${snapshot.node.version ?? '?'} at ${snapshot.node.path} has ABI ${snapshot.node.abi ?? '?'}, expected `
      + `${snapshot.node.expectedAbi ?? '?'}; Cocos native modules would fail with NODE_MODULE_VERSION mismatch.`,
    )
  }
  if (snapshot.cli === null) problems.push(snapshot.cliError ?? 'No cocos-cli checkout was found.')
  if (problems.length > 0) {
    const error = new Error(problems.join(' '))
    error.name = 'EnvResolveError'
    throw Object.assign(error, {
      code: 'env.unresolved',
      details: {
        node: snapshot.node?.path ?? null,
        cli: snapshot.cli?.root ?? null,
        tried: {
          node: snapshot.node?.attempts ?? [],
          cli: snapshot.cli?.attempts ?? [],
        },
      },
    })
  }
  return {
    nodePath: snapshot.node!.path,
    cliPath: snapshot.cli!.script,
    snapshot,
  }
}

/** Absolute path to the CLI's `dist/cli.js` for a snapshot, when known. */
export function cliScriptOf(snapshot: EnvironmentSnapshot): string | null {
  return snapshot.cli?.script ?? null
}

/** Directory that npm scripts for the CLI must run in. */
export function cliRootOf(snapshot: EnvironmentSnapshot): string | null {
  return snapshot.cli?.root ?? null
}

/** Directory that npm scripts for the engine must run in. */
export function engineRootOf(snapshot: EnvironmentSnapshot): string | null {
  return snapshot.engine.path
}

/** Convenience: `<engineRoot>/engine-sdk.json`. */
export function engineSdkPathOf(snapshot: EnvironmentSnapshot): string | null {
  return snapshot.engine.path === null ? null : join(snapshot.engine.path, 'engine-sdk.json')
}
