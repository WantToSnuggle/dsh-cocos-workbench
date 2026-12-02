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
 * 3. 锁定：试玩期间真人的鼠标、触摸、工具栏按钮都进不了游戏，并提示「无法操作」。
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
    lock: d.getElementById('cw-agent-lock').getAttribute('data-show'),
    lockText: d.getElementById('cw-agent-lock').textContent,
    orientation: d.getElementById('cw-screen').getAttribute('data-orientation'),
    cursor: num(),
    cursorDown: d.getElementById('cw-agent-cursor').getAttribute('data-down'),
    stage: (() => { const r = d.getElementById('cw-stage').getBoundingClientRect(); return { w: r.width, h: r.height } })(),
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

check('the gate covers fifteen tools and cocos_game is one of them',
  GATEABLE_TOOLS.length === 15 && GATEABLE_TOOLS.includes('cocos_game'),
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
  check('3b. the click shows 无法操作', lockShown.lock === 'true' && lockShown.lockText.includes('无法操作'), `${lockShown.lock} ${lockShown.lockText}`)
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
    afterToolbar.frameSrc === srcBefore && afterToolbar.orientation === 'landscape' && afterToolbar.lock === 'true',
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

  await cdp.send('Target.closeTarget', { targetId })
  targetId = null
  await waitFor('the shell to say goodbye', () => (server.workbenchShell() === undefined ? true : null), 15_000)
  const gone = await runTool(ctx, { action: 'act', project: PROJECT })
  check('7d. with no workbench shell the answer is shell.absent', gone.value.ok === false && gone.value.code === 'shell.absent', gone.text.split('\n')[0])
  check('7e. the absent answer points at action "run"', typeof gone.value.hint === 'string' && gone.value.hint.includes('"run"'), gone.value.hint)
  check('7f. the shell registry is empty', server.agentShells().length === 0, String(server.agentShells().length))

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
