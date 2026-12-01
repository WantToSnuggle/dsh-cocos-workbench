/**
 * Independent verification for the phone-shell page (`src/preview/device.ts`).
 *
 * ## Why a real browser, and why real game state
 *
 * 手机壳的职责是把桌面与触屏输入映射进 iframe 里游戏的画布：转发键盘、把 WASD 合成成摇杆拖动、
 * 把触屏翻译成鼠标。这些都没法从 HTML 字符串里证明：合成的事件是否真的到达引擎、游戏是否动了、
 * 子弹有没有发出去——都是活页面的属性。所以本脚本用手写的 CDP 客户端启动无头 Edge，
 * 从同一个一次性源伺服手机壳和真实构建产物，并读*游戏自己的*字段：
 *
 *     cc.director.getScene() → walk children → getComponent('GameRoot')
 *         → root.player.y, root.bullets.length
 *
 * A shell that renders perfectly but dispatches at the wrong target fails
 * assertion 3 instead of passing quietly.
 *
 * ## 输入映射怎么验
 *
 * 键盘走真实按键（CDP `Input.dispatchKeyEvent`），并且先在壳自己的状态栏上点一下，
 * 让焦点落在壳而不是游戏帧里——这样经过的才是「壳有焦点时转发按键」那条路。
 * WASD → 摇杆在游戏画布上挂测试侧的捕获监听，记录到达画布的合成鼠标事件序列与坐标；
 * 再在 `cc.systemEvent` 上挂监听，确认引擎把这些鼠标事件转成了触摸事件。
 * 触屏 → 鼠标用合成的 TouchEvent 驱动，断言画布收到的
 * mousedown / mousemove / mouseup / click / dblclick，以及第二根手指不被拦截。
 *
 * ## What is asserted about the frames
 *
 * Rebuilds are driven through the shell's real `EventSource`, not by calling an
 * internal function: the server sends `rebuilt`, the page reacts, and the
 * assertion counts how many frames currently carry a `src`. That is the property
 * that matters — a leak here means one extra live game instance per save.
 *
 * ## Cleanup
 *
 * The browser, the HTTP server and the SSE stream are torn down in `finally`, and
 * the script then proves both the pid and the port are gone. A leaked browser or
 * listener fails the run rather than being left for the next script to trip over.
 *
 * Run with the DSH-bundled Node:
 *
 *     source scripts/env.sh && node24 scripts/verify-live-device.mjs
 *
 * Overridable inputs:
 *
 *     COCOS_DEVICE_BUILD_DIR   build output to serve (default: MyCocos4Game web-mobile)
 *     COCOS_DEVICE_BROWSER     browser executable instead of PATH/registry lookup
 *     COCOS_DEVICE_BOOT_MS     engine boot budget (default 90000)
 *     COCOS_DEVICE_HEADFUL     "1" to watch the run in a real window
 *
 * @module dsh-cocos-workbench/scripts/verify-live-device
 */

import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, extname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import { contentTypeFor } from '../lib/preview/mime.js'
import { FADE_MS, PHONE_FRAME_RATIO, renderDevicePage } from '../lib/preview/device.js'
import { qrMatrix, qrPath } from '../lib/preview/qr.js'

const here = dirname(fileURLToPath(import.meta.url))
const pluginRoot = resolve(here, '..')
const workspace = resolve(pluginRoot, '..')

/** The build the shell serves under `/game/`. */
const BUILD_DIR = process.env.COCOS_DEVICE_BUILD_DIR
  ?? join(workspace, 'projects', 'MyCocos4Game', 'build', 'web-mobile')

/** How long the engine may take to boot before the run is a failure. */
const BOOT_MS = Number(process.env.COCOS_DEVICE_BOOT_MS ?? 90_000)

/** Where screenshots go. */
const ARTIFACTS = join(pluginRoot, '.qa-artifacts')

// ------------------------------------------------------------------ assertions

const checks = []

/** Where check() records. Negative controls divert this to a throwaway array. */
let checkSink = checks

/**
 * Record one assertion.
 *
 * `detail` is printed either way: a passing assertion whose value is surprising
 * is worth seeing, and a failing one without its value is not actionable.
 */
function check(label, ok, detail) {
  checkSink.push({ label, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail === undefined ? '' : ` — ${detail}`}`)
}

// ------------------------------------------------------------------ environment

/** Locate a Chromium-family browser: env override, PATH, then the usual roots. */
function findBrowser() {
  const override = process.env.COCOS_DEVICE_BROWSER
  if (override !== undefined && existsSync(override)) return override

  for (const command of ['msedge.exe', 'chrome.exe']) {
    try {
      const out = execFileSync('where', [command], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      const first = out.split(/\r?\n/).map(line => line.trim()).find(line => line !== '' && existsSync(line))
      if (first !== undefined) return first
    } catch {
      /* not on PATH */
    }
  }

  const roots = [
    process.env['ProgramFiles(x86)'],
    process.env['ProgramFiles'],
    process.env['ProgramW6432'],
    process.env['LOCALAPPDATA'],
  ].filter(root => typeof root === 'string' && root !== '')

  const layouts = [
    ['Microsoft', 'Edge', 'Application', 'msedge.exe'],
    ['Google', 'Chrome', 'Application', 'chrome.exe'],
  ]

  for (const root of roots) {
    for (const layout of layouts) {
      const candidate = join(root, ...layout)
      if (existsSync(candidate)) return candidate
    }
  }
  return null
}

// ------------------------------------------------------------------ the server

/**
 * Serve the shell at `/` and the build under `/game/`, plus an SSE endpoint the
 * test can drive.
 *
 * One origin is the point: the shell reaches into the frame's `contentDocument`,
 * which the browser only allows same-origin. Serving the game from a second port
 * would make every key assertion throw a security error — a mistake that looks
 * like "the shell is broken" rather than "the harness is wrong".
 */
function startServer(buildDir) {
  /** Subscribers the test can push events into. */
  const streams = new Set()

  /**
   * State of the fake LAN endpoint.
   *
   * The real endpoint has two outcomes the page must handle, and only one of them
   * can be produced by a healthy machine: `ok` and the "no LAN address" 409. A
   * flag lets the test drive both without unplugging the network, and it keeps
   * the 409 a real HTTP response from the real handler rather than a stubbed
   * `fetch` in the page — stubbing in the page would prove nothing about the
   * code that ships.
   */
  const lan = {
    open: false,
    unavailable: false,
    url: '',
    qr: '',
    opens: 0,
    stops: 0,
  }

  /** Assigned once the socket is bound; the LAN URL has to carry the real port. */
  let boundPort = 0

  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')

    if (url.pathname === '/__device/lan' && request.method === 'POST') {
      request.resume()
      lan.opens += 1
      if (lan.unavailable) {
        const body = JSON.stringify({
          ok: false,
          code: 'lan.unavailable',
          message: 'No LAN IPv4 address to serve on. Connect this machine to the same Wi-Fi or Ethernet as the phone '
            + '(a link-local 169.254.x.x or a virtual adapter does not count), then try again.',
        })
        response.writeHead(409, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
        response.end(body)
        return
      }
      lan.open = true
      lan.url = `http://192.0.2.10:${boundPort}/__device/?k=${'ab'.repeat(64)}`
      lan.qr = qrPath(qrMatrix(lan.url))
      response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
      response.end(JSON.stringify({ ok: true, url: lan.url, port: boundPort, qr: lan.qr }))
      return
    }

    if (url.pathname === '/__device/lan/stop' && request.method === 'POST') {
      request.resume()
      lan.stops += 1
      lan.open = false
      response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
      response.end(JSON.stringify({ ok: true, stopped: true }))
      return
    }

    if (url.pathname === '/__device/events') {
      response.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-store',
        Connection: 'keep-alive',
      })
      response.write(': connected\n\n')
      streams.add(response)
      request.on('close', () => streams.delete(response))
      return
    }

    if (url.pathname === '/' || url.pathname === '/index.html') {
      const html = renderDevicePage({
        designWidth: 960,
        designHeight: 640,
        gameBasePath: '/game/',
        eventsPath: '/__device/events',
      })
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
      response.end(html)
      return
    }

    // Everything else is the build, mounted at /game/.
    const relative = url.pathname.startsWith('/game/') ? url.pathname.slice('/game'.length) : url.pathname
    let pathname
    try {
      pathname = decodeURIComponent(relative)
    } catch {
      response.writeHead(400).end('bad request')
      return
    }
    if (pathname.endsWith('/')) pathname += 'index.html'

    const absolute = resolve(join(buildDir, `.${pathname}`))
    const prefix = buildDir.endsWith(sep) ? buildDir : buildDir + sep
    if (absolute !== buildDir && !absolute.startsWith(prefix)) {
      response.writeHead(403).end('forbidden')
      return
    }
    if (!existsSync(absolute) || !statSync(absolute).isFile()) {
      response.writeHead(404).end('not found')
      return
    }
    response.writeHead(200, {
      'Content-Type': contentTypeFor(extname(absolute)),
      'Cache-Control': 'no-store',
    })
    response.end(readFileSync(absolute))
  })

  return new Promise((done, fail) => {
    server.once('error', fail)
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port
      boundPort = port
      done({
        server,
        port,
        /** The fake LAN endpoint's observable state. */
        lan,
        /** Push one JSON payload to every subscriber, as a named event. */
        emit(type, payload) {
          const body = JSON.stringify(payload ?? {})
          for (const stream of streams) stream.write(`event: ${type}\ndata: ${body}\n\n`)
        },
        subscriberCount: () => streams.size,
        /**
         * Close hard.
         *
         * An open SSE response keeps `server.close()` waiting forever, so the
         * subscribers are destroyed first and every socket is dropped. Cleanup
         * that can hang is not cleanup: the next script would inherit the port.
         */
        close() {
          for (const stream of streams) {
            try {
              stream.end()
              stream.destroy()
            } catch {
              /* already gone */
            }
          }
          streams.clear()
          return new Promise(finished => {
            server.close(() => finished())
            server.closeAllConnections?.()
          })
        },
      })
    })
  })
}

