/**
 * Engine SDK probe + compatibility checks.
 *
 * The engine is where most "half-installed" states live, and the CLI reports
 * them poorly: a source checkout that was never compiled still has a valid
 * `package.json`, so version checks pass while every build fails three minutes
 * later with a missing-loader error. This module therefore checks the two
 * things the CLI's own compatibility policy says a usable engine must have —
 * the source files and the compiled runtime artefacts — and reports exactly
 * which ones are absent.
 *
 * Probe order, and the phase each stage is tagged with:
 *
 * 1. `override` — `config.enginePath`, then `COCOS_ENGINE_PATH`.
 * 1.5. `local-override` — the `enginePath` in the profile-local override that
 *    `cocos_configure_env` wrote, while its shadow still matches the patch row.
 *    It sits here because it *is* the operator's explicit answer, just delivered
 *    through a file the tool can rewrite; a hand edit of the patch row retires it.
 * 2. `project` — the project's `settings/cocos.config.json` `engineSdk.path`.
 * 3. `fixed-root` — `<installRoot>/engine-src`, the product-level location every
 *    install is expected to share. One candidate, one `stat`.
 *    Deliberately *after* `project`: a project that names its engine is making a
 *    project-level statement, which is more specific than a machine-level
 *    convention, so the project wins and the fixed root only answers when the
 *    project said nothing or named something unusable.
 * 4. `cli-derived` — `<cli>/config.local.json` and `<cli>/packages/engine`.
 *    These *depend* on the CLI, so when no checkout was resolved they are
 *    recorded as skipped attempts rather than dropped: an empty probe list reads
 *    like a bug, and it used to hide the real dependency.
 *
 * That is the whole chain. There is no upward search and no remembered location:
 * an engine that is neither configured, nor named by the project, nor sitting in
 * the fixed install root, nor pointed at by the CLI checkout is reported as
 * missing together with the exact key to set.
 *
 * A candidate is accepted when it is a directory with a readable
 * `package.json` whose `version` is a string — the same minimum the CLI
 * requires. Compilation state is *not* part of acceptance: an uncompiled engine
 * is still the engine the user chose, and the caller reports the missing
 * artefacts as a repair task rather than silently switching to another tree.
 *
 * No candidate is a machine-specific literal (design §5, anti-goal 2): each one
 * is either named by the operator or computed from a checkout we already have.
 *
 * @module dsh-cocos-workbench/env/engine
 */

import { join, resolve } from 'node:path'
import { isDirectory, isFile, readJsonFile, asRecord, stringAt } from './fs-util.js'
import { FIXED_ENGINE_DIR, installRootPath } from './install-root.js'
import { readLocalOverrides } from './env-config.js'
import { readPatchRowPaths } from './patch-row.js'
import type {
  Attempt,
  CompatibilityPolicy,
  CompatibilityProfile,
  EngineResolution,
  EngineSdkRecord,
  EngineSource,
  ProbePhase,
  RequiredFileCheck,
} from './types.js'

/** Policy file name inside the CLI checkout. */
const POLICY_FILE = 'engine-compatibility.json'

/**
 * Fallback policy, used only when the checkout has no readable
 * `engine-compatibility.json`. Copied verbatim from cocos-cli 0.2.0-beta.2 so a
 * broken CLI checkout still produces a useful doctor report.
 */
const BUILTIN_POLICY: Omit<CompatibilityPolicy, 'path' | 'origin'> = {
  stable: '~4.0.0',
  prereleases: [
    { core: '4.0.0', tag: 'alpha', min: 32, experimental: false },
    { core: '4.0.0', tag: 'beta', min: 0, experimental: false },
    { core: '4.1.0', tag: 'alpha', min: 0, experimental: true },
  ],
  requiredFiles: {
    source: ['cc.config.json', 'cocos/core/platform/macro.ts', 'editor/engine-features/render-config.json'],
    runtime: [
      'bin/.cache/dev-cli/editor/loader.js',
      'bin/.editor/web-adapter.js',
      'bin/.editor/engine-adapter.js',
      'bin/.declarations/cc.d.ts',
      'bin/.declarations/cc.editor.d.ts',
    ],
    web: ['bin/.cache/dev-cli/web/loader.js'],
  },
}

/** Profiles in cumulative order: each requires everything the previous one did. */
const PROFILE_ORDER: CompatibilityProfile[] = ['source', 'runtime', 'web']

