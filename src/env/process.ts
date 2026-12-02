/**
 * Minimal child-process helper for the environment probes and `cocos_doctor`.
 *
 * Two rules encoded here, both from the design's failure-mode table:
 *
 * 1. **Arguments are always an array.** Cocos checkouts live under paths with
 *    spaces and CJK characters (`E:\\A08_AIGC\\game\\OpenCocos\\...`,
 *    `C:\\Users\\某人\\我的 项目`). A shell string would need platform-specific
 *    quoting and would still break on `&`, `^` or a trailing backslash, so
 *    `spawn(command, args)` is used everywhere and `shell` is never enabled.
 * 2. **A probe must never hang the host.** Every call has a timeout and honours
 *    the tool's `AbortSignal`; the child is killed (not just abandoned) so a
 *    stuck `node.exe` cannot outlive the plugin.
 *
 * @module dsh-cocos-workbench/env/process
 */

import { spawn } from 'node:child_process'
import { killProcessTree } from '../daemon/process-tree.js'

/** Options for {@link runProcess}. */
export interface RunProcessOptions {
  /** Working directory for the child. */
  cwd?: string
  /** Hard wall-clock limit; the child is killed when it expires. */
  timeoutMs?: number
  /** Cancellation from the tool runtime; kills the child. */
  signal?: AbortSignal
  /** Environment override; defaults to the host environment. */
  env?: NodeJS.ProcessEnv
  /** Per-stream character cap, so a chatty child cannot exhaust memory. */
  maxOutputChars?: number
}

/** Outcome of one child process. Never throws for a non-zero exit. */
export interface RunProcessResult {
  /** Executable that was spawned. */
  command: string
  /** Argument vector, verbatim, so the model can reproduce the call. */
  args: string[]
  /** Exit code, or `null` when the child was killed or failed to spawn. */
  exitCode: number | null
  /** Terminating signal, when the child was killed. */
  signal: NodeJS.Signals | null
  /** Captured stdout (UTF-8, possibly truncated). */
  stdout: string
  /** Captured stderr (UTF-8, possibly truncated). */
  stderr: string
  /** Wall-clock duration in ms. */
  durationMs: number
  /** True when {@link RunProcessOptions.timeoutMs} expired. */
  timedOut: boolean
  /** True when the tool call's abort signal fired. */
  aborted: boolean
  /** Spawn-level failure (`ENOENT`, `EACCES`), when the child never started. */
  spawnError?: string
}

/** Default per-stream cap: enough for `doctor --json` with a long warning list. */
const DEFAULT_MAX_OUTPUT_CHARS = 512 * 1024

/** Run a command with an argument array and capture its output. */
export function runProcess(
  command: string,
  args: readonly string[],
  options: RunProcessOptions = {},
): Promise<RunProcessResult> {
  const argv = [...args]
  const {
    cwd,
    timeoutMs,
    signal,
    env,
    maxOutputChars = DEFAULT_MAX_OUTPUT_CHARS,
  } = options
  const startedAt = Date.now()

  return new Promise<RunProcessResult>((resolve) => {
    let settled = false
    let timedOut = false
    let aborted = false
    let spawnError: string | undefined
    let timer: NodeJS.Timeout | undefined
    let child: ReturnType<typeof spawn> | undefined
    const outChunks: string[] = []
    const errChunks: string[] = []
    let outChars = 0
    let errChars = 0

    // 超时和取消都杀整棵进程树，不只是直接子进程：`cocos build` 会再拉一个 scene worker，
    // 只杀父进程时它留了下来，占着项目的 temp/，下一次构建就是 EPERM。
    const killTree = (): void => {
      if (child !== undefined && child.pid !== undefined) void killProcessTree(child, 2_000)
    }
    const onAbort = (): void => {
      aborted = true
      killTree()
    }

    const finish = (exit: {
      exitCode: number | null
      signal: NodeJS.Signals | null
    }): void => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      const result: RunProcessResult = {
        command,
        args: argv,
        exitCode: exit.exitCode,
        signal: exit.signal,
        stdout: outChunks.join(''),
        stderr: errChunks.join(''),
        durationMs: Date.now() - startedAt,
        timedOut,
        aborted,
      }
      if (spawnError !== undefined) result.spawnError = spawnError
      resolve(result)
    }

    if (signal?.aborted === true) {
      aborted = true
      finish({ exitCode: null, signal: null })
      return
    }

    try {
      child = spawn(command, argv, {
        ...(cwd === undefined ? {} : { cwd }),
        windowsHide: true,
        // Never `shell: true` — see the module comment.
        stdio: ['ignore', 'pipe', 'pipe'],
        env: env ?? process.env,
      })
    } catch (error) {
      spawnError = error instanceof Error ? error.message : String(error)
      finish({ exitCode: null, signal: null })
      return
    }

    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')

    child.stdout?.on('data', (chunk: string) => {
      if (outChars >= maxOutputChars) return
      outChars += chunk.length
      outChunks.push(chunk)
    })
    child.stderr?.on('data', (chunk: string) => {
      if (errChars >= maxOutputChars) return
      errChars += chunk.length
      errChunks.push(chunk)
    })

    child.once('error', (error: Error) => {
      spawnError = error.message
      finish({ exitCode: null, signal: null })
    })

    child.once('close', (code: number | null, closeSignal: NodeJS.Signals | null) => {
      finish({ exitCode: code, signal: closeSignal })
    })

    if (timeoutMs !== undefined && timeoutMs > 0) {
      // setTimeout 对超过 2^31-1 的延时不会等待，而是立即触发：不钳住的话，
      // 一个超大 timeoutMs 会让子进程刚起来就被当成「超时」杀掉。
      const delay = Math.min(timeoutMs, 2 ** 31 - 1)
      timer = setTimeout(() => {
        timedOut = true
        killTree()
      }, delay)
      // Do not keep the host process alive just for the watchdog.
      timer.unref?.()
    }

    signal?.addEventListener('abort', onAbort, { once: true })
  })
}
