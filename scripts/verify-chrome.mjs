/**
 * 桌面壳的回归用例。
 *
 * 选中 web-desktop 之后，预览页不该再画手机：没有银边机身、没有刘海镜头、
 * 屏幕按 16:9 长、横竖两个按钮隐藏。理由不是好看——web-desktop 的产物是给
 * 浏览器窗口看的，套一只手机等于告诉用户「这是手机布局」，而它并不是。
 *
 * 这里用假游戏夹具而不是真项目：真项目会构建、会跑引擎，而要验的只是壳自己
 * 有没有按 chrome 换装。
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { findBrowser, launchBrowser } from './shared/browser.mjs'
import { Cdp } from './shared/cdp.mjs'
import { renderDevicePage } from '../lib/preview/device.js'

const PLUGIN_ROOT = fileURLToPath(new URL('..', import.meta.url))
const ARTIFACTS = join(PLUGIN_ROOT, '.qa-artifacts')

/**
 * 最小引擎替身：只让壳能认出「游戏起来了」，不关心引擎做了什么。
 *
 * canvas 铺满窗口、页面不留边：真实的 web-desktop 产物带 `exactFitScreen: true`，
 * 这里照做，否则夹具会自带滚动条，截图里那道竖条会被误认成壳的问题。
 */
const FAKE_GAME = `<!doctype html>
<html><head><meta charset="utf-8"><title>fake</title>
<style>html,body{margin:0;padding:0;overflow:hidden;background:#000}canvas{display:block;width:100vw;height:100vh}</style>
</head>
<body><canvas id="GameCanvas" width="960" height="640"></canvas>
<script>
window.cc = {
  view: {
    getDesignResolutionSize: function () { return { width: 960, height: 640 }; },
    getVisibleSize: function () { return { width: 960, height: 640 }; },
    setDesignResolutionSize: function () {},
    emit: function () {},
    on: function () {}
  },
  director: { getScene: function () { return { getChildByName: function () { return null; } }; } }
};
</script></body></html>`

/**
 * web-desktop 真实产物的形状：页眉、页脚、写死尺寸的 GameDiv 与 canvas。
 *
 * cocos-cli 的 web-desktop 模板就是这么生成的（static/build-templates/web-desktop/
 * index.ejs 用 previewWidth/previewHeight 写进 style 与 canvas 属性）。壳必须把这三样
 * 都处理掉，否则页面比视口大、画面只露左上角。位图尺寸会跟着 setCanvasSize 变，
 * 所以这里用一个会真的记录调用的引擎替身。
 */
const FAKE_DESKTOP_GAME = `<!doctype html>
<html><head><meta charset="utf-8"><title>fake desktop</title>
<style>body{margin:0;text-align:center;font-family:sans-serif}.header{font-size:24px;margin:12px}.footer{margin:12px;color:#888}</style>
</head>
<body>
<h1 class="header">game</h1>
<div id="GameDiv" cc_exact_fit_screen="false" style="width: 1280px; height: 960px;">
  <div id="Cocos3dGameContainer"><canvas id="GameCanvas" width="1280" height="960" tabindex="99"></canvas></div>
</div>
<p class="footer">Created with Cocos Creator</p>
<script>
window.__resizeCount = 0;
window.cc = {
  view: {
    getDesignResolutionSize: function () { return { width: 960, height: 640 }; },
    getVisibleSize: function () { return { width: 960, height: 640 }; },
    setDesignResolutionSize: function () {},
    emit: function () {},
    on: function () {}
  },
  director: { getScene: function () { return { getChildByName: function () { return null; } }; } }
};
window.addEventListener('resize', function () { window.__resizeCount += 1; });
</script></body></html>`

const results = []

