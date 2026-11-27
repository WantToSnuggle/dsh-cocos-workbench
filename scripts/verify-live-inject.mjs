/**
 * Independent verification for the touch-capability polyfill (`src/preview/inject.ts`).
 *
 * Two layers, both required:
 *
 * - **A — the pure function.** Placement, idempotency, and the "already declares
 *   touch" short circuit, asserted against hand-written HTML and against the real
 *   `index.html` from a web-mobile build.
 * - **B — a real browser.** A one-shot HTTP server serves that build with the
 *   polyfill applied to `index.html`; headless Edge is driven over a hand-written
 *   CDP client. The assertions are the ones that actually matter: the engine sees
 *   a touch surface, and a synthetic `TouchEvent` at `#GameCanvas` comes back
 *   consumed (`defaultPrevented === true`) on the injected page and unconsumed on
 *   the control page.
 *
 * Layer B is not a screenshot test: it reads `document.documentElement.ontouchstart`
 * and the `dispatchEvent` result out of the live page, so a polyfill that never
 * reached the engine, or reached it too late, fails instead of passing quietly.
 *
 * Cleanup is asserted, not assumed: the Edge process and the HTTP server are both
 * torn down in `finally`, and the script then proves the pid is gone and the port
 * refuses connections. A leaked browser or listener fails the run.
 *
 * Run with the DSH-bundled Node (the ABI the Cocos native modules are built for):
 *
 *     source scripts/env.sh && node24 scripts/verify-live-inject.mjs
 *
 * Overridable inputs:
 *
 *     COCOS_INJECT_BUILD_DIR   build output to serve (default: the MyCocos4Game web-mobile build)
 *     COCOS_INJECT_BROWSER     browser executable to use instead of PATH lookup
 *     COCOS_INJECT_BOOT_MS     how long to wait for the engine to boot (default 90000)
 *
 * @module dsh-cocos-workbench/scripts/verify-live-inject
 */

