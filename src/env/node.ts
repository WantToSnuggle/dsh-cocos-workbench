/**
 * Node runtime probe.
 *
 * **The one rule this module exists to enforce:** Cocos tooling runs on the
 * Node 24 binary that ships with DSH, never on whatever `node` happens to be on
 * `PATH`. Cocos native modules (`sharp`, the asset-db addon, the engine
 * compiler) are compiled against Node 24's ABI; the system Node 25 aborts with
 * `NODE_MODULE_VERSION 137 vs 141`, usually after a 20-second cold start, in a
 * stack trace that says nothing about Node versions.
 *
 * So the probe derives the install root from the environment DSH itself
 * provides (`DSH_NODE_EXECUTABLE`, `DSH_INSTALL_DIR`, `DSH_RUNTIME_DIR`) and
 * from the running host executable, verifies the winner by *executing* it (a
 * path that exists but is a broken shim is worse than no path at all), and
 * records every rejected candidate so `cocos_doctor` can explain the failure.
 * No install prefix is hard-coded (design §5, anti-goal 2).
 *
 * @module dsh-cocos-workbench/env/node
 */

import { existsSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { isFile, readJsonFile, asRecord } from './fs-util.js'
import { runProcess } from './process.js'
import type { Attempt, NodeResolution, NodeSource } from './types.js'

/** Runtime layout, relative to the DSH install root. */
const RUNTIME_NODE_RELATIVE = join(
  'resources', 'runtime', 'primary-runtime', 'dependencies', 'node', 'bin', 'node.exe',
)

/** Same layout for POSIX installs, so the probe is not Windows-only. */
const RUNTIME_NODE_RELATIVE_POSIX = join(
  'resources', 'runtime', 'primary-runtime', 'dependencies', 'node', 'bin', 'node',
)

/** `runtime.json`, one directory above `dependencies/`. */
const RUNTIME_MANIFEST_RELATIVE = join('resources', 'runtime', 'primary-runtime', 'runtime.json')

/** How many parent directories to walk when deriving an install root. */
const MAX_WALK_UP = 8

/**
 * Install prefixes to try last, all of them either operator-supplied or
 * conventional per-user locations — never a machine-specific literal (design
 * §5, anti-goal 2). On a machine whose DSH lives somewhere unusual,
 * `DSH_INSTALL_ROOT` (or `COCOS_DSH_PREFIX`) names it explicitly; otherwise the
 * walk up from `DSH_NODE_EXECUTABLE`/`process.execPath` already finds it.
 */
function knownPrefixes(): string[] {
  const prefixes: string[] = []
  for (const name of ['DSH_RUNTIME_DIR', 'DSH_INSTALL_ROOT', 'COCOS_DSH_PREFIX'] as const) {
    const value = process.env[name]
    if (value !== undefined && value.length > 0) prefixes.push(resolve(value))
  }
  if (process.env.LOCALAPPDATA) prefixes.push(join(process.env.LOCALAPPDATA, 'Programs', 'DSH'))
  if (process.env.ProgramFiles) prefixes.push(join(process.env.ProgramFiles, 'DSH'))
  return prefixes
}

/** Relative runtime-node path for this platform. */
function runtimeNodeRelative(): string {
  return process.platform === 'win32' ? RUNTIME_NODE_RELATIVE : RUNTIME_NODE_RELATIVE_POSIX
}

/**
 * Walk up from `start` looking for the DSH runtime layout.
 *
 * The install root is not exposed by any API: `DSH_INSTALL_DIR` points at
 * `.../app.asar/dsh/node_modules/@deepseek-ai/dsh` (six levels below the root),
 * and `DSH_NODE_EXECUTABLE` points at `.../DeepSeek Harness.exe` (the root
 * itself). Walking up handles both, plus future layout changes.
 */
function walkUpToRuntimeNode(start: string): string | undefined {
  let dir = resolve(start)
  for (let depth = 0; depth < MAX_WALK_UP; depth += 1) {
    const candidate = join(dir, runtimeNodeRelative())
    if (isFile(candidate)) return candidate
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return undefined
}

/** Candidate binaries in probe order, each tagged with its probe label. */
export function nodeCandidates(nodePath?: string): Array<{ label: string; candidate: string; source: NodeSource }> {
  const list: Array<{ label: string; candidate: string; source: NodeSource }> = []

  if (nodePath !== undefined && nodePath.length > 0) {
    list.push({ label: 'config.nodePath', candidate: resolve(nodePath), source: 'config' })
  }
  if (process.env.DSH_NODE_EXECUTABLE) {
    const found = walkUpToRuntimeNode(dirname(process.env.DSH_NODE_EXECUTABLE))
    if (found !== undefined) {
      list.push({ label: 'DSH_NODE_EXECUTABLE', candidate: found, source: 'dsh-node-exe' })
    }
  }
  if (process.env.DSH_INSTALL_DIR) {
    const found = walkUpToRuntimeNode(process.env.DSH_INSTALL_DIR)
    if (found !== undefined) {
      list.push({ label: 'DSH_INSTALL_DIR', candidate: found, source: 'dsh-install-dir' })
    }
  }
  if (process.env.DSH_RUNTIME_DIR) {
    list.push({
      label: 'DSH_RUNTIME_DIR',
      candidate: join(process.env.DSH_RUNTIME_DIR, runtimeNodeRelative()),
      source: 'dsh-runtime-dir',
    })
  }
  // The host executable is the DSH desktop app when the plugin runs inside it,
  // which is another way to reach the install root.
  const fromExecPath = walkUpToRuntimeNode(dirname(process.execPath))
  if (fromExecPath !== undefined) {
    list.push({ label: 'host-executable', candidate: fromExecPath, source: 'dsh-node-exe' })
  }
  for (const prefix of knownPrefixes()) {
    list.push({
      label: `known-prefix:${prefix}`,
      candidate: join(prefix, runtimeNodeRelative()),
      source: 'known-prefix',
    })
  }

  // De-duplicate while keeping the first (highest-priority) label for a path.
  const seen = new Set<string>()
  return list.filter((entry) => {
    const key = process.platform === 'win32' ? entry.candidate.toLowerCase() : entry.candidate
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/** Result of executing one candidate. */
interface NodeProbe {
  version?: string
  abi?: string
  error?: string
}

/** Print a machine-readable line from the candidate, or report why it failed. */
const PROBE_SCRIPT = 'process.stdout.write(process.version + "|" + process.versions.modules)'

/** Execute one Node binary and read its version + ABI. */
async function probeNode(path: string, timeoutMs: number, signal?: AbortSignal): Promise<NodeProbe> {
  const result = await runProcess(path, ['-e', PROBE_SCRIPT], {
    timeoutMs,
    ...(signal === undefined ? {} : { signal }),
    maxOutputChars: 4096,
  })
  if (result.spawnError !== undefined) return { error: `spawn failed: ${result.spawnError}` }
  if (result.timedOut) return { error: `timed out after ${timeoutMs}ms` }
  if (result.aborted) return { error: 'aborted' }
  if (result.exitCode !== 0) {
    const detail = (result.stderr.trim() || result.stdout.trim()).split('\n')[0] ?? ''
    return { error: `exit ${result.exitCode ?? 'null'}${detail === '' ? '' : `: ${detail}`}` }
  }
  const line = result.stdout.trim()
  const [version, abi] = line.split('|')
  if (version === undefined || abi === undefined) {
    return { error: `unexpected output: ${line.slice(0, 200)}` }
  }
  return { version, abi }
}

/** Version declared by the DSH runtime manifest, when readable. */
function readRuntimeManifest(): { node: string | null; root: string | null } {
  const starts: string[] = []
  if (process.env.DSH_NODE_EXECUTABLE) starts.push(dirname(process.env.DSH_NODE_EXECUTABLE))
  if (process.env.DSH_INSTALL_DIR) starts.push(process.env.DSH_INSTALL_DIR)
  for (const prefix of knownPrefixes()) starts.push(prefix)

  for (const start of starts) {
    let dir = resolve(start)
    for (let depth = 0; depth < MAX_WALK_UP; depth += 1) {
      const manifestPath = join(dir, RUNTIME_MANIFEST_RELATIVE)
      if (existsSync(manifestPath)) {
        const { value } = readJsonFile(manifestPath)
        const record = asRecord(value)
        const node = record !== undefined && typeof record.node === 'string' ? record.node : null
        return { node, root: join(dir, 'resources', 'runtime', 'primary-runtime') }
      }
      const parent = dirname(dir)
      if (parent === dir) break
      dir = parent
    }
  }
  return { node: null, root: null }
}

/**
 * Candidates that locate the DSH-bundled runtime, *independent of* an explicit
 * `nodePath`.
 *
 * The reference ABI must never be taken from the caller's own choice. Building
 * the reference list from `nodeCandidates(nodePath)` breaks exactly when it
 * matters most: if `nodePath` points at the bundled binary, de-duplication keeps
 * only the `config` label for that path, the remaining non-config candidates
 * (`known-prefix` entries) do not exist on this machine, and the reference
 * collapses to `null` — so `expectedAbi`/`abiMatch` become `null` and the
 * anti-silent-fallback guard is skipped for the one configuration it exists to
 * police.
 */
function bundledCandidates(): Array<{ label: string; candidate: string; source: NodeSource }> {
  return nodeCandidates().filter((entry) => entry.source !== 'config')
}

/** Compare two binaries, tolerating Windows' case-insensitive paths. */
function sameBinary(left: string, right: string): boolean {
  return process.platform === 'win32'
    ? left.toLowerCase() === right.toLowerCase()
    : left === right
}

/**
 * True when a path *is* the DSH-bundled runtime binary, judged by its layout
 * (`resources/runtime/primary-runtime/dependencies/node/bin/node.exe`) rather
 * than by any machine-specific prefix. This is the last line of defence: if the
 * DSH environment variables are all absent and no install root can be walked to,
 * a `nodePath` that itself sits in the runtime layout still defines the ABI
 * reference — otherwise the guard would silently disappear in that case too.
 */
function looksBundled(candidate: string): boolean {
  const normalise = (value: string): string => (process.platform === 'win32' ? value.toLowerCase() : value)
    .replaceAll('\\', '/')
    .replace(/\/+$/, '')
  return normalise(candidate).endsWith(normalise(runtimeNodeRelative()))
}

/**
 * Execute the first usable bundled candidate and return it as the ABI
 * reference. A binary that exists but cannot report its ABI is skipped rather
 * than accepted, because a broken shim must not define what "compatible" means.
 */
async function probeBundledReference(
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ path: string | null; probe: NodeProbe | undefined; rejected: string[] }> {
  const rejected: string[] = []
  for (const entry of bundledCandidates()) {
    if (!isFile(entry.candidate)) continue
    const probe = await probeNode(entry.candidate, timeoutMs, signal)
    if (probe.version !== undefined && probe.abi !== undefined) {
      return { path: entry.candidate, probe, rejected }
    }
    rejected.push(`${entry.candidate}: ${probe.error ?? 'could not read version'}`)
  }
  return { path: null, probe: undefined, rejected }
}

/**
 * `NODE_MODULE_VERSION` published for each Node major DSH has shipped, used when
 * the bundled binary itself cannot be located. Without this fallback a caller
 * that points `nodePath` at the bundled binary on a host whose DSH environment
 * variables are absent would get `expectedAbi: null` — i.e. no ABI check at all
 * in exactly the configuration the check exists to police.
 */
const ABI_BY_MAJOR: Readonly<Record<string, string>> = {
  '18': '108',
  '20': '115',
  '22': '127',
  '23': '131',
  '24': '137',
  '25': '141',
}

/** ABI implied by a Node version string (`24.21.0` → `137`), or null. */
export function abiForNodeVersion(version: string | null): string | null {
  if (version === null) return null
  const match = /^v?(\d+)(?:\.|$)/.exec(version)
  const major = match?.[1]
  return major === undefined ? null : ABI_BY_MAJOR[major] ?? null
}

/** Node resolution plus the bundled binary it was compared against. */
export interface NodeProbeOutcome {
  /** The resolution, or null when nothing usable was found. */
  resolution: NodeResolution | null
  /** Human-readable failure when {@link resolution} is null. */
  error: string | null
  /** Absolute path of the DSH-bundled binary, when one exists at all. */
  bundledPath: string | null
  /** Node version declared by the DSH runtime manifest. */
  manifestVersion: string | null
}

/**
 * Resolve the Node binary.
 *
 * @param nodePath — explicit override from the plugin config.
 * @param timeoutMs — per-candidate execution budget.
 * @param signal — tool cancellation.
 */
export async function resolveNode(
  nodePath: string | undefined,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<NodeProbeOutcome> {
  const candidates = nodeCandidates(nodePath)
  const manifest = readRuntimeManifest()
  const attempts: Attempt[] = []

  // The bundled binary is the reference: whatever the winner is, its ABI is
  // compared against this one so a system Node cannot slip through. It is
  // located from the environment alone — never from `nodePath` — so an explicit
  // override cannot define the yardstick it is measured against.
  const reference = await probeBundledReference(timeoutMs, signal)
  let bundledPath = reference.path
  let bundledProbe = reference.probe
  // If the DSH environment is stripped and no install root can be derived, an
  // explicit `nodePath` that itself lives in the runtime layout still proves
  // which binary is the reference. Without this the ABI check would vanish in
  // exactly the case where nothing else identifies the bundled runtime.
  if (bundledPath === null && nodePath !== undefined && looksBundled(nodePath)) {
    const selfProbe = await probeNode(resolve(nodePath), timeoutMs, signal)
    if (selfProbe.version !== undefined && selfProbe.abi !== undefined) {
      bundledPath = resolve(nodePath)
      bundledProbe = selfProbe
    }
  }
  // Last resort: the manifest names the Node version DSH ships, so its ABI is
  // known even when no binary could be executed.
  const fallbackAbi = abiForNodeVersion(manifest.node)

  // When the winner *is* the reference binary we already probed it; when the
  // reference is missing the caller's own probe stands in, so the resolution
  // still reports a real version and the caller can explain the gap.
  for (const entry of candidates) {
    if (!isFile(entry.candidate)) {
      attempts.push({
        label: entry.label,
        candidate: entry.candidate,
        ok: false,
        reason: isAbsolute(entry.candidate) ? 'not found' : 'not an absolute path',
      })
      continue
    }
    const probe = bundledPath !== null && sameBinary(entry.candidate, bundledPath) && bundledProbe !== undefined
      ? bundledProbe
      : await probeNode(entry.candidate, timeoutMs, signal)
    if (probe.version === undefined || probe.abi === undefined) {
      attempts.push({
        label: entry.label,
        candidate: entry.candidate,
        ok: false,
        reason: probe.error ?? 'could not read version',
      })
      continue
    }
    attempts.push({ label: entry.label, candidate: entry.candidate, ok: true })

    const expectedAbi = bundledProbe?.abi ?? fallbackAbi
    const abiMatch = expectedAbi === null ? null : probe.abi === expectedAbi
    const resolution: NodeResolution = {
      path: entry.candidate,
      source: entry.source,
      version: probe.version,
      abi: probe.abi,
      expectedVersion: manifest.node,
      expectedAbi,
      abiMatch,
      attempts,
    }
    // A non-matching ABI is not rejected here: the caller decides whether it is
    // a hard error (config-specified) or a warning. Rejecting would silently
    // fall through to the next candidate, which is exactly the "silent
    // fallback" the design forbids.
    return { resolution, error: null, bundledPath, manifestVersion: manifest.node }
  }

  const referenceNote = reference.rejected.length === 0
    ? ''
    : ` The bundled binary could not be probed: ${reference.rejected.join('; ')}.`
  const error = nodePath !== undefined
    ? `The Node binary from \`nodePath\` (${nodePath}) is unusable, and no DSH-bundled Node 24 runtime was found. `
      + 'Cocos native modules are compiled for Node 24 (ABI 137) and crash on the system Node 25 (ABI 141).'
      + referenceNote
    : 'Cannot find the DSH-bundled Node 24 runtime (resources/runtime/primary-runtime/dependencies/node/bin/node.exe). '
      + 'Do not point the plugin at the system Node: Cocos native modules are compiled for Node 24 (ABI 137) '
      + 'and crash on Node 25 with NODE_MODULE_VERSION 137 vs 141.'
      + referenceNote
  return { resolution: null, error, bundledPath, manifestVersion: manifest.node }
}
