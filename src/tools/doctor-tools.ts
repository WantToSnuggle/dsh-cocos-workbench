/**
 * `cocos_doctor` — the environment self-check tool (design §8.2, §10-1).
 *
 * It answers one question in a form the model can act on: *can this machine
 * build and preview a Cocos project right now, and if not, exactly what is
 * missing and which command fixes it?*
 *
 * Two sources are merged, on purpose:
 *
 * - The **Env Resolver** (`../env/resolver.js`) — the plugin's own probe. It is
 *   the only place that knows about the DSH-bundled Node, the plugin config
 *   overrides and the `static/tools` toolchain, so it catches the failures the
 *   CLI cannot see (wrong Node ABI, half-installed toolchain).
 * - **`cocos doctor --json`** — the CLI's own verdict, run through the bundled
 *   Node. It owns the compatibility policy and the engine revision rules, and
 *   its output is what a human would see in a terminal, so quoting it keeps the
 *   tool honest.
 *
 * The CLI is advisory here: when it cannot run at all (wrong Node, broken
 * checkout) the tool still returns a complete report from the resolver, with the
 * CLI failure recorded in `doctor.failure`. A doctor tool that fails to run when
 * the environment is broken would be useless.
 *
 * Absent values are omitted rather than set to `null`: the tool schema has no
 * nullable form, and an omitted property is exactly "we could not determine
 * this".
 *
 * @module dsh-cocos-workbench/tools/doctor-tools
 */

import { defineTool } from '@deepseek-ai/dsh-tools'
import type { Context } from '@deepseek-ai/cordis'
import { DEFAULT_DOCTOR_TIMEOUT_MS, runDoctor } from '../env/doctor.js'
import type { DoctorRun } from '../env/doctor.js'
import { describeFixLocation, isRunnableFix } from '../env/fixes.js'
import { resolveEnvironment } from '../env/resolver.js'
import type { EnvironmentSnapshot, FixSuggestion } from '../env/types.js'
import { COCOS_DOCTOR } from '../gating/names.js'

/**
 * How many probe rows to expose before truncating.
 *
 * Every stage of the resolution contributes rows (overrides, the project's
 * settings, the CLI's own config), and the whole point of the list is that a
 * failed resolution can be read end to end, so this is generous on purpose —
 * and paired with `probesTotal`/`probesTruncated` so a cut list is never
 * silent.
 */
const PROBE_LIMIT = 48
/** How many required-file rows to expose before truncating. */
const REQUIRED_FILE_LIMIT = 24
/** How many repair commands to expose. */
const FIX_LIMIT = 12

/**
 * One probe row as exposed to the model.
 *
 * `label` names the stage that produced the row (`config.cliPath`,
 * `plugin-sibling:cocos-cli-main`, `cli.packages.engine`, …), so a reader can
 * tell a configured path from a convention without decoding the path.
 */
interface ProbeView {
  label: string
  candidate: string
  ok: boolean
  reason?: string
  /** Which probe stage produced the row: override, project, fixed-root, cli-derived, convention. */
  phase?: string
  /** True when the candidate could not be probed at all (it hangs off a missing checkout). */
  skipped?: boolean
}

/** One required-file row. */
interface RequiredFileView {
  profile: string
  file: string
  present: boolean
}

/**
 * One repair step as exposed to the model.
 *
 * `runnable` separates the two kinds that share this shape: a shell command that
 * can be pasted as-is, and configuration guidance (edit the profile's
 * `cordis.patch.yml`, point a config key somewhere) that has no command form.
 */
interface FixView {
  problem: string
  cwd: string
  command: string
  runnable: boolean
  note?: string
  hint?: string
  agentAction?: {
    tool: 'cocos_configure_env'
    args: { cliPath?: string | null; enginePath?: string | null }
    effect: string
  }
}

/**
 * Project a {@link FixSuggestion} onto the declared output shape.
 *
 * The registry validates tool output against `additionalProperties: false`, so
 * internal-only fields (`argv`) must not leak into the value; `runnable` is the
 * published form of the same fact.
 */