import { execFileSync, spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, extname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import { TOUCH_POLYFILL, injectTouchPolyfill } from '../lib/preview/inject.js'
import { contentTypeFor } from '../lib/preview/mime.js'

const here = dirname(fileURLToPath(import.meta.url))
const pluginRoot = resolve(here, '..')
const workspace = resolve(pluginRoot, '..')

/**
 * The build the browser layer serves.
 *
 * A fixture path, not a probe: the test needs a real Cocos build with an engine
 * bundle to boot, and this repository ships one. Overridable so the script is not
 * pinned to this machine's layout.
 */
const BUILD_DIR = process.env.COCOS_INJECT_BUILD_DIR ?? join(workspace, 'projects', 'MyCocos4Game', 'build', 'web-mobile')

/** How long the engine may take to boot in headless Edge before we give up. */
const BOOT_MS = Number(process.env.COCOS_INJECT_BOOT_MS ?? 90_000)

const checks = []
function check(label, ok, detail) {
  checks.push({ label, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail === undefined ? '' : ` — ${detail}`}`)
}

/**
 * Offset of the document's own first `<script>`, measured inside `injected`.
 *
 * `indexOf('<script')` cannot be used on the injected text: the polyfill is
 * itself a `<script>` tag, so the first match would be the polyfill, not the
 * document's script, and the ordering assertion would compare the polyfill
 * against itself. Instead take the original document from its first script to
 * the end — that whole tail survives injection verbatim — and locate it.
 *
 * @param original The document before injection.
 * @param injected The same document after injection.
 * @returns Offset of the original first script in `injected`, or -1 when the
 *   document has no script.
 */
function originalFirstScriptIn(original, injected) {
  const cut = original.toLowerCase().indexOf('<script')
  if (cut === -1) return -1
  return injected.indexOf(original.slice(cut))
}

// ─── A. the pure function ────────────────────────────────────────────────────

console.log('\n--- [A] injectTouchPolyfill ---\n')

check('the polyfill is a plain script tag with no attributes',
  TOUCH_POLYFILL.startsWith('<script>') && TOUCH_POLYFILL.endsWith('</script>')
    && !TOUCH_POLYFILL.includes(' src=') && !TOUCH_POLYFILL.includes(' type='),
  TOUCH_POLYFILL)

check('the polyfill is pure ASCII, so it cannot disturb document decoding',
  // eslint-disable-next-line no-control-regex
  /^[\x20-\x7e]*$/.test(TOUCH_POLYFILL), `${TOUCH_POLYFILL.length} chars`)

check('the polyfill only assigns when the property is missing',
  TOUCH_POLYFILL.includes('ontouchstart===undefined') && TOUCH_POLYFILL.includes('ontouchstart=null'),
  'guard + null assignment')

const SIMPLE = '<!DOCTYPE html>\n<html>\n<head>\n  <meta charset="utf-8">\n</head>\n<body></body>\n</html>'
const simpleOnce = injectTouchPolyfill(SIMPLE)

check('injection changes the document', simpleOnce !== SIMPLE, `${SIMPLE.length} -> ${simpleOnce.length} bytes`)

check('injection is idempotent (byte-identical on a second pass)',
  injectTouchPolyfill(simpleOnce) === simpleOnce,
  `${simpleOnce.length} bytes both times`)

check('injection is idempotent on a third pass too',
  injectTouchPolyfill(injectTouchPolyfill(simpleOnce)) === simpleOnce, 'stable')

const headAt = simpleOnce.toLowerCase().indexOf('<head>')
const polyfillAt = simpleOnce.indexOf(TOUCH_POLYFILL)
const metaAt = simpleOnce.toLowerCase().indexOf('<meta charset')
check('the polyfill lands after the <head> open tag',
  headAt !== -1 && polyfillAt > headAt, `head@${headAt} polyfill@${polyfillAt}`)
check('the polyfill lands before the first <meta>',
  metaAt === -1 || polyfillAt < metaAt, `polyfill@${polyfillAt} meta@${metaAt}`)

const WITH_SCRIPT = '<html><head><meta charset="utf-8"><script src="a.js"></script></head><body></body></html>'
const withScriptOnce = injectTouchPolyfill(WITH_SCRIPT)
const withScriptAt = originalFirstScriptIn(WITH_SCRIPT, withScriptOnce)
check('the polyfill lands before the first <script>',
  withScriptAt !== -1 && withScriptOnce.indexOf(TOUCH_POLYFILL) < withScriptAt,
  `polyfill@${withScriptOnce.indexOf(TOUCH_POLYFILL)} script@${withScriptAt}`)

const HEAD_WITH_ATTRS = '<html><head lang="en" data-x="1"><script src="a.js"></script></head><body></body></html>'
const attrsOnce = injectTouchPolyfill(HEAD_WITH_ATTRS)
check('a <head> with attributes is still matched',
  attrsOnce.includes(`data-x="1">${TOUCH_POLYFILL}`),
  attrsOnce.slice(0, 90))

const NO_HEAD = '<html><body><script src="a.js"></script></body></html>'
const noHeadOnce = injectTouchPolyfill(NO_HEAD)
const noHeadScriptAt = originalFirstScriptIn(NO_HEAD, noHeadOnce)
check('a document without <head> gets the polyfill at the very front',
  noHeadOnce.startsWith(TOUCH_POLYFILL), noHeadOnce.slice(0, 70))
check('the no-head path is still before every script',
  noHeadScriptAt !== -1 && noHeadOnce.indexOf(TOUCH_POLYFILL) < noHeadScriptAt,
  `polyfill@${noHeadOnce.indexOf(TOUCH_POLYFILL)} script@${noHeadScriptAt}`)

const SCRIPT_BEFORE_HEAD = '<html><script src="a.js"></script><head></head><body></body></html>'
const malformedOnce = injectTouchPolyfill(SCRIPT_BEFORE_HEAD)
check('malformed markup with a script before <head> is prepended, not inserted late',
  malformedOnce.startsWith(TOUCH_POLYFILL), malformedOnce.slice(0, 70))

const ALREADY = '<html><head><script>document.documentElement.ontouchstart=null;</script></head><body></body></html>'
check('a document that already declares ontouchstart is returned untouched',
  injectTouchPolyfill(ALREADY) === ALREADY, 'unchanged')

const ALREADY_ATTR = '<html ontouchstart=""><head></head><body></body></html>'
check('an authored ontouchstart attribute also suppresses injection',
  injectTouchPolyfill(ALREADY_ATTR) === ALREADY_ATTR, 'unchanged')

const EMPTY = ''
check('an empty document is handled without throwing',
  injectTouchPolyfill(EMPTY) === TOUCH_POLYFILL, 'polyfill only')

// The real build output is the input that matters.
const INDEX = join(BUILD_DIR, 'index.html')
const indexExists = existsSync(INDEX)
check('the fixture build index.html exists', indexExists, INDEX)

let realHtml = ''
let realOnce = ''
if (indexExists) {
  realHtml = readFileSync(INDEX, 'utf8')
  realOnce = injectTouchPolyfill(realHtml)
  check('the real build output is changed by the polyfill', realOnce !== realHtml,
    `${realHtml.length} -> ${realOnce.length} bytes`)
  check('the real build output contains the polyfill exactly once',
    realOnce.split(TOUCH_POLYFILL).length - 1 === 1, 'one occurrence')
  check('the real build output is idempotent',
    injectTouchPolyfill(realOnce) === realOnce, 'stable')
  const realScriptAt = originalFirstScriptIn(realHtml, realOnce)
  check('the real build output gets the polyfill before its first script',
    realScriptAt !== -1 && realOnce.indexOf(TOUCH_POLYFILL) < realScriptAt,
    `polyfill@${realOnce.indexOf(TOUCH_POLYFILL)} script@${realScriptAt}`)
  check('the polyfill precedes <meta charset> in the real build, so decoding is fixed first',
    realOnce.indexOf(TOUCH_POLYFILL) < realOnce.toLowerCase().indexOf('<meta charset'),
    `polyfill@${realOnce.indexOf(TOUCH_POLYFILL)} charset@${realOnce.toLowerCase().indexOf('<meta charset')}`)
}

// ─── B. a real browser ───────────────────────────────────────────────────────

console.log('\n--- [B] live page in headless Edge ---\n')

/**
 * Resolve a Chromium-family browser without pinning this machine's layout.
 *
 * An explicit `COCOS_INJECT_BROWSER` override wins. Otherwise probe the standard
 * Windows install roots, read from the environment rather than written out as
 * absolute paths, so the same script works on another machine with a different
 * drive layout or a per-user install. `where` is tried first because a browser
 * on `PATH` is the most portable answer of all, but Edge's application directory
 * is normally *not* on `PATH`, so the directory probes are the ones that fire.
 *
 * @returns Absolute path to a usable executable, or null.
 */
function findBrowser() {
  const override = process.env.COCOS_INJECT_BROWSER
  if (override !== undefined && existsSync(override)) return override

  for (const command of ['msedge.exe', 'chrome.exe']) {
    try {
      const out = execFileSync('where', [command], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      const first = out.split(/\r?\n/).map((line) => line.trim()).find((line) => line !== '' && existsSync(line))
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
  ].filter((root) => typeof root === 'string' && root !== '')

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

/** Serve one build directory, injecting the polyfill into `index.html` only. */
function startServer(root, inject) {
  const server = createServer((request, response) => {
    let pathname
    try {
      pathname = decodeURIComponent(new URL(request.url ?? '/', 'http://127.0.0.1').pathname)
    } catch {
      response.writeHead(400).end('bad request')
      return
    }
    if (pathname.endsWith('/')) pathname += 'index.html'
    const absolute = resolve(join(root, `.${pathname}`))
    const prefix = root.endsWith(sep) ? root : root + sep
    if (absolute !== root && !absolute.startsWith(prefix)) {
      response.writeHead(403).end('forbidden')
      return
    }
    if (!existsSync(absolute) || !statSync(absolute).isFile()) {
      response.writeHead(404).end('not found')
      return
    }
    const type = contentTypeFor(extname(absolute))
    if (inject && pathname === '/index.html') {
      const body = injectTouchPolyfill(readFileSync(absolute, 'utf8'))
      response.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' }).end(body)
      return
    }
    response.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' }).end(readFileSync(absolute))
  })
  return new Promise((done, fail) => {
    server.once('error', fail)
    server.listen(0, '127.0.0.1', () => done({ server, port: server.address().port }))
  })
}

/** Launch headless Edge and return its browser-level DevTools WebSocket URL. */
function launchBrowser(executable) {
  const child = spawn(executable, [
    '--headless=new',
    '--no-sandbox',
    '--enable-unsafe-swiftshader',
    '--use-angle=swiftshader',
    '--remote-debugging-port=0',
    '--user-data-dir=' + join(pluginRoot, '.qa-artifacts', 'cdp-inject-profile'),
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    '--window-size=900,600',
    'about:blank',
  ], { stdio: ['ignore', 'pipe', 'pipe'] })

  const stderr = []
  child.stderr.on('data', (chunk) => stderr.push(chunk.toString()))

  return new Promise((done, fail) => {
    const timer = setTimeout(() => fail(new Error(`no DevTools endpoint: ${stderr.join('').slice(-600)}`)), 25_000)
    const poll = () => {
      const match = /DevTools listening on (ws:\/\/\S+)/.exec(stderr.join(''))
      if (match) {
        clearTimeout(timer)
        done({ child, wsUrl: match[1] })
        return
      }
      if (child.exitCode !== null) {
        clearTimeout(timer)
        fail(new Error(`browser exited with ${child.exitCode}: ${stderr.join('').slice(-600)}`))
        return
      }
      setTimeout(poll, 120)
    }
    poll()
  })
}

/** Minimal CDP client: one browser socket, flattened sessions per page. */
class Cdp {
  #socket
  #nextId = 1
  #pending = new Map()
  #listeners = []

  constructor(socket) {
    this.#socket = socket
    socket.onmessage = (event) => {
      const message = JSON.parse(event.data)
      if (message.id !== undefined && this.#pending.has(message.id)) {
        const entry = this.#pending.get(message.id)
        this.#pending.delete(message.id)
        if (message.error !== undefined) entry.fail(new Error(JSON.stringify(message.error)))
        else entry.done(message.result)
        return
      }
      for (const listener of this.#listeners) listener(message)
    }
  }

  static async attach(wsUrl) {
    const socket = new WebSocket(wsUrl)
    await new Promise((done, fail) => {
      socket.onopen = done
      socket.onerror = () => fail(new Error(`CDP socket failed: ${wsUrl}`))
    })
    return new Cdp(socket)
  }

  send(method, params = {}, sessionId) {
    const id = this.#nextId++
    const promise = new Promise((done, fail) => this.#pending.set(id, { done, fail }))
    this.#socket.send(JSON.stringify({ id, method, params, ...(sessionId === undefined ? {} : { sessionId }) }))
    return promise
  }

  onMessage(listener) {
    this.#listeners.push(listener)
  }

  close() {
    try {
      this.#socket.close()
    } catch {
      /* already gone */
    }
  }
}

/**
 * The probe, evaluated inside the page.
 *
 * Waits for the engine's touch source to exist, then dispatches one synthetic
 * `touchstart` at `#GameCanvas`. `dispatchEvent` returns false when a listener
 * called `preventDefault`, and `defaultPrevented` says the same thing directly —
 * both are reported so the assertion cannot rest on one API's quirk.
 *
 * `Touch` objects with real coordinates are constructed because the engine's
 * handler reads `clientX`/`clientY` to build its own touch point; an event with
 * empty `changedTouches` would be rejected before `preventDefault` is reached and
 * the test would report a false negative.
 */
const PROBE = `(() => {
  const out = {
    hasCC: typeof window.cc !== 'undefined',
    hasCanvas: document.getElementById('GameCanvas') !== null,
    htmlTouch: typeof document.documentElement.ontouchstart,
    htmlTouchDefined: document.documentElement.ontouchstart !== undefined,
    maxTouchPoints: navigator.maxTouchPoints,
    polyfillPresent: document.documentElement.outerHTML.includes('ontouchstart===undefined'),
    scene: null,
    dispatched: false,
    defaultPrevented: null,
    dispatchReturned: null,
    error: null,
  };
  const cc = window.cc;
  if (cc && cc.director && typeof cc.director.getScene === 'function') {
    const scene = cc.director.getScene();
    out.scene = scene ? scene.name : null;
  }
  const canvas = document.getElementById('GameCanvas');
  if (!canvas) return out;
  try {
    const rect = canvas.getBoundingClientRect();
    const x = rect.left + Math.max(1, Math.round(rect.width / 2));
    const y = rect.top + Math.max(1, Math.round(rect.height / 2));
    const touch = new Touch({
      identifier: 1, target: canvas,
      clientX: x, clientY: y, pageX: x, pageY: y, screenX: x, screenY: y,
      radiusX: 1, radiusY: 1, force: 1,
    });
    const event = new TouchEvent('touchstart', {
      bubbles: true, cancelable: true, composed: true,
      touches: [touch], targetTouches: [touch], changedTouches: [touch],
    });
    out.dispatchReturned = canvas.dispatchEvent(event);
    out.defaultPrevented = event.defaultPrevented;
    out.dispatched = true;
  } catch (error) {
    out.error = String(error && error.message ? error.message : error);
  }
  return out;
})()`

/**
 * Open `url` in a fresh tab, wait for the engine, run the probe, close the tab.
 *
 * `touch` turns on CDP touch emulation, which is how a real touch device is
 * simulated: it is what makes the browser itself report a touch surface, so the
 * "the polyfill changes nothing on a phone" assertion is meaningful.
 */
async function probePage(cdp, url, touch) {
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' })
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true })
  try {
    await cdp.send('Runtime.enable', {}, sessionId)
    await cdp.send('Page.enable', {}, sessionId)
    if (touch) {
      await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 }, sessionId)
      await cdp.send('Emulation.setUserAgentOverride', {
        userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36',
      }, sessionId)
    }
    await cdp.send('Page.navigate', { url }, sessionId)

    const deadline = Date.now() + BOOT_MS
    let booted = false
    while (Date.now() < deadline) {
      const state = await cdp.send('Runtime.evaluate', {
        expression: 'Boolean(window.cc && window.cc.director && window.cc.director.getScene && window.cc.director.getScene())',
        returnByValue: true,
      }, sessionId)
      if (state.result.value === true) {
        booted = true
        break
      }
      await new Promise((done) => setTimeout(done, 400))
    }

    const probed = await cdp.send('Runtime.evaluate', {
      expression: PROBE,
      returnByValue: true,
      awaitPromise: true,
    }, sessionId)
    if (probed.exceptionDetails !== undefined) {
      throw new Error(probed.exceptionDetails.text ?? 'probe threw')
    }
    return { booted, ...probed.result.value }
  } finally {
    await cdp.send('Target.closeTarget', { targetId }).catch(() => {})
  }
}

