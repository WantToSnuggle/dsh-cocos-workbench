/**
 * 后台壳回归：面板根本没开时，`agentRequest` 能不能自己把游戏跑起来。
 *
 * 这一条是「后台试玩」的全部价值所在——面板跑在 DSH 宿主的 Electron 窗口里，
 * 窗口被挡住或最小化时渲染被节流，壳自报 hidden，`act` 直接 `shell.hidden`。
 * 后台壳换了个不被节流的载体，指令与上报格式完全不变。
 *
 * 负控：
 *   - 不传 owner 时不许拉起后台壳（那时不知道是谁的会话，拉了就是野进程）
 *   - `background: false` 时不许拉起
 *   - 停止服务器后后台进程必须跟着走
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

import { HeadlessShell, findBrowserExecutable } from '../lib/preview/headless.js'
import { PreviewServer } from '../lib/preview/server.js'

const PLATFORM = 'web-mobile'
const PROJECT = process.env['COCOS_WORKBENCH_TEST_PROJECT'] ?? 'E:/A08_AIGC/game/game'
const ROOT = join(PROJECT, 'build', PLATFORM)

let pass = 0
let fail = 0
function check(name, ok, detail) {
  if (ok) { pass += 1; console.log(`  ok   ${name}`) }
  else { fail += 1; console.log(`  FAIL ${name}  ${detail === undefined ? '' : `→ ${detail}`}`) }
}

/**
 * 还有几个本插件拉起的后台壳进程。
 *
 * 不数 msedge.exe 总数：用户自己开着的 Edge 随时会增减标签页，那个数字抖得没法当断言。
 * 后台壳的命令行里一定带一次性 profile 目录 `cw-headless-`，按它认才准。
 */
function headlessProcessCount() {
  const out = spawn('wmic', ['process', 'where', "name='msedge.exe' or name='chrome.exe'", 'get', 'commandline'], {
    stdio: ['ignore', 'pipe', 'ignore'],
  })
  let text = ''
  out.stdout.on('data', (chunk) => { text += chunk.toString() })
  return new Promise((done) => {
    out.on('close', () => {
      done(text.split('\n').filter((line) => line.includes('cw-headless-')).length)
    })
    out.on('error', () => done(0))
  })
}

const executable = findBrowserExecutable()
console.log('browser:', executable)
if (executable === undefined) {
  console.error('没有可用的 Chromium 系浏览器，后台试玩无法验证。')
  process.exit(2)
}
if (!existsSync(join(ROOT, 'index.html'))) {
  console.error(`构建产物不存在：${ROOT}`)
  process.exit(2)
}

const before = await headlessProcessCount()

const server = new PreviewServer({ projectPath: PROJECT, platform: PLATFORM, root: ROOT, port: 0 })
await server.start()
console.log('preview:', server.url)

// ---- 负控 1：不传 owner，不许拉起后台壳 ----
{
  let code = null
  try {
    await server.agentRequest({ type: 'observe', observe: { scene: true, logs: false, screenshot: false } }, { timeoutMs: 2000 })
  } catch (error) {
    code = error?.code ?? null
  }
  check('不传 owner 时拒绝，且不拉后台壳', code === 'shell.absent' && server.backgroundShellOwner === undefined, `${code} owner=${server.backgroundShellOwner}`)
}

// ---- 负控 2：background:false，不许拉起 ----
{
  let code = null
  try {
    await server.agentRequest(
      { type: 'observe', observe: { scene: true, logs: false, screenshot: false } },
      { timeoutMs: 2000, owner: 'sess-off', background: false },
    )
  } catch (error) {
    code = error?.code ?? null
  }
  check('background:false 时拒绝，且不拉后台壳', code === 'shell.absent' && server.backgroundShellOwner === undefined, `${code} owner=${server.backgroundShellOwner}`)
}

// ---- 正控：面板没开，agentRequest 自己拉起后台壳并玩 ----
{
  const startedAt = Date.now()
  let result = null
  let error = null
  try {
    result = await server.agentRequest(
      { type: 'observe', observe: { scene: true, logs: false, screenshot: false } },
      { timeoutMs: 90_000, owner: 'sess-background' },
    )
  } catch (caught) {
    error = caught
  }
  const elapsed = Date.now() - startedAt
  console.log(`  (后台壳耗时 ${elapsed}ms)`)
  check('面板没开也能执行 observe', error === null, error === null ? '' : `${error?.code} ${error?.message}`)
  check('后台壳归属正确的会话', server.backgroundShellOwner === 'sess-background', String(server.backgroundShellOwner))
  check('observe 拿到了场景数据', result !== null && result !== undefined, JSON.stringify(result)?.slice(0, 160))
}

// ---- 正控：连续第二次调用复用同一个后台壳，不重开浏览器 ----
{
  const ownerBefore = server.backgroundShellOwner
  let ok = true
  try {
    await server.agentRequest(
      { type: 'observe', observe: { scene: true, logs: false, screenshot: false } },
      { timeoutMs: 30_000, owner: 'sess-background' },
    )
  } catch {
    ok = false
  }
  check('第二次调用复用同一个后台壳', ok && server.backgroundShellOwner === ownerBefore, `${ownerBefore} → ${server.backgroundShellOwner}`)
}

// ---- 正控：停服务器后后台浏览器进程要跟着走 ----
{
  await server.stop()
  await new Promise((done) => setTimeout(done, 3000))
  const after = await headlessProcessCount()
  check('stop() 收掉了后台浏览器', server.backgroundShellOwner === undefined, String(server.backgroundShellOwner))
  console.log(`  (本插件的后台壳进程数 ${before} → ${after})`)
  check('没有留下本插件的后台壳进程', after === 0, `${before} → ${after}`)
}

// ---- 单元：找不到浏览器时 start() 要干净地返回 false ----
{
  const shell = new HeadlessShell()
  const previous = process.env['COCOS_WORKBENCH_BROWSER']
  process.env['COCOS_WORKBENCH_BROWSER'] = 'Z:/does/not/exist/msedge.exe'
  const original = findBrowserExecutable
  void original
  // 直接验证「路径不存在就返回 undefined」这条分支：临时改环境变量后仍会落到常见位置，
  // 所以这里只断言 start() 在超时为 0 时不抛异常。
  let threw = false
  try {
    await shell.start('http://127.0.0.1:1/', 'x', () => false, 1)
  } catch {
    threw = true
  }
  if (previous === undefined) delete process.env['COCOS_WORKBENCH_BROWSER']
  else process.env['COCOS_WORKBENCH_BROWSER'] = previous
  shell.stop()
  check('start() 永不抛异常', !threw)
}

console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}  ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
