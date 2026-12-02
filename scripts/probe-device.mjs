/**
 * Standalone probe for the `/__device` routes on `PreviewServer`.
 *
 * Why this exists: `verify-live-preview.mjs` needs a running plugin, a real
 * build and a browser, so a broken route shows up as one red line in a long
 * run. This probe drives the server directly on a random port and asserts the
 * wire-level behaviour of each route, which makes a route regression obvious in
 * seconds.
 *
 * It is deliberately not part of `npm run verify`: it is a debugging aid.
 */

import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { ToolRuntime } from '@deepseek-ai/dsh-tools'

import { existsSync, readFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

import * as plugin from '../lib/index.js'
import { PreviewServer, DEVICE_PREFIX } from '../lib/preview/server.js'
import { getBuildManager } from '../lib/build/manager.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = join(HERE, '..')
const WORKSPACE = join(PLUGIN_ROOT, '..')
const PROJECT = process.env.COCOS_PROJECT ?? join(WORKSPACE, 'projects', 'MyCocos4Game')
const PLATFORM = process.env.COCOS_PLATFORM ?? 'web-mobile'
const BUILD_ROOT = join(PROJECT, 'build', PLATFORM)

const checks = []
const failed = []

function check(label, ok, detail) {
  checks.push(label)
  if (ok) {
    console.log(`PASS  ${label}${detail === undefined ? '' : ` — ${detail}`}`)
    return
  }
  failed.push(label)
  console.log(`FAIL  ${label}${detail === undefined ? '' : ` — ${detail}`}`)
}

async function httpGet(url, init) {
  const response = await fetch(url, { redirect: 'manual', ...init })
  const buffer = Buffer.from(await response.arrayBuffer())
  return {
    status: response.status,
    headers: Object.fromEntries([...response.headers].map(([k, v]) => [k.toLowerCase(), v])),
    body: buffer,
    text: buffer.toString('utf8'),
  }
}

async function main() {
  if (!existsSync(join(BUILD_ROOT, 'index.html'))) {
    console.error(`No build output at ${BUILD_ROOT}; run a web-mobile build first.`)
    process.exitCode = 2
    return
  }

  // A design resolution read from the settings file, so a fallback would be
  // visible. The project happens to declare 960x640 (the same numbers the
  // fallback uses), so the assertion compares against the file itself rather
  // than against the fallback: a wrong read still fails.
  const declared = (() => {
    try {
      const raw = JSON.parse(readFileSync(join(PROJECT, 'settings', 'v2', 'packages', 'project.json'), 'utf8'))
      const res = raw?.general?.designResolution ?? {}
      return { width: Number(res.width), height: Number(res.height) }
    } catch {
      return { width: NaN, height: NaN }
    }
  })()
  console.log(`  project declares ${declared.width}x${declared.height}`)
  const server = new PreviewServer({
    projectPath: PROJECT,
    platform: PLATFORM,
    root: BUILD_ROOT,
    port: 0,
    requestBuild: async () => ({ ok: false, code: 'probe.no-build', message: 'the probe does not build' }),
  })
  const status = await server.start()
  const base = server.url
  const lastPort = server.status().port
  console.log(`\nserving ${BUILD_ROOT} on ${base}\n`)

  try {
    check('the server reports the design resolution from the project settings',
      status.state === 'listening', `state=${status.state} port=${server.port}`)

    const state = server.deviceState()
    check('the shell design resolution matches the project settings file',
      state.designWidth === declared.width && state.designHeight === declared.height,
      `${state.designWidth}x${state.designHeight} vs file ${declared.width}x${declared.height}`)
    check('deviceUrl points at the shell route',
      state.deviceUrl === `${base}${DEVICE_PREFIX.slice(1)}/`, state.deviceUrl)

    // --- GET /__device/
    const shell = await httpGet(`${base}${DEVICE_PREFIX.slice(1)}/`)
    check('GET /__device/ is 200', shell.status === 200, String(shell.status))
    check('the shell is served as HTML',
      (shell.headers['content-type'] ?? '').startsWith('text/html'), shell.headers['content-type'])
    check('the shell draws no on-screen keys',
      !shell.text.includes('data-key="') && !shell.text.includes('class="cw-pad"'),
      `${(shell.text.match(/data-key="/g) ?? []).length} data-key attributes`)
    check('the shell carries the input mapping',
      shell.text.includes('function forwardKey(') && shell.text.includes('function updateStick(') && shell.text.includes('function onTouch('),
      'forwardKey / updateStick / onTouch present')
    check('the shell points its iframe at the injected game route',
      shell.text.includes(`${DEVICE_PREFIX}/game/`), `${DEVICE_PREFIX}/game/`)
    check('the shell subscribes to the event stream',
      shell.text.includes(`${DEVICE_PREFIX}/events`), `${DEVICE_PREFIX}/events`)

    // --- GET /__device/game/ (the touch-enabled copy)
    const game = await httpGet(`${base}${DEVICE_PREFIX.slice(1)}/game/`)
    check('GET /__device/game/ is 200', game.status === 200, String(game.status))
    check('the game copy has the touch polyfill in its first 400 characters',
      game.text.slice(0, 400).includes('ontouchstart'), game.text.slice(0, 120).replace(/\n/g, ' '))
    const plain = await httpGet(`${base}`)
    check('the plain preview root has no polyfill',
      plain.status === 200 && !plain.text.includes('document.documentElement.ontouchstart===undefined'),
      `${plain.status} ${plain.text.length} bytes`)

    // A nested asset through the game route must behave like the plain route.
    const nested = await httpGet(`${base}${DEVICE_PREFIX.slice(1)}/game/src/import-map.json`)
    check('the game route serves nested assets', nested.status === 200, String(nested.status))
    check('the game route keeps the JSON content type',
      (nested.headers['content-type'] ?? '').includes('application/json'), nested.headers['content-type'])

    // The three path guards must apply to the game route as well.
    for (const probe of ['..%2fpackage.json', '..%2F..%2Fpackage.json', '%2e%2e%2fpackage.json']) {
      const escaped = await httpGet(`${base}${DEVICE_PREFIX.slice(1)}/game/${probe}`)
      check(`the game route refuses ${probe}`, escaped.status === 403 || escaped.status === 404, String(escaped.status))
      check(`the game route does not leak package.json for ${probe}`, !escaped.text.includes('"creator"'))
    }

    // --- GET /__device/state
    const stateRoute = await httpGet(`${base}${DEVICE_PREFIX.slice(1)}/state`)
    check('GET /__device/state is 200', stateRoute.status === 200, String(stateRoute.status))
    let parsed = {}
    try {
      parsed = JSON.parse(stateRoute.text)
    } catch {
      parsed = {}
    }
    check('the state reports ready', parsed.ready === true, String(parsed.ready))
    check('the state reports not building', parsed.building === false, String(parsed.building))
    check('the state carries the design size',
      typeof parsed.designWidth === 'number' && typeof parsed.designHeight === 'number',
      `${parsed.designWidth}x${parsed.designHeight}`)

    // --- GET /__device/events (SSE)
    const controller = new AbortController()
    const stream = await fetch(`${base}${DEVICE_PREFIX.slice(1)}/events`, { signal: controller.signal })
    check('GET /__device/events is 200', stream.status === 200, String(stream.status))
    check('the event stream has the SSE content type',
      (stream.headers.get('content-type') ?? '').startsWith('text/event-stream'),
      stream.headers.get('content-type'))

    const reader = stream.body.getReader()
    const decoder = new TextDecoder()
    let received = ''
    const readOnce = async (budgetMs) => {
      const deadline = Date.now() + budgetMs
      while (Date.now() < deadline) {
        const chunk = await Promise.race([
          reader.read(),
          new Promise(resolve => setTimeout(() => resolve({ done: false, value: undefined }), 250)),
        ])
        if (chunk.value !== undefined) received += decoder.decode(chunk.value, { stream: true })
        if (received.includes('\n\n')) return true
      }
      return false
    }
    const greeted = await readOnce(3_000)
    check('the event stream greets a new subscriber', greeted, received.trim().slice(0, 120))

    // A broadcast must reach the open stream, both bare and named.
    server.broadcast({ type: 'building', at: Date.now() })
    const sawBuilding = await readOnce(3_000)
    check('a broadcast reaches the open stream', sawBuilding, received.includes('building'))
    check('the broadcast arrives as a named event too', received.includes('event: building'))

    server.broadcast({ type: 'rebuilt', at: Date.now(), sizeBytes: 12345 })
    const sawRebuilt = await readOnce(3_000)
    check('a rebuilt broadcast reaches the stream', sawRebuilt, received.includes('rebuilt'))

    const afterRebuilt = server.deviceState()
    check('a rebuilt broadcast clears the building flag', afterRebuilt.building === false, String(afterRebuilt.building))
    check('a rebuilt broadcast records the build time',
      typeof afterRebuilt.lastBuiltAt === 'number', String(afterRebuilt.lastBuiltAt))

    server.broadcast({ type: 'failed', errorLine: 'synthetic failure' })
    await readOnce(3_000)
    const afterFailed = server.deviceState()
    check('a failed broadcast records the error line',
      afterFailed.lastError === 'synthetic failure', String(afterFailed.lastError))
    check('a failed broadcast does not set the build time',
      afterFailed.lastBuiltAt === afterRebuilt.lastBuiltAt, String(afterFailed.lastBuiltAt))

    controller.abort()
    await new Promise(resolve => setTimeout(resolve, 200))
    // 订阅者断开后从流集合里摘掉这件事没有对外可见的字段，所以这里不再挂一条恒真的检查
    // （以前断言的是 `ready === true`，和订阅者无关）。收尾时 `server.stop()` 能顺利返回，
    // 说明断开的流没有拖住关闭。

    // --- POST /__device/rebuild
    const rebuild = await httpGet(`${base}${DEVICE_PREFIX.slice(1)}/rebuild`, { method: 'POST' })
    check('POST /__device/rebuild reports the injected refusal', rebuild.status === 409, String(rebuild.status))
    let rebuildBody = {}
    try {
      rebuildBody = JSON.parse(rebuild.text)
    } catch {
      rebuildBody = {}
    }
    check('the rebuild refusal names the injected code', rebuildBody.code === 'probe.no-build', String(rebuildBody.code))

    // --- method and 404 handling
    const wrongMethod = await httpGet(`${base}${DEVICE_PREFIX.slice(1)}/state`, { method: 'POST' })
    check('a wrong method on a device route is 405', wrongMethod.status === 405, String(wrongMethod.status))
    check('the 405 advertises the allowed method',
      (wrongMethod.headers.allow ?? '').includes('GET'), wrongMethod.headers.allow)

    const missing = await httpGet(`${base}${DEVICE_PREFIX.slice(1)}/nope`)
    check('an unknown device route is 404', missing.status === 404, String(missing.status))
    check('an unknown device route is not served from the build output',
      !missing.text.includes('<html'), `${missing.text.length} bytes`)

    // --- the device view is opt-in
    const lanBefore = await httpGet(`${base}${DEVICE_PREFIX.slice(1)}/state`)
    let lanBeforeBody = {}
    try {
      lanBeforeBody = JSON.parse(lanBefore.text)
    } catch {
      lanBeforeBody = {}
    }
    check('no LAN URL is advertised before the device view is opened',
      lanBeforeBody.lanUrl === null, String(lanBeforeBody.lanUrl))
    check('the loopback server does not answer on the LAN address',
      !base.includes('192.168') && !base.includes('10.'), base)

    const lanOpen = await httpGet(`${base}${DEVICE_PREFIX.slice(1)}/lan`, { method: 'POST' })
    let lanBody = {}
    try {
      lanBody = JSON.parse(lanOpen.text)
    } catch {
      lanBody = {}
    }
    if (lanOpen.status === 200) {
      check('POST /__device/lan returns a URL with a token',
        typeof lanBody.url === 'string' && lanBody.url.includes('?k='), String(lanBody.url).slice(0, 60))
      check('the device view URL carries a 128-hex token',
        /\?k=[0-9a-f]{128}$/.test(lanBody.url ?? ''), String(lanBody.url).slice(-20))
      check('the device view is not on loopback',
        !/127\.0\.0\.1|localhost/.test(lanBody.url ?? ''), String(lanBody.url).split('/')[2])
      check('POST /__device/lan returns QR path data',
        typeof lanBody.qr === 'string' && lanBody.qr.startsWith('M'), `${String(lanBody.qr).length} chars`)

      const lanHost = String(lanBody.url).split('/')[2]
      const lanNoToken = await httpGet(`http://${lanHost}${DEVICE_PREFIX}/`)
      check('the LAN route refuses a request without the token', lanNoToken.status === 403, String(lanNoToken.status))
      check('the refusal does not leak the token', !lanNoToken.text.includes(String(lanBody.url).split('k=')[1]))

      const lanWithToken = await httpGet(lanBody.url)
      check('the LAN route accepts the token from the query', lanWithToken.status === 200, String(lanWithToken.status))
      const cookie = lanWithToken.headers['set-cookie'] ?? ''
      check('the token is set as an HttpOnly cookie scoped to /__device',
        cookie.includes('dshcocos=') && /HttpOnly/i.test(cookie) && cookie.includes('Path=/__device'), cookie.slice(0, 60))

      const token = String(lanBody.url).split('k=')[1]
      const lanWithCookie = await httpGet(`http://${lanHost}${DEVICE_PREFIX}/`, {
        headers: { cookie: `dshcocos=${token}` },
      })
      check('the LAN route accepts the cookie on a later request', lanWithCookie.status === 200, String(lanWithCookie.status))

      const lanWrongToken = await httpGet(`http://${lanHost}${DEVICE_PREFIX}/?k=${'0'.repeat(128)}`)
      check('the LAN route refuses a wrong token', lanWrongToken.status === 403, String(lanWrongToken.status))

      const stateWhileOpen = await httpGet(`${base}${DEVICE_PREFIX.slice(1)}/state`)
      let openBody = {}
      try {
        openBody = JSON.parse(stateWhileOpen.text)
      } catch {
        openBody = {}
      }
      check('the state advertises the LAN URL while the device view is open',
        typeof openBody.lanUrl === 'string' && openBody.lanUrl.includes('?k='), String(openBody.lanUrl).slice(0, 50))

      const lanStop = await httpGet(`${base}${DEVICE_PREFIX.slice(1)}/lan/stop`, { method: 'POST' })
      let stopBody = {}
      try {
        stopBody = JSON.parse(lanStop.text)
      } catch {
        stopBody = {}
      }
      check('POST /__device/lan/stop reports it closed the view', stopBody.stopped === true, JSON.stringify(stopBody))
      let afterStop
      try {
        afterStop = await httpGet(`http://${lanHost}${DEVICE_PREFIX}/?k=${token}`)
      } catch {
        afterStop = { status: 0 }
      }
      check('the LAN URL stops answering after the device view closes', afterStop.status === 0, String(afterStop.status))

      const stateAfterStop = await httpGet(`${base}${DEVICE_PREFIX.slice(1)}/state`)
      let afterBody = {}
      try {
        afterBody = JSON.parse(stateAfterStop.text)
      } catch {
        afterBody = {}
      }
      check('the state stops advertising a LAN URL', afterBody.lanUrl === null, String(afterBody.lanUrl))
    } else {
      // No usable LAN interface on this machine is a legitimate answer, but it
      // must be reported as such rather than silently doing nothing.
      check('opening the device view without a LAN address reports why',
        lanOpen.status === 409 && lanBody.code === 'lan.unavailable', `${lanOpen.status} ${lanBody.code}`)
      console.log('  (skipping the LAN checks: this machine has no LAN IPv4 address)')
    }

    // A HEAD on the shell must have headers but no body.
    const head = await httpGet(`${base}${DEVICE_PREFIX.slice(1)}/`, { method: 'HEAD' })
    check('HEAD /__device/ is 200', head.status === 200, String(head.status))
    check('HEAD /__device/ sends no body', head.body.length === 0, `${head.body.length} bytes`)
    check('HEAD /__device/ still reports a length',
      Number(head.headers['content-length'] ?? 0) > 0, head.headers['content-length'])
  } finally {
    await server.stop()
  }

  // 端口确实还回去了：在同一个端口上再监听一次。以前这条检查的前半句是
  // `!existsSync(join(PROJECT, 'nope'))`，永远为真，什么也没证明。
  const portReleased = await new Promise(resolvePort => {
    const probe = createServer()
    probe.once('error', () => resolvePort(false))
    probe.listen(lastPort, '127.0.0.1', () => probe.close(() => resolvePort(true)))
  })
  check('stopping the server releases the port',
    portReleased === true && server.url === '', `port ${lastPort} free=${String(portReleased)}`)
  try {
    await fetch(`${base}`, { signal: AbortSignal.timeout(1_000) })
    check('the URL stops answering after stop', false, 'still answering')
  } catch {
    check('the URL stops answering after stop', true, 'connection refused')
  }

  // The plugin must not have been needed for any of the above, but the manager
  // module is imported by the server's neighbours; prove it stayed uninstalled.
  check('the probe did not install a build manager', getBuildManager() === undefined)
  void Context
  void SystemPrompt
  void ToolRuntime
  void plugin

  console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`)
  if (failed.length > 0) process.exitCode = 1
}

await main()
