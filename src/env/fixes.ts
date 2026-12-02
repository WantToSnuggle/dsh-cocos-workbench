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

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { missingPlatformPackages } from './doctor.js'
import { profilePatchPath } from './profile.js'
import type { EnvironmentSnapshot, FixSuggestion, RequiredFileCheck } from './types.js'

/** Quote a path for display in a `cd` line when it contains spaces. */
function displayPath(path: string): string {
  return /[\s&^]/.test(path) ? `"${path}"` : path
}

/**
 * Where DSH keeps this profile's loader patches.
 *
 * Re-exported from {@link profilePatchPath} in `./profile.js` so a caller that
 * only builds repairs does not have to know which module owns the rule, and so
 * two copies of an environment-variable rule cannot drift apart. Kept as a
 * named export here because the repair suggestions are its public face.
 */
export { profilePatchPath }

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

/** The row identity this plugin ships in its own `cordis.patch.yml`. */
const BUNDLE_ROW_ID = 'cocos4'
/** The package name the shipped row declares; also this package's `name`. */
const BUNDLE_ROW_NAME = 'dsh-cocos-workbench'

/** One row of the profile's `cordis.patch.yml`, as far as a repair snippet needs it. */
interface ProfileRow {
  /** Row identity — the stable key every later patch layer overwrites by. */
  id: string
  /**
   * Row name, which must equal the installed package name.
   *
   * `null` when the profile has no row for this plugin yet. The name is then
   * genuinely unknown: the loader rejects a row whose `name:` does not match the
   * installed package, so a snippet that omits the line is incomplete and a
   * snippet that invents one fails at load time.
   */
  name: string | null
  /** True when the name came from the profile instead of this package's own metadata. */
  derived: boolean
}

/** Strip one layer of YAML quoting from a scalar. */
export function unquote(value: string): string {
  const trimmed = value.trim()
  if (trimmed.length >= 2 && (trimmed[0] === "'" || trimmed[0] === '"')) {
    const last = trimmed[trimmed.length - 1]
    if (last === trimmed[0]) {
      // 单引号标量里只有一条转义规则：两个单引号表示一个单引号。双引号标量里的转义序列
      // 原样保留——路径里不会出现它们，盲目反转义只会改写用户的值。
      return trimmed[0] === "'" ? trimmed.slice(1, -1).replaceAll("''", "'") : trimmed.slice(1, -1)
    }
  }
  return trimmed
}

/**
 * Read `id`/`name` pairs out of a `cordis.patch.yml`.
 *
 * The file is a list of rows, each introduced by `- id: <identity>` and carrying a
 * `name:` that the loader requires to equal the package name. A full YAML parse
 * would be the wrong tool here: the repair suggestion needs two scalars from a
 * file it must not fail on, and a hand-edited patch file is exactly the kind of
 * input a strict parser rejects wholesale.
 */
export function parsePatchRows(text: string): Array<{ id: string | null; name: string | null }> {
  const rows: Array<{ id: string | null; name: string | null }> = []
  let current: { id: string | null; name: string | null } | null = null
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    const idMatch = /^-\s*id:\s*(.+)$/.exec(line)
    if (idMatch !== null) {
      current = { id: unquote(idMatch[1] ?? ''), name: null }
      rows.push(current)
      continue
    }
    const nameMatch = /^name:\s*(.+)$/.exec(line)
    if (nameMatch !== null && current !== null && current.name === null) {
      current.name = unquote(nameMatch[1] ?? '')
    }
  }
  return rows
}

/**
 * The row a repair snippet must name, read from the profile it will be pasted into.
 *
 * The `name:` a row declares is whatever package the profile has installed, so it
 * is read back instead of assumed: a snippet that hardcodes this package's own
 * `name` would be rejected by the loader — "no such package" — for any profile
 * that installed it under a different key. Matching is by `id` first, because the
 * id is the row's stable identity across every patch layer; a row whose id moved
 * but whose name is still ours is accepted too, since the loader keys on the name.
 */
