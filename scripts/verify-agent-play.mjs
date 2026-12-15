/**
 * 独立验证 agent 试玩：`cocos_game` 工具与手机壳里的 agent 桥。
 *
 * ## 为什么要真浏览器、真构建产物
 *
 * agent 的输入要真的到达引擎、光标要真的画在正确的位置、截图要真的不是黑的——这些都不是
 * 从 HTML 字符串里能证明的。所以本脚本启动无头 Edge，把发布的那份手机壳嵌进一个同源的
 * 父页面（`window.parent !== window`，和在工作台 iframe 里一样），再走完整的链路：
 *
 *     ctx.tools.execute('cocos_game') → PreviewServer.agentRequest → SSE `agent`
 *         → 壳合成鼠标 / 键盘 → 游戏画布 → cc.systemEvent
 *     壳观测 → POST /__device/agent → 工具结果
 *
 * ## 断言的是什么
 *
 * 1. 登记：壳连上后 Host 知道它可见、游戏已就绪。
 * 2. 试玩：拖动脚本的每一步都到达画布与引擎，光标停在终点，场景摘要、日志、截图都带回来了。
 * 3. 锁定：试玩期间真人的鼠标、触摸、工具栏按钮都进不了游戏，提示闪一圈。
 * 4. 键盘：W/A/S/D 和真人一样推摇杆。
 * 5. 页面被切走：返回 `shell.hidden`；切回来就能继续。
 * 6. 用户在壳里按「停止」：在途的请求以 `agent.stopped` 结束，页面解锁，真人又能操作。
 * 7. 工具层拦下 malformed 步骤；没有壳时返回 `shell.absent`；`run` 等不到壳也如实回答。
 *
 * ## 运行
 *
 *     node scripts/verify-agent-play.mjs
 *
 * 可覆盖的输入：
 *
 *     COCOS_GAME_PROJECT    已有构建产物的项目（默认 MyCocos4Game）
 *     COCOS_DEVICE_BROWSER  浏览器可执行文件
 *     COCOS_DEVICE_BOOT_MS  引擎启动预算（默认 90000）
 *
 * 本脚本不构建：它只伺服已有的 `build/web-mobile`。
 *
 * @module dsh-cocos-workbench/scripts/verify-agent-play
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { ToolRuntime } from '@deepseek-ai/dsh-tools'

import * as plugin from '../lib/index.js'
import { GATEABLE_TOOLS } from '../lib/gating/names.js'
import { requirePreviewManager } from '../lib/preview/manager.js'
import { normaliseSteps } from '../lib/tools/game-tools.js'
import { findBrowser, killTree, launchBrowser } from './shared/browser.mjs'
import { Cdp } from './shared/cdp.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = resolve(HERE, '..')
const PROJECT = process.env.COCOS_GAME_PROJECT
  ?? join(PLUGIN_ROOT, '..', 'projects', 'MyCocos4Game')
const PLATFORM = process.env.COCOS_GAME_PLATFORM ?? 'web-mobile'
const BOOT_MS = Number(process.env.COCOS_DEVICE_BOOT_MS ?? 90_000)
const ARTIFACTS = join(PLUGIN_ROOT, '.qa-artifacts')

const checks = []
function check(label, ok, detail) {
  checks.push({ label, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail === undefined ? '' : ` — ${detail}`}`)
}

function textOf(result) {
  return result.content.map((block) => (block.type === 'text' ? block.text : `[${block.type}]`)).join('\n')
}

/** 像 agent 循环那样调一次工具。 */
async function runTool(ctx, args, timeoutMs = 60_000) {
  const result = await ctx.tools.execute({
    callId: `verify-agent-play-${Math.random().toString(36).slice(2)}`,
    name: 'cocos_game',
    arguments: args,
    signal: AbortSignal.timeout(timeoutMs),
  })
  return {
    result,
    text: textOf(result),
    isError: result.isError === true,
    value: JSON.parse(JSON.stringify(result.value ?? {})),
  }
}

function sleep(ms) {
  return new Promise(done => setTimeout(done, ms))
}

/** 轮询直到 `probe()` 为真；超时抛出最后一次的值。 */
async function waitFor(label, probe, ms = BOOT_MS) {
  const end = Date.now() + ms
  let last = null
  while (Date.now() < end) {
    last = await probe()
    if (last) return last
    await sleep(250)
  }
  throw new Error(`timed out waiting for ${label}; last=${JSON.stringify(last)}`)
}

function near(actual, expected, tolerance) {
  return typeof actual === 'number' && Math.abs(actual - expected) <= tolerance
}

// ------------------------------------------------------------------ the browser

// 浏览器查找、启动、进程树处理与 CDP 客户端用 scripts/shared 那一份：启动失败会杀掉进程树，掉线后命令会结束。
/** 在壳里求值并调用：壳是父页面里那个同源 iframe。`body` 是一个箭头函数，里面可用 `d`（壳 document）、`win`（壳 window）。 */
function inShell(body) {
  return `(() => {
    const frame = document.getElementById('cws')
    if (frame === null || frame.contentDocument === null || frame.contentDocument.readyState !== 'complete') return { error: 'shell not ready' }
    const d = frame.contentDocument
    const win = frame.contentWindow
    try { return (${body})() } catch (error) { return { error: String(error && error.message ? error.message : error) } }
  })()`
}

const ACTIVE_FRAME = `
  const active = d.querySelector('.cw-frame[data-active="true"]')
  const gw = active === null ? null : active.contentWindow
  const gd = active === null ? null : active.contentDocument
  const canvas = gd === null ? null : gd.getElementById('GameCanvas')
`

/** 在游戏画布与 cc.systemEvent 上挂测试侧监听（见 verify-live-device.mjs 的 WATCH_INPUT）。 */
const WATCH = inShell(`
  () => {
    ${ACTIVE_FRAME}
    const cc = gw.cc
    if (canvas === null || cc === undefined || cc.systemEvent === undefined) return false
    win.__cwMouse = []
    for (const type of ['mousedown', 'mousemove', 'mouseup', 'click', 'dblclick']) {
      canvas.addEventListener(type, event => {
        win.__cwMouse.push({ type, x: event.clientX, y: event.clientY, buttons: event.buttons })
      }, true)
    }
    win.__cwKeys = []
    for (const type of ['keydown', 'keyup']) {
      canvas.addEventListener(type, event => { win.__cwKeys.push(event.type + ':' + event.code) }, true)
    }
    win.__cwTouch = []
    for (const type of ['touch-start', 'touch-move', 'touch-end']) {
      cc.systemEvent.on(cc.SystemEventType[type.toUpperCase().replace(/-/g, '_')], (first, second) => {
        const event = second !== undefined && typeof second.getUILocation === 'function' ? second : first
        const point = event.getUILocation()
        win.__cwTouch.push({ type, x: Math.round(point.x * 10) / 10, y: Math.round(point.y * 10) / 10 })
      })
    }
    return true
  }`)

const READ_INPUT = inShell(`() => ({
  mouse: win.__cwMouse ?? null,
  keys: win.__cwKeys ?? null,
  touch: win.__cwTouch ?? null,
  canvas: (() => { ${ACTIVE_FRAME} return canvas === null ? null : { w: canvas.clientWidth, h: canvas.clientHeight } })(),
  visible: (() => { ${ACTIVE_FRAME} const v = gw.cc.view.getVisibleSize(); return { w: v.width, h: v.height } })(),
})`)

