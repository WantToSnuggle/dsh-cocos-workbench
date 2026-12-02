/**
 * Headless verification that the Cocos workbench panel really renders.
 *
 * Drives the running DSH GUI with a headless Edge over CDP:
 *   1. open the GUI with the token, wait for the app shell to settle,
 *   2. find the `Cocos` sidebar row and click it,
 *   3. assert the workbench DOM appeared (switch bar + project dropdown + tabs + status bar),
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

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { browserFamily, cdpEndpoint, endpointMatchesFamily, findBrowser, killTree, launchBrowser } from './shared/browser.mjs'
import { Cdp, redactSecrets } from './shared/cdp.mjs'
// 浏览器查找、启动、进程树处理与 CDP 客户端用 scripts/shared 那一份：启动失败会杀掉进程树，掉线后命令会结束。

const here = dirname(fileURLToPath(import.meta.url))
const root = dirname(here)

/** Where the screenshots go (the design's §10.4 artifact). */
const SHOT = join(root, '.qa-artifacts', 'wb-client.png')
const SHOT_ASSETS = join(root, '.qa-artifacts', 'wb-client-assets.png')
const SHOT_PARAMS = join(root, '.qa-artifacts', 'wb-client-params.png')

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

/** Wait until `expression` evaluates truthy, or throw after `timeoutMs`. */
async function waitFor(cdp, expression, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs
  let last
  while (Date.now() < deadline) {
    last = await cdp.eval(expression)
    if (last !== null && last !== undefined && last !== false) return last
    await new Promise(resolve => setTimeout(resolve, 250))
  }
  throw new Error(`timed out waiting for ${label}; last value ${JSON.stringify(last)}`)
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
    // 新界面：顶栏是开关行（.cw-tools），已选项目时它的右端是项目下拉框（value / title 是
    // 项目路径，当前项文字是项目名）；旧的标题行 .cw-topbar 没有了，.cw-title 只在无项目卡里。
    // 注意：这段在模板字符串里，注释不能出现反引号，否则字符串被提前截断。
    tools: document.querySelectorAll('.cw-tools').length,
    projectSelect: (() => {
      const select = document.querySelector('.cw-tools select.cw-proj-select[aria-label="项目"]');
      return select === null ? null : {
        value: select.value,
        title: select.getAttribute('title'),
        text: (select.options[select.selectedIndex]?.textContent || '').trim(),
      };
    })(),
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

  // 一次性的 profile，跑完删掉；以前固定用 .qa-artifacts/cdp-profile，带着上一次的 cookie 和缓存。
  const userDataDir = mkdtempSync(join(tmpdir(), 'dsh-client-ui-profile-'))

  const guiUrl = `http://127.0.0.1:${port}/?token=${encodeURIComponent(token)}`
  const browser = await launchBrowser(executable, userDataDir, { windowSize: '1440,900' })
  let cdp
  /** 验证开始前工作区开关的状态：验证会把它打开，跑完要还原——那是用户的设置。 */
  let toolsWereEnabled = null
  try {
    // 端口上应答 /json/version 的必须是我们刚起的那个浏览器：同一个端口上也可能蹲着别的
    // DevTools 端点（比如某个场景 worker），在别人的进程里开标签页点来点去不是验证该做的事。
    const cdpPort = Number(new URL(browser.wsUrl).port)
    const version = await cdpEndpoint(cdpPort, { timeoutMs: 10_000 })
    if (!endpointMatchesFamily(version, browserFamily(executable))) {
      throw new Error(`the CDP endpoint on port ${cdpPort} is not ${executable}: ${String(version?.Browser ?? 'no answer')}`)
    }
    const wsUrl = await newTarget(cdpPort, guiUrl)
    cdp = await Cdp.attach(wsUrl)
    try {
      await cdp.send('Page.enable')
      await cdp.send('Runtime.enable')
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: 1440, height: 900, deviceScaleFactor: 1, mobile: false,
      })
    } catch (error) {
      // 宿主不认 token 时回的是一行纯文本、页面随即被换掉，CDP 那边只剩一句看不懂的
      // "Session with given id not found"。这里把它翻译成能照着做的一句话。
      throw new Error(`the GUI page could not be driven (${error instanceof Error ? error.message : String(error)}); `
        + 'the token was most likely refused: pass a fresh --token, or reopen the URL that `dsh web` printed.')
    }

    // The shell boots asynchronously; wait for a real DOM with the sidebar.
    await waitFor(cdp, 'document.readyState === "complete"', 30_000, 'document ready')
    try {
      await waitFor(
        cdp,
        'Array.from(document.querySelectorAll("button, a, [role=\\"button\\"]")).some(n => (n.textContent || "").trim() === "Cocos")',
        60_000,
        'the Cocos sidebar row',
      )
    } catch (error) {
      // 宿主不认 token 时只回一行纯文本（"dsh web authentication required"），页面上永远不会出现侧栏：
      // 把这句能照着做的话带上，而不是只留一个超时。
      throw new Error(`${error instanceof Error ? error.message : String(error)}`
        + ' — if the page shows only "authentication required", the token was refused: pass a fresh --token,'
        + ' or reopen the URL that `dsh web` printed.')
    }

    const before = await cdp.eval(SNAPSHOT)
    check('the GUI page loaded', before.url.startsWith(`http://127.0.0.1:${port}/`), redactSecrets(before.url))
    check('the Cocos sidebar row exists', before.sidebarCount >= 1, `${before.sidebarCount} row(s)`)
    check('the workbench stylesheet is installed', before.styleInstalled === true)

    // Click the row. `click()` on the DOM node is what a user does with a mouse,
    // minus the coordinates.
    const clicked = await cdp.eval(`(() => {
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
    // 读面板自己画的状态，而不是裸 GET /state：不带会话 id 的 /state 不带 tools 字段，读到的
    // 永远是 null，于是「原本是关的」这个事实被丢掉，收尾时也就不会去还原。
    toolsWereEnabled = await cdp.eval('document.querySelector(".cw-root [data-cw-tools]").getAttribute("data-cw-tools") === "on"')
      .catch(() => null)
    await cdp.eval(`(() => {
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
    const wire = await cdp.eval(`fetch('/plugins/dsh-cocos-workbench/state', { credentials: 'same-origin' })
      .then(response => response.json())
      .then(body => (body.ok === true ? body.data : { error: body }))
      .catch(error => ({ error: String(error) }))`)

    const after = await cdp.eval(SNAPSHOT)
    check('the panel mounted', after.hasRoot === true)
    // 顶栏（开关行 `.cw-tools`）任何状态下都在；它右端的项目下拉框和标签行只在选了项目之后
    // 才画，没选项目时面板画的是无项目卡。
    const hasProject = wire.project !== null && wire.project !== undefined
    check('the switch bar is drawn, with the project dropdown exactly when a project is selected',
      after.tools === 1 && (hasProject ? after.projectSelect !== null : after.projectSelect === null),
      `project=${JSON.stringify(wire.project)} tools=${after.tools} dropdown=${JSON.stringify(after.projectSelect)}`)
    check('the tabs are drawn exactly when a project is selected, in the order 游戏, 资源, 参数',
      hasProject
        ? after.tabs.join(',') === '游戏,资源,参数'
        : after.tabs.length === 0,
      JSON.stringify(after.tabs))
    check('the status bar rendered', after.status !== null && after.status.includes('引擎'), after.status)
    check('/state answered inside the page', wire.error === undefined, wire.error === undefined ? `project=${JSON.stringify(wire.projectName)}` : JSON.stringify(wire.error))
    // 没选项目时标题是文档里的占位「未选择项目」；已选项目时标题行没有了，项目显示在顶栏的
    // 下拉框里：value 和 title 是 /state 的项目路径，当前项的文字是 package.json 的项目名。
    if (hasProject) {
      check('the project dropdown agrees with /state',
        after.projectSelect !== null && after.projectSelect.value === wire.project && after.projectSelect.title === wire.project
          && (typeof wire.projectName === 'string' ? after.projectSelect.text === wire.projectName : after.projectSelect.text !== ''),
        `${JSON.stringify(after.projectSelect)} vs ${JSON.stringify({ project: wire.project, projectName: wire.projectName })}`)
    } else {
      const expectedTitle = '未选择项目'
      check('the title agrees with /state', after.title === expectedTitle, `${JSON.stringify(after.title)} vs ${JSON.stringify(expectedTitle)}`)
    }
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

    // With a project selected the 资源 and 参数 tabs are whole pages of their own, so
    // exercise both: a tab that throws would leave the panel showing the previous
    // tab's DOM and the earlier assertions would still pass.
    if (wire.project !== null && wire.project !== undefined) {
      const clickTab = async label => {
        const clickedTab = await cdp.eval(`(() => {
          const tab = Array.from(document.querySelectorAll('.cw-tab'))
            .find(node => (node.textContent || '').trim() === '${label}');
          if (tab === undefined) return false;
          tab.click();
          return true;
        })()`)
        if (!clickedTab) throw new Error(`the ${label} tab is missing`)
      }

      // --- 游戏 tab: the platform select lives on this page's row -----------
      // 平台下拉框在「游戏」页那一行（`.cw-actions`）里，「参数」页没有自己的平台下拉框；
      // 面板默认停在「游戏」上，所以赶在切走之前量。运行中那一行换成「重新运行 / 停止」，
      // 构建中换成进度行，这两种状态下没有这个下拉框。
      const platform = await cdp.eval(`(() => {
        const select = document.querySelector('.cw-actions select[aria-label="构建平台"]');
        return select === null ? null : { value: select.value, options: Array.from(select.options).map(option => option.value) };
      })()`)
      check('the platform select is populated', platform !== null && platform.options.length === wire.platforms.length, `${platform === null ? 'none' : platform.options.length} option(s)`)
      check('the platform select matches the session', platform !== null && platform.value === wire.platform, `${platform === null ? 'none' : platform.value} vs ${wire.platform}`)

      // --- 参数 tab: the form must be populated from /settings -----------
      await clickTab('参数')
      await waitFor(cdp, 'document.querySelector(".cw-fieldset") !== null', 20_000, 'the params form')
      await waitFor(
        cdp,
        '(() => { const input = document.querySelector(".cw-input"); return input !== null && input.value !== ""; })()',
        20_000,
        'the design resolution to load',
      )
      const params = await cdp.eval(`(() => {
        const inputs = Array.from(document.querySelectorAll('.cw-input'));
        const checkboxes = Array.from(document.querySelectorAll('input[type="checkbox"]'));
        const legend = Array.from(document.querySelectorAll('.cw-legend')).map(n => (n.textContent || '').trim());
        return {
          width: inputs[0] ? inputs[0].value : null,
          height: inputs[1] ? inputs[1].value : null,
          debug: checkboxes[0] ? checkboxes[0].checked : null,
          legends: legend,
          errorBar: document.querySelector('.cw-err') ? document.querySelector('.cw-err').textContent.trim() : null,
        };
      })()`)
      check('the params tab loaded /settings', params.errorBar === null, params.errorBar ?? '')
      check('the resolution inputs are numbers', Number(params.width) > 0 && Number(params.height) > 0, `${params.width} × ${params.height}`)
      const settings = await cdp.eval(`fetch('/plugins/dsh-cocos-workbench/settings', { credentials: 'same-origin' })
        .then(response => response.json())
        .then(body => (body.ok === true ? body.data : { error: body }))
        .catch(error => ({ error: String(error) }))`)
      check('the params tab agrees with /settings',
        settings.error === undefined
          && Number(params.width) === settings.designResolution.width
          && Number(params.height) === settings.designResolution.height,
        `${params.width}×${params.height} vs ${settings.designResolution ? settings.designResolution.width + '×' + settings.designResolution.height : JSON.stringify(settings.error)}`)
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
      const assets = await cdp.eval(`(() => {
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
      const listing = await cdp.eval(`fetch('/plugins/dsh-cocos-workbench/assets?path=assets&project=' + encodeURIComponent(${JSON.stringify(wire.project)}), { credentials: 'same-origin' })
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
    // 还原工作区开关：验证把它打开了，但那是用户的设置。必须在关掉 CDP **之前**做，而且要点
    // 面板自己的那一下开关——它知道会话 id；裸 POST /tools 不带 sid 会被 409 拒掉。
    if (cdp !== undefined && toolsWereEnabled === false) {
      const switchedOff = await cdp.eval(`(() => {
        const toggle = document.querySelector('.cw-root [role="switch"][aria-checked="true"]');
        if (toggle === null || toggle.disabled === true) return false;
        toggle.click();
        return true;
      })()`).catch(() => false)
      console.log(switchedOff ? 'workspace switch: turned back off' : 'workspace switch: NOT restored (the panel was gone or already off)')
    }
    if (cdp !== undefined) cdp.close()
    // 整棵进程树一起收：只 kill 主进程会留下渲染子进程。
    if (browser.child.exitCode === null) killTree(browser.child.pid)
    // 浏览器是异步写 profile 的，进程刚收走就删会撞上还被占用的文件。
    await new Promise(resolve => setTimeout(resolve, 800))
    try { rmSync(userDataDir, { recursive: true, force: true }) } catch { /* 还被占用：%TEMP% 里的一个目录无害 */ }
  }

  const failed = checks.filter(entry => !entry.ok)
  console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`)
  if (failed.length > 0) {
    for (const entry of failed) console.log(`  FAILED: ${entry.label} — ${entry.detail ?? ''}`)
    process.exitCode = 1
  }
}

await main()