/** Read a string array from a policy record, or `undefined` when malformed. */
function stringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined
  const list: string[] = []
  for (const item of value) {
    if (typeof item !== 'string' || item.length === 0) return undefined
    list.push(item)
  }
  return list
}

/**
 * Read `<cli>/engine-compatibility.json`, falling back to the built-in copy.
 *
 * Only the fields this plugin consumes are validated; the CLI remains the
 * authority for the full policy.
 */
export function readCompatibilityPolicy(cliRoot: string | null): CompatibilityPolicy {
  const builtin: CompatibilityPolicy = { ...BUILTIN_POLICY, path: null, origin: 'builtin' }
  if (cliRoot === null) return builtin

  const path = join(cliRoot, POLICY_FILE)
  const { value } = readJsonFile(path)
  const record = asRecord(value)
  if (record === undefined) return builtin

  const stable = typeof record.stable === 'string' ? record.stable : BUILTIN_POLICY.stable

  const prereleases: CompatibilityPolicy['prereleases'] = []
  if (Array.isArray(record.prereleases)) {
    for (const item of record.prereleases) {
      const entry = asRecord(item)
      if (entry === undefined) continue
      const core = typeof entry.core === 'string' ? entry.core : undefined
      const tag = typeof entry.tag === 'string' ? entry.tag : undefined
      const min = typeof entry.min === 'number' ? entry.min : undefined
      if (core === undefined || tag === undefined || min === undefined) continue
      prereleases.push({
        core,
        tag,
        min,
        ...(typeof entry.max === 'number' ? { max: entry.max } : {}),
        experimental: entry.experimental === true,
      })
    }
  }

  const requiredFiles: CompatibilityPolicy['requiredFiles'] = {
    source: stringArray(asRecord(record.requiredFiles)?.source) ?? BUILTIN_POLICY.requiredFiles.source,
    runtime: stringArray(asRecord(record.requiredFiles)?.runtime) ?? BUILTIN_POLICY.requiredFiles.runtime,
    web: stringArray(asRecord(record.requiredFiles)?.web) ?? BUILTIN_POLICY.requiredFiles.web,
  }

  return {
    stable,
    prereleases: prereleases.length > 0 ? prereleases : BUILTIN_POLICY.prereleases,
    requiredFiles,
    path,
    origin: 'cli',
  }
}

/** Parse `<engine>/engine-sdk.json`; returns the record plus any problem found. */
function readEngineSdk(engineRoot: string): { sdk: EngineSdkRecord | null; problem?: string } {
  const path = join(engineRoot, 'engine-sdk.json')
  if (!isFile(path)) return { sdk: null }
  const { value, error } = readJsonFile(path)
  if (error !== undefined) return { sdk: null, problem: `engine-sdk.json is not valid JSON: ${error}` }
  const record = asRecord(value)
  if (record === undefined) return { sdk: null, problem: 'engine-sdk.json is not a JSON object' }
  if (record.schemaVersion !== 1) {
    return { sdk: null, problem: `engine-sdk.json has unsupported schemaVersion ${String(record.schemaVersion)}` }
  }
  const sdk: EngineSdkRecord = {}
  if (typeof record.kind === 'string') sdk.kind = record.kind
  if (typeof record.engineVersion === 'string') sdk.engineVersion = record.engineVersion
  if (typeof record.revision === 'string') sdk.revision = record.revision
  const capabilities = stringArray(record.capabilities)
  if (capabilities !== undefined) sdk.capabilities = capabilities
  return { sdk }
}

/** The verdict on one candidate directory. */
interface EngineVerdict {
  ok: boolean
  reason?: string
  version?: string
}

/**
 * Decide whether a directory is a usable Engine SDK root.
 *
 * This is the single definition of "engine-shaped": every candidate calls it, so
 * two candidates cannot disagree about what they found.
 */
export function acceptEngineRoot(candidate: string): EngineVerdict {
  if (!isDirectory(candidate)) return { ok: false, reason: 'directory not found' }
  const pkgPath = join(candidate, 'package.json')
  if (!isFile(pkgPath)) return { ok: false, reason: 'package.json not found' }
  const pkg = readJsonFile(pkgPath)
  const version = stringAt(pkg.value, 'version')
  if (version === undefined) return { ok: false, reason: 'package.json has no version' }
  return { ok: true, version }
}

