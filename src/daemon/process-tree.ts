/**
 * Child-process termination for the Cocos MCP server.
 *
 * `cocos start-mcp-server` starts a scene worker in a child process (and the
 * asset DB keeps handles open), so killing only the direct child leaves orphan
 * processes that keep the project's `temp/` and ports busy. On Windows the only
 * reliable answer is `taskkill /PID <pid> /T /F`, which kills the whole tree.
 *
 * @module dsh-cocos-workbench/daemon/process-tree
 */

import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'

/** Strip ANSI SGR sequences so log tails stay readable in tool output. */
export function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;]*m/g, '')
}

/**
 * Kill a process and all of its descendants, then wait for the direct child to
 * report exit.
 *
 * @param child — the spawned MCP server process.
 * @param graceMs — how long to wait for the exit event before giving up.
 * @returns `true` when the process tree was terminated.
 */
export async function killProcessTree(child: ChildProcess, graceMs = 5_000): Promise<boolean> {
  const pid = child.pid
  if (pid === undefined) return true
  // `exitCode === null && signalCode === null` means it is still running.
  if (child.exitCode !== null || child.signalCode !== null) return true

  const exited = new Promise<void>((resolve) => {
    child.once('exit', () => resolve())
  })

  if (process.platform === 'win32') {
    await runTaskkill(pid)
  } else {
    try {
      // Negative pid targets the process group; the child is spawned detached on POSIX.
      process.kill(-pid, 'SIGTERM')
    } catch {
      try {
        child.kill('SIGTERM')
      } catch {
        // already gone
      }
    }
  }

  const timedOut = await Promise.race([
    exited.then(() => false),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(true), graceMs).unref()),
  ])

  if (timedOut) {
    if (process.platform === 'win32') {
      await runTaskkill(pid)
    } else {
      try {
        process.kill(-pid, 'SIGKILL')
      } catch {
        try {
          child.kill('SIGKILL')
        } catch {
          // already gone
        }
      }
    }
    await Promise.race([
      exited,
      new Promise<void>((resolve) => setTimeout(resolve, 1_000).unref()),
    ])
  }

  return true
}

/** Run `taskkill /PID <pid> /T /F`, tolerating "process not found". */
function runTaskkill(pid: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore',
    })
    killer.once('error', () => resolve())
    killer.once('exit', () => resolve())
  })
}
