/**
 * Headless verification that the Cocos workbench panel really renders.
 *
 * Drives the running DSH GUI with a headless Edge over CDP:
 *   1. open the GUI with the token, wait for the app shell to settle,
 *   2. find the `Cocos` sidebar row and click it,
 *   3. assert the workbench DOM appeared (top bar + tabs + status bar),
 *   4. assert /state actually answered (no error bar, project name present),
 *   5. screenshot the panel to `.qa-artifacts/wb-client.png`.
 *
 * Usage (needs the GUI running on 127.0.0.1:3080):
 *   node scripts/verify-client-ui.mjs [--token <token>] [--port 3080]
 *
 * The token is read from the DSH web log when not passed, because the GUI
 * requires it and the log is where the launcher prints it.
 *
 * @module dsh-cocos-workbench/scripts/verify-client-ui
 */

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = dirname(here)

/** Where the screenshots go (the design's §10.4 artifact). */
const SHOT = join(root, '.qa-artifacts', 'wb-client.png')
const SHOT_ASSETS = join(root, '.qa-artifacts', 'wb-client-assets.png')
const SHOT_PARAMS = join(root, '.qa-artifacts', 'wb-client-params.png')

/** Edge is the only browser on this machine; Chrome would do equally. */
const BROWSER_CANDIDATES = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
]

/** Assertions, printed as they run. */
const checks = []
function check(label, ok, detail) {
  checks.push({ label, ok, detail })
  const mark = ok ? 'PASS' : 'FAIL'
  console.log(`${mark}  ${label}${detail === undefined ? '' : ` — ${detail}`}`)
}

/** Read `--flag value` from argv, with a default. */
function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`)
  return index === -1 || index + 1 >= process.argv.length ? fallback : process.argv[index + 1]
}

/** The GUI token the launcher printed, e.g. `?token=abc`. */
function tokenFromLog() {
  const logPath = process.env.DSH_WEB_LOG
    ?? `${process.env.LOCALAPPDATA ?? 'C:/Users/Default/AppData/Local'}/dsh-web/dsh-web.log`
  try {
    const text = readFileSync(logPath, 'utf8')
    const matches = [...text.matchAll(/token=([A-Za-z0-9_-]+)/g)]
    return matches.length === 0 ? null : matches[matches.length - 1][1]
  } catch {
    return null
  }
}

/** First existing browser executable. */
function findBrowser() {
  for (const candidate of BROWSER_CANDIDATES) {
    if (existsSync(candidate)) return candidate
  }
  return null
}

/** Minimal CDP client over one page target. */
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
    await new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve, { once: true })
      socket.addEventListener('error', () => reject(new Error(`CDP socket failed: ${wsUrl}`)), { once: true })
    })
    return new Cdp(socket)
  }

  send(method, params = {}) {
    const id = this.#nextId++
    const promise = new Promise((resolve, reject) => this.#pending.set(id, { resolve, reject }))
    this.#socket.send(JSON.stringify({ id, method, params }))
    return promise
  }

  async evaluate(expression) {
    const result = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    })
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

/** Wait until `expression` evaluates truthy, or throw after `timeoutMs`. */
async function waitFor(cdp, expression, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs
  let last
  while (Date.now() < deadline) {
    last = await cdp.evaluate(expression)
    if (last !== null && last !== undefined && last !== false) return last
    await new Promise(resolve => setTimeout(resolve, 250))
  }
  throw new Error(`timed out waiting for ${label}; last value ${JSON.stringify(last)}`)
}

/** Launch headless Edge with a debugging port and return its base URL. */
async function launchBrowser(executable, port, userDataDir) {
  const child = spawn(executable, [
    '--headless=new',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    '--window-size=1440,900',
    'about:blank',
  ], { stdio: 'ignore', detached: false })

  const deadline = Date.now() + 20_000
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`)
      if (response.ok) {
        const info = await response.json()
        return { child, wsUrl: info.webSocketDebuggerUrl }
      }
    } catch {
      /* not up yet */
    }
    await new Promise(resolve => setTimeout(resolve, 200))
  }
  child.kill()
  throw new Error(`browser did not expose a debugging port on ${port}`)
}

/** Create one page target and return its CDP WebSocket URL. */
async function newTarget(port, url) {
  const response = await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' })
  if (!response.ok) throw new Error(`could not open a tab: HTTP ${response.status}`)
  const target = await response.json()
  return target.webSocketDebuggerUrl
}

