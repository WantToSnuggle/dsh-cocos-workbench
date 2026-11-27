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
 * Probe order mirrors the CLI (design §8.2, `workflow/engine-path.js`):
 * `config.enginePath` → `COCOS_ENGINE_PATH` → project
 * `settings/cocos.config.json` `engineSdk.path` → `<cli>/config.local.json`
 * `enginePath` → `<cli>/packages/engine` → derived common locations (the CLI
 * checkout's `../engine-src` sibling, and `$COCOS_DEV_WORKSPACE/engine-src`).
 *
 * No candidate is a machine-specific literal (design §5, anti-goal 2): each one
 * is either named by the operator or computed from a checkout we already found.
 *
 * @module dsh-cocos-workbench/env/engine
 */

import { join, resolve } from 'node:path'
import { isDirectory, isFile, readJsonFile, asRecord, stringAt } from './fs-util.js'
import type {
  Attempt,
  CompatibilityPolicy,
  CompatibilityProfile,
  EngineResolution,
  EngineSdkRecord,
  EngineSource,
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

/** One engine probe candidate. */
interface EngineCandidate {
  label: string
  path: string
  source: EngineSource
}

/**
 * Project engine pointer from `<project>/settings/cocos.config.json`, falling
 * back to `<project>/cocos.config.json` exactly like the CLI does.
 */
function projectEngineCandidate(projectPath: string | undefined): EngineCandidate | undefined {
  if (projectPath === undefined || projectPath.length === 0) return undefined
  const root = resolve(projectPath)
  const settingsPath = join(root, 'settings', 'cocos.config.json')
  const fallbackPath = join(root, 'cocos.config.json')
  const path = isFile(settingsPath) ? settingsPath : fallbackPath
  if (!isFile(path)) return undefined
  const { value } = readJsonFile(path)
  const enginePath = stringAt(value, 'engineSdk', 'path')
  if (enginePath === undefined) return undefined
  return { label: 'project.settings.engineSdk.path', path: resolve(root, enginePath), source: 'project-settings' }
}

/** Candidate engine roots, in probe order. */
function engineCandidates(
  enginePath: string | undefined,
  cliRoot: string | null,
  configLocalEnginePath: string | undefined,
  projectPath: string | undefined,
): EngineCandidate[] {
  const list: EngineCandidate[] = []

  if (enginePath !== undefined && enginePath.length > 0) {
    list.push({ label: 'config.enginePath', path: resolve(enginePath), source: 'config' })
  }
  // An exported override is an explicit operator decision, so it outranks every
  // path we would otherwise derive.
  const fromEnv = process.env.COCOS_ENGINE_PATH
  if (fromEnv !== undefined && fromEnv.length > 0) {
    list.push({ label: 'env.COCOS_ENGINE_PATH', path: resolve(fromEnv), source: 'config' })
  }
  const fromProject = projectEngineCandidate(projectPath)
  if (fromProject !== undefined) list.push(fromProject)
  if (configLocalEnginePath !== undefined) {
    list.push({
      label: 'cli.config.local.enginePath',
      path: configLocalEnginePath,
      source: 'cli-config-local',
    })
  }
  if (cliRoot !== null) {
    list.push({ label: 'cli.packages.engine', path: join(cliRoot, 'packages', 'engine'), source: 'cli-packages' })
    // The CLI checkout's parent is the workspace it was cloned into, so its
    // `engine-src` sibling is derivable — no drive letter required.
    list.push({
      label: 'common-location:cli-parent',
      path: join(cliRoot, '..', 'engine-src'),
      source: 'common-locations',
    })
  }
  // Last resort, and still not a literal: a workspace named by the operator.
  const workspace = process.env.COCOS_DEV_WORKSPACE
  if (workspace !== undefined && workspace.length > 0) {
    list.push({
      label: 'env.COCOS_DEV_WORKSPACE:engine-src',
      path: join(resolve(workspace), 'engine-src'),
      source: 'common-locations',
    })
  }

  const seen = new Set<string>()
  return list.filter((entry) => {
    const key = process.platform === 'win32' ? entry.path.toLowerCase() : entry.path
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/**
 * Resolve the Engine SDK root.
 *
 * A candidate is accepted when it is a directory with a readable
 * `package.json` whose `version` is a string — the same minimum the CLI
 * requires. Compilation state is *not* part of acceptance: an uncompiled engine
 * is still the engine the user chose, and the caller reports the missing
 * artefacts as a repair task rather than silently switching to another tree.
 */
export function resolveEngine(
  enginePath: string | undefined,
  cliRoot: string | null,
  configLocalEnginePath: string | undefined,
  projectPath: string | undefined,
): EngineResolution {
  const attempts: Attempt[] = []
  const empty: EngineResolution = {
    path: null,
    version: null,
    revision: null,
    sdk: null,
    source: null,
    attempts,
    problems: [],
  }

  for (const entry of engineCandidates(enginePath, cliRoot, configLocalEnginePath, projectPath)) {
    if (!isDirectory(entry.path)) {
      attempts.push({ label: entry.label, candidate: entry.path, ok: false, reason: 'directory not found' })
      continue
    }
    const pkgPath = join(entry.path, 'package.json')
    if (!isFile(pkgPath)) {
      attempts.push({ label: entry.label, candidate: entry.path, ok: false, reason: 'package.json not found' })
      continue
    }
    const pkg = readJsonFile(pkgPath)
    const version = stringAt(pkg.value, 'version')
    if (version === undefined) {
      attempts.push({ label: entry.label, candidate: entry.path, ok: false, reason: 'package.json has no version' })
      continue
    }

    attempts.push({ label: entry.label, candidate: entry.path, ok: true })
    const problems: string[] = []
    const { sdk, problem } = readEngineSdk(entry.path)
    if (problem !== undefined) problems.push(problem)
    if (sdk !== null && sdk.engineVersion !== undefined && sdk.engineVersion !== version) {
      problems.push(
        `engine-sdk.json records version ${sdk.engineVersion} but package.json says ${version}; re-run pack:engine-sdk.`,
      )
    }

    return {
      path: entry.path,
      version,
      revision: sdk?.revision ?? null,
      sdk,
      source: entry.source,
      attempts,
      problems,
    }
  }

  return empty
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
    return major === sMajor && minor === sMinor && patch === sPatch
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