/**
 * Project engine pointer from `<project>/settings/cocos.config.json`, falling
 * back to `<project>/cocos.config.json` exactly like the CLI does.
 */
function projectEngineCandidate(projectPath: string | undefined): { label: string; path: string } | undefined {
  if (projectPath === undefined || projectPath.length === 0) return undefined
  const root = resolve(projectPath)
  const settingsPath = join(root, 'settings', 'cocos.config.json')
  const fallbackPath = join(root, 'cocos.config.json')
  const path = isFile(settingsPath) ? settingsPath : fallbackPath
  if (!isFile(path)) return undefined
  const { value } = readJsonFile(path)
  const enginePath = stringAt(value, 'engineSdk', 'path')
  if (enginePath === undefined) return undefined
  return { label: 'project.settings.engineSdk.path', path: resolve(root, enginePath) }
}

/** A candidate engine root plus how it was produced. */
interface EngineCandidate {
  label: string
  path: string
  source: EngineSource
  phase: ProbePhase
}

/** Options for {@link resolveEngine}. */
export interface EngineProbeOptions {
  /** Explicit engine root from the plugin config. */
  enginePath?: string
  /** Resolved CLI checkout root, or null. */
  cliRoot?: string | null
  /** `enginePath` read from the CLI's own `config.local.json`. */
  configLocalEnginePath?: string
  /** Project whose settings may name an engine. */
  projectPath?: string
  /** Cancellation from the tool runtime. */
  signal?: AbortSignal
  /**
   * Install root to probe instead of the preferred one.
   *
   * The resolver passes the enumerated root on a retry, after the preferred
   * location and every other candidate came up empty. Omitted, the probe uses
   * {@link installRootPath}, which never looks inside a drive but does test the
   * root of one to decide which drive to name.
   */
  installRoot?: string
  /**
   * 本地覆盖文件将要持有的 `enginePath`，代替读那份文件。
   *
   * `undefined` 照常读文件；`null`（或空串）表示覆盖文件不点名引擎，落到后面的候选。
   * `cocos_configure_env` 写之前用它预探测，否则磁盘上的旧值排在最前面，探到的永远是旧答案。
   */
  pendingOverride?: string | null
}

/** One accepted engine location. */
export interface EngineLocation {
  /** Absolute engine root. */
  path: string
  /** Which probe step produced it. */
  source: EngineSource
  /** Which stage produced it. */
  phase: ProbePhase
  /** `package.json` version read at resolution time. */
  version?: string
}

/** Result of the engine probe. */
export interface EngineProbeOutcome {
  /** The resolution; `path` is null when nothing was found. */
  resolution: EngineResolution
  /** Where it was found, or null. */
  location: EngineLocation | null
  /** Notes the caller should surface but that are not failures. */
  warnings: string[]
}

/**
 * The profile-local override's `enginePath`, as a candidate.
 *
 * The same shadow rule the CLI probe applies: the file counts only while the
 * patch row still matches what was recorded when it was written. Read failures
 * degrade to "no candidate" so an optional file can never stop the chain.
 */
/** 覆盖文件里的一个值，变成候选。 */
function overrideCandidate(value: string): EngineCandidate {
  return {
    label: 'local-override:enginePath',
    path: resolve(value),
    source: 'local-override',
    phase: 'local-override',
  }
}

function localOverrideCandidate(warnings: string[]): EngineCandidate | null {
  let row
  try {
    row = readPatchRowPaths()
  } catch {
    return null
  }
  const read = readLocalOverrides(row)
  if (read.reason !== undefined) warnings.push(read.reason)
  if (read.status !== 'usable' || read.values === undefined) return null
  const value = read.values.enginePath
  if (value === null || value.length === 0) return null
  return overrideCandidate(value)
}

/** Turn a verdict into an {@link Attempt}. */
function toAttempt(label: string, candidate: string, verdict: EngineVerdict, phase: ProbePhase): Attempt {
  return {
    label,
    candidate,
    ok: verdict.ok,
    ...(verdict.reason === undefined ? {} : { reason: verdict.reason }),
    phase,
  }
}

/** The resolution object for "nothing found yet". */
function emptyResolution(attempts: Attempt[]): EngineResolution {
  return { path: null, version: null, revision: null, sdk: null, source: null, attempts, problems: [] }
}