function check(name, ok, detail) {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name} — ${detail}`)
}

/**
 * 判断光弧是不是「深科技蓝 + 亮高光」。
 *
 * 不写死具体色值：光弧的颜色是要调的（用户已经改过两次——白 → 浅青蓝 → 深科技蓝），
 * 断言写死 `86,196,255` 会让每次调色都变成「测试挂了」。但也不能只查「是不是蓝」：
 * 浅青 `#56c4ff` 的 B−R 同样是 169，一样能通过，那这条断言就守不住「深一点」。
 *
 * 所以拆成两条同时成立，正好对上用户说的「深一点、亮一点」：
 *   1. 深主体：B−R >= 80 且感知亮度 < 130。`#007aff` 亮度 101、`#56c4ff` 亮度 170，
 *      这一条把「深」和「浅」分开。
 *   2. 亮高光：B >= 240 且感知亮度 > 160。**必须看亮度，不能只看 B**——深蓝
 *      `#007aff` 的 B 也是 255，光查 B 会让主体自己冒充高光（这条第一版就是这么
 *      误通过的）。
 * 两条还必须命中**不同的**色标，否则「深」「亮」还是同一个颜色。
 *
 * 取色标时不能只挑「最亮的那一个」：光弧有深蓝的 0.9 半透明段、深蓝实色段和
 * 高光段三截，只挑最亮会永远挑到高光，深主体那一段就漏检了。
 *
 * @param {string} image - `getComputedStyle(el, '::after').backgroundImage`
 */
function ringColorVerdict(image) {
  const colors = [...String(image).matchAll(/rgba?\(\s*(\d+),\s*(\d+),\s*(\d+)/g)]
    .map((m) => {
      const [r, g, b] = [Number(m[1]), Number(m[2]), Number(m[3])]
      // 感知亮度（ITU-R BT.601），够用来区分「深」和「亮」。
      return { r, g, b, luma: 0.299 * r + 0.587 * g + 0.114 * b }
    })
  const deep = colors.find((c) => c.b - c.r >= 80 && c.luma < 130)
  const bright = colors.find((c) => c.b >= 240 && c.luma > 160 && c !== deep)
  const show = (c) => (c === undefined ? 'none' : `rgb(${c.r},${c.g},${c.b})@${c.luma.toFixed(0)}`)
  return {
    ok: deep !== undefined && bright !== undefined,
    deep: show(deep),
    bright: show(bright),
    stops: colors.length,
  }
}

/**
 * 起一个只发假游戏的静态服务器，并把 chrome 传给预览页。
 *
 * 路径形状和真实预览一致（`/__device/` 与 `/game/`），否则壳里那条同源
 * 假设会不成立，测出来的东西跟线上不是一回事。
 */
async function startFixture(chrome, game = FAKE_GAME) {
  const server = createServer((request, response) => {
    const path = (request.url ?? '/').split('?')[0]
    if (path === '/' || path === '/__device/' || path === '/__device') {
      const html = renderDevicePage({
        designWidth: 960,
        designHeight: 640,
        gameBasePath: '/game/',
        eventsPath: '/events',
        lanPath: '/lan',
        lanStopPath: '/lan/stop',
        agentPath: '/agent',
        chrome,
        locale: 'zh',
      })
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      response.end(html)
      return
    }
    if (path === '/game/' || path === '/game/index.html') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      response.end(game)
      return
    }
    if (path === '/events') {
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
      return
    }
    response.writeHead(404)
    response.end('no')
  })
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  return { server, base: `http://127.0.0.1:${server.address().port}` }
}

/**
 * 壳里的装束快照。
 *
 * `camera` 用 getComputedStyle 而不是查 DOM：镜头元素两种壳里都在，手机壳靠 CSS
 * 决定画不画——查 DOM 会得到「它一直在」，验不出任何东西。
 */
