/**
 * cocos-cli checkout probe.
 *
 * The CLI is the only supported entry point for every Cocos operation (create,
 * build, doctor, the MCP server), so the resolver has to find its checkout root
 * and, along the way, read the two files that describe the engine it is bound
 * to: `config.local.json` (the CLI's own engine pointer) and
 * `engine-compatibility.json` (its compatibility policy).
 *
 * Probe order, and the phase each stage is tagged with:
 *
 * 1. `override` — explicit plugin config (`cliPath`), then `COCOS_CLI_PATH` /
 *    `COCOS_CLI_HOME`. An operator who named a path meant it.
 * 2. `fixed-root` — `<installRoot>/cocos-cli-main`, the product-level location
 *    every install is expected to share. One candidate, one `stat`, no guessing:
 *    the directory name is written down in `install-root.ts`.
 * 3. `convention` — the layouts this plugin documents: the checkout next to the
 *    plugin (`<plugin>/../cocos-cli-main`, the source-checkout layout), then the
 *    per-user conventions (`%USERPROFILE%/cocos-cli`, …).
 *
 * Every stage records an {@link Attempt}, including the ones that were skipped
 * and why, so a failed resolution can say what it looked at instead of showing
 * an empty list.
 *
 * There is deliberately no guessing stage between these. The one non-obvious
 * stage is the profile-local override: it is not a guess, it is the copy of the
 * patch row that `cocos_configure_env` wrote so a new answer takes effect without
 * a reload, and it only counts while the row still matches the shadow it recorded
 * (see `env-config.ts`).
 *
 * This plugin used to
 * walk upwards from a set of roots and remember whatever it hit, which spent a
 * hundred directory probes to pick a location nobody asked for and then pinned
 * that guess in a profile-level file. A checkout that is neither configured nor
 * conventional is now reported as missing, together with the exact key to set.
 *
 * No machine-specific literal appears here (design §5, anti-goal 2): a path only
 * enters the chain because the operator named it, because it sits next to the
 * plugin by the documented layout, or because it follows a per-user convention.
 *
 * @module dsh-cocos-workbench/env/cli
 */

import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDirectory, isFile, readJsonFile, stringAt } from './fs-util.js'
import { FIXED_CLI_DIR, installRootPath } from './install-root.js'
import { readLocalOverrides } from './env-config.js'
import { readPatchRowPaths } from './patch-row.js'
import type { Attempt, CliResolution, CliSource, ConfigLocalStatus, ProbePhase } from './types.js'

/** Directory holding this plugin's `lib/` (or `src/` in dev). */
export function pluginRootFromModule(moduleUrl: string): string {
  // <plugin>/lib/env/cli.js → <plugin>
  return resolve(fileURLToPath(moduleUrl), '..', '..', '..')
}

/** Marker file that proves a directory is still this checkout. */
const CLI_MARKER = join('dist', 'cli.js')

/** Read `<cli>/config.local.json`, the CLI's own engine pointer. */
function readConfigLocal(cliRoot: string): ConfigLocalStatus {
  const path = join(cliRoot, 'config.local.json')
  if (!isFile(path)) return { path, present: false }
  const { value, error } = readJsonFile(path)
  if (error !== undefined) return { path, present: true, parseError: error }
  const enginePath = stringAt(value, 'enginePath')
  if (enginePath === undefined) return { path, present: true }
  return { path, present: true, enginePath: resolve(cliRoot, enginePath) }
}

/**
 * Normalise a user-supplied CLI location to its checkout root.
 *
 * Both the checkout root and `<root>/dist/cli.js` are accepted, because a
 * config written by hand often points at the script.
 */
function normalizeCliRoot(value: string): string {
  const resolved = resolve(value)
  return resolved.endsWith('cli.js') ? resolve(resolved, '..', '..') : resolved
}

/** The verdict on one candidate directory. */
interface CliVerdict {
  ok: boolean
  reason?: string
  version?: string
}

/**
 * Decide whether a directory is a cocos-cli checkout.
 *
 * This is the single definition of "usable checkout": the direct candidates and
 * a hand-written `cliPath` all call it, so they cannot disagree about what they
 * found. `dist/cli.js` is the only file that must exist; `package.json` is read
 * for the version but its absence is not fatal (a half-installed checkout is
 * still worth reporting as found, with the version unknown).
 */
export function acceptCliCheckout(candidate: string): CliVerdict {
  if (!isDirectory(candidate)) return { ok: false, reason: 'directory not found' }
  if (!isFile(join(candidate, CLI_MARKER))) return { ok: false, reason: 'dist/cli.js not found' }
  const pkg = readJsonFile(join(candidate, 'package.json'))
  const version = stringAt(pkg.value, 'version')
  return version === undefined ? { ok: true } : { ok: true, version }
}

/** How a candidate was produced. */
interface DirectCandidate {
  label: string
  root: string
  source: CliSource
  phase: ProbePhase
}

