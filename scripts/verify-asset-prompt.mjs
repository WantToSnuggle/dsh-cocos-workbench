/**
 * 在真实 GUI 里验证「让 AI 用这张图」真的把提示词写进了输入框。
 *
 * 为什么必须到真实页面里验：这个按钮的整条链路（`props.prompt` →
 * `useInput` → `deliverInstallPrompt` → `setDraft`）全靠宿主注入的 props
 * 串起来，任何一环拿不到都只会**静默降级到剪贴板**——按钮不报错，
 * 用户只看到输入框还是空的。这正是「没报错 ≠ 生效了」。
 *
 * 曾经的真实 bug：`AssetsPage` 里写的是裸 `prompt` 而不是 `props.prompt`，
 * 浏览器把它解析成 `window.prompt`（内置弹窗函数），于是三级递送一路降级，
 * 输入框永远是空的。
 *
 * 判据（两条都必须成立）：
 *   1. 点完按钮，输入框（contenteditable）里真的出现带资源路径的那句话；
 *   2. 详情栏说的是「已填进输入框」，而不是「已复制，自行粘贴」。
 *
 * 用法（需要 GUI 在 127.0.0.1:3080 上跑着）：
 *   node scripts/verify-asset-prompt.mjs [--port 3080]
 *
 * @module dsh-cocos-workbench/scripts/verify-asset-prompt
 */

import { createRequire } from 'node:module'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Cdp } from './shared/cdp.mjs'
import { browserFamily, cdpEndpoint, endpointMatchesFamily, findBrowser, killTree, launchBrowser } from './shared/browser.mjs'

const BASE_PORT = arg('port', '3080')
const BASE = `http://127.0.0.1:${BASE_PORT}`
const ROUTE = '/plugins/dsh-cocos-workbench'

/** 输入框的可访问名就是占位符文本，用它定位最稳（contenteditable 没有别的稳定标识）。 */
const COMPOSER = '[aria-label*="描述你想要构建"]'

const checks = []
function check(label, ok, detail) {
  checks.push({ label, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail === undefined ? '' : ` — ${detail}`}`)
}

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`)
  return index === -1 || index + 1 >= process.argv.length ? fallback : process.argv[index + 1]
}

/** 启动器把当前 token 缓存在 VS Code 全局状态库；重启后只有它是准的。 */
function tokenFromStateDb() {
  const dbPath = process.env.DSH_STATE_DB
    ?? `${process.env.APPDATA ?? 'C:/Users/Default/AppData/Roaming'}/Code/User/globalStorage/state.vscdb`
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite')
  const db = new DatabaseSync(dbPath, { readOnly: true })
  const row = db.prepare('SELECT value FROM ItemTable WHERE key = ?').get('vithrive.deepseek-harness-vscode')
  db.close()
  const state = JSON.parse(Buffer.from(row.value).toString('utf8'))
  return state['dsh.webAuth.tokenCache']?.token ?? null
}

/**
 * 造一个只含一张图片的临时工程。
 *
 * 只要一张图：这个测试问的是「点按钮后输入框里有没有字」，资源多少无关，
 * 而卡片越少，定位「第一张图」越不容易被别的类型干扰。
 */
function makeProject() {
  const root = join(tmpdir(), 'dsh-asset-prompt-project')
  rmSync(root, { recursive: true, force: true })
  mkdirSync(join(root, 'assets', 'textures'), { recursive: true })
  // 插件用 `creator.version` 判断这是不是 Cocos 工程；缺了会在 POST /project
  // 就被 400 挡下来（`project.invalid`），根本走不到资源页。
  writeFileSync(join(root, 'package.json'), JSON.stringify({
    name: 'AssetPromptFixture',
    creator: { version: '4.0.0' },
  }, null, 2))
  // 1x1 透明 PNG：内容不重要，扩展名和 .meta 才是资源页认它的依据。
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  )
  writeFileSync(join(root, 'assets', 'textures', 'demo.png'), png)
  writeFileSync(join(root, 'assets', 'textures', 'demo.png.meta'), JSON.stringify({
    ver: '1.0.28', importer: 'image', imported: true,
    uuid: '9a1b2c3d-4e5f-4a6b-8c9d-0e1f2a3b4c5d',
    files: [], subMetas: {}, userData: {},
  }, null, 2))
  return root
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)) }

