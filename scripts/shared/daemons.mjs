/**
 * 验证脚本共用的 daemon 进程查找：按"命令行里 `-j` 后面的项目路径"精确匹配。
 *
 * 以前用路径子串匹配：`HelloCocos` 会把 `HelloCocos2` 里另一个会话的 daemon 也匹配上，
 * `--project=` 传空值时 needle 是空串，匹配到全机。在 `taskkill /T /F` 之下，这等于杀掉别人的会话。
 * 现在把命令行按 Windows 的规则切成参数，只认 `-j <path>`、`--project <path>`、`--project=<path>`
 * 三种写法给出的项目路径，规范化（分隔符、尾斜杠、大小写）之后逐字符相等才算命中。
 *
 * @module dsh-cocos-workbench/scripts/shared/daemons
 */

import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'

/** 列进程的 PowerShell 调用最多等多久。 */
const LIST_TIMEOUT_MS = 30_000

/**
 * 列出本机所有 `cocos start-mcp-server` 的 node 进程。
 *
 * 列不出来（PowerShell 不可用、超时、输出不是 JSON）就抛错，而不是返回空数组：
 * "没查到"和"没有"是两回事，前者不该让调用方以为干净。
 *
 * @returns {{pid: number, ppid: number, command: string}[]} 命令行含 `start-mcp-server` 的进程。
 */
export function listDaemons() {
  const script = "Get-CimInstance Win32_Process -Filter \"name='node.exe'\" "
    + '| Where-Object { $_.CommandLine -like \'*start-mcp-server*\' } '
    + '| Select-Object ProcessId,ParentProcessId,CommandLine '
    + '| ConvertTo-Json -Compress'
  let out
  try {
    out = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8',
      timeout: LIST_TIMEOUT_MS,
      windowsHide: true,
    })
  } catch (error) {
    throw new Error(`could not list node processes: ${error instanceof Error ? error.message : String(error)}`)
  }
  const trimmed = out.trim()
  // 单个结果 ConvertTo-Json 给的是对象、多个给的是数组，两种形状都按数组处理。
  if (trimmed === '') return []
  let parsed
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    throw new Error('the process listing was not valid JSON')
  }
  const rows = Array.isArray(parsed) ? parsed : [parsed]
  return rows
    .filter((row) => typeof row?.CommandLine === 'string' && /\bstart-mcp-server\b/.test(row.CommandLine))
    .map((row) => ({ pid: Number(row.ProcessId), ppid: Number(row.ParentProcessId), command: row.CommandLine }))
}

/**
 * 按 Windows 命令行规则（CommandLineToArgvW）把一行命令行切成参数。
 *
 * 规则：引号开关"在引号里"的状态；2n 个反斜杠加一个引号是 n 个反斜杠加引号开关，
 * 2n+1 个反斜杠加一个引号是 n 个反斜杠加一个字面引号；引号之外的空白分隔参数。
 *
 * @param {string} line - 进程的命令行。
 * @returns {string[]}
 */
export function splitCommandLine(line) {
  const args = []
  let current = ''
  let quoted = false
  let started = false
  let index = 0
  while (index < line.length) {
    const char = line[index]
    if (char === '\\') {
      let run = 0
      while (line[index] === '\\') {
        run += 1
        index += 1
      }
      if (line[index] === '"') {
        current += '\\'.repeat(Math.floor(run / 2))
        // 偶数个：后引号只是开关；奇数个：后引号是字面量。
        if (run % 2 === 1) current += '"'
        else quoted = !quoted
        index += 1
      } else {
        current += '\\'.repeat(run)
      }
      started = true
      continue
    }
    if (char === '"') {
      quoted = !quoted
      started = true
      index += 1
      continue
    }
    if (!quoted && /\s/.test(char)) {
      if (started) {
        args.push(current)
        current = ''
        started = false
      }
      index += 1
      continue
    }
    current += char
    started = true
    index += 1
  }
  if (started) args.push(current)
  return args
}

/**
 * 命令行给出的项目路径（`-j <path>`、`--project <path>`、`--project=<path>` 三种写法）。
 *
 * @param {string} command - 进程的命令行。
 * @returns {string | undefined} 没有这几种写法时是 undefined。
 */
export function daemonProjectOf(command) {
  const args = splitCommandLine(command)
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (arg === '-j' || arg === '--project') return args[index + 1]
    if (arg.startsWith('--project=')) return arg.slice('--project='.length)
  }
  return undefined
}

/** 路径的身份：绝对化、正斜杠、去尾斜杠、小写（与 `src/daemon/manager.ts` 的 registryKey 同一条规则）。 */
function keyOf(path) {
  return resolve(path).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

/**
 * 命令行指向 `projectPath` 这个项目的 daemon。
 *
 * 空路径不是"匹配一切"——那是杀全机的同义词——而是什么也不匹配。
 *
 * @param {string} projectPath - 项目的绝对路径。
 * @param {{pid: number, ppid: number, command: string}[]} [rows] - 候选进程，缺省现查。
 */
export function daemonsForProject(projectPath, rows = listDaemons()) {
  if (typeof projectPath !== 'string' || projectPath.trim() === '') return []
  const key = keyOf(projectPath)
  return rows.filter((row) => {
    const project = daemonProjectOf(row.command)
    return project !== undefined && project.trim() !== '' && keyOf(project) === key
  })
}

/**
 * 一个 pid 现在是否活着。`kill(pid, 0)` 不发信号，只做存在性检查；EPERM 说明进程在、只是不归我们管。
 *
 * @param {number} pid
 */
export function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}
