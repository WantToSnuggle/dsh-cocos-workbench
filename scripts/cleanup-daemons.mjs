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
 * Default scope is **one project**: only daemons whose command line names that
 * project (`-j <path>`) are reaped — matched as whole paths, never as substrings,
 * so `HelloCocos` does not touch a daemon serving `HelloCocos2`, and an empty
 * `--project=` matches nothing instead of the whole machine. The matching lives in
 * `scripts/shared/daemons.mjs` and is shared with every script that counts or kills
 * daemons. Killing *every* `start-mcp-server` on the machine is what makes a
 * shared box unusable: another member's DSH session, or a parallel verification
 * run, owns daemons that are not ours to reap. Pass `--all` to deliberately reap
 * the whole machine.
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
 *     node scripts/cleanup-daemons.mjs
 *     node scripts/cleanup-daemons.mjs --project <dir>
 *     node scripts/cleanup-daemons.mjs --all
 *
 * The module also exports `cleanupDaemons` so `verify-daemon.mjs` can clear
 * its own project's leftovers before it starts, without shelling out twice.
 *
 * @module dsh-cocos-workbench/scripts/cleanup-daemons
 */

import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { daemonsForProject, listDaemons } from './shared/daemons.mjs'
import { killTree } from './shared/browser.mjs'

export { daemonsForProject, listDaemons } from './shared/daemons.mjs'

/**
 * Reap daemons, scoped to one project unless `all` is set.
 *
 * 列不到进程时抛错（而不是当作"没有"）：调用方要么确认干净，要么知道这次没查成。
 *
 * @param {{projectPath?: string, all?: boolean, rows?: object[]}} [options] - scope.
 *   `rows` 让自检注入一份进程列表，不必真的去列进程、更不会真的去杀。
 * @returns {{killed: number[], failed: number[], remaining: number}}
 * @throws {Error} when the process listing cannot be read.
 */
export function cleanupDaemons(options = {}) {
  // 空项目路径什么都不是：不清空就等于"匹配一切"，那是 --all 才做的事。
  const projectPath = options.projectPath ?? (options.all === true ? undefined : process.cwd())
  const scoped = (rows) => (options.all === true ? rows : daemonsForProject(projectPath ?? '', rows))
  const rows = options.rows ?? listDaemons()
  const targets = scoped(rows)
  const killed = []
  const failed = []
  for (const row of targets) {
    if (killTree(row.pid)) killed.push(row.pid)
    else failed.push(row.pid)
  }
  // Re-list with the same scope so "remaining" means "still ours", not "still anyone's".
  // 注入了列表的自检不重新列进程：它测的是匹配，不是进程的现状。
  const after = options.rows !== undefined ? targets.filter((row) => !killed.includes(row.pid)) : scoped(listDaemons())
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
  if (all !== true && projectPath !== undefined && projectPath.trim() === '') {
    // `--project=`（空值）以前会匹配全机；现在它只是一个用法错误。
    console.error('--project needs a non-empty directory; omit it to use the current directory, or pass --all to reap the whole machine.')
    process.exitCode = 2
  } else {
    try {
      const result = cleanupDaemons({ ...(projectPath === undefined ? {} : { projectPath }), all })
      if (result.killed.length === 0 && result.failed.length === 0) {
        console.log(`no leftover MCP daemon for ${scope}`)
      } else {
        for (const pid of result.killed) console.log(`killed ${pid}`)
        for (const pid of result.failed) console.log(`could not kill ${pid}`)
      }
      console.log(`remaining MCP daemons for ${scope}: ${result.remaining}`)
      process.exitCode = result.remaining === 0 ? 0 : 1
    } catch (error) {
      console.error(`could not list MCP daemons: ${error instanceof Error ? error.message : String(error)}`)
      process.exitCode = 2
    }
  }
}
