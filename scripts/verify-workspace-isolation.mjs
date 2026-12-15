/**
 * 工作区隔离的**纯函数**回归：`resolveProjectPath` / `selectionOf` / `visibleTo` /
 * `visibleDaemons`。
 *
 * 为什么不全部塞进 `verify-project-picker.mjs`：那个脚本要起 HTTP 服务器、假会话服务和
 * 浏览器，跑一轮几十秒。这四条判据是纯函数，出错方式是「返回了不该返回的项目」，用
 * 毫秒级断言就能钉住，而且失败信息直接指向是哪一条规则退化。
 *
 * 每条都设计成「改造前必然失败」或「改造的某个错误实现必然失败」：
 *
 * - A1 本工作区记着项目 → 用它。
 * - A2 别的工区记着项目 → 本工作区不受影响（这是用户报的 bug 的纯函数版）。
 * - A3 本工作区明确没有项目（`null`）→ 停住，**不**退回配置默认值。早先的实现把
 *   `null` 和 `undefined` 并成一类，于是「在 B 工作区点了新建项目」会立刻被配置里的
 *   默认项目顶掉。
 * - A4 显式 `project` 参数永远最高。
 * - A5 相对路径一律拒绝。
 * - A6 拿不到工作区时退回进程级语义（老壳不能坏）。
 * - B1..B7 构建任务按工作区可见（自己发起的，或本工作区记着的项目）。
 * - C1..C3 daemon 按工作区可见。
 */

import { isAbsolute } from 'node:path'

import {
  PROCESS_SCOPE,
  forgetAllSelections,
  rememberSelection,
  selectionOf,
  selectedProjects,
} from '../lib/workbench/project-selection.js'
import { environmentDefaults } from '../lib/env/resolver.js'
import { resolveProjectPath } from '../lib/tools/project.js'
import { visibleTo } from '../lib/tools/build-tools.js'
import { visibleDaemons } from '../lib/tools/mcp-tools.js'

const checks = []
function check(name, ok, detail) {
  checks.push({ name, ok: ok === true, detail })
  const mark = ok === true ? 'ok  ' : 'FAIL'
  console.log(`  ${mark} ${name}${detail === undefined ? '' : ` — ${detail}`}`)
}

/** Windows 路径归一，与源码里的 `workspaceKey()` 同一套规则。 */
const key = (path) => path.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()

const WS_A = 'C:\\ws\\a'
const WS_B = 'C:\\ws\\b'
const PROJECT_A = 'C:\\ws\\a\\GameA'
const PROJECT_B = 'C:\\ws\\b\\GameB'
const CONFIG_DEFAULT = environmentDefaults().projectPath

console.log('\nA. resolveProjectPath — 当前项目的解析规则')

forgetAllSelections()

// A1：本工作区记着项目。
rememberSelection(key(WS_A), PROJECT_A)
check('A1 a workspace resolves to the project it remembered',
  resolveProjectPath(undefined, key(WS_A)) === PROJECT_A,
  String(resolveProjectPath(undefined, key(WS_A))))

// A2：★ 用户报的那条 bug 的纯函数版。
check('A2 another workspace does not inherit it',
  resolveProjectPath(undefined, key(WS_B)) !== PROJECT_A,
  String(resolveProjectPath(undefined, key(WS_B))))

// A3：`null` 必须停住，不能退到配置默认值。
rememberSelection(key(WS_B), null)
check('A3 a workspace that explicitly has no project resolves to undefined',
  resolveProjectPath(undefined, key(WS_B)) === undefined,
  String(resolveProjectPath(undefined, key(WS_B))))
check('A3b the explicit null does not leak into workspace A',
  resolveProjectPath(undefined, key(WS_A)) === PROJECT_A,
  String(resolveProjectPath(undefined, key(WS_A))))

// A4：显式参数最高。
check('A4 an explicit project argument wins over the workspace record',
  resolveProjectPath(PROJECT_B, key(WS_A)) === PROJECT_B,
  String(resolveProjectPath(PROJECT_B, key(WS_A))))

// A5：相对路径拒绝。
check('A5 a relative project argument is rejected',
  resolveProjectPath('GameA', key(WS_A)) === undefined,
  String(resolveProjectPath('GameA', key(WS_A))))
check('A5b a blank project argument falls back to the workspace record',
  resolveProjectPath('   ', key(WS_A)) === PROJECT_A,
  String(resolveProjectPath('   ', key(WS_A))))

// A6：没有工作区上下文 → 进程级语义。
rememberSelection(PROCESS_SCOPE, PROJECT_B)
check('A6 without a workspace the process-wide scope answers',
  resolveProjectPath(undefined, undefined) === PROJECT_B,
  String(resolveProjectPath(undefined, undefined)))
