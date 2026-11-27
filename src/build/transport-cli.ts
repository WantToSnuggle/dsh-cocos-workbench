/**
 * The cold CLI build transport.
 *
 * Used when the daemon is unavailable: it pays a full editor bootstrap, but it
 * is the only path that works with nothing running. Options that the CLI has no
 * flag for are handed over through a temporary build-config JSON file, which
 * `cocos build` merges into the option object.
 *
 * @module dsh-cocos-workbench/build/transport-cli
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { runProcess, type RunProcessResult } from '../env/process.js'
import { resolveLaunchFromEnvironment } from '../env/resolver.js'
import { cliFailureLine, verdictFromCli, type BuildVerdict } from './outcome.js'

/** What the CLI transport needs to run one build. */
export interface CliBuildInput {
  projectPath: string
  platform: string
  /** `SchemaBuildOption` fields; written to a temp build-config file. */
  options: Record<string, unknown>
  /** Absolute log path requested from the builder. */
  logDest: string
  /** Time budget in ms. */
  timeoutMs: number
  /** Aborts the child process. */
  signal?: AbortSignal
}

/** Outcome of one CLI build attempt. */
export interface CliBuildOutcome {
  verdict: BuildVerdict
  /** Raw process result, kept for diagnostics. */
  run: RunProcessResult
  /** The node binary and CLI script actually used. */
  nodePath?: string
  cliPath?: string
  /** Failure line recovered from the process output, when there was one. */
  errorLine?: string
}

/**
 * Run one build through `node <cli> build`.
 *
 * Environment resolution is shared with the daemon so both paths agree on which
 * Node and which CLI to use; a resolution failure is reported as a build
 * failure rather than thrown, because the caller is already in a background
 * task whose only channel is the completion notice.
 */
export async function runCliBuild(input: CliBuildInput): Promise<CliBuildOutcome> {
  let nodePath: string
  let cliPath: string
  try {
    const launch = await resolveLaunchFromEnvironment()
    nodePath = launch.nodePath
    cliPath = launch.cliPath
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    return {
      verdict: { ok: false, code: 'build.spawn-failed', reason: `Cannot resolve the Cocos toolchain: ${reason}` },
      run: emptyRun(),
    }
  }

  const configPath = await writeBuildConfig(input)
  const args = [cliPath, 'build', '-j', input.projectPath, '-p', input.platform]
  if (configPath) args.push('-c', configPath)

  try {
    const run = await runProcess(nodePath, args, {
      cwd: input.projectPath,
      timeoutMs: input.timeoutMs,
      ...(input.signal ? { signal: input.signal } : {}),
      env: { ...process.env, DSH_COCOS4_BUILD: '1' },
    })
    const verdict = verdictFromCli(run)
    const outcome: CliBuildOutcome = { verdict, run, nodePath, cliPath }
    const errorLine = cliFailureLine(run)
    if (errorLine !== undefined) outcome.errorLine = errorLine
    return outcome
  } finally {
    if (configPath) {
      const directory = dirname(configPath)
      await rm(directory, { recursive: true, force: true }).catch(() => undefined)
    }
  }
}

/**
 * Write the merged build options to a temp file.
 *
 * Returns `undefined` when there is nothing to pass, so the common case does not
 * touch the disk at all.
 */
async function writeBuildConfig(input: CliBuildInput): Promise<string | undefined> {
  const payload: Record<string, unknown> = { ...input.options }
  payload['logDest'] = input.logDest
  if (payload['taskName'] === undefined) payload['taskName'] = input.platform
  if (Object.keys(payload).length === 0) return undefined

  try {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-cocos-workbench-build-'))
    const configPath = join(directory, 'build-config.json')
    await writeFile(configPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
    return configPath
  } catch {
    // A missing temp dir must not sink the build; the defaults still apply.
    return undefined
  }
}

function emptyRun(): RunProcessResult {
  return {
    command: '',
    args: [],
    exitCode: null,
    signal: null,
    stdout: '',
    stderr: '',
    durationMs: 0,
    timedOut: false,
    aborted: false,
  }
}
