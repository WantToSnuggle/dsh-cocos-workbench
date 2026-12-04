/**
 * 铺满模式的回归用例。
 *
 * 壳的「铺满」按钮做三件事：把画面拉满整个屏幕、把游戏的设计分辨率改成和容器同比例、
 * 通知引擎重排。三件事缺一件，靠可见尺寸判方向的游戏就永远走不到横屏分支。
 *
 * 用例分两组：
 *   F1-F6  打开：按钮态、画面占比、设计分辨率口径、游戏切横屏
 *   F7-F10 关闭：按钮复位、设计分辨率恢复成项目值、画面回到留边
 *   F11-F13 负控：不点按钮时一切都保持默认，证明上面那些变化确实由按钮引起
 *
 * 用假游戏（scripts/fixtures 里的静态页）而不是真项目：真项目的布局是它自己的事，
 * 这里要验的是壳有没有把引擎该收到的东西送到。
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { findBrowser, launchBrowser } from './shared/browser.mjs'
import { Cdp } from './shared/cdp.mjs'
import { renderDevicePage } from '../lib/preview/device.js'

const PLUGIN_ROOT = fileURLToPath(new URL('..', import.meta.url))
const ARTIFACTS = join(PLUGIN_ROOT, '.qa-artifacts')

/**
 * 假游戏：一个有 cc.view 的最小引擎替身。
 *
 * 记录 setDesignResolutionSize 与 canvas-resize 的调用，让用例能断言壳到底有没有把
 * 「设计分辨率改了」和「该重排了」这两件事送到引擎手里。真的 Cocos 引擎在这里没有价值，
 * 反而会把回归绑死在某个引擎版本上。
 */
const FAKE_GAME = `<!doctype html>
<html><head><meta charset="utf-8"><title>fake</title></head>
<body><canvas id="GameCanvas" width="720" height="1280"></canvas>
<script>
(function () {
  var design = { width: 720, height: 1280 };
  var listeners = {};
  var log = [];
  window.cc = {
    view: {
      getDesignResolutionSize: function () { return { width: design.width, height: design.height }; },
      getVisibleSize: function () { return { width: design.width, height: design.height }; },
      setDesignResolutionSize: function (w, h, policy) {
        design.width = w;
        design.height = h;
        log.push({ call: 'setDesignResolutionSize', w: w, h: h, policy: policy });
      },
      emit: function (name) { log.push({ call: 'emit', name: name }); (listeners[name] || []).forEach(function (fn) { fn(); }); },
      on: function (name, fn) { (listeners[name] = listeners[name] || []).push(fn); }
    },
    director: { getScene: function () { return { getChildByName: function () { return null; } }; } }
  };
  window.__fakeLog = log;
  window.__fakeDesign = function () { return { width: design.width, height: design.height }; };
  window.__fakeReset = function () { log.length = 0; };
})();
</script></body></html>`

const results = []
function check(name, ok, detail) {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name} — ${detail}`)
}

/** 起一个只发假游戏的静态服务器，路径形状和真实预览一致（/__device/ 与 /game/）。 */
async function startFixture() {
  /** 连着的 SSE 流；`pushAgent` 靠它下发指令。 */
  const streams = []
  const server = createServer((request, response) => {
    const path = (request.url ?? '/').split('?')[0]
    if (path === '/' || path === '/__device/' || path === '/__device') {
      const html = renderDevicePage({
        designWidth: 720,
        designHeight: 1280,
        gameBasePath: '/game/',
        eventsPath: '/events',
        lanPath: '/lan',
        lanStopPath: '/lan/stop',
        agentPath: '/agent',
        locale: 'zh',
      })
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      response.end(html)
      return
    }
    if (path === '/game/' || path === '/game/index.html') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      response.end(FAKE_GAME)
      return
    }
    if (path === '/events') {
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
      streams.push(response)
      return
    }
    response.writeHead(404)
    response.end('no')
  })
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  const port = server.address().port
  return {
    server,
    base: `http://127.0.0.1:${port}`,
    /**
     * 从服务端下发一条 agent 指令，走的就是真实那条 SSE 通道。
     *
     * 用真通道而不是在页面里调函数：壳的指令入口不是公开 API，硬调等于绕开被验的那条路。
     */
    pushAgent(command) {
      const frame = `event: agent\ndata: ${JSON.stringify({ type: 'agent', command })}\n\n`
      for (const stream of streams) stream.write(frame)
      return streams.length
    },
  }
}

