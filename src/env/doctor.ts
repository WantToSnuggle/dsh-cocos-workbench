/**
 * `cocos doctor --json` invocation and parsing.
 *
 * The CLI's doctor is the authority on *its own* view of the environment, so the
 * plugin runs it rather than re-deriving everything: it knows the compatibility
 * policy, the last initialization record and the engine revision rules. This
 * module only shells out with an argument array, parses the JSON envelope, and
 * degrades gracefully when the CLI cannot produce one.
 *
 * Two behaviours of the real CLI shape the code here (both verified against
 * cocos-cli 0.2.0-beta.2):
 *
 * - **The exit code equals `report.ok`** — `1` for an unusable environment, `0`
 *   otherwise — so a non-zero exit is *not* a failure to parse. The JSON is
 *   still complete and is the most valuable output in that case.
 * - **It never throws for environment problems**; it reports them in `errors`.
 *   A crash or an empty stdout therefore means something worse (wrong Node,
 *   broken checkout), and is surfaced as a distinct diagnostic.
 *
 * One check here is static rather than delegated: whether the CLI `dist` still
 * carries every platform package ({@link missingPlatformPackages}). The CLI's own
 * doctor cannot see that — it loads the platform packages it finds and simply
 * never registers the missing ones — so the plugin reads the directory itself.
 *
 * @module dsh-cocos-workbench/env/doctor
 */

import { join } from 'node:path'
import { asRecord, isDirectory, isFile } from './fs-util.js'
import { runProcess } from './process.js'

/**
 * The platform ids the CLI actually registers: the union of
 * `share/platforms-options.ts:15-20` (`PLATFORMS` — the UI ordering, 9 ids) and
 * `mcp/hooks/builder.hook.ts:6` (`KNOWN_BUILD_PLATFORMS` — adds `huawei-agc`,
 * which `src/api/builder/schema.ts:313` also has a `z.literal` for).
 *
 * `native-common` / `web-common` / `types` are helper directories that
 * legitimately have no `package.json`, so a blind readdir of
 * `dist/core/builder/platforms/` would accuse a healthy checkout of missing
 * platforms (verified: it reports `native-common` and `web-common` on a healthy
 * 0.2.0-beta.3 build). Keep this list in sync if the CLI adds a platform.
 */
export const CLI_PLATFORMS = [
  'android',
  'google-play',
  'ios',
  'windows',
  'mac',
  'ohos',
  'harmonyos-next',
  'web-desktop',
  'web-mobile',
  'huawei-agc',
] as const

/**
 * Platform ids whose package is absent from `<cliRoot>/dist/core/builder/platforms`.
 *
 * An empty array means healthy — and also covers "there is no `dist` at all",
 * which is a different problem (a checkout that was never built, or one whose
 * `dist/cli.js` the CLI probe already rejected) and is not reported here.
 */
export function missingPlatformPackages(cliRoot: string): string[] {
  const root = join(cliRoot, 'dist', 'core', 'builder', 'platforms')
  if (!isDirectory(root)) return []
  return CLI_PLATFORMS.filter((id) => !isFile(join(root, id, 'package.json')))
}

/** Default budget: a cold doctor run takes ~2.3 s on this machine. */
export const DEFAULT_DOCTOR_TIMEOUT_MS = 60_000

/** The subset of the CLI's report this plugin consumes, plus pass-through. */
export interface DoctorReport {
  /** `schemaVersion` of the CLI report. */
  schemaVersion: number | null
  /** The CLI's own verdict. */
  ok: boolean | null
  /** CLI identity. */
  cli: { version: string | null; path: string | null }
  /** Runtime the CLI observed — should be the DSH-bundled Node. */
  environment: {
    node: string | null
    platform: string | null
    arch: string | null
    nodeAbi: string | null
  }
  /** Project the CLI inspected, or null when `-j` was omitted. */
  project: string | null
  /** Selected engine, or null when selection failed. */
  engine: {
    path: string | null
    version: string | null
    revision: string | null
    source: string | null
  } | null
  /** Compatibility verdict. */
  compatibility: {
    supported: string | null
    profile: string | null
    passed: boolean | null
  }
  /** Last engine initialization recorded in `<project>/temp/engine-sdk.json`. */
  lastInitialization: unknown
  /** CLI-reported warnings, verbatim. */
  warnings: string[]
  /** CLI-reported errors, verbatim. */
  errors: string[]
  /** Everything the CLI printed, for callers that need a field this type drops. */
  raw: Record<string, unknown> | null
}

/** Outcome of one doctor invocation. */
export interface DoctorRun {
  /** True when a report was parsed (even if the CLI's own verdict is `ok: false`). */
  parsed: boolean
  /** The parsed report, when {@link parsed}. */
  report: DoctorReport | null
  /** Exit code, or null when the child was killed. */
  exitCode: number | null
  /** The exact command line, for the model to reproduce. */
  command: string
  /** Argument vector used. */
  args: string[]
  /** Working directory the CLI ran in. */
  cwd: string
  /** Wall-clock duration in ms. */
  durationMs: number
  /** Stdout, truncated. */
  stdout: string
  /** Stderr, truncated. */
  stderr: string
  /** Set when the run produced no parseable report. */
  failure?: string
  /** True when the child was killed by the timeout. */
  timedOut: boolean
}

