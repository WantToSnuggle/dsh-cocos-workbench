/**
 * Root-cause probe: does the Cocos build run inside an iframe?
 *
 * The observations to explain (env-engineer, same build, same preview process):
 *
 *   a. workbench iframe : canvas 1296x150, inited=true, paused=true, scene=null, all black
 *   b. direct           : canvas 1576x874, paused=false, renders fully
 *   c. hand-made iframe : canvas null for 28 s
 *   d. workbench flexed : iframe becomes 1296x754, child still 150px + paused
 *
 * Four candidate causes, each measured on its own:
 *
 *   1. Layout. An <iframe> with no CSS height is 150px tall by default. The
 *      engine sizes its canvas from the viewport, so a 150px frame yields a
 *      150px canvas. Fixable with CSS.
 *   2. Measurement artifact. A cross-origin parent cannot read
 *      `iframe.contentDocument`; it is null even when the child is healthy.
 *      "canvas null" then means "I cannot look inside", not "no canvas". CDP
 *      reads the child frame with browser privilege, so it sees the truth.
 *   3. Sandbox. `sandbox` without `allow-same-origin` gives the child an opaque
 *      origin, which breaks storage access and hides it from the parent.
 *   4. Visibility. Cocos pauses on `visibilitychange`; an iframe inherits the
 *      top-level page's `document.hidden`. A background tab pauses every child
 *      without anything being wrong with iframes.
 *
 * Render evidence is `getTotalFrames()` growing over time, not a pixel read:
 * a WebGL canvas without `preserveDrawingBuffer` reads back black through
 * `drawImage`, so pixel sampling would libel a working renderer.
 *
 * Run: node24 scripts/probe-iframe.mjs
 */

import { spawn } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { createServer } from 'node:http'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = resolve(HERE, '..')
const BUILD_ROOT = process.env.PROBE_BUILD_ROOT
  ?? join(PLUGIN_ROOT, '..', 'projects', 'MyCocos4Game', 'build', 'web-mobile')
const SETTLE_MS = Number(process.env.PROBE_SETTLE_MS ?? 22_000)

const log = (...args) => console.log(...args)

// ---------------------------------------------------------------------------
// Static server: the build, plus generated parent pages on the same origin.
// ---------------------------------------------------------------------------

/** How each variant embeds the game. `direct` has no iframe at all. */
const MODES = {
  // Control: the game is the top-level document.
  direct: { embed: false },
  // No CSS size at all: the HTML default is 150px tall.
  unsized: { embed: true, style: '' },
  // Explicit size, no sandbox: the cleanest possible embed.
  sized: { embed: true, style: 'width:1296px;height:754px;border:0' },
  // Explicit size + exactly the sandbox string src/client.js uses.
  'sandbox-same-origin': {
    embed: true,
    style: 'width:1296px;height:754px;border:0',
    sandbox: 'allow-scripts allow-same-origin allow-forms allow-popups allow-modals',
  },
  // Same, minus allow-same-origin: opaque origin.
  'sandbox-opaque': {
    embed: true,
    style: 'width:1296px;height:754px;border:0',
    sandbox: 'allow-scripts allow-forms allow-popups allow-modals',
  },
  // Parent on 127.0.0.1, child on localhost: genuinely cross-origin, which is
  // what a parent on another port would also be. Sized, no sandbox.
  'cross-origin': { embed: true, style: 'width:1296px;height:754px;border:0', crossOrigin: true },
}