/** Finish a resolution for an accepted root, reading its SDK record. */
function acceptResolution(hit: {
  path: string
  source: EngineSource
  version: string
  attempts: Attempt[]
}): EngineResolution {
  const problems: string[] = []
  const { sdk, problem } = readEngineSdk(hit.path)
  if (problem !== undefined) problems.push(problem)
  if (sdk !== null && sdk.engineVersion !== undefined && sdk.engineVersion !== hit.version) {
    problems.push(
      `engine-sdk.json records version ${sdk.engineVersion} but package.json says ${hit.version}; re-run pack:engine-sdk.`,
    )
  }
  return {
    path: hit.path,
    version: hit.version,
    revision: sdk?.revision ?? null,
    sdk,
    source: hit.source,
    attempts: hit.attempts,
    problems,
  }
}

/**
 * Resolve the Engine SDK root.
 *
 * Never throws: a missing engine is a result with `path: null` and a full list of
 * attempts, which is what the doctor tool reports.
 */
export function resolveEngine(options: EngineProbeOptions = {}): EngineProbeOutcome {
  const attempts: Attempt[] = []
  const warnings: string[] = []
  const cliRoot = options.cliRoot ?? null
  const direct: EngineCandidate[] = []

  // ── 1. The profile-local override ────────────────────────────────────────
  // The operator's own answer, delivered through the file `cocos_configure_env`
  // rewrites. It comes ahead of the config and env vars because it is the most
  // recent explicit decision, and the shadow rule retires it as soon as the
  // patch row is edited by hand. Behind them, an install whose row already names
  // an enginePath could never be pointed at a new one without a reload: the tool
  // wrote both files, re-probed the old path and reported success.
  const localCandidate = options.pendingOverride === undefined
    ? localOverrideCandidate(warnings)
    : options.pendingOverride === null || options.pendingOverride.length === 0
      ? null
      : overrideCandidate(options.pendingOverride)
  if (localCandidate !== null) direct.push(localCandidate)

  // ── 1.5. Explicit overrides ──────────────────────────────────────────────
  if (options.enginePath !== undefined && options.enginePath.length > 0) {
    direct.push({ label: 'config.enginePath', path: resolve(options.enginePath), source: 'config', phase: 'override' })
  }
  // An exported override is an explicit operator decision, so it outranks every
  // path we would otherwise derive.
  const fromEnv = process.env.COCOS_ENGINE_PATH
  if (fromEnv !== undefined && fromEnv.length > 0) {
    direct.push({ label: 'env.COCOS_ENGINE_PATH', path: resolve(fromEnv), source: 'config', phase: 'override' })
  }
  // ── 2. The project's own pointer ─────────────────────────────────────────
  const fromProject = projectEngineCandidate(options.projectPath)
  if (fromProject !== undefined) {
    direct.push({ label: fromProject.label, path: fromProject.path, source: 'project-settings', phase: 'project' })
  }

  // ── 3. The fixed install root ────────────────────────────────────────────
  // `installRootPath()` never looks inside a drive, so this costs one `stat` on a
  // path that is simply absent on a machine installed elsewhere. On Windows it
  // also tests drive roots to pick the drive — `D:/` first, one `stat`, and the
  // other roots in order only when that one is missing.
  const fixedRoot = options.installRoot ?? installRootPath()
  direct.push({
    label: `fixed-root:${FIXED_ENGINE_DIR}`,
    path: join(fixedRoot, FIXED_ENGINE_DIR),
    source: 'fixed-root',
    phase: 'fixed-root',
  })

  // ── 4. Candidates derived from the CLI checkout ──────────────────────────
  // These are recorded even when there is no CLI: a skipped attempt that names
  // the dependency is the whole explanation the user needs, and dropping them
  // made the engine attempt list look empty for no visible reason.
  if (options.configLocalEnginePath !== undefined) {
    direct.push({
      label: 'cli.config.local.enginePath',
      path: options.configLocalEnginePath,
      source: 'cli-config-local',
      phase: 'cli-derived',
    })
  } else {
    attempts.push({
      label: 'cli.config.local.enginePath',
      candidate: cliRoot === null
        ? '<cli>/config.local.json#enginePath'
        : join(cliRoot, 'config.local.json') + '#enginePath',
      ok: false,
      reason: cliRoot === null
        ? 'skipped: no cocos-cli checkout was resolved'
        : 'skipped: config.local.json names no enginePath',
      phase: 'cli-derived',
      skipped: true,
    })
  }
  if (cliRoot !== null) {
    direct.push({
      label: 'cli.packages.engine',
      path: join(cliRoot, 'packages', 'engine'),
      source: 'cli-packages',
      phase: 'cli-derived',
    })
  } else {
    attempts.push({
      label: 'cli.packages.engine',
      candidate: '<cli>/packages/engine',
      ok: false,
      reason: 'skipped: no cocos-cli checkout was resolved',
      phase: 'cli-derived',
      skipped: true,
    })
  }

  for (const entry of direct) {
    const verdict = acceptEngineRoot(entry.path)
    attempts.push(toAttempt(entry.label, entry.path, verdict, entry.phase))
    if (verdict.ok && verdict.version !== undefined) {
      return {
        resolution: acceptResolution({
          path: entry.path,
          source: entry.source,
          version: verdict.version,
          attempts,
        }),
        location: { path: entry.path, source: entry.source, phase: entry.phase, version: verdict.version },
        warnings,
      }
    }
  }

  return { resolution: emptyResolution(attempts), location: null, warnings }
}