export function effectiveProfileRow(): ProfileRow {
  const patchPath = profilePatchPath()
  if (patchPath !== null) {
    try {
      const rows = parsePatchRows(readFileSync(patchPath, 'utf8'))
      const ours = rows.find((row) => row.id === BUNDLE_ROW_ID)
        ?? rows.find((row) => row.name === BUNDLE_ROW_NAME)
      if (ours !== undefined) {
        return { id: ours.id ?? BUNDLE_ROW_ID, name: ours.name, derived: ours.name !== null }
      }
    } catch {
      // An unreadable profile is not a reason to lose the suggestion: the
      // fallback below is still a valid row, just one the user may have to rename.
    }
  }
  // No row to read: the id is stable enough to suggest, the name is not.
  return { id: BUNDLE_ROW_ID, name: null, derived: false }
}

/**
 * The `- id:` / `name:` header of a snippet, as list items to splice into a
 * command block.
 *
 * `name:` is left out when the profile could not supply it, so the pasted YAML
 * never asserts a package name this profile does not have.
 */
function rowHeader(row: ProfileRow): string[] {
  return row.name === null
    ? [`- id: ${row.id}`]
    : [`- id: ${row.id}`, `  name: ${row.name}`]
}

/**
 * Explain a fallback row name, so a pasted snippet is never silently wrong.
 *
 * Returns `undefined` when the name was read from the profile (nothing to say).
 */
function rowNameNote(row: ProfileRow, hint: ConfigHint): string | undefined {
  if (row.derived) return undefined
  return `The profile at ${hint.where} has no row for this plugin yet, so the snippet omits \`name:\`. `
    + 'Fill it in with the package name this plugin is installed under — the loader rejects a row whose '
    + `name does not match it. (${BUNDLE_ROW_NAME} is the name this package publishes under.)`
}

