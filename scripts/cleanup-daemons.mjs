/**
 * Kill leftover `cocos-cli start-mcp-server` processes.
 *
 * Verification scripts boot real MCP daemons. If a run is interrupted (Ctrl-C,
 * a killed background job, a hard `process.exit`), the daemon survives and the
 * next run may talk to a stale asset-db — which shows up as a build failing with
 * `startScene("") validation failed` even though the project has a scene.
 *
 * ## Scope
 *
 * Default scope is **this project only**: a daemon whose command line mentions
 * the project directory passed via `--project`, or — when no `--project` is given
 * — the current working directory. Killing *every* `start-mcp-server` on the
 * machine is what makes a shared box unusable: another member's DSH session, or a
 * parallel verification run, owns daemons that are not ours to reap. Pass
 * `--all` to deliberately reap the whole machine (the old behaviour).
 *
 * ## Windows quirks (measured, not folklore)
 *
 * - `taskkill //PID <pid> //T //F` does **not** work from MSYS Bash: MSYS rewrites
 *   the double-slash flags into paths and taskkill reports an invalid argument.
 * - `cmd //c "taskkill /PID ..."` prints only the taskkill banner and kills
 *   nothing — the exit code still looks fine.
 *
 * So the PID lookup and the kill both go through `child_process` with plain
 * single-slash arguments, which bypasses MSYS path mangling entirely.
 *
 * ## Usage
 *
 *     source scripts/env.sh && node24 scripts/cleanup-daemons.mjs
 *     source scripts/env.sh && node24 scripts/cleanup-daemons.mjs --project <dir>
 *     source scripts/env.sh && node24 scripts/cleanup-daemons.mjs --all
 *
 * The module also exports {@link cleanupDaemons} so `verify-daemon.mjs` can clear
 * its own project's leftovers before it starts, without shelling out twice.
 *
 * @module dsh-cocos-workbench/scripts/cleanup-daemons
 */

import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * List `start-mcp-server` node processes with their command lines.
 *
 * `ConvertTo-Json` is used instead of `-ExpandProperty ProcessId` because the
 * project scope needs the command line, and because a single-result JSON is an
 * object while a multi-result one is an array — both shapes are normalised here.
 *
 * @returns {{pid: number, ppid: number, command: string}[]} matching processes.
 */
export function listDaemons() {
  const script = "Get-CimInstance Win32_Process -Filter \"name='node.exe'\" "
    + '| Where-Object { $_.CommandLine -like \'*start-mcp-server*\' } '
    + '| Select-Object ProcessId,ParentProcessId,CommandLine '
    + '| ConvertTo-Json -Compress'
  let out
  try {
    out = execFileSync('powershell', ['-NoProfile', '-Command', script], { encoding: 'utf8' })
  } catch {
    return []
  }
  const trimmed = out.trim()
  if (trimmed === '') return []
  let parsed
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return []
  }
  const rows = Array.isArray(parsed) ? parsed : [parsed]
  return rows
    .filter((row) => typeof row?.CommandLine === 'string' && /\bstart-mcp-server\b/.test(row.CommandLine))
    .map((row) => ({ pid: row.ProcessId, ppid: row.ParentProcessId, command: row.CommandLine }))
}

/** Normalise a path for substring comparison: no quotes, forward slashes, lowercase. */
function normPath(text) {
  return String(text).replace(/"/g, '').replace(/\//g, '\\').toLowerCase()
}

/**
 * Keep only daemons whose command line mentions `projectPath`.
 *
 * @param {string} projectPath — absolute project directory.
 * @param {{pid: number, ppid: number, command: string}[]} [rows] — candidate rows.
 */
export function daemonsForProject(projectPath, rows = listDaemons()) {
  const needle = normPath(projectPath)
  return rows.filter((row) => normPath(row.command).includes(needle))
}

/** Kill one process tree; returns true when taskkill reported success. */
function killTree(pid) {
  try {
    execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

/**
 * Reap daemons, scoped to a project unless `all` is set.
 *
 * @param {{projectPath?: string, all?: boolean}} [options] — scope.
 * @returns {{killed: number[], failed: number[], remaining: number}}
 */
export function cleanupDaemons(options = {}) {
  const rows = options.all === true ? listDaemons() : daemonsForProject(options.projectPath ?? process.cwd())
  const killed = []
  const failed = []
  for (const row of rows) {
    if (killTree(row.pid)) killed.push(row.pid)
    else failed.push(row.pid)
  }
  // Re-list with the same scope so "remaining" means "still ours", not "still anyone's".
  const after = options.all === true ? listDaemons() : daemonsForProject(options.projectPath ?? process.cwd())
  return { killed, failed, remaining: after.length }
}

/** Parse `--project <dir>` / `--all` out of argv. */
function parseArgs(argv) {
  let projectPath
  let all = false
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--all') all = true
    else if (arg === '--project') projectPath = argv[index + 1]
    else if (arg.startsWith('--project=')) projectPath = arg.slice('--project='.length)
  }
  return { projectPath, all }
}

// Run only when invoked directly, so `import` from a verifier stays side-effect free.
if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  const { projectPath, all } = parseArgs(process.argv.slice(2))
  const scope = all === true ? 'the whole machine' : (projectPath ?? process.cwd())
  const result = cleanupDaemons({ ...(projectPath === undefined ? {} : { projectPath }), all })
  if (result.killed.length === 0 && result.failed.length === 0) {
    console.log(`no leftover MCP daemon for ${scope}`)
  } else {
    for (const pid of result.killed) console.log(`killed ${pid}`)
    for (const pid of result.failed) console.log(`could not kill ${pid}`)
  }
  console.log(`remaining MCP daemons for ${scope}: ${result.remaining}`)
  process.exitCode = result.remaining === 0 ? 0 : 1
}
