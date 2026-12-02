/**
 * Child-process termination for the Cocos MCP server.
 *
 * `cocos start-mcp-server` starts a scene worker in a child process (and the
 * asset DB keeps handles open), so killing only the direct child leaves orphan
 * processes that keep the project's `temp/` and ports busy. On Windows the only
 * reliable answer is `taskkill /PID <pid> /T /F`, which kills the whole tree.
 * 父进程已经退出时 `taskkill /T` 找不到子树，那种情形由 `killOrphanedDescendants`
 * 按 `ParentProcessId` 把子孙找出来收掉。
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

/** 枚举子孙时的上限：WMI 数据异常（PID 复用造成环）时也不能无限递归。 */
const MAX_DESCENDANTS = 256

/**
 * 创建时间的容差。WMI 的 `CreationDate` 和 `Date.now()` 同源（实测差值就是进程创建本身的一两百
 * 毫秒），留 2 秒只是为了时钟抖动，不影响「早于 daemon 启动的孩子不是它的孩子」这条判断。
 */
const CREATION_TOLERANCE_MS = 2_000

/** 等一个 pid 从进程表里消失。 */
async function waitForGone(pid: number, graceMs: number): Promise<boolean> {
  for (let waited = 0; waited < graceMs; waited += 100) {
    try {
      process.kill(pid, 0)
    } catch {
      return true
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 100))
  }
  try {
    process.kill(pid, 0)
    return false
  } catch {
    return true
  }
}

/** WMI 里一行子孙进程。 */
interface Descendant {
  pid: number
  created: string
}

/**
 * 按 `ParentProcessId` 逐层枚举子孙。
 *
 * 父进程退出后 Windows 不会重写子进程的 `ParentProcessId`，所以这条线还在——这正是
 * `taskkill /T` 用不了的场合。BFS 放在 PowerShell 里做，每多一层就少起一次 PowerShell。
 */
function listDescendants(pid: number, timeoutMs = 20_000): Promise<Descendant[]> {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    '$queue = New-Object System.Collections.Queue',
    `$queue.Enqueue(${pid})`,
    '$seen = @{}',
    '$rows = @()',
    `while ($queue.Count -gt 0 -and $rows.Count -lt ${MAX_DESCENDANTS}) {`,
    '  $id = $queue.Dequeue()',
    '  if ($seen.ContainsKey($id)) { continue }',
    '  $seen[$id] = $true',
    '  $kids = @(Get-CimInstance -Query "SELECT ProcessId, CreationDate FROM Win32_Process WHERE ParentProcessId=$id")',
    '  foreach ($kid in $kids) {',
    "    $rows += [pscustomobject]@{ pid = [int]$kid.ProcessId; created = $kid.CreationDate.ToUniversalTime().ToString('o') }",
    '    $queue.Enqueue([int]$kid.ProcessId)',
    '  }',
    '}',
    'ConvertTo-Json -InputObject $rows -Compress',
  ].join('\n')
  return new Promise<Descendant[]>((resolvePromise, reject) => {
    const child = spawn('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      child.kill()
      reject(new Error(`enumerating the children of pid ${pid} timed out after ${timeoutMs}ms`))
    }, timeoutMs)
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8')
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
    })
    child.once('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.once('exit', (code) => {
      clearTimeout(timer)
      if (code !== 0) {
        reject(new Error(`the process query exited with code ${String(code)}: ${stderr.trim().slice(0, 300)}`))
        return
      }
      try {
        const parsed: unknown = JSON.parse(stdout.trim() || '[]')
        const rows = Array.isArray(parsed) ? parsed : [parsed]
        resolvePromise(
          rows
            .map((row) => ({ pid: Number(row?.pid), created: String(row?.created ?? '') }))
            .filter((row) => Number.isInteger(row.pid) && row.pid > 0 && row.pid !== pid),
        )
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  })
}

/**
 * 收掉一个已经退出的进程留在身后的子孙。
 *
 * `taskkill /T` 是向系统要「某个还活着的进程」的子进程；父进程一旦退出，系统就不再认这棵树，
 * `cocos start-mcp-server` 拉起的 scene worker 便可能留下来，继续占着项目的 `temp/` 和端口。
 * 父子关系本身还在：子进程的 `ParentProcessId` 仍然指着那个已退出的父进程，只是要靠 WMI 去查。
 * 按这条线把子孙找出来，逐个 `taskkill /T /F`，并等它们真的消失。
 *
 * 防的是 PID 被复用：`ParentProcessId` 只是一个数字，那个 PID 在本进程之前和之后都可能属于别的
 * 进程。只认创建时间不早于 `notBeforeMs`（daemon 自己的启动时刻）的子孙——真正的子孙一定晚于
 * daemon 启动，更早的只能是这个 PID 前任主人的孩子。
 *
 * 非 Windows 平台直接返回：那边 daemon 是 `detached` 拉起的进程组，这里还没有对应的实现。
 * 永远不抛：清理失败以 `failed` 里的说明返回，由调用方记进诊断。
 *
 * @param parentPid — 已退出（或正在退出）的父进程 pid。
 * @param notBeforeMs — 父进程的启动时刻（`Date.now()`）。
 * @returns 被杀掉的 pid，以及没能收干净的说明。
 */
export async function killOrphanedDescendants(
  parentPid: number,
  notBeforeMs: number,
): Promise<{ killed: number[]; failed: string[] }> {
  const killed: number[] = []
  const failed: string[] = []
  if (process.platform !== 'win32') return { killed, failed }

  let descendants: Descendant[]
  try {
    descendants = await listDescendants(parentPid)
  } catch (error) {
    return {
      killed,
      failed: [`could not enumerate the children of pid ${parentPid}: ${error instanceof Error ? error.message : String(error)}`],
    }
  }

  for (const descendant of descendants) {
    const created = Date.parse(descendant.created)
    if (!Number.isFinite(created) || created < notBeforeMs - CREATION_TOLERANCE_MS) continue
    await runTaskkill(descendant.pid)
    killed.push(descendant.pid)
  }
  // 等它们真的消失：调用方接下来可能要删项目的 temp/，那需要 worker 已经松手。
  for (const pid of killed) {
    if (!(await waitForGone(pid, 5_000))) failed.push(`pid ${pid} is still alive after taskkill`)
  }
  return { killed, failed }
}