check('A6b the process-wide scope does not disturb workspace A',
  resolveProjectPath(undefined, key(WS_A)) === PROJECT_A,
  String(resolveProjectPath(undefined, key(WS_A))))

// A7：`selectedProjects()` 只收非 null，且去重。
rememberSelection(key('C:\\ws\\c'), PROJECT_A)
const all = selectedProjects()
check('A7 selectedProjects deduplicates and drops explicit nulls',
  all.filter(path => path === PROJECT_A).length === 1 && all.includes(PROJECT_B),
  JSON.stringify(all))

// A8：未记录的工区回退到配置默认值（它是用户给插件设的，不属于任何工作区）。
rememberSelection(key('C:\\ws\\d'), undefined) === undefined
forgetAllSelections()
if (CONFIG_DEFAULT !== undefined && isAbsolute(CONFIG_DEFAULT)) {
  check('A8 an unrecorded workspace falls back to the configured default',
    resolveProjectPath(undefined, key('C:\\ws\\unrecorded')) === CONFIG_DEFAULT,
    String(resolveProjectPath(undefined, key('C:\\ws\\unrecorded'))))
} else {
  check('A8 an unrecorded workspace falls back to the configured default',
    resolveProjectPath(undefined, key('C:\\ws\\unrecorded')) === undefined,
    'no configured default on this machine')
}

console.log('\nB. visibleTo — 构建任务的工作区可见性')

const taskOf = (projectPath) => ({ taskId: 't', projectPath, platform: 'web-mobile', transport: 'cli' })

rememberSelection(key(WS_A), PROJECT_A)
check('B1 a task of the workspace project is visible',
  visibleTo(taskOf(PROJECT_A), key(WS_A)) === true)
check('B2 a task of another workspace project is not visible',
  visibleTo(taskOf(PROJECT_B), key(WS_A)) === false)
check('B3 case and separators do not hide an own task',
  visibleTo(taskOf(PROJECT_A.replace(/\\/g, '/').toUpperCase()), key(WS_A)) === true,
  PROJECT_A.replace(/\\/g, '/').toUpperCase())
check('B4 without a workspace everything is visible (legacy callers)',
  visibleTo(taskOf(PROJECT_B), undefined) === true)
rememberSelection(key(WS_B), null)
check('B5 a workspace with no project sees no build task',
  visibleTo(taskOf(PROJECT_A), key(WS_B)) === false)

// B6/B7：★ 发起者自己永远看得见自己起的构建。`start` 的项目可以是显式 `project` 参数或
// 配置里的默认项目，两者都不在工作区的记录里；只按记录比的话，工作区没在面板里选过项目
// 时，发起者自己都查不到、也取消不了自己刚起的构建。
forgetAllSelections()
check('B6 a workspace sees the build it started itself, with nothing remembered',
  visibleTo({ ...taskOf(PROJECT_A), workspace: key(WS_A) }, key(WS_A)) === true)
check('B7 another workspace still does not see it',
  visibleTo({ ...taskOf(PROJECT_A), workspace: key(WS_A) }, key(WS_B)) === false)

console.log('\nC. visibleDaemons — daemon 的工作区可见性')

const daemonOf = (projectPath) => ({ projectPath, state: 'ready', restarts: 0, inflight: 0 })
const fakeService = {
  statuses: () => [daemonOf(PROJECT_A), daemonOf(PROJECT_B)],
  status: (projectPath) => {
    const wanted = key(projectPath)
    const hit = [daemonOf(PROJECT_A), daemonOf(PROJECT_B)].find(entry => key(entry.projectPath) === wanted)
    return hit
  },
}

rememberSelection(key(WS_A), PROJECT_A)
const seenA = visibleDaemons(fakeService, undefined, key(WS_A))
check('C1 a workspace sees only its own daemon',
  seenA.length === 1 && seenA[0].projectPath === PROJECT_A,
  JSON.stringify(seenA.map(entry => entry.projectPath)))

rememberSelection(key(WS_B), null)
const seenB = visibleDaemons(fakeService, undefined, key(WS_B))
check('C2 a workspace with no project sees no daemon',
  seenB.length === 0, JSON.stringify(seenB.map(entry => entry.projectPath)))

check('C3 without a workspace every daemon is visible (legacy callers)',
  visibleDaemons(fakeService, undefined, undefined).length === 2)

check('C4 an explicit project narrows the view to that one',
  visibleDaemons(fakeService, PROJECT_B, key(WS_A)).length === 1
  && visibleDaemons(fakeService, PROJECT_B, key(WS_A))[0].projectPath === PROJECT_B)

forgetAllSelections()

// ---------------------------------------------------------------------------
// Report.
// ---------------------------------------------------------------------------

const failed = checks.filter(entry => !entry.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`)
if (failed.length > 0) {
  for (const entry of failed) console.log(`  FAILED: ${entry.name}`)
  process.exitCode = 1
}
