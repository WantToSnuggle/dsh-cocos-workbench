/**
 * cocos-cli checkout probe.
 *
 * The CLI is the only supported entry point for every Cocos operation (create,
 * build, doctor, the MCP server), so the resolver has to find its checkout root
 * and, along the way, read the two files that describe the engine it is bound
 * to: `config.local.json` (the CLI's own engine pointer) and
 * `engine-compatibility.json` (its compatibility policy).
 *
 * Probe order (design §8.2): explicit plugin config → explicit environment
 * variables → roots *derived* from where this plugin is installed → per-user
 * conventions. Nothing here is a machine-specific literal (design §5,
 * anti-goal 2): a path only enters the chain because the operator named it or
 * because it can be computed from the plugin's own location.
 *
 * The CLI's `dist/cli.js` is the only thing that must exist; everything else is
 * recorded for diagnostics.
 *
 * @module dsh-cocos-workbench/env/cli
 */

import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDirectory, isFile, readJsonFile, stringAt } from './fs-util.js'
import type { Attempt, CliResolution, CliSource, ConfigLocalStatus } from './types.js'

/** Directory holding this plugin's `lib/` (or `src/` in dev). */
export function pluginRootFromModule(moduleUrl: string): string {
  // <plugin>/lib/env/cli.js → <plugin>
  return resolve(fileURLToPath(moduleUrl), '..', '..', '..')
}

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

/** One probe candidate. */
interface CliCandidate {
  label: string
  root: string
  source: CliSource
}

/** How many ancestors of this plugin to search for a sibling checkout. */
const MAX_WALK_UP = 4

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

/**
 * Sibling `cocos-cli-main` checkouts, derived from where this plugin lives.
 *
 * `<workspace>/dsh-cocos-workbench` → `<workspace>/cocos-cli-main` is the layout this
 * plugin is developed in, and `<workspace>/plugins/dsh-cocos-workbench` →
 * `<workspace>/cocos-cli-main` is the layout it is installed in. Walking up
 * covers both without naming a drive letter.
 */
function derivedSiblings(pluginRoot: string): CliCandidate[] {
  const list: CliCandidate[] = []
  let dir = resolve(pluginRoot)
  for (let depth = 0; depth < MAX_WALK_UP; depth += 1) {
    const parent = dirname(dir)
    if (parent === dir) break
    list.push({
      label: depth === 0 ? 'plugin-sibling' : `ancestor-sibling:${depth}`,
      root: join(parent, 'cocos-cli-main'),
      source: depth === 0 ? 'plugin-sibling' : 'workspace-sibling',
    })
    dir = parent
  }
  return list
}

/**
 * Candidate checkout roots, in probe order.
 *
 * 1. explicit plugin config (`cliPath`);
 * 2. explicit environment overrides (`COCOS_CLI_PATH`, `COCOS_CLI_HOME`);
 * 3. roots derived from this plugin's own install location;
 * 4. a development workspace named by `COCOS_DEV_WORKSPACE`;
 * 5. per-user conventions (`%USERPROFILE%\cocos-cli`, `$HOME/cocos-cli`).
 *
 * No machine-specific literal appears here (design §5, anti-goal 2): every
 * candidate is either named by the operator or computed from the plugin.
 *
 * A candidate is accepted when `<root>/dist/cli.js` exists; a bare `dist/cli.js`
 * in the config is normalised back to its root so the engine probes have a base
 * directory to work from.
 */
function cliCandidates(cliPath: string | undefined, pluginRoot: string): CliCandidate[] {
  const list: CliCandidate[] = []

  if (cliPath !== undefined && cliPath.length > 0) {
    list.push({ label: 'config.cliPath', root: normalizeCliRoot(cliPath), source: 'config' })
  }

  // Environment overrides sit directly behind the plugin config: an operator who
  // exported one of these meant it, so it must beat anything we derive. They are
  // tagged `config` because that is what they are — an explicit decision, not a
  // lucky guess — and the label records which variable supplied it.
  for (const name of ['COCOS_CLI_PATH', 'COCOS_CLI_HOME'] as const) {
    const value = process.env[name]
    if (value !== undefined && value.length > 0) {
      list.push({ label: `env.${name}`, root: normalizeCliRoot(value), source: 'config' })
    }
  }

  list.push(...derivedSiblings(pluginRoot))

  const workspace = process.env.COCOS_DEV_WORKSPACE
  if (workspace !== undefined && workspace.length > 0) {
    list.push({
      label: 'env.COCOS_DEV_WORKSPACE:cocos-cli-main',
      root: join(resolve(workspace), 'cocos-cli-main'),
      source: 'workspace-sibling',
    })
  }

  for (const [name, base] of [
    ['USERPROFILE', process.env.USERPROFILE],
    ['HOME', process.env.HOME],
    ['LOCALAPPDATA', process.env.LOCALAPPDATA],
  ] as const) {
    if (base !== undefined && base.length > 0) {
      list.push({ label: `user-convention:${name}`, root: join(base, 'cocos-cli'), source: 'known-location' })
    }
  }

  const seen = new Set<string>()
  return list.filter((entry) => {
    const key = process.platform === 'win32' ? entry.root.toLowerCase() : entry.root
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/** Result of the CLI probe. */
export interface CliProbeOutcome {
  /** The resolution, or null when no checkout was found. */
  resolution: CliResolution | null
  /** Human-readable failure when {@link resolution} is null. */
  error: string | null
  /** Every candidate tested, in order — present even when nothing was found. */
  attempts: Attempt[]
}

/**
 * Resolve the cocos-cli checkout.
 *
 * @param cliPath — explicit override from the plugin config (root or script).
 * @param pluginRoot — this plugin's directory, for sibling probing.
 */
export function resolveCli(cliPath: string | undefined, pluginRoot: string): CliProbeOutcome {
  const attempts: Attempt[] = []

  for (const entry of cliCandidates(cliPath, pluginRoot)) {
    const script = join(entry.root, 'dist', 'cli.js')
    if (!isDirectory(entry.root)) {
      attempts.push({ label: entry.label, candidate: entry.root, ok: false, reason: 'directory not found' })
      continue
    }
    if (!isFile(script)) {
      attempts.push({ label: entry.label, candidate: entry.root, ok: false, reason: 'dist/cli.js not found' })
      continue
    }
    attempts.push({ label: entry.label, candidate: entry.root, ok: true })

    const pkg = readJsonFile(join(entry.root, 'package.json'))
    const version = stringAt(pkg.value, 'version')
    const resolution: CliResolution = {
      root: entry.root,
      script,
      source: entry.source,
      configLocal: readConfigLocal(entry.root),
      attempts,
      ...(version === undefined ? {} : { version }),
    }
    return { resolution, error: null, attempts }
  }

  const error = cliPath !== undefined
    ? `The cocos-cli checkout from \`cliPath\` (${cliPath}) does not contain dist/cli.js. `
      + 'Point `cliPath` at the checkout root (the directory holding dist/ and package.json).'
    : 'Cannot find the cocos-cli checkout (a directory containing dist/cli.js). '
      + 'Set `cliPath` in the plugin config, or export `COCOS_CLI_PATH`, to the checkout root; '
      + 'otherwise cocos-cli-main must sit next to this plugin.'
  return { resolution: null, error, attempts }
}