function parentPage(mode, childOrigin) {
  const spec = MODES[mode]
  if (!spec?.embed) return null
  const attrs = [`src="${childOrigin}/game/"`]
  if (spec.style !== undefined && spec.style !== '') attrs.unshift(`style="${spec.style}"`)
  if (spec.sandbox !== undefined) attrs.unshift(`sandbox="${spec.sandbox}"`)
  return `<!doctype html><html><head><meta charset="utf-8"><title>probe ${mode}</title></head>
<body style="margin:0;background:#222">
<iframe id="f" ${attrs.join(' ')}></iframe>
<script>
// What a plain parent script can see. For a cross-origin or opaque-origin
// child this must stay false; that is the measurement artifact under test.
window.__probeParent = { mode: ${JSON.stringify(mode)}, canReadChild: null, childCanvas: null };
function look() {
  try {
    var d = document.getElementById('f').contentDocument;
    window.__probeParent.canReadChild = d !== null && d !== undefined;
    if (d) {
      var c = d.getElementById('GameCanvas');
      window.__probeParent.childCanvas = c === null ? null : { width: c.width, height: c.height };
    }
  } catch (e) {
    window.__probeParent.canReadChild = false;
    window.__probeParent.error = String(e && e.message);
  }
}
document.getElementById('f').addEventListener('load', look);
setTimeout(look, 3000);
setTimeout(look, 10000);
</script>
</body></html>`
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.wasm': 'application/wasm',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ttf': 'font/ttf',
  '.bin': 'application/octet-stream',
}

function contentTypeFor(file) {
  const dot = file.lastIndexOf('.')
  return (dot >= 0 && MIME[file.slice(dot).toLowerCase()]) || 'application/octet-stream'
}

function startServer() {
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    const pathname = url.pathname
    if (pathname === '/__probe') {
      const mode = url.searchParams.get('mode') ?? 'sized'
      const spec = MODES[mode]
      const childOrigin = spec?.crossOrigin
        ? `http://localhost:${server.address().port}`
        : `http://127.0.0.1:${server.address().port}`
      const html = parentPage(mode, childOrigin)
      if (html === null) {
        response.writeHead(302, { Location: '/game/' })
        response.end()
        return
      }
      const payload = Buffer.from(html, 'utf8')
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': String(payload.byteLength) })
      response.end(payload)
      return
    }
    const relative = pathname.startsWith('/game/') ? pathname.slice('/game'.length) : pathname
    const target = resolve(join(BUILD_ROOT, `.${relative}`))
    // A directory request serves that directory's index.html; only a real
    // regular file is served as itself.
    const isFile = existsSync(target) && statSync(target).isFile()
    const file = isFile ? target : join(target, 'index.html')
    if (!existsSync(file) || !statSync(file).isFile()) {
      response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
      response.end(`not found: ${pathname}\n`)
      return
    }
    const payload = readFileSync(file)
    response.writeHead(200, { 'Content-Type': contentTypeFor(file), 'Content-Length': String(payload.byteLength) })
    response.end(payload)
  })
  return new Promise((resolvePromise) => {
    server.listen(0, '127.0.0.1', () => resolvePromise({ server, port: server.address().port }))
  })
}

// ---------------------------------------------------------------------------
// Browser + a minimal CDP client
// ---------------------------------------------------------------------------