// ------------------------------------------------------------------ the browser

/** Launch headless Edge with a debugging port on stdout/stderr. */
function launchBrowser(executable, profileDir) {
  const headful = process.env.COCOS_DEVICE_HEADFUL === '1'
  const args = [
    headful ? '--window-position=0,0' : '--headless=new',
    '--no-sandbox',
    '--enable-unsafe-swiftshader',
    '--use-angle=swiftshader',
    '--remote-debugging-port=0',
    '--user-data-dir=' + profileDir,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    '--window-size=1000,760',
    'about:blank',
  ]

  const child = spawn(executable, args, { stdio: ['ignore', 'pipe', 'pipe'] })
  const stderr = []
  child.stderr.on('data', chunk => stderr.push(chunk.toString()))

  return new Promise((done, fail) => {
    const timer = setTimeout(
      () => fail(new Error(`no DevTools endpoint: ${stderr.join('').slice(-600)}`)),
      25_000,
    )
    const poll = () => {
      const match = /DevTools listening on (ws:\/\/\S+)/.exec(stderr.join(''))
      if (match !== null) {
        clearTimeout(timer)
        done({ child, wsUrl: match[1] })
        return
      }
      setTimeout(poll, 150)
    }
    poll()
  })
}

/** Minimal CDP client: one socket, flattened sessions, promise per call. */
class Cdp {
  #socket
  #nextId = 1
  #pending = new Map()

  constructor(socket) {
    this.#socket = socket
    socket.addEventListener('message', event => {
      const payload = JSON.parse(typeof event.data === 'string' ? event.data : event.data.toString())
      if (payload.id === undefined) return
      const entry = this.#pending.get(payload.id)
      if (entry === undefined) return
      this.#pending.delete(payload.id)
      if (payload.error !== undefined) entry.reject(new Error(payload.error.message))
      else entry.resolve(payload.result)
    })
  }

  static async attach(wsUrl) {
    const socket = new WebSocket(wsUrl)
    await new Promise((done, fail) => {
      socket.addEventListener('open', done, { once: true })
      socket.addEventListener('error', () => fail(new Error(`CDP socket failed: ${wsUrl}`)), { once: true })
    })
    return new Cdp(socket)
  }

  send(method, params = {}, sessionId) {
    const id = this.#nextId++
    const promise = new Promise((done, fail) => this.#pending.set(id, { resolve: done, reject: fail }))
    const frame = sessionId === undefined ? { id, method, params } : { id, method, params, sessionId }
    this.#socket.send(JSON.stringify(frame))
    return promise
  }

  /** Evaluate in the page and return the value (throwing on a page exception). */
  async evaluate(sessionId, expression) {
    const result = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    }, sessionId)
    if (result.exceptionDetails !== undefined) {
      throw new Error(result.exceptionDetails.text ?? 'evaluate threw')
    }
    return result.result.value
  }

  close() {
    try {
      this.#socket.close()
    } catch {
      /* already gone */
    }
  }
}

// ------------------------------------------------------------------ page probes

/**
 * The active frame's window, from the shell's point of view.
 *
 * The game runs inside an <iframe>, so every engine read goes through that
 * window rather than the shell's own. Kept as a source fragment so the probes
 * below stay ordinary page JS with no duplicated lookup logic.
 */
const FRAME_WINDOW = `
  let frameWin = null;
  try {
    const activeFrame = document.querySelector('.cw-frame[data-active="true"]');
    frameWin = activeFrame === null ? null : activeFrame.contentWindow;
  } catch (error) { frameWin = null; }
`

/**
 * Read the game's own state out of the active frame.
 *
 * `GameRoot` is a component on a node in the running scene, and its fields are
 * ordinary properties at runtime (`private` is a TypeScript-only idea). Walking
 * the scene is therefore enough — no test hook had to be added to the game, which
 * matters: the assertion is about the shipped build, not a build prepared for
 * testing.
 */
const READ_STATE = `(() => {
  ${FRAME_WINDOW}
  const out = {
    hasCC: frameWin !== null && typeof frameWin.cc !== 'undefined',
    scene: null,
    found: false,
    playerX: null,
    playerY: null,
    bullets: null,
    keys: null,
    error: null,
  };
  if (frameWin === null) { out.error = 'no active frame'; return out; }
  const cc = frameWin.cc;
  if (cc === undefined || cc.director === undefined) return out;
  try {
    const scene = cc.director.getScene();
    out.scene = scene === null ? null : scene.name;
    let root = null;
    const walk = node => {
      if (root !== null) return;
      const component = node.getComponent === undefined ? null : node.getComponent('GameRoot');
      if (component !== null && component !== undefined) { root = component; return; }
      const children = node.children ?? [];
      for (let i = 0; i < children.length && root === null; i++) walk(children[i]);
    };
    if (scene !== null) walk(scene);
    out.found = root !== null;
    if (root !== null) {
      out.playerX = root.player === undefined || root.player === null ? null : root.player.x;
      out.playerY = root.player === undefined || root.player === null ? null : root.player.y;
      out.bullets = Array.isArray(root.bullets) ? root.bullets.length : null;
      out.keys = root.keys !== undefined && root.keys !== null && typeof root.keys.size === 'number' ? root.keys.size : null;
    }
  } catch (error) {
    out.error = String(error !== null && error !== undefined && error.message !== undefined ? error.message : error);
  }
  return out;
})()`

/** Geometry and frame bookkeeping, measured in the live page. */
const READ_SHELL = `(() => {
  const screen = document.getElementById('cw-screen');
  const stage = document.getElementById('cw-stage');
  const camera = document.querySelector('.cw-camera');
  const frames = Array.from(document.querySelectorAll('.cw-frame'));
  const rect = screen === null ? null : screen.getBoundingClientRect();
  const stageRect = stage === null ? null : stage.getBoundingClientRect();
  const cameraRect = camera === null ? null : camera.getBoundingClientRect();
  const active = frames.find(frame => frame.getAttribute('data-active') === 'true') ?? null;
  let frameOrigin = null;
  let canvasReachable = false;
  if (active !== null) {
    try {
      frameOrigin = active.contentWindow.location.origin;
      canvasReachable = active.contentDocument !== null
        && active.contentDocument.getElementById('GameCanvas') !== null;
    } catch (error) {
      frameOrigin = 'blocked: ' + String(error);
    }
  }
  const centreOffset = rect === null || stageRect === null ? null : Math.max(
    Math.abs((rect.left + rect.width / 2) - (stageRect.left + stageRect.width / 2)),
    Math.abs((rect.top + rect.height / 2) - (stageRect.top + stageRect.height / 2)),
  );
  const cameraCss = camera === null ? null : window.getComputedStyle(camera);
  return {
    screenWidth: rect === null ? null : rect.width,
    screenHeight: rect === null ? null : rect.height,
    ratio: rect === null || rect.height === 0 ? null : rect.width / rect.height,
    orientation: screen === null ? null : screen.getAttribute('data-orientation'),
    stageWidth: stageRect === null ? null : stageRect.width,
    stageHeight: stageRect === null ? null : stageRect.height,
    stageRatio: stageRect === null || stageRect.height === 0 ? null : stageRect.width / stageRect.height,
    stageCentered: centreOffset !== null && centreOffset < 1,
    centreOffset,
    letterboxX: rect === null || stageRect === null ? null : (rect.width - stageRect.width) / 2,
    letterboxY: rect === null || stageRect === null ? null : (rect.height - stageRect.height) / 2,
    cameraVisible: cameraRect !== null && cameraRect.width > 0 && cameraRect.height > 0
      && cameraCss !== null && cameraCss.visibility !== 'hidden' && cameraCss.display !== 'none',
    cameraWidth: cameraRect === null ? null : cameraRect.width,
    cameraHeight: cameraRect === null ? null : cameraRect.height,
    cameraPointerEvents: cameraCss === null ? null : cameraCss.pointerEvents,
    cameraCentredX: rect === null || cameraRect === null ? null
      : Math.abs((cameraRect.left + cameraRect.width / 2) - (rect.left + rect.width / 2)),
    cameraRightOffset: rect === null || cameraRect === null ? null : rect.right - cameraRect.right,
    cameraLeftOffset: rect === null || cameraRect === null ? null : cameraRect.left - rect.left,
    cameraTopOffset: rect === null || cameraRect === null ? null : cameraRect.top - rect.top,
    frameCount: frames.length,
    framesWithSrc: frames.filter(frame => frame.hasAttribute('src') && frame.getAttribute('src') !== 'about:blank').length,
    activeSlot: active === null ? null : active.getAttribute('data-slot'),
    activeSrc: active === null ? null : active.getAttribute('src'),
    frameOrigin,
    topOrigin: window.location.origin,
    canvasReachable,
    statusText: document.getElementById('cw-status-text') === null
      ? null
      : document.getElementById('cw-status-text').textContent.trim(),
    statusState: document.getElementById('cw-status') === null
      ? null
      : document.getElementById('cw-status').getAttribute('data-state'),
    keys: Array.from(document.querySelectorAll('[data-k]')).map(node => node.getAttribute('data-k')),
  };
})()`

