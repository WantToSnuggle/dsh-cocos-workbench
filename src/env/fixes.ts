/**
 * Repair suggestions for the half-installed states the probes detect.
 *
 * A doctor report is only useful if it ends in something the user can paste.
 * Every entry below names a real npm script from one of the two checkouts, plus
 * the directory that script must run in — `compiler:engine` lives in
 * `cocos-cli-main`, `build:declaration` lives in the engine checkout, and
 * running either in the wrong directory produces a confusing "missing script"
 * error.
 *
 * One platform quirk is encoded here: the DSH-bundled Node ships without npm
 * (`dependencies/node/node_modules` has no `npm` package), so every suggestion
 * carries a note telling the caller to run it with their own Node/npm rather
 * than the bundled binary.
 *
 * @module dsh-cocos-workbench/env/fixes
 */

import { dirname, join } from 'node:path'
import type { EnvironmentSnapshot, FixSuggestion, RequiredFileCheck } from './types.js'

/** Quote a path for display in a `cd` line when it contains spaces. */
function displayPath(path: string): string {
  return /[\s&^]/.test(path) ? `"${path}"` : path
}

/**
 * Where DSH keeps this profile's loader patches.
 *
 * A missing `cliPath` / `enginePath` is a *configuration* problem, and the only
 * place that configuration can be written is the `cocos4` entry in the profile's
 * `cordis.patch.yml`. Telling the user to "set `cliPath`" is useless unless the
 * message names that file, so the path is derived from the same environment
 * variables DSH itself exports. Returns `null` when nothing identifies the
 * profile — the caller then describes the file by role instead.
 */
export function profilePatchPath(): string | null {
  const profileDir = process.env.DSH_PROFILE_DIR
  if (profileDir !== undefined && profileDir.trim() !== '') {
    return join(profileDir, 'cordis.patch.yml')
  }
  const home = process.env.DSH_HOME
  if (home === undefined || home.trim() === '') return null
  const profile = process.env.DSH_PROFILE
  if (profile !== undefined && profile.trim() !== '') {
    return join(home, 'profiles', profile, 'cordis.patch.yml')
  }
  return join(home, 'cordis.patch.yml')
}

/** The config-file facts shared by every "you never told us where it is" fix. */
interface ConfigHint {
  /** Human-readable name of the file, absolute when it could be derived. */
  where: string
  /** Directory holding that file, for the `cwd` field; `null` when unknown. */
  directory: string | null
}

function configHint(): ConfigHint {
  const patchPath = profilePatchPath()
  if (patchPath === null) {
    return { where: "your DSH profile's cordis.patch.yml", directory: null }
  }
  return { where: patchPath, directory: dirname(patchPath) }
}

/** What `cliPath` has to point at, in terms the user can verify by looking. */
const CLI_PATH_MEANS =
  '`cliPath` is the cocos-cli checkout root: the directory holding `dist/cli.js` and '
  + '`package.json`. Not `dist` itself, and not a `cocos` launcher found on PATH.'

/** What `enginePath` has to point at. */
const ENGINE_PATH_MEANS =
  '`enginePath` is an Engine SDK root: the directory holding `package.json`, `cc.config.json` '
  + 'and `bin/.declarations/cc.d.ts` (a built cocos-creator checkout).'

/** Build one suggestion, keeping the argv parallel to the display command. */
function fix(
  problem: string,
  cwd: string,
  script: string,
  note?: string,
): FixSuggestion {
  const command = `npm run ${script}`
  return {
    problem,
    cwd,
    command,
    argv: ['npm', 'run', script],
    ...(note === undefined ? {} : { note }),
  }
}

/** Group the missing required files by the step that produces them. */
function classifyMissingFiles(checks: readonly RequiredFileCheck[]): {
  source: string[]
  loader: string[]
  declarations: string[]
} {
  const source: string[] = []
  const loader: string[] = []
  const declarations: string[] = []
  for (const check of checks) {
    if (check.present) continue
    if (check.file.startsWith('bin/.declarations/')) declarations.push(check.file)
    else if (check.file.startsWith('bin/')) loader.push(check.file)
    else source.push(check.file)
  }
  return { source, loader, declarations }
}

/** Note attached to every npm-based suggestion. */
const NPM_NOTE =
  'Run this with your own Node/npm (for example the system Node), not with the DSH-bundled node.exe: '
  + 'the bundled runtime ships without npm.'

/**
 * Derive repair suggestions from a resolved snapshot.
 *
 * The function only reads the snapshot; it never probes the filesystem again, so
 * it stays cheap and consistent with the report the model just saw.
 */
