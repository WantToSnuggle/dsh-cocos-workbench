/**
 * t3 live-device verification: the dsh-cocos-workbench workbench as a conversation
 * right-sidebar tab. Independent headless Edge on a private CDP port; Browser
 * field must be Edg/ (never a node.js/ scene worker).
 *
 * Usage (GUI on 127.0.0.1:9335 with a fresh token):
 *   node scripts/verify-right-tab.mjs --port 9335 --token <token>
 *
 * The debugging port is chosen by the browser itself: a fixed port can still be
 * held by a headless browser some earlier script left behind, and the script would
 * then drive that browser's pages. The profile is a throw-away directory under
 * %TEMP%, removed at the end.
 *
 * GUI state is put back before the script leaves: the workbench switch, the
 * selected project and the preview all belong to the user, not to this run.
 *
 * Checks:
 *   1. GUI boots with the migrated client; no legacy sidebar.panellist entry.
 *   2. There is NO header utility "打开 Cocos 工作台" (entry lives only in the right sidebar).
 *   3. Opening the right sidebar and clicking its "Cocos 工作台" guide card opens the tab
 *      with title "Cocos 工作台", and once a project is selected the three tabs (游戏, 资源, 参数) are visible.
 *   4. Pressing ▶ 运行 starts preview; an iframe with the game loads and the
 *      engine canvas becomes non-zero.
 *   5. The live phone shell draws no on-screen keys; pressing W is mapped into a
 *      joystick drag that arrives at the game canvas as synthetic mouse events.
 *   Screenshots are written to .qa-artifacts/right-tab-*.png.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { launchBrowser, killTree } from './shared/browser.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const root = dirname(here)
const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i === -1 || i + 1 >= process.argv.length ? d : process.argv[i + 1] }
const port = Number(arg('port', '3080'))
const token = arg('token', '')
if (!token) { console.error('verify-right-tab: --token is required (fresh GUI token)'); process.exit(1) }
const EDGE = process.env.COCOS_DEVICE_BROWSER || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
const sleep = ms => new Promise(r => setTimeout(r, ms))
let failures = 0
const check = (label, ok, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${detail ? ' :: ' + detail : ''}`); if (!ok) failures++ }

class Cdp {
  #socket; #nextId = 1; #pending = new Map(); #handlers = new Map()
  contexts = new Map()
  /** socket 关闭或出错后记下原因；之后的命令直接拒绝，不让任何 Promise 永远悬着。 */
  #gone = null
  constructor(socket) {
    this.#socket = socket
    const drop = reason => {
      if (this.#gone !== null) return
      this.#gone = reason
      for (const [id, entry] of this.#pending) { this.#pending.delete(id); entry.rej(new Error(`CDP socket ${reason} before the command answered`)) }
    }
    socket.addEventListener('close', () => drop('closed'), { once: true })
    socket.addEventListener('error', () => drop('errored'), { once: true })
    socket.addEventListener('message', ev => {
      const p = JSON.parse(typeof ev.data === 'string' ? ev.data : ev.data.toString())
      if (p.id !== undefined) {
        const e = this.#pending.get(p.id); if (!e) return
        this.#pending.delete(p.id)
        p.error !== undefined ? e.rej(new Error(p.error.message)) : e.res(p.result)
      } else if (p.method && this.#handlers.has(p.method)) {
        for (const fn of this.#handlers.get(p.method)) fn(p.params)
      }
    })
    this.on('Runtime.executionContextCreated', ({ context }) => this.contexts.set(context.id, context))
    this.on('Runtime.executionContextDestroyed', ({ executionContextId }) => this.contexts.delete(executionContextId))
    this.on('Runtime.executionContextsCleared', () => this.contexts.clear())
  }
  on(method, fn) { if (!this.#handlers.has(method)) this.#handlers.set(method, []); this.#handlers.get(method).push(fn) }
  async evalInFrame(expression, urlPattern) {
    const tree = await this.send('Page.getFrameTree')
    const find = (node) => {
      if (urlPattern.test(node.frame.url || '')) return node.frame.id
      for (const child of node.childFrames || []) { const id = find(child); if (id) return id }
      return null
    }
    const frameId = find(tree.frameTree)
    if (!frameId) throw new Error(`CDP frame not found for ${urlPattern}`)
    const ctx = [...this.contexts.values()].find(c => c.auxData?.frameId === frameId)
    if (!ctx) throw new Error(`CDP execution context not found for frame ${frameId}; contexts=${[...this.contexts.values()].map(c => `${c.id}:${c.origin}:${c.auxData?.frameId}`).join(',')}`)
    const r = await this.send('Runtime.evaluate', { expression, contextId: ctx.id, returnByValue: true, awaitPromise: true })
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text)
    return r.result.value
  }
  static async attach(url) { const s = new WebSocket(url); await new Promise((res, rej) => { s.addEventListener('open', res, { once: true }); s.addEventListener('error', () => rej(new Error('ws failed ' + url)), { once: true }) }); return new Cdp(s) }
  send(method, params = {}) { if (this.#gone !== null) return Promise.reject(new Error(`CDP socket ${this.#gone}; "${method}" was not sent`)); const id = this.#nextId++; const p = new Promise((res, rej) => this.#pending.set(id, { res, rej })); this.#socket.send(JSON.stringify({ id, method, params })); return p }
  async eval(expression) { const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.text + ' ' + (r.exceptionDetails.exception?.description || '')); return r.result.value }
  async click(x, y, count = 1) { await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }); for (let i = 0; i < count; i++) { await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: i + 1 }); await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: i + 1 }) } }
  async clickSelector(sel) { const r = await this.eval(`(() => { const n=document.querySelector(${JSON.stringify(sel)}); if(!n) return null; n.scrollIntoView({block:'center'}); const b=n.getBoundingClientRect(); return {x:Math.round(b.x+b.width/2),y:Math.round(b.y+b.height/2),text:(n.textContent||'').trim().slice(0,40)} })()`); if (!r) return null; await this.click(r.x, r.y); return r }
  async shot(name) { const r = await this.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false }); writeFileSync(join(root, '.qa-artifacts', name), Buffer.from(r.data, 'base64')); return name }
  close() { try { this.#socket.close() } catch {} }
}
async function waitFor(cdp, expr, ms, label) { const end = Date.now() + ms; let last; while (Date.now() < end) { last = await cdp.eval(expr); if (last) return last; await sleep(300) } throw new Error(`timeout ${label}; last=${JSON.stringify(last)}`) }

// 一次性的 profile（%TEMP% 下），跑完删掉；以前固定用 .qa-artifacts/right-tab-profile，带着上一次的登录 cookie 和缓存。
const profile = mkdtempSync(join(tmpdir(), 'dsh-right-tab-profile-'))
mkdirSync(join(root, '.qa-artifacts'), { recursive: true })
let browser = null
let cdp
/** 工作台打开那一刻的开关和项目：脚本随后会把它们改掉，收尾时放回去。 */
let guiBefore = null
try {
  // 浏览器自己挑调试端口：固定端口会被上一个脚本留下的无头浏览器占住，连上去的就是别人的页面。
  browser = await launchBrowser(EDGE, profile, { windowSize: '1440,900', extraArgs: ['--autoplay-policy=no-user-gesture-required'] })
  const cdpPort = Number(new URL(browser.wsUrl).port)
  // Port gate: never trust a scene worker's node.js/ endpoint.
  let info
  try { const r = await fetch(`http://127.0.0.1:${cdpPort}/json/version`); if (r.ok) info = await r.json() } catch { /* reported below */ }
  if (!info) throw new Error('no CDP endpoint on port ' + cdpPort)
  console.log('CDP Browser field:', info.Browser)
  check('CDP endpoint is Edge, not a cocos-cli node.js scene worker', /Edg\//.test(info.Browser), info.Browser)
  if (!/Edg\//.test(info.Browser)) throw new Error('wrong CDP endpoint')

  const target = await (await fetch(`http://127.0.0.1:${cdpPort}/json/new?${encodeURIComponent(`http://127.0.0.1:${port}/?token=${encodeURIComponent(token)}`)}`, { method: 'PUT' })).json()
  cdp = await Cdp.attach(target.webSocketDebuggerUrl)
  await cdp.send('Page.enable'); await cdp.send('Runtime.enable')
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
  await waitFor(cdp, 'document.readyState === "complete"', 30000, 'GUI document ready')
  await sleep(4000)
  // A plugin reinstall makes the GUI reload its bundles: the page can be
  // "complete" while still showing "Loading plugins…" with no workspace rows.
  // Wait for the workspace list before asserting on the loaded DOM.
  await waitFor(cdp, `document.querySelectorAll('[data-row-key^="workspace:"]').length > 0`, 40000, 'workspace list after plugin reload')

  // 1. legacy left sidebar must not contain a Cocos workbench button.
  const legacy = await cdp.eval(`Array.from(document.querySelectorAll('[data-slot="sidebar.panellist"] button,[data-slot="sidebar.panellist"] [role="button"]')).filter(n=>/cocos|工作台/i.test((n.textContent||'')+(n.getAttribute('title')||'')+(n.getAttribute('aria-label')||''))).length`)
  check('no legacy Cocos row in sidebar.panellist', legacy === 0, `${legacy} row(s)`)
  await cdp.shot('right-tab-1-gui.png')

  // Dismiss any first-run modal (e.g. dsh-windows-mcp welcome) that would
  // swallow real pointer events. Click "知道了"/close with a real pointer.
  const dismissed = await cdp.eval(`(() => {
    const dlg = document.querySelector('.dwmc-dialog,[role="dialog"]');
    if (!dlg) return null;
    const btn = Array.from(dlg.querySelectorAll('button')).find(n => /知道了|关闭|close|跳过/i.test((n.textContent||'')+(n.getAttribute('aria-label')||''))) || dlg.querySelector('button');
    if (!btn) return null;
    btn.scrollIntoView({block:'center'});
    const r = btn.getBoundingClientRect();
    return {x:Math.round(r.x+r.width/2), y:Math.round(r.y+r.height/2), text:(btn.textContent||'').trim().slice(0,20)};
  })()`)
  if (dismissed) { console.log('dismiss modal', JSON.stringify(dismissed)); await cdp.click(dismissed.x, dismissed.y); await sleep(800) }

  // 2. enter a real session (entry lives only in the right sidebar). A fresh GUI
  // may start in the workspace-selector phase; click OpenCocos first to reveal sessions.
  const wsRect = await cdp.eval(`(() => {
    const row=Array.from(document.querySelectorAll('[data-row-key^="workspace:"]')).find(n=>(n.textContent||'').includes('OpenCocos'));
    if(!row) return null; row.scrollIntoView({block:'center'}); const b=row.getBoundingClientRect(); return {x:Math.round(b.x+b.width/2),y:Math.round(b.y+b.height/2),text:(row.textContent||'').trim().slice(0,40)};
  })()`)
  // The workspace row's click target is its NAME element, not the row wrapper
  // (same as verify-project-picker's 6.0 group). Clicking the row is a silent
  // no-op that leaves the session list empty.
  if (wsRect) {
    console.log('select workspace', JSON.stringify(wsRect))
    await cdp.eval(`(() => {
      const row=Array.from(document.querySelectorAll('[data-row-key^="workspace:"]')).find(n=>(n.textContent||'').includes('OpenCocos'));
      const label=row && Array.from(row.querySelectorAll('*')).find(n=>(n.textContent||'').trim()==='OpenCocos');
      (label||row)?.click();
    })()`)
    await sleep(6000)
  }
  // A workspace may open onto an empty composer; clicking a session title in
  // the recent list is what puts the UI into the active conversation phase.
  // After a plugin reinstall the GUI can still be settling, so give the session
  // list time to appear before giving up (diagnose what rows exist if it doesn't).
  const sessionDump = await cdp.eval(`(() => { const keys=Array.from(document.querySelectorAll('[data-row-key]')).map(n=>n.getAttribute('data-row-key')); return {total:keys.length, session:keys.filter(k=>k.startsWith('session:')).slice(0,6), workspace:keys.filter(k=>k.startsWith('workspace:')).slice(0,6)} })()`)
  console.log('ROW DUMP after workspace:', JSON.stringify(sessionDump))
  let sessionRect = await cdp.eval(`(() => {
    const row=Array.from(document.querySelectorAll('[data-row-key^="session:"]')).find(n=>(n.textContent||'').trim().length>6) || document.querySelector('[data-row-key^="session:"]');
    if(!row) return null; row.scrollIntoView({block:'center'}); const t=row.querySelector('.wnFoaW_title')||row; const b=t.getBoundingClientRect(); return {x:Math.round(b.x+b.width/2),y:Math.round(b.y+b.height/2),text:t.textContent.trim().slice(0,40)};
  })()`)
  if (!sessionRect) {
    // The workspace click is flaky: sometimes the name element is not the
    // target, sometimes the row wrapper is. probe4 succeeded with row.click().
    // Retry the workspace selection both ways before giving up.
    for (let w = 0; w < 3 && !sessionRect; w++) {
      await cdp.eval(`(() => {
        const row=Array.from(document.querySelectorAll('[data-row-key^="workspace:"]')).find(n=>(n.textContent||'').includes('OpenCocos'));
        if(row) row.click();
      })()`)
      await sleep(2500)
      sessionRect = await cdp.eval(`(() => {
        const row=Array.from(document.querySelectorAll('[data-row-key^="session:"]')).find(n=>(n.textContent||'').trim().length>6) || document.querySelector('[data-row-key^="session:"]');
        if(!row) return null; row.scrollIntoView({block:'center'}); const t=row.querySelector('.wnFoaW_title')||row; const b=t.getBoundingClientRect(); return {x:Math.round(b.x+b.width/2),y:Math.round(b.y+b.height/2),text:t.textContent.trim().slice(0,40)};
      })()`)
    }
    // The recent-session list may be collapsed; expand it and retry.
    await cdp.eval(`(() => { const b=Array.from(document.querySelectorAll('button,[role="button"]')).find(n=>/展开其余|查看全部|更多会话|expand/i.test(n.textContent||'')); if(b) b.click() })()`)
    await sleep(3000)
    // Last resort: some fresh profiles only expose session rows after a short
    // additional settle; retry the DOM read up to 10 times.
    for (let i = 0; i < 10 && !sessionRect; i++) {
      await sleep(1000)
      sessionRect = await cdp.eval(`(() => {
        const row=Array.from(document.querySelectorAll('[data-row-key^="session:"]')).find(n=>(n.textContent||'').trim().length>6) || document.querySelector('[data-row-key^="session:"]');
        if(!row) return null; row.scrollIntoView({block:'center'}); const t=row.querySelector('.wnFoaW_title')||row; const b=t.getBoundingClientRect(); return {x:Math.round(b.x+b.width/2),y:Math.round(b.y+b.height/2),text:t.textContent.trim().slice(0,40)};
      })()`)
    }
    sessionRect = sessionRect || await cdp.eval(`(() => {
      const row=Array.from(document.querySelectorAll('[data-row-key^="session:"]')).find(n=>(n.textContent||'').trim().length>6) || document.querySelector('[data-row-key^="session:"]');
      if(!row) return null; row.scrollIntoView({block:'center'}); const t=row.querySelector('.wnFoaW_title')||row; const b=t.getBoundingClientRect(); return {x:Math.round(b.x+b.width/2),y:Math.round(b.y+b.height/2),text:t.textContent.trim().slice(0,40)};
    })()`)
  }
  check('a conversation session row exists', !!sessionRect, sessionRect?.text || 'none')
  if (!sessionRect) throw new Error('no session row')
  await cdp.eval(`(() => { const row=Array.from(document.querySelectorAll('[data-row-key^="session:"]')).find(n=>(n.textContent||'').includes(${JSON.stringify(sessionRect.text.slice(0, 8))})); if(row) row.click() })()`)
  await sleep(1500)
  const headerBtn = await cdp.eval(`document.querySelector('[data-slot="conversation.session.header.utilities"] [title="打开 Cocos 工作台"]') !== null`)
  check('NO header utility "打开 Cocos 工作台" (entry lives only in right sidebar)', headerBtn === false, `header button present=${headerBtn}`)
  await cdp.shot('right-tab-2-no-header-button.png')

  // 3. open the right sidebar and click the "Cocos 工作台" guide card.
  //    Mirror the proven probe: each round dismiss first-run overlays, ensure the
  //    rightbar is open, then click the DEEPEST visible "Cocos 工作台" element —
  //    the host renders nested nodes and the outer button is not the click target.
  //    Retry the whole sequence: a swallowed first click leaves no tab behind.
  //    The host wires the guide card to openTab itself; the plugin has no call.
  const findCard = `(() => {
    const vh=window.innerHeight, vw=window.innerWidth;
    const all=Array.from(document.querySelectorAll('*')).filter(n=>(n.textContent||'').trim()==='Cocos 工作台'||(n.getAttribute('title')||'').includes('Cocos'));
    // Only elements actually inside the viewport can be hit by a real pointer.
    // Off-screen matches (e.g. a scrolled-out duplicate at y=-7000) are decoys.
    const vis=all.map(n=>{const r=n.getBoundingClientRect();return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2),w:r.width,h:r.height,tag:n.tagName}})
      .filter(v=>v.w>10&&v.h>10&&v.x>0&&v.x<vw&&v.y>0&&v.y<vh);
    return vis.length?vis[vis.length-1]:null;
  })()`
  let guideRect = null
  let tabOpened = false
  for (let i = 0; i < 6 && !tabOpened; i++) {
    await cdp.eval(`(() => { const b=Array.from(document.querySelectorAll('button')).find(n=>/知道了/i.test(n.textContent||'')); if(b) b.click() })()`)
    await sleep(300)
    guideRect = await cdp.eval(findCard)
    if (!guideRect) {
      await cdp.eval(`(() => { const b=Array.from(document.querySelectorAll('button,[role="button"]')).find(n=>/打开右侧边栏/i.test(n.getAttribute('aria-label')||'')); if(b) b.click() })()`)
      await sleep(2000)
      guideRect = await cdp.eval(findCard)
    }
    if (!guideRect) continue
    await cdp.click(guideRect.x, guideRect.y)
    await sleep(3000)
    tabOpened = await cdp.eval(`document.querySelector('.cw-root') !== null`)
  }
  check('right-sidebar guide card "Cocos 工作台" is visible', !!guideRect, guideRect ? `@${guideRect.x},${guideRect.y}` : 'none')
  if (!guideRect) throw new Error('no guide card')
  if (!tabOpened) throw new Error('Cocos tab body did not open after clicking the guide card')
  await sleep(1500)
  // 工作区级开关默认关闭，关闭态只画环境卡；下面每一步都要看到项目界面，所以先把它打开。
  // 已经开着时这一下是空操作。
  await waitFor(cdp, `document.querySelector('.cw-root [data-cw-tools]') !== null`, 20000, 'the switch bar')
  // 改动之前先记下用户的设置：开关的开/关，和已选项目（没选就是 null）。
  guiBefore = await cdp.eval(`(() => {
    const root = document.querySelector('.cw-root');
    const dropdown = root?.querySelector('.cw-tools select.cw-proj-select[aria-label="项目"]');
    return { toolsOn: root.querySelector('[data-cw-tools]').getAttribute('data-cw-tools') === 'on', project: dropdown?.value || null };
  })()`)
  await cdp.eval(`(() => {
    const toggle = document.querySelector('.cw-root [role="switch"][aria-checked="false"]');
    if (toggle !== null && toggle.disabled === false) toggle.click();
  })()`)
  await waitFor(cdp, `document.querySelector('.cw-root [data-cw-tools="on"]') !== null`, 20000, 'the switch turned on')
  await sleep(800)
  const tab = await cdp.eval(`(() => {
    const root=document.querySelector('.cw-root'); if(!root) return null;
    const tabs=Array.from(root.querySelectorAll('.cw-tabs button')).map(n=>(n.textContent||'').trim());
    // 没选项目时标题是「未选择项目」；已选项目后标题行没有了，项目显示在顶栏的下拉框里。
    const title=(root.querySelector('.cw-title')?.textContent||'').trim();
    const dropdown=root.querySelectorAll('.cw-tools select.cw-proj-select[aria-label="项目"]').length;
    const sidebar=document.querySelector('[data-slot="rightbar"]');
    return { tabs, title, dropdown, insideRightbar: !!(sidebar && sidebar.contains(root)), bodyText: (root.textContent||'').slice(0,200) };
  })()`)
  console.log('TAB STATE', JSON.stringify(tab, null, 2))
  check('Cocos tab body appeared', !!tab)
  check('tab is inside the right sidebar', !!tab?.insideRightbar, `insideRightbar=${tab?.insideRightbar}`)
  // 标签行和顶栏的项目下拉框只在选了项目之后才画；没有项目时标题是「未选择项目」，此时都不画。
  check('tabs and the project dropdown come with a project: shown when one is selected, absent otherwise',
    !!tab && (tab.title === '未选择项目'
      ? tab.tabs.length === 0 && tab.dropdown === 0
      : tab.dropdown === 1 && tab.tabs.join(',') === '游戏,资源,参数'),
    `${tab?.title}: ${tab?.tabs?.join(', ') || ''} dropdown=${tab?.dropdown}`)
  await cdp.shot('right-tab-3-tab-open.png')

  // 4. run the preview: click ▶ 运行, wait for iframe + canvas.
  // A fresh/installed profile deliberately does NOT persist the selected
  // project (design decision). If the tab still shows "未选择项目", pick
  // MyCocos4Game from the candidate rows in the project card first.
  // The tab may already show a different project (e.g. HelloCocos). Explicitly
  // select MyCocos4Game — the tank game used by the virtual-key assertions below.
  // 已选了别的项目时没有候选行可点：换项目走顶栏的下拉框（设新值 + 触发 change）。
  let picked = await cdp.eval(`(() => {
    const root=document.querySelector('.cw-root');
    // 已选项目：只看下拉框当前项的文字和 value — 下拉框的 textContent 列着所有候选的
    // 名字，搜整块 root.textContent 永远会命中。
    const dropdown=root?.querySelector('.cw-tools select.cw-proj-select[aria-label="项目"]');
    if(dropdown){
      const shown=(dropdown.options[dropdown.selectedIndex]?.textContent||'').trim();
      if(shown==='MyCocos4Game'||(dropdown.value||'').includes('MyCocos4Game')) return 'already-selected';
      const option=Array.from(dropdown.options).find(o=>(o.value||'').includes('MyCocos4Game'));
      if(!option) return 'no-candidate';
      dropdown.value=option.value;
      dropdown.dispatchEvent(new Event('change',{bubbles:true}));
      return 'dropdown';
    }
    const row=Array.from(document.querySelectorAll('.cw-pick-row[data-project-path]'))
      .find(n=>(n.getAttribute('data-project-path')||'').includes('MyCocos4Game'));
    if(!row) return 'no-candidate';
    row.click(); return 'clicked';
  })()`)
  console.log('project pick:', picked)
  if (picked === 'clicked') {
    await waitFor(cdp, `(() => { const r=document.querySelector('.cw-root'); return !!r && (r.textContent||'').includes('MyCocos4Game') && !(r.textContent||'').includes('未选择项目') })()`, 20000, 'project selected via candidate')
  }
  if (picked === 'dropdown') {
    await waitFor(cdp, `(() => { const d=document.querySelector('.cw-root .cw-tools select.cw-proj-select[aria-label="项目"]'); return !!d && ((d.options[d.selectedIndex]?.textContent||'').trim()==='MyCocos4Game' || (d.value||'').includes('MyCocos4Game')) })()`, 20000, 'project switched via dropdown')
  }
  // If MyCocos4Game was already selected there is no candidate row (the top-bar
  // dropdown is the way to switch); that's fine. If it was in neither place,
  // force one via POST /project.
  // The path is overridable so this runs against your own workspace layout.
  if (picked === 'no-candidate') {
    const forcedProject = process.env.RIGHT_TAB_PROJECT
      ?? 'E:/A08_AIGC/game/OpenCocos/projects/MyCocos4Game'
    const picked2 = await cdp.eval(`(async () => {
      const r = await fetch('/plugins/dsh-cocos-workbench/project', {method:'POST', headers:{'content-type':'application/json'}, credentials:'same-origin', body:JSON.stringify({path:${JSON.stringify(forcedProject)}})});
      return r.status;
    })()`)
    console.log('project POST fallback status:', picked2)
  }
  // DOM click is used for the app action: real pointer events on the run button
  // were observed to be swallowed by the sidebar frame, and the RTL under test
  // is the tab registration / preview wiring. 下面的输入映射用的是真实按键。
  // 「▶ 运行」只在「游戏」标签激活时才画：点之前先确认停在「游戏」上（默认就是）。
  await cdp.eval(`(() => { const on=document.querySelector('.cw-root .cw-tab-on'); if(on && (on.textContent||'').trim()==='游戏') return; const t=Array.from(document.querySelectorAll('.cw-root .cw-tabs button')).find(n=>(n.textContent||'').trim()==='游戏'); if(t) t.click(); })()`)
  // 「▶ 运行」要等 /state 报告了项目才画：刚选完就去读会读不到，然后被当成「没有运行按钮」。
  try {
    await waitFor(cdp, `Array.from(document.querySelectorAll('.cw-root button')).some(n => /▶ 运行|重新运行/.test(n.textContent || ''))`, 20000, 'the run button once a project is selected')
  } catch (error) { console.error(String(error?.message ?? error)) }
  const runBtn = await cdp.eval(`(() => { const b=Array.from(document.querySelectorAll('.cw-root button')).find(n=>/▶ 运行|重新运行/.test(n.textContent||'')); if(!b) return null; const label=b.textContent.trim(); b.click(); return {text:label} })()`)
  check('run button is available', !!runBtn, runBtn?.text || 'none')
  await sleep(1500)
  // Wait for /state to report a project before running — a fresh session can
  // mount the tab before the profile-level /state fetch settles.
  // 已选项目后标题行没有了：项目名是顶栏下拉框当前项的文字，value 是项目路径。
  await waitFor(cdp, `(() => { const d=document.querySelector('.cw-root .cw-tools select.cw-proj-select[aria-label="项目"]'); return !!d && ((d.options[d.selectedIndex]?.textContent||'').trim()==='MyCocos4Game' || (d.value||'').includes('MyCocos4Game')) })()`, 20000, 'project state loaded')
  // 选了项目之后标签行才出现，顺序是「游戏」「资源」「参数」。旧结构里预览视图会让位给
  // iframe，所以要赶在跑之前断言；新结构里标签行一直在，跑起来之后下面还会再断言一次。
  const tabsPicked = await cdp.eval(`Array.from(document.querySelectorAll('.cw-root .cw-tabs button')).map(n=>(n.textContent||'').trim())`)
  check('three workbench tabs are visible (游戏, 资源, 参数) in that order once a project is selected',
    tabsPicked.join(',') === '游戏,资源,参数', Array.isArray(tabsPicked) ? tabsPicked.join(', ') : String(tabsPicked))
  const runBtn2 = await cdp.eval(`(() => { const b=Array.from(document.querySelectorAll('.cw-root button')).find(n=>/▶ 运行|重新运行/.test(n.textContent||'')); if(!b) return null; const label=b.textContent.trim(); b.click(); return {text:label} })()`)
  console.log('run re-click after state settle:', runBtn2?.text)
  await sleep(1500)
  console.log('after run click:', await cdp.eval(`(() => { const r=document.querySelector('.cw-root'); return r ? (r.textContent||'').slice(-120) : 'no-root' })()`))
  // A build can take >20s; poll status text and the iframe together. If the
  // tab body vanished (tab closed), reopen it via the sidebar guide card — but do
  // NOT click run again, which would restart the state machine (rare; keepMounted).
  let previewReady = false
  const previewDeadline = Date.now() + 120000
  while (Date.now() < previewDeadline && !previewReady) {
    const snap = await cdp.eval(`(() => {
      const root=document.querySelector('.cw-root');
      const frame=document.querySelector('.cw-root iframe.cw-frame');
      const status=root ? Array.from(root.querySelectorAll('*')).find(n=>n.children.length===0 && /building|ready|failed/.test(n.textContent||'') && (n.textContent||'').trim().length<20) : null;
      return { hasRoot:!!root, hasFrame:!!frame, status:(status?.textContent||'').trim(), bodyTail:(root?.textContent||'').slice(-60) };
    })()`)
    previewReady = snap.hasFrame
    if (!previewReady && !snap.hasRoot) {
      console.log('tab closed during build; reopening via sidebar guide card')
      await cdp.eval(`(() => { const b=Array.from(document.querySelectorAll('button,[role="button"]')).find(n=>(n.textContent||'').trim()==='Cocos 工作台'); if(b) b.click() })()`)
    }
    if (!previewReady) { console.log('build wait:', JSON.stringify(snap)); await sleep(2000) }
  }
  check('preview iframe .cw-frame exists', previewReady)
  if (!previewReady) throw new Error('preview iframe did not appear within 120s')
  // 预览住在「游戏」页里，运行时标签行仍在（不再是 iframe 接管整个面板的视图）。
  const tabsRunning = await cdp.eval(`Array.from(document.querySelectorAll('.cw-root .cw-tabs button')).map(n=>(n.textContent||'').trim()).join(',')`)
  check('the tab row is still there while the preview runs', tabsRunning === '游戏,资源,参数', tabsRunning)
  const frameInfo = await cdp.eval(`(() => { const f=document.querySelector('.cw-root iframe.cw-frame'); return { src:f?.getAttribute('src'), sandbox:f?.getAttribute('sandbox'), inFlush: !!f?.closest('.cw-body-flush') } })()`)
  console.log('FRAME', JSON.stringify(frameInfo))
  check('iframe src points to the live device shell', /\/__device\//.test(frameInfo.src || ''), frameInfo.src)
  check('iframe keeps cw-body-flush直子元素 (no 300x150 regression)', frameInfo.inFlush === true)
  await cdp.shot('right-tab-4-preview.png')

  // 5. The device shell is served by the very preview server the workbench just
  // started (frameInfo.src). The workbench screenshot above proves the tab's
  // iframe renders it. For canvas + virtual-key introspection we open that exact
  // URL as a standalone CDP target: cross-process OOPIF introspection from the
  // GUI page session is unreliable, but the shell and its game frame are
  // same-origin to each other, so a top-level target sees the whole tree.
  check('preview iframe src is the live device shell URL', /\/__device\//.test(frameInfo.src || ''), frameInfo.src)
  const deviceTarget = await (await fetch(`http://127.0.0.1:${cdpPort}/json/new?${encodeURIComponent(frameInfo.src)}`, { method: 'PUT' })).json()
  const dev = await Cdp.attach(deviceTarget.webSocketDebuggerUrl)
  let devCdp = dev
  try {
    await dev.send('Page.enable'); await dev.send('Runtime.enable')
    await dev.send('Emulation.setDeviceMetricsOverride', { width: 1000, height: 760, deviceScaleFactor: 1, mobile: false })
    await waitFor(dev, 'document.readyState === "complete"', 30000, 'device shell ready')

    // game canvas inside the shell's own inner iframe.
    const canvasExpr = `(() => {
      const inner = Array.from(document.querySelectorAll('iframe')).find(f => /\\/game\\//.test(f.getAttribute('src') || ''));
      const c = inner?.contentDocument?.getElementById('GameCanvas');
      return c && c.width > 0 && c.height > 0 ? { w: c.width, h: c.height, src: inner.getAttribute('src') } : null;
    })()`
    const canvas = await waitFor(dev, canvasExpr, 60000, 'game canvas in device shell')
    check('game canvas has non-zero size', canvas.w > 0 && canvas.h > 0, `${canvas.w}x${canvas.h} (${canvas.src})`)

    await waitFor(dev, `document.querySelector('.cw-screen') !== null && document.querySelectorAll('[data-k]').length === 0`, 30000, 'phone shell without on-screen keys')
    const keys = await dev.eval(`Array.from(document.querySelectorAll('[data-k]')).map(n => n.getAttribute('data-k'))`)
    check('the phone shell draws no on-screen keys', keys.length === 0, keys.join(','))

    // WASD → 摇杆：先在游戏画布上挂监听记录到达的合成鼠标事件，再用真实按键按 W。
    await dev.eval(`(() => {
      const inner = Array.from(document.querySelectorAll('iframe')).find(f => /\\/game\\//.test(f.getAttribute('src') || ''));
      const c = inner?.contentDocument?.getElementById('GameCanvas');
      window.__cwMouse = [];
      for (const type of ['mousedown', 'mousemove', 'mouseup']) {
        c.addEventListener(type, e => window.__cwMouse.push(type + '@' + e.clientX + ',' + e.clientY), true);
      }
      window.__cwCanvas = { w: c.clientWidth, h: c.clientHeight };
    })()`)
    await dev.send('Input.dispatchKeyEvent', { type: 'keyDown', code: 'KeyW', key: 'w', windowsVirtualKeyCode: 87, nativeVirtualKeyCode: 87 })
    await sleep(300)
    await dev.send('Input.dispatchKeyEvent', { type: 'keyUp', code: 'KeyW', key: 'w', windowsVirtualKeyCode: 87, nativeVirtualKeyCode: 87 })
    await sleep(200)
    const mouse = await dev.eval(`window.__cwMouse`)
    const size = await dev.eval(`window.__cwCanvas`)
    const rows = (mouse ?? []).map(row => { const [type, at] = row.split('@'); const [x, y] = at.split(',').map(Number); return { type, x, y } })
    // 断言的是「一次摇杆拖动」的形状：从锚点按下、至少一次向上挪、最后松开。鼠标事件的条数
    // 由输入映射决定（它现在会多发一条 move），写死条数会让一次正确的拖动报红。
    check('pressing W drags a virtual stick up from the lower-left of the game canvas',
      rows.length >= 3 && rows[0].type === 'mousedown' && rows[rows.length - 1].type === 'mouseup'
        && Math.abs(rows[0].x - 0.17 * size.w) < 2 && Math.abs(rows[0].y - 0.78 * size.h) < 2
        && rows.some((row, index) => index > 0 && index < rows.length - 1 && row.type === 'mousemove'
          && Math.abs(row.x - rows[0].x) < 2 && row.y < rows[0].y - 0.2 * Math.min(size.w, size.h)),
      JSON.stringify(mouse))
    await dev.shot('right-tab-5-input-mapping.png')
  } finally {
    if (devCdp) devCdp.close()
  }
} catch (e) {
  console.error('VERIFY ERROR', e.stack || e)
  failures++
} finally {
  // GUI 状态还原：脚本打开了开关、把项目换成 MyCocos4Game、起了预览。这些都是用户的设置，
  // 跑完放回去；必须在关掉 CDP 之前做。开关走面板自己的那一下（它知道会话 id），裸 POST
  // /tools 没有 sid 会被拒。原本没选项目时没法「清掉」选择（/project 只接受一个存在的项目），
  // 如实记一笔。
  if (cdp && guiBefore !== null) {
    const restored = await cdp.eval(`(async () => {
      const post = (path, body) => fetch('/plugins/dsh-cocos-workbench' + path, { method: 'POST', headers: { 'content-type': 'application/json' }, credentials: 'same-origin', body: JSON.stringify(body) }).then((response) => response.status, () => -1);
      const out = { previewStop: await post('/preview/stop', {}) };
      const wanted = ${JSON.stringify(guiBefore.project)};
      const current = document.querySelector('.cw-root .cw-tools select.cw-proj-select[aria-label="项目"]')?.value || null;
      if (wanted !== null && wanted !== current) out.project = await post('/project', { path: wanted });
      if (wanted === null && current !== null) out.note = 'no project was selected before the run; the selection cannot be cleared';
      if (${guiBefore.toolsOn ? 'false' : 'true'}) {
        const toggle = document.querySelector('.cw-root [role="switch"][aria-checked="true"]');
        if (toggle !== null && toggle.disabled === false) { toggle.click(); out.switchedOff = true; }
      }
      return out;
    })()`).catch(error => ({ error: `GUI state was NOT restored: ${error instanceof Error ? error.message : String(error)}` }))
    console.log('GUI state restore:', JSON.stringify(restored))
    check('GUI state (switch, project, preview) is put back', restored?.error === undefined, restored?.error ?? JSON.stringify(restored))
  }
  if (cdp) cdp.close()
  // 整棵进程树一起收：只 kill 主进程会留下渲染子进程。
  if (browser !== null && browser.child.exitCode === null) killTree(browser.child.pid)
  // 浏览器是异步写 profile 的，进程刚收走就删会撞上还被占用的文件。
  await sleep(800)
  try { rmSync(profile, { recursive: true, force: true }) } catch { /* 还被占用：%TEMP% 里的一个目录无害 */ }
}
console.log(failures === 0 ? 'ALL RIGHT-TAB CHECKS PASSED' : `${failures} RIGHT-TAB CHECK(S) FAILED`)
process.exitCode = failures === 0 ? 0 : 1