/** Switch the shell orientation by clicking its own toolbar button. */
const SET_ORIENTATION = next => `(() => {
  const button = document.getElementById('cw-${next}');
  if (button === null) return { ok: false, why: 'no ${next} button' };
  button.click();
  return { ok: true, orientation: document.getElementById('cw-screen')?.getAttribute('data-orientation') };
})()`

/**
 * 视口里游戏画面的六个采样点上，最上层是不是活动游戏帧。
 *
 * 屏幕按键曾经画在这里，它们的命中测试是"键盖住键"的回归防线。壳现在不在游戏上画任何东西，
 * 所以问题简化成：画面中心、四个角、摇杆锚点处，最上层的元素是不是活动帧。
 */
function overlayScript(stick) {
  return `(() => {
  const stage = document.getElementById('cw-stage');
  if (stage === null) return [];
  const rect = stage.getBoundingClientRect();
  const points = [[0.5, 0.5], [0.02, 0.02], [0.98, 0.02], [0.02, 0.98], [0.98, 0.98], [${stick.x}, ${stick.y}]];
  return points.map(([fx, fy]) => {
    const hit = document.elementFromPoint(rect.left + rect.width * fx, rect.top + rect.height * fy);
    const frame = hit === null ? null : hit.closest('.cw-frame');
    return {
      fx,
      fy,
      onGame: frame !== null && frame.getAttribute('data-active') === 'true',
      hit: hit === null ? null : String(hit.className),
    };
  });
})()`
}

/**
 * Read the phone-link panel.
 *
 * `pathD` is the length of the real `<path>` element's `d` attribute, read from
 * the SVG element itself rather than from the markup string: the point of the
 * feature is that a real element tree exists, and a string in a variable would
 * satisfy a weaker check while leaving the user with a blank panel.
 */
const READ_LAN = `(() => {
  const panel = document.getElementById('cw-lan');
  const qr = document.getElementById('cw-qr');
  const link = document.getElementById('cw-lan-link');
  const message = document.getElementById('cw-lan-message');
  const close = document.getElementById('cw-lan-close');
  const svg = qr === null ? null : qr.querySelector('svg');
  const path = svg === null ? null : svg.querySelector('path');
  const button = document.getElementById('cw-device');
  return {
    hasPanel: panel !== null,
    state: panel === null ? null : panel.getAttribute('data-state'),
    title: document.getElementById('cw-lan-title')?.textContent ?? '',
    linkText: link === null ? '' : link.textContent,
    linkHref: link === null ? null : link.getAttribute('href'),
    message: message === null ? '' : message.textContent,
    hasSvg: svg !== null,
    viewBox: svg === null ? null : svg.getAttribute('viewBox'),
    hasPath: path !== null,
    pathD: path === null ? 0 : (path.getAttribute('d') ?? '').length,
    hasClose: close !== null,
    pressed: button === null ? null : button.getAttribute('aria-pressed'),
  };
})()`

/** Click the toolbar button that owns the phone link. */
const CLICK_DEVICE = `(() => {
  const button = document.getElementById('cw-device');
  if (button === null) return { ok: false, why: 'no button' };
  button.click();
  return { ok: true };
})()`

/** Click the panel's own close button. */
const CLICK_LAN_CLOSE = `(() => {
  const button = document.getElementById('cw-lan-close');
  if (button === null) return { ok: false, why: 'no close button' };
  button.click();
  return { ok: true };
})()`

/**
 * 在游戏画布和引擎的 `systemEvent` 上挂测试侧监听，记录到达那里的一切。
 *
 * 监听是测试加的，不是页面自带的：被测页面始终是发布的那一份。
 * 鼠标事件按到达画布的原样记录；`cc.systemEvent` 上的监听记录引擎由这些鼠标事件生成的触摸事件——
 * 这就是"合成的鼠标拖动能推动触摸摇杆"的证据。`cc.input` 在这版引擎的 cc 全局上并不存在，
 * `systemEvent` 才是能从外面看到的那个入口。
 * 画布级的触摸监听和引擎自己的触摸源在同一个位置：桥接必须让第一根手指到不了这里，
 * 后来的手指照常到达。
 */
const WATCH_INPUT = `(() => {
  ${FRAME_WINDOW}
  if (frameWin === null) return 'no active frame';
  const canvas = frameWin.document.getElementById('GameCanvas');
  if (canvas === null) return 'no canvas';
  const cc = frameWin.cc;
  if (cc === undefined || cc.systemEvent === undefined || cc.SystemEventType === undefined) return 'no cc.systemEvent';
  window.__cwMouse = [];
  for (const type of ['mousedown', 'mousemove', 'mouseup', 'click', 'dblclick']) {
    canvas.addEventListener(type, event => {
      window.__cwMouse.push({
        type,
        x: Math.round(event.clientX * 100) / 100,
        y: Math.round(event.clientY * 100) / 100,
        buttons: event.buttons,
        detail: event.detail,
      });
    }, true);
  }
  window.__cwDomTouch = [];
  for (const type of ['touchstart', 'touchmove', 'touchend', 'touchcancel']) {
    canvas.addEventListener(type, event => {
      window.__cwDomTouch.push(type + ':' + Array.from(event.changedTouches).map(touch => touch.identifier).join(','));
    }, true);
  }
  // systemEvent hands its listeners (touch, eventTouch); either carries the id and the UI location.
  window.__cwTouch = [];
  for (const type of ['touch-start', 'touch-move', 'touch-end']) {
    cc.systemEvent.on(cc.SystemEventType[type.toUpperCase().replace(/-/g, '_')], (first, second) => {
      const event = second !== undefined && typeof second.getUILocation === 'function' ? second : first;
      const point = event.getUILocation();
      window.__cwTouch.push({ type, id: event.getID(), x: Math.round(point.x * 10) / 10, y: Math.round(point.y * 10) / 10 });
    });
  }
  window.__cwCanvas = { w: canvas.clientWidth, h: canvas.clientHeight };
  return true;
})()`

/** 读出 {@link WATCH_INPUT} 写下的三份日志。 */
const READ_INPUT = `({
  mouse: window.__cwMouse ?? null,
  touch: window.__cwTouch ?? null,
  domTouch: window.__cwDomTouch ?? null,
  canvas: window.__cwCanvas ?? null,
})`

/** 清空日志，供下一组断言使用。 */
const CLEAR_INPUT = `(() => { window.__cwMouse = []; window.__cwTouch = []; window.__cwDomTouch = []; })()`

/**
 * 用合成触摸事件驱动游戏画布。
 *
 * 每一步是一个触摸事件：`[type, id, fx, fy]`，位置用画布宽高的比例给出。
 * 事件用游戏窗口自己的 `Touch` / `TouchEvent` 构造，目标就是画布本身。
 */
function touchScript(steps) {
  return `(() => {
    ${FRAME_WINDOW}
    if (frameWin === null) return { ok: false, why: 'no active frame' };
    const canvas = frameWin.document.getElementById('GameCanvas');
    if (canvas === null) return { ok: false, why: 'no canvas' };
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    const live = new Map();
    const out = [];
    for (const [type, id, fx, fy] of ${JSON.stringify(steps)}) {
      const x = fx * w;
      const y = fy * h;
      const point = new frameWin.Touch({
        identifier: id, target: canvas, clientX: x, clientY: y, pageX: x + frameWin.scrollX, pageY: y + frameWin.scrollY,
      });
      if (type === 'touchstart') live.set(id, point);
      const touches = Array.from(live.values());
      if (type === 'touchend' || type === 'touchcancel') live.delete(id);
      const event = new frameWin.TouchEvent(type, {
        bubbles: true, cancelable: true, composed: true, touches, targetTouches: touches, changedTouches: [point],
      });
      canvas.dispatchEvent(event);
      out.push({ type, id, consumed: event.defaultPrevented });
    }
    return { ok: true, out };
  })()`
}

/** 壳的状态栏在视口里的位置：点它一下，焦点就回到壳文档。 */
const STATUS_RECT = `(() => {
  const rect = document.getElementById('cw-status').getBoundingClientRect();
  return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
})()`

/** 焦点此刻在哪个文档：落在活动游戏帧上，还是在壳自己身上。 */
const READ_FOCUS = `(() => {
  const active = document.querySelector('.cw-frame[data-active="true"]');
  const element = document.activeElement;
  return { tag: element === null ? null : element.tagName, onGame: element === active };
})()`

/** 发一个真实的按键事件，由浏览器投递给当前有焦点的帧。 */
async function pressKey(cdp, sessionId, type, code, key, keyCode) {
  await cdp.send('Input.dispatchKeyEvent', { type, code, key, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode }, sessionId)
}

/**
 * `log` 是否恰好就是期望的 `[type, x, y, buttons]` 序列。
 *
 * 容差 1.5px：游戏画布的 clientWidth / clientHeight 会在相邻两个整数之间抖动
 * （引擎给画布定的尺寸和壳给 iframe 的小数尺寸对不齐，页面按下那一刻和测试事后读到的可能差 1px），
 * 浏览器还会把合成鼠标事件的 clientX / clientY 取整到整数。对 500 多像素宽的画布，
 * 这仍然是 0.3% 以内的几何校验。
 */
function samePoints(log, expected) {
  return Array.isArray(log) && log.length === expected.length && expected.every(([type, x, y, buttons], index) => {
    const row = log[index]
    return row.type === type && Math.abs(row.x - x) < 1.5 && Math.abs(row.y - y) < 1.5 && row.buttons === buttons
  })
}

/** 一行看完一份鼠标日志。 */
function describe(log) {
  return Array.isArray(log) ? log.map(row => `${row.type}@${row.x},${row.y}`).join(' | ') : 'null'
}

// ------------------------------------------------------------------ boot helpers