export function suggestFixes(snapshot: Omit<EnvironmentSnapshot, 'fixes'>): FixSuggestion[] {
  const fixes: FixSuggestion[] = []
  const cliRoot = snapshot.cli?.root ?? null
  const engineRoot = snapshot.engine.path

  // ── Node ────────────────────────────────────────────────────────────────
  if (snapshot.node === null) {
    const hint = configHint()
    fixes.push({
      problem: snapshot.nodeError ?? 'No usable Node runtime was found.',
      cwd: hint.directory ?? process.cwd(),
      command: [
        `Add nodePath to the cocos4 entry in ${hint.where}:`,
        '',
        '- id: cocos4',
        '  name: dsh-cocos-workbench',
        '  config:',
        '    enabled: true',
        '    nodePath: <DSH-bundled Node 24>',
        '',
        '`nodePath` is the Node 24 binary that ships with DSH: '
          + '<DSH install>/resources/runtime/primary-runtime/dependencies/node/bin/node.exe',
        'Never point it at the system Node 25: Cocos native modules are built for ABI 137 and the '
          + 'system Node 25 provides ABI 141 (NODE_MODULE_VERSION 137 vs 141).',
        'Usually you do not need this at all — leave `nodePath` unset and the plugin finds the bundled '
          + 'runtime from DSH_NODE_EXECUTABLE / DSH_INSTALL_DIR.',
      ].join('\n'),
    })
  } else if (snapshot.node.abiMatch === false) {
    const hint = configHint()
    fixes.push({
      problem: `The configured Node (${snapshot.node.path}) reports ABI ${snapshot.node.abi ?? '?'} but the `
        + `DSH-bundled runtime reports ABI ${snapshot.node.expectedAbi ?? '?'}. Cocos native modules will fail `
        + 'with NODE_MODULE_VERSION mismatch.',
      cwd: hint.directory ?? process.cwd(),
      command: [
        `Remove nodePath from the cocos4 entry in ${hint.where} so the DSH-bundled runtime is used again:`,
        '',
        '- id: cocos4',
        '  name: dsh-cocos-workbench',
        '  config:',
        '    enabled: true',
        '',
        'Or point nodePath at the bundled Node 24 instead: '
          + '<DSH install>/resources/runtime/primary-runtime/dependencies/node/bin/node.exe',
      ].join('\n'),
    })
  }

  // ── CLI ─────────────────────────────────────────────────────────────────
  if (cliRoot === null) {
    // Nothing can be probed without the checkout: no config.local.json, no
    // packages/engine, no `<cli>/../engine-src`. So this one fix has to carry
    // the whole recovery, and it has to be a *configuration* instruction —
    // there is no command to run that would conjure a checkout.
    const hint = configHint()
    fixes.push({
      problem: snapshot.cliError ?? 'No cocos-cli checkout was found.',
      cwd: hint.directory ?? process.cwd(),
      command: [
        `Open ${hint.where} and set cliPath (and enginePath) on the entry with id: cocos4:`,
        '',
        '- id: cocos4',
        '  name: dsh-cocos-workbench',
        '  config:',
        '    enabled: true',
        '    cliPath: <cocos-cli checkout>',
        '    enginePath: <Engine SDK root>',
        '',
        CLI_PATH_MEANS,
        ENGINE_PATH_MEANS,
        'Then reload the profile so the plugin is constructed again (editing the file alone does not re-run apply).',
        'Alternative without touching YAML: export COCOS_CLI_PATH and COCOS_ENGINE_PATH before DSH starts.',
      ].join('\n'),
      note: 'The checkout is the thing that must exist first: the engine probe, config.local.json and '
        + 'packages/engine all hang off it, which is why the engine is reported as NOT FOUND too.',
    })
    return fixes
  }

  if (!snapshot.cli!.configLocal.present) {
    fixes.push(fix(
      'The CLI has no config.local.json, so it has no local engine pointer and will only look in '
      + 'packages/engine (which a source checkout does not have).',
      cliRoot,
      'setup:cli',
      `${NPM_NOTE} This writes config.local.json from the interactive setup defaults; `
      + 'alternatively create it by hand as {"enginePath": "<relative path to the engine>"}.',
    ))
  }

  // ── Engine ──────────────────────────────────────────────────────────────
  if (engineRoot === null) {
    // The CLI is known here, so only the engine half is missing. Say exactly
    // that, and do not repeat the cliPath instruction the user already obeyed.
    const hint = configHint()
    const probed = snapshot.engine.attempts.map((attempt) => attempt.candidate).join(' | ')
    fixes.push({
      problem: 'No Engine SDK was found at any of the probed locations.',
      cwd: hint.directory ?? process.cwd(),
      command: [
        `Add enginePath to the cocos4 entry in ${hint.where}:`,
        '',
        '- id: cocos4',
        '  name: dsh-cocos-workbench',
        '  config:',
        '    enabled: true',
        '    enginePath: <Engine SDK root>',
        '',
        ENGINE_PATH_MEANS,
        'Only enginePath is needed here — the CLI checkout is already resolved.',
        'Alternative without touching YAML: export COCOS_ENGINE_PATH before DSH starts.',
      ].join('\n'),
      note: probed === ''
        ? 'Nothing engine-shaped could be probed at all: every candidate depends on the CLI checkout, '
          + 'the project settings or an explicit path, and none of those supplied one.'
        : `Probed: ${probed}`,
    })
    return fixes
  }

  const missing = classifyMissingFiles(snapshot.requiredFiles)
  if (missing.source.length > 0) {
    const hint = configHint()
    fixes.push({
      problem: `The engine at ${engineRoot} is missing source files required by the compatibility policy: `
        + `${missing.source.join(', ')}. This is not a complete Engine SDK checkout.`,
      cwd: hint.directory ?? process.cwd(),
      command: [
        `Point enginePath at a complete cocos-creator checkout in ${hint.where}:`,
        '',
        '- id: cocos4',
        '  name: dsh-cocos-workbench',
        '  config:',
        '    enabled: true',
        '    enginePath: <Engine SDK root>',
        '',
        ENGINE_PATH_MEANS,
      ].join('\n'),
      note: 'No npm script can patch this: the CLI cannot invent a missing cc.config.json or macro.ts, '
        + 'so the engine tree itself is wrong or partial. Re-clone it, or point at the checkout that is complete.',
    })
  }
  if (missing.loader.length > 0) {
    fixes.push(fix(
      `The engine at ${engineRoot} has never been compiled: ${missing.loader.join(', ')} `
      + `${missing.loader.length === 1 ? 'is' : 'are'} missing.`,
      cliRoot,
      'compiler:engine',
      `${NPM_NOTE} This compiles the engine source (--force), which takes several minutes and several GB of RAM.`,
    ))
  }
  if (missing.declarations.length > 0) {
    fixes.push(fix(
      `The engine at ${engineRoot} is missing TypeScript declarations: ${missing.declarations.join(', ')}.`,
      engineRoot,
      'build:declaration',
      `${NPM_NOTE} Run it in the ENGINE checkout (cocos-creator), not in cocos-cli: `
      + 'the script exists only there. It emits bin/.declarations/cc.d.ts and cc.editor.d.ts.',
    ))
  }

  if (snapshot.engine.revision === null && engineRoot !== null) {
    fixes.push(fix(
      'engine-sdk.json is absent, so the engine has no recorded revision. Builds work, but the CLI cannot '
      + 'tell two source trees of the same version apart, and doctor reports a warning on every run.',
      cliRoot,
      'pack:engine-sdk',
      `${NPM_NOTE} This writes <engine>/engine-sdk.json with a content hash. It is required only for `
      + 'prepared-SDK installs and for reproducible diagnostics.',
    ))
  }

  for (const problem of snapshot.engine.problems) {
    fixes.push(fix(
      problem,
      engineRoot,
      'build',
      `${NPM_NOTE} Rebuild the engine, or re-run pack:engine-sdk in the CLI checkout to refresh the hash.`,
    ))
  }

  // ── Toolchain ───────────────────────────────────────────────────────────
  const toolchain = snapshot.toolchain
  if (toolchain !== null && !toolchain.complete) {
    const detail = toolchain.missing.length > 0
      ? `missing ${toolchain.missing.join(', ')}`
      : 'manifest.json is missing or unreadable'
    fixes.push(fix(
      `The CLI toolchain at ${toolchain.root} is incomplete: ${detail}. Builds that compress textures or `
      + 'bake lightmaps will fail late with a missing-executable error.',
      cliRoot,
      'download-tools',
      `${NPM_NOTE} Downloads roughly 500 MB on a cold cache; add -- --force to re-download intact entries.`,
    ))
  }

  return fixes
}

/**
 * True when the suggestion is something a shell can actually run.
 *
 * Only the npm-script suggestions carry an `argv`; the rest are configuration
 * guidance ("edit this YAML key"), and rendering a `cd` prefix in front of those
 * would claim a command exists when it does not.
 */
export function isRunnableFix(suggestion: FixSuggestion): boolean {
  return suggestion.argv !== undefined
}

/**
 * Render a suggestion for the tool output.
 *
 * Runnable fixes get the `cd <dir> && <command>` form. Guidance fixes are
 * returned as their (possibly multi-line) instruction with no `cd` prefix — the
 * `cwd` field still names the directory that holds the file to edit.
 */
export function describeFixLocation(suggestion: FixSuggestion): string {
  if (!isRunnableFix(suggestion)) return suggestion.command
  return `cd ${displayPath(suggestion.cwd)} && ${suggestion.command}`
}