const CLEAR_INPUT = inShell(`() => { win.__cwMouse = []; win.__cwKeys = []; win.__cwTouch = []; return true }`)

/** 壳的可见状态：锁定层、光标位置、提示、屏幕内圈。 */
const READ_SHELL = inShell(`() => {
  const num = name => { const m = /translate\\(([-\\d.]+)px, ([-\\d.]+)px\\)/.exec(d.getElementById('cw-agent-cursor').style.transform); return m === null ? null : { x: Number(m[1]), y: Number(m[2]) } }
  return {
    layer: d.getElementById('cw-agent').getAttribute('data-on'),
    chip: d.getElementById('cw-agent-chip').getAttribute('data-on'),
    screen: d.getElementById('cw-screen').getAttribute('data-agent'),
    pulse: d.getElementById('cw-agent-chip').getAttribute('data-pulse'),
    orientation: d.getElementById('cw-screen').getAttribute('data-orientation'),
    cursor: num(),
    cursorDown: d.getElementById('cw-agent-cursor').getAttribute('data-down'),
    stage: (() => { const r = d.getElementById('cw-stage').getBoundingClientRect(); return { w: r.width, h: r.height } })(),
    // 试玩提示的几何：必须水平对齐手机壳、且紧贴其下方。
    chipBox: (() => { const r = d.getElementById('cw-agent-chip').getBoundingClientRect(); return { l: r.left, r: r.right, t: r.top, b: r.bottom, w: r.width, h: r.height } })(),
    phoneBox: (() => { const r = d.querySelector('.cw-phone').getBoundingClientRect(); return { l: r.left, r: r.right, t: r.top, b: r.bottom, w: r.width, h: r.height } })(),
    frameSrc: d.querySelector('.cw-frame[data-active="true"]').getAttribute('src'),
    hit: (() => { const r = d.getElementById('cw-stage').getBoundingClientRect(); const el = d.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return el === null ? 'null' : el.className })(),
  }
}`)

/** 画布归一化坐标 → 父页面视口坐标（CDP 的 Input 用的是它）。 */
function topPoint(fx, fy) {
  return inShell(`() => {
    const frameRect = document.getElementById('cws').getBoundingClientRect()
    const r = d.getElementById('cw-stage').getBoundingClientRect()
    return { x: frameRect.left + r.left + r.width * ${fx}, y: frameRect.top + r.top + r.height * ${fy} }
  }`)
}

async function clickAt(cdp, sessionId, point) {
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y }, sessionId)
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'left', buttons: 1, clickCount: 1 }, sessionId)
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', buttons: 0, clickCount: 1 }, sessionId)
}

/** 在游戏画布上派发一根真实手指的 TouchEvent（与 verify-live-device.mjs 同一种驱动方式）。 */
const SYNTHETIC_TOUCH = inShell(`() => {
  ${ACTIVE_FRAME}
  const r = canvas.getBoundingClientRect()
  const init = (x, y) => ({ identifier: 7, target: canvas, clientX: x, clientY: y, pageX: x, pageY: y })
  const fire = (type, touches) => canvas.dispatchEvent(new gw.TouchEvent(type, { bubbles: true, cancelable: true, touches, targetTouches: touches, changedTouches: touches }))
  fire('touchstart', [init(r.left + r.width * 0.8, r.top + r.height * 0.2)])
  fire('touchmove', [init(r.left + r.width * 0.7, r.top + r.height * 0.3)])
  fire('touchend', [])
  return true
}`)

// ============================================================ A. static layer
console.log('\n--- A. gate and step validation (no browser)\n')

  check('the gate covers sixteen tools and cocos_game is one of them',
    GATEABLE_TOOLS.length === 16 && GATEABLE_TOOLS.includes('cocos_game'),
  `${GATEABLE_TOOLS.length}: ${GATEABLE_TOOLS.join(',')}`)

function rejectsSteps(steps, needle) {
  try {
    normaliseSteps(steps)
    return `accepted ${JSON.stringify(steps)}`
  } catch (error) {
    return error instanceof Error && error.message.includes(needle) ? '' : `wrong reason: ${error.message}`
  }
}

check('a move without x/y is rejected before it reaches the shell', rejectsSteps([{ type: 'move', y: 0.5 }], 'x') === '')
check('an unknown step type is rejected', rejectsSteps([{ type: 'jump' }], 'type') === '')
check('a key without a code is rejected', rejectsSteps([{ type: 'key' }], 'code') === '')
check('a script longer than 20s is rejected', rejectsSteps([{ type: 'wait', ms: 15000 }, { type: 'wait', ms: 15000 }], 'limit') === '')
const cleaned = normaliseSteps([{ type: 'click', x: 0.5, y: 0.5, count: 2, code: 'junk', durationMs: 999999 }])
check('only the fields a step uses are forwarded, and durations are clamped',
  JSON.stringify(cleaned) === JSON.stringify([{ type: 'click', x: 0.5, y: 0.5, durationMs: 5000, count: 2 }]),
  JSON.stringify(cleaned))

// ============================================================ B. the plugin
console.log('\n--- B. the plugin, a real Cordis context\n')

const ctx = new Context()
await ctx.plugin(SystemPrompt)
await ctx.plugin(ToolRuntime)
const fiber = await ctx.plugin(plugin, { enabled: true, projectPath: PROJECT })

// 从这里往后（起预览、起浏览器、驱动页面）都在 try 里：任何一步抛了，finally 都要把 daemon、
// 预览服务和浏览器收走。以前 try 从「驱动页面」才开始，前面失败时什么都不释放。
let targetId = null
let sessionId = null
let scratch = null
let profileDir
let child
let cdp
let pid
/** cocos_game 存进真实项目 temp/playtest 的截图，跑完要删。 */
const playtestShots = []

