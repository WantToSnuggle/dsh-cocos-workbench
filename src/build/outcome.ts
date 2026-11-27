/**
 * Build outcome normalisation.
 *
 * Two transports report the same thing in two very different shapes, and both
 * carry *two* status codes that must not be confused:
 *
 * - MCP `builder-build` answers `{ code, data, reason }` where the outer `code`
 *   is an HTTP-ish status for the *tool call* (`200` ok, `500` the tool itself
 *   threw) and `data` is the builder result whose own `code` is a
 *   {@link BuildExitCode}. A build that fails cleanly is `code: 500` +
 *   `data.code: 34`, so checking the outer code alone is wrong.
 * - The CLI answers with the process exit code, which is the builder code
 *   directly (`0`, `32`, `34`, `36`, `37`, `38`, `50`).
 *
 * @module dsh-cocos-workbench/build/outcome
 */

/** Builder exit codes. `36` is the Creator-era success code. */
export const BuildExitCode = {
  SUCCESS: 0,
  PARAM_ERROR: 32,
  BUILD_FAILED: 34,
  LEGACY_SUCCESS: 36,
  BUILD_BUSY: 37,
  STATIC_COMPILE_ERROR: 38,
  UNKNOWN_ERROR: 50,
} as const

/** Outer status the MCP tool uses for "the call itself worked". */
export const MCP_STATUS_OK = 200

/** Normalised verdict for one build attempt. */
export interface BuildVerdict {
  /** Whether the build produced an artifact. */
  ok: boolean
  /** Builder exit code, when one was reported. */
  exitCode?: number
  /** `dest` as reported by the builder (`project://build/web-mobile`). */
  dest?: string
  /** `custom.previewUrl`, when the platform reports one. */
  previewUrl?: string
  /** `custom.nativePrjDir`, when the platform reports one. */
  nativePrjDir?: string
  /** Human-readable reason for a failure. */
  reason?: string
  /** Short stable token describing the failure class. */
  code?: BuildFailureCode
}

/** Failure classes the caller can branch on. */
export type BuildFailureCode =
  | 'build.param-invalid'
  | 'build.failed'
  | 'build.busy'
  | 'build.static-compile-error'
  | 'build.unknown-error'
  | 'build.tool-error'
  | 'build.timeout'
  | 'build.aborted'
  | 'build.spawn-failed'
  | 'build.no-result'

/** Whether a builder code means "artifacts were produced". */
export function isSuccessCode(code: number | undefined): boolean {
  return code === BuildExitCode.SUCCESS || code === BuildExitCode.LEGACY_SUCCESS
}

/** Map a builder exit code to a failure class. */
export function failureCodeFor(exitCode: number | undefined): BuildFailureCode {
  switch (exitCode) {
    case BuildExitCode.PARAM_ERROR:
      return 'build.param-invalid'
    case BuildExitCode.BUILD_FAILED:
      return 'build.failed'
    case BuildExitCode.BUILD_BUSY:
      return 'build.busy'
    case BuildExitCode.STATIC_COMPILE_ERROR:
      return 'build.static-compile-error'
    case BuildExitCode.UNKNOWN_ERROR:
      return 'build.unknown-error'
    default:
      return exitCode === undefined ? 'build.no-result' : 'build.failed'
  }
}