/** One accepted location, with the facts the caller may want to report. */
export interface CliLocation {
  /** Checkout root. */
  root: string
  /** Which probe step produced it. */
  source: CliSource
  /** Which stage produced it. */
  phase: ProbePhase
  /** Version from `package.json`, when readable. */
  version?: string
}

/** Options for {@link resolveCli}. */
export interface CliProbeOptions {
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
   * 本地覆盖文件将要持有的 `cliPath`，代替读那份文件。
   *
   * `undefined` 照常读文件；`null`（或空串）表示覆盖文件不点名 CLI，落到后面的候选。
   * `cocos_configure_env` 写之前用它预探测，否则磁盘上的旧值排在最前面，探到的永远是旧答案。
   */
  pendingOverride?: string | null
}

/** Result of the CLI probe. */
export interface CliProbeOutcome {
  /** The resolution, or null when no checkout was found. */
  resolution: CliResolution | null
  /** Where it was found, or null. */
  location: CliLocation | null
  /** Human-readable failure when {@link resolution} is null. */
  error: string | null
  /** Every candidate tested, in order — present even when nothing was found. */
  attempts: Attempt[]
  /**
   * Notes the caller should surface but that are not failures.
   *
   * Today only the local override writes here: a file that was discarded or
   * superseded has to be reported, because it silently stopped being used.
   */
  warnings: string[]
}

/** Turn a verdict into an {@link Attempt}. */
function toAttempt(label: string, candidate: string, verdict: CliVerdict, phase: ProbePhase): Attempt {
  return {
    label,
    candidate,
    ok: verdict.ok,
    ...(verdict.reason === undefined ? {} : { reason: verdict.reason }),
    phase,
  }
}

/** Probe a list of direct candidates, returning the first hit. */
function probeDirect(candidates: readonly DirectCandidate[], attempts: Attempt[]): CliLocation | null {
  for (const entry of candidates) {
    const verdict = acceptCliCheckout(entry.root)
    attempts.push(toAttempt(entry.label, entry.root, verdict, entry.phase))
    if (verdict.ok) {
      return {
        root: entry.root,
        source: entry.source,
        phase: entry.phase,
        ...(verdict.version === undefined ? {} : { version: verdict.version }),
      }
    }
  }
  return null
}

/**
 * Candidate directories named by the operator, in priority order.
 *
 * Environment overrides sit directly behind the plugin config: an operator who
 * exported one of these meant it, so it must beat anything we derive. They are
 * tagged `config` because that is what they are — an explicit decision, not a
 * lucky guess — while the label records which variable supplied it.
 */
function overrideCandidates(cliPath: string | undefined): DirectCandidate[] {
  const list: DirectCandidate[] = []
  if (cliPath !== undefined && cliPath.length > 0) {
    list.push({ label: 'config.cliPath', root: normalizeCliRoot(cliPath), source: 'config', phase: 'override' })
  }
  for (const name of ['COCOS_CLI_PATH', 'COCOS_CLI_HOME'] as const) {
    const value = process.env[name]
    if (value !== undefined && value.length > 0) {
      list.push({ label: `env.${name}`, root: normalizeCliRoot(value), source: 'config', phase: 'override' })
    }
  }
  return list
}

/**
 * The checkout that sits next to this plugin, the layout a source install uses.
 *
 * One directory, two names — the maintainer's `cocos-cli-main` and the name a
 * plain clone gets. This is a *convention* rather than a search: it costs two
 * `stat` calls and it is the layout the failure message has always told people
 * to use.
 */
function siblingCandidates(pluginRoot: string): DirectCandidate[] {
  const parent = dirname(pluginRoot)
  return ['cocos-cli-main', 'cocos-cli'].map((name) => ({
    label: `plugin-sibling:${name}`,
    root: join(parent, name),
    source: 'plugin-sibling' as const,
    phase: 'convention' as const,
  }))
}

/** Per-user conventions, tried last. */
function conventionCandidates(): DirectCandidate[] {
  const list: DirectCandidate[] = []
  for (const [name, base] of [
    ['USERPROFILE', process.env.USERPROFILE],
    ['HOME', process.env.HOME],
    ['LOCALAPPDATA', process.env.LOCALAPPDATA],
  ] as const) {
    if (base !== undefined && base.length > 0) {
      list.push({
        label: `user-convention:${name}`,
        root: join(base, 'cocos-cli'),
        source: 'known-location',
        phase: 'convention',
      })
    }
  }
  return list
}

/** Build the resolution for a hit, reading the checkout's own engine pointer. */
function toResolution(hit: CliLocation, attempts: Attempt[]): CliResolution {
  return {
    root: hit.root,
    script: join(hit.root, CLI_MARKER),
    source: hit.source,
    configLocal: readConfigLocal(hit.root),
    attempts,
    ...(hit.version === undefined ? {} : { version: hit.version }),
  }
}

