/**
 * The system-prompt section that teaches the model how to drive Cocos, plus the
 * failure playbook behind it.
 *
 * Design §8.7 asks for a *short* section: the pipeline order, the traps that
 * cost the most time, and a pointer to `cocos_mcp_list` for everything else. It
 * deliberately does not list the server's ~105 MCP tools — that catalog is
 * discoverable at runtime and would bury the handful of tools that cover the
 * common path.
 *
 * The failure modes below are the same ten rows as the failure-mode table in
 * `README.md`. They live here as {@link FAILURE_PLAYBOOK} so the prompt, the
 * doctor copy and the verifier all quote one source instead of three drifting
 * copies.
 *
 * The section text is a *provider*, not a constant: `cocos_doctor` caches an
 * environment snapshot per process, and the prompt picks it up on the next
 * assembly, so the engine version and path appear as soon as the first doctor
 * call has run. Nothing is probed at load time — that would add seconds to every
 * session start, and the first tool call does it anyway.
 *
 * @module dsh-cocos-workbench/prompt
 */

import type { Context } from '@deepseek-ai/cordis'
import { environmentDefaults, peekEnvironment } from './env/resolver.js'
import type { EnvironmentSnapshot } from './env/types.js'

/** Section name; must be unique across the whole prompt assembly. */
export const PROMPT_SECTION_NAME = 'dsh-cocos-workbench:cocos'

/**
 * Order slot. 100-199 is the tool-guidance band: after the harness identity
 * (-100) and the deployment persona (0).
 */
export const PROMPT_ORDER = 120

/** Line budget; the verifier fails once the section grows past it. */
export const MAX_PROMPT_LINES = 30

/** One row of the failure playbook (mirrors the failure-mode table in README.md). */
export interface FailureMode {
  /** Stable id, used by the verifier and by tool copy. */
  readonly id: string
  /** What the user sees, quoting the error text where it exists. */
  readonly symptom: string
  /** Why it happens, in one sentence. */
  readonly cause: string
  /** The command or action that fixes it. */
  readonly fix: string
  /** What this plugin already does about it without being asked. */
  readonly automatic: string
  /**
   * Signal that identifies this mode in an error string.
   *
   * Only patterns that are unambiguous are listed: a false positive here tells
   * the model to run the wrong repair command, which is worse than saying
   * nothing. `path-encoding` has no entry for exactly that reason — an ENOENT
   * cannot be told apart from a genuinely missing file.
   *
   * Never add the `g` flag: {@link explainFailure} runs `test()` once per line,
   * and a stateful `lastIndex` would make the same pattern hit every other line.
   */
  readonly matches?: RegExp
}


/**
 * The failure modes, in the order a session meets them: environment first, then
 * the project, then the long-running processes.
 */