const READ = `(() => {
  const screen = document.getElementById('cw-screen');
  const phone = document.querySelector('.cw-phone');
  const camera = document.querySelector('.cw-camera');
  const landscapeBtn = document.getElementById('cw-landscape');
  const portraitBtn = document.getElementById('cw-portrait');
  const sr = screen === null ? null : screen.getBoundingClientRect();
  const pr = phone === null ? null : phone.getBoundingClientRect();
  const style = el => (el === null ? null : getComputedStyle(el));
  return {
    chrome: document.body.getAttribute('data-chrome'),
    orientation: screen === null ? null : screen.getAttribute('data-orientation'),
    ratio: screen === null ? null : getComputedStyle(screen).getPropertyValue('--cw-ratio').trim(),
    screenBox: sr === null ? null : [Math.round(sr.width), Math.round(sr.height)],
    screenRatio: sr === null || sr.height === 0 ? null : +(sr.width / sr.height).toFixed(3),
    phoneBox: pr === null ? null : [Math.round(pr.width), Math.round(pr.height)],
    phoneBackground: style(phone) === null ? null : style(phone).backgroundImage,
    phonePadding: style(phone) === null ? null : style(phone).paddingTop,
    phoneRadius: style(phone) === null ? null : style(phone).borderTopLeftRadius,
    phoneShadow: style(phone) === null ? null : style(phone).boxShadow,
    // 描边画在 ::before 上（border 只有一种颜色，画不出渐变），所以读伪元素。
    borderImage: phone === null ? null : getComputedStyle(phone, '::before').backgroundImage,
    borderWidth: phone === null ? null : getComputedStyle(phone, '::before').paddingTop,
    // 跑马灯画在 ::after 上，靠 data-running 开合。
    running: document.body.getAttribute('data-running'),
    ringImage: phone === null ? null : getComputedStyle(phone, '::after').backgroundImage,
    ringOpacity: phone === null ? null : getComputedStyle(phone, '::after').opacity,
    ringAnimation: phone === null ? null : getComputedStyle(phone, '::after').animationName,
    // 光圈宽度：手机壳与桌面壳现在都是 3px（桌面壳也有同宽的渐变描边，两层要叠齐）。
    ringPadding: phone === null ? null : getComputedStyle(phone, '::after').paddingTop,
    ringAngle: phone === null ? null : getComputedStyle(phone).getPropertyValue('--cw-ring-angle').trim(),
    cameraDisplay: style(camera) === null ? null : style(camera).display,
    landscapeDisplay: style(landscapeBtn) === null ? null : style(landscapeBtn).display,
    portraitDisplay: style(portraitBtn) === null ? null : style(portraitBtn).display,
  };
})()`

const exe = findBrowser()
if (exe === undefined) {
  console.log('SKIP  no Chromium-family browser found')
  process.exit(0)
}

const profileDir = mkdtempSync(join(tmpdir(), 'cw-chrome-'))
const { child, wsUrl } = await launchBrowser(exe, profileDir, { headless: true })
const cdp = await Cdp.attach(wsUrl)