/**
 * The profile-local override, as a candidate.
 *
 * Read through the shadow rule: the file only counts while the patch row still
 * matches the values recorded when it was written, so a hand edit of the row
 * wins and this file quietly retires. Both outcomes are recorded — a usable file
 * becomes one candidate, a discarded or superseded one becomes a warning — and
 * nothing here can throw: an unreadable file must not stop the probe chain.
 */
/** 覆盖文件里的一个值，变成候选。 */
function overrideCandidate(value: string): DirectCandidate {
  return {
    label: 'local-override:cliPath',
    root: normalizeCliRoot(value),
    source: 'local-override',
    phase: 'local-override',
  }
}

function localOverrideCandidate(warnings: string[]): DirectCandidate | null {
  let row
  try {
    row = readPatchRowPaths()
  } catch {
    return null
  }
  const read = readLocalOverrides(row)
  if (read.reason !== undefined) warnings.push(read.reason)
  if (read.status !== 'usable' || read.values === undefined) return null
  const value = read.values.cliPath
  if (value === null || value.length === 0) return null
  return overrideCandidate(value)
}

/** The result object for one accepted location. */
function outcomeFor(
  hit: CliLocation,
  base: Omit<CliProbeOutcome, 'resolution' | 'location' | 'error'>,
): CliProbeOutcome {
  return {
    resolution: toResolution(hit, base.attempts),
    location: hit,
    error: null,
    ...base,
  }
}

/**
 * Resolve the cocos-cli checkout.
 *
 * @param cliPath — explicit override from the plugin config (root or script).
 * @param pluginRoot — this plugin's directory, whose parent is the documented
 *   sibling layout.
 * @param options — cancellation.
 */
export function resolveCli(
  cliPath: string | undefined,
  pluginRoot: string,
  options: CliProbeOptions = {},
): CliProbeOutcome {
  const attempts: Attempt[] = []
  const warnings: string[] = []

  // ── 1. The profile-local override ────────────────────────────────────────
  // Written by `cocos_configure_env` alongside the patch row so a new answer
  // takes effect in this session. Only usable while the row still matches the
  // shadow it recorded, so a hand-edited row beats it.
  //
  // 排在 config / 环境变量之前：它是操作者最近一次明确的决定，shadow 规则已经保证
  // 「行被手改过」时这份文件自动作废。放在它们后面时，行里已有 cliPath 的安装（上次
  // 配置后重载过 DSH）再调 cocos_configure_env 换路径就不生效：文件都写对了，重探
  // 命中的仍是旧路径，工具却报「已配置」。
  const localCandidate = options.pendingOverride === undefined
    ? localOverrideCandidate(warnings)
    : options.pendingOverride === null || options.pendingOverride.length === 0
      ? null
      : overrideCandidate(options.pendingOverride)
  if (localCandidate !== null) {
    const localHit = probeDirect([localCandidate], attempts)
    if (localHit !== null) return outcomeFor(localHit, { attempts, warnings })
  }

  // ── 1.5. Explicit overrides ──────────────────────────────────────────────
  const overrideHit = probeDirect(overrideCandidates(cliPath), attempts)
  if (overrideHit !== null) return outcomeFor(overrideHit, { attempts, warnings })

  // ── 2. The fixed install root ────────────────────────────────────────────
  // `installRootPath()` never looks inside a drive, so this is one `stat` on a path
  // that is simply absent on a machine installed elsewhere. On Windows it also
  // tests drive roots to pick the drive — `D:/` first, one `stat`, and the other
  // roots in order only when that one is missing.
  const fixedRoot = options.installRoot ?? installRootPath()
  const fixedHit = probeDirect(
    [{ label: `fixed-root:${FIXED_CLI_DIR}`, root: join(fixedRoot, FIXED_CLI_DIR), source: 'fixed-root', phase: 'fixed-root' }],
    attempts,
  )
  if (fixedHit !== null) return outcomeFor(fixedHit, { attempts, warnings })

  // ── 3. Documented conventions ────────────────────────────────────────────
  // The sibling layout first: it is the one a source install has, and it is what
  // the failure message below points at.
  const conventionHit = probeDirect(
    [...siblingCandidates(pluginRoot), ...conventionCandidates()],
    attempts,
  )
  if (conventionHit !== null) return outcomeFor(conventionHit, { attempts, warnings })

  const error = cliPath !== undefined
    ? `The cocos-cli checkout from 'cliPath' (${cliPath}) does not contain dist/cli.js. `
      + 'Point `cliPath` at the checkout root (the directory holding dist/ and package.json).'
    : 'Cannot find the cocos-cli checkout (a directory containing dist/cli.js). '
      + 'Set `cliPath` in the plugin config, or export `COCOS_CLI_PATH`, to the checkout root; '
      + `otherwise cocos-cli-main must sit next to this plugin or under ${fixedRoot}.`
  return { resolution: null, location: null, error, attempts, warnings }
}
