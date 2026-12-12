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
import { createRequire } from 'node:module'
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

/**
 * The GUI token, e.g. `?token=abc`.
 *
 * 日志只在 `dsh web` **第一次**启动时写一次：重启后同一个日志文件还是旧 token，
 * 而旧 token 已经失效（页面只回一行 "authentication required"）。所以先读日志，
 * 日志里的 token 不通就回退到启动器缓存在 VS Code 全局状态库里的那个。
 */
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

/** 启动器把当前 token 缓存在这里；重启后只有它是准的。 */
function tokenFromStateDb() {
  const dbPath = process.env.DSH_STATE_DB
    ?? `${process.env.APPDATA ?? 'C:/Users/Default/AppData/Roaming'}/Code/User/globalStorage/state.vscdb`
  try {
    // 本文件是 ESM，没有全局 require；node:sqlite 在 22+ 才有，拿不到就当没有。
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite')
    const db = new DatabaseSync(dbPath, { readOnly: true })
    const row = db.prepare('SELECT value FROM ItemTable WHERE key = ?').get('vithrive.deepseek-harness-vscode')
    db.close()
    if (row === undefined || row.value === undefined) return null
    const state = JSON.parse(Buffer.from(row.value).toString('utf8'))
    const cache = state['dsh.webAuth.tokenCache']
    return cache !== undefined && typeof cache.token === 'string' ? cache.token : null
  } catch {
    return null
  }
}