export const FAILURE_PLAYBOOK: readonly FailureMode[] = [
  {
    id: 'system-node',
    symptom: 'NODE_MODULE_VERSION 137 vs 141',
    cause: 'Cocos native modules are built for ABI 137 (Node 24); the system Node 25 is ABI 141. '
      + 'A global `cocos` command or an explicit `nodePath` points at it.',
    fix: 'unset `nodePath` in the plugin config so the DSH-bundled Node 24 is used, and drop any '
      + 'global `cocos` shim',
    automatic: 'The probe layer rejects a mismatched ABI instead of silently using it, and '
      + '`cocos_doctor` reports it as an error rather than a warning.',
    matches: /NODE_MODULE_VERSION|was compiled against a different Node\.js version/,
  },
  {
    id: 'engine-uncompiled',
    symptom: 'cocos_doctor lists missing `bin/*.js` in requiredFiles',
    cause: 'The engine checkout exists but was never compiled, so there is no loader (or no '
      + 'TypeScript declarations).',
    fix: 'run `npm run compiler:engine` in the cocos-cli checkout, then `npm run build:declaration` '
      + 'in the engine checkout',
    automatic: '`cocos_doctor` prints both commands, each with the directory it must run in.',
  },
  {
    id: 'toolchain-missing',
    symptom: 'a build fails late on a missing executable (texture compression or lightmap baking)',
    cause: 'The CLI toolchain download never ran, or was interrupted halfway. It is optional: builds that '
      + 'use neither feature run without it.',
    fix: 'ask the user first, then run `npm run download-tools` in the cocos-cli checkout (roughly 500 MB); '
      + '`npm run setup:cli` downloads it too',
    automatic: '`cocos_doctor` names the missing tools and marks the repair optional: an incomplete '
      + '`static/tools` alone is a warning, not something to fix unasked.',
  },
  {
    id: 'empty-project',
    symptom: 'Build parameter startScene("") validation failed (exit 34)',
    cause: 'A scaffolded project has no scene, and the builder default `startScene` is the empty '
      + 'string.',
    fix: 'call `cocos_scene_create { baseName: "Main" }` and build again — or scaffold with '
      + '`cocos_create`, which creates the scene for you',
    automatic: '`cocos_create` creates the start scene as part of scaffolding.',
    // Deliberately narrow: `startScene ("") validation failed` is ALSO the text of a
    // benign `[WARN] … will use default value` fallback that Cocos emits on every
    // successful build, so the loose `/startScene/` form accused good builds.
    matches: /startScene\s*\(\s*["']{2}\s*\)\s*validation failed/i,
  },
  {
    id: 'port-conflict',
    symptom: 'EADDRINUSE from `cocos start-mcp-server`, or a handshake timeout',
    cause: 'Port 9527 is already taken, by an earlier daemon or by an open editor.',
    fix: 'nothing to fix — `cocos_mcp_status` reports the port actually in use; set the plugin `port` '
      + 'config only to pin a different base',
    automatic: 'A free port is picked before spawning: 9527 first, then random candidates in '
      + '10000-60000.',
    matches: /EADDRINUSE|address already in use/i,
  },
  {
    id: 'daemon-crash',
    symptom: '`cocos_mcp_call` fails with a transport error or a handshake timeout',
    cause: 'The `start-mcp-server` child died: engine init failure, out of memory, or a killed '
      + 'process.',
    fix: 'fix the underlying problem, then call `cocos_mcp_status` with `restart: true`',
    automatic: 'One automatic restart per failure budget; once that is spent the build falls back to '
      + 'the cold `cocos build` CLI path.',
  },
  {
    id: 'build-timeout',
    symptom: 'the build task ends with failure code `build.timeout`',
    cause: 'A build exceeded 10 minutes: cold engine init, very large assets, or a hung tool.',
    fix: 'read `logPath` from the failed task, fix the step it names, then start the build again',
    automatic: 'The child process tree is killed at the deadline and the task keeps the log path.',
  },
  {
    id: 'path-encoding',
    symptom: 'ENOENT on a path that plainly exists, or a spawn EINVAL',
    cause: 'Chinese characters or spaces in a path that was quoted for a shell.',
    fix: 'pass paths as separate tool arguments, never as one shell string',
    automatic: 'Every spawn passes an argv array — no shell, no string concatenation.',
  },
  {
    id: 'platform-unregistered',
    symptom: '`Unsupported platform <id> for build command!`',
    cause: 'The CLI `dist` is a partial build: `dist/core/builder/platforms/<id>/package.json` is '
      + 'missing, so the platform never registers. `npm run build` empties `dist` first, so an '
      + 'interrupted CLI build leaves exactly this state.',
    fix: 're-run `npm run build` in the cocos-cli checkout (or `npm run build:platform-views` to '
      + 're-emit only the platform assets), then build again',
    automatic: 'Nothing yet — `cocos_doctor` suggests `build:platform-views` when one of the '
      + '`CLI_PLATFORMS` ids (PLATFORMS ∪ KNOWN_BUILD_PLATFORMS) has no `package.json` under '
      + '`dist/core/builder/platforms/`.',
    matches: /Unsupported platform \S+ for build command/i,
  },
  {
    id: 'declaration-silent',
    symptom: '`npm run build:declaration` prints an `Input file … not found.` error but exits 0, and '
      + '`bin/.declarations/cc.d.ts` never appears',
    cause: 'The declaration bundler catches its own failure and only logs it, so the npm script still '
      + 'exits 0. The exit code cannot be trusted here — only the artefacts can.',
    fix: 'check `bin/.declarations/cc.d.ts` and `cc.editor.d.ts` exist; if not, run '
      + '`npm run build:declaration` in the engine checkout and read its stderr. When the missing-input '
      + 'array lists `native/external/emscripten/` paths, that directory is absent (a source archive has '
      + 'no submodule): fetch the `emscripten` subdirectory of `cocos/cocos-engine-external` with '
      + '`cocos_fetch` (`tree` mode) and build again. The array\'s last entry (`virtual-cc.d.ts`) is a red '
      + 'herring. Then call `cocos_doctor`',
    automatic: '`cocos_doctor` reports missing declarations from `requiredFiles`, so the gap surfaces '
      + 'there even though npm exited 0.',
    matches: /Input file .* not found\./i,
  },
]

/** The project the tools default to, as the prompt should name it. */
function describeProject(snapshot: EnvironmentSnapshot | undefined): string {
  const configured = environmentDefaults().projectPath
  if (configured !== undefined) return configured
  if (snapshot?.project !== undefined && snapshot.project !== null) return snapshot.project
  return 'not configured — pass `project` to every tool'
}

/** The engine the probe found, or an honest "nothing probed yet". */
function describeEngine(snapshot: EnvironmentSnapshot | undefined): string {
  if (snapshot === undefined) return 'not probed yet — call cocos_doctor'
  const { engine } = snapshot
  if (engine.path === null) return 'none found — cocos_doctor lists every location probed'
  const version = engine.version === null ? 'unknown version' : `v${engine.version}`
  const revision = engine.revision === null ? '' : ` (sdk ${engine.revision})`
  return `${version}${revision} at ${engine.path}`
}

/**
 * Build the section text for the current process state.
 *
 * Kept under {@link MAX_PROMPT_LINES} lines by construction: the playbook rows
 * are one line each, so the shape of the text is fixed no matter how long the
 * individual sentences get.
 */
export function buildCocosPromptText(): string {
  const snapshot = peekEnvironment()
  const lines: string[] = [
    '## Cocos Creator 4 (dsh-cocos-workbench)',
    '',
    `Project: ${describeProject(snapshot)}. Engine: ${describeEngine(snapshot)}.`,
    '',
    'Run these in order; each step needs the one before it:',
    '1. cocos_doctor — Node ABI, CLI, engine, toolchain. Run it first whenever anything fails.',
    '2. cocos_configure_env — only when step 1 found no CLI or no engine: pass the two checkouts. A '
      + 'fresh install lives under `DSH-Data\\cocos` (`cocos-cli-main` + `engine-src`); the CLI reads '
      + '`enginePath` from its own `config.local.json`.',
    '3. cocos_create — scaffold a project; it also creates the start scene.',
    '4. cocos_scene_create | cocos_scene_node | cocos_scene_batch | cocos_scene_query — build the scene graph.',
    '5. cocos_build — asynchronous (web-mobile by default); returns a task id and pushes the result '
      + 'back into the conversation.',
    '6. cocos_preview — serve the build output at a local URL.',
    '7. cocos_game — run the game in the Cocos workbench preview and play it (act/observe) to test what you built.',
    'Traps:',
    '- A scaffolded project has no scene, and the build then fails with '
      + '`Build parameter startScene("") validation failed` (exit 34). `cocos_create` creates one; if '
      + 'the project came from somewhere else, call `cocos_scene_create` before building.',
    '- Never run Cocos tooling with the system Node, and do not use a global `cocos` command: it is '
      + 'bound to the system Node. Cocos native modules need ABI 137 (the DSH-bundled Node 24) while '
      + 'the system Node 25 reports ABI 141. Leave `nodePath` unset.',
    '- Paths may contain spaces and Chinese characters: pass them as tool arguments, never as a shell '
      + 'string.',
    'When it breaks, the cause is almost always one of these — `cocos_doctor` prints the exact '
      + 'commands and their working directories:',
    ...FAILURE_PLAYBOOK.map((mode) => `- ${mode.symptom} → ${mode.fix}`),
    '',
    'The MCP server exposes ~105 scene and asset tools that are NOT registered here. When the seven '
      + 'steps above are not enough, call `cocos_mcp_list` with a keyword (particle, animation, '
      + 'physics, asset, configuration), then `cocos_mcp_call` with the exact tool name.',
  ]
  return lines.join('\n')
}

/**
 * Register the section on the plugin's own context.
 *
 * The returned disposer is bound to `ctx`, so unloading the plugin removes the
 * section again — a stale Cocos section in a session that no longer has the
 * tools would be worse than no section at all.
 *
 * The section is registered unconditionally and its *text* is empty for a
 * session that has the tools switched off. Conditional registration would not
 * work: the section list belongs to the plugin context, while the switch is a
 * property of one conversation, so registering per decision would either mask
 * every session or leave the first session's decision frozen.
 *
 * @param ctx — the plugin context.
 * @param isHidden — whether the scope that is assembling the prompt has the
 *   Cocos tools switched off; receives `AssembleContext.scope`, which the host
 *   sets to the agent object (`assembleContextFor(agent)`).
 * @returns the Cordis effect disposer.
 */
export function registerSystemPrompt(
  ctx: Context,
  isHidden: (scope: unknown) => boolean = () => false,
): () => void {
  return ctx.systemPrompt.section({
    name: PROMPT_SECTION_NAME,
    order: PROMPT_ORDER,
    // A provider, not a string: the engine line follows the first doctor call,
    // and the scope decides whether the section appears at all.
    text: (assembleCtx) => (isHidden(assembleCtx?.scope) ? '' : buildCocosPromptText()),
  })
}

/**
 * Find the playbook row an error message belongs to.
 *
 * Used to append the repair command to a failed tool result, so the model does
 * not have to re-read the prompt to know what to do next. Returns `undefined`
 * when nothing matches, which is the common case: an unrecognised error must
 * stay unrecognised rather than being blamed on the nearest mode.
 *
 * @param text — the failure text (message, log line, or reason).
 */
export function explainFailure(text: string): FailureMode | undefined {
  // Scan line by line instead of testing the whole blob: status output mixes a
  // benign `[WARN] … will use default value` fallback with an unrelated real
  // failure, and one `test()` over the blob lets either one speak for the other.
  const lines = text
    .split(/\r?\n/)
    // Cocos reports parameter fallbacks as WARN + "will use default value" and then
    // builds fine. Those lines are never a failure, whatever parameter they name.
    .filter((line) => !/will use default value/i.test(line))
  for (const mode of FAILURE_PLAYBOOK) {
    if (mode.matches === undefined) continue
    if (lines.some((line) => mode.matches!.test(line))) return mode
  }
  return undefined
}

/**
 * The one-line repair hint for a failure, or `''` when the cause is unknown.
 *
 * Deliberately terse — it is appended to output the model is already reading.
 *
 * @param text — the failure text.
 */
export function failureHint(text: string): string {
  const mode = explainFailure(text)
  if (mode === undefined) return ''
  return `fix (${mode.id}): ${mode.fix}`
}

