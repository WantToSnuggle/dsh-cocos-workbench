/**
 * The fixed install root: `<DRIVE>:/DSH-Data/cocos`.
 *
 * Everything Cocos needs — the CLI checkout and the Engine SDK — is expected at
 * one product-level location, with both directory names written down here so the
 * rest of the probe layer never has to guess them. That replaces the upward
 * search this plugin used to run: a fixed root is a fact about the product, not a
 * guess about the machine, so it can be named in a repair instruction and created
 * by an agent without reading a config file first.
 *
 * Two rules keep the cost honest:
 *
 * - {@link installRootPath} does no drive enumeration. Every probe calls it on
 *   every resolution, so the only disk access it may do is the handful of stats
 *   that interpret `DSH_DATA_ROOT` — and none at all when that variable is unset.
 * - {@link resolveInstallRoot} is the only thing that looks at drives other than
 *   the preferred one. It runs at most once per process, and the resolver calls
 *   it only after the CLI *and* the Engine SDK both failed to resolve — the point
 *   where the answer is the last thing left that could help.
 *
 * No drive list is queried from the OS: `wmic` is gone from current Windows
 * builds and `Get-PSDrive` costs about a second, so a missing drive and a missing
 * directory are told apart by the same `stat`, which fails identically.
 *
 * @module dsh-cocos-workbench/env/install-root
 */

import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { isDirectory } from './fs-util.js'

/** Path segments of the install root, relative to a drive or a home directory. */
const INSTALL_ROOT_SEGMENTS = ['DSH-Data', 'cocos'] as const

/** CLI checkout directory name under the install root. Written down, never probed. */
export const FIXED_CLI_DIR = 'cocos-cli-main'

/** Engine SDK directory name under the install root. Written down, never probed. */
export const FIXED_ENGINE_DIR = 'engine-src'

/** Preferred drive. Another drive is only considered when this one has nothing. */
const PREFERRED_DRIVE = 'D'

/**
 * Drives tried after the preferred one, written out.
 *
 * `A` and `B` are floppy drives and are never worth a `stat`; `D` is the
 * preferred drive and was already tried, so it is absent rather than tested
 * twice. The list is spelled out because the probe order is a documented fact,
 * not a computation.
 */
const OTHER_DRIVES: readonly string[] = [
  'C', 'E', 'F', 'G', 'H', 'I', 'J', 'K', 'L', 'M', 'N',
  'O', 'P', 'Q', 'R', 'S', 'T', 'U', 'V', 'W', 'X', 'Y', 'Z',
]

/** Where the install root is expected, and how that path was chosen. */
export interface InstallRoot {
  /** Absolute path. Present even when the directory does not exist. */
  path: string
  /** True when that directory exists. */
  exists: boolean
  /** Windows drive letter the path was derived from, or null off Windows. */
  drive: string | null
  /** Which rule produced the path. */
  scope: 'env' | 'drive' | 'home'
  /**
   * True when deciding the path meant looking at drives other than the preferred
   * one — including the case where every drive was checked and none had it.
   */
  enumerated: boolean
}

/** The install root under one drive letter, e.g. `D:\\DSH-Data\\cocos`. */
function driveInstallRoot(letter: string): string {
  return join(`${letter}:\\`, ...INSTALL_ROOT_SEGMENTS)
}

/**
 * The install roots the home directory implies, most specific first.
 *
 * `<DSH_HOME>/../DSH-Data/cocos` puts the install next to the DSH data directory
 * rather than inside it, which is what the layout promises; the plain home
 * directory is the fallback for a host without `DSH_HOME`.
 */
function homeInstallRoots(): string[] {
  const paths: string[] = []
  const home = process.env.DSH_HOME
  if (home !== undefined && home.trim() !== '') {
    paths.push(join(dirname(home.trim()), ...INSTALL_ROOT_SEGMENTS))
  }
  paths.push(join(homedir(), ...INSTALL_ROOT_SEGMENTS))
  return paths
}

/**
 * Interpret `DSH_DATA_ROOT`, which may name either the data root or the install
 * root itself.
 *
 * The documented shape is `<data>/DSH-Data/cocos`, but pointing the variable
 * straight at a directory that already holds `cocos-cli-main` and `engine-src` is
 * the obvious thing to do in a test fixture — and refusing it would only teach
 * the caller a second variable. So the existing layout wins, and the documented
 * shape is the suggestion when nothing exists yet.
 */
