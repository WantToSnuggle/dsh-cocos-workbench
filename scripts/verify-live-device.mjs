/**
 * Independent verification for the phone-shell page (`src/preview/device.ts`).
 *
 * ## Why a real browser, and why real game state
 *
 * The shell's whole job is to make a keyboard-only Cocos build playable by
 * synthesising `KeyboardEvent`s into an iframe's canvas. None of that can be
 * proven from the HTML string: whether the synthetic event actually reaches the
 * engine, whether the game moved, whether a bullet spawned — those are properties
 * of a live page. So this script boots headless Edge over a hand-written CDP
 * client, serves the shell and a real build from one throwaway origin, and reads
 * the *game's own* fields out of the page:
 *
 *     cc.director.getScene() → walk children → getComponent('GameRoot')
 *         → root.player.y, root.bullets.length
 *
 * A shell that renders perfectly but dispatches at the wrong target fails
 * assertion 3 instead of passing quietly.
 *
 * ## The control that makes assertion 5 meaningful
 *
 * "Holding ▲ moves further than tapping ▲" is trivially true if the tap does
 * nothing. So the tap measurement is taken over the same 600 ms window with the
 * key released, and the assertion compares displacement, not presence: a shell
 * that only fires one `keydown` per press still passes, a shell that never
 * repeats still fails, and a shell that does nothing fails the tap check too.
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
import { FADE_MS, PHONE_FRAME_RATIO, REPEAT_INTERVAL_MS, renderDevicePage } from '../lib/preview/device.js'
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
 * Ask the browser which element is really under each key's centre.
 *
 * This is the question a finger asks, and it is the one question the pointer
 * assertions below cannot ask: they call `dispatchEvent` on the button itself,
 * which skips hit testing entirely. That is exactly how the fire button came to
 * cover the upper-right of the d-pad — every dispatch-based assertion stayed
 * green while a real press on "up" fired a bullet. So the hit test is asserted
 * separately, against the browser's own answer.
 */
const READ_HITS = `(() => {
  const nodes = Array.from(document.querySelectorAll('[data-k]'));
  const rows = nodes.map(node => {
    const code = node.getAttribute('data-k');
    const rect = node.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const hit = document.elementFromPoint(cx, cy);
    const owner = hit === null ? null : hit.closest('[data-k]');
    return {
      code,
      cx: Math.round(cx),
      cy: Math.round(cy),
      w: Math.round(rect.width),
      h: Math.round(rect.height),
      hitTag: hit === null ? null : hit.tagName,
      hitKey: owner === null ? null : owner.getAttribute('data-k'),
    };
  });
  const boxes = nodes.map(node => ({ code: node.getAttribute('data-k'), rect: node.getBoundingClientRect() }));
  const intrusions = [];
  for (const row of rows) {
    for (const box of boxes) {
      if (box.code === row.code) continue;
      const r = box.rect;
      if (row.cx >= r.left && row.cx <= r.right && row.cy >= r.top && row.cy <= r.bottom) {
        intrusions.push(row.code + ' centre inside ' + box.code);
      }
    }
  }
  return { rows, intrusions };
})()`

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