/**
 * Check every required file for every profile up to and including `profile`.
 *
 * @param engineRoot — resolved engine root.
 * @param policy — compatibility policy in force.
 * @param profile — highest profile to check; defaults to `web`, the build target.
 */
export function checkRequiredFiles(
  engineRoot: string,
  policy: CompatibilityPolicy,
  profile: CompatibilityProfile = 'web',
): RequiredFileCheck[] {
  const checks: RequiredFileCheck[] = []
  const limit = PROFILE_ORDER.indexOf(profile)
  for (const current of PROFILE_ORDER.slice(0, limit + 1)) {
    for (const file of policy.requiredFiles[current] ?? []) {
      const absolute = join(engineRoot, file)
      checks.push({ profile: current, file, absolute, present: isFile(absolute) })
    }
  }
  return checks
}

/** True when every check passed. */
export function requiredFilesPass(checks: readonly RequiredFileCheck[]): boolean {
  return checks.length > 0 && checks.every((check) => check.present)
}

/**
 * Decide whether an engine version is supported by the policy.
 *
 * Mirrors `workflow/engine-compatibility.js` closely enough for a warning; the
 * CLI's own `doctor` output remains authoritative when it is available.
 */
export function matchEngineVersion(version: string, policy: CompatibilityPolicy): boolean {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(version.trim())
  if (match === null) return false
  const [, major, minor, patch, prerelease] = match
  if (prerelease === undefined) {
    // Stable: compare against the policy's `stable` range, which for this CLI is
    // always a `~x.y.z` form.
    const stable = /^~\s*(\d+)\.(\d+)\.(\d+)$/.exec(policy.stable.trim())
    if (stable === null) return true
    const [, sMajor, sMinor, sPatch] = stable
    // `~x.y.z` 是 semver 范围（同 major.minor 内 patch 不低于它），不是精确版本：
    // 按全等比较会把 4.0.1 对 `~4.0.0` 判成不兼容，而 CLI 自己用的是 satisfies。
    return major === sMajor && minor === sMinor && Number(patch) >= Number(sPatch)
  }
  const parts = prerelease.split('.')
  if (parts.length !== 2) return false
  const [tag, sequenceText] = parts
  const sequence = Number.parseInt(sequenceText ?? '', 10)
  if (!Number.isFinite(sequence)) return false
  return policy.prereleases.some((rule) => {
    if (rule.core !== `${major}.${minor}.${patch}`) return false
    if (rule.tag !== tag) return false
    if (sequence < rule.min) return false
    if (rule.max !== undefined && sequence > rule.max) return false
    return true
  })
}

/** True when the matching policy rule marks the engine experimental. */
export function isExperimentalEngine(version: string, policy: CompatibilityPolicy): boolean {
  const match = /^(\d+)\.(\d+)\.(\d+)-([0-9A-Za-z]+)\.(\d+)/.exec(version.trim())
  if (match === null) return false
  const [, major, minor, patch, tag, sequenceText] = match
  const sequence = Number.parseInt(sequenceText ?? '', 10)
  return policy.prereleases.some((rule) => rule.core === `${major}.${minor}.${patch}`
    && rule.tag === tag
    && rule.experimental
    && sequence >= rule.min
    && (rule.max === undefined || sequence <= rule.max))
}
