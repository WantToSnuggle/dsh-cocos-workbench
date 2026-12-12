/**
 * 在真实 GUI 里验证「未使用」角标。
 *
 * 为什么要单独一个脚本：`verify-asset-usage.mjs` 验的是后端判定（纯函数 + 路由），
 * 但角标是前端画的。后端对了、前端没画出来，用户看到的还是没有任何标记——
 * 这正是「没报错 ≠ 生效了」那一类失败，只能到真实页面里看。
 *
 * 判据（三档都必须成立）：
 *   1. 选中有孤儿的工程后，卡片上真的出现 `.cw-asset-unused-badge`；
 *   2. 被引用的资源**没有**角标（否则满屏都是角标，等于没标）；
 *   3. 「未使用」筛选档的计数等于后端报的孤儿数（前后端对得上）。
 *
 * 用法（需要 GUI 在 127.0.0.1:3080 上跑着）：
 *   node scripts/verify-unused-badge.mjs [--port 3080] [--token <token>]
 *
 * @module dsh-cocos-workbench/scripts/verify-unused-badge
 */

import { createRequire } from 'node:module'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Cdp } from './shared/cdp.mjs'
import { browserFamily, cdpEndpoint, endpointMatchesFamily, findBrowser, killTree, launchBrowser } from './shared/browser.mjs'

const BASE_PORT = arg('port', '3080')
const BASE = `http://127.0.0.1:${BASE_PORT}`
const ROUTE = '/plugins/dsh-cocos-workbench'

/** 断言，跑一条打一条。 */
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

// ---------------------------------------------------------------------------
// 一个自带孤儿的临时工程：一张被场景引用，一张没人用。
// ---------------------------------------------------------------------------

const PROJECT = join(tmpdir(), 'dsh-unused-badge-project')

function meta(file, uuid, importer) {
  writeFileSync(`${file}.meta`, JSON.stringify({
    ver: '1.0.28', importer, imported: true, uuid, files: [], subMetas: {}, userData: {},
  }, null, 2))
}

function makeProject() {
  rmSync(PROJECT, { recursive: true, force: true })
  mkdirSync(join(PROJECT, 'assets', 'textures'), { recursive: true })
  writeFileSync(join(PROJECT, 'package.json'), JSON.stringify({
    name: 'UnusedBadgeFixture',
    creator: { version: '4.0.0' },
  }, null, 2))

  const used = '11111111-1111-4111-8111-111111111111'
  const orphan = '22222222-2222-4222-8222-222222222222'

  // 两张 1x1 的 PNG：够真实，尺寸又不值一提。
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  )
  writeFileSync(join(PROJECT, 'assets', 'textures', 'used.png'), png)
  meta(join(PROJECT, 'assets', 'textures', 'used.png'), used, 'image')
  writeFileSync(join(PROJECT, 'assets', 'textures', 'orphan.png'), png)
  meta(join(PROJECT, 'assets', 'textures', 'orphan.png'), orphan, 'image')

  // 场景引用 used.png 的 spriteFrame 子资源。引用的就是 uuid 本体，
  // 扫描按 uuid 前缀匹配，所以子资源后缀不影响判定。
  writeFileSync(join(PROJECT, 'assets', 'Main.scene'), JSON.stringify([
    { __type__: 'cc.SceneAsset' },
    { __type__: 'cc.Sprite', _spriteFrame: { __uuid__: `${used}@f9941`, __expectedType__: 'cc.SpriteFrame' } },
  ], null, 2))
  meta(join(PROJECT, 'assets', 'Main.scene'), '77777777-7777-4777-8777-777777777777', 'scene')
  return { used, orphan }
}

// ---------------------------------------------------------------------------