/** Poll until the engine has a scene, or throw. */
async function waitForEngine(cdp, sessionId, label) {
  const deadline = Date.now() + BOOT_MS
  let last = null
  while (Date.now() < deadline) {
    last = await cdp.evaluate(
      sessionId,
      `(() => {
        ${FRAME_WINDOW}
        if (frameWin === null) return false;
        const cc = frameWin.cc;
        return Boolean(cc && cc.director && cc.director.getScene && cc.director.getScene());
      })()`,
    )
    if (last === true) return true
    await new Promise(done => setTimeout(done, 400))
  }
  throw new Error(`timed out waiting for ${label}; last value ${JSON.stringify(last)}`)
}

/** Poll until the shell's active frame is loaded and its canvas is reachable. */
async function waitForFrame(cdp, sessionId) {
  const deadline = Date.now() + BOOT_MS
  let last = null
  while (Date.now() < deadline) {
    last = await cdp.evaluate(sessionId, `(() => {
      const active = document.querySelector('.cw-frame[data-active="true"]');
      if (active === null) return 'no-active-frame';
      try {
        const doc = active.contentDocument;
        if (doc === null) return 'no-document';
        if (doc.getElementById('GameCanvas') === null) return 'no-canvas';
        return 'ready';
      } catch (error) { return 'blocked'; }
    })()`)
    if (last === 'ready') return true
    await new Promise(done => setTimeout(done, 300))
  }
  throw new Error(`timed out waiting for the game frame; last state ${JSON.stringify(last)}`)
}

/** Wait a fixed time. */
function sleep(ms) {
  return new Promise(done => setTimeout(done, ms))
}

/** True while the pid exists. */
function alive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

// ------------------------------------------------------------------ static layer

/**
 * The one inline script block, or `''` when the page has none.
 *
 * Extracting it is what makes the static assertions meaningful: a check against
 * the whole document would pass on a comment that merely *mentions* the canvas.
 */
function inlineScript(html) {
  const blocks = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(match => match[1])
  return blocks.length === 1 ? blocks[0] : ''
}

/**
 * Body of one `function name(...) { ... }` in `source`, braces included.
 *
 * A hand-rolled scan rather than a parser: the page script is ours, it contains
 * no unbalanced braces inside strings or templates, and pulling in a JS parser to
 * read our own output would be a bigger dependency than the thing under test.
 */
function functionBody(source, name) {
  const start = source.indexOf(`function ${name}(`)
  if (start === -1) return ''
  const open = source.indexOf('{', start)
  if (open === -1) return ''
  let depth = 0
  for (let index = open; index < source.length; index += 1) {
    const char = source[index]
    if (char === '{') depth += 1
    else if (char === '}') {
      depth -= 1
      if (depth === 0) return source.slice(open, index + 1)
    }
  }
  return ''
}

/** Count non-overlapping occurrences of `needle` in `haystack`. */
function count(haystack, needle) {
  return haystack.split(needle).length - 1
}

/** 发布页面自己声明的摇杆锚点与拖动距离，读不到时为 null。 */
function stickAnchor() {
  const match = /var STICK = \{ x: ([\d.]+), y: ([\d.]+), reach: ([\d.]+) \}/.exec(inlineScript(renderDevicePage({ designWidth: 960, designHeight: 640 })))
  return match === null ? null : { x: Number(match[1]), y: Number(match[2]), reach: Number(match[3]) }
}

/**
 * 不需要浏览器的断言。
 *
 * 它们替代不了浏览器层——证明不了合成的事件到达了引擎。能证明的是生成的页面
 * *包含这套机制*：转发目标、摇杆拖动、触屏桥接及其挂载方式、两个帧、SSE 订阅。
 * 一个注释把这些都写了、代码却没实现的页面会在这里失败，浏览器层的失败因此变得可解释。
 */