try {
  const created = await cdp.send('Target.createTarget', { url: 'about:blank' })
  const sessionId = (await cdp.send('Target.attachToTarget', { targetId: created.targetId, flatten: true })).sessionId
  await cdp.send('Runtime.enable', {}, sessionId)
  await cdp.send('Page.enable', {}, sessionId)
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1100, height: 720, deviceScaleFactor: 1, mobile: false }, sessionId)

  // --- 手机壳：先证明「有手机」这件事原本成立，否则下面「没有手机」的断言不成立 ---
  const phoneFixture = await startFixture('phone')
  await cdp.send('Page.navigate', { url: `${phoneFixture.base}/__device/?headless=1` }, sessionId)
  await new Promise((done) => setTimeout(done, 3000))
  const phone = await cdp.evaluate(sessionId, READ)
  check('C1 手机壳是深色机身', phone.phoneBackground !== null && phone.phoneBackground !== 'none',
    `background=${String(phone.phoneBackground).slice(0, 60)}`)
  check('C2 手机壳有圆角', phone.phoneRadius !== null && parseFloat(phone.phoneRadius) >= 40, `radius=${phone.phoneRadius}`)
  check('C3 手机壳有刘海镜头', phone.cameraDisplay !== null && phone.cameraDisplay !== 'none', `display=${phone.cameraDisplay}`)
  check('C4 手机壳是 19.5:9', phone.screenRatio !== null && Math.abs(phone.screenRatio - 2.167) <= 0.02, `ratio=${phone.screenRatio}`)
  check('C5 手机壳保留横竖两个按钮',
    phone.landscapeDisplay !== 'none' && phone.portraitDisplay !== 'none',
    `landscape=${phone.landscapeDisplay} portrait=${phone.portraitDisplay}`)
  // 机身要是深色：取背景里第一个 rgb 的亮度。银边那一版是 #e8ecf2 起的渐变，
  // 亮度接近 240，改成黑机身之后应该落在 40 以下。用亮度而不是比色值字符串，
  // 因为换了渐变角度或色标，字符串必然不同，但「深不深」这个判断仍然成立。
  const firstRgb = value => {
    const found = String(value).match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/)
    return found === null ? null : (Number(found[1]) + Number(found[2]) + Number(found[3])) / 3
  }
  const bodyLuma = firstRgb(phone.phoneBackground)
  check('C5b 机身是黑色而不是银边', bodyLuma !== null && bodyLuma < 60, `亮度=${bodyLuma === null ? 'null' : Math.round(bodyLuma)}`)
  // 描边必须真的是渐变（linear-gradient），而且是多色标——单色 border 做不到渐变，
  // 这一条同时否掉了「退化成一条纯色边框」的实现。
  const borderStops = String(phone.borderImage).match(/rgb\(/g)
  check('C5c 外框是渐变线',
    phone.borderImage !== null && phone.borderImage !== 'none'
      && phone.borderImage.includes('linear-gradient')
      && borderStops !== null && borderStops.length >= 3,
    `stops=${borderStops === null ? 0 : borderStops.length}`)

  /*
   * 跑马灯：静止时必须不转，`data-running="true"` 时必须真的转起来。
   *
   * 只看 CSS 文本证明不了任何事——`@property` 不被支持、`conic-gradient` 写错、
   * 选择器没命中，表现全都是「安静地不转」。所以这里既读计算样式，也用
   * getAnimations() 拿运行时真正在跑的动画，并隔一小段时间比两次角度。
   */
  check('C5d 没在跑的时候不转（描边保持静态渐变）',
    phone.running === 'false' && phone.ringOpacity === '0',
    `running=${phone.running} opacity=${phone.ringOpacity}`)

  await cdp.evaluate(sessionId, `document.body.setAttribute('data-running', 'true')`)
  // 等够 opacity 的过渡（240ms）再加一点余量：300ms 会量到 0.6 这种中间值，
  // 断言 opacity === '1' 就会红，而那说明的是「过渡还没走完」，不是「没亮」。
  await new Promise((done) => setTimeout(done, 450))
  const running = await cdp.evaluate(sessionId, READ)
  check('C5e 有会话在跑时描边亮起并开始旋转',
    running.ringOpacity === '1' && running.ringAnimation === 'cw-ring-run',
    `opacity=${running.ringOpacity} animation=${running.ringAnimation}`)
  check('C5f 跑马灯是一段亮弧（conic-gradient），不是整圈纯色',
    running.ringImage !== null && running.ringImage.includes('conic-gradient'),
    `image=${String(running.ringImage).slice(0, 50)}`)
  // 光弧必须是「深科技蓝 + 亮高光」：浅青（R=86）过不了「深主体」那一条。
  {
    const verdict = ringColorVerdict(running.ringImage)
    check('C5f2 手机壳的跑马灯是深科技蓝（深主体 + 亮高光）',
      verdict.ok, `deep=${verdict.deep} bright=${verdict.bright} stops=${verdict.stops}`)
  }

  // 角度真的在变才算「转」。@property 没注册成 <angle> 时角度会一直是初始值，
  // 上面两条仍然会通过——只有比两个时刻的值才能抓住这种情况。
  //
  // 角度设在 `::after` 上（动画作用的是那个伪元素），所以必须从它的
  // backgroundImage 里读；读 `.cw-phone` 本身只会拿到 initial-value，永远不变。
  const angleAt = () => cdp.evaluate(sessionId, `(() => {
    const phone = document.querySelector('.cw-phone');
    const image = getComputedStyle(phone, '::after').backgroundImage;
    const found = image.match(/from\\s+(-?[\\d.]+)deg/);
    const animations = phone.getAnimations({ subtree: true });
    return { angle: found === null ? null : Number(found[1]),
      count: animations.length,
      playing: animations.filter(a => a.playState === 'running').length };
  })()`)
  const first = await angleAt()
  await new Promise((done) => setTimeout(done, 500))
  const second = await angleAt()
  check('C5g 角度在变（动画真的在跑，不是停在一帧上）',
    first.count > 0 && first.playing > 0
      && first.angle !== null && second.angle !== null && first.angle !== second.angle,
    `animations=${first.count} playing=${first.playing} ${first.angle}° → ${second.angle}°`)

  // 桌面壳不要这道光：它的「机身」只是 1px 窗口框，转起来像无关装饰。
  await cdp.evaluate(sessionId, `document.body.setAttribute('data-running', 'false')`)
  phoneFixture.server.close()

  // --- 桌面壳：机身整个消失，屏幕跟随容器而不是固定比例 ---
  const desktopFixture = await startFixture('desktop')
  await cdp.send('Page.navigate', { url: `${desktopFixture.base}/__device/?headless=1` }, sessionId)
  await new Promise((done) => setTimeout(done, 3000))
  const desktop = await cdp.evaluate(sessionId, READ)
  check('C6 桌面壳标了 desktop', desktop.chrome === 'desktop', `chrome=${desktop.chrome}`)
  check('C7 桌面壳没有厚机身', desktop.phoneBackground === 'none', `background=${String(desktop.phoneBackground).slice(0, 40)}`)
  // 桌面壳现在留 3px 内边距给渐变描边。之前是 0，屏幕把机身完全盖住，`::before` 那圈
  // 渐变和 `::after` 那道光都被压在下面——计算样式全都对，画面上只有一条灰线。
  check('C8 桌面壳留出 3px 给描边（屏幕不许盖住它）',
    desktop.phonePadding !== null && parseFloat(desktop.phonePadding) === 3,
    `padding=${desktop.phonePadding}`)
  check('C9 桌面壳是小圆角而不是机身圆角',
    desktop.phoneRadius !== null && parseFloat(desktop.phoneRadius) <= 14, `radius=${desktop.phoneRadius}`)
  // 桌面壳的渐变描边必须真的存在且露在外面：`background: none` 之后如果忘了给
  // `::before` 补渐变，描边会退回透明，界面上什么都不剩。
  const desktopStops = String(desktop.borderImage).match(/rgb\(/g)
  check('C9b 桌面壳有渐变描边（不是一条灰线）',
    desktop.borderImage !== null && desktop.borderImage !== 'none'
      && desktop.borderImage.includes('linear-gradient')
      && desktopStops !== null && desktopStops.length >= 3,
    `stops=${desktopStops === null ? 0 : desktopStops.length} image=${String(desktop.borderImage).slice(0, 40)}`)
  check('C9c 桌面壳的描边是 3px 宽', 
    desktop.borderWidth !== null && parseFloat(desktop.borderWidth) === 3,
    `width=${desktop.borderWidth}`)
  check('C10 桌面壳没有刘海镜头', desktop.cameraDisplay === 'none', `display=${desktop.cameraDisplay}`)
  // 桌面屏没有固定形状：它必须跟着机身走，而不是按某个比例缩进去留边。
  // 之前这里断言 16:9，而 web-desktop 产物自己声明 1024:640，两个比例打架，
  // 真实项目的画面被压成中间一条缝——所以改成断言「屏幕铺满机身内侧」。
  //
  // 现在机身留了 3px 给渐变描边，屏幕只该让出这两圈（2 × 3 = 6px）。断言
  // 「差值正好等于两倍描边宽」，既拦住了「按比例缩进去」，也拦住了「屏幕盖住描边」。
  const bezel = desktop.borderWidth === null ? null : parseFloat(desktop.borderWidth) * 2
  check('C11 桌面壳的屏幕只让出描边宽度（不按比例缩进去）',
    desktop.screenBox !== null && desktop.phoneBox !== null && bezel !== null
      && Math.abs((desktop.phoneBox[0] - desktop.screenBox[0]) - bezel) <= 1
      && Math.abs((desktop.phoneBox[1] - desktop.screenBox[1]) - bezel) <= 1,
    `screen=${String(desktop.screenBox)} phone=${String(desktop.phoneBox)} bezel=${bezel}`)
  check('C12 桌面壳隐藏了横竖两个按钮',
    desktop.landscapeDisplay === 'none' && desktop.portraitDisplay === 'none',
    `landscape=${desktop.landscapeDisplay} portrait=${desktop.portraitDisplay}`)
  // 桌面壳也要跑马灯：「这个工作区在干活」与壳的形状无关，两个壳里都该看得到。
  // 桌面壳的机身只是 1px 窗口框，光圈收细到 1px 才压得住那圈线，不会糊在框外。
  check('C12b 桌面壳不跑时也不画光圈',
    desktop.ringOpacity === '0',
    `opacity=${desktop.ringOpacity}`)
  // 光圈宽度与手机壳一致（都是 3px）：桌面壳现在也有 3px 渐变描边，两层叠在同一个
  // 位置，宽度不一致会露出两层。
  check('C12c 桌面壳的光圈和手机壳同宽（3px）',
    desktop.ringPadding !== null && parseFloat(desktop.ringPadding) === 3,
    `padding=${desktop.ringPadding}`)
  // 光圈必须是「深科技蓝 + 亮高光」，判据与手机壳一致。
  {
    const verdict = ringColorVerdict(desktop.ringImage)
    check('C12c2 桌面壳的跑马灯是深科技蓝（深主体 + 亮高光）',
      verdict.ok, `deep=${verdict.deep} bright=${verdict.bright} stops=${verdict.stops}`)
  }
  // 打开跑马灯再量一次：桌面壳必须真的转起来，不能只是「有样式但 display:none 掉」。
  //
  // 轮询到亮起来为止，而不是固定 sleep：桌面壳换到运行态会重建 DOM，新节点的
  // opacity 又从 0 重新过渡，固定等一段时间会量到 0.31 这种中间值——那只说明
  // 「过渡还没走完」，不是「没亮」。超过 3 秒仍不到 1 才算失败。
  await cdp.evaluate(sessionId, `document.body.setAttribute('data-running', 'true')`)
  const litDeadline = Date.now() + 3000
  let litOpacity = null
  while (Date.now() < litDeadline) {
    litOpacity = await cdp.evaluate(sessionId, `(() => {
      const phone = document.querySelector('.cw-phone');
      return phone === null ? null : getComputedStyle(phone, '::after').opacity;
    })()`)
    if (litOpacity === '1') break
    await new Promise((done) => setTimeout(done, 100))
  }
  const desktopRing = await cdp.evaluate(sessionId, `(() => {
    const phone = document.querySelector('.cw-phone');
    if (phone === null) return null;
    const after = getComputedStyle(phone, '::after');
    const animations = phone.getAnimations({ subtree: true });
    const angle = () => {
      const m = /from\\s+(-?[\\d.]+)deg/.exec(getComputedStyle(phone, '::after').backgroundImage);
      return m === null ? null : parseFloat(m[1]);
    };
    return { opacity: after.opacity, animation: after.animationName, display: after.display,
      count: animations.length, playing: animations.filter(a => a.playState === 'running').length,
      angle: angle() };
  })()`)
  const desktopAngle1 = desktopRing === null ? null : desktopRing.angle
  await new Promise((done) => setTimeout(done, 500))
  const desktopAngle2 = await cdp.evaluate(sessionId, `(() => {
    const phone = document.querySelector('.cw-phone');
    if (phone === null) return null;
    const m = /from\\s+(-?[\\d.]+)deg/.exec(getComputedStyle(phone, '::after').backgroundImage);
    return m === null ? null : parseFloat(m[1]);
  })()`)
  check('C12d 桌面壳在跑时亮起并转动',
    desktopRing !== null && desktopRing.display !== 'none'
      && litOpacity === '1' && desktopRing.animation === 'cw-ring-run'
      && desktopAngle1 !== null && desktopAngle2 !== null && desktopAngle1 !== desktopAngle2,
    `display=${desktopRing === null ? null : desktopRing.display} opacity=${litOpacity} animation=${desktopRing === null ? null : desktopRing.animation} ${desktopAngle1}° → ${desktopAngle2}°`)
  await cdp.evaluate(sessionId, `document.body.setAttribute('data-running', 'false')`)
  // 描边必须是一整条连续的渐变，不能有规律缺口。
  //
  // 这条只能量像素：当时 29 条断言全绿，画面上左边框却是一段 5px 亮、11px 暗的
  // 虚线。原因是屏幕层（.cw-stage 有 z-index:1）压在描边之上，两者边缘重叠 3px，
  // 软件渲染把重叠区按 16px 网格裁掉了。计算样式看不到这件事，只有真的读像素
  // 才看得见——所以这里把截图解码回页面里，沿左边框扫一遍相邻像素的亮度差。
  //
  // 判据用「相邻差 > 20」而不是「二值化后数段」：渐变自身每行只变 1~3，缺口是
  // 骤降 90+。二值化会把渐变的颜色过渡也算成段，得到一堆假阳性（负控实测过：
  // 多个变体都报同样的 19 段，量的其实是渐变本身）。
  await new Promise((done) => setTimeout(done, 400))
  const shotForEdge = await cdp.send('Page.captureScreenshot', { format: 'png' }, sessionId)
  const edgeScan = await cdp.evaluate(sessionId, `(async () => {
    const res = await fetch('data:image/png;base64,${shotForEdge.data}');
    const bmp = await createImageBitmap(await res.blob());
    const cv = new OffscreenCanvas(bmp.width, bmp.height);
    const ctx = cv.getContext('2d');
    ctx.drawImage(bmp, 0, 0);
    const phone = document.querySelector('.cw-phone');
    if (phone === null) return null;
    const box = phone.getBoundingClientRect();
    const x = Math.round(box.x + 1.5);
    const y0 = Math.round(box.y + 20);
    const y1 = Math.round(box.y + box.height - 20);
    const data = ctx.getImageData(x, 0, 1, bmp.height).data;
    let jumps = 0;
    for (let y = y0 + 1; y < y1; y++) {
      const a = (data[(y - 1) * 4] + data[(y - 1) * 4 + 1] + data[(y - 1) * 4 + 2]) / 3;
      const b = (data[y * 4] + data[y * 4 + 1] + data[y * 4 + 2]) / 3;
      if (Math.abs(a - b) > 20) jumps++;
    }
    return { x, y0, y1, jumps };
  })()`)
  check('C17 桌面壳的描边是一整条连续渐变（没有规律缺口）',
    edgeScan !== null && edgeScan.jumps <= 2,
    edgeScan === null ? 'no .cw-phone' : `x=${edgeScan.x} y=${edgeScan.y0}..${edgeScan.y1} 突变=${edgeScan.jumps}`)

  const shot = await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 85 }, sessionId)
  writeFileSync(join(ARTIFACTS, 'chrome-desktop.jpg'), Buffer.from(shot.data, 'base64'))
  desktopFixture.server.close()

  // --- web-desktop 真实产物：页面自带页眉页脚 + 写死尺寸的 GameDiv ---
  // 这是「选择了 web-desktop 显示不对劲」那个问题的回归：壳必须把展示页剥掉，
  // 让 GameDiv 与 canvas 位图都改成视口尺寸，否则画面只露左上角还带滚动条。
  const realFixture = await startFixture('desktop', FAKE_DESKTOP_GAME)
  await cdp.send('Page.navigate', { url: `${realFixture.base}/__device/?headless=1` }, sessionId)
  await new Promise((done) => setTimeout(done, 3500))
  const real = await cdp.evaluate(sessionId, `(() => {
    const frame = document.querySelector('.cw-frame[data-active="true"]');
    const win = frame === null ? null : frame.contentWindow;
    const doc = frame === null ? null : frame.contentDocument;
    if (win === null || doc === null) return null;
    const div = doc.getElementById('GameDiv');
    const canvas = doc.getElementById('GameCanvas');
    const header = doc.querySelector('.header');
    const footer = doc.querySelector('.footer');
    const style = el => (el === null ? null : win.getComputedStyle(el));
    const cr = canvas === null ? null : canvas.getBoundingClientRect();
    return {
      headerDisplay: style(header) === null ? null : style(header).display,
      footerDisplay: style(footer) === null ? null : style(footer).display,
      divBox: div === null ? null : [div.clientWidth, div.clientHeight],
      canvasCss: cr === null ? null : [Math.round(cr.width), Math.round(cr.height)],
      canvasAttr: canvas === null ? null : [canvas.width, canvas.height],
      viewport: [win.innerWidth, win.innerHeight],
      scroll: [doc.documentElement.scrollWidth, doc.documentElement.scrollHeight],
      resizeCount: win.__resizeCount,
    };
  })()`)
  check('C13 web-desktop 展示页的页眉被剥掉', real !== null && real.headerDisplay === 'none',
    `display=${real === null ? 'null' : real.headerDisplay}`)
  check('C14 web-desktop 展示页的页脚被剥掉', real !== null && real.footerDisplay === 'none',
    `display=${real === null ? 'null' : real.footerDisplay}`)
  check('C15 GameDiv 改成视口尺寸（页面不再有滚动条）',
    real !== null && real.divBox !== null && real.scroll !== null
      && real.divBox[0] === real.viewport[0] && real.divBox[1] === real.viewport[1]
      && real.scroll[0] <= real.viewport[0] && real.scroll[1] <= real.viewport[1],
    `div=${real === null ? 'null' : String(real.divBox)} viewport=${real === null ? 'null' : String(real.viewport)} scroll=${real === null ? 'null' : String(real.scroll)}`)
  // 壳能做的是把 resize 派发出去——引擎的 screenAdapter 只在 GameDiv 的 style 变化时
  // 发 window-resize，view 收到才重设 canvas 位图。位图本身由真引擎改（假引擎没有
  // setCanvasSize），所以这里只断言「壳确实把该发的信号发了」，不假装验证了位图。
  // 真实项目上的位图变化（1280x960 → 1076x581）另外抓图核对过。
  check('C16 壳派发了 resize，让引擎有机会重设位图',
    real !== null && real.resizeCount > 0 && real.canvasCss !== null
      && real.canvasCss[0] > 0 && real.canvasCss[1] > 0,
    `resize=${real === null ? 'null' : real.resizeCount} css=${real === null ? 'null' : String(real.canvasCss)}`)
  realFixture.server.close()

  // --- 性能指标排成 3 列 × 4 行 ------------------------------------------------
  //
  // 12 项指标原来是一列 12 行，从状态条一路顶到画面中央。改成 grid 列优先填充后
  // 必须真的排成 4 行一列、共 3 列——光断言 display:grid 证明不了这件事：
  // 少写 grid-template-rows 时它仍然是 grid，但会排成 12 行 1 列。
  // 所以这里数「有多少个不同的列 x 坐标」和「一列里有多少行」。
  const metricsGrid = await cdp.evaluate(sessionId, `(() => {
    const box = document.getElementById('cw-metrics');
    if (box === null) return null;
    box.textContent = '';
    for (let i = 0; i < 12; i += 1) {
      const cell = document.createElement('span');
      cell.className = 'cw-metric';
      cell.textContent = 'm' + i;
      box.appendChild(cell);
    }
    const style = getComputedStyle(box);
    const cells = [...box.children].map((c) => c.getBoundingClientRect());
    const columns = [...new Set(cells.map((r) => Math.round(r.x)))].sort((a, b) => a - b);
    const rows = [...new Set(cells.map((r) => Math.round(r.y)))].sort((a, b) => a - b);
    // 第一列有多少格 = 每列行数
    const perColumn = cells.filter((r) => Math.round(r.x) === columns[0]).length;
    return { display: style.display, flow: style.gridAutoFlow,
      columns: columns.length, rows: rows.length, perColumn };
  })()`)
  check('C18 指标排成 3 列、一列 4 行',
    metricsGrid !== null && metricsGrid.display === 'grid'
      && metricsGrid.columns === 3 && metricsGrid.perColumn === 4 && metricsGrid.rows === 4,
    metricsGrid === null ? 'no #cw-metrics'
      : `display=${metricsGrid.display} 列=${metricsGrid.columns} 每列=${metricsGrid.perColumn} 行=${metricsGrid.rows}`)
} finally {
  cdp.close()
  child.kill()
  await new Promise((done) => setTimeout(done, 600))
  try { rmSync(profileDir, { recursive: true, force: true }) } catch { /* 占用中 */ }
}

const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} checks passed`)
if (failed.length > 0) process.exitCode = 1