/** Everything the assertions need, evaluated in one round trip. */
const SNAPSHOT = `(() => {
  const rows = Array.from(document.querySelectorAll('button, a, [role="button"]'));
  const sidebar = rows.filter(node => (node.textContent || '').trim() === 'Cocos');
  const root = document.querySelector('.cw-root');
  return {
    url: location.href,
    sidebarCount: sidebar.length,
    sidebarLabels: rows.map(node => (node.textContent || '').trim()).filter(text => text !== '').slice(0, 40),
    hasRoot: root !== null,
    topbar: document.querySelectorAll('.cw-topbar').length,
    tabs: Array.from(document.querySelectorAll('.cw-tab')).map(node => (node.textContent || '').trim()),
    status: document.querySelector('.cw-status') ? document.querySelector('.cw-status').textContent.trim() : null,
    title: document.querySelector('.cw-title') ? document.querySelector('.cw-title').textContent.trim() : null,
    errorBar: document.querySelector('.cw-err') ? document.querySelector('.cw-err').textContent.trim() : null,
    styleInstalled: document.getElementById('dsh-cocos-workbench-workbench-styles') !== null,
    bodyText: (document.body.textContent || '').slice(0, 400),
  };
})()`

async function main() {
  const port = Number(arg('port', '3080'))
  const cdpPort = Number(arg('cdp-port', '9333'))
  const token = arg('token', tokenFromLog())
  if (token === null) {
    console.error('verify-client-ui: no GUI token; pass --token or start the GUI.')
    process.exitCode = 1
    return
  }

  const executable = findBrowser()
  if (executable === null) {
    console.error('verify-client-ui: no Edge or Chrome found; cannot verify the panel.')
    process.exitCode = 1
    return
  }

  const userDataDir = join(root, '.qa-artifacts', 'cdp-profile')
  mkdirSync(userDataDir, { recursive: true })

  const guiUrl = `http://127.0.0.1:${port}/?token=${encodeURIComponent(token)}`
  const browser = await launchBrowser(executable, cdpPort, userDataDir)
  let cdp
  try {
    const wsUrl = await newTarget(cdpPort, guiUrl)
    cdp = await Cdp.attach(wsUrl)
    await cdp.send('Page.enable')
    await cdp.send('Runtime.enable')
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1440, height: 900, deviceScaleFactor: 1, mobile: false,
    })

    // The shell boots asynchronously; wait for a real DOM with the sidebar.
    await waitFor(cdp, 'document.readyState === "complete"', 30_000, 'document ready')
    await waitFor(
      cdp,
      'Array.from(document.querySelectorAll("button, a, [role=\\"button\\"]")).some(n => (n.textContent || "").trim() === "Cocos")',
      60_000,
      'the Cocos sidebar row',
    )

    const before = await cdp.evaluate(SNAPSHOT)
    check('the GUI page loaded', before.url.startsWith(`http://127.0.0.1:${port}/`), before.url)
    check('the Cocos sidebar row exists', before.sidebarCount >= 1, `${before.sidebarCount} row(s)`)
    check('the workbench stylesheet is installed', before.styleInstalled === true)

    // Click the row. `click()` on the DOM node is what a user does with a mouse,
    // minus the coordinates.
    const clicked = await cdp.evaluate(`(() => {
      const row = Array.from(document.querySelectorAll('button, a, [role="button"]'))
        .find(node => (node.textContent || '').trim() === 'Cocos');
      if (row === undefined) return false;
      row.click();
      return true;
    })()`)
    check('the sidebar row is clickable', clicked === true)

    await waitFor(cdp, 'document.querySelector(".cw-root") !== null', 30_000, 'the workbench panel')
    // The workspace-level switch is off by default, and while it is off the panel
    // draws nothing but the environment card. This script measures the frame, so
    // turn it on first: the switch is the top-most row and only posts /tools. If a
    // previous run left it on, the click below is a no-op.
    await waitFor(cdp, 'document.querySelector(".cw-root [data-cw-tools]") !== null', 30_000, 'the switch bar')
    await cdp.evaluate(`(() => {
      const toggle = document.querySelector('.cw-root [role="switch"][aria-checked="false"]');
      if (toggle !== null && toggle.disabled === false) toggle.click();
    })()`)
    await waitFor(cdp, 'document.querySelector(".cw-root [data-cw-tools=\\"on\\"]") !== null', 30_000, 'the switch to turn on')
    // The panel paints before /state answers, so wait for the status bar to stop
    // saying "未知": that word is only there while the payload is missing.
    await waitFor(
      cdp,
      '(() => { const s = document.querySelector(".cw-status"); return s !== null && (s.textContent || "").includes("引擎") && !(s.textContent || "").includes("未知"); })()',
      30_000,
      '/state to populate the status bar',
    )

    // Cross-check the panel against the wire: the page fetches /state itself, so
    // a disagreement here means the client and the Host read the same route
    // differently — which is the failure mode a screenshot alone cannot catch.
    const wire = await cdp.evaluate(`fetch('/plugins/dsh-cocos-workbench/state', { credentials: 'same-origin' })
      .then(response => response.json())
      .then(body => (body.ok === true ? body.data : { error: body }))
      .catch(error => ({ error: String(error) }))`)

    const after = await cdp.evaluate(SNAPSHOT)
    check('the panel mounted', after.hasRoot === true)
    // The action bar (`.cw-topbar`) and the tabs are drawn only once a project is
    // selected; without one the panel shows the project card instead.
    const hasProject = wire.project !== null && wire.project !== undefined
    check('the top bar is drawn exactly when a project is selected',
      hasProject ? after.topbar === 1 : after.topbar === 0,
      `project=${JSON.stringify(wire.project)} topbar=${after.topbar}`)
    check('the tabs are drawn exactly when a project is selected',
      hasProject
        ? after.tabs.length === 2 && after.tabs.includes('参数') && after.tabs.includes('资源')
        : after.tabs.length === 0,
      JSON.stringify(after.tabs))
    check('the status bar rendered', after.status !== null && after.status.includes('引擎'), after.status)
    check('/state answered inside the page', wire.error === undefined, wire.error === undefined ? `project=${JSON.stringify(wire.projectName)}` : JSON.stringify(wire.error))
    // The title is the project name, or the documented placeholder when nothing
    // is selected — which is exactly what this profile reports (no projectPath).
    const expectedTitle = wire.projectName ?? '未选择项目'
    check('the title agrees with /state', after.title === expectedTitle, `${JSON.stringify(after.title)} vs ${JSON.stringify(expectedTitle)}`)
    check(
      'the engine version reached the status bar',
      typeof wire.engine?.version !== 'string' || (after.status || '').includes(wire.engine.version),
      `${wire.engine?.version ?? 'null'} in ${JSON.stringify(after.status)}`,
    )
    check('no error bar is showing', after.errorBar === null, after.errorBar ?? '')

    /** Save one screenshot; every capture asserts its own file exists. */
    const capture = async (target, label) => {
      const shot = await cdp.send('Page.captureScreenshot', { format: 'png' })
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, Buffer.from(shot.data, 'base64'))
      check(label, existsSync(target), target)
    }

    await capture(SHOT, 'the panel screenshot was written')

    // With a project selected the two tabs are the whole page, so exercise both:
    // a tab that throws would leave the panel showing the previous tab's DOM and
    // the earlier assertions would still pass.
    if (wire.project !== null && wire.project !== undefined) {
      const clickTab = async label => {
        const clickedTab = await cdp.evaluate(`(() => {
          const tab = Array.from(document.querySelectorAll('.cw-tab'))
            .find(node => (node.textContent || '').trim() === '${label}');
          if (tab === undefined) return false;
          tab.click();
          return true;
        })()`)
        if (!clickedTab) throw new Error(`the ${label} tab is missing`)
      }

      // --- 参数 tab: the form must be populated from /settings -----------
      await clickTab('参数')
      await waitFor(cdp, 'document.querySelector(".cw-fieldset") !== null', 20_000, 'the params form')
      await waitFor(
        cdp,
        '(() => { const input = document.querySelector(".cw-input"); return input !== null && input.value !== ""; })()',
        20_000,
        'the design resolution to load',
      )
      const params = await cdp.evaluate(`(() => {
        const inputs = Array.from(document.querySelectorAll('.cw-input'));
        const select = document.querySelector('.cw-select');
        const checkboxes = Array.from(document.querySelectorAll('input[type="checkbox"]'));
        const legend = Array.from(document.querySelectorAll('.cw-legend')).map(n => (n.textContent || '').trim());
        return {
          width: inputs[0] ? inputs[0].value : null,
          height: inputs[1] ? inputs[1].value : null,
          platform: select ? select.value : null,
          platformOptions: select ? Array.from(select.options).map(o => o.value) : [],
          debug: checkboxes[0] ? checkboxes[0].checked : null,
          legends: legend,
          errorBar: document.querySelector('.cw-err') ? document.querySelector('.cw-err').textContent.trim() : null,
        };
      })()`)
      check('the params tab loaded /settings', params.errorBar === null, params.errorBar ?? '')
      check('the resolution inputs are numbers', Number(params.width) > 0 && Number(params.height) > 0, `${params.width} × ${params.height}`)
      const settings = await cdp.evaluate(`fetch('/plugins/dsh-cocos-workbench/settings', { credentials: 'same-origin' })
        .then(response => response.json())
        .then(body => (body.ok === true ? body.data : { error: body }))
        .catch(error => ({ error: String(error) }))`)
      check('the params tab agrees with /settings',
        settings.error === undefined
          && Number(params.width) === settings.designResolution.width
          && Number(params.height) === settings.designResolution.height,
        `${params.width}×${params.height} vs ${settings.designResolution ? settings.designResolution.width + '×' + settings.designResolution.height : JSON.stringify(settings.error)}`)
      check('the platform select is populated', params.platformOptions.length === wire.platforms.length, `${params.platformOptions.length} option(s)`)
      check('the platform select matches the session', params.platform === wire.platform, `${params.platform} vs ${wire.platform}`)
      check('both fieldsets rendered', params.legends.includes('可修改') && params.legends.includes('只读'), JSON.stringify(params.legends))
      await capture(SHOT_PARAMS, 'the params screenshot was written')

      // --- 资源 tab: the tree must list assets/ --------------------------
      await clickTab('资源')
      await waitFor(cdp, 'document.querySelector(".cw-tree") !== null', 20_000, 'the asset tree')
      await waitFor(
        cdp,
        'document.querySelectorAll(".cw-node").length > 0',
        20_000,
        'the first asset rows',
      )
      const assets = await cdp.evaluate(`(() => {
        const nodes = Array.from(document.querySelectorAll('.cw-node'));
        return {
          rows: nodes.length,
          names: nodes.slice(0, 12).map(n => (n.querySelector('.cw-node-name') || {}).textContent || ''),
          dirs: nodes.filter(n => n.className.includes('cw-node-dir')).length,
          errorBar: document.querySelector('.cw-err') ? document.querySelector('.cw-err').textContent.trim() : null,
        };
      })()`)
      check('the assets tab loaded /assets', assets.errorBar === null, assets.errorBar ?? '')
      check('the asset tree listed rows', assets.rows > 0, `${assets.rows} row(s): ${JSON.stringify(assets.names)}`)

      // Compare the tree against the wire rather than against an expectation of
      // what a project "should" contain: a project whose assets/ holds only four
      // scenes is a perfectly good project, and an assertion that insists on
      // directories would fail on it for no reason. What matters is that every
      // row the route returned is on screen, in order.
      const listing = await cdp.evaluate(`fetch('/plugins/dsh-cocos-workbench/assets?path=assets&project=' + encodeURIComponent(${JSON.stringify(wire.project)}), { credentials: 'same-origin' })
        .then(response => response.json())
        .then(body => (body.ok === true ? body.data : { error: body }))
        .catch(error => ({ error: String(error) }))`)
      const wireNames = listing.error === undefined ? listing.entries.map(entry => entry.name) : []
      const wireDirs = listing.error === undefined ? listing.entries.filter(entry => entry.kind === 'dir').length : 0
      check('the asset tree matches /assets',
        listing.error === undefined
          && wireNames.length === assets.rows
          && wireNames.every((name, index) => assets.names[index] === name),
        `${JSON.stringify(assets.names)} vs ${JSON.stringify(wireNames)}`)
      check('the tree marks directories as expandable',
        wireDirs === assets.dirs,
        `${assets.dirs} rendered vs ${wireDirs} in the listing`)
      await capture(SHOT_ASSETS, 'the assets screenshot was written')
    }
  } finally {
    if (cdp !== undefined) cdp.close()
    browser.child.kill()
  }

  const failed = checks.filter(entry => !entry.ok)
  console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`)
  if (failed.length > 0) {
    for (const entry of failed) console.log(`  FAILED: ${entry.label} — ${entry.detail ?? ''}`)
    process.exitCode = 1
  }
}

await main()