function browserCandidates() {
  const out = []
  if (process.env.PROBE_BROWSER) out.push(process.env.PROBE_BROWSER)
  for (const root of [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.ProgramW6432, process.env.LOCALAPPDATA]) {
    if (!root) continue
    out.push(join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'))
    out.push(join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'))
  }
  return out.filter((candidate) => existsSync(candidate))
}

async function launchBrowser() {
  const executable = browserCandidates()[0]
  if (!executable) throw new Error('no Edge/Chrome found; set PROBE_BROWSER')
  const child = spawn(executable, [
    '--headless=new',
    '--remote-debugging-port=0',
    '--user-data-dir=' + join(process.env.TEMP ?? '/tmp', `probe-iframe-${process.pid}-${Date.now()}`),
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    '--autoplay-policy=no-user-gesture-required',
    '--window-size=1440,900',
    'about:blank',
  ], { stdio: ['ignore', 'pipe', 'pipe'] })

  const wsUrl = await new Promise((resolvePromise, rejectPromise) => {
    let buffer = ''
    const timer = setTimeout(() => rejectPromise(new Error('browser did not print a DevTools URL')), 30_000)
    const onData = (chunk) => {
      buffer += String(chunk)
      const match = /DevTools listening on (ws:\/\/\S+)/.exec(buffer)
      if (match) {
        clearTimeout(timer)
        resolvePromise(match[1])
      }
    }
    child.stderr.on('data', onData)
    child.stdout.on('data', onData)
    child.once('exit', (code) => {
      clearTimeout(timer)
      rejectPromise(new Error(`browser exited early (${code})`))
    })
  })
  return { child, wsUrl, executable }
}

class Cdp {
  #socket
  #pending = new Map()
  #nextId = 1
  #listeners = []

  static async connect(wsUrl) {
    const cdp = new Cdp()
    await cdp.#open(wsUrl)
    return cdp
  }

  #open(wsUrl) {
    return new Promise((resolvePromise, rejectPromise) => {
      const socket = new WebSocket(wsUrl)
      this.#socket = socket
      socket.addEventListener('open', () => resolvePromise())
      socket.addEventListener('error', (event) => rejectPromise(new Error(`CDP socket error: ${event.message ?? 'unknown'}`)))
      socket.addEventListener('message', (event) => {
        let payload
        try { payload = JSON.parse(String(event.data)) } catch { return }
        if (payload.id !== undefined) {
          const entry = this.#pending.get(payload.id)
          if (!entry) return
          this.#pending.delete(payload.id)
          if (payload.error) entry.reject(new Error(`${entry.method}: ${payload.error.message}`))
          else entry.resolve(payload.result)
          return
        }
        for (const listener of this.#listeners) listener(payload)
      })
    })
  }

  on(listener) { this.#listeners.push(listener) }

  send(method, params = {}, sessionId) {
    const id = this.#nextId++
    const message = { id, method, params }
    if (sessionId !== undefined) message.sessionId = sessionId
    return new Promise((resolvePromise, rejectPromise) => {
      this.#pending.set(id, { resolve: resolvePromise, reject: rejectPromise, method })
      this.#socket.send(JSON.stringify(message))
    })
  }

  close() {
    try { this.#socket?.close() } catch { /* ignore */ }
  }
}

// ---------------------------------------------------------------------------
// Measurement
// ---------------------------------------------------------------------------

/** Facts about whatever document this context is. */
const COLLECT = `
(() => {
  const canvas = document.getElementById('GameCanvas');
  const cc = window.cc;
  const game = cc && cc.game ? cc.game : null;
  const director = cc && cc.director ? cc.director : null;
  let webgl = null;
  if (canvas) {
    try {
      const gl = canvas.getContext('webgl2') || canvas.getContext('webgl') || canvas.getContext('experimental-webgl');
      webgl = gl === null ? null : (gl.getParameter ? String(gl.getParameter(gl.VERSION)) : 'ctx');
    } catch (error) { webgl = 'throw:' + error.message }
  }
  return {
    href: location.href,
    origin: location.origin,
    readyState: document.readyState,
    hidden: document.hidden,
    visibilityState: document.visibilityState,
    hasCanvas: canvas !== null,
    canvasWidth: canvas ? canvas.width : null,
    canvasHeight: canvas ? canvas.height : null,
    cssWidth: canvas ? canvas.clientWidth : null,
    cssHeight: canvas ? canvas.clientHeight : null,
    viewportWidth: window.innerWidth,
    viewportHeight: window.innerHeight,
    hasCc: typeof cc !== 'undefined',
    gameInited: game ? game.inited === true : null,
    gamePaused: game && typeof game.isPaused === 'function' ? game.isPaused() : null,
    scene: director && typeof director.getScene === 'function' && director.getScene() ? director.getScene().name : null,
    totalFrames: director && typeof director.getTotalFrames === 'function' ? director.getTotalFrames() : null,
    webgl,
    parentIsTop: window.top === window,
    probeParent: window.__probeParent ?? null,
  };
})()
`

/**
 * A cross-origin (or opaque-origin) iframe runs **out of process**: Chromium
 * gives it its own target, and it never appears in the parent's
 * `Page.getFrameTree` child frames. A parent-side script cannot reach into it
 * either. Both facts together are the measurement artifact under test, so the
 * probe must read those children through their own attached session.
 *
 * Auto-attach has to be enabled on the page session (not only at browser
 * level), otherwise out-of-process children are never surfaced.
 */
async function collectOopifChildren(cdp, attached) {
  const children = []
  for (const entry of attached) {
    const type = entry.targetInfo?.type
    if (type !== 'iframe') continue
    try {
      const result = await cdp.send('Runtime.evaluate', { expression: COLLECT, returnByValue: true }, entry.sessionId)
      if (result.exceptionDetails) continue
      children.push({ url: entry.targetInfo.url, value: result.result.value })
    } catch { /* the child went away; not an observation */ }
  }
  return children
}

async function runVariant(cdp, port, mode) {
  const spec = MODES[mode]
  const url = spec.embed
    ? `http://127.0.0.1:${port}/__probe?mode=${encodeURIComponent(mode)}`
    : `http://127.0.0.1:${port}/game/`

  const contexts = []
  const attached = []
  const onEvent = (payload) => {
    if (payload.method === 'Runtime.executionContextCreated') contexts.push(payload.params.context)
    if (payload.method === 'Target.attachedToTarget') {
      attached.push(payload.params)
      // The child needs Runtime enabled before evaluate works in its session.
      void cdp.send('Runtime.enable', {}, payload.params.sessionId).catch(() => {})
    }
  }
  cdp.on(onEvent)

  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' })
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true })
  await cdp.send('Page.enable', {}, sessionId)
  await cdp.send('Runtime.enable', {}, sessionId)
  // Auto-attach on the page session is what surfaces out-of-process children.
  await cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, sessionId)
  await cdp.send('Page.navigate', { url }, sessionId)

  await new Promise((r) => setTimeout(r, SETTLE_MS))

  const tree = await cdp.send('Page.getFrameTree', {}, sessionId)
  const frames = []
  const walk = (node) => {
    frames.push({ id: node.frame.id, url: node.frame.url })
    for (const child of node.childFrames ?? []) walk(child)
  }
  walk(tree.frameTree)

  const evaluateIn = async (frameId, expression) => {
    const context = contexts.filter((c) => c.auxData?.frameId === frameId && c.auxData?.isDefault === true).pop()
    if (!context) return { error: 'no execution context for this frame' }
    try {
      const result = await cdp.send('Runtime.evaluate', {
        expression, contextId: context.id, returnByValue: true,
      }, sessionId)
      if (result.exceptionDetails) return { error: result.exceptionDetails.text ?? 'exception' }
      return { value: result.result.value }
    } catch (error) {
      return { error: error.message }
    }
  }

  const topFrame = frames[0]
  const inProcessChild = frames.find((f) => f.id !== topFrame.id)
  const top = await evaluateIn(topFrame.id, COLLECT)

  // The game document is the in-process child frame when there is one, else the
  // out-of-process child (cross-origin / opaque origin).
  const oopifChildren = await collectOopifChildren(cdp, attached)
  const oopifGame = oopifChildren.find((child) => (child.value?.href ?? '').includes('/game/'))
  const child = inProcessChild
    ? await evaluateIn(inProcessChild.id, COLLECT)
    : oopifGame
      ? { value: oopifGame.value }
      : { error: 'no child document found (neither in-process nor out-of-process)' }

  // Render evidence: the frame counter must advance while we watch. The game
  // document is the child when embedded, and the top document for the control.
  const readFrames = async () => {
    if (inProcessChild) return (await evaluateIn(inProcessChild.id, COLLECT)).value?.totalFrames
    if (oopifGame) {
      const again = await collectOopifChildren(cdp, attached)
      return again.find((c) => (c.value?.href ?? '').includes('/game/'))?.value?.totalFrames
    }
    return (await evaluateIn(topFrame.id, COLLECT)).value?.totalFrames
  }
  const before = await readFrames()
  await new Promise((r) => setTimeout(r, 1500))
  const after = await readFrames()
  const advanced = typeof before === 'number' && typeof after === 'number' ? after - before : null

  await cdp.send('Target.closeTarget', { targetId })

  return {
    mode,
    url,
    frames: frames.map((f) => ({ url: f.url, isTop: f.id === topFrame.id })),
    oopifChildren: oopifChildren.map((c) => c.value?.href ?? c.url),
    childIsOopif: inProcessChild === undefined,
    top: top.value ?? { error: top.error },
    child: child.value ?? { error: child.error },
    framesAdvanced: advanced,
  }
}

/**
 * Does `document.hidden` follow the top-level page into the iframe? Create two
 * targets and read both: with two tabs open, the one that is not in front is
 * hidden. This is the mechanism behind "paused in the workbench".
 */
async function hiddenProbe(cdp, port) {
  const contexts = []
  const onEvent = (payload) => {
    if (payload.method === 'Runtime.executionContextCreated') contexts.push(payload.params.context)
  }
  cdp.on(onEvent)

  const url = `http://127.0.0.1:${port}/__probe?mode=sized`
  const sessions = []
  for (const target of ['first', 'second']) {
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' })
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true })
    await cdp.send('Page.enable', {}, sessionId)
    await cdp.send('Runtime.enable', {}, sessionId)
    await cdp.send('Page.navigate', { url }, sessionId)
    sessions.push({ target, targetId, sessionId })
  }
  await new Promise((r) => setTimeout(r, 12_000))

  const read = async (entry) => {
    const tree = await cdp.send('Page.getFrameTree', {}, entry.sessionId)
    const frames = []
    const walk = (node) => {
      frames.push({ id: node.frame.id, url: node.frame.url })
      for (const child of node.childFrames ?? []) walk(child)
    }
    walk(tree.frameTree)
    const topFrame = frames[0]
    const childFrame = frames.find((f) => f.id !== topFrame.id)
    const evalIn = async (frameId) => {
      const context = contexts.filter((c) => c.auxData?.frameId === frameId && c.auxData?.isDefault === true).pop()
      if (!context) return null
      const result = await cdp.send('Runtime.evaluate', { expression: COLLECT, contextId: context.id, returnByValue: true }, entry.sessionId)
      return result.result?.value ?? null
    }
    return { top: await evalIn(topFrame.id), child: childFrame ? await evalIn(childFrame.id) : null }
  }

  const out = []
  for (const entry of sessions) {
    out.push({ target: entry.target, ...(await read(entry)) })
  }
  for (const entry of sessions) await cdp.send('Target.closeTarget', { targetId: entry.targetId })
  return out
}

