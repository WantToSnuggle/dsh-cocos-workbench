/**
 * The system-prompt section that teaches the model how to drive Cocos, plus the
 * failure playbook behind it.
 *
 * Design §8.7 asks for a *short* section: the pipeline order, the traps that
 * cost the most time, and a pointer to `cocos_mcp_list` for everything else. It
 * deliberately does not list the server's ~105 MCP tools — that catalog is
 * discoverable at runtime and would bury the five tools that cover the common
 * path.
 *
 * Design §9 lists eight failure modes with their detection and their remedy.
 * They live here as {@link FAILURE_PLAYBOOK} so the prompt, the doctor copy and
 * the verifier all quote one source instead of three drifting copies.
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

/** Hard cap from design §8.7; the verifier fails once the section grows past it. */
export const MAX_PROMPT_LINES = 30

/** One row of the failure playbook (design §9). */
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
   */
  readonly matches?: RegExp
}


/**
 * The eight failure modes from design §9, in the order a session meets them:
 * environment first, then the project, then the long-running processes.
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
    symptom: '`static/tools` is incomplete, or a build fails late on a missing executable',
    cause: 'The CLI toolchain download never ran, or was interrupted halfway.',
    fix: 'run `npm run setup:cli` in the cocos-cli checkout (it downloads the toolchain too), or '
      + '`npm run download-tools` to refresh `static/tools` alone',
    automatic: '`cocos_doctor` names the missing tools and suggests `download-tools`.',
  },
  {
    id: 'empty-project',
    symptom: 'Build parameter startScene("") validation failed (exit 34)',
    cause: 'A scaffolded project has no scene, and the builder default `startScene` is the empty '
      + 'string.',
    fix: 'call `cocos_scene_create { baseName: "Main" }` and build again — or scaffold with '
      + '`cocos_create`, which creates the scene for you',
    automatic: '`cocos_create` creates the start scene as part of scaffolding.',
    matches: /startScene|validation failed for build parameters/i,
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
 * Kept under {@link MAX_PROMPT_LINES} lines by construction: the eight playbook
 * rows are one line each, so the shape of the text is fixed no matter how long
 * the individual sentences get.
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
    '2. cocos_create — scaffold a project; it also creates the start scene.',
    '3. cocos_scene_create | cocos_scene_node | cocos_scene_query — build the scene graph.',
    '4. cocos_build — asynchronous (web-mobile by default); returns a task id and pushes the result '
      + 'back into the conversation.',
    '5. cocos_preview — serve the build output at a local URL.',
    '',
    'Traps:',
    '- A scaffolded project has no scene, and the build then fails with '
      + '`Build parameter startScene("") validation failed` (exit 34). `cocos_create` creates one; if '
      + 'the project came from somewhere else, call `cocos_scene_create` before building.',
    '- Never run Cocos tooling with the system Node, and do not use a global `cocos` command: it is '
      + 'bound to the system Node. Cocos native modules need ABI 137 (the DSH-bundled Node 24) while '
      + 'the system Node 25 reports ABI 141. Leave `nodePath` unset.',
    '- Paths may contain spaces and Chinese characters: pass them as tool arguments, never as a shell '
      + 'string.',
    '',
    'When it breaks, the cause is almost always one of these — `cocos_doctor` prints the exact '
      + 'commands and their working directories:',
    ...FAILURE_PLAYBOOK.map((mode) => `- ${mode.symptom} → ${mode.fix}`),
    '',
    'The MCP server exposes ~105 scene and asset tools that are NOT registered here. When the five '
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
  for (const mode of FAILURE_PLAYBOOK) {
    if (mode.matches?.test(text) === true) return mode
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