/** 壳里的状态快照。 */
const READ = `(() => {
  const stage = document.getElementById('cw-stage');
  const screen = document.getElementById('cw-screen');
  const fill = document.getElementById('cw-fill');
  const sr = stage.getBoundingClientRect(), scr = screen.getBoundingClientRect();
  const frame = document.querySelector('.cw-frame[data-active="true"]') || document.querySelector('.cw-frame');
  const out = {
    pressed: fill === null ? null : fill.getAttribute('aria-pressed'),
    dataFill: screen === null ? null : screen.getAttribute('data-fill'),
    stage: [Math.round(sr.width), Math.round(sr.height)],
    screen: [Math.round(scr.width), Math.round(scr.height)],
    fillRatio: +(sr.width / scr.width).toFixed(3),
    design: null,
    log: null,
  };
  if (frame !== null) {
    try {
      const win = frame.contentWindow;
      if (win && win.__fakeDesign) out.design = win.__fakeDesign();
      if (win && win.__fakeLog) out.log = win.__fakeLog.map(function (e) { return e.call === 'emit' ? 'emit:' + e.name : 'set:' + e.w + 'x' + e.h + '@' + e.policy; });
    } catch (error) { out.error = String(error); }
  }
  return out;
})()`

const exe = findBrowser()
if (exe === undefined) {
  console.log('SKIP  no Chromium-family browser found')
  process.exit(0)
}

const fixture = await startFixture()
const profileDir = mkdtempSync(join(tmpdir(), 'cw-fill-'))
const { child, wsUrl } = await launchBrowser(exe, profileDir, { headless: true })
const cdp = await Cdp.attach(wsUrl)

