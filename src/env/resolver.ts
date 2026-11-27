/**
 * Env Resolver — the single place that decides *which* Node, cocos-cli and
 * Engine SDK every other part of the plugin uses.
 *
 * Design §8.2 requires three things of this layer, and this module is where
 * they are enforced:
 *
 * 1. **One probe order, shared with the CLI** — config → project settings →
 *    `config.local.json` → `packages/engine` → common locations. The order
 *    lives in the individual probe modules; this module composes them so the
 *    CLI's engine pointer is read *after* the CLI is found, and the project
 *    pointer is read before it.
 * 2. **No silent Node fallback** — the Node probe refuses to hand back a binary
 *    whose ABI differs from the DSH-bundled one without saying so. The
 *    resolution carries `abiMatch` so callers (and the doctor tool) can treat a
 *    mismatch as a hard error instead of a mysterious crash later.
 * 3. **In-process cache, with an explicit refresh** — probing spawns a Node
 *    process (~120 ms) and reads a dozen files, which is wasteful on every tool
 *    call but must not go stale when the user installs an engine mid-session.
 *    `resolveEnvironment({ refresh: true })` bypasses the cache.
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
    // Every variable the probes consult, so exporting one of them invalidates
    // the cache instead of being served a stale snapshot.
    process.env.DSH_NODE_EXECUTABLE ?? null,
    process.env.DSH_INSTALL_DIR ?? null,
    process.env.DSH_RUNTIME_DIR ?? null,
    process.env.DSH_INSTALL_ROOT ?? null,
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
  if (requested.refresh !== true && cache !== undefined && cache.key === key) {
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
  const cliOutcome = resolveCli(options.cliPath, pluginRoot)
  const cli = cliOutcome.resolution
  if (cli === null && cliOutcome.error !== null) errors.push(cliOutcome.error)
  if (cli !== null && cli.configLocal.parseError !== undefined) {
    warnings.push(`<cli>/config.local.json could not be parsed: ${cli.configLocal.parseError}`)
  }

  // ── Engine ──────────────────────────────────────────────────────────────
  const engine = resolveEngine(
    options.enginePath,
    cli?.root ?? null,
    cli?.configLocal.enginePath,
    options.projectPath,
  )

  // ── Compatibility policy + required files ───────────────────────────────
  const compatibility = readCompatibilityPolicy(cli?.root ?? null)
  const requiredChecks = engine.path === null ? [] : checkRequiredFiles(engine.path, compatibility, 'web')
  const filesPass = requiredFilesPass(requiredChecks)

  if (engine.path === null) {
    // With no CLI checkout there is nothing to probe: config.local.json,
    // packages/engine and `<cli>/../engine-src` all hang off it, so the attempt
    // list is legitimately empty. Saying "probed: " and nothing else reads like
    // a bug, so name the dependency instead.
    const probed = engine.attempts
      .map((attempt) => `${attempt.candidate} (${attempt.reason ?? 'ok'})`)
      .join(' | ')
    errors.push(
      'No Engine SDK was found. Cocos build and preview need a compiled engine; '
      + (probed === ''
        ? 'nothing could be probed because every engine candidate depends on the cocos-cli checkout '
          + '(config.local.json, packages/engine, <cli>/../engine-src), the project settings or an '
          + 'explicit enginePath, and none of those supplied one. Resolve cliPath first.'
        : `probed: ${probed}`),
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
    engine,
    compatibility,
    requiredFiles: requiredChecks,
    requiredFilesPass: filesPass,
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

  cache = { key, snapshot }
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