async function main() {
  const expected = makeProject()

  const token = arg('token', null) ?? tokenFromStateDb()
  if (token === null) {
    console.error('verify-unused-badge: no GUI token in the state DB; pass --token.')
    process.exitCode = 1
    return
  }

  const executable = findBrowser()
  if (executable === null) {
    console.error('verify-unused-badge: no Edge or Chrome found.')
    process.exitCode = 1
    return
  }

  const userDataDir = mkdtempSync(join(tmpdir(), 'dsh-unused-badge-'))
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
    await waitFor(cdp, 'document.querySelector(\'[aria-label="打开右侧边栏"]\') !== null', 60_000, '右栏按钮')
    await click(cdp, `document.querySelector('[aria-label="打开右侧边栏"]')`)
    await waitFor(cdp, `Array.from(document.querySelectorAll('button, [role="button"], [role="tab"]'))
        .some(n => (n.textContent || '').trim() === 'Cocos 工作台')`, 30_000, 'Cocos 标签')
    await click(cdp, `Array.from(document.querySelectorAll('button, [role="button"], [role="tab"]'))
        .find(n => (n.textContent || '').trim() === 'Cocos 工作台')`)
    await waitFor(cdp, 'document.querySelector(".cw-root") !== null', 30_000, '工作台面板')

    // 插件默认是关着的（工具开关）；打开后才有项目下拉框和标签。
    await waitFor(cdp, 'document.querySelector(".cw-root [data-cw-tools]") !== null', 30_000, '开关行')
    await click(cdp, `document.querySelector('.cw-root [role="switch"][aria-checked="false"]')`)
    await waitFor(cdp, 'document.querySelector(".cw-root [data-cw-tools=\\"on\\"]") !== null', 30_000, '开关已打开')

    // 直接 POST /project 选工程：比在无项目卡里点按钮稳，也不依赖目录选择器。
    // 带 sid，因为工具开关是工作区级的，不带 sid 会让面板先闪成关闭态。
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
      return { status: r.status, ok: body === null ? null : body.ok, body: text.slice(0, 400) };
    })()`)
    check('the fixture project was accepted by POST /project',
      chosen.status === 200 && chosen.ok === true,
      `${chosen.status} ${chosen.body}`)

    // 切到资源页并等列表真的画出来。
    await waitFor(cdp, `Array.from(document.querySelectorAll('button, [role="button"], [role="tab"]'))
        .some(n => (n.textContent || '').trim() === '资源')`, 30_000, '资源标签')
    await click(cdp, `Array.from(document.querySelectorAll('button, [role="button"], [role="tab"]'))
        .find(n => (n.textContent || '').trim() === '资源')`)
    await waitFor(cdp, 'document.querySelector(".cw-assets") !== null', 30_000, '资源面板')
    await waitFor(cdp, 'document.querySelectorAll(".cw-asset-card").length > 0', 30_000, '资源卡片')

    // 角标是异步来的（/assets/usage 单独一趟），给它落下来的时间。
    await waitFor(cdp, 'document.querySelector(".cw-asset-unused-badge") !== null', 20_000, '未使用角标')
      .catch(() => null)
    // 卡片按目录渐进渲染：`.cw-asset-card` 出现不等于夹具那两张已经到了。
    // 不等到目标路径就采集，会拿到一份不含它们的列表，断言全变成 null。
    await waitFor(cdp, `Array.from(document.querySelectorAll('.cw-asset-card'))
        .some(n => n.getAttribute('data-path') === 'assets/textures/orphan.png')
        && Array.from(document.querySelectorAll('.cw-asset-card'))
        .some(n => n.getAttribute('data-path') === 'assets/textures/used.png')`, 20_000, '两张夹具卡片')

    const seen = await cdp.eval(`(() => {
      const cards = Array.from(document.querySelectorAll('.cw-asset-card'));
      return cards.map(card => ({
        path: card.getAttribute('data-path'),
        badge: card.querySelector('.cw-asset-unused-badge') !== null,
        usedBadge: card.querySelector('.cw-asset-used-badge') !== null,
        dimmed: card.classList.contains('cw-asset-card-unused'),
      }));
    })()`)

    const orphanCard = seen.find(item => item.path === 'assets/textures/orphan.png')
    const usedCard = seen.find(item => item.path === 'assets/textures/used.png')

    check('the orphan card carries the 未使用 badge',
      orphanCard !== undefined && orphanCard.badge === true,
      JSON.stringify(orphanCard ?? null))
    check('the orphan card is dimmed as well',
      orphanCard !== undefined && orphanCard.dimmed === true,
      JSON.stringify(orphanCard ?? null))
    // 二分标记：已使用打绿标，未使用打黄标，两张卡不能同时有（或同时没有）角标。
    check('the referenced card carries the 已使用 badge',
      usedCard !== undefined && usedCard.usedBadge === true,
      JSON.stringify(usedCard ?? null))
    check('the referenced card carries no 未使用 badge',
      usedCard !== undefined && usedCard.badge === false,
      JSON.stringify(usedCard ?? null))
    check('the orphan card carries no 已使用 badge',
      orphanCard !== undefined && orphanCard.usedBadge === false,
      JSON.stringify(orphanCard ?? null))

    // 前后端对账：筛选档上的计数必须等于 /assets/usage 报的孤儿数。
    const answer = await cdp.eval(`(async () => {
      const r = await fetch('${ROUTE}/assets/usage' + (${JSON.stringify(sid)} === null ? '' : '?sid=' + encodeURIComponent(${JSON.stringify(sid)})), { credentials: 'same-origin' });
      const body = await r.json();
      return {
        status: r.status,
        unused: body.ok === true ? body.data.assets.filter(a => a.kind === 'unused').length : null,
        hasUsedBy: body.ok === true && body.data.assets.some(a => typeof a.usedBy === 'number'),
      };
    })()`)
    const chip = await cdp.eval(`(() => {
      const node = Array.from(document.querySelectorAll('.cw-asset-chip'))
        .find(n => (n.textContent || '').trim().startsWith('未使用'));
      return node === undefined ? null : (node.textContent || '').trim();
    })()`)
    // 「已使用」和「未使用」必须互补：同一个文件不能两边都算。
    // 夹具里 orphan.png 是孤儿，used.png 被场景引用，所以是 1 / 1。
    const usedChip = await cdp.eval(`(() => {
      const node = Array.from(document.querySelectorAll('.cw-asset-chip'))
        .find(n => (n.textContent || '').trim().startsWith('已使用'));
      return node === undefined ? null : (node.textContent || '').trim();
    })()`)

    check('/assets/usage answers and reports exactly one orphan',
      answer.status === 200 && answer.unused === 1,
      `${answer.status} unused=${answer.unused}`)

    // 宿主进程是长驻的：改了 lib 但没重启，后端就还在跑旧模块（前端 bundle
    // 每次请求现读磁盘，所以只有后端会陈旧）。少了 usedBy 时详情栏会退回
    // 不带数字的说法，看起来像前端 bug，实际是环境没刷新——先说清楚是哪一种。
    check('/assets/usage carries the usedBy field (host restarted after build)',
      answer.hasUsedBy === true,
      answer.hasUsedBy === true
        ? 'usedBy present'
        : 'MISSING — the DSH host process predates lib/; restart it and re-run')
    check('the 未使用 chip counts the same',
      chip === '未使用 1',
      String(chip))
    check('the 已使用 chip counts the referenced one',
      usedChip === '已使用 1',
      String(usedChip))

    // --- 详情栏：引用计数顶掉裸 uuid，图片多一个「让 AI 用这张图」-------------
    //
    // 这一段验的是**用户看得见的那句话**。后端 `usedBy` 对不对由
    // verify-asset-usage.mjs 管；这里要证明它真的走到了详情栏，而且没有把
    // 那行 uuid 又漏回来——「后端改了、前端没画」正是这一版要防的失败。

    await click(cdp, `(() => {
      const card = Array.from(document.querySelectorAll('.cw-asset-card'))
        .find(n => n.getAttribute('data-path') === 'assets/textures/used.png');
      if (card === undefined) return null;
      card.click();
      return card;
    })()`)
    await waitFor(cdp, 'document.querySelector(".cw-asset-detail") !== null', 10_000, '详情栏')

    const detail = await cdp.eval(`(() => {
      const box = document.querySelector('.cw-asset-detail');
      if (box === null) return null;
      const text = (box.textContent || '').trim();
      const buttons = Array.from(box.querySelectorAll('button')).map(b => (b.textContent || '').trim());
      return { text: text, buttons: buttons };
    })()`)

    check('the detail bar says how many places reference the asset',
      detail !== null && /场景里用了\s*1\s*处/.test(detail.text),
      JSON.stringify(detail))
    // 裸 uuid 必须是**没了**，不是变淡了。用户问「这是什么」的时候，任何形式的
    // uuid 都只会增加一个他不懂的词。
    check('the detail bar no longer shows a raw uuid',
      detail !== null && !/[0-9a-f]{8}-[0-9a-f]{4}-/i.test(detail.text),
      JSON.stringify(detail?.text))
    check('an image offers the 「让 AI 用这张图」 button',
      detail !== null && detail.buttons.includes('让 AI 用这张图'),
      JSON.stringify(detail?.buttons))

    // 孤儿也必须说人话：这里要的是「没有被任何场景或预制体用到」，不是空字符串。
    await click(cdp, `(() => {
      const card = Array.from(document.querySelectorAll('.cw-asset-card'))
        .find(n => n.getAttribute('data-path') === 'assets/textures/orphan.png');
      if (card === undefined) return null;
      card.click();
      return card;
    })()`)
    await waitFor(cdp, `(() => {
      const box = document.querySelector('.cw-asset-detail');
      return box !== null && /没有被任何场景/.test(box.textContent || '');
    })()`, 10_000, '孤儿的详情说明')

    const orphanDetail = await cdp.eval(`(() => {
      const box = document.querySelector('.cw-asset-detail');
      return box === null ? null : (box.textContent || '').trim();
    })()`)
    check('an orphan says plainly that nothing references it',
      orphanDetail !== null && /没有被任何场景或预制体用到/.test(orphanDetail),
      JSON.stringify(orphanDetail))
  } finally {
    // `Cdp.close()` 是同步的（它只关 socket），接 `.catch()` 会报
    // "Cannot read properties of undefined"——上一版就是这么挂的。
    if (cdp !== undefined) cdp.close()
    // 先杀浏览器再删目录：Windows 上进程还占着 user-data-dir，删会 EPERM。
    if (browser.child.exitCode === null) killTree(browser.child.pid)
    try { rmSync(userDataDir, { recursive: true, force: true }) } catch { /* 还被占用：%TEMP% 里的一个目录无害 */ }
    rmSync(PROJECT, { recursive: true, force: true })
  }

  const failed = checks.filter((item) => !item.ok)
  console.log(`\n${checks.length - failed.length}/${checks.length} passed`)
  if (failed.length > 0) {
    for (const item of failed) console.log(`  FAILED: ${item.label}`)
    process.exitCode = 1
  }
  process.exit(failed.length > 0 ? 1 : 0)
}

/** 等 `expr` 变成真值；超时抛错，让失败停在具体那一步。 */
async function waitFor(cdp, expr, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const got = await cdp.eval(expr)
    if (got !== null && got !== undefined && got !== false) return got
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  throw new Error(`超时：${label}`)
}

/** 点一个元素；元素不存在就当作没点，交给后面的 waitFor 报错。 */
async function click(cdp, expr) {
  await cdp.eval(`(() => { const node = ${expr}; if (node !== null && node !== undefined) node.click() })()`)
}

await main()