/** Hold or tap one virtual key by driving real pointer events at the button. */
function pointerScript(code, phase) {
  return `(() => {
    const button = document.querySelector('[data-k="${code}"]');
    if (button === null) return { ok: false, why: 'no button' };
    const rect = button.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    const type = ${JSON.stringify(phase)};
    const event = new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      composed: true,
      pointerId: 1,
      pointerType: 'mouse',
      isPrimary: true,
      clientX: x,
      clientY: y,
      buttons: type === 'pointerup' ? 0 : 1,
    });
    const returned = button.dispatchEvent(event);
    return { ok: true, returned, defaultPrevented: event.defaultPrevented };
  })()`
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
 * Index of the `</div>` that closes the `<div` starting at `start`.
 *
 * Keys are `<div>`s too, so the closing tag of the d-pad can only be found by
 * tracking nesting depth; `indexOf('</div>')` would stop at the first key and
 * report a fire button that sits inside the d-pad as if it were outside.
 */
function matchingCloseDiv(html, start) {
  const tag = /<\/?div\b/gi
  tag.lastIndex = start
  let depth = 0
  let match
  while ((match = tag.exec(html)) !== null) {
    if (match[0][1] === '/') {
      depth -= 1
      if (depth === 0) return match.index
    } else {
      depth += 1
    }
  }
  return -1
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

/**
 * Assertions that need no browser.
 *
 * These are not a substitute for the browser layer — they cannot prove a key
 * press reaches the engine. What they do prove is that the generated page
 * *contains the mechanism*: the dispatch target, the repeat timer, the three
 * pointer events, the two frames, the SSE subscription. A page whose comments
 * describe all of that but whose code does not implement it fails here, which
 * makes the browser layer's failures interpretable.
 */
function runStaticChecks(zhOverride) {
  const zh = zhOverride ?? renderDevicePage({ designWidth: 960, designHeight: 640 })
  const en = renderDevicePage({ designWidth: 960, designHeight: 640, locale: 'en' })
  const script = inlineScript(zh)

  check('S1. the page is one self-contained document with one inline script', script !== '', `script chars=${script.length}`)

  // --- keys ---------------------------------------------------------------
  //
  // Scoped to elements, not to the whole document: the stylesheet also mentions
  // `[data-k="KeyW"]` to position each button, and a document-wide match would
  // count those selectors as keys.

  const keyDivs = [...zh.matchAll(/<div[^>]*\bdata-k="([^"]+)"/g)].map(match => match[1])
  check(
    'S2. five virtual keys are emitted, in dpad order',
    keyDivs.join(',') === 'KeyW,KeyA,KeyS,KeyD,Space',
    keyDivs.join(','),
  )
  check(
    'S3. the design-document attribute name is emitted too',
    [...zh.matchAll(/<div[^>]*\bdata-key="([^"]+)"/g)].map(match => match[1]).join(',') === 'KeyW,KeyA,KeyS,KeyD,Space',
    'data-key present on all five',
  )

  // --- layout: the fire button lives beside the d-pad, never on top of it --
  //
  // Positioned with `left`/`top` it would inherit the d-pad's 132x132 box and
  // its 72x72 circle would cover ▲. `position: relative` plus flex placement
  // keeps it a sibling, which is what the live hit test in 1b then confirms.

  const style = /<style>([\s\S]*?)<\/style>/.exec(zh)?.[1] ?? ''
  const fireBlock = /\n\.cw-fire \{([\s\S]*?)\n\}/.exec(style)?.[1] ?? ''
  check(
    'S5b. the fire button is laid out beside the d-pad, not absolutely inside it',
    fireBlock.includes('position: relative') && !/\bleft\s*:/.test(fireBlock) && !/\btop\s*:/.test(fireBlock),
    `block chars=${fireBlock.length} relative=${fireBlock.includes('position: relative')}`,
  )
  // The markup half of the same claim: the d-pad element is closed before the
  // fire button starts, so the circle is a sibling of the d-pad, not a child.
  // Scoped to the body: the stylesheet also mentions `.cw-fire`, and a
  // document-wide indexOf would find the rule before the element. The d-pad's
  // own closing tag is found by counting nesting, because every key is itself a
  // <div> — a plain indexOf('</div>') matches the first key and proves nothing.
  const bodyHtml = /<body>([\s\S]*)<\/body>/.exec(zh)?.[1] ?? ''
  const dpadStart = bodyHtml.indexOf('<div class="cw-dpad">')
  const dpadClose = dpadStart === -1 ? -1 : matchingCloseDiv(bodyHtml, dpadStart)
  const fireAt = bodyHtml.indexOf('cw-key cw-fire')
  check(
    'S5c. the fire button is rendered outside the d-pad element',
    dpadClose !== -1 && fireAt > dpadClose,
    `dpad@${dpadStart} closes@${dpadClose} fire@${fireAt}`,
  )

  // --- pointer plumbing ---------------------------------------------------

  const downHandler = /key\.addEventListener\("pointerdown", function \(event\) \{([\s\S]*?)\n  \}\);/.exec(script)?.[1] ?? ''
  check(
    'S4. pointerdown cancels the default so the page cannot scroll under the key',
    downHandler.includes('preventDefault'),
    `handler chars=${downHandler.length}`,
  )
  check(
    'S5. all three pointer events are wired',
    ['pointerdown', 'pointerup', 'pointercancel'].every(name => script.includes(`addEventListener("${name}"`)),
    ['pointerdown', 'pointerup', 'pointercancel'].filter(n => !script.includes(`addEventListener("${n}"`)).join(',') || 'all three',
  )

  // --- dispatch target ----------------------------------------------------

  const dispatch = functionBody(script, 'dispatchKey')
  check(
    'S6a. the dispatch target is the frame document, not this one',
    dispatch.includes('contentDocument'),
    `dispatchKey chars=${dispatch.length}`,
  )
  check(
    'S6b. the dispatch target is the canvas by id',
    dispatch.includes('getElementById("GameCanvas")'),
    'getElementById("GameCanvas") inside dispatchKey',
  )
  check(
    'S6c. the event is a real KeyboardEvent carrying the code',
    dispatch.includes('new KeyboardEvent(') && dispatch.includes('code: code'),
    'new KeyboardEvent with code',
  )
  check(
    'S6d. the repeat flag is passed through',
    dispatch.includes('repeat: repeat === true'),
    'repeat: repeat === true',
  )

  // --- hold / release -----------------------------------------------------

  const press = functionBody(script, 'press')
  check(
    'S7a. holding starts a repeat timer at the configured interval',
    press.includes('setInterval') && press.includes('CONFIG.repeatMs'),
    `press chars=${press.length}`,
  )
  check(
    'S7b. the repeat is a keydown, not a keyup',
    press.includes('dispatchKey(code, "keydown", true)'),
    'repeat dispatches keydown with repeat=true',
  )
  const release = functionBody(script, 'release')
  check(
    'S7c. releasing clears the timer before sending keyup',
    release.includes('clearInterval') && release.indexOf('clearInterval') < release.indexOf('keyup'),
    `release chars=${release.length}`,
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
  // The letterbox stage and the camera must be real DOM siblings inside the
  // screen, in that order: stage first (behind), camera next, pad last.
  const shellBody = /<div class="cw-shell"[^>]*>([\s\S]*?)<div class="cw-lan"/.exec(zh)?.[1] ?? ''
  const stageAt = shellBody.indexOf('id="cw-stage"')
  const cameraAt = shellBody.indexOf('class="cw-camera"')
  const padAt = shellBody.indexOf('class="cw-pad"')
  check(
    'S12d. the letterbox stage and camera exist in the right DOM order',
    stageAt >= 0 && cameraAt > stageAt && padAt > cameraAt,
    `stage@${stageAt} camera@${cameraAt} pad@${padAt}`,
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

    // ---------------------------------------------------------------- 1. keys

    const shell0 = await cdp.evaluate(sessionId, READ_SHELL)
    const expectedKeys = ['KeyW', 'KeyA', 'KeyS', 'KeyD', 'Space']
    const missing = expectedKeys.filter(code => !shell0.keys.includes(code))
    check('1. the page offers all five virtual keys', missing.length === 0, `keys=${shell0.keys.join(',')}`)

    // ---------------------------------------------------------------- 1b. hit testing

    // The pointer assertions further down dispatch straight at the button, so
    // they pass even when another element is painted on top of it. A finger is
    // not that forgiving: it hits whatever is topmost at that coordinate. This
    // pair is the regression guard for a real defect where the 72x72 fire
    // circle sat inside the 132x132 d-pad box and swallowed 6 of 9 sample points
    // over ▲, so pressing "up" fired a bullet.
    const hits = await cdp.evaluate(sessionId, READ_HITS)
    const wrongOwner = hits.rows.filter(row => row.hitKey !== row.code)
    check(
      '1b. every virtual key owns its own centre point',
      wrongOwner.length === 0,
      wrongOwner.length === 0
        ? hits.rows.map(row => `${row.code}@${row.cx},${row.cy} ${row.w}x${row.h}`).join(' | ')
        : wrongOwner.map(row => `${row.code} centre hits ${row.hitKey ?? row.hitTag}`).join(', '),
    )
    check(
      '1c. no key centre falls inside another key',
      hits.intrusions.length === 0,
      hits.intrusions.length === 0 ? 'no overlap' : hits.intrusions.join(', '),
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

    // ---------------------------------------------------------------- 3. tap up

    const beforeUp = await cdp.evaluate(sessionId, READ_STATE)
    check('3a. the game exposes GameRoot state', beforeUp.found === true, `scene=${beforeUp.scene}`)

    const downUp = await cdp.evaluate(sessionId, pointerScript('KeyW', 'pointerdown'))
    check(
      '3b. pointerdown is consumed by the shell',
      downUp.ok === true && downUp.defaultPrevented === true,
      `returned=${downUp.returned} defaultPrevented=${downUp.defaultPrevented}`,
    )
    await sleep(150)
    await cdp.evaluate(sessionId, pointerScript('KeyW', 'pointerup'))

    const afterTap = await cdp.evaluate(sessionId, READ_STATE)
    const tapDelta = (afterTap.playerY ?? 0) - (beforeUp.playerY ?? 0)
    check(
      '3c. tapping ▲ moves the tank up',
      tapDelta > 0,
      `y ${beforeUp.playerY} → ${afterTap.playerY} (Δ${tapDelta.toFixed(2)})`,
    )

    // ---------------------------------------------------------------- 4. fire

    // Watched, not sampled. A bullet dies on the first brick it meets and the
    // game filters dead bullets every frame, so a single reading after a fixed
    // delay can legitimately see zero. The peak over the window answers the
    // question the assertion asks: did pressing ● create one.
    const beforeFire = await cdp.evaluate(sessionId, READ_STATE)
    const baselineBullets = beforeFire.bullets ?? 0
    let peakBullets = baselineBullets
    await cdp.evaluate(sessionId, pointerScript('Space', 'pointerdown'))
    for (let tick = 0; tick < 8; tick++) {
      await sleep(60)
      const reading = await cdp.evaluate(sessionId, READ_STATE)
      const seen = reading.bullets ?? 0
      if (seen > peakBullets) peakBullets = seen
    }
    await cdp.evaluate(sessionId, pointerScript('Space', 'pointerup'))
    check(
      '4. tapping ● spawns a bullet',
      peakBullets > baselineBullets,
      `bullets ${baselineBullets} → peak ${peakBullets} over 480ms`,
    )

    // ---------------------------------------------------------------- 5. hold

    // Instrument the frame's canvas from the test side, so "repeat" is counted
    // rather than inferred from displacement. The listener is added by the test,
    // not by the page: the page under test stays the shipped one.
    await cdp.evaluate(sessionId, `(() => {
      const active = document.querySelector('.cw-frame[data-active="true"]');
      const doc = active === null ? null : active.contentDocument;
      const canvas = doc === null ? null : doc.getElementById('GameCanvas');
      if (canvas === null) return false;
      window.__cwKeyLog = { down: 0, repeat: 0, up: 0 };
      canvas.addEventListener('keydown', event => {
        window.__cwKeyLog.down += 1;
        if (event.repeat === true) window.__cwKeyLog.repeat += 1;
      }, true);
      canvas.addEventListener('keyup', () => { window.__cwKeyLog.up += 1; }, true);
      return true;
    })()`)

    // Same 600 ms window as the tap measurement above, so the comparison is
    // "one keydown vs many" rather than "a long press vs a short one".
    const beforeHold = await cdp.evaluate(sessionId, READ_STATE)
    await cdp.evaluate(sessionId, pointerScript('KeyW', 'pointerdown'))
    await sleep(600)
    await cdp.evaluate(sessionId, pointerScript('KeyW', 'pointerup'))
    const afterHold = await cdp.evaluate(sessionId, READ_STATE)
    const holdDelta = (afterHold.playerY ?? 0) - (beforeHold.playerY ?? 0)
    check(
      '5a. holding ▲ moves the tank',
      holdDelta > 0,
      `y ${beforeHold.playerY} → ${afterHold.playerY} (Δ${holdDelta.toFixed(2)})`,
    )
    const keyLog = await cdp.evaluate(sessionId, 'window.__cwKeyLog ?? null')
    // 600 ms at 100 ms per repeat is 5–6 repeats; the floor of 3 leaves room for
    // a slow first frame without letting a shell that never repeats pass.
    check(
      '5b. holding repeats the keydown with repeat:true',
      keyLog !== null && keyLog.repeat >= 3,
      `down=${keyLog === null ? 'null' : keyLog.down} repeat=${keyLog === null ? 'null' : keyLog.repeat} up=${keyLog === null ? 'null' : keyLog.up}`,
    )
    const referenceDelta = Math.abs(tapDelta) > 0.01 ? Math.abs(tapDelta) : 1
    check(
      '5c. holding moves further than a single press',
      holdDelta > referenceDelta,
      `hold Δ${holdDelta.toFixed(2)} vs press Δ${tapDelta.toFixed(2)} (repeat every ${REPEAT_INTERVAL_MS}ms)`,
    )
    const keysAfterRelease = await cdp.evaluate(sessionId, READ_STATE)
    check(
      '5d. releasing the key clears it in the game',
      keysAfterRelease.keys === 0,
      `held keys in game=${keysAfterRelease.keys}`,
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
        && shell0.cameraRightOffset !== null && shell0.cameraRightOffset < 16,
      `visible=${shell0.cameraVisible} ${shell0.cameraWidth}x${shell0.cameraHeight} right=${shell0.cameraRightOffset} pointer=${shell0.cameraPointerEvents}`,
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
      '6d. the camera moves to a top-left horizontal notch in portrait',
      shellPortrait.cameraVisible === true && shellPortrait.cameraHeight !== null
        && shellPortrait.cameraHeight < 34 && shellPortrait.cameraWidth !== null
        && shellPortrait.cameraWidth > 64 && shellPortrait.cameraLeftOffset !== null
        && shellPortrait.cameraLeftOffset < 20 && shellPortrait.cameraTopOffset !== null
        && shellPortrait.cameraTopOffset < 20,
      `${shellPortrait.cameraWidth}x${shellPortrait.cameraHeight} left=${shellPortrait.cameraLeftOffset} top=${shellPortrait.cameraTopOffset}`,
    )
    const hitsPortrait = await cdp.evaluate(sessionId, READ_HITS)
    check(
      '6d. the camera never steals a virtual key press after rotation',
      hitsPortrait.rows.every(row => row.hitKey === row.code) && hitsPortrait.intrusions.length === 0,
      `wrong owners=${hitsPortrait.rows.filter(row => row.hitKey !== row.code).length}`,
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