/** Read a string field, or null. */
function str(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

/** Read a string array, dropping non-string entries. */
function strList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const list: string[] = []
  for (const item of value) {
    if (typeof item === 'string') list.push(item)
  }
  return list
}

/** Project the CLI's JSON onto {@link DoctorReport}. */
export function parseDoctorReport(value: unknown): DoctorReport | null {
  const root = asRecord(value)
  if (root === undefined) return null
  // A report without a schemaVersion is not one of ours; refuse to guess.
  if (typeof root.schemaVersion !== 'number') return null

  const cli = asRecord(root.cli)
  const environment = asRecord(root.environment)
  const compatibility = asRecord(root.compatibility)
  const engineRecord = asRecord(root.engine)

  return {
    schemaVersion: root.schemaVersion,
    ok: typeof root.ok === 'boolean' ? root.ok : null,
    cli: { version: str(cli?.version), path: str(cli?.path) },
    environment: {
      node: str(environment?.node),
      platform: str(environment?.platform),
      arch: str(environment?.arch),
      nodeAbi: str(environment?.nodeAbi),
    },
    project: str(root.project),
    engine: engineRecord === undefined
      ? null
      : {
        path: str(engineRecord.path),
        version: str(engineRecord.version),
        revision: str(engineRecord.revision),
        source: str(engineRecord.source),
      },
    compatibility: {
      supported: str(compatibility?.supported),
      profile: str(compatibility?.profile),
      passed: typeof compatibility?.passed === 'boolean' ? compatibility.passed : null,
    },
    lastInitialization: root.lastInitialization ?? null,
    warnings: strList(root.warnings),
    errors: strList(root.errors),
    raw: root,
  }
}

/** Options for {@link runDoctor}. */
export interface RunDoctorOptions {
  /** Absolute path to the Node 24 binary. */
  nodePath: string
  /** Absolute path to `<cli>/dist/cli.js`. */
  cliScript: string
  /** Directory to run in; the CLI resolves relative paths from here. */
  cwd: string
  /** Project to inspect; omitted entirely when undefined. */
  projectPath?: string
  /** Engine override; omitted entirely when undefined. */
  enginePath?: string
  /** Wall-clock budget. */
  timeoutMs?: number
  /** Tool cancellation. */
  signal?: AbortSignal
}

/**
 * Run `cocos doctor --json`.
 *
 * The project and engine paths are appended as separate argv entries — never
 * interpolated into a command string — so CJK characters and spaces in a
 * project path survive untouched (design §9, last row).
 */
export async function runDoctor(options: RunDoctorOptions): Promise<DoctorRun> {
  const args = [options.cliScript, 'doctor']
  if (options.projectPath !== undefined && options.projectPath.length > 0) {
    args.push('-j', options.projectPath)
  }
  if (options.enginePath !== undefined && options.enginePath.length > 0) {
    args.push('--engine-path', options.enginePath)
  }
  args.push('--json')

  const timeoutMs = options.timeoutMs ?? DEFAULT_DOCTOR_TIMEOUT_MS
  const result = await runProcess(options.nodePath, args, {
    cwd: options.cwd,
    timeoutMs,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    maxOutputChars: 512 * 1024,
  })

  const run: DoctorRun = {
    parsed: false,
    report: null,
    exitCode: result.exitCode,
    command: `"${options.nodePath}" ${args.map((arg) => (/[\s&^]/.test(arg) ? `"${arg}"` : arg)).join(' ')}`,
    args,
    cwd: options.cwd,
    durationMs: result.durationMs,
    stdout: result.stdout,
    stderr: result.stderr,
    timedOut: result.timedOut,
  }

  if (result.spawnError !== undefined) {
    return { ...run, failure: `Failed to spawn the CLI: ${result.spawnError}` }
  }
  if (result.timedOut) {
    return { ...run, failure: `cocos doctor did not finish within ${timeoutMs} ms.` }
  }
  if (result.aborted) {
    return { ...run, failure: 'cocos doctor was cancelled.' }
  }

  const text = result.stdout.trim()
  if (text.length === 0) {
    const detail = result.stderr.trim().split('\n').slice(0, 5).join(' | ')
    return {
      ...run,
      failure: `cocos doctor printed nothing on stdout (exit ${result.exitCode ?? 'null'})`
        + `${detail === '' ? '.' : `; stderr: ${detail}`}`,
    }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(text) as unknown
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    return {
      ...run,
      failure: `cocos doctor output is not JSON (${detail}). First 300 chars: ${text.slice(0, 300)}`,
    }
  }

  const report = parseDoctorReport(parsed)
  if (report === null) {
    return {
      ...run,
      failure: 'cocos doctor output is JSON but not a doctor report (no numeric schemaVersion).',
    }
  }
  return { ...run, parsed: true, report }
}