/** 页面能不能被驱动，比「token 长得像不像」更可靠：拿它当判据。 */
async function tokenWorks(token, baseUrl) {
  if (typeof token !== 'string' || token === '') return false
  try {
    const res = await fetch(`${baseUrl}/?token=${encodeURIComponent(token)}`, { redirect: 'manual' })
    const text = await res.text()
    // 被拒时回的是一行纯文本，没有任何应用外壳。
    return text.indexOf('authentication required') === -1
  } catch {
    return false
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
  // 右栏开合按钮是进入工作台的必经一跳，且它由宿主画、与插件无关——插件没装也能看到它。
  const sidebarToggle = document.querySelectorAll('[aria-label="打开右侧边栏"], [aria-label="收起右侧边栏"]').length;
  const root = document.querySelector('.cw-root');
  return {
    url: location.href,
    sidebarToggle,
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
    // 面板是按会话工作的：/state 不带 sid 时读到的是「本进程默认值」（project 恒为 null），
    // 带 sid 才是这个会话真正选中的项目。交叉验证必须用同一个 sid，否则会拿 null 去比界面上的
    // 项目名，得出「界面和 /state 不一致」的错误结论。
    // sid 由宿主作为 prop 传进标签页，只能顺着 React fiber 的 memoizedProps 往上找。
    sid: (() => {
      if (root === null) return null;
      const key = Object.keys(root).find(k => k.indexOf('__reactFiber$') === 0);
      if (key === undefined) return null;
      let fiber = root[key];
      for (let i = 0; i < 15 && fiber !== null && fiber !== undefined; i += 1) {
        const props = fiber.memoizedProps;
        if (props !== null && typeof props === 'object' && typeof props.sid === 'string') return props.sid;
        fiber = fiber.return;
      }
      return null;
    })(),
    bodyText: (document.body.textContent || '').slice(0, 400),
  };
})()`

async function main() {
  const port = Number(arg('port', '3080'))
  const baseUrl = `http://127.0.0.1:${port}`
  // 日志里的 token 在重启后是过期的，所以逐个试到页面真的能打开为止。
  let token = arg('token', null)
  if (token === null) {
    for (const candidate of [tokenFromLog(), tokenFromStateDb()]) {
      if (await tokenWorks(candidate, baseUrl)) {
        token = candidate
        break
      }
    }
  }
  if (token === null) {
    console.error('verify-client-ui: no working GUI token; pass --token or restart the GUI.')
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

    // 工作台不是左侧栏的一行，而是**会话右侧边栏的一个标签页**（`sidebarRightTabs.register`，
    // 见 src/client.js 的 apply()）。所以进入路径是三跳：开右栏 → 点「Cocos 工作台」→ 点「资源」。
    // 早先这里等的是一个文字为 `Cocos` 的左侧栏行——那个入口在 0.1.0 的旧 GUI 上有过，
    // 现在没有了，脚本因此一直超时。等的是右栏按钮，因为它先于插件标签出现，且与插件无关。
    try {
      await waitFor(
        cdp,
        'document.querySelector(\'[aria-label="打开右侧边栏"]\') !== null',
        60_000,
        'the right-sidebar toggle',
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
    check('the right-sidebar toggle exists', before.sidebarToggle >= 1, `${before.sidebarToggle} toggle(s)`)
    check('the workbench stylesheet is installed', before.styleInstalled === true)

    // 第一跳：展开右侧边栏。已经展开时这个按钮会变成「收起右侧边栏」，点它是反效果。
    const opened = await cdp.eval(`(() => {
      const open = document.querySelector('[aria-label="打开右侧边栏"]');
      if (open !== null) { open.click(); return 'opened'; }
      if (document.querySelector('[aria-label="收起右侧边栏"]') !== null) return 'already open';
      return 'neither';
    })()`)
    check('the right sidebar is open', opened !== 'neither', opened)

    // 第二跳：右栏的标签列表里点「Cocos 工作台」。标签是插件注册的，名字来自 locale 的 tabTitle。
    await waitFor(
      cdp,
      `Array.from(document.querySelectorAll('button, [role="button"], [role="tab"]'))
        .some(n => (n.textContent || '').trim() === 'Cocos 工作台')`,
      30_000,
      'the Cocos workbench tab',
    )
    const clickedTab = await cdp.eval(`(() => {
      const tab = Array.from(document.querySelectorAll('button, [role="button"], [role="tab"]'))
        .find(node => (node.textContent || '').trim() === 'Cocos 工作台');
      if (tab === undefined) return false;
      tab.click();
      return true;
    })()`)
    check('the Cocos workbench tab is clickable', clickedTab === true)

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
    // 必须带上面板自己的 sid：不带 sid 的 /state 回的是进程默认值（project 恒为 null），
    // 拿它去比界面上已经选好的项目，只会得到一个假的「不一致」。
    const after = await cdp.eval(SNAPSHOT)
    const statePath = after.sid === null
      ? '/plugins/dsh-cocos-workbench/state'
      : '/plugins/dsh-cocos-workbench/state?sid=' + encodeURIComponent(after.sid)
    const wire = await cdp.eval(`fetch(${JSON.stringify(statePath)}, { credentials: 'same-origin' })
      .then(response => response.json())
      .then(body => (body.ok === true ? body.data : { error: body }))
      .catch(error => ({ error: String(error) }))`)

    check('the panel mounted', after.hasRoot === true)
    // 顶栏（开关行 `.cw-tools`）任何状态下都在；它右端的项目下拉框和标签行只在选了项目之后
    // 才画，没选项目时面板画的是无项目卡。
    const hasProject = wire.project !== null && wire.project !== undefined
    check('the switch bar is drawn, with the project dropdown exactly when a project is selected',
      after.tools === 1 && (hasProject ? after.projectSelect !== null : after.projectSelect === null),
      `project=${JSON.stringify(wire.project)} tools=${after.tools} dropdown=${JSON.stringify(after.projectSelect)}`)
    check('the tabs are drawn exactly when a project is selected, in the order 游戏, 文档, 资源, 场景, 参数',
      hasProject
        ? after.tabs.join(',') === '游戏,文档,资源,场景,参数'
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
      // /settings 和 /state 一样按会话解析项目，不带 sid 会回 no-project（进程默认值里没有项目）。
      const settingsPath = after.sid === null
        ? '/plugins/dsh-cocos-workbench/settings'
        : '/plugins/dsh-cocos-workbench/settings?sid=' + encodeURIComponent(after.sid)
      const settings = await cdp.eval(`fetch(${JSON.stringify(settingsPath)}, { credentials: 'same-origin' })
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

      // --- 资源 tab: 每个目录一节，节下是横向滑动带 --------------------
      await clickTab('资源')
      await waitFor(cdp, 'document.querySelector(".cw-assets") !== null', 20_000, 'the asset panel')
      await waitFor(
        cdp,
        'document.querySelectorAll(".cw-asset-card").length > 0',
        20_000,
        'the first asset cards',
      )
      const assets = await cdp.eval(`(() => {
        const cards = Array.from(document.querySelectorAll('.cw-asset-card'));
        return {
          rows: cards.length,
          // 卡片名去掉了扩展名，比较时用 data-ext 拼回完整名。
          names: cards.slice(0, 12).map(n => ((n.querySelector('.cw-asset-name') || {}).textContent || '') + (n.dataset.ext || '')),
          dirs: document.querySelectorAll('.cw-asset-sec').length,
          strips: document.querySelectorAll('.cw-asset-strip').length,
          errorBar: document.querySelector('.cw-err') ? document.querySelector('.cw-err').textContent.trim() : null,
        };
      })()`)
      check('the assets tab loaded /assets', assets.errorBar === null, assets.errorBar ?? '')
      check('the asset panel listed cards', assets.rows > 0, `${assets.rows} card(s): ${JSON.stringify(assets.names)}`)
      check('each directory section has a horizontal strip',
        assets.strips > 0 && assets.strips <= assets.dirs,
        `${assets.strips} strip(s) across ${assets.dirs} section(s)`)
      check('the old two-column split is gone',
        await cdp.eval('document.querySelector(".cw-split") === null'),
        'no .cw-split element')

      // Compare the first strip against the wire rather than against an
      // expectation of what a project "should" contain: a project whose assets/
      // holds only four scenes is a perfectly good project, and an assertion
      // that insists on directories would fail on it for no reason. What matters
      // is that every file the route returned for assets/ is on screen, in order.
      const listing = await cdp.eval(`fetch('/plugins/dsh-cocos-workbench/assets?path=assets&project=' + encodeURIComponent(${JSON.stringify(wire.project)}), { credentials: 'same-origin' })
        .then(response => response.json())
        .then(body => (body.ok === true ? body.data : { error: body }))
        .catch(error => ({ error: String(error) }))`)
      const wireFiles = listing.error === undefined
        ? listing.entries.filter(entry => entry.kind === 'file').map(entry => entry.name)
        : []
      // 第一屏是 assets/ 自己那一节，所以拿它的卡片和根目录的 file 列表对齐。
      // 只取 `.cw-asset-card`：带子末尾还有一张「+ 导入」的虚线卡（`.cw-asset-add`），
      // 它不是文件，混进来会让这条断言在正确实现上失败。
      const firstStrip = await cdp.eval(`(() => {
        const strip = document.querySelector('.cw-asset-strip');
        if (strip === null) return [];
        return Array.from(strip.querySelectorAll('.cw-asset-card')).map(
          n => ((n.querySelector('.cw-asset-name') || {}).textContent || '') + (n.dataset.ext || ''),
        );
      })()`)
      check('the first strip matches the files in assets/',
        JSON.stringify(firstStrip) === JSON.stringify(wireFiles),
        `${JSON.stringify(firstStrip)} vs ${JSON.stringify(wireFiles)}`)
      check('every listed directory got its own section',
        assets.dirs >= (listing.error === undefined ? listing.entries.filter(entry => entry.kind === 'dir').length + 1 : 1),
        `${assets.dirs} section(s)`)

      // --- 导入入口：虚线卡、筛选条、uuid ------------------------------
      // 这三样都是原型里承诺过的东西，但它们全都「看起来像在」——一个不绑定
      // onClick 的按钮和一个绑定好的按钮长得一模一样。所以断言不查外观，
      // 查的是「点了之后有没有反应」和「文案说的和代码做的是不是一回事」。
      const importUi = await cdp.eval(`(() => {
        const add = document.querySelector('.cw-asset-add');
        const chips = Array.from(document.querySelectorAll('.cw-asset-chip'));
        const input = document.querySelector('.cw-assets input[type=file]');
        return {
          addCards: document.querySelectorAll('.cw-asset-add').length,
          strips: document.querySelectorAll('.cw-asset-strip').length,
          // 每一节都该有自己的导入入口：空目录也得能放第一个文件进来。
          sections: document.querySelectorAll('.cw-asset-sec').length,
          // 空目录不再画一块 40px 高的虚线落点，导入入口压进标题行右侧。
          dropHints: document.querySelectorAll('.cw-asset-drop-hint').length,
          chipLabels: chips.map(n => n.textContent.trim()),
          chipsDisabled: chips.filter(n => n.disabled).length,
          hasInput: input !== null,
          inputMultiple: input !== null && input.multiple === true,
        };
      })()`)
      check('every non-empty section has an import card',
        importUi.addCards === importUi.strips && importUi.addCards > 0,
        `${importUi.addCards} add card(s) across ${importUi.strips} strip(s)`)
      // 有内容的节靠带子末尾的虚线卡，空节靠标题行右侧那行提示——两者合起来必须
      // 覆盖每一节，否则会有一节既没有导入卡也没有提示，那个目录就再也放不进文件了。
      check('every section still has an import entry, empty ones in the header row',
        importUi.sections === importUi.strips + importUi.dropHints,
        `${importUi.dropHints} header hint(s) + ${importUi.strips} strip(s), ${importUi.sections} section(s) total`)
      check('the filter row rendered with counts',
        importUi.chipLabels.length === 5 && importUi.chipLabels[0].indexOf('全部') === 0,
        JSON.stringify(importUi.chipLabels))
      check('one hidden file input serves every section',
        importUi.hasInput && importUi.inputMultiple,
        `input=${importUi.hasInput} multiple=${importUi.inputMultiple}`)

      // 点虚线卡必须真的打开文件选择器。用 CDP 的 DOM.setFileInputFiles 拦不了
      // 原生对话框，所以查的是「点击有没有走到 pickFiles」：picker 打开时
      // `document.activeElement` 会留在按钮上，而我们真正要证的是那句
      // `input.click()` 存在且可达——用一次真实点击 + 一个打桩的 click 计数。
      const addClick = await cdp.eval(`(() => {
        const input = document.querySelector('.cw-assets input[type=file]');
        const add = document.querySelector('.cw-asset-add');
        if (input === null || add === null) return { error: 'missing' };
        let opened = 0;
        const real = input.click.bind(input);
        input.click = () => { opened += 1; };
        add.click();
        input.click = real;
        return { opened };
      })()`)
      check('clicking the import card opens the file picker',
        addClick.opened === 1,
        `${addClick.opened} picker open(s)`)

      // 筛选：点一个有内容、可点的档位，剩下的卡片必须全部属于那一档。
      //
      // 必须挑「计数 > 0」的档：脚本档在这个项目里是 0，chip 被 disabled，
      // 点不动——原来固定点「脚本」，于是整段被 skipped 跳过，隐藏空节的断言
      // 从来没真跑过。现在先找一个 enabled 的 chip 再点，并把它认的扩展名带回来。
      const filterEffect = await cdp.eval(`(() => {
        const chips = Array.from(document.querySelectorAll('.cw-asset-chip'));
        const usable = chips.filter(n => !n.disabled && n.textContent.indexOf('全部') !== 0);
        if (usable.length === 0) return { skipped: true };
        const chip = usable[0];
        const before = document.querySelectorAll('.cw-asset-card').length;
        chip.click();
        return { skipped: false, before, label: chip.textContent.trim() };
      })()`)
      if (filterEffect.skipped === false) {
        await new Promise(resolve => setTimeout(resolve, 400))
        const after = await cdp.eval(`(() => {
          const cards = Array.from(document.querySelectorAll('.cw-asset-card'));
          // 判据用 chip 上写的计数，而不是「第一张卡的扩展名」。
          // 一档本来就可能收多种扩展名（图片档有 png/jpg/jfif/svg/bmp…），
          // 拿首张卡当整档的期望值会把正确的实现判成错。
          const chipText = (document.querySelector('.cw-asset-chip-on') || {}).textContent || '';
          const claimed = Number((chipText.match(/(\\d+)\\s*$/) || [])[1]);
          return {
            count: cards.length,
            claimed: Number.isFinite(claimed) ? claimed : null,
            exts: cards.map(n => (n.dataset.ext || '').toLowerCase()),
            onChip: chipText.trim(),
          };
        })()`)
        // 卡片数必须正好等于该档声明的计数，且确实比「全部」少（否则没筛掉任何东西）。
        const shrank = after.count < filterEffect.before
        check('the active filter actually hides other kinds',
          after.count > 0 && after.count === after.claimed && shrank,
          `${filterEffect.label} → ${after.count} card(s) of ${JSON.stringify(Array.from(new Set(after.exts)))}, chip claims ${after.claimed}, was ${filterEffect.before}`)
        check('the active chip is marked',
          after.onChip !== null && after.onChip === filterEffect.label, after.onChip)
        // 筛选时无匹配的节整节藏掉：留下空壳等于让用户滚过一串「没有」才看到有内容的那节。
        const filteredSections = await cdp.eval(`(() => {
          const sections = Array.from(document.querySelectorAll('.cw-asset-sec'));
          return {
            count: sections.length,
            // 剩下的每一节都必须真的有卡片，不能是「标题行 + 一句没有匹配」。
            emptyOnes: sections.filter(s => s.querySelector('.cw-asset-card') === null).length,
          };
        })()`)
        check('filtering hides sections with no match instead of leaving empty shells',
          filteredSections.emptyOnes === 0,
          `${filteredSections.count} section(s), ${filteredSections.emptyOnes} with no card`)
        // 还原成「全部」，后面的截图和断言按全量算。
        await cdp.eval(`(() => {
          const all = Array.from(document.querySelectorAll('.cw-asset-chip')).find(n => n.textContent.indexOf('全部') === 0);
          if (all !== undefined) all.click();
        })()`)
        await new Promise(resolve => setTimeout(resolve, 300))
      }

      // 点一张有 .meta 的卡片，详情条要露出 uuid。
      const uuidShown = await cdp.eval(`(() => {
        const card = document.querySelector('.cw-asset-card');
        if (card === null) return { skipped: true };
        card.click();
        return { skipped: false };
      })()`)
      if (uuidShown.skipped === false) {
        await new Promise(resolve => setTimeout(resolve, 200))
        const detail = await cdp.eval(`(() => {
          const metas = Array.from(document.querySelectorAll('.cw-asset-detail-meta')).map(n => n.textContent);
          return { metas };
        })()`)
        const uuidLine = detail.metas.find(text => text.indexOf('uuid ') === 0)
        check('the detail bar shows the asset uuid',
          uuidLine !== undefined && /^uuid [0-9a-f-]{36}$/.test(uuidLine),
          uuidLine ?? JSON.stringify(detail.metas))
        await cdp.eval('(() => { const b = document.querySelector(".cw-asset-detail .cw-btn"); if (b) b.click(); })()')
      }

      // 双击放大：面板只有 104px 宽，认不出图是什么。
      const zoom = await cdp.eval(`(async () => {
        const cards = Array.from(document.querySelectorAll('.cw-asset-card'));
        const img = cards.find(c => c.querySelector('.cw-asset-thumb img') !== null);
        const other = cards.find(c => c.querySelector('.cw-asset-thumb img') === null);
        const result = { hasImage: img !== undefined, hasOther: other !== undefined };
        if (img !== undefined) {
          img.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
          await new Promise(r => setTimeout(r, 600));
          const box = document.querySelector('.cw-lightbox');
          if (box !== null) {
            const el = box.querySelector('.cw-lightbox-img');
            const rect = el.getBoundingClientRect();
            result.open = true;
            result.naturalW = el.naturalWidth;
            result.boxW = Math.round(rect.width);
            result.boxH = Math.round(rect.height);
            result.position = getComputedStyle(box).position;
            result.name = (box.querySelector('.cw-lightbox-name') || {}).textContent || null;
            // Esc 关掉
            box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
            await new Promise(r => setTimeout(r, 400));
            result.closedByEsc = document.querySelector('.cw-lightbox') === null;
          } else {
            result.open = false;
          }
        }
        if (other !== undefined) {
          other.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
          await new Promise(r => setTimeout(r, 400));
          result.otherOpened = document.querySelector('.cw-lightbox') !== null;
        }
        return result;
      })()`)
      if (zoom.hasImage === true) {
        // 放大的图必须明显大于缩略图（104px 宽），否则「放大」等于没做。
        check('double-clicking an image opens it much larger than the thumbnail',
          zoom.open === true && zoom.naturalW > 0 && zoom.boxW > 300 && zoom.position === 'fixed',
          `${zoom.boxW}x${zoom.boxH} on screen, natural ${zoom.naturalW}px, position=${zoom.position}, name=${JSON.stringify(zoom.name)}`)
        check('Escape closes the enlarged view',
          zoom.closedByEsc === true, `lightbox present after Escape: ${zoom.closedByEsc === false}`)
      }
      if (zoom.hasOther === true) {
        check('double-clicking a non-image card does not open an empty lightbox',
          zoom.otherOpened === false, `lightbox opened: ${zoom.otherOpened}`)
      }

      // 非图片文件要有类型占位，不能是一块空白（空白看起来像加载失败）。
      const glyphs = await cdp.eval(`(() => {
        const cards = Array.from(document.querySelectorAll('.cw-asset-card'));
        const noImg = cards.filter(c => c.querySelector('.cw-asset-thumb img') === null);
        return {
          noImg: noImg.length,
          withGlyph: noImg.filter(c => c.querySelector('.cw-asset-glyph') !== null).length,
          // 占位文字必须由扩展名得来，不能是个写死的符号——那样每张卡都一样，
          // 用户还是分不清「这是脚本」还是「这是预制体」。
          pairs: noImg.map(c => ({
            ext: (c.dataset.ext || '').toLowerCase(),
            glyph: ((c.querySelector('.cw-asset-glyph') || {}).textContent || '').toLowerCase(),
          })),
        };
      })()`)
      if (glyphs.noImg > 0) {
        const mismatched = glyphs.pairs.filter(pair =>
          pair.ext === '' || pair.glyph !== pair.ext.replace(/^\./, '').slice(0, 4))
        check('files with no thumbnail show a type glyph instead of a blank box',
          glyphs.withGlyph === glyphs.noImg && mismatched.length === 0,
          `${glyphs.withGlyph}/${glyphs.noImg} placeholder(s), mismatched: ${JSON.stringify(mismatched)}`)
      }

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