async function waitFor(cdp, expression, timeoutMs, label) {
  const started = Date.now()
  for (;;) {
    const value = await cdp.eval(expression)
    if (value) return value
    if (Date.now() - started > timeoutMs) throw new Error(`timeout waiting for ${label}`)
    await sleep(250)
  }
}

async function click(cdp, expression) {
  return cdp.eval(`(() => { const n = ${expression}; if (n === null || n === undefined) return false; n.click(); return true })()`)
}

const PROJECT = makeProject()

const token = tokenFromStateDb()
if (token === null) {
  console.error('verify-asset-prompt: no token in the VS Code state database.')
  process.exitCode = 1
} else {
  const executable = findBrowser()
  if (executable === null) {
    console.error('verify-asset-prompt: no Edge or Chrome found.')
    process.exitCode = 1
  } else {
    const userDataDir = mkdtempSync(join(tmpdir(), 'dsh-asset-prompt-'))
    const browser = await launchBrowser(executable, userDataDir, { windowSize: '1440,900' })
    let cdp
    try {
      const cdpPort = Number(new URL(browser.wsUrl).port)
      const version = await cdpEndpoint(cdpPort, { timeoutMs: 10_000 })
      if (!endpointMatchesFamily(version, browserFamily(executable))) {
        throw new Error(`the CDP endpoint on port ${cdpPort} is not ${executable}`)
      }
      const res = await fetch(
        `http://127.0.0.1:${cdpPort}/json/new?${encodeURIComponent(`${BASE}/?token=${encodeURIComponent(token)}`)}`,
        { method: 'PUT' },
      )
      cdp = await Cdp.attach((await res.json()).webSocketDebuggerUrl)
      await cdp.send('Page.enable')
      await cdp.send('Runtime.enable')
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: 1440, height: 900, deviceScaleFactor: 1, mobile: false,
      })

      await waitFor(cdp, 'document.readyState === "complete"', 30_000, 'document ready')
      await waitFor(cdp, `document.querySelector('[aria-label="打开右侧边栏"]') !== null`, 60_000, '右栏按钮')
      await click(cdp, `document.querySelector('[aria-label="打开右侧边栏"]')`)
      await waitFor(cdp, `Array.from(document.querySelectorAll('button, [role="button"], [role="tab"]'))
          .some(n => (n.textContent || '').trim() === 'Cocos 工作台')`, 30_000, 'Cocos 标签')
      await click(cdp, `Array.from(document.querySelectorAll('button, [role="button"], [role="tab"]'))
          .find(n => (n.textContent || '').trim() === 'Cocos 工作台')`)
      await waitFor(cdp, 'document.querySelector(".cw-root") !== null', 30_000, '工作台面板')
      await waitFor(cdp, 'document.querySelector(".cw-root [data-cw-tools]") !== null', 30_000, '开关行')
      await click(cdp, `document.querySelector('.cw-root [role="switch"][aria-checked="false"]')`)
      await waitFor(cdp, 'document.querySelector(".cw-root [data-cw-tools=\\"on\\"]") !== null', 30_000, '开关已打开')

      const sid = await cdp.eval(`(() => {
        const root = document.querySelector('.cw-root');
        let node = root;
        while (node !== null) {
          const key = Object.keys(node).find(k => k.startsWith('__reactFiber$'));
          if (key !== undefined) {
            let fiber = node[key];
            while (fiber !== null) {
              const props = fiber.memoizedProps;
              if (props !== null && typeof props === 'object' && typeof props.sid === 'string') return props.sid;
              fiber = fiber.return;
            }
          }
          node = node.parentElement;
        }
        return null;
      })()`)

      const chosen = await cdp.eval(`(async () => {
        const r = await fetch('${ROUTE}/project' + (${JSON.stringify(sid)} === null ? '' : '?sid=' + encodeURIComponent(${JSON.stringify(sid)})), {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ path: ${JSON.stringify(PROJECT)} }),
        });
        const text = await r.text();
        let body = null;
        try { body = JSON.parse(text); } catch {}
        return { status: r.status, ok: body === null ? null : body.ok, body: text.slice(0, 300) };
      })()`)
      check('the fixture project was accepted by POST /project',
        chosen.status === 200 && chosen.ok === true,
        `${chosen.status} ${chosen.body}`)

      await waitFor(cdp, `Array.from(document.querySelectorAll('button, [role="button"], [role="tab"]'))
          .some(n => (n.textContent || '').trim() === '资源')`, 30_000, '资源标签')
      await click(cdp, `Array.from(document.querySelectorAll('button, [role="button"], [role="tab"]'))
          .find(n => (n.textContent || '').trim() === '资源')`)
      await waitFor(cdp, 'document.querySelector(".cw-assets") !== null', 30_000, '资源面板')
      await waitFor(cdp, 'document.querySelectorAll(".cw-asset-card").length > 0', 30_000, '资源卡片')

      // 输入框是 contenteditable，占位符在它没有内容时才画；有内容后读 textContent。
      // 侧边栏展开后主区域可能还在重排，输入框会晚一拍才挂上，所以先等它出现。
      await waitFor(cdp, `document.querySelector('${COMPOSER}') !== null`, 20_000, '输入框')
        .catch(() => null)
      const composerBefore = await cdp.eval(`(() => {
        const n = document.querySelector('${COMPOSER}');
        return n === null ? null : (n.textContent || '');
      })()`)
      check('the composer is reachable from the page', composerBefore !== null,
        composerBefore === null ? 'no composer with the expected aria-label' : `before=${JSON.stringify(composerBefore.slice(0, 40))}`)

      // 点开唯一一张图，让详情栏出现「让 AI 用这张图」。
      // 卡片的 onClick 是切换语义（再点一次会取消选中），而资源列表刷新后
      // 选中状态可能还留着，所以某一次点可能正好把它点掉。点到详情栏出现为止。
      const detailShown = async () => await cdp.eval('document.querySelector(".cw-asset-detail") !== null')
      const clickCard = async () => await cdp.eval(`(() => {
        const card = document.querySelector('.cw-asset-card');
        if (card === null) return null;
        card.click();
        return true;
      })()`)

      const opened = await clickCard()
      check('an asset card can be selected', opened === true)
      for (let i = 0; i < 4 && !(await detailShown()); i++) {
        await sleep(400)
        await clickCard()
      }
      await waitFor(cdp, `Array.from(document.querySelectorAll('.cw-root button'))
          .some(n => (n.textContent || '').trim() === '让 AI 用这张图')`, 15_000, '「让 AI 用这张图」按钮')

      await cdp.eval(`(() => {
        const b = Array.from(document.querySelectorAll('.cw-root button'))
          .find(n => (n.textContent || '').trim() === '让 AI 用这张图');
        if (b !== undefined) b.click();
      })()`)
      await sleep(1500)

      const after = await cdp.eval(`(() => {
        const n = document.querySelector('${COMPOSER}');
        const text = n === null ? '' : (n.textContent || '');
        const notes = Array.from(document.querySelectorAll('.cw-asset-detail-meta')).map(x => (x.textContent || '').trim());
        return { text: text, notes: notes };
      })()`)

      // 提示词是一个完整模版：给路径这个事实，并要求 agent 先报计划再动手。
      // 用途不写死——同一张图可能是背景、图标、粒子纹理，猜错了比不说更糟。
      const expected = '用 assets/textures/demo.png 。先说明你打算怎么用它、放在哪个场景的哪个节点，我确认后再动手。'
      const wrote = after.text === expected
      check('clicking the button writes the prompt template into the composer',
        wrote,
        wrote ? `composer=${JSON.stringify(after.text)}`
          : `composer=${JSON.stringify(after.text.slice(0, 120))} — expected the full template`)

      const confirmed = after.notes.some(n => n === '已填进输入框，可以改完再发。')
      check('the detail bar confirms the prompt landed in the composer',
        confirmed,
        confirmed ? 'confirmed' : `notes=${JSON.stringify(after.notes)}`)
    } finally {
      if (cdp) cdp.close?.()
      killTree(browser.child)
      rmSync(PROJECT, { recursive: true, force: true })
    }

    const passed = checks.filter(c => c.ok).length
    console.log(`\n${passed}/${checks.length} passed`)
    // 跑完显式退出。POST /project 会拉起 MCP 子进程，它的 stdio 管道挂在事件循环上，
    // 不 exit 就「跑完了却永不退出」——CI 里表现为超时（exit 124）而不是通过或失败。
    process.exit(passed === checks.length ? 0 : 1)
  }
}