/** One-line explanation for an exit code, used when the log is silent. */
export function describeExitCode(exitCode: number | undefined): string {
  switch (exitCode) {
    case BuildExitCode.SUCCESS:
      return 'Build succeeded.'
    case BuildExitCode.LEGACY_SUCCESS:
      return 'Build succeeded (legacy success code 36).'
    case BuildExitCode.PARAM_ERROR:
      return 'Build parameters were rejected (exit code 32); check platform and build options.'
    case BuildExitCode.BUILD_FAILED:
      return 'The build failed (exit code 34); see the builder log for the reason.'
    case BuildExitCode.BUILD_BUSY:
      return 'The builder is busy with another task (exit code 37); retry when it is idle.'
    case BuildExitCode.STATIC_COMPILE_ERROR:
      return 'Static script compilation failed (exit code 38); fix the reported script errors.'
    case BuildExitCode.UNKNOWN_ERROR:
      return 'The build failed with an unknown error (exit code 50).'
    case undefined:
      return 'The build produced no exit code.'
    default:
      return `The build failed with exit code ${exitCode}.`
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

function asNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

/** Every code the builder itself can report (see `BuildExitCode` in the CLI). */
const BUILDER_CODES: ReadonlySet<number> = new Set([
  BuildExitCode.SUCCESS,
  BuildExitCode.PARAM_ERROR,
  BuildExitCode.BUILD_FAILED,
  BuildExitCode.LEGACY_SUCCESS,
  BuildExitCode.BUILD_BUSY,
  BuildExitCode.STATIC_COMPILE_ERROR,
  BuildExitCode.UNKNOWN_ERROR,
])

function looksLikeBuilderResult(record: Record<string, unknown>): boolean {
  const code = asNumber(record['code'])
  if (code === undefined) return 'dest' in record || 'custom' in record
  return BUILDER_CODES.has(code)
}

/**
 * Pull the builder result out of the tool envelope.
 *
 * The envelope and the builder result both carry a field called `code`, and they
 * mean different things (`200` = the tool call worked, `34` = the build failed).
 * They are told apart by the code range: the builder only ever reports
 * {@link BUILDER_CODES}, the MCP layer only ever reports HTTP-ish statuses.
 *
 * `McpToolOutcome.data` is already the builder result and is trusted directly;
 * the envelope-shaped candidates are unwrapped through `result` first.
 */
function extractBuildResult(source: unknown): Record<string, unknown> | undefined {
  const record = asRecord(source)
  if (!record) return undefined
  const inner = asRecord(record['result'])
  if (inner && looksLikeBuilderResult(inner)) return inner
  if ('data' in record && !looksLikeBuilderResult(record)) {
    // A tool envelope: its own `code` is a transport status, not a build result.
    return undefined
  }
  return looksLikeBuilderResult(record) ? record : undefined
}

/**
 * Interpret one `builder-build` MCP outcome.
 *
 * @param outcome - `{ code, data, reason, ok }` as produced by the MCP client.
 */
export function verdictFromMcp(outcome: {
  ok?: boolean
  code?: number
  data?: unknown
  reason?: string
  value?: unknown
  raw?: unknown
}): BuildVerdict {
  const outerCode = outcome.code

  // `data` is the builder result verbatim; the other fields are envelopes.
  let result = extractBuildResult(outcome.data)
  if (result === undefined) {
    for (const candidate of [outcome.value, outcome.raw]) {
      result = extractBuildResult(candidate)
      if (result !== undefined) break
    }
  }

  const innerCode = asNumber(result?.['code'])
  const dest = asString(result?.['dest'])
  const custom = asRecord(result?.['custom'])
  const previewUrl = asString(custom?.['previewUrl'])
  const nativePrjDir = asString(custom?.['nativePrjDir'])
  const resultReason = asString(result?.['reason'])

  const base: BuildVerdict = { ok: false }
  if (innerCode !== undefined) base.exitCode = innerCode
  if (dest !== undefined) base.dest = dest
  if (previewUrl !== undefined) base.previewUrl = previewUrl
  if (nativePrjDir !== undefined) base.nativePrjDir = nativePrjDir

  // Success requires the builder code to say so. The outer code is only a
  // sanity check: a legacy server could answer 200 with a failing inner code.
  if (innerCode !== undefined && isSuccessCode(innerCode)) {
    base.ok = true
    return base
  }

  if (innerCode !== undefined) {
    base.code = failureCodeFor(innerCode)
    base.reason = resultReason ?? outcome.reason ?? describeExitCode(innerCode)
    return base
  }

  // No inner result at all: the tool call itself failed or returned nothing.
  if (outerCode !== undefined && outerCode !== MCP_STATUS_OK) {
    base.code = 'build.tool-error'
    base.reason = outcome.reason ?? `builder-build returned status ${outerCode}`
    return base
  }

  if (outcome.ok === false) {
    base.code = 'build.tool-error'
    base.reason = outcome.reason ?? 'builder-build reported a transport error'
    return base
  }

  base.code = 'build.no-result'
  base.reason = outcome.reason ?? 'builder-build returned no build result'
  return base
}

/** Lines the CLI prints on success, used to recover `dest` from stdout. */
const CLI_DEST_PATTERN = /Build Dest:\s*(\S+)/i

/**
 * Interpret one CLI run.
 *
 * @param run - exit code plus captured output.
 */
export function verdictFromCli(run: {
  exitCode: number | null
  stdout?: string
  stderr?: string
  timedOut?: boolean
  aborted?: boolean
  spawnError?: string
}): BuildVerdict {
  const base: BuildVerdict = { ok: false }

  if (run.spawnError) {
    base.code = 'build.spawn-failed'
    base.reason = run.spawnError
    return base
  }
  if (run.aborted) {
    base.code = 'build.aborted'
    base.reason = 'The build was cancelled.'
    return base
  }
  if (run.timedOut) {
    base.code = 'build.timeout'
    base.reason = 'The build exceeded its time budget and was stopped.'
    return base
  }

  const exitCode = run.exitCode === null ? undefined : run.exitCode
  if (exitCode !== undefined) base.exitCode = exitCode

  const combined = `${run.stdout ?? ''}\n${run.stderr ?? ''}`
  const destMatch = CLI_DEST_PATTERN.exec(combined)
  const dest = destMatch?.[1]
  if (dest !== undefined) base.dest = dest

  if (isSuccessCode(exitCode)) {
    base.ok = true
    return base
  }

  base.code = failureCodeFor(exitCode)
  base.reason = describeExitCode(exitCode)
  return base
}

/**
 * Recover the one-line reason the CLI printed for a failure.
 *
 * The CLI prints `Failed to build project: <error>` when it throws and
 * `✗ Build failed!` when the builder reports a failure, so the thrown case is
 * the only one carrying a message.
 */
export function cliFailureLine(run: { stdout?: string; stderr?: string }): string | undefined {
  const combined = `${run.stderr ?? ''}\n${run.stdout ?? ''}`
  for (const rawLine of combined.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const thrown = /^Failed to build project:\s*(.+)$/i.exec(line)
    if (thrown?.[1]) return thrown[1].trim()
  }
  for (const rawLine of combined.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    if (/^(Error|TypeError|RangeError):\s+/i.test(line)) return line
    if (/^Unsupported platform /i.test(line)) return line
    if (/^Build parameter .*validation failed/i.test(line)) return line
  }
  return undefined
}