try {
  const created = await cdp.send('Target.createTarget', { url: 'about:blank' })
  const sessionId = (await cdp.send('Target.attachToTarget', { targetId: created.targetId, flatten: true })).sessionId
  await cdp.send('Runtime.enable', {}, sessionId)
  await cdp.send('Page.enable', {}, sessionId)
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 976, height: 668, deviceScaleFactor: 1, mobile: false }, sessionId)
  // `headless=1` 让壳把自己当成可应答的试玩载体（后台壳走的就是这个入口）：
  // 单独打开的页面默认是 standalone，只显示不应答指令。
  await cdp.send('Page.navigate', { url: `${fixture.base}/__device/?headless=1` }, sessionId)
  await new Promise((done) => setTimeout(done, 3500))

  const before = await cdp.evaluate(sessionId, READ)
  check('F11 默认按钮没按下', before.pressed === 'false', `pressed=${before.pressed}`)
  check('F12 默认壳体没标铺满', before.dataFill === 'false', `dataFill=${before.dataFill}`)
  check('F13 默认画面按设计比例留边', before.fillRatio < 0.5, `fillRatio=${before.fillRatio} stage=${JSON.stringify(before.stage)}`)
  check('F1 默认没碰过游戏的设计分辨率', Array.isArray(before.log) && before.log.length === 0, `log=${JSON.stringify(before.log)}`)

  await cdp.evaluate(sessionId, `(() => { document.getElementById('cw-fill').click(); return true; })()`)
  await new Promise((done) => setTimeout(done, 900))
  const on = await cdp.evaluate(sessionId, READ)
  check('F2 按钮进入按下态', on.pressed === 'true', `pressed=${on.pressed}`)
  check('F3 壳体标记铺满', on.dataFill === 'true', `dataFill=${on.dataFill}`)
  check('F4 画面铺满整个屏幕', on.fillRatio >= 0.99, `fillRatio=${on.fillRatio} stage=${JSON.stringify(on.stage)} screen=${JSON.stringify(on.screen)}`)
  check('F5 设计分辨率按容器宽高比重设',
    on.design !== null && Math.abs(on.design.height - 1280) <= 2 && on.design.width > 2000,
    `design=${JSON.stringify(on.design)}`)
  check('F6 用 EXACT_FIT 并补发了 canvas-resize',
    Array.isArray(on.log) && on.log.some((e) => e.startsWith('set:') && e.endsWith('@0')) && on.log.includes('emit:canvas-resize'),
    `log=${JSON.stringify(on.log)}`)

  const shot = await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 82 }, sessionId)
  writeFileSync(join(ARTIFACTS, 'fill-mode-fixture.jpg'), Buffer.from(shot.data, 'base64'))

  await cdp.evaluate(sessionId, `(() => { document.getElementById('cw-fill').click(); return true; })()`)
  await new Promise((done) => setTimeout(done, 900))
  const off = await cdp.evaluate(sessionId, READ)
  check('F7 关掉后按钮复位', off.pressed === 'false', `pressed=${off.pressed}`)
  check('F8 关掉后设计分辨率回到项目值',
    off.design !== null && off.design.width === 720 && off.design.height === 1280,
    `design=${JSON.stringify(off.design)}`)
  check('F9 恢复时用回项目自己的 NO_BORDER 策略',
    Array.isArray(off.log) && off.log.includes('set:720x1280@1'),
    `log=${JSON.stringify(off.log)}`)
  check('F10 关掉后画面回到留边', off.fillRatio < 0.5, `fillRatio=${off.fillRatio}`)

  // 面板按钮能用、工具参数里没有，agent 就只能绕开插件去改游戏——这正是「横屏一直
  // 改不通」的直接原因。这里验指令走同一条 SSE 通道、命中同一个开关。
  await cdp.evaluate(sessionId, `(() => {
    const frame = document.querySelector('.cw-frame[data-active="true"]') || document.querySelector('.cw-frame');
    if (frame && frame.contentWindow && frame.contentWindow.__fakeReset) frame.contentWindow.__fakeReset();
    return true;
  })()`)
  const sent = fixture.pushAgent({ seq: 1, fill: true, steps: [{ type: 'wait', ms: 60 }], observe: { scene: false, logs: false, screenshot: false } })
  check('F14 指令通过 SSE 下发到了壳', sent > 0, `流数量=${sent}`)
  await new Promise((done) => setTimeout(done, 1600))
  const byAgent = await cdp.evaluate(sessionId, READ)
  check('F15 指令能把画面切成铺满', byAgent.fillRatio >= 0.99, `fillRatio=${byAgent.fillRatio} stage=${JSON.stringify(byAgent.stage)}`)
  check('F16 指令同样重设了设计分辨率并补发 canvas-resize',
    byAgent.design !== null && Math.abs(byAgent.design.height - 1280) <= 2 && byAgent.design.width > 2000
      && Array.isArray(byAgent.log) && byAgent.log.some((e) => e.startsWith('set:') && e.endsWith('@0')) && byAgent.log.includes('emit:canvas-resize'),
    `design=${JSON.stringify(byAgent.design)} log=${JSON.stringify(byAgent.log)}`)
  check('F17 指令切完后按钮态也跟着变', byAgent.pressed === 'true' && byAgent.dataFill === 'true',
    `pressed=${byAgent.pressed} dataFill=${byAgent.dataFill}`)
} finally {
  cdp.close()
  child.kill()
  await new Promise((done) => setTimeout(done, 600))
  fixture.server.close()
  try { rmSync(profileDir, { recursive: true, force: true }) } catch { /* 占用中 */ }
}

const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} checks passed`)
if (failed.length > 0) process.exitCode = 1