function runStaticChecks(zhOverride) {
  const zh = zhOverride ?? renderDevicePage({ designWidth: 960, designHeight: 640 })
  const en = renderDevicePage({ designWidth: 960, designHeight: 640, locale: 'en' })
  const script = inlineScript(zh)

  check('S1. the page is one self-contained document with one inline script', script !== '', `script chars=${script.length}`)

  // --- input mapping ------------------------------------------------------
  //
  // 这里证明页面*包含*这套机制：壳不再画屏幕按键、按键转发到哪、摇杆拖动怎么合成、
  // 触屏桥接怎么挂。合成的事件是否真的到达引擎，是浏览器层的问题。

  check(
    'S2. no on-screen key is emitted any more',
    !/<div[^>]*\bdata-k=/.test(zh) && !zh.includes('class="cw-pad"'),
    'no [data-k] element, no .cw-pad',
  )
  const anchor = /var STICK = \{ x: ([\d.]+), y: ([\d.]+), reach: ([\d.]+) \}/.exec(script)
  check(
    'S3. the stick anchor sits in the lower-left quarter of the canvas and reaches out',
    anchor !== null && Number(anchor[1]) < 0.3 && Number(anchor[2]) > 0.6 && Number(anchor[3]) > 0,
    anchor === null ? 'STICK not found' : `x=${anchor[1]} y=${anchor[2]} reach=${anchor[3]}`,
  )
  const stick = functionBody(script, 'updateStick')
  check(
    'S3b. a held direction becomes a mouse drag: press at the anchor, move, release',
    stick.includes('"mousedown"') && stick.includes('"mousemove"') && stick.includes('"mouseup"')
      && stick.indexOf('"mousedown"') < stick.indexOf('"mousemove"'),
    `updateStick chars=${stick.length}`,
  )
  const forward = functionBody(script, 'forwardKey')
  check(
    'S4. keys typed in the shell are forwarded to the game canvas',
    forward.includes('activeCanvas()') && forward.includes('sendKey('),
    `forwardKey chars=${forward.length}`,
  )
  const sendKey = functionBody(script, 'sendKey')
  check(
    'S4b. a forwarded key is a real KeyboardEvent carrying the code and the repeat flag',
    sendKey.includes('new win.KeyboardEvent(') && sendKey.includes('code: code') && sendKey.includes('repeat: repeat === true'),
    'new win.KeyboardEvent with code and repeat',
  )
  const attach = functionBody(script, 'attachGame')
  check(
    'S5. the game frame is watched in the capture phase, so WASD drives the stick while the game has focus',
    attach.includes('addEventListener("keydown", trackStickKey, true)')
      && attach.includes('addEventListener("keyup", trackStickKey, true)'),
    `attachGame chars=${attach.length}`,
  )
  const bridge = functionBody(script, 'attachTouchBridge')
  check(
    'S5b. the touch bridge is attached in the capture phase and may cancel the event',
    bridge.includes('{ capture: true, passive: false }')
      && ['touchstart', 'touchmove', 'touchend', 'touchcancel'].every(name => bridge.includes(`"${name}"`)),
    `attachTouchBridge chars=${bridge.length}`,
  )
  const onTouch = functionBody(script, 'onTouch')
  check(
    'S6. the first finger is translated into mouse events',
    ['mousedown', 'mousemove', 'mouseup'].every(name => onTouch.includes(`"${name}"`)),
    `onTouch chars=${onTouch.length}`,
  )
  check(
    'S6b. the translated finger is stopped before the engine and cancelled for the browser',
    onTouch.includes('stopImmediatePropagation()') && onTouch.includes('preventDefault()'),
    `stopImmediatePropagation=${onTouch.includes('stopImmediatePropagation()')} preventDefault=${onTouch.includes('preventDefault()')}`,
  )
  const tapBody = functionBody(script, 'tap')
  check(
    'S6c. a still finger is a click and two in quick succession are a double click',
    tapBody.includes('"click"') && tapBody.includes('"dblclick"') && tapBody.includes('DOUBLE_TAP_MS'),
    `tap chars=${tapBody.length}`,
  )
  const load = functionBody(script, 'loadFirst')
  const swapBody = functionBody(script, 'swapTo')
  check(
    'S7. every frame that becomes active is wired into the mapping',
    load.includes('attachGame(frame)') && swapBody.includes('attachGame(nextFrame)'),
    'attachGame called from loadFirst and swapTo',
  )

  // --- two frames ---------------------------------------------------------

  check(
    'S8a. two frames are emitted',
    (zh.match(/<iframe/g) ?? []).length === 2,
    `iframes=${(zh.match(/<iframe/g) ?? []).length}`,
  )
  check(
    'S8b. the frames are stacked absolutely',
    /\.cw-frame \{[^}]*position: absolute/.test(zh) && /\.cw-frame \{[^}]*inset: 0/.test(zh),
    'position:absolute + inset:0',
  )
  check(
    'S8c. the cross-fade is 180 ms',
    zh.includes(`transition: opacity ${FADE_MS}ms`) && FADE_MS === 180,
    `FADE_MS=${FADE_MS}`,
  )
  const swap = functionBody(script, 'swapTo')
  check(
    'S9a. the swap waits for the incoming frame to load',
    swap.includes('onload'),
    `swapTo chars=${swap.length}`,
  )
  check(
    'S9b. the retired frame is blanked after the fade, not before',
    swap.includes('removeAttribute("src")') && swap.includes('CONFIG.fadeMs'),
    'removeAttribute("src") gated on fadeMs',
  )

  // --- events -------------------------------------------------------------

  const connect = functionBody(script, 'connect')
  check(
    'S10. the page subscribes to the configured event stream',
    connect.includes('new EventSource(CONFIG.events)'),
    `connect chars=${connect.length}`,
  )
  const onEvent = functionBody(script, 'onEvent')
  check(
    'S11a. a successful rebuild swaps the frame',
    count(onEvent, 'swapTo') === 1 && onEvent.includes('"rebuilt"'),
    `swapTo occurrences=${count(onEvent, 'swapTo')}`,
  )
  const failedBranch = /if \(type === "failed"\) \{([\s\S]*?)\n    \}/.exec(onEvent)?.[1] ?? ''
  check(
    'S11b. a failed build does NOT swap the frame',
    failedBranch !== '' && !failedBranch.includes('swapTo') && failedBranch.includes('setStatus("failed"'),
    `failed branch chars=${failedBranch.length}`,
  )

  // --- aspect ratio -------------------------------------------------------

  const landscapeRatio = PHONE_FRAME_RATIO.landscape.toFixed(4)
  const portraitRatio = PHONE_FRAME_RATIO.portrait.toFixed(4)
  check(
    'S12a. the screen declares the real-device landscape ratio, not the design ratio',
    zh.includes(`--cw-ratio:${landscapeRatio}`) && zh.includes('--cw-game-ratio:1.5000'),
    `--cw-ratio:${landscapeRatio} + --cw-game-ratio:1.5000`,
  )
  const wide = renderDevicePage({ designWidth: 1920, designHeight: 1080 })
  check(
    'S12b. a different design size changes the game ratio, not the shell',
    wide.includes(`--cw-ratio:${landscapeRatio}`)
      && wide.includes('design: { w: 1920, h: 1080 }')
      && wide.includes('--cw-game-ratio:1.7778'),
    `shell ratio stays ${landscapeRatio}; game ratio becomes 1.7778`,
  )
  const bogus = renderDevicePage({ designWidth: 0, designHeight: Number.NaN })
  check(
    'S12c. a nonsense design size falls back to 960x640 but keeps the real-device shell',
    bogus.includes(`--cw-ratio:${landscapeRatio}`) && bogus.includes('design: { w: 960, h: 640 }'),
    `fallback keeps --cw-ratio:${landscapeRatio}`,
  )
  // 游戏画面层和摄像头必须是屏幕里真实的同级 DOM，顺序固定：画面层在前（在下），摄像头在后。
  const shellBody = /<div class="cw-shell"[^>]*>([\s\S]*?)<div class="cw-lan"/.exec(zh)?.[1] ?? ''
  const stageAt = shellBody.indexOf('id="cw-stage"')
  const cameraAt = shellBody.indexOf('class="cw-camera"')
  check(
    'S12d. the letterbox stage and camera exist in the right DOM order',
    stageAt >= 0 && cameraAt > stageAt,
    `stage@${stageAt} camera@${cameraAt}`,
  )
  check(
    'S12e. fitStage computes the game ratio from the design size only',
    (() => {
      const body = functionBody(script, 'fitStage')
      return body.includes('CONFIG.design.w / CONFIG.design.h') && !body.includes('orientation')
    })(),
    'game ratio is design.w / design.h, independent of orientation',
  )
  check(
    'S12f. both real-device ratios are exported for the live checks',
    Number.isFinite(PHONE_FRAME_RATIO.landscape) && Number.isFinite(PHONE_FRAME_RATIO.portrait)
      && Math.abs(PHONE_FRAME_RATIO.landscape * PHONE_FRAME_RATIO.portrait - 1) < 1e-12,
    `landscape=${landscapeRatio} portrait=${portraitRatio}`,
  )

  // Negative controls live in runNegativeControls() below; they re-run these
  // exact assertions against deliberately regressed HTML and verify the shipped
  // files remain byte-identical.

  // --- options ------------------------------------------------------------

  check(
    'S13a. the default game mount point is /game/',
    zh.includes('"/game/"'),
    '/game/',
  )
  const custom = renderDevicePage({
    designWidth: 960,
    designHeight: 640,
    gameBasePath: '/__device/game/',
    eventsPath: '/__device/events',
  })
  check(
    'S13b. a custom mount point is used verbatim',
    custom.includes('"/__device/game/"'),
    '/__device/game/',
  )

  // --- locale -------------------------------------------------------------

  check(
    'S14a. the default locale is Chinese',
    zh.includes('手机壳预览') && zh.includes('lang="zh-CN"'),
    'zh-CN + 手机壳预览',
  )
  check(
    'S14b. the English locale replaces every user-visible string',
    en.includes('Phone shell preview') && en.includes('lang="en"') && !en.includes('手机壳预览'),
    'en + Phone shell preview',
  )

  // --- shape --------------------------------------------------------------

  check(
    'S15. the page is not a module-system bundle',
    !zh.includes('__ModuleLoader__'),
    'no __ModuleLoader__',
  )
  check(
    'S16. the page pulls nothing from the network of its own',
    !/<(?:script|link)[^>]+(?:src|href)="(?!#)/.test(zh),
    'no external script/link tags',
  )

  // The phone-link button used to be a no-op that set data-pending and nothing
  // else. S17/S18 alone do not catch a regression that keeps openLan() around but
  // stops calling it — that is exactly the shape of the old bug, and it was proven
  // by reverting the handler: both stayed green while the browser layer went red.
  // So the handler's own body is asserted, not just the presence of the helpers.
  const handlerBlock = /deviceBtn\.addEventListener\("click", function \(\) \{([\s\S]*?)\n  \}\);/.exec(zh)
  const handlerBody = handlerBlock === null ? '' : handlerBlock[1]
  check(
    'S17. the phone button calls the LAN endpoint',
    zh.includes('fetch(CONFIG.lan,'),
    zh.includes('fetch(CONFIG.lan,') ? 'fetch(CONFIG.lan, present' : 'no fetch(CONFIG.lan,',
  )
  check(
    'S18. the QR code is built as an SVG element, not injected as markup',
    zh.includes('createElementNS') && !/lanQr\s*\.\s*innerHTML/.test(zh),
    zh.includes('createElementNS') ? 'createElementNS present' : 'no createElementNS',
  )
  check(
    'S19. the no-op handler is gone',
    !zh.includes('Wired up by LP4 (LAN + QR)'),
    zh.includes('Wired up by LP4 (LAN + QR)') ? 'old no-op comment still present' : 'old comment removed',
  )
  check(
    'S20. the click handler actually calls openLan()',
    handlerBody.includes('openLan()'),
    handlerBody === '' ? 'handler not found' : `handler body ${handlerBody.trim().split('\n').length} lines, no openLan()`,
  )
  check(
    'S21. the click handler does not just set data-pending',
    handlerBody !== '' && !/^\s*deviceBtn\.setAttribute\("data-pending", "true"\);\s*$/.test(handlerBody),
    handlerBody.trim(),
  )
  return checkSink
}

/**
 * The QR viewBox the page should produce, derived from the matrix itself.
 *
 * This deliberately does NOT reuse the page's own algorithm (scan the path's M
 * coordinates and add 5). Two implementations of one rule agree even when both are
 * wrong, so the third-party witness is the matrix: `qrMatrix(url)` knows the real
 * module count, and qrPath() leaves a 4-module quiet zone on each side, so the
 * correct viewBox side is `size + 8`. If the page hard-coded a size that happens to
 * match today's URL, or added the wrong quiet zone, this disagrees while a
 * path-scanning check would not.
 */
function expectedViewBox(url) {
  const matrix = qrMatrix(url)
  const side = matrix.length + 8
  return `0 0 ${side} ${side}`
}