/** Build one suggestion, keeping the argv parallel to the display command. */
function fix(
  problem: string,
  cwd: string,
  script: string,
  note?: string,
  hint?: string,
): FixSuggestion {
  const command = `npm run ${script}`
  return {
    problem,
    cwd,
    command,
    argv: ['npm', 'run', script],
    ...(note === undefined ? {} : { note }),
    ...(hint === undefined ? {} : { hint }),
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
    const row = effectiveProfileRow()
    fixes.push({
      problem: snapshot.nodeError ?? 'No usable Node runtime was found.',
      cwd: hint.directory ?? process.cwd(),
      command: [
        `Add nodePath to the ${row.id} entry in ${hint.where}:`,
        '',
        ...rowHeader(row),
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
      ...(rowNameNote(row, hint) === undefined ? {} : { note: rowNameNote(row, hint) }),
    })
  } else if (snapshot.node.abiMatch === false) {
    const hint = configHint()
    const row = effectiveProfileRow()
    fixes.push({
      problem: `The configured Node (${snapshot.node.path}) reports ABI ${snapshot.node.abi ?? '?'} but the `
        + `DSH-bundled runtime reports ABI ${snapshot.node.expectedAbi ?? '?'}. Cocos native modules will fail `
        + 'with NODE_MODULE_VERSION mismatch.',
      cwd: hint.directory ?? process.cwd(),
      command: [
        `Remove nodePath from the ${row.id} entry in ${hint.where} so the DSH-bundled runtime is used again:`,
        '',
        ...rowHeader(row),
        '  config:',
        '    enabled: true',
        '',
        'Or point nodePath at the bundled Node 24 instead: '
          + '<DSH install>/resources/runtime/primary-runtime/dependencies/node/bin/node.exe',
      ].join('\n'),
      ...(rowNameNote(row, hint) === undefined ? {} : { note: rowNameNote(row, hint) }),
    })
  }

  // ── CLI ─────────────────────────────────────────────────────────────────
  if (cliRoot === null) {
    // Nothing can be probed without the checkout: no config.local.json, no
    // packages/engine, and the fixed install root is the only place an engine
    // could still turn up. So this one fix has to carry the whole recovery, and
    // it has to be a *configuration* instruction — there is no command to run
    // that would conjure a checkout.
    const hint = configHint()
    const row = effectiveProfileRow()
    fixes.push({
      problem: snapshot.cliError ?? 'No cocos-cli checkout was found.',
      cwd: hint.directory ?? process.cwd(),
      command: [
        'Call cocos_configure_env with the two paths (cocos_find_env validates them first):',
        '',
        '  { "cliPath": "<cocos-cli checkout>", "enginePath": "<Engine SDK root>" }',
        '',
        `That writes both files and re-probes in the same call. To edit ${hint.where} by hand instead, set cliPath `
          + `(and enginePath) on the entry with id: ${row.id}:`,
        '',
        ...rowHeader(row),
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
      note: [
        'The checkout is the thing that must exist first: the engine probe, config.local.json and '
          + 'packages/engine all hang off it, which is why the engine is reported as NOT FOUND too.',
        ...(rowNameNote(row, hint) === undefined ? [] : [rowNameNote(row, hint) as string]),
      ].join(' '),
      agentAction: {
        tool: 'cocos_configure_env',
        args: { cliPath: '<cocos-cli checkout>', enginePath: '<Engine SDK root>' },
        effect: `Writes cliPath and enginePath into the ${row.id} row of ${hint.where} and into the profile-local `
          + 'override, then re-probes so the next tool call sees the new answer without a reload.',
      },
    })
    return fixes
  }

  if (!snapshot.cli!.configLocal.present) {
    // `setup:cli` does NOT write this file (workflow/setup-dev.js only reads it), and it
    // throws when the engine it points at is missing — so suggesting it here is both
    // wrong and self-defeating. The file is one line of JSON; say so and stop.
    fixes.push({
      problem: 'The CLI has no config.local.json, so it has no local engine pointer and will only '
        + 'look in packages/engine (which a source checkout does not have).',
      cwd: cliRoot,
      command: [
        `Create ${join(cliRoot, 'config.local.json')} with:`,
        '',
        '  { "enginePath": "<path to the engine checkout, relative to the CLI root>" }',
        '',
        'The path is resolved against the CLI root, not the process cwd. No npm script writes this '
        + 'file: `setup:cli` only reads it.',
      ].join('\n'),
    })
  }

  // ── Engine ──────────────────────────────────────────────────────────────
  if (engineRoot === null) {
    // The CLI is known here, so only the engine half is missing. Say exactly
    // that, and do not repeat the cliPath instruction the user already obeyed.
    const hint = configHint()
    const row = effectiveProfileRow()
    // Skipped candidates (the ones that hang off an unresolved CLI) are recorded
    // for diagnosis but were never actually probed, so they must not be
    // presented as "probed: …".
    const probed = snapshot.engine.attempts
      .filter((attempt) => attempt.skipped !== true)
      .map((attempt) => attempt.candidate)
      .join(' | ')
    fixes.push({
      problem: 'No Engine SDK was found at any of the probed locations.',
      cwd: hint.directory ?? process.cwd(),
      command: [
        'Call cocos_configure_env with the engine root (cocos_find_env validates it first):',
        '',
        '  { "enginePath": "<Engine SDK root>" }',
        '',
        `That writes both files and re-probes in the same call. To edit ${hint.where} by hand instead, add `
          + `enginePath to the ${row.id} entry:`,
        '',
        ...rowHeader(row),
        '  config:',
        '    enabled: true',
        '    enginePath: <Engine SDK root>',
        '',
        ENGINE_PATH_MEANS,
        'Only enginePath is needed here — the CLI checkout is already resolved.',
        'Alternative without touching YAML: export COCOS_ENGINE_PATH before DSH starts.',
      ].join('\n'),
      agentAction: {
        tool: 'cocos_configure_env',
        args: { enginePath: '<Engine SDK root>' },
        effect: `Writes enginePath into the ${row.id} row of ${hint.where} and into the profile-local override, `
          + 'then re-probes so the engine resolves without a reload.',
      },
      // A skipped candidate was never probed, so the count is what a user needs to
      // hear; naming the paths would read as "these were tried and failed".
      note: [
        probed === ''
          ? 'Nothing engine-shaped could be probed at all: every candidate depends on the CLI checkout, '
            + 'the project settings or an explicit path, and none of those supplied one.'
          : `Probed: ${probed}`,
        ...(snapshot.engine.attempts.some((attempt) => attempt.skipped === true)
          ? [
            `${snapshot.engine.attempts.filter((attempt) => attempt.skipped === true).length} candidate(s) `
              + 'were not probed at all because the checkout they hang off was not found.',
          ]
          : []),
        ...(rowNameNote(row, hint) === undefined ? [] : [rowNameNote(row, hint) as string]),
      ].join(' '),
    })
    return fixes
  }

  const missing = classifyMissingFiles(snapshot.requiredFiles)
  if (missing.source.length > 0) {
    const hint = configHint()
    const row = effectiveProfileRow()
    fixes.push({
      problem: `The engine at ${engineRoot} is missing source files required by the compatibility policy: `
        + `${missing.source.join(', ')}. This is not a complete Engine SDK checkout.`,
      cwd: hint.directory ?? process.cwd(),
      command: [
        'Call cocos_configure_env with a complete engine root once you have one:',
        '',
        '  { "enginePath": "<complete Engine SDK root>" }',
        '',
        `That writes both files and re-probes in the same call. To edit ${hint.where} by hand instead, point `
          + 'enginePath at a complete cocos-creator checkout:',
        '',
        ...rowHeader(row),
        '  config:',
        '    enabled: true',
        '    enginePath: <Engine SDK root>',
        '',
        ENGINE_PATH_MEANS,
      ].join('\n'),
      agentAction: {
        tool: 'cocos_configure_env',
        args: { enginePath: '<complete Engine SDK root>' },
        effect: 'Replaces enginePath with the complete checkout and re-probes; the partial tree stays where it is.',
      },
      note: [
        'No npm script can patch this: the CLI cannot invent a missing cc.config.json or macro.ts, '
          + 'so the engine tree itself is wrong or partial. Re-clone it, or point at the checkout that is complete.',
        ...(rowNameNote(row, hint) === undefined ? [] : [rowNameNote(row, hint) as string]),
      ].join(' '),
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
      `The engine at ${engineRoot} is missing TypeScript declarations: ${missing.declarations.join(', ')}. `
      + 'The declaration bundler logs its own failures without failing the npm script, so exit code 0 '
      + 'proves nothing here.',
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
      `${NPM_NOTE} Optional: builds do not read engine-sdk.json, so a source checkout never has it. `
      + 'The script needs the compiled engine and room for a second copy of the tree, and it refuses an '
      + 'existing output directory.',
      // 可选修复：清单从哪来、为什么跑完警告还在，都要写在命令旁边（按 workflow/pack-sdk.js 的实际行为）。
      'optional — skip unless the user wants a reproducible engine identity. `pack:engine-sdk` copies the '
      + 'engine the CLI itself resolves (config.local.json#enginePath, else packages/engine) into a NEW '
      + 'directory, by default <cli>/.publish/sdk/cocos-engine-sdk-<version>-<platform>-<arch>/, and writes '
      + 'engine-sdk.json there (engineVersion plus a sha256 revision over the file list). A source checkout '
      + 'never gets the file, so the warning stays until that directory is the engine in use: '
      + 'cocos_configure_env { "enginePath": "<that directory>" }.',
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

  // ── CLI platform assets ─────────────────────────────────────────────────
  // `npm run build` empties dist before it rebuilds it, so an interrupted build
  // leaves a dist that still has dist/cli.js (acceptCliCheckout accepts it) but no
  // platform packages — and every build then dies with "Unsupported platform".
  const missingPlatforms = missingPlatformPackages(cliRoot)
  if (missingPlatforms.length > 0) {
    fixes.push(fix(
      `The CLI dist at ${cliRoot} has no platform package for ${missingPlatforms.join(', ')}. `
      + '`npm run build` empties dist before rebuilding it, so an interrupted CLI build leaves this '
      + 'exact state, and every build then fails with "Unsupported platform <id> for build command!".',
      cliRoot,
      'build:platform-views',
      `${NPM_NOTE} This re-emits only the platform assets; run the full \`npm run build\` if other `
      + 'dist output is missing too. Re-running is safe: the build clears dist first.',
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
      `${NPM_NOTE} Optional: only texture compression and lightmap baking need these tools. Ask the user `
      + 'before downloading.',
      // 可选修复：约 500 MB 的下载不能成为默认动作（按 workflow/download-tools.js 的实际行为）。
      'optional — skip unless the project needs texture compression or lightmap baking, and ask the user '
      + 'before downloading. `download-tools` fetches the missing entries from download.cocos.com into '
      + '<cli>/static/tools, roughly 500 MB in total. An entry whose directory already exists is skipped, '
      + 'so delete that directory to force a re-download — there is no --force flag.',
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