function toFixView(suggestion: FixSuggestion): FixView {
  return {
    problem: suggestion.problem,
    cwd: suggestion.cwd,
    command: suggestion.command,
    runnable: isRunnableFix(suggestion),
    ...(suggestion.note === undefined ? {} : { note: suggestion.note }),
    ...(suggestion.hint === undefined ? {} : { hint: suggestion.hint }),
    ...(suggestion.agentAction === undefined ? {} : { agentAction: suggestion.agentAction }),
  }
}

/** The tool's canonical output. */
interface DoctorValueView {
  ok: boolean
  message: string
  nodePath?: string
  nodeSource?: string
  nodeVersion?: string
  nodeAbi?: string
  nodeExpectedAbi?: string
  nodeAbiMatch?: boolean
  cliPath?: string
  cliScript?: string
  cliVersion?: string
  cliSource?: string
  enginePath?: string
  engineVersion?: string
  engineRevision?: string
  engineSource?: string
  requiredFilesPass: boolean
  /** The product-level install root, where a missing checkout or engine belongs. */
  installRoot: {
    path: string
    exists: boolean
    drive?: string
    scope: string
    enumerated: boolean
  }
  compatibilityPassed?: boolean
  toolchainComplete?: boolean
  project?: string
  warnings: string[]
  errors: string[]
  fixes: FixView[]
  requiredFiles: RequiredFileView[]
  doctor: {
    ran: boolean
    exitCode?: number
    durationMs: number
    command?: string
    ok?: boolean
    warnings: string[]
    errors: string[]
    failure?: string
  }
  probes: ProbeView[]
  /** Probe rows before truncation, so a cut list is visible as a number. */
  probesTotal: number
  probesTruncated: boolean
  cache: string
  durationMs: number
}

/** First N entries, so one bad path cannot flood the context. */
function head<T>(items: readonly T[], limit: number): T[] {
  return items.length <= limit ? [...items] : items.slice(0, limit)
}