try {

  check('cocos_game is registered', ctx.tools.get('cocos_game') !== undefined)
  check('cocos_game is visible to the model', ctx.tools.schemas().some(schema => schema.name === 'cocos_game'))
  check('cocos_game is exclusive (no isConcurrencySafe): two agents must never drive one shell',
    ctx.tools.get('cocos_game')?.isConcurrencySafe === undefined)
  const attachments = (() => { try { return ctx.get('attachments') } catch { return undefined } })()
  console.log(`  [host] attachments service: ${attachments === undefined || attachments === null ? 'absent (screenshots are saved, not attached)' : 'present'}`)

  const started = await runTool(ctx, { action: 'act', project: PROJECT })
  check('act before any preview is refused with preview.idle', started.value.ok === false && started.value.code === 'preview.idle', started.text.split('\n')[0])

  const preview = await ctx.tools.execute({
    callId: 'verify-agent-play-preview',
    name: 'cocos_preview',
    arguments: { action: 'start', project: PROJECT, platform: PLATFORM },
    signal: AbortSignal.timeout(30_000),
  })
  const previewValue = JSON.parse(JSON.stringify(preview.value ?? {}))
  check('the preview server is up', previewValue.ok === true && previewValue.status === 'listening', previewValue.text?.split('\n')[0])
  if (previewValue.ok !== true) {
    console.error(previewValue.text)
    process.exitCode = 1
    await fiber.dispose()
    process.exit(1)
  }

  const base = previewValue.url
  const server = requirePreviewManager().serverFor(PROJECT, PLATFORM)
  check('the manager hands out the server itself (serverFor)', server !== undefined && server.agentSession !== undefined)

  // --- HTTP surface of the report route ---------------------------------------

  const getAgent = await fetch(`${base}__device/agent`)
  check('GET /__device/agent is refused (POST only)', getAgent.status === 405, String(getAgent.status))
  const badBody = await fetch(`${base}__device/agent`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{not json' })
  check('a report that is not JSON is refused', badBody.status === 400, String(badBody.status))
  const foreignOrigin = await fetch(`${base}__device/agent`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'http://evil.example' },
    body: JSON.stringify({ type: 'abort', shellId: 'x' }),
  })
  check('a cross-site report is refused', foreignOrigin.status === 403, String(foreignOrigin.status))
  check('a refused report changed nothing', server.agentSession().active === false)
  const idleAbort = await (await fetch(`${base}__device/agent`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'abort', shellId: 'nobody' }) })).json()
  check('an abort with no session is accepted as a no-op', idleAbort.ok === true, JSON.stringify(idleAbort))

  // ============================================================ C. the browser
  console.log('\n--- C. a real shell in a real browser\n')

  const executable = findBrowser('COCOS_DEVICE_BROWSER')
  if (executable === null) {
    console.error('verify-agent-play: no Edge or Chrome found')
    process.exitCode = 1
    await fiber.dispose()
    process.exit(1)
  }
  console.log(`verify-agent-play: browser ${executable}`)

  profileDir = mkdtempSync(join(tmpdir(), 'cw-agent-profile-'))
  const launched = await launchBrowser(executable, profileDir, { windowSize: '1100,800' })
  child = launched.child
  cdp = await Cdp.attach(launched.wsUrl)
  pid = child.pid
  const created = await cdp.send('Target.createTarget', { url: 'about:blank' })
  targetId = created.targetId
  sessionId = (await cdp.send('Target.attachToTarget', { targetId, flatten: true })).sessionId
  await cdp.send('Runtime.enable', {}, sessionId)
  await cdp.send('Page.enable', {}, sessionId)
  // 父页面取同源的一份 JSON 响应：壳嵌在里面才是「工作台里的壳」（window.parent !== window），
  // 同源又让测试能直接读 iframe 里的文档，不必跨进程会话。
  await cdp.send('Page.navigate', { url: `${base}__device/state` }, sessionId)
  await waitFor('the host page', () => cdp.evaluate(sessionId, `document.readyState === 'complete' && document.body !== null`), 20_000)
  await cdp.evaluate(sessionId, `(() => {
    document.body.innerHTML = ''
    document.body.style.margin = '0'
    const frame = document.createElement('iframe')
    frame.id = 'cws'
    frame.src = ${JSON.stringify(`${base}__device/`)}
    frame.style.cssText = 'display:block;border:0;width:1000px;height:620px'
    document.body.appendChild(frame)
    return true
  })()`)

  // ---------------------------------------------------------------- 1. registration

  const shell = await waitFor('the workbench shell to report in', () => {
    const info = server.workbenchShell()
    return info !== undefined && info.gameReady && info.visible ? info : null
  })
  check('1a. the shell registers as a workbench shell (embedded in a parent)', shell.role === 'workbench', JSON.stringify(shell))
  check('1b. the shell reports the game ready and the scene name', shell.gameReady === true && shell.sceneName === 'Main', `${shell.gameReady} ${shell.sceneName}`)
  check('1c. the shell reports itself visible', shell.visible === true)
  const session0 = server.agentSession()
  check('1d. no session is active before the agent acts', session0.active === false && session0.wantsShell === false, JSON.stringify(session0))
  const idle0 = await cdp.evaluate(sessionId, READ_SHELL)
  check('1e. the agent layer is hidden and nothing is painted over the game',
    idle0.layer === 'false' && idle0.chip === 'false' && idle0.screen === null && idle0.hit.includes('cw-frame'),
    JSON.stringify(idle0))

  const watching = await cdp.evaluate(sessionId, WATCH)
  check('1f. the game canvas and cc.systemEvent are being watched', watching === true, String(watching))
  // 游戏自己打的两行日志：一行走 console，一行走 cc.log（后者不经过 console.log）。
  await cdp.evaluate(sessionId, inShell(`() => { ${ACTIVE_FRAME} gw.console.log('agent-play console probe', 42); if (typeof gw.cc.log === 'function') gw.cc.log('agent-play cc probe'); return true }`))
  const geometry = await cdp.evaluate(sessionId, READ_INPUT)
  if (geometry === null || geometry.canvas === undefined || geometry.visible === undefined) {
    throw new Error(`READ_INPUT failed: ${JSON.stringify(geometry)}`)
  }
  const { w: cw, h: ch } = geometry.canvas
  const { w: vw, h: vh } = geometry.visible

  // ---------------------------------------------------------------- 2. a drag script

  const drag = await runTool(ctx, {
    action: 'act',
    project: PROJECT,
    steps: [
      { type: 'move', x: 0.25, y: 0.75, durationMs: 200 },
      { type: 'down' },
      { type: 'drag', x: 0.5, y: 0.5, durationMs: 250 },
      { type: 'up' },
    ],
    observe: { scene: true, logs: true, screenshot: true },
  })
  check('2a. the drag script succeeds', drag.isError === false && drag.value.ok === true && drag.value.status === 'ready', drag.text.split('\n')[0])
  check('2b. every step was applied', drag.value.applied === 4, String(drag.value.applied))
  check('2c. the shell report names the scene and the frame size',
    drag.value.shell?.sceneName === 'Main' && drag.value.shell?.gameReady === true && drag.value.shell?.canvasWidth === cw,
    JSON.stringify(drag.value.shell))
  // 壳的两个来源（注册表 vs 指令回答）运行时数值必须一致：以前注册表里根本没有这些字段，
  // run 等壳拿到的壳是空的（fps / 画布尺寸全 0），模型据此以为游戏没在渲染，转头绕开插件。
  // 只比运行时那几项：owner / role / lastSeen / since / headless 是服务端自己的簿记字段，
  // 不会出现在给模型的回答里，也不该出现。
  const RUNTIME_FIELDS = ['fps', 'buildStamp', 'canvasWidth', 'canvasHeight', 'visibleWidth', 'visibleHeight', 'fill', 'orientation', 'metrics', 'paused', 'timeScale']
  const registryShell = server.workbenchShell()
  const fromAnswer = drag.value.shell
  // metrics 是对象，注册表与回答各建一个实例，引用永远不等，必须按值比。
  const sameValue = (left, right) => (left !== null && typeof left === 'object')
    ? JSON.stringify(left) === JSON.stringify(right)
    : left === right
  const drifted = RUNTIME_FIELDS.filter((key) => !sameValue(registryShell?.[key], fromAnswer?.[key]))
  check('2c+ the registry shell and the answered shell agree on the runtime numbers',
    registryShell !== undefined && fromAnswer !== undefined && drifted.length === 0,
    drifted.length === 0
      ? RUNTIME_FIELDS.map((key) => `${key}=${JSON.stringify(fromAnswer[key]) ?? String(fromAnswer[key])}`).join(' ')
      : drifted.map((key) => `${key}: registry=${JSON.stringify(registryShell?.[key])} answer=${JSON.stringify(fromAnswer?.[key])}`).join('; '))
  check('2d. the session is active after the first act', server.agentSession().active === true && server.agentSession().step === 1, JSON.stringify(server.agentSession()))

  const afterDrag = await cdp.evaluate(sessionId, READ_INPUT)
  const mouse = afterDrag.mouse ?? []
  const first = mouse.find(entry => entry.type === 'mousedown')
  const lastMove = mouse.filter(entry => entry.type === 'mousemove').at(-1)
  const up = mouse.filter(entry => entry.type === 'mouseup').at(-1)
  check('2e. the press lands where the agent pressed (canvas client px)',
    first !== undefined && near(first.x, 0.25 * cw, 1.5) && near(first.y, 0.75 * ch, 1.5), JSON.stringify(first))
  check('2f. the drag ends where the agent released',
    lastMove !== undefined && near(lastMove.x, 0.5 * cw, 1.5) && near(lastMove.y, 0.5 * ch, 1.5)
      && up !== undefined && near(up.x, 0.5 * cw, 1.5) && near(up.y, 0.5 * ch, 1.5),
    `lastMove=${JSON.stringify(lastMove)} up=${JSON.stringify(up)}`)
  check('2g. the drag produced intermediate mousemoves with the button held',
    mouse.filter(entry => entry.type === 'mousemove' && entry.buttons === 1).length >= 3, `${mouse.length} mouse events`)
  const touch = afterDrag.touch ?? []
  const start = touch.find(entry => entry.type === 'touch-start')
  const end = touch.filter(entry => entry.type === 'touch-end').at(-1)
  check('2h. the engine turned the drag into a touch from (0.25,0.25) to (0.5,0.5) in UI space',
    start !== undefined && near(start.x, 0.25 * vw, 4) && near(start.y, 0.25 * vh, 4)
      && end !== undefined && near(end.x, 0.5 * vw, 4) && near(end.y, 0.5 * vh, 4),
    `start=${JSON.stringify(start)} end=${JSON.stringify(end)} visible=${vw}x${vh}`)

  const shown = await cdp.evaluate(sessionId, READ_SHELL)
  const stageW = shown.stage.w
  const stageH = shown.stage.h
  check('2i. the agent cursor sits on the release point, button up',
    shown.layer === 'true' && shown.cursor !== null
      && near(shown.cursor.x + 2, 0.5 * stageW, 0.8) && near(shown.cursor.y + 1.5, 0.5 * stageH, 0.8)
      && shown.cursorDown === 'false',
    JSON.stringify(shown.cursor))
  check('2j. the session is visible: chip on, screen ring on, the game still receives hits',
    shown.chip === 'true' && shown.screen === 'on' && shown.hit.includes('cw-frame'),
    `chip=${shown.chip} screen=${shown.screen} hit=${shown.hit}`)
  // 试玩提示只有一处，且必须水平对齐手机壳、紧贴其正下方。
  const chipMid = (shown.chipBox.l + shown.chipBox.r) / 2
  const phoneMid = (shown.phoneBox.l + shown.phoneBox.r) / 2
  check('2j-1. the single playtest notice is horizontally centred on the phone shell',
    Math.abs(chipMid - phoneMid) <= 1, `chip mid ${chipMid.toFixed(1)} vs phone mid ${phoneMid.toFixed(1)}`)
  check('2j-2. the notice sits right below the phone shell, not floating over the screen',
    shown.chipBox.t >= shown.phoneBox.b - 0.5 && shown.chipBox.t - shown.phoneBox.b <= 12,
    `chip top ${shown.chipBox.t.toFixed(1)} vs phone bottom ${shown.phoneBox.b.toFixed(1)}`)
  // 存一张 chip 显示状态的截图，供人工核对视觉效果。
  if (typeof sessionId === 'string') {
    try {
      mkdirSync(ARTIFACTS, { recursive: true })
      const shot = await cdp.send('Page.captureScreenshot', { format: 'png' }, sessionId)
      writeFileSync(join(ARTIFACTS, 'agent-chip-below-phone.png'), Buffer.from(shot.data, 'base64'))
      console.log(`screenshot: ${join(ARTIFACTS, 'agent-chip-below-phone.png')}`)
    } catch (error) {
      check('screenshot of the playtest notice', false, String(error))
    }
  }

  const hud = (drag.value.scene ?? []).find(entry => entry.path === '/Main/Canvas/Hud')
  check('2k. the scene summary carries the HUD label text (score / lives live here)',
    hud !== undefined && typeof hud['cc.Label']?.string === 'string' && hud['cc.Label'].string.includes('分数'), JSON.stringify(hud))
  const rects = (drag.value.scene ?? []).filter(entry => Array.isArray(entry.rect))
  check('2l. node rects are in 0-1 of the canvas', rects.length > 0 && rects.every(entry => entry.rect.every(v => v >= -0.01 && v <= 1.01)), `${rects.length} rects, first ${JSON.stringify(rects[0]?.rect)}`)
  check('2m. the scene names the game component', (drag.value.scene ?? []).some(entry => entry.path === '/Main/Canvas' && entry.components.includes('GameRoot')))
  check('2n. the game console output since the last call comes back (console.log and cc.log)',
    drag.value.logs !== undefined
      && drag.value.logs.lines.some(line => line.includes('agent-play console probe 42'))
      && drag.value.logs.lines.some(line => line.includes('agent-play cc probe')),
    JSON.stringify(drag.value.logs).slice(0, 300))
  check('2o. the rendered text summarises the step', drag.text.includes('applied 4 step') && drag.text.includes('scene Main'), drag.text.split('\n')[0])

  const shot = drag.value.screenshot
  if (typeof shot?.path === 'string') playtestShots.push(shot.path)
  check('2p. a screenshot was taken and saved under <project>/temp/playtest',
    shot !== undefined && typeof shot.path === 'string' && shot.path.includes(join('temp', 'playtest')) && existsSync(shot.path),
    JSON.stringify(shot))
  if (shot !== undefined && existsSync(shot.path)) {
    const bytes = readFileSync(shot.path)
    check('2q. the saved screenshot is a real JPEG, not a black frame',
      bytes.length > 4_000 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff && shot.width > 0 && shot.height > 0,
      `${bytes.length} bytes ${shot.width}x${shot.height}`)
  }
  check('2r. the image block is attached only when the host has an attachment service',
    attachments === undefined || attachments === null ? shot?.attached === false : shot?.attached === true,
    `attached=${shot?.attached}`)
  check('2s. the result content is text plus at most one image',
    drag.result.content[0]?.type === 'text' && drag.result.content.every(block => block.type === 'text' || block.type === 'image'),
    drag.result.content.map(block => block.type).join(','))

  // ---------------------------------------------------------------- 3. human input is locked

  await cdp.evaluate(sessionId, CLEAR_INPUT)
  const centre = await cdp.evaluate(sessionId, topPoint(0.5, 0.5))
  await clickAt(cdp, sessionId, centre)
  await sleep(300)
  const lockedMouse = await cdp.evaluate(sessionId, READ_INPUT)
  const lockShown = await cdp.evaluate(sessionId, READ_SHELL)
  check('3a. a real mouse click never reaches the game while the agent plays',
    (lockedMouse.mouse ?? []).length === 0 && (lockedMouse.touch ?? []).length === 0,
    `${(lockedMouse.mouse ?? []).length} mouse, ${(lockedMouse.touch ?? []).length} touch`)
  check('3b. the click flashes the single playtest notice instead of showing a separate bubble',
    lockShown.pulse === 'true' && lockShown.chip === 'true', `${lockShown.pulse} ${lockShown.chip}`)
  check('3c. the cursor did not move with the human click', near(lockShown.cursor.x + 2, 0.5 * stageW, 0.8), JSON.stringify(lockShown.cursor))

  await cdp.evaluate(sessionId, CLEAR_INPUT)
  await cdp.evaluate(sessionId, SYNTHETIC_TOUCH)
  await sleep(200)
  const lockedTouch = await cdp.evaluate(sessionId, READ_INPUT)
  check('3d. a real finger is not translated into mouse events while the agent plays',
    (lockedTouch.mouse ?? []).length === 0, JSON.stringify(lockedTouch.mouse))

  const srcBefore = (await cdp.evaluate(sessionId, READ_SHELL)).frameSrc
  await cdp.evaluate(sessionId, inShell(`() => { d.getElementById('cw-refresh').click(); return true }`))
  await cdp.evaluate(sessionId, inShell(`() => { d.getElementById('cw-portrait').click(); return true }`))
  await sleep(600)
  const afterToolbar = await cdp.evaluate(sessionId, READ_SHELL)
  check('3e. the toolbar (refresh, orientation) is locked too',
    afterToolbar.frameSrc === srcBefore && afterToolbar.orientation === 'landscape' && afterToolbar.chip === 'true',
    `src ${srcBefore} -> ${afterToolbar.frameSrc}, orientation ${afterToolbar.orientation}`)

  // ---------------------------------------------------------------- 4. keyboard drives the stick

  await cdp.evaluate(sessionId, CLEAR_INPUT)
  const keyAct = await runTool(ctx, {
    action: 'act',
    project: PROJECT,
    steps: [{ type: 'key', code: 'KeyW', holdMs: 150 }, { type: 'key', code: 'Space', holdMs: 40 }],
    observe: { scene: false, logs: false },
  })
  check('4a. the key script succeeds', keyAct.value.ok === true && keyAct.value.applied === 2, keyAct.text.split('\n')[0])
  check('4a+ the frame counter is live (fps measured on director_after_draw)', typeof keyAct.value.shell?.fps === 'number' && keyAct.value.shell.fps > 0, String(keyAct.value.shell?.fps))
  const keyInput = await cdp.evaluate(sessionId, READ_INPUT)
  const stickDown = (keyInput.mouse ?? []).find(entry => entry.type === 'mousedown')
  const stickUp = (keyInput.mouse ?? []).find(entry => entry.type === 'mouseup')
  check('4b. W drives the virtual stick exactly as when a person presses it (anchor 17%,78%)',
    stickDown !== undefined && near(stickDown.x, 0.17 * cw, 1.5) && near(stickDown.y, 0.78 * ch, 1.5) && stickUp !== undefined,
    `down=${JSON.stringify(stickDown)} up=${JSON.stringify(stickUp)}`)
  check('4c. both keys reach the game canvas as KeyboardEvents',
    ['keydown:KeyW', 'keyup:KeyW', 'keydown:Space', 'keyup:Space'].every(code => (keyInput.keys ?? []).includes(code)),
    (keyInput.keys ?? []).join(' '))
  check('4d. scene and logs are omitted when not requested', keyAct.value.scene === undefined && keyAct.value.logs === undefined)

  // ---------------------------------------------------------------- 5. hidden tab

  const other = await cdp.send('Target.createTarget', { url: 'about:blank' })
  await cdp.send('Target.activateTarget', { targetId: other.targetId })
  const hidden = await waitFor('the shell to report hidden', async () => {
    const info = server.workbenchShell()
    return info !== undefined && info.visible === false ? info : null
  }, 15_000).catch(error => error.message)
  const hiddenAct = await runTool(ctx, { action: 'act', project: PROJECT, steps: [{ type: 'wait', ms: 50 }] })
  check('5a. a hidden workbench answers shell.hidden instead of pretending', hiddenAct.value.ok === false && hiddenAct.value.code === 'shell.hidden',
    `${typeof hidden === 'string' ? hidden : JSON.stringify(hidden)} | ${hiddenAct.text.split('\n')[0]}`)
  check('5b. the hidden answer tells the model what to do', typeof hiddenAct.value.hint === 'string' && hiddenAct.value.hint.includes('workbench'), hiddenAct.value.hint)
  await cdp.send('Target.closeTarget', { targetId: other.targetId })
  await waitFor('the shell to be visible again', () => {
    const info = server.workbenchShell()
    return info !== undefined && info.visible === true ? info : null
  }, 15_000)
  const backAct = await runTool(ctx, { action: 'act', project: PROJECT })
  check('5c. back in front, the same call works again', backAct.value.ok === true && backAct.value.applied === 0, backAct.text.split('\n')[0])

  // ---------------------------------------------------------------- 6. the user presses stop

  const inflight = runTool(ctx, { action: 'act', project: PROJECT, steps: [{ type: 'wait', ms: 3000 }] })
  await sleep(400)
  const duringFlight = server.agentSession()
  check('6a. a request is in flight and the session is active', duringFlight.active === true, JSON.stringify(duringFlight))
  await cdp.evaluate(sessionId, inShell(`() => { d.getElementById('cw-agent-stop').click(); return true }`))
  const stopped = await inflight
  const afterStop = server.agentSession()
  check('6b. the in-flight request ends with agent.stopped', stopped.value.ok === false && stopped.value.code === 'agent.stopped', stopped.text.split('\n')[0])
  check('6c. the session ended because the user stopped it', afterStop.active === false && afterStop.lastReason === 'user', JSON.stringify(afterStop))
  const unlocked = await cdp.evaluate(sessionId, READ_SHELL)
  check('6d. the shell unlocked: layer and chip off, ring off', unlocked.layer === 'false' && unlocked.chip === 'false' && unlocked.screen === 'off', JSON.stringify(unlocked))

  await cdp.evaluate(sessionId, CLEAR_INPUT)
  await clickAt(cdp, sessionId, centre)
  await sleep(300)
  const humanInput = await cdp.evaluate(sessionId, READ_INPUT)
  check('6e. after the stop a human click reaches the game again', (humanInput.mouse ?? []).some(entry => entry.type === 'mousedown'), JSON.stringify(humanInput.mouse?.slice(0, 2)))

  // ---------------------------------------------------------------- 7. tool-level guards

  const stepsBefore = server.agentSession().step
  const bad = await runTool(ctx, { action: 'act', project: PROJECT, steps: [{ type: 'move' }] })
  check('7a. a malformed step is refused with steps.invalid', bad.value.ok === false && bad.value.code === 'steps.invalid', bad.text.split('\n')[0])
  check('7b. a refused step never started a session', server.agentSession().step === stepsBefore && server.agentSession().active === false, JSON.stringify(server.agentSession()))

  const stopView = await runTool(ctx, { action: 'stop', project: PROJECT })
  check('7c. stop with no session answers honestly', stopView.value.ok === true && stopView.value.status === 'stopped', stopView.text)

  // 取消要如实报告：调用方已经放弃这次调用，回一句「工作台没开」会让模型去修一个
  // 不存在的问题。这里用一个已经 abort 的 signal，走的是同一条取消分支。
  const cancelled = new AbortController()
  cancelled.abort()
  let cancelledCode = 'none'
  try {
    await server.agentRequest(
      { steps: [{ type: 'wait', ms: 50 }], observe: { scene: false, logs: false, screenshot: false }, space: 'normalized', settleMs: 60 },
      { timeoutMs: 5_000, signal: cancelled.signal, background: false },
    )
  } catch (error) {
    cancelledCode = error?.code ?? String(error)
  }
  check('7c-1. a cancelled call answers ABORTED, not a missing shell', cancelledCode === 'ABORTED', cancelledCode)
  check('7c-2. a cancelled call never started a session', server.agentSession().active === false, JSON.stringify(server.agentSession()))


  // ------------------------------------- 7d. two sessions, one preview server

  // 串台的正控：同一个项目、同一个平台的两个会话共用一个预览服务器。以前指令是
  // 广播给所有壳的，先报到的那个壳抢到，于是 A 会话的试玩在 B 会话的面板里跑起来。
  // 这里开两个带不同 sid 的壳，指令只发其中一个，另一个必须一无所知。
  const SID_A = 'verify-session-a'
  const SID_B = 'verify-session-b'
  await cdp.evaluate(sessionId, `(() => {
    document.body.innerHTML = ''
    for (const [id, sid] of [['cws-a', ${JSON.stringify(SID_A)}], ['cws-b', ${JSON.stringify(SID_B)}]]) {
      const frame = document.createElement('iframe')
      frame.id = id
      frame.src = ${JSON.stringify(`${base}__device/`)} + '?sid=' + encodeURIComponent(sid)
      frame.style.cssText = 'display:block;border:0;width:1000px;height:620px'
      document.body.appendChild(frame)
    }
    return true
  })()`)
  const bothShells = await waitFor('both session shells to report in', () => {
    const shells = server.agentShells()
    const a = shells.find(shell => shell.owner === SID_A)
    const b = shells.find(shell => shell.owner === SID_B)
    return a !== undefined && b !== undefined && a.gameReady && b.gameReady ? { a, b } : null
  }, 90_000)
  check(
    '7d-1. each shell reports the session it belongs to',
    bothShells.a.owner === SID_A && bothShells.b.owner === SID_B,
    `${bothShells.a.owner} / ${bothShells.b.owner}`,
  )
  check(
    '7d-2. workbenchShell(owner) picks that session and never the other',
    server.workbenchShell(SID_A)?.id === bothShells.a.id && server.workbenchShell(SID_B)?.id === bothShells.b.id,
    `${server.workbenchShell(SID_A)?.id} / ${server.workbenchShell(SID_B)?.id}`,
  )

  const readShellOf = async id => cdp.evaluate(sessionId, `(() => {
    const frame = document.getElementById(${JSON.stringify(id)})
    if (frame === null || frame.contentDocument === null || frame.contentDocument.readyState !== 'complete') return { error: 'shell not ready' }
    const d = frame.contentDocument
    return {
      layer: d.getElementById('cw-agent').getAttribute('data-on'),
      chip: d.getElementById('cw-agent-chip').getAttribute('data-on'),
      screen: d.getElementById('cw-screen').getAttribute('data-agent'),
      orientation: d.getElementById('cw-screen').getAttribute('data-orientation'),
    }
  })()`)

  const isolated = server.agentRequest(
    { steps: [{ type: 'wait', ms: 200 }], observe: { scene: false, logs: false, screenshot: false }, space: 'normalized', settleMs: 60 },
    { timeoutMs: 20_000, owner: SID_A, background: false },
  )
  await sleep(400)
  const duringA = { a: await readShellOf('cws-a'), b: await readShellOf('cws-b') }
  const resultA = await isolated
  check(
    '7d-3. the command reaches the session that asked and nobody else',
    resultA.ok === true && resultA.shell.id === bothShells.a.id,
    `answered by ${resultA.shell?.id ?? '(none)'}`,
  )
  check(
    '7d-4. the other session never locked: its layer, chip and ring stayed off',
    duringA.b.layer === 'false' && duringA.b.chip === 'false' && duringA.b.screen !== 'on',
    JSON.stringify(duringA.b),
  )
  check(
    '7d-5. the session that asked was locked while it played',
    duringA.a.layer === 'true' && duringA.a.chip === 'true' && duringA.a.screen === 'on',
    JSON.stringify(duringA.a),
  )
  const sessionA = server.agentSession(SID_A)
  const sessionB = server.agentSession(SID_B)
  check(
    '7d-6. /state reports the playtest to its owner only',
    sessionA.active === true && sessionB.active === false && sessionB.wantsShell === false,
    `${JSON.stringify(sessionA)} vs ${JSON.stringify(sessionB)}`,
  )
  const unownedView = server.agentSession()
  check('7d-7. a caller with no session still sees the global session', unownedView.active === true, JSON.stringify(unownedView))

  // 串台隔离不能只隔离「下发」，还要隔离「收尾」：以前 bye / abort 不认 owner，
  // B 关掉面板或点壳里的停止，正在试玩的 A 会连在途请求一起被打掉。
  const postAgent = body => fetch(`${base}__device/agent`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }).then(response => response.json())

  await postAgent({ type: 'abort', shellId: bothShells.b.id, owner: SID_B })
  const afterBAbort = server.agentSession(SID_A)
  check(
    '7d-8. another session pressing stop leaves this playtest alone',
    afterBAbort.active === true,
    JSON.stringify(afterBAbort),
  )

  await postAgent({ type: 'bye', shellId: bothShells.b.id, owner: SID_B })
  const afterBBye = server.agentSession(SID_A)
  check(
    '7d-9. another session closing its shell leaves this playtest alone',
    afterBBye.active === true,
    JSON.stringify(afterBBye),
  )

  // 正控：上面两条不是把判据整个关掉了——自己的壳断开仍然要结束会话。
  await postAgent({ type: 'bye', shellId: bothShells.a.id, owner: SID_A })
  const afterABye = server.agentSession(SID_A)
  check(
    '7d-10. the owner closing its own shell does end the playtest',
    afterABye.active === false && afterABye.lastReason === 'shell',
    JSON.stringify(afterABye),
  )

  // 并发：等壳的那一段是异步的，占位检查必须与占位在同一个同步片段里完成，
  // 否则两路并发会双双通过检查、双双下发，抢引擎里同一个 0 号触点。
  {
    const observeOnly = { type: 'observe', observe: { scene: false, logs: false, screenshot: false } }
    const [first, second] = await Promise.all([
      server.agentRequest(observeOnly, { timeoutMs: 5000 }).then(() => 'ok').catch(error => error?.code ?? 'threw'),
      server.agentRequest(observeOnly, { timeoutMs: 5000 }).then(() => 'ok').catch(error => error?.code ?? 'threw'),
    ])
    check(
      '7d-11. two concurrent requests do not both get through',
      second === 'agent.busy' && first !== 'agent.busy',
      `${first} / ${second}`,
    )
  }

  // 等壳期的归属：`cocos_game run` 的等待期要能让发起的那一屏切到预览，但不能
  // 把别的会话的面板也带走。以前这里只认 #agentOwner，run 期间它还是 null，
  // 于是谁都收不到 wantsShell——那是把串台修好之后引入的回归。
  {
    server.setAgentWantsShell(true, SID_A)
    const waitingA = server.agentSession(SID_A)
    const waitingB = server.agentSession(SID_B)
    const globalWaiting = server.agentSession()
    server.setAgentWantsShell(false)
    const clearedA = server.agentSession(SID_A)
    check(
      '7d-12. the wait for a shell reaches only the session that asked',
      waitingA.wantsShell === true && waitingB.wantsShell === false
        && globalWaiting.wantsShell === true && clearedA.wantsShell === false,
      `${JSON.stringify(waitingA)} / ${JSON.stringify(waitingB)} / ${JSON.stringify(globalWaiting)} / ${JSON.stringify(clearedA)}`,
    )
  }

  // 方向：壳自己报当前方向，指令里带上 orientation 就直接切过去。
  // 以前没有这条通路，agent 想验横屏只能靠游戏自己留的调试键（引用会话里按 L 键）。
  {
    // 这里只能读 cws-a：上面把 document.body 清空重建成两个会话壳，READ_SHELL 认的
    // #cws 已经不在了，它会在父页面里找不到 iframe 而返回 undefined。
    // 7d-10 用 bye 把 cws-a 摘出了注册表，得等它下一次心跳把自己报回来；不等的话
    // 下面的请求会去找后台壳顶替，那验的就不是面板这一屏了。
    await waitFor('cws-a to report in again after its bye', () => (
      server.workbenchShell(SID_A) === undefined ? null : true
    ), 30_000)
    const before = await readShellOf('cws-a')
    const flipped = await server.agentRequest(
      {
        steps: [{ type: 'wait', ms: 120 }],
        observe: { scene: false, logs: false, screenshot: false },
        space: 'normalized',
        settleMs: 60,
        orientation: 'portrait',
      },
      { timeoutMs: 20_000, owner: SID_A, background: false },
    )
    const after = await readShellOf('cws-a')
    check(
      '7d-13. the shell reports the orientation it is showing',
      before.orientation === 'landscape' && after.orientation === 'portrait',
      `${before.orientation} -> ${after.orientation}`,
    )
    check(
      '7d-14. the answer carries the orientation the shell ended up in',
      flipped.ok === true && flipped.shell.orientation === 'portrait',
      `${JSON.stringify(flipped.shell ?? null)}`,
    )
    // 切回去，别把后面的断言（按横屏布局写的）带偏。
    await server.agentRequest(
      {
        steps: [{ type: 'wait', ms: 120 }],
        observe: { scene: false, logs: false, screenshot: false },
        space: 'normalized',
        settleMs: 60,
        orientation: 'landscape',
      },
      { timeoutMs: 20_000, owner: SID_A, background: false },
    )
    const restored = await readShellOf('cws-a')
    check('7d-15. the shell can be switched back', restored.orientation === 'landscape', restored.orientation)
  }

  // 暂停与时间缩放：agent 要能定格一帧看状态、慢放观察动画。
  // 以前没有这条通路，遇到「一闪而过看不清」只能反复截图碰运气。
  {
    // 状态位从注册表读：readShellOf 读的是 iframe 里的 DOM，没有 paused / timeScale。
    const before = server.workbenchShell(SID_A)
    const pausedAnswer = await server.agentRequest(
      {
        steps: [{ type: 'wait', ms: 80 }],
        observe: { scene: false, logs: false, screenshot: false },
        space: 'normalized',
        settleMs: 60,
        paused: true,
      },
      { timeoutMs: 20_000, owner: SID_A, background: false },
    )
    check(
      '7d-22. the shell reports that the game logic is paused',
      before?.paused === false && pausedAnswer.shell?.paused === true,
      `${before?.paused} -> ${pausedAnswer.shell?.paused}`,
    )
    // 暂停是状态不是一次性动作：不带 paused 的下一轮必须还是停着，
    // 否则「定格看一眼」这件事根本不成立——一调就恢复，画面照样跑掉。
    const stillPaused = await server.agentRequest(
      {
        steps: [{ type: 'wait', ms: 60 }],
        observe: { scene: false, logs: false, screenshot: false },
        space: 'normalized',
        settleMs: 40,
      },
      { timeoutMs: 20_000, owner: SID_A, background: false },
    )
    check(
      '7d-23. pausing is a state: the next call is still paused without asking',
      stillPaused.shell?.paused === true,
      String(stillPaused.shell?.paused),
    )
    const resumed = await server.agentRequest(
      {
        steps: [{ type: 'wait', ms: 60 }],
        observe: { scene: false, logs: false, screenshot: false },
        space: 'normalized',
        settleMs: 40,
        paused: false,
      },
      { timeoutMs: 20_000, owner: SID_A, background: false },
    )
    check('7d-24. paused: false resumes the game', resumed.shell?.paused === false, String(resumed.shell?.paused))

    // 时间缩放：壳侧夹到 0.05–4，越界值要落到边界上而不是原样透传。
    const slowed = await server.agentRequest(
      {
        steps: [{ type: 'wait', ms: 60 }],
        observe: { scene: false, logs: false, screenshot: false },
        space: 'normalized',
        settleMs: 40,
        timeScale: 0.25,
      },
      { timeoutMs: 20_000, owner: SID_A, background: false },
    )
    check('7d-25. the shell reports the time scale it is running at', slowed.shell?.timeScale === 0.25, String(slowed.shell?.timeScale))
    const clampedHigh = await server.agentRequest(
      {
        steps: [{ type: 'wait', ms: 60 }],
        observe: { scene: false, logs: false, screenshot: false },
        space: 'normalized',
        settleMs: 40,
        timeScale: 99,
      },
      { timeoutMs: 20_000, owner: SID_A, background: false },
    )
    check(
      '7d-26. an absurd time scale is clamped to the shell limit, not passed through',
      clampedHigh.shell?.timeScale === 4,
      String(clampedHigh.shell?.timeScale),
    )
    // 复位：后面还有断言按原速写。
    await server.agentRequest(
      {
        steps: [{ type: 'wait', ms: 60 }],
        observe: { scene: false, logs: false, screenshot: false },
        space: 'normalized',
        settleMs: 40,
        timeScale: 1,
      },
      { timeoutMs: 20_000, owner: SID_A, background: false },
    )
  }

  // ------------------------------------- 7d-16..18. one session, two shells

  // 一个会话可能同时有两个壳在线（面板 iframe + 后台壳）。指令只该落到被选中的那个：
  // 发给两个的话，同一条步骤会在两边各跑一遍，抢引擎里同一个 0 号触点，回答也分不清是谁的。
  await cdp.evaluate(sessionId, `(() => {
    const frame = document.createElement('iframe')
    frame.id = 'cws-a2'
    frame.src = ${JSON.stringify(`${base}__device/`)} + '?sid=' + encodeURIComponent(${JSON.stringify(SID_A)})
    frame.style.cssText = 'display:block;border:0;width:1000px;height:620px'
    document.body.appendChild(frame)
    return true
  })()`)
  await waitFor('both shells of one session to report in', () => {
    const shells = server.agentShells().filter(shell => shell.owner === SID_A && shell.role === 'workbench')
    return shells.length >= 2 && shells.every(shell => shell.gameReady) ? true : null
  }, 60_000)
  {
    // 先结束上一段留下的会话，否则它的锁定态会混进这一段的读数。
    server.endAgentSession('stop', SID_A)
    await sleep(400)
    const twin = await server.agentRequest(
      { steps: [{ type: 'wait', ms: 200 }], observe: { scene: false, logs: false, screenshot: false }, space: 'normalized', settleMs: 60 },
      { timeoutMs: 20_000, owner: SID_A, background: false },
    )
    await sleep(300)
    const duringTwin = { a: await readShellOf('cws-a'), a2: await readShellOf('cws-a2') }
    // 不断言是哪一个：两个壳都可见时选哪个由心跳顺序决定，不是契约。
    const locked = [duringTwin.a, duringTwin.a2].filter(shell => shell.screen === 'on')
    check(
      '7d-16. only one shell of a session takes the command',
      twin.ok === true && locked.length === 1,
      `${JSON.stringify(duringTwin)} locked=${locked.length}`,
    )

    // A 正玩着，B 来收：收不掉。以前这里不带归属，B 一句话就把 A 的会话连在途请求一起打掉。
    const beforeStop = server.agentSession(SID_A)
    const stoppedByB = server.endAgentSession('stop', SID_B)
    const afterStop = server.agentSession(SID_A)
    check(
      '7d-17. another session cannot stop this playtest',
      stoppedByB === false && beforeStop.active === true && afterStop.active === true,
      `byB=${stoppedByB} before=${beforeStop.active} after=${afterStop.active}`,
    )

    // 自己来收：收得掉。正控，防止上一条是靠「谁都收不掉」通过的。
    const stoppedByA = server.endAgentSession('stop', SID_A)
    const finalA = server.agentSession(SID_A)
    check(
      '7d-18. the owner can stop its own playtest',
      stoppedByA === true && finalA.active === false,
      `byA=${stoppedByA} active=${finalA.active}`,
    )

    // 还在等壳、没开始玩的那一屏，也是「别人不许收」。这条走的是 claim 的另一半：
    // 上面几条测的是 active 归属，这里测 wantsShell 归属。清掉它等于让那一屏的
    // run 白等一场——面板不会切预览，模型也拿不到 shell.absent 之外的信息。
    server.setAgentWantsShell(true, SID_A)
    const waitingBefore = server.agentSession(SID_A)
    const stoppedWaiting = server.endAgentSession('stop', SID_B)
    const waitingAfter = server.agentSession(SID_A)
    check(
      '7d-19. another session cannot cancel a wait that has not started yet',
      stoppedWaiting === false && waitingBefore.wantsShell === true && waitingAfter.wantsShell === true,
      `byB=${stoppedWaiting} before=${waitingBefore.wantsShell} after=${waitingAfter.wantsShell}`,
    )
    server.setAgentWantsShell(false)

    // 收尾也要认归属：A 还在等壳时 B 的 run 结束，不能把 A 那一屏的等待一起清掉。
    // 这一位决定面板要不要切到预览，清错了 A 的面板就再也不跟过去。
    server.setAgentWantsShell(true, SID_A)
    server.setAgentWantsShell(false, SID_B)
    const stillWaiting = server.agentSession(SID_A)
    check(
      '7d-20. another session ending its wait leaves this one waiting',
      stillWaiting.wantsShell === true,
      `after B cleared: wantsShell=${stillWaiting.wantsShell}`,
    )
    server.setAgentWantsShell(false, SID_A)
    check(
      '7d-21. the owner clearing its own wait does clear it',
      server.agentSession(SID_A).wantsShell === false,
      `after A cleared: wantsShell=${server.agentSession(SID_A).wantsShell}`,
    )
  }

  // 摘掉 iframe 只会触发 pagehide，而 pagehide 的 fetch 在文档销毁途中常常送不出去；
  // 真正保证注销的是 45 秒的 lastSeen 租约。所以这里等租约到期，而不是等 bye。
  // 先结束会话：否则壳被摘掉后它在途的会话还在，下一条断言会被这一条的状态干扰。
  server.endAgentSession('stop')
  await cdp.evaluate(sessionId, `(() => {
    for (const id of ['cws-a', 'cws-b', 'cws-a2']) {
      const frame = document.getElementById(id)
      if (frame !== null) frame.remove()
    }
    return true
  })()`)
  await waitFor('both session shells to leave the registry', () => {
    const left = server.agentShells()
    // 这里不能把数组直接返回给 waitFor——数组是 truthy，会被当成「已完成」立刻返回，
    // 等待就形同虚设。只有空才算完成。
    if (left.length === 0) return true
    return null
  }, 60_000)

  await cdp.send('Target.closeTarget', { targetId })
  targetId = null
  await waitFor('the shell to say goodbye', () => {
    if (server.workbenchShell() === undefined) return true
    return null
  }, 60_000)
  const gone = await runTool(ctx, { action: 'act', project: PROJECT })
  check('7e-1. with no workbench shell the answer is shell.absent', gone.value.ok === false && gone.value.code === 'shell.absent', gone.text.split('\n')[0])
  check('7e-2. the absent answer points at action "run"', typeof gone.value.hint === 'string' && gone.value.hint.includes('"run"'), gone.value.hint)
  check('7e-3. the shell registry is empty', server.agentShells().length === 0, String(server.agentShells().length))

  // ---------------------------------------------------------------- 8. run waits for a shell, honestly

  scratch = mkdtempSync(join(tmpdir(), 'cw-agent-run-'))
  const fake = join(scratch, 'FreshGame')
  mkdirSync(join(fake, 'assets'), { recursive: true })
  mkdirSync(join(fake, 'settings', 'v2', 'packages'), { recursive: true })
  mkdirSync(join(fake, 'build', PLATFORM), { recursive: true })
  writeFileSync(join(fake, 'package.json'), JSON.stringify({ name: 'FreshGame', creator: { version: '4.0.0' } }))
  writeFileSync(join(fake, 'settings', 'v2', 'packages', 'project.json'), JSON.stringify({ general: { designResolution: { width: 960, height: 640 } } }))
  writeFileSync(join(fake, 'build', PLATFORM, 'index.html'), '<!DOCTYPE html><title>fresh</title>')
  writeFileSync(join(fake, 'assets', 'old.txt'), 'older than the build')
  const old = new Date(Date.now() - 3_600_000)
  utimesSync(join(fake, 'assets', 'old.txt'), old, old)
  const fresh = new Date()
  utimesSync(join(fake, 'build', PLATFORM, 'index.html'), fresh, fresh)

  const running = runTool(ctx, { action: 'run', project: fake, waitMs: 1500 })
  await sleep(400)
  const fakeServer = requirePreviewManager().serverFor(fake, PLATFORM)
  const wants = fakeServer?.agentSession().wantsShell
  const runView = await running
  check('8a. run serves a fresh build without building', runView.value.status === 'ready' && typeof runView.value.url === 'string' && runView.value.taskId === undefined, runView.text.split('\n')[0])
  check('8b. while run waits for a shell the panel is told to switch to the preview', wants === true, String(wants))
  check('8c. a build with no game on screen answers shell.absent', runView.value.ok === false && runView.value.code === 'shell.absent', runView.value.code)
  check('8d. the wait flag is cleared afterwards', fakeServer?.agentSession().wantsShell === false, JSON.stringify(fakeServer?.agentSession()))
  await requirePreviewManager().stop(fake, PLATFORM)
} finally {
  try { if (targetId !== null) await cdp.send('Target.closeTarget', { targetId }) } catch { /* already gone */ }
  cdp?.close()
  // 整棵进程树一起收：只 kill 主进程会留下渲染子进程。
  if (pid !== undefined) killTree(pid)
  await fiber.dispose()
  if (profileDir !== undefined) {
    try { rmSync(profileDir, { recursive: true, force: true }) } catch { /* 还被占用：%TEMP% 里的一个目录无害 */ }
  }
  for (const shotPath of playtestShots) {
    try { rmSync(shotPath, { force: true }) } catch { /* 已经不在了 */ }
  }
  if (scratch !== null) rmSync(scratch, { recursive: true, force: true })
}

// ============================================================ summary

const failed = checks.filter(entry => !entry.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`)
if (failed.length > 0) {
  console.error('\nFAILED:')
  for (const entry of failed) console.error(`  ${entry.label}${entry.detail === undefined ? '' : ` — ${entry.detail}`}`)
  process.exitCode = 1
}