/** Print the tally and set the exit code. */
function summarize() {
  const failed = checks.filter(entry => !entry.ok)
  console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`)
  if (failed.length > 0) {
    for (const entry of failed) console.log(`  FAILED: ${entry.label}`)
    process.exitCode = 1
  }
}

/**
 * Negative controls: re-run the real static assertions against deliberately
 * regressed HTML in memory, then prove every shipped file is still byte-identical.
 * A regression that leaves the new checks green means the checks are worthless.
 */
function runNegativeControls() {
  const digest = path => createHash('sha256').update(readFileSync(path)).digest('hex')
  const before = new Map([
    ['verify-live-device.mjs', digest(join(here, 'verify-live-device.mjs'))],
    ['src/preview/device.ts', digest(join(pluginRoot, 'src', 'preview', 'device.ts'))],
  ])

  let ratioCheck = []
  let cameraCheck = []
  let stageCheck = []
  let bridgeCheck = []
  const quiet = console.log
  console.log = () => {}
  try {
    checkSink = []
    const regressedRatio = renderDevicePage({ designWidth: 960, designHeight: 640 })
      .replace(`--cw-ratio:${PHONE_FRAME_RATIO.landscape.toFixed(4)}`, '--cw-ratio:1.5000')
      .replace('aspect-ratio: var(--cw-ratio, 2.1667);', 'aspect-ratio: 1.5;')
    ratioCheck = runStaticChecks(regressedRatio)

    checkSink = []
    const regressedCamera = renderDevicePage({ designWidth: 960, designHeight: 640 })
      .replace('<div class="cw-camera" aria-hidden="true"><span class="cw-camera-lens"></span></div>', '')
    cameraCheck = runStaticChecks(regressedCamera)

    checkSink = []
    const regressedStage = renderDevicePage({ designWidth: 960, designHeight: 640 })
      .replace('<div class="cw-stage" id="cw-stage">', '<div class="cw-stage" id="cw-stage-removed">')
    stageCheck = runStaticChecks(regressedStage)

    // 桥接不拦主触点，是最隐蔽的回归：桌面上毫无症状，手机上摇杆才会锁错触点。
    checkSink = []
    const regressedBridge = renderDevicePage({ designWidth: 960, designHeight: 640 })
      .replace('event.stopImmediatePropagation();', '')
    bridgeCheck = runStaticChecks(regressedBridge)
  } finally {
    checkSink = checks
    console.log = quiet
  }

  check(
    'N1. negative control: reverting the shell ratio turns S12a red',
    ratioCheck.some(entry => entry.label.startsWith('S12a') && !entry.ok),
    `regressed ratio produced ${ratioCheck.filter(e => !e.ok).length} red checks`,
  )
  check(
    'N2. negative control: deleting the camera turns S12d red',
    cameraCheck.some(entry => entry.label.startsWith('S12d') && !entry.ok),
    `regressed camera produced ${cameraCheck.filter(e => !e.ok).length} red checks`,
  )
  check(
    'N3. negative control: removing the stage turns S12d red',
    stageCheck.some(entry => entry.label.startsWith('S12d') && !entry.ok),
    `regressed stage produced ${stageCheck.filter(e => !e.ok).length} red checks`,
  )
  check(
    'N5. negative control: dropping the bridge stop turns S6b red',
    bridgeCheck.some(entry => entry.label.startsWith('S6b') && !entry.ok),
    `regressed bridge produced ${bridgeCheck.filter(e => !e.ok).length} red checks`,
  )
  for (const [label, path] of [
    ['verify-live-device.mjs', join(here, 'verify-live-device.mjs')],
    ['src/preview/device.ts', join(pluginRoot, 'src', 'preview', 'device.ts')],
  ]) {
    check(
      `N4. ${label} is byte-identical after negative controls`,
      digest(path) === before.get(label),
      before.get(label),
    )
  }
}

// ------------------------------------------------------------------ main

async function main() {
  // The static layer needs no build, no browser and no port, so it can run while
  // another verification owns the preview port and the browser's debug socket.
  // Keeping it as a separate mode is what lets this script be useful in that
  // window instead of sitting idle.
  if (process.argv.includes('--static')) {
    runStaticChecks()
    runNegativeControls()
    summarize()
    return
  }

  console.log(`verify-live-device: build ${BUILD_DIR}`)
  if (!existsSync(join(BUILD_DIR, 'index.html'))) {
    console.error(`verify-live-device: no build at ${BUILD_DIR} (build the project first)`)
    process.exitCode = 1
    return
  }

  const executable = findBrowser()
  if (executable === null) {
    console.error('verify-live-device: no Edge or Chrome found')
    process.exitCode = 1
    return
  }
  console.log(`verify-live-device: browser ${executable}`)

  const { port, emit, subscriberCount, close, lan } = await startServer(BUILD_DIR)
  // A fresh profile per run: a reused one carries state from the previous run
  // (cookies, cached service workers) and makes failures non-reproducible.
  const profileDir = mkdtempSync(join(tmpdir(), 'cw-device-profile-'))
  const { child, wsUrl } = await launchBrowser(executable, profileDir)
  const cdp = await Cdp.attach(wsUrl)
  const pid = child.pid

  let sessionId = null
  let targetId = null

  try {
    const created = await cdp.send('Target.createTarget', { url: 'about:blank' })
    targetId = created.targetId
    sessionId = (await cdp.send('Target.attachToTarget', { targetId, flatten: true })).sessionId
    await cdp.send('Runtime.enable', {}, sessionId)
    await cdp.send('Page.enable', {}, sessionId)
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${port}/` }, sessionId)

    await waitForFrame(cdp, sessionId)
    await waitForEngine(cdp, sessionId, 'the engine inside the frame')

    // ---------------------------------------------------------------- 1. no on-screen keys

    const shell0 = await cdp.evaluate(sessionId, READ_SHELL)
    check('1. the shell draws no on-screen keys', shell0.keys.length === 0, `keys=${shell0.keys.join(',')}`)

    // ---------------------------------------------------------------- 1b. nothing over the game

    // 问的是浏览器，不是从标记里推断：屏幕按键曾经就是吞掉游戏输入的那一层。
    // 画面中心、四个角、摇杆锚点，最上层都必须是活动游戏帧。
    const stick = stickAnchor()
    const overlay = await cdp.evaluate(sessionId, overlayScript(stick))
    const covered = overlay.filter(point => !point.onGame)
    check(
      '1b. nothing is painted over the game',
      overlay.length === 6 && covered.length === 0,
      covered.length === 0 ? '6/6 points reach the active frame' : covered.map(point => `${point.fx},${point.fy} hits ${point.hit}`).join(', '),
    )

    // ---------------------------------------------------------------- 2. origin

    check(
      '2a. the game frame is same-origin with the shell',
      shell0.frameOrigin === shell0.topOrigin,
      `${shell0.frameOrigin} vs ${shell0.topOrigin}`,
    )
    check(
      '2b. the frame canvas is reachable from the shell',
      shell0.canvasReachable === true,
      `canvasReachable=${shell0.canvasReachable}`,
    )

    // ---------------------------------------------------------------- 3. keys reach the game

    const beforeUp = await cdp.evaluate(sessionId, READ_STATE)
    check('3a. the game exposes GameRoot state', beforeUp.found === true, `scene=${beforeUp.scene}`)

    // 先点一下壳自己的状态栏：要的是*壳*文档持有焦点而不是游戏帧，
    // 这样按键走的才是用户点完「刷新」之后那条转发路径。
    const status = await cdp.evaluate(sessionId, STATUS_RECT)
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: status.x, y: status.y, button: 'left', buttons: 1, clickCount: 1 }, sessionId)
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: status.x, y: status.y, button: 'left', buttons: 0, clickCount: 1 }, sessionId)
    const focus = await cdp.evaluate(sessionId, READ_FOCUS)
    check(
      '3b. the shell document holds the focus, not the game frame',
      focus.onGame === false,
      `activeElement=${focus.tag}`,
    )

    // 子弹数要看峰值而不是采样：子弹撞到第一块砖就没了，游戏每帧都会把死掉的滤掉，
    // 固定延时后读一次完全可能读到 0。
    const beforeFire = await cdp.evaluate(sessionId, READ_STATE)
    const baselineBullets = beforeFire.bullets ?? 0
    let peakBullets = baselineBullets
    await pressKey(cdp, sessionId, 'keyDown', 'KeyW', 'w', 87)
    await pressKey(cdp, sessionId, 'keyDown', 'Space', ' ', 32)
    for (let tick = 0; tick < 8; tick++) {
      await sleep(60)
      const reading = await cdp.evaluate(sessionId, READ_STATE)
      const seen = reading.bullets ?? 0
      if (seen > peakBullets) peakBullets = seen
    }
    await pressKey(cdp, sessionId, 'keyUp', 'Space', ' ', 32)
    await sleep(150)
    await pressKey(cdp, sessionId, 'keyUp', 'KeyW', 'w', 87)

    const afterHold = await cdp.evaluate(sessionId, READ_STATE)
    const holdDelta = (afterHold.playerY ?? 0) - (beforeUp.playerY ?? 0)
    check(
      '3c. holding W with the shell focused moves the tank up',
      holdDelta > 0,
      `y ${beforeUp.playerY} → ${afterHold.playerY} (Δ${holdDelta.toFixed(2)})`,
    )
    check(
      '3d. pressing Space with the shell focused spawns a bullet',
      peakBullets > baselineBullets,
      `bullets ${baselineBullets} → peak ${peakBullets} over 480ms`,
    )
    check(
      '3e. releasing the keys clears them in the game',
      afterHold.keys === 0,
      `held keys in game=${afterHold.keys}`,
    )

    // ---------------------------------------------------------------- 4. WASD → joystick

    // 摇杆是一次合成的鼠标拖动，所以在它经过的两个边界上验证：
    // 到达游戏画布的鼠标事件（测试侧监听），以及引擎由这些鼠标事件生成的触摸事件（`cc.input`）。
    const watching = await cdp.evaluate(sessionId, WATCH_INPUT)
    check('4a. the game canvas and cc.systemEvent are being watched', watching === true, String(watching))

    // 画布尺寸和日志一起读：期望坐标必须按事件派发那一刻的画布来算。
    await cdp.evaluate(sessionId, CLEAR_INPUT)
    await pressKey(cdp, sessionId, 'keyDown', 'KeyW', 'w', 87)
    const afterW = await cdp.evaluate(sessionId, READ_INPUT)
    const canvasSize = afterW.canvas
    const anchor = { x: stick.x * canvasSize.w, y: stick.y * canvasSize.h }
    const reach = stick.reach * Math.min(canvasSize.w, canvasSize.h)
    // 每个 CSS 像素对应多少 UI 单位：SHOW_ALL 把 960 宽的设计分辨率铺满画布。
    const uiScale = 960 / canvasSize.w
    const wantW = [['mousedown', anchor.x, anchor.y, 1], ['mousemove', anchor.x, anchor.y - reach, 1]]
    check(
      '4b. W presses the stick at the lower-left anchor and drags it up',
      samePoints(afterW.mouse, wantW),
      `${describe(afterW.mouse)}; want ${JSON.stringify(wantW)}; canvas ${JSON.stringify(canvasSize)}`,
    )
    // 期望位移从鼠标日志里读，而不是从锚点公式再算一遍：那样的话坐标取整会混进误差里。
    const [press, drag] = afterW.mouse
    check(
      '4c. the engine turns that drag into a touch that moves up by the same distance',
      afterW.touch.length === 2
        && afterW.touch[0].type === 'touch-start' && afterW.touch[1].type === 'touch-move'
        && Math.abs(afterW.touch[1].x - afterW.touch[0].x) < 0.5
        && Math.abs((afterW.touch[1].y - afterW.touch[0].y) - (press.y - drag.y) * uiScale) < 1,
      JSON.stringify(afterW.touch),
    )
    // 日志是累加的：每一步只比对上一步之后新增的行。
    await pressKey(cdp, sessionId, 'keyDown', 'KeyD', 'd', 68)
    const afterWD = await cdp.evaluate(sessionId, READ_INPUT)
    const diagonal = reach / Math.sqrt(2)
    const wantWD = [['mousemove', anchor.x + diagonal, anchor.y - diagonal, 1]]
    check(
      '4d. adding D steers diagonally without pressing again',
      samePoints(afterWD.mouse.slice(afterW.mouse.length), wantWD),
      `${describe(afterWD.mouse)}; want ${JSON.stringify(wantWD)}`,
    )
    await pressKey(cdp, sessionId, 'keyUp', 'KeyW', 'w', 87)
    const afterWUp = await cdp.evaluate(sessionId, READ_INPUT)
    const wantWUp = [['mousemove', anchor.x + reach, anchor.y, 1]]
    check(
      '4e. releasing W while D is held steers right',
      samePoints(afterWUp.mouse.slice(afterWD.mouse.length), wantWUp),
      `${describe(afterWUp.mouse)}; want ${JSON.stringify(wantWUp)}`,
    )
    await pressKey(cdp, sessionId, 'keyUp', 'KeyD', 'd', 68)
    const afterAllUp = await cdp.evaluate(sessionId, READ_INPUT)
    const wantAllUp = [['mouseup', anchor.x + reach, anchor.y, 0]]
    check(
      '4f. releasing the last key lifts the stick where it stood',
      samePoints(afterAllUp.mouse.slice(afterWUp.mouse.length), wantAllUp),
      `${describe(afterAllUp.mouse)}; want ${JSON.stringify(wantAllUp)}`,
    )
    check(
      '4g. the engine sees the touch end, and every synthesized touch carries id 0',
      afterAllUp.touch.at(-1)?.type === 'touch-end' && afterAllUp.touch.every(entry => entry.id === 0),
      JSON.stringify(afterAllUp.touch),
    )

    // ---------------------------------------------------------------- 5. touch → mouse

    // 点一下、双击窗口内原地再点一下、一次移动得太远不算点击的拖动，
    // 最后是第一根手指还按着时落下第二根手指。
    await cdp.evaluate(sessionId, CLEAR_INPUT)
    const touches = await cdp.evaluate(sessionId, touchScript([
      ['touchstart', 1, 0.5, 0.5], ['touchend', 1, 0.5, 0.5],
      ['touchstart', 1, 0.5, 0.5], ['touchend', 1, 0.5, 0.5],
      ['touchstart', 2, 0.3, 0.3], ['touchmove', 2, 0.4, 0.3], ['touchend', 2, 0.4, 0.3],
      ['touchstart', 3, 0.6, 0.6], ['touchstart', 4, 0.7, 0.7],
      ['touchmove', 4, 0.72, 0.7], ['touchend', 4, 0.72, 0.7], ['touchend', 3, 0.6, 0.6],
    ]))
    check('5a. the touch script ran against the canvas', touches.ok === true, JSON.stringify(touches.out ?? touches))
    const bridge = await cdp.evaluate(sessionId, READ_INPUT)
    const at = (fx, fy) => [fx * bridge.canvas.w, fy * bridge.canvas.h]
    const wantTap = [['mousedown', ...at(0.5, 0.5), 1], ['mouseup', ...at(0.5, 0.5), 0], ['click', ...at(0.5, 0.5), 0]]
    check(
      '5b. the first finger becomes a mouse: down, up, click',
      samePoints(bridge.mouse.slice(0, 3), wantTap),
      `${describe(bridge.mouse)}; want ${JSON.stringify(wantTap)}`,
    )
    check(
      '5c. the second tap in place becomes a double click',
      bridge.mouse[3]?.type === 'mousedown' && bridge.mouse[4]?.type === 'mouseup'
        && bridge.mouse[5]?.type === 'click' && bridge.mouse[5]?.detail === 2
        && bridge.mouse[6]?.type === 'dblclick' && bridge.mouse[6]?.detail === 2,
      describe(bridge.mouse),
    )
    const wantDrag = [['mousedown', ...at(0.3, 0.3), 1], ['mousemove', ...at(0.4, 0.3), 1], ['mouseup', ...at(0.4, 0.3), 0]]
    check(
      '5d. a drag becomes mousemove and lifts without a click',
      samePoints(bridge.mouse.slice(7, 10), wantDrag),
      `${describe(bridge.mouse)}; want ${JSON.stringify(wantDrag)}; canvas ${JSON.stringify(bridge.canvas)}`,
    )
    const wantSecond = [['mousedown', ...at(0.6, 0.6), 1], ['mouseup', ...at(0.6, 0.6), 0], ['click', ...at(0.6, 0.6), 0]]
    check(
      '5e. a later finger adds no mouse events; the first lifting still ends in a click',
      samePoints(bridge.mouse.slice(10), wantSecond) && bridge.mouse.length === 13,
      `${describe(bridge.mouse)}; want ${JSON.stringify(wantSecond)}`,
    )
    check(
      '5f. the engine receives each translated press as one simulated touch',
      bridge.touch.map(entry => entry.type).join(',')
        === 'touch-start,touch-end,touch-start,touch-end,touch-start,touch-move,touch-end,touch-start,touch-end'
        && bridge.touch.every(entry => entry.id === 0),
      JSON.stringify(bridge.touch),
    )
    check(
      '5g. the first finger never reaches canvas-level touch listeners; later fingers do',
      JSON.stringify(bridge.domTouch) === '["touchstart:4","touchmove:4","touchend:4"]',
      JSON.stringify(bridge.domTouch),
    )

    // ---------------------------------------------------------------- 6. real-device shell + letterbox

    const ratio = shell0.ratio
    const want = PHONE_FRAME_RATIO.landscape
    check(
      '6. the screen keeps the real-device landscape aspect ratio',
      ratio !== null && Math.abs(ratio - want) < 0.01,
      `${ratio === null ? 'null' : ratio.toFixed(4)} vs ${want.toFixed(4)}`,
    )
    const gameRatio = 960 / 640
    check(
      '6a. the game stage keeps the design ratio inside the letterbox',
      shell0.stageRatio !== null && Math.abs(shell0.stageRatio - gameRatio) < 0.01,
      `stage ${shell0.stageRatio === null ? 'null' : shell0.stageRatio.toFixed(4)} vs game ${gameRatio.toFixed(4)}`,
    )
    check(
      '6b. the stage is centred with equal letterbox margins',
      shell0.stageCentered === true && shell0.letterboxX !== null && Math.abs(shell0.letterboxX) >= -0.5,
      `centre offset=${shell0.centreOffset} letterboxX=${shell0.letterboxX === null ? 'null' : shell0.letterboxX.toFixed(2)}`,
    )
    check(
      '6d. the camera is visible, pass-through, and correctly placed in landscape',
      shell0.cameraVisible === true && shell0.cameraPointerEvents === 'none'
        && shell0.cameraWidth !== null && shell0.cameraWidth < 24
        && shell0.cameraHeight !== null && shell0.cameraHeight > 40
        && shell0.cameraLeftOffset !== null && shell0.cameraLeftOffset < 16,
      `visible=${shell0.cameraVisible} ${shell0.cameraWidth}x${shell0.cameraHeight} left=${shell0.cameraLeftOffset} pointer=${shell0.cameraPointerEvents}`,
    )
    const portraitSwitch = await cdp.evaluate(sessionId, SET_ORIENTATION('portrait'))
    await sleep(200)
    const shellPortrait = await cdp.evaluate(sessionId, READ_SHELL)
    check(
      '6c. portrait flips the shell ratio but not the game ratio',
      portraitSwitch.ok === true && shellPortrait.orientation === 'portrait'
        && shellPortrait.ratio !== null
        && Math.abs(shellPortrait.ratio - PHONE_FRAME_RATIO.portrait) < 0.01
        && shellPortrait.stageRatio !== null
        && Math.abs(shellPortrait.stageRatio - gameRatio) < 0.01
        && shellPortrait.stageCentered === true,
      `shell ${shellPortrait.ratio === null ? 'null' : shellPortrait.ratio.toFixed(4)} vs ${PHONE_FRAME_RATIO.portrait.toFixed(4)}; stage ${shellPortrait.stageRatio === null ? 'null' : shellPortrait.stageRatio.toFixed(4)}`,
    )
    check(
      '6d. the camera moves to a top-centred horizontal notch in portrait',
      shellPortrait.cameraVisible === true && shellPortrait.cameraHeight !== null
        && shellPortrait.cameraHeight < 34 && shellPortrait.cameraWidth !== null
        && shellPortrait.cameraWidth > 64 && shellPortrait.cameraCentredX !== null
        && shellPortrait.cameraCentredX < 1.5 && shellPortrait.cameraTopOffset !== null
        && shellPortrait.cameraTopOffset < 20,
      `${shellPortrait.cameraWidth}x${shellPortrait.cameraHeight} centreOffsetX=${shellPortrait.cameraCentredX} top=${shellPortrait.cameraTopOffset}`,
    )
    const overlayPortrait = await cdp.evaluate(sessionId, overlayScript(stick))
    check(
      '6d. nothing is painted over the game after rotation',
      overlayPortrait.length === 6 && overlayPortrait.every(point => point.onGame),
      `${overlayPortrait.filter(point => point.onGame).length}/6 points reach the active frame`,
    )
    const landscapeSwitch = await cdp.evaluate(sessionId, SET_ORIENTATION('landscape'))
    await sleep(200)
    const shellBack = await cdp.evaluate(sessionId, READ_SHELL)
    check(
      '6c. switching back restores the same landscape shell and stage',
      landscapeSwitch.ok === true && shellBack.ratio !== null
        && Math.abs(shellBack.ratio - want) < 0.01
        && shellBack.stageRatio !== null && Math.abs(shellBack.stageRatio - gameRatio) < 0.01
        && shellBack.stageCentered === true,
      `shell ${shellBack.ratio === null ? 'null' : shellBack.ratio.toFixed(4)} stage ${shellBack.stageRatio === null ? 'null' : shellBack.stageRatio.toFixed(4)}`,
    )

    // ---------------------------------------------------------------- 7. frames

    check(
      '7a. the SSE stream is connected',
      subscriberCount() > 0,
      `subscribers=${subscriberCount()}`,
    )

    for (let round = 1; round <= 3; round++) {
      emit('rebuilt', { type: 'rebuilt', at: Date.now() })
      // Wait past the cross-fade plus the blanking delay.
      await sleep(FADE_MS + 500)
      await waitForFrame(cdp, sessionId)
      await waitForEngine(cdp, sessionId, `the engine after rebuild ${round}`)
    }

    const shellAfter = await cdp.evaluate(sessionId, READ_SHELL)
    check(
      '7b. three rebuilds never leave more than two frames holding a document',
      shellAfter.framesWithSrc <= 2,
      `framesWithSrc=${shellAfter.framesWithSrc} of ${shellAfter.frameCount}`,
    )
    check(
      '7c. the swap actually happened (active slot flipped or reloaded)',
      shellAfter.activeSrc !== null && shellAfter.activeSrc !== shell0.activeSrc,
      `active slot ${shell0.activeSlot}→${shellAfter.activeSlot}, src ${shell0.activeSrc}→${shellAfter.activeSrc}`,
    )
    const stateAfterRebuild = await cdp.evaluate(sessionId, READ_STATE)
    check(
      '7d. the game is alive after three rebuilds',
      stateAfterRebuild.found === true,
      `scene=${stateAfterRebuild.scene}`,
    )

    // ---------------------------------------------------------------- 8. failure

    const beforeFail = await cdp.evaluate(sessionId, READ_SHELL)
    emit('failed', { type: 'failed', errorLine: 'TS2304: Cannot find name boom' })
    await sleep(600)
    const afterFail = await cdp.evaluate(sessionId, READ_SHELL)
    check(
      '8a. a failed build turns the status bar red',
      afterFail.statusState === 'failed' && (afterFail.statusText ?? '').includes('失败'),
      `state=${afterFail.statusState} text=${afterFail.statusText}`,
    )
    check(
      '8b. a failed build does not reload the frame',
      afterFail.activeSrc === beforeFail.activeSrc,
      `src ${beforeFail.activeSrc} → ${afterFail.activeSrc}`,
    )
    check(
      '8c. the error line is shown to the user',
      (afterFail.statusText ?? '').includes('TS2304'),
      `text=${afterFail.statusText}`,
    )

    // ---------------------------------------------------------------- P. phone link

    // The toolbar's 真机 button used to be a no-op that only set data-pending.
    // These assertions ask the browser what a user would see: a real link, a real
    // SVG element, and the server's own words when it refuses.
    const lanIdle = await cdp.evaluate(sessionId, READ_LAN)
    check(
      'P1. the phone-link panel starts hidden',
      lanIdle.hasPanel === true && lanIdle.state === null,
      `state=${lanIdle.state}`,
    )
    check(
      'P2. nothing is rendered before the first click',
      lanIdle.hasClose === true && lanIdle.hasSvg === false && lanIdle.linkText === '',
      `svg=${lanIdle.hasSvg} link="${lanIdle.linkText}"`,
    )

    await cdp.evaluate(sessionId, CLICK_DEVICE)
    await sleep(600)
    const lanOpen = await cdp.evaluate(sessionId, READ_LAN)
    check(
      'P3. clicking the phone button opens the link',
      lanOpen.state === 'open',
      `state=${lanOpen.state} title=${lanOpen.title}`,
    )
    check(
      'P4. the link is the URL the server handed out',
      lanOpen.linkText === lan.url && lanOpen.linkHref === lan.url,
      `text=${lanOpen.linkText}`,
    )
    check(
      'P5. the QR code is a real SVG path element, not a string',
      lanOpen.hasSvg === true && lanOpen.hasPath === true && lanOpen.pathD > 1000,
      `svg=${lanOpen.hasSvg} path=${lanOpen.hasPath} d.length=${lanOpen.pathD}`,
    )
    check(
      'P6. the viewBox matches the QR matrix size, not a hard-coded number',
      lanOpen.viewBox === expectedViewBox(lan.url),
      `viewBox=${lanOpen.viewBox} expected=${expectedViewBox(lan.url)} (matrix ${qrMatrix(lan.url).length} + 8)`,
    )
    check(
      'P7. the server was asked exactly once',
      lan.opens === 1,
      `opens=${lan.opens}`,
    )
    check(
      'P8. the button reports itself as pressed',
      lanOpen.pressed === 'true',
      `aria-pressed=${lanOpen.pressed}`,
    )

    // Snapshot the counters before driving the close path. Asserting deltas rather
    // than absolute totals keeps the check honest if the order of these blocks ever
    // changes: P13 dismisses a failed panel through closeLan(), which posts to
    // /lan/stop again, so a later `stops === 1` would be a false alarm rather than
    // a finding.
    const stopsBefore = lan.stops

    await cdp.evaluate(sessionId, CLICK_LAN_CLOSE)
    await sleep(600)
    const lanClosed = await cdp.evaluate(sessionId, READ_LAN)
    check(
      'P9. the panel close button takes the link down',
      lanClosed.state === null && lanClosed.hasSvg === false && lanClosed.linkText === '',
      `state=${lanClosed.state} svg=${lanClosed.hasSvg}`,
    )
    check(
      'P10. closing asked the server to stop serving',
      lan.stops === stopsBefore + 1,
      `stops ${stopsBefore} → ${lan.stops}`,
    )

    // A machine with no LAN address gets a 409 with a message the user can act on.
    // That branch cannot be produced on a healthy machine, so the flag on the test
    // server drives it; the response is still a real one from a real handler.
    lan.unavailable = true
    await cdp.evaluate(sessionId, CLICK_DEVICE)
    await sleep(600)
    const lanFailed = await cdp.evaluate(sessionId, READ_LAN)
    check(
      'P11. no LAN address shows the server message, not a generic failure',
      lanFailed.state === 'failed' && lanFailed.message.includes('No LAN IPv4 address'),
      `state=${lanFailed.state} message=${lanFailed.message}`,
    )
    check(
      'P12. the failure renders no QR code',
      lanFailed.hasSvg === false,
      `svg=${lanFailed.hasSvg}`,
    )
    lan.unavailable = false
    await cdp.evaluate(sessionId, CLICK_DEVICE)
    await sleep(600)
    const lanReset = await cdp.evaluate(sessionId, READ_LAN)
    check(
      'P13. the same button dismisses a failed panel',
      lanReset.state === null,
      `state=${lanReset.state}`,
    )

    // ---------------------------------------------------------------- screenshots

    // The build-failure assertions above deliberately left the status bar red.
    // Restore a normal state with a real rebuilt event so the screenshots show
    // the shell as a user actually sees it, not in an injected error state.
    emit('rebuilt', { type: 'rebuilt', at: Date.now() })
    await sleep(FADE_MS + 500)
    await waitForFrame(cdp, sessionId)
    await waitForEngine(cdp, sessionId, 'the engine before screenshots')
    await sleep(600)

    try {
      mkdirSync(ARTIFACTS, { recursive: true })
      const landscapeShot = await cdp.send('Page.captureScreenshot', { format: 'png' }, sessionId)
      writeFileSync(join(ARTIFACTS, 'device-shell-landscape.png'), Buffer.from(landscapeShot.data, 'base64'))
      console.log(`screenshot: ${join(ARTIFACTS, 'device-shell-landscape.png')}`)
      await cdp.evaluate(sessionId, SET_ORIENTATION('portrait'))
      await sleep(600)
      const portraitShot = await cdp.send('Page.captureScreenshot', { format: 'png' }, sessionId)
      writeFileSync(join(ARTIFACTS, 'device-shell-portrait.png'), Buffer.from(portraitShot.data, 'base64'))
      console.log(`screenshot: ${join(ARTIFACTS, 'device-shell-portrait.png')}`)
      await cdp.evaluate(sessionId, SET_ORIENTATION('landscape'))
    } catch (error) {
      check('screenshots written', false, String(error))
    }
  } finally {
    if (cdp !== null && targetId !== null) {
      await cdp.send('Target.closeTarget', { targetId }).catch(() => {})
    }
    cdp.close()
    try {
      child.kill()
    } catch {
      /* already gone */
    }
    await close()
    // Chrome writes asynchronously; a removal attempted while it is still
    // shutting down can leave a partial tree behind.
    await sleep(500)
    try {
      rmSync(profileDir, { recursive: true, force: true })
    } catch {
      /* the assertion below reports it */
    }
  }

  // ---------------------------------------------------------------- cleanup proof

  await sleep(500)
  check('9a. the browser process is gone', pid === undefined || !alive(pid), `pid=${pid}`)
  const stillListening = await new Promise(done => {
    const probe = createServer()
    probe.once('error', () => done(true))
    probe.listen(port, '127.0.0.1', () => probe.close(() => done(false)))
  })
  check('9b. the http port was released', stillListening === false, `port=${port}`)
  check(
    '9c. the browser profile directory was removed',
    !existsSync(profileDir),
    profileDir,
  )

  // ---------------------------------------------------------------- summary

  summarize()
}

main().catch(error => {
  console.error('verify-live-device failed:', error)
  process.exitCode = 1
})