// ---------------------------------------------------------------------------

async function main() {
  if (!existsSync(join(BUILD_ROOT, 'index.html'))) {
    console.error(`no build at ${BUILD_ROOT}`)
    process.exitCode = 1
    return
  }
  log(`build:  ${BUILD_ROOT}`)
  log(`settle: ${SETTLE_MS}ms per variant\n`)

  const { server, port } = await startServer()
  log(`server: http://127.0.0.1:${port}/`)

  const browser = await launchBrowser()
  log(`browser: ${browser.executable}\n`)
  const cdp = await Cdp.connect(browser.wsUrl)

  const results = []
  let hidden = []
  try {
    for (const mode of Object.keys(MODES)) {
      log(`=== ${mode} ===`)
      const result = await runVariant(cdp, port, mode)
      results.push(result)
      log(`  frames: ${result.frames.map((f) => (f.isTop ? '[top] ' : '[child] ') + f.url).join(' | ') || '(none)'}`)
      if (result.oopifChildren.length > 0) {
        log(`  out-of-process children: ${result.oopifChildren.join(', ')}`)
      }
      if (result.mode !== 'direct') log(`  parent: ${JSON.stringify(result.top.probeParent ?? result.top.error)}`)
      const doc = result.mode === 'direct' ? result.top : result.child
      if (doc?.error) {
        log(`  game doc: ERROR ${doc.error}`)
      } else if (doc) {
        log(`  game doc: canvas=${doc.hasCanvas ? `${doc.canvasWidth}x${doc.canvasHeight}` : 'NONE'}`
          + ` css=${doc.cssWidth}x${doc.cssHeight} viewport=${doc.viewportWidth}x${doc.viewportHeight}`
          + ` inited=${doc.gameInited} paused=${doc.gamePaused} scene=${doc.scene}`
          + ` webgl=${doc.webgl === null ? 'NONE' : 'ok'} hidden=${doc.hidden}`)
        log(`  render:   totalFrames ${doc.totalFrames} -> advanced by ${result.framesAdvanced} over 1.5s`)
      }
      log('')
    }

    log('=== hidden (two tabs, the back one should be hidden) ===')
    hidden = await hiddenProbe(cdp, port)
    for (const entry of hidden) {
      log(`  ${entry.target}: top hidden=${entry.top?.hidden} (${entry.top?.visibilityState})`
        + ` | child hidden=${entry.child?.hidden} paused=${entry.child?.gamePaused}`
        + ` framesAdvanced=? canvas=${entry.child?.hasCanvas ? `${entry.child.canvasWidth}x${entry.child.canvasHeight}` : 'NONE'}`)
    }
  } finally {
    cdp.close()
    browser.child.kill()
    await new Promise((r) => server.close(r))
  }

  // ---- verdict -------------------------------------------------------------
  const byMode = Object.fromEntries(results.map((r) => [r.mode, r]))
  const gameDoc = (mode) => (mode === 'direct' ? byMode.direct?.top : byMode[mode]?.child) ?? {}
  const parentView = (mode) => byMode[mode]?.top?.probeParent ?? {}

  const checks = [
    ['control: the game boots directly', gameDoc('direct').gameInited === true],
    ['control: the render loop advances', (byMode.direct?.framesAdvanced ?? 0) > 0],
    ['control: no CSS size needed at top level', gameDoc('direct').cssHeight > 200],

    ['iframe without a CSS size gets a 150px canvas', gameDoc('unsized').canvasHeight === 150],
    ['iframe with an explicit size gets a full canvas', gameDoc('sized').canvasHeight === 754],

    ['iframe (no sandbox) boots the engine', gameDoc('sized').gameInited === true],
    ['iframe (no sandbox) is not paused', gameDoc('sized').gamePaused === false],
    ['iframe (no sandbox) renders (frames advance)', (byMode.sized?.framesAdvanced ?? 0) > 0],
    ['iframe (no sandbox) has a scene', gameDoc('sized').scene !== null],

    ['iframe (client.js sandbox) boots the engine', gameDoc('sandbox-same-origin').gameInited === true],
    ['iframe (client.js sandbox) is not paused', gameDoc('sandbox-same-origin').gamePaused === false],
    ['iframe (client.js sandbox) renders (frames advance)', (byMode['sandbox-same-origin']?.framesAdvanced ?? 0) > 0],
    ['iframe (client.js sandbox) has a scene', gameDoc('sandbox-same-origin').scene !== null],
    ['iframe (client.js sandbox) keeps the same origin', gameDoc('sandbox-same-origin').origin === `http://127.0.0.1:${port}`],
    ['iframe (client.js sandbox) is readable by a same-origin parent', parentView('sandbox-same-origin').canReadChild === true],

    ['iframe (cross-origin) still boots the engine', gameDoc('cross-origin').gameInited === true],
    ['iframe (cross-origin) still renders', (byMode['cross-origin']?.framesAdvanced ?? 0) > 0],
    ['iframe (cross-origin) is unreadable by the parent (the artifact)', parentView('cross-origin').canReadChild === false],

    ['a background tab reports hidden=true', hidden.some((entry) => entry.top?.hidden === true)],
    ['a background tab pauses its iframe child', hidden.some((entry) => entry.child?.gamePaused === true)],
  ]

  log('=== verdict ===')
  let failed = 0
  for (const [label, ok] of checks) {
    if (!ok) failed += 1
    log(`  ${ok ? 'YES' : 'NO '}  ${label}`)
  }
  log(`\n  ${checks.length - failed}/${checks.length} expectations held`)

  try {
    const { mkdirSync, writeFileSync } = await import('node:fs')
    const outPath = join(PLUGIN_ROOT, '.dsh-verify', 'probe-iframe.json')
    mkdirSync(dirname(outPath), { recursive: true })
    writeFileSync(outPath, JSON.stringify({ build: BUILD_ROOT, settleMs: SETTLE_MS, results, hidden, checks }, null, 2))
    log(`  wrote ${outPath}`)
  } catch (error) {
    log(`  could not write the report: ${error.message}`)
  }

  if (failed > 0) process.exitCode = 1
}

await main()