/** Run the CLI doctor for a snapshot, tolerating every way it can fail. */
async function runCliDoctor(
  snapshot: EnvironmentSnapshot,
  projectPath: string | undefined,
  enginePath: string | undefined,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<DoctorRun | null> {
  if (snapshot.node === null || snapshot.cli === null) return null
  return runDoctor({
    nodePath: snapshot.node.path,
    cliScript: snapshot.cli.script,
    cwd: snapshot.cli.root,
    ...(projectPath === undefined ? {} : { projectPath }),
    ...(enginePath === undefined ? {} : { enginePath }),
    timeoutMs,
    signal,
  })
}

/** Merge resolver + CLI into the tool's canonical output. */
function buildValue(
  snapshot: EnvironmentSnapshot,
  doctor: DoctorRun | null,
  requestedProject: string | undefined,
): DoctorValueView {
  const cliReport = doctor?.report ?? null
  const nodeAbiMatch = snapshot.node?.abiMatch

  const errors = [...snapshot.errors]
  const warnings = [...snapshot.warnings]
  // The CLI's own complaints are additive: it may reject something the resolver
  // accepts (a version outside the supported range, for instance).
  for (const message of cliReport?.errors ?? []) {
    if (!errors.includes(message)) errors.push(message)
  }
  for (const message of cliReport?.warnings ?? []) {
    if (!warnings.includes(message)) warnings.push(message)
  }
  if (doctor !== null && doctor.failure !== undefined) {
    warnings.push(`The CLI doctor did not produce a report: ${doctor.failure}`)
  }

  const ok = errors.length === 0 && (cliReport === null || cliReport.ok !== false)

  const lines: string[] = []
  lines.push(ok ? 'Environment OK.' : 'Environment has blocking problems.')
  if (snapshot.node !== null) {
    lines.push(
      `node: ${snapshot.node.version ?? '?'} (ABI ${snapshot.node.abi ?? '?'}`
      + `${nodeAbiMatch === false ? `, EXPECTED ${snapshot.node.expectedAbi ?? '?'}` : ''}) at ${snapshot.node.path}`,
    )
  } else {
    lines.push('node: NOT FOUND')
  }
  if (snapshot.cli !== null) {
    lines.push(`cocos-cli: ${snapshot.cli.version ?? '?'} at ${snapshot.cli.root}`)
  } else {
    lines.push('cocos-cli: NOT FOUND')
  }
  if (snapshot.engine.path !== null) {
    lines.push(
      `engine: ${snapshot.engine.version ?? '?'} (${snapshot.engine.source ?? '?'}) at ${snapshot.engine.path}`
      + `${snapshot.engine.revision === null ? ', revision unrecorded' : ''}`,
    )
    lines.push(`required files: ${snapshot.requiredFilesPass ? 'PASS' : 'MISSING'}`)
  } else {
    lines.push('engine: NOT FOUND')
  }
  if (snapshot.toolchain !== null) {
    lines.push(
      `toolchain: ${snapshot.toolchain.complete
        ? 'complete'
        : `incomplete (missing ${snapshot.toolchain.missing.join(', ')})`}`,
    )
  }
  for (const message of errors) lines.push(`error: ${message}`)
  for (const message of warnings) lines.push(`warning: ${message}`)
  for (const suggestion of head(snapshot.fixes, FIX_LIMIT)) {
    // `describeFixLocation` decides whether this is a runnable command (gets a
    // `cd` prefix) or configuration guidance (does not). Guidance can be
    // multi-line YAML, so every following line is indented under the label.
    const rendered = describeFixLocation(suggestion)
    const [first, ...rest] = rendered.split('\n')
    lines.push(`fix: ${first}`)
    for (const line of rest) lines.push(line === '' ? '' : `     ${line}`)
    // 可选修复的说明紧贴命令：文本里只有一行 `fix:` 时，模型会把它当成必做项。
    if (suggestion.hint !== undefined) lines.push(`     ${suggestion.hint}`)
  }

  // The CLI rows must survive a failed CLI probe: `snapshot.cli` is null exactly
  // when the checkout was not found, and that is when its attempts matter most.
  // `cliAttempts` carries them in both cases, so it is the only source needed.
  const probes: ProbeView[] = []
  for (const attempt of [
    ...(snapshot.node?.attempts ?? []),
    ...snapshot.cliAttempts,
    ...snapshot.engine.attempts,
  ]) {
    probes.push({
      label: attempt.label,
      candidate: attempt.candidate,
      ok: attempt.ok,
      ...(attempt.reason === undefined ? {} : { reason: attempt.reason }),
      ...(attempt.phase === undefined ? {} : { phase: attempt.phase }),
      ...(attempt.skipped === undefined ? {} : { skipped: attempt.skipped }),
    })
  }

  const value: DoctorValueView = {
    ok,
    message: lines.join('\n'),
    requiredFilesPass: snapshot.requiredFilesPass,
    installRoot: {
      path: snapshot.installRoot.path,
      exists: snapshot.installRoot.exists,
      ...(snapshot.installRoot.drive === null ? {} : { drive: snapshot.installRoot.drive }),
      scope: snapshot.installRoot.scope,
      enumerated: snapshot.installRoot.enumerated,
    },
    warnings,
    errors,
    fixes: head(snapshot.fixes, FIX_LIMIT).map(toFixView),
    requiredFiles: head(
      snapshot.requiredFiles.map((check) => ({
        profile: check.profile,
        file: check.file,
        present: check.present,
      })),
      REQUIRED_FILE_LIMIT,
    ),
    doctor: {
      // `ran` means "produced a parseable report", not "a process was spawned":
      // a checkout whose CLI cannot answer is exactly what `failure` records.
      ran: cliReport !== null,
      durationMs: doctor?.durationMs ?? 0,
      warnings: cliReport?.warnings ?? [],
      errors: cliReport?.errors ?? [],
      ...(doctor?.exitCode === null || doctor?.exitCode === undefined ? {} : { exitCode: doctor.exitCode }),
      ...(doctor?.command === undefined ? {} : { command: doctor.command }),
      ...(cliReport?.ok === null || cliReport?.ok === undefined ? {} : { ok: cliReport.ok }),
      ...(doctor?.failure === undefined ? {} : { failure: doctor.failure }),
    },
    probes: head(probes, PROBE_LIMIT),
    probesTotal: probes.length,
    probesTruncated: probes.length > PROBE_LIMIT,
    cache: snapshot.cache,
    durationMs: snapshot.durationMs + (doctor?.durationMs ?? 0),
  }

  if (snapshot.node !== null) {
    value.nodePath = snapshot.node.path
    value.nodeSource = snapshot.node.source
    if (snapshot.node.version !== undefined) value.nodeVersion = snapshot.node.version
    if (snapshot.node.abi !== undefined) value.nodeAbi = snapshot.node.abi
    if (snapshot.node.expectedAbi !== null) value.nodeExpectedAbi = snapshot.node.expectedAbi
    if (nodeAbiMatch !== null) value.nodeAbiMatch = nodeAbiMatch
  }
  if (snapshot.cli !== null) {
    value.cliPath = snapshot.cli.root
    value.cliScript = snapshot.cli.script
    value.cliSource = snapshot.cli.source
    if (snapshot.cli.version !== undefined) value.cliVersion = snapshot.cli.version
  }
  if (snapshot.engine.path !== null) value.enginePath = snapshot.engine.path
  if (snapshot.engine.version !== null) value.engineVersion = snapshot.engine.version
  if (snapshot.engine.revision !== null) value.engineRevision = snapshot.engine.revision
  if (snapshot.engine.source !== null) value.engineSource = snapshot.engine.source
  if (cliReport?.compatibility.passed !== null && cliReport?.compatibility.passed !== undefined) {
    value.compatibilityPassed = cliReport.compatibility.passed
  }
  if (snapshot.toolchain !== null) value.toolchainComplete = snapshot.toolchain.complete
  const project = cliReport?.project ?? requestedProject ?? snapshot.project
  if (project !== null && project !== undefined) value.project = project

  return value
}

/** `cocos_doctor`: probe the machine and report a structured verdict. */
const doctorTool = defineTool({
  name: COCOS_DOCTOR,
  description:
    'Check whether this machine can build and preview a Cocos Creator 4 project, and report exactly '
    + 'what is missing. Verifies the DSH-bundled Node 24 runtime (never the system Node — Cocos native '
    + 'modules abort with NODE_MODULE_VERSION 137 vs 141), the cocos-cli checkout, the Engine SDK '
    + '(including whether it was ever compiled), the engine compatibility policy and the static/tools '
    + 'toolchain, then runs `cocos doctor --json` and merges both verdicts. Every problem comes with a '
    + 'concrete repair command and the directory it must run in. Call this first when any cocos_* tool '
    + 'fails with an environment-looking error, or before the first build in a session. The probe rows in '
    + 'the result list every candidate that was tried and why it was rejected, so a miss can be read '
    + 'end to end instead of guessed at.',
  parameters: {
    project: {
      type: 'string',
      description:
        'Absolute path to the Cocos project to inspect. Omit to check only the machine-level pieces '
        + '(Node, CLI, engine, toolchain).',
    },
    enginePath: {
      type: 'string',
      description:
        'Engine SDK root to check instead of the auto-detected one. Useful when the project points at '
        + 'a different engine than the CLI default.',
    },
    refresh: {
      type: 'boolean',
      description:
        'Re-probe instead of reusing the cached result from earlier in this session. Use after '
        + 'installing an engine, running a build, or editing the plugin config.',
    },
    timeoutMs: {
      type: 'integer',
      description: 'Budget for the `cocos doctor` child process in milliseconds. Defaults to 60000.',
    },
  },
  output: {
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ok: { type: 'boolean', description: 'True when no blocking problem was found.' },
        message: { type: 'string', description: 'Human-readable multi-line summary, fixes included.' },
        nodePath: { type: 'string', description: 'Absolute path to the Node binary that will be used.' },
        nodeSource: { type: 'string', description: 'Which probe step found that Node binary.' },
        nodeVersion: { type: 'string', description: 'Its reported version, e.g. v24.21.0.' },
        nodeAbi: { type: 'string', description: 'Its NODE_MODULE_VERSION.' },
        nodeExpectedAbi: {
          type: 'string',
          description: 'ABI of the DSH-bundled runtime, the reference Cocos native modules were built for.',
        },
        nodeAbiMatch: {
          type: 'boolean',
          description: 'True when the selected Node matches the bundled ABI; false means a native-module crash.',
        },
        cliPath: { type: 'string', description: 'cocos-cli checkout root.' },
        cliScript: { type: 'string', description: 'Absolute path to dist/cli.js.' },
        cliVersion: { type: 'string', description: 'cocos-cli version.' },
        cliSource: { type: 'string', description: 'Which probe step found the checkout.' },
        enginePath: { type: 'string', description: 'Engine SDK root that will be used.' },
        engineVersion: { type: 'string', description: 'Engine package version, e.g. 4.0.0-beta.2.' },
        engineRevision: {
          type: 'string',
          description: 'Revision hash from engine-sdk.json; absent when the tree was never packed.',
        },
        engineSource: { type: 'string', description: 'Which probe step selected the engine.' },
        requiredFilesPass: {
          type: 'boolean',
          description: 'True when every file the compatibility policy requires for the web profile exists.',
        },
        installRoot: {
          type: 'object',
          additionalProperties: false,
          description:
            'The fixed install root every install is expected to share. Present even when it does not exist: '
            + 'its path is where a missing cocos-cli-main or engine-src belongs, so a repair instruction can '
            + 'name a target instead of guessing.',
          properties: {
            path: { type: 'string', description: 'Absolute path of the install root.' },
            exists: { type: 'boolean', description: 'True when that directory exists on this machine.' },
            drive: { type: 'string', description: 'Drive letter the path was derived from (Windows only).' },
            scope: {
              type: 'string',
              description:
                'Which rule chose the path: env (DSH_DATA_ROOT), drive (the preferred drive, or the first one whose '
                + 'drive root exists), home.',
            },
            enumerated: {
              type: 'boolean',
              description:
                'True when the answer involved drives other than the preferred one: either the path itself sits on '
                + 'another drive because the preferred drive root does not exist here, or the other drives were '
                + 'searched for an existing install root. False when the preferred drive answered on its own.',
            },
          },
        },
        compatibilityPassed: {
          type: 'boolean',
          description: "The CLI's own compatibility verdict for the web profile.",
        },
        toolchainComplete: {
          type: 'boolean',
          description: 'True when every essential static/tools entry is installed.',
        },
        project: { type: 'string', description: 'Project path the CLI inspected.' },
        warnings: {
          type: 'array',
          description: 'Non-blocking issues (unrecorded engine revision, experimental engine, …).',
          items: { type: 'string' },
        },
        errors: {
          type: 'array',
          description: 'Blocking issues: the environment cannot run Cocos tooling as-is.',
          items: { type: 'string' },
        },
        fixes: {
          type: 'array',
          description:
            'Repair steps. `runnable: true` means `command` can be pasted into a shell from `cwd`; '
            + '`runnable: false` means it is configuration guidance (which file to edit and what to put in it) '
            + 'and has no shell form.',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              problem: { type: 'string', description: 'What this step fixes.' },
              cwd: {
                type: 'string',
                description: 'Directory to run a runnable command in; for guidance, the directory holding the file to edit.',
              },
              command: {
                type: 'string',
                description: 'Command line when runnable, otherwise the instruction (may be multi-line).',
              },
              runnable: { type: 'boolean', description: 'True when `command` is a shell command.' },
              note: { type: 'string', description: 'Caveats and follow-up steps.' },
              hint: {
                type: 'string',
                description: 'Optional repair only: one line on what the command does and when it is worth '
                  + 'running. It is also printed under the fix in `message`. Do not run an optional fix unasked.',
              },
              agentAction: {
                type: 'object',
                additionalProperties: false,
                description:
                  'The tool call that performs this repair directly, when one exists. Prefer it over hand-editing '
                  + 'the named file: it validates the path, writes both files and re-probes in one call.',
                properties: {
                  tool: { type: 'string', description: 'The tool to call, e.g. cocos_configure_env.' },
                  args: {
                    type: 'object',
                    additionalProperties: false,
                    description: 'Its arguments; a value in angle brackets is a placeholder you must replace.',
                    properties: {
                      cliPath: {
                        oneOf: [{ type: 'string' }, { type: 'null' }],
                        description: 'Absolute cocos-cli checkout root to set, or null to clear it.',
                      },
                      enginePath: {
                        oneOf: [{ type: 'string' }, { type: 'null' }],
                        description: 'Absolute Engine SDK root to set, or null to clear it.',
                      },
                    },
                  },
                  effect: { type: 'string', description: 'What the call changes, in one sentence.' },
                },
              },
            },
          },
        },
        requiredFiles: {
          type: 'array',
          description: 'Per-file result for the compatibility policy, accumulated to the web profile.',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              profile: { type: 'string', description: 'source | runtime | web.' },
              file: { type: 'string', description: 'Path relative to the engine root.' },
              present: { type: 'boolean', description: 'Whether the file exists.' },
            },
          },
        },
        doctor: {
          type: 'object',
          additionalProperties: false,
          description: "Result of running the CLI's own `cocos doctor --json`.",
          properties: {
            ran: { type: 'boolean', description: 'True when the CLI produced a parseable report.' },
            exitCode: { type: 'integer', description: 'Process exit code (equals report.ok by CLI design).' },
            durationMs: { type: 'integer', description: 'Wall-clock duration.' },
            command: { type: 'string', description: 'Exact command line, for reproduction.' },
            ok: { type: 'boolean', description: "The CLI's verdict." },
            warnings: { type: 'array', description: "The CLI's warnings.", items: { type: 'string' } },
            errors: { type: 'array', description: "The CLI's errors.", items: { type: 'string' } },
            failure: { type: 'string', description: 'Why no report was produced, when ran is false.' },
          },
        },
        probes: {
          type: 'array',
          description: 'Every candidate path the resolver tested, in order, with the rejection reason.',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              label: {
                type: 'string',
                description:
                  'Probe step label, naming where the candidate came from: config.cliPath, '
                  + 'env.COCOS_CLI_PATH, fixed-root:cocos-cli-main, plugin-sibling:cocos-cli-main, '
                  + 'cli.packages.engine, …',
              },
              candidate: { type: 'string', description: 'Path that was tested.' },
              ok: { type: 'boolean', description: 'Whether it was accepted.' },
              reason: { type: 'string', description: 'Why it was rejected.' },
              phase: {
                type: 'string',
                description: 'override | project | fixed-root | cli-derived | convention.',
              },
              skipped: {
                type: 'boolean',
                description:
                  'True when the candidate was never probed because the checkout it hangs off was missing.',
              },
            },
          },
        },
        probesTotal: { type: 'integer', description: 'Probe rows produced, before the display limit.' },
        probesTruncated: {
          type: 'boolean',
          description: 'True when probes is shorter than probesTotal.',
        },
        cache: { type: 'string', description: 'fresh or cached.' },
        durationMs: { type: 'integer', description: 'Total probe duration.' },
      },
    },
    render(_args, value) {
      return [{ type: 'text', text: value.message ?? 'cocos_doctor produced no summary' }]
    },
  },
  async execute(args, exec) {
    const timeoutMs = args.timeoutMs ?? DEFAULT_DOCTOR_TIMEOUT_MS
    const snapshot = await resolveEnvironment({
      ...(args.project === undefined ? {} : { projectPath: args.project }),
      ...(args.enginePath === undefined ? {} : { enginePath: args.enginePath }),
      ...(args.refresh === undefined ? {} : { refresh: args.refresh }),
      signal: exec.signal,
    })
    // Fall back to the configured project: a call without `project` must inspect
    // the same project the other tools would act on, not "no project".
    const projectPath = args.project ?? snapshot.project ?? undefined
    const doctor = await runCliDoctor(snapshot, projectPath, args.enginePath, timeoutMs, exec.signal)
    return buildValue(snapshot, doctor, projectPath)
  },
  presentCall(args) {
    return {
      card: 'generic',
      title: args.project === undefined ? 'cocos_doctor' : `cocos_doctor ${args.project}`,
      kind: 'read',
    }
  },
})

/** Register the environment tool on a context. */
export function registerDoctorTools(ctx: Context): void {
  ctx.tools.register(doctorTool)
}