function envInstallRoot(): string | null {
  const raw = process.env.DSH_DATA_ROOT
  if (raw === undefined) return null
  const trimmed = raw.trim()
  if (trimmed === '') return null
  const base = resolve(trimmed)
  const documented = join(base, ...INSTALL_ROOT_SEGMENTS)
  if (isDirectory(documented)) return documented
  const underCocos = join(base, 'cocos')
  if (isDirectory(underCocos)) return underCocos
  if (isDirectory(join(base, FIXED_CLI_DIR)) || isDirectory(join(base, FIXED_ENGINE_DIR))) return base
  return documented
}

/** The preferred location plus the rule that chose it. */
function preferredPath(): { path: string; scope: InstallRoot['scope'] } {
  const override = envInstallRoot()
  if (override !== null) return { path: override, scope: 'env' }
  if (process.platform === 'win32') return { path: driveInstallRoot(PREFERRED_DRIVE), scope: 'drive' }
  return { path: homeInstallRoots()[0] ?? join(homedir(), ...INSTALL_ROOT_SEGMENTS), scope: 'home' }
}

/** Windows drive letter of an absolute path, or null. */
function driveOf(path: string): string | null {
  const match = /^([A-Za-z]):/.exec(path)
  return match === null ? null : (match[1] ?? '').toUpperCase() || null
}

/**
 * Where the install root is expected, as a path only.
 *
 * Never enumerates drives, so a machine that configured `cliPath` and
 * `enginePath` pays nothing for this: the fixed-root candidate it feeds is one
 * `stat` on a directory that is simply absent.
 */
export function installRootPath(): string {
  return preferredPath().path
}

/** Describe the preferred install root, with one `stat` to fill in `exists`. */
export function describeInstallRoot(): InstallRoot {
  const { path, scope } = preferredPath()
  return { path, exists: isDirectory(path), drive: driveOf(path), scope, enumerated: false }
}

let cached: InstallRoot | undefined
let cachedKey: string | undefined

/**
 * Identity of the inputs the memoized answer depends on.
 *
 * `DSH_DATA_ROOT` is read again on every call, so a host (or a test) that moves
 * the variable gets a fresh answer instead of the one from before the move —
 * without that, "resolved once per process" would also mean "wrong once per
 * process".
 */
function cacheIdentity(): string {
  return `${process.platform}|${process.env.DSH_DATA_ROOT ?? ''}|${process.env.DSH_HOME ?? ''}`
}

/**
 * Resolve the install root, enumerating drives only when nothing else answered.
 *
 * Memoized per process: the result is immutable for the lifetime of the host and
 * the enumeration is the single most expensive step of the whole probe. Callers
 * are expected to have established that neither the CLI nor the engine resolved —
 * see `resolveEnvironment`.
 */
export function resolveInstallRoot(): InstallRoot {
  const identity = cacheIdentity()
  if (cached !== undefined && cachedKey === identity) return cached
  cachedKey = identity
  const { path, scope } = preferredPath()
  if (isDirectory(path)) {
    cached = { path, exists: true, drive: driveOf(path), scope, enumerated: false }
    return cached
  }
  if (scope === 'drive') {
    for (const letter of OTHER_DRIVES) {
      const candidate = driveInstallRoot(letter)
      if (isDirectory(candidate)) {
        cached = { path: candidate, exists: true, drive: letter, scope, enumerated: true }
        return cached
      }
    }
    // Nothing anywhere. The preferred path is still the answer the repair
    // instruction needs: it names where to install, not where something is.
    cached = { path, exists: false, drive: driveOf(path), scope, enumerated: true }
    return cached
  }
  if (scope === 'home') {
    for (const candidate of homeInstallRoots()) {
      if (isDirectory(candidate)) {
        cached = { path: candidate, exists: true, drive: null, scope, enumerated: true }
        return cached
      }
    }
  }
  cached = { path, exists: false, drive: driveOf(path), scope, enumerated: false }
  return cached
}

/** Forget the memoized install root (tests, and hosts that move it at runtime). */
export function resetInstallRootCache(): void {
  cached = undefined
  cachedKey = undefined
}