/** True while the pid still exists. */
function isAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** Kill a whole process tree; `child.kill()` leaves renderer children behind. */
function killTree(pid) {
  try {
    execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' })
  } catch {
    /* already gone */
  }
}

/** Can something still connect to this port? */
async function portAnswers(port) {
  try {
    await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(1500) })
    return true
  } catch {
    return false
  }
}

const executable = findBrowser()
check('a browser is available without pinning an install path', executable !== null,
  executable ?? 'none of msedge.exe / chrome.exe on PATH')

let injectedServer
let controlServer
let browser
let cdp
let browserPid = null

if (executable !== null && indexExists) {
  try {
    injectedServer = await startServer(BUILD_DIR, true)
    controlServer = await startServer(BUILD_DIR, false)
    console.log(`  [server] injected on ${injectedServer.port}, control on ${controlServer.port}`)

    const injectedIndex = await (await fetch(`http://127.0.0.1:${injectedServer.port}/index.html`)).text()
    check('the injected server really rewrites index.html', injectedIndex.includes(TOUCH_POLYFILL), 'polyfill in body')
    const controlIndex = await (await fetch(`http://127.0.0.1:${controlServer.port}/index.html`)).text()
    check('the control server serves the build untouched', !controlIndex.includes(TOUCH_POLYFILL), 'no polyfill')

    browser = await launchBrowser(executable)
    browserPid = browser.child.pid
    cdp = await Cdp.attach(browser.wsUrl)
    console.log(`  [browser] pid ${browserPid}`)

    // --- the page under test ---
    const injected = await probePage(cdp, `http://127.0.0.1:${injectedServer.port}/`, false)
    console.log(`  [injected] ${JSON.stringify(injected)}`)
    check('the engine booted on the injected page', injected.booted === true, `scene ${injected.scene}`)
    check('the injected page has #GameCanvas', injected.hasCanvas === true, 'canvas present')
    check('the polyfill reached the document', injected.polyfillPresent === true, 'script present in outerHTML')
    check('document.documentElement.ontouchstart is defined on the injected page',
      injected.htmlTouchDefined === true, `typeof ${injected.htmlTouch}`)
    check('the synthetic TouchEvent reached the canvas', injected.dispatched === true,
      injected.error ?? 'dispatched')
    check('the engine consumed the synthetic TouchEvent (defaultPrevented === true)',
      injected.defaultPrevented === true, String(injected.defaultPrevented))
    check('dispatchEvent also reports the event as consumed',
      injected.dispatchReturned === false, String(injected.dispatchReturned))

    // --- the control page ---
    const control = await probePage(cdp, `http://127.0.0.1:${controlServer.port}/`, false)
    console.log(`  [control] ${JSON.stringify(control)}`)
    check('the engine booted on the control page', control.booted === true, `scene ${control.scene}`)
    check('the control page does NOT have the polyfill', control.polyfillPresent === false, 'absent')
    check('document.documentElement.ontouchstart is undefined on the control page',
      control.htmlTouchDefined === false, `typeof ${control.htmlTouch}`)
    check('the synthetic TouchEvent reached the canvas on the control page',
      control.dispatched === true, control.error ?? 'dispatched')
    check('the engine did NOT consume it (defaultPrevented === false)',
      control.defaultPrevented === false, String(control.defaultPrevented))

    // --- a touch device, simulated ---
    const touchInjected = await probePage(cdp, `http://127.0.0.1:${injectedServer.port}/`, true)
    const touchControl = await probePage(cdp, `http://127.0.0.1:${controlServer.port}/`, true)
    console.log(`  [touch injected] ${JSON.stringify(touchInjected)}`)
    console.log(`  [touch control]  ${JSON.stringify(touchControl)}`)

    check('touch emulation gives the browser a real touch surface',
      touchControl.maxTouchPoints > 0, `${touchControl.maxTouchPoints} points`)
    check('the polyfill does not change navigator.maxTouchPoints',
      touchInjected.maxTouchPoints === touchControl.maxTouchPoints,
      `${touchInjected.maxTouchPoints} vs ${touchControl.maxTouchPoints}`)
    check('the polyfill does not overwrite an already-present ontouchstart',
      touchInjected.htmlTouchDefined === touchControl.htmlTouchDefined
        && touchInjected.htmlTouch === touchControl.htmlTouch,
      `${touchInjected.htmlTouch} vs ${touchControl.htmlTouch}`)
    check('the engine consumes touch on the emulated device either way',
      touchInjected.defaultPrevented === true && touchControl.defaultPrevented === true,
      `${touchInjected.defaultPrevented} / ${touchControl.defaultPrevented}`)
  } catch (error) {
    check('the browser layer ran to completion', false, String(error?.message ?? error))
  } finally {
    if (cdp !== undefined) cdp.close()
    if (browser !== undefined) killTree(browser.child.pid)
    for (const server of [injectedServer, controlServer]) {
      if (server !== undefined) await new Promise((done) => server.server.close(done))
    }
  }
} else if (executable === null) {
  check('the browser layer was skipped', false, 'no browser executable found')
} else {
  check('the browser layer was skipped', false, `no build at ${BUILD_DIR}`)
}

// ─── C. cleanup ──────────────────────────────────────────────────────────────

console.log('\n--- [C] cleanup ---\n')

if (browserPid !== null) {
  await new Promise((done) => setTimeout(done, 1200))
  check('the browser process is gone', isAlive(browserPid) === false, `pid ${browserPid}`)
} else {
  check('no browser process was left running', true, 'never started')
}

for (const [name, server] of [['injected', injectedServer], ['control', controlServer]]) {
  if (server === undefined) continue
  check(`the ${name} http server no longer answers on port ${server.port}`,
    (await portAnswers(server.port)) === false, `port ${server.port}`)
}

// ─── summary ─────────────────────────────────────────────────────────────────

const failed = checks.filter((entry) => !entry.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`)
if (failed.length > 0) {
  for (const entry of failed) console.log(`  FAILED: ${entry.label}`)
  process.exitCode = 1
}
