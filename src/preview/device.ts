/**
 * 手机壳页面：一个预览包装层，把桌面与触屏输入映射进 Cocos web 产物，换版本时不白屏。
 *
 * ## What this module is, and is not
 *
 * This returns **one HTML string**. It is not a module-system bundle, it does not
 * run through `window.__ModuleLoader__`, and it must not import React — the
 * preview server writes these bytes straight down the socket. Everything the page
 * needs is inline, which also means it survives being opened on a phone over the
 * LAN with no build step.
 *
 * ## 为什么需要这层包装
 *
 * Cocos web 产物在自己的文档里监听 `#GameCanvas` 上的输入，而手机壳是另一个文档。
 * 包装层把游戏放进同源的 iframe，这样才够得着画布（`frame.contentDocument`），然后在这个
 * 边界上做输入翻译。屏幕上的摇杆和按钮是游戏自己的事，壳一个都不提供。
 *
 * - **键盘。** 壳有焦点时敲下的键（比如刚点过「刷新」）会原样重新派发到游戏画布，
 *   纯键盘游戏不必先点进画面。
 * - **WASD → 摇杆。** W/A/S/D 被合成成一次鼠标拖动：在画布左下方的约定锚点按下、朝该方向
 *   拖动、全部松开后抬起。引擎在派发前会把每个鼠标事件转成触摸事件（`Input._simulateEventTouch`，
 *   不分平台），所以不管摇杆监听的是触摸还是鼠标，都会被推动。
 * - **触屏 → 鼠标。** 引擎的触摸回调会 `preventDefault`，浏览器因此不会在点按之后补发鼠标事件，
 *   按鼠标写的游戏逻辑在手机上就是死的。壳把第一根手指翻译成
 *   `mousedown` / `mousemove` / `mouseup`，并补上 `click` 与 `dblclick`。
 * - **agent 试玩。** agent 经事件流收到指令，在这里被合成为同样的鼠标 / 键盘事件，画布上画一个
 *   agent 光标，用户看得见它在点哪里；观测（场景摘要、日志、截图）经 `POST /__device/agent` 报回去。
 *   试玩期间真人输入被拦下并提示「无法操作」：真人一插手就会让 agent 误判。只有嵌在工作台里的
 *   壳会应答指令，单独打开的页面只显示。
 *
 * 同源是 `contentDocument` 可达的前提，所以游戏挂在本页面的子路径下，而不是另一个端口。
 *
 * ## 两件容易做错的事
 *
 * 1. **一根手指和由它合成的鼠标不能同时到达引擎。** 引擎把鼠标事件转成 id 为 0 的触摸；
 *    如果真实触摸也放行，凡是"锁定最新触点"的摇杆都会锁到模拟触点上，再也不理会手指的移动。
 *    所以桥接在引擎的画布监听之前拦下主触点，并取消该事件，让浏览器也不再补发任何东西。
 *
 * 2. **One `EventSource` per page.** Browsers cap concurrent connections per
 *    origin at six. Two iframes plus one SSE stream is three, which is safe, but
 *    only if the stream is opened *here*, once, rather than inside each frame.
 *
 * ## Why two iframes
 *
 * A rebuild would otherwise reload the frame in place, flashing white and
 * restarting the game on every save. Instead the next build loads into the hidden
 * slot, and only once it has fired `load` does the old slot fade out and get
 * blanked — the user sees a cut, never a blank page.
 *
 * @module dsh-cocos-workbench/preview/device
 */

/** Cross-fade length between the two frames; matches the CSS transition below. */
export const FADE_MS = 180

/**
 * 真机外框宽高比（width/height），来源：用户 m07349 拍板 19.5:9 现代全面屏。
 * 与游戏设计分辨率彻底解耦：外层壳体用这两个值，内层游戏画面用 CONFIG.design。
 */
export const PHONE_FRAME_RATIO = {
  landscape: 19.5 / 9,  // 2.1666666667…，toFixed(4) = 2.1667
  portrait: 9 / 19.5,   // 0.4615384615…，toFixed(4) = 0.4615
} as const

/**
 * Screen ratio of the desktop frame, for `chrome: 'desktop'`.
 *
 * 16:9 is the shape a `web-desktop` build is normally looked at in, and it is
 * the one shape a browser window does not have to letterbox. There is no
 * portrait counterpart: a desktop build has no orientation to switch.
 */
export const DESKTOP_FRAME_RATIO = 16 / 9

/** Where the game is served from when the caller does not say. */
export const DEFAULT_GAME_BASE_PATH = '/game/'

/** Where the server-sent event stream lives when the caller does not say. */
export const DEFAULT_EVENTS_PATH = '/__device/events'

/**
 * Where the page asks the preview server for a LAN link when the caller does not
 * say.
 *
 * Absolute rather than relative on purpose: the shell is served at `/__device/`,
 * and the endpoint sits beside it rather than under it, so a relative path would
 * resolve to `/__device/__device/lan`.
 */
export const DEFAULT_LAN_PATH = '/__device/lan'

/** Where the page asks the preview server to close that link again. */
export const DEFAULT_LAN_STOP_PATH = '/__device/lan/stop'

/**
 * Where the page reports agent observations (hello / ping / result / abort / bye).
 *
 * Absolute for the same reason as {@link DEFAULT_LAN_PATH}.
 */
export const DEFAULT_AGENT_PATH = '/__device/agent'

/** Everything {@link renderDevicePage} needs. */
export interface DevicePageOptions {
  /** Logical width of the game's design resolution, in pixels. */
  readonly designWidth: number
  /** Logical height of the game's design resolution, in pixels. */
  readonly designHeight: number
  /** Sub-path the game is mounted at. Defaults to {@link DEFAULT_GAME_BASE_PATH}. */
  readonly gameBasePath?: string
  /** SSE endpoint. Defaults to {@link DEFAULT_EVENTS_PATH}. */
  readonly eventsPath?: string
  /** LAN-link endpoint. Defaults to {@link DEFAULT_LAN_PATH}. */
  readonly lanPath?: string
  /** LAN-link teardown endpoint. Defaults to {@link DEFAULT_LAN_STOP_PATH}. */
  readonly lanStopPath?: string
  /** Agent report endpoint. Defaults to {@link DEFAULT_AGENT_PATH}. */
  readonly agentPath?: string
  /**
   * What the frame around the game should look like.
   *
   * `'phone'` (the default) is a 19.5:9 handset: silver rim, rounded screen,
   * camera notch, and a landscape/portrait switch. `'desktop'` drops the body
   * entirely and uses a 16:9 screen, because a `web-desktop` build is meant to
   * be looked at in a browser window — drawing a phone around it would suggest
   * a device the build is not for.
   */
  readonly chrome?: 'phone' | 'desktop'
  /** UI language. Defaults to `zh`. */
  readonly locale?: 'zh' | 'en'
}

/** Copy for both supported languages. */
const TEXT = {
  zh: {
    title: '手机壳预览',
    landscape: '横屏',
    portrait: '竖屏',
    refresh: '刷新',
    device: '真机',
    fill: '铺满',
    fillHint: '画面铺满屏幕（会重设游戏设计分辨率，只适合响应 resize 的游戏）',
    ready: '就绪',
    building: '构建中',
    failed: '构建失败',
    noBuild: '还没有构建产物',
    waiting: '等待构建事件',
    lanOpening: '正在开真机链路…',
    lanOpen: '手机扫码打开（同一 Wi-Fi）',
    lanClose: '关闭真机链路',
    lanFailed: '真机链路开不起来',
    agentChip: 'Agent 试玩中',
    agentStop: '停止 Agent 试玩',
  },
  en: {
    title: 'Phone shell preview',
    landscape: 'Landscape',
    portrait: 'Portrait',
    refresh: 'Refresh',
    device: 'Device',
    fill: 'Fill',
    fillHint: 'Stretch the game across the whole screen (resets the design resolution; only games that react to resize)',
    ready: 'Ready',
    building: 'Building',
    failed: 'Build failed',
    noBuild: 'No build yet',
    waiting: 'Waiting for build events',
    lanOpening: 'Opening the phone link…',
    lanOpen: 'Scan on a phone on the same Wi-Fi',
    lanClose: 'Close the phone link',
    lanFailed: 'Could not open the phone link',
    agentChip: 'Agent is playing',
    agentStop: 'Stop Agent playtest',
  },
} as const

/**
 * Escape a value for use inside a double-quoted HTML attribute.
 *
 * The caller is our own server, so this is belt-and-braces rather than a security
 * boundary — but a path is still caller-supplied data, and a stray quote must not
 * be able to break out of the attribute it is written into.
 */
function attr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/**
 * The stylesheet.
 *
 * 壳自己的界面（工具栏、真机链路卡、状态条、agent 角标）只用 `--cw-*` 变量，默认值是深色；
 * 工作台嵌入时把宿主当前的语义 token 经 postMessage 推过来（见 SCRIPT 的 applyTheme），
 * 于是壳和面板同样跟随 DSH 主题。机身银边、黑屏、游戏画面、二维码白底是实物/内容色，
 * 始终写死。壳用 `aspect-ratio` 而不是算出来的像素高度，真机比例在任何容器宽度下都成立；
 * `.cw-stage` 保持游戏自己的设计比例并居中摆放（letterbox）。
 */
const STYLE = `
*, *::before, *::after { box-sizing: border-box; }
html, body { margin: 0; padding: 0; height: 100%; }
:root {
  /* 默认值 = 深色：单独打开壳（手机扫码、直接访问）时没有父窗口推主题，就用这一套。 */
  --cw-label-primary: #e8eef7;
  --cw-label-secondary: rgba(232, 238, 247, 0.75);
  --cw-label-tertiary: rgba(128, 128, 128, 0.7);
  --cw-bg-base: #101318;
  --cw-bg-layer-2: rgba(128, 128, 128, 0.15);
  --cw-border-l1: rgba(128, 128, 128, 0.45);
  --cw-border-l2: rgba(128, 128, 128, 0.35);
  --cw-brand-primary: #56c4ff;
  --cw-interactive-bg-hover: rgba(128, 128, 128, 0.28);
  --cw-state-success: #4ade80;
  --cw-state-warn: #fbbf24;
  --cw-state-error: #f87171;
  --cw-font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
}
body {
  background: var(--cw-bg-base);
  color: var(--cw-label-primary);
  font: 13px/1.5 var(--cw-font-family);
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 12px;
  padding: 12px;
  min-height: 0;
}
.cw-toolbar {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  width: 100%;
  max-width: 100%;
}
.cw-toolbar .cw-spacer { flex: 1 1 auto; }
.cw-btn {
  appearance: none;
  border: 1px solid var(--cw-border-l1);
  background: var(--cw-bg-layer-2);
  color: inherit;
  border-radius: 8px;
  padding: 6px 12px;
  font: inherit;
  cursor: pointer;
}
.cw-btn:hover { background: var(--cw-interactive-bg-hover); }
.cw-btn[aria-pressed="true"] {
  background: color-mix(in srgb, var(--cw-brand-primary) 22%, transparent);
  border-color: color-mix(in srgb, var(--cw-brand-primary) 60%, transparent);
}
.cw-shell {
  flex: 1 1 auto;
  /* 竖排：手机壳在上、试玩提示紧贴其下，两者整体在视口里居中。 */
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  min-height: 0;
  width: 100%;
  /* 壳区自己当容器：下面的 cqw/cqh 才有参照物。尺寸来自父级（flex + width:100%），
     不依赖后代，所以 container-type: size 不会形成循环。 */
  container-type: size;
  /* 扣掉机身 6px 上下内边距、试玩提示的高度与间距，剩下的才是屏幕能用的空间。
     提示条用 visibility 隐藏而不是 display，始终占位，所以这里恒定预留，壳不会跳。 */
  --cw-avail-w: calc(100cqw - 28px);
  --cw-avail-h: calc(100cqh - 60px);
}
.cw-phone {
  position: relative;
  border-radius: 44px;
  /* 机身厚度：屏幕之外露出的那圈黑边。边框另画在 ::before 上，不占这里的位置。 */
  padding: 14px;
  /* 黑色机身，带一点从左上到右下的明暗，避免纯黑显得像一块补丁。 */
  background:
    radial-gradient(120% 100% at 18% 0%, #23262d 0%, #14161a 42%, #0a0b0e 100%);
  box-shadow:
    0 18px 48px rgba(0, 0, 0, 0.55),
    inset 0 0 0 1px rgba(255, 255, 255, 0.05),
    inset 0 0 3px 1px rgba(0, 0, 0, 0.9);
  max-width: 100%;
  max-height: 100%;
}
/*
 * 机身边缘那道渐变线。
 *
 * 用伪元素单独画而不是给 .cw-phone 加 border：border 只能一种颜色，画不出渐变；
 * 用 background 的多层渐变又会被屏幕盖住中间那部分，剩下的边框宽度也没法单独控。
 *
 * mask 挖掉中间：两层 mask 合成，padding-box 可见、content-box 透明，剩下的正好是
 * 外圈那一圈，宽度由 inset 决定。这是画「渐变描边」最省事且不依赖额外元素的做法。
 *
 * z-index 必须给：.cw-stage 是 z-index:1，屏幕因此压在描边之上，两者边缘重叠。
 * 重叠区在软件渲染（SwiftShader）下会被按 16px 网格裁成 11px 暗 / 5px 亮的虚线，
 * 只在渐变描边上出现、纯色描边和独立元素都不受影响。把描边抬到屏幕之上，
 * 让它自己盖住屏幕那 3px 边，重叠消失，虚线也就没了。
 */
.cw-phone::before {
  content: "";
  position: absolute;
  inset: 0;
  border-radius: inherit;
  padding: 3px;
  z-index: 2;
  background: linear-gradient(150deg,
    #7fd4ff 0%,
    #a78bfa 22%,
    #f472b6 46%,
    #fbbf24 68%,
    #34d399 86%,
    #7fd4ff 100%);
  -webkit-mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0);
  -webkit-mask-composite: xor;
  mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0);
  mask-composite: exclude;
  pointer-events: none;
}
/*
 * 跑马灯：这个工作区有会话在跑时，描边上的光绕一圈。
 *
 * 做法是给描边再叠一层「一段亮弧 + 其余透明」的 conic-gradient，让它转角度，
 * 而不是旋转整个伪元素——伪元素是圆角矩形，转起来四个角会扫出去。
 * 转的是背景的角度，矩形不动，看上去就是光沿着边框跑。
 *
 * @property 注册成 <angle> 才能对角度做动画（自定义属性默认按字符串插值，转不起来）。
 * 不支持的浏览器就停在这一帧上：@property 不认识时整条规则被忽略，描边回到
 * 上面那层静态渐变，功能退化成「不转」，不会坏。
 */
@property --cw-ring-angle {
  syntax: "<angle>";
  inherits: false;
  initial-value: 0deg;
}
.cw-phone::after {
  content: "";
  position: absolute;
  inset: 0;
  border-radius: inherit;
  padding: 3px;
  /* 压在描边之上：与 ::before 同理，屏幕（.cw-stage 的 z-index:1）不能盖住它，
     否则边缘重叠区会被裁成虚线。 */
  z-index: 3;
  /* 一段 90° 的蓝色亮弧，绕成一整圈，中间透明——转起来就是一道蓝光在跑。
     配色是「深科技蓝主体 + 同色系高光」：
     - 主体 #005aff 是低 R 的高饱和蓝，比原来的浅青 #56c4ff 深一大截；
     - 高光 #7ac8ff 只把亮度提上去、不往白里跑（R 控制在 122，再高就发灰）。
     光弧占 90°（270→360），比原来的 64° 长，在暗背景上更醒目。 */
  background: conic-gradient(from var(--cw-ring-angle, 0deg),
    rgba(0, 90, 255, 0) 0deg,
    rgba(0, 90, 255, 0) 270deg,
    rgba(0, 90, 255, 0.85) 320deg,
    #005aff 342deg,
    #7ac8ff 354deg,
    rgba(122, 200, 255, 0) 360deg);
  -webkit-mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0);
  -webkit-mask-composite: xor;
  mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0);
  mask-composite: exclude;
  pointer-events: none;
  /* 不跑的时候整层透明，连合成都不做。 */
  opacity: 0;
  transition: opacity 240ms ease;
}
body[data-running="true"] .cw-phone::after {
  opacity: 1;
  animation: cw-ring-run 2.4s linear infinite;
}
@keyframes cw-ring-run {
  from { --cw-ring-angle: 0deg; }
  to { --cw-ring-angle: 360deg; }
}
/* 用户把系统的「减少动态效果」打开时不转：这类持续旋转正是那个开关要挡的。 */
@media (prefers-reduced-motion: reduce) {
  body[data-running="true"] .cw-phone::after {
    animation: none;
    opacity: 0;
  }
}
/*
 * 桌面壳也要跑马灯：它代表浏览器窗口，但「这个工作区在干活」这件事与壳的形状
 * 无关，用户在两个壳里都该看到。
 *
 * 光圈宽度和手机壳一样是 3px，不再收细：桌面壳现在也有自己的渐变描边（见下面
 * .cw-phone 的 desktop 分支），两者叠在同一个位置，宽度不一致会露出两层。
 */
/*
 * 桌面壳：web-desktop 的产物是给浏览器窗口看的，套一只手机只会让人以为要测的是
 * 手机布局。这里把机身整个去掉——没有银边、没有圆角、没有刘海。
 *
 * 屏幕也不按任何比例长：桌面游戏的「屏幕」就是浏览器窗口，没有固定形状。
 * 之前按项目 project.json 的 720:1280 给桌面屏定比例，而 web-desktop 产物自己
 * 声明的可见尺寸是 1024:640，于是竖屏比例把画面压成中间一条窄缝。
 *
 * 描边留着，但 padding 必须给够：之前是 0，屏幕把机身完全盖住，::before 那圈
 * 渐变和 ::after 那道光都被压在屏幕下面，桌面壳看起来只有一条灰线。留 3px 与
 * 手机壳同宽，屏幕缩进去，描边才真的露在外面。
 */
body[data-chrome="desktop"] .cw-phone {
  border-radius: 12px;
  padding: 3px;
  background: none;
  box-shadow: 0 18px 48px rgba(0, 0, 0, 0.35);
  width: 100%;
  height: 100%;
}
body[data-chrome="desktop"] .cw-phone::before {
  /* 与手机壳同一套色标，只是换了个更平的起始角：桌面是长条，150deg 会让亮色
     挤在左下角，120deg 让四种颜色在长边上分布得更匀。 */
  background: linear-gradient(120deg,
    #7fd4ff 0%,
    #a78bfa 22%,
    #f472b6 46%,
    #fbbf24 68%,
    #34d399 86%,
    #7fd4ff 100%);
}
body[data-chrome="desktop"] .cw-screen {
  border-radius: 9px;
  width: 100%;
  height: 100%;
  aspect-ratio: auto;
}
body[data-chrome="desktop"] .cw-camera {
  display: none;
}
/* 桌面没有横竖屏之分，两个按钮留着只会误导。 */
body[data-chrome="desktop"] #cw-landscape,
body[data-chrome="desktop"] #cw-portrait {
  display: none;
}
.cw-screen {
  position: relative;
  overflow: hidden;
  /* 与外壳同心：44 - padding 5 = 39。 */
  border-radius: 39px;
  background: #000;
  /* 真机比例由 --cw-ratio 决定。尺寸只受壳区约束：宽不能超壳区可用宽，高不能超可用高
     （乘回比例换成宽再取小），两个方向取小值，壳在任何侧栏尺寸下都长到装得下为止。
     原来是 min(78vw, (100vh - 170px) * ratio)，两个魔数都不看壳区实际剩多少，
     560×900 的侧栏里壳区高 799px 只用掉 212px。 */
  width: min(var(--cw-avail-w, 78vw), calc(var(--cw-avail-h, calc(100vh - 170px)) * var(--cw-ratio, 2.1667)));
  aspect-ratio: var(--cw-ratio, 2.1667);
}
.cw-stage {
  position: absolute;
  left: 50%;
  top: 50%;
  width: 0;
  height: 0;
  transform: translate(-50%, -50%);
  background: #000;
  overflow: hidden;
  z-index: 1;
}
.cw-frame {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  border: 0;
  display: block;
  opacity: 0;
  transition: opacity ${FADE_MS}ms ease;
  background: #000;
  z-index: 1;
}
.cw-frame[data-active="true"] { opacity: 1; }
/* 没有文档的那个槽是透明的，但照样参与命中测试：不关掉它的指针事件，它会盖住活动帧，真实鼠标点不到游戏。 */
.cw-frame:not([data-active="true"]) { pointer-events: none; }
.cw-camera {
  position: absolute;
  z-index: 4;
  pointer-events: none;
  background: #050608;
  border: 1px solid rgba(255, 255, 255, 0.10);
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.65), inset 0 0 0 1px rgba(0, 0, 0, 0.8);
  transition: left 120ms ease, top 120ms ease, width 120ms ease, height 120ms ease, transform 120ms ease;
}
.cw-camera-lens {
  position: absolute;
  right: 10px;
  top: 50%;
  width: 8px;
  height: 8px;
  margin-top: -4px;
  border-radius: 50%;
  background: radial-gradient(circle at 35% 35%, #26364d 0, #070a10 65%);
}
/* 竖屏：顶部居中的横向刘海药丸，与横屏左侧纵向居中的位置互为旋转对应。 */
.cw-screen[data-orientation="portrait"] .cw-camera {
  top: 10px;
  left: 50%;
  transform: translateX(-50%);
  width: clamp(72px, 40%, 140px);
  height: 26px;
  border-radius: 999px;
}
.cw-screen[data-orientation="portrait"] .cw-camera-lens {
  right: 12px;
}
/* 横屏：设备逆时针旋转后顶部刘海转到左侧，呈纵向药丸，镜头在朝上的一端，与竖屏朝向一致。 */
.cw-screen[data-orientation="landscape"] .cw-camera {
  left: 8px;
  top: 50%;
  transform: translateY(-50%);
  width: 22px;
  height: clamp(72px, 34%, 132px);
  border-radius: 999px;
}
.cw-screen[data-orientation="landscape"] .cw-camera-lens {
  right: 50%;
  top: 16px;
  margin-right: -4px;
  margin-top: 0;
}
/*
 * The phone-link panel. Hidden until the server answers, so a page that never
 * asks for a LAN link shows no empty box. It is a plain block below the phone,
 * not an overlay: the QR code has to be visible while the game keeps running
 * behind it, and an overlay would cover the very thing the user is about to
 * hand to their phone.
 */
.cw-lan {
  display: none;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  width: 100%;
  max-width: 520px;
  padding: 12px;
  border: 1px solid var(--cw-border-l2);
  border-radius: 12px;
  background: var(--cw-bg-layer-2);
}
.cw-lan[data-state="open"] { display: flex; }
.cw-lan[data-state="failed"] { display: flex; border-color: color-mix(in srgb, var(--cw-state-error) 50%, transparent); }
.cw-lan-title { font-size: 12px; color: var(--cw-label-secondary); }
.cw-lan[data-state="failed"] .cw-lan-title { color: var(--cw-state-error); }
.cw-lan-body { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; justify-content: center; }
/* A QR code must stay square and must keep a light quiet zone to scan at all. */
.cw-qr { width: 168px; height: 168px; background: #fff; border-radius: 6px; flex: 0 0 auto; }
.cw-qr svg { display: block; width: 100%; height: 100%; }
.cw-lan-link {
  font-size: 12px;
  color: var(--cw-brand-primary);
  word-break: break-all;
  max-width: 300px;
  text-align: center;
}
.cw-lan-message {
  font-size: 12px;
  color: var(--cw-label-secondary);
  max-width: 480px;
  text-align: center;
  word-break: break-word;
}
.cw-status {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  font-size: 12px;
  color: var(--cw-label-secondary);
  min-height: 20px;
  /* 指标列相对状态条定位；宽度写死，否则指标脱离流后整条会收缩成居中的一小块。 */
  position: relative;
  width: 100%;
}
.cw-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--cw-label-tertiary);
}
.cw-dot[data-state="ready"] { background: var(--cw-state-success); }
.cw-dot[data-state="building"] { background: var(--cw-state-warn); }
.cw-dot[data-state="failed"] { background: var(--cw-state-error); }
.cw-status[data-state="failed"] { color: var(--cw-state-error); }
/*
 * 性能指标：内置统计是画进游戏 canvas 的（DOM 里没有节点），壳把它关掉之后在这里重报。
 *
 * 一列 4 行、按列填充，12 项排成 3 列：单列 12 行会从状态条一路顶到画面中央，
 * 压住太多游戏内容。列优先（grid-auto-flow: column）而不是行优先，是为了让
 * 同类的指标待在同一列里——帧率相关（FPS/Draw/Disp/Frame）、几何与逻辑
 * （Inst/Tri/Logic/Phys）、耗时与显存（Render/Present/Tex/Buf）。
 * 整块贴状态条左下角，向上生长而不挤占状态文字。完整内容放在 title 里。
 */
.cw-metrics {
  position: absolute;
  left: 0;
  bottom: 100%;
  margin-bottom: 4px;
  display: grid;
  grid-template-rows: repeat(4, auto);
  grid-auto-flow: column;
  justify-items: start;
  gap: 1px 8px;
  max-width: min(420px, 80vw);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  color: var(--cw-label-tertiary);
  pointer-events: none;
}
.cw-metric {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 100%;
  /* 一行底：深色主题下指标压在游戏画面/空白上，垫一层背景才读得清。 */
  background: color-mix(in srgb, var(--cw-bg-base) 78%, transparent);
  border-radius: 4px;
  padding: 0 4px;
  line-height: 15px;
}
/*
 * LAN 面板可见时指标让位。
 *
 * 二维码是这一刻唯一要给人看的东西，而指标块是绝对定位向上生长的，正好压在它上面。
 * 改成流内元素后它落在状态条里、也就是 LAN 面板下方；同时改成横向铺开，
 * 否则 4 行 × 3 列竖排会把状态条撑得很高。
 */
.cw-status[data-lan="true"] .cw-metrics {
  position: static;
  margin-bottom: 0;
  grid-template-rows: auto;
  grid-auto-flow: row;
  grid-template-columns: repeat(auto-fit, minmax(0, auto));
  justify-content: start;
  gap: 2px 8px;
  max-width: 100%;
}
/*
 * agent 试玩。琥珀色是 agent 的颜色：光标、轨迹、屏幕内圈和状态条角标都用它，
 * 与游戏的画面和壳原有的蓝色选中态区分开。
 */
.cw-agent-layer {
  position: absolute;
  inset: 0;
  pointer-events: none;
  z-index: 3;
  display: none;
}
.cw-agent-layer[data-on="true"] { display: block; }
.cw-agent-trail {
  position: absolute;
  left: 0;
  top: 0;
  width: 100%;
  height: 100%;
  overflow: visible;
}
.cw-agent-trail polyline {
  fill: none;
  stroke: var(--cw-state-warn);
  stroke-width: 2;
  stroke-linecap: round;
  stroke-linejoin: round;
  opacity: 0.55;
}
.cw-agent-cursor { position: absolute; left: 0; top: 0; width: 0; height: 0; }
.cw-agent-arrow { display: block; filter: drop-shadow(0 1px 2px rgba(0, 0, 0, 0.6)); }
.cw-agent-cursor[data-down="true"] .cw-agent-arrow path { fill: #f97316; }
.cw-agent-tag {
  position: absolute;
  left: 16px;
  top: 16px;
  padding: 3px 7px;
  border-radius: 999px;
  background: var(--cw-state-warn);
  /* 标签压在琥珀底上，字色固定深色，明暗两套主题下都够对比。 */
  color: #101318;
  font: 600 10px/1 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  letter-spacing: 0.06em;
  white-space: nowrap;
}
.cw-agent-ripple {
  position: absolute;
  left: 0;
  top: 0;
  width: 40px;
  height: 40px;
  margin: -20px 0 0 -20px;
  border-radius: 50%;
  border: 2px solid var(--cw-state-warn);
  opacity: 0;
}
.cw-agent-ripple[data-run="true"] { animation: cw-agent-ripple 460ms ease-out; }
@keyframes cw-agent-ripple {
  from { transform: scale(0.25); opacity: 0.9; }
  to { transform: scale(1.6); opacity: 0; }
}
/* 试玩期间屏幕内圈亮一道琥珀色：用户一眼就知道现在是 agent 在操作。 */
.cw-screen[data-agent="on"] { box-shadow: inset 0 0 0 2px color-mix(in srgb, var(--cw-state-warn) 75%, transparent); }
/*
 * 试玩提示只有这一处：贴在手机壳正下方、水平居中，试玩全程常驻。
 * 真人试图操作时闪一圈琥珀色，代替原先盖在屏幕上方的临时气泡。
 *
 * 用 visibility 而不是 display 来隐藏：位置始终占着，提示出现和消失都不会
 * 挤动上方的手机壳（否则试玩一开始画布会往上跳一截）。
 */
.cw-agent-chip {
  display: inline-flex;
  visibility: hidden;
  align-items: center;
  gap: 8px;
  padding: 2px 4px 2px 10px;
  border: 1px solid color-mix(in srgb, var(--cw-state-warn) 55%, transparent);
  border-radius: 999px;
  color: var(--cw-label-primary);
}
.cw-agent-chip[data-on="true"] { visibility: visible; }
.cw-agent-chip[data-pulse="true"] { animation: cw-agent-pulse 900ms ease-out; }
@keyframes cw-agent-pulse {
  from { box-shadow: 0 0 0 0 color-mix(in srgb, var(--cw-state-warn) 70%, transparent); }
  to { box-shadow: 0 0 0 10px color-mix(in srgb, var(--cw-state-warn) 0%, transparent); }
}
.cw-agent-chip .cw-btn { padding: 2px 10px; font-size: 12px; }
`.trim()

/**
 * The page script.
 *
 * Written as a plain string of source lines rather than a template literal so
 * that nothing inside it can be mistaken for an interpolation, and so that no
 * `</script>` can ever appear inside the generated document.
 */
const SCRIPT = `
(function () {
  "use strict";

  var CONFIG = {
    gameBase: __GAME_BASE__,
    events: __EVENTS__,
    lan: __LAN__,
    lanStop: __LAN_STOP__,
    agent: __AGENT_PATH__,
    fadeMs: __FADE_MS__,
    design: { w: __DESIGN_W__, h: __DESIGN_H__ },
    chrome: __CHROME__,
    desktopRatio: __DESKTOP_RATIO__,
    frame: { portrait: __PHONE_RATIO_PORTRAIT__, landscape: __PHONE_RATIO_LANDSCAPE__ }
  };

  var shell = document.getElementById("cw-shell");
  var screen = document.getElementById("cw-screen");
  var stage = document.getElementById("cw-stage");
  var frames = {
    a: document.querySelector('.cw-frame[data-slot="a"]'),
    b: document.querySelector('.cw-frame[data-slot="b"]')
  };
  var statusEl = document.getElementById("cw-status");
  var statusText = document.getElementById("cw-status-text");
  var metricsEl = document.getElementById("cw-metrics");
  var dot = document.getElementById("cw-dot");
  var landscapeBtn = document.getElementById("cw-landscape");
  var portraitBtn = document.getElementById("cw-portrait");
  var fillBtn = document.getElementById("cw-fill");
  var refreshBtn = document.getElementById("cw-refresh");
  var deviceBtn = document.getElementById("cw-device");
  var lanPanel = document.getElementById("cw-lan");
  var lanTitle = document.getElementById("cw-lan-title");
  var lanQr = document.getElementById("cw-qr");
  var lanLink = document.getElementById("cw-lan-link");
  var lanMessage = document.getElementById("cw-lan-message");
  var lanClose = document.getElementById("cw-lan-close");
  var agentLayer = document.getElementById("cw-agent");
  var agentCursor = document.getElementById("cw-agent-cursor");
  var agentTrail = document.getElementById("cw-agent-trail");
  var agentRipple = document.getElementById("cw-agent-ripple");
  var agentChip = document.getElementById("cw-agent-chip");
  var agentStop = document.getElementById("cw-agent-stop");

  var active = "a";
  var orientation = "landscape";
  var buildStartedAt = 0;
  var ticker = null;
  /**
   * 铺满开关。默认关闭：壳体按真机比例、游戏画面按设计比例居中留边，这是对任何游戏都安全的行为。
   *
   * 打开后画面不再按设计比例缩放，而是铺满整个屏幕，代价是必须重设游戏的设计分辨率——
   * 见 fitStage 里的说明。
   */
  var fillMode = false;
  /** 设计分辨率是否已经被铺满模式改过；关掉铺满时要靠它决定是否恢复。 */
  var designOverridden = false;

  // ---------------------------------------------------------------- orientation / letterbox

  /**
   * 把游戏画面放进真机屏幕。
   *
   * 默认（fillMode 关）按设计比例等比缩放并居中，任何游戏都不会变形；
   * 设计比例和壳体比例不同时，两侧或上下留边。
   *
   * fillMode 打开时画面铺满屏幕，但 Cocos 的 NO_BORDER 策略下
   * view.getVisibleSize() 恒等于设计分辨率（引擎 ui/view.ts 的 NoBorder.apply 里
   * ratio 以设计宽度为单位，_buildResult 反算回来正好是 designW），所以光把 canvas 拉宽
   * 没用：游戏读到的可见尺寸还是 720x1280，靠它判方向的游戏（比如按 W > H*1.08 切布局的）
   * 永远看不到横屏。这里因此把设计分辨率改成「设计高 × 容器宽高比」：
   * 两个方向缩放系数相同不会拉伸，宽高比等于容器所以不留边，可见尺寸也终于跟着容器走。
   *
   * 副作用是只对响应 resize 的游戏正确；不监听 resize 的游戏元素仍按原设计坐标摆放，
   * 会被裁掉一部分。所以这个开关默认关闭，由用户按项目自己决定。
   */
  function fitStage() {
    if (stage === null) return;
    var sw = screen.clientWidth;
    var sh = screen.clientHeight;
    if (sw <= 0 || sh <= 0) return;
    if (fillMode) {
      stage.style.width = sw.toFixed(2) + "px";
      stage.style.height = sh.toFixed(2) + "px";
      fitDesignToStage(sw, sh);
      return;
    }
    // 桌面壳没有固定比例：屏幕就是浏览器窗口，画面直接铺满，不按设计比例留边。
    // 手机壳才需要按真机比例把画面缩进去。
    if (CONFIG.chrome === "desktop") {
      stage.style.width = sw.toFixed(2) + "px";
      stage.style.height = sh.toFixed(2) + "px";
      return;
    }
    var gameRatio = CONFIG.design.w / CONFIG.design.h;
    var w = sw;
    var h = w / gameRatio;
    if (h > sh) {
      h = sh;
      w = h * gameRatio;
    }
    stage.style.width = w.toFixed(2) + "px";
    stage.style.height = h.toFixed(2) + "px";
  }

  /** 活动帧里那个游戏的引擎，拿不到就返回 null。 */
  function engineOf(frame) {
    if (frame === null) return null;
    try {
      var cc = frame.contentWindow && frame.contentWindow.cc;
      return cc && cc.view ? cc : null;
    } catch (error) {
      // 跨域或文档还没就绪，都当作暂时拿不到。
      return null;
    }
  }

  /**
   * 让游戏按当前容器尺寸重新适配。
   *
   * 只在 fillMode 打开时调用。设计高保持不变（等于项目的设计分辨率高度），宽度按容器宽高比算，
   * 所以像素密度和原设计一致，不会因为拉伸而变模糊或变形。
   *
   * EXACT_FIT(0) 而不是原来的 NO_BORDER(1)：设计分辨率已经和容器同比例，两个策略结果一样，
   * 但 EXACT_FIT 不会做居中裁切，边角更干净。
   *
   * 已知局限：游戏如果按设计宽高算布局占比（比如 panelW = W * 0.36），加宽后的 W 会让它
   * 算出的面板偏大、棋盘偏小。那是游戏自己的排布公式在极端宽高比下的表现，壳这一层只能
   * 决定设计分辨率的口径，替游戏改布局越界了。试过另外两种口径（保持设计宽、保持像素总数），
   * 棋盘只会更小，所以这里保留保持设计高这一种。
   */
  function fitDesignToStage(width, height) {
    var frame = frames[active];
    var cc = engineOf(frame);
    if (cc === null || height <= 0) return;
    var design = cc.view.getDesignResolutionSize();
    // 用项目原始设计高，不用当前值：反复开关铺满时当前值可能已经被改过。
    var designH = CONFIG.design.h;
    var designW = Math.round(designH * (width / height));
    // 已经在目标值上就不要重复设：每次 setDesignResolutionSize 都会让游戏重排一次。
    if (Math.abs(design.width - designW) < 2 && Math.abs(design.height - designH) < 2) return;
    try {
      cc.view.setDesignResolutionSize(designW, designH, 0);
      designOverridden = true;
      // setDesignResolutionSize 只发 design-resolution-changed；游戏监听的是 canvas-resize，
      // 不补这一发，它不会重排。
      cc.view.emit("canvas-resize");
    } catch (error) {
      // 引擎版本差异，失败就保持原样。
    }
  }

  /**
   * 把设计分辨率恢复成项目原本的值。
   *
   * 关掉铺满时必须恢复：改过之后游戏的世界坐标是按加宽的画布算的，直接退回留边模式会让
   * 画面挤在中间一小块里。原值取自 CONFIG.design（服务器读的项目设计分辨率），
   * 策略也用回项目自己的 NO_BORDER(1)。
   */
  function restoreDesign() {
    if (!designOverridden) return;
    var cc = engineOf(frames[active]);
    if (cc === null) { designOverridden = false; return; }
    try {
      cc.view.setDesignResolutionSize(CONFIG.design.w, CONFIG.design.h, 1);
      cc.view.emit("canvas-resize");
      designOverridden = false;
    } catch (error) {
      designOverridden = false;
    }
  }

  /**
   * 切换铺满模式，并把状态同步到按钮与壳体属性上。
   *
   * @param next - 目标状态；与当前状态相同时是空操作（重复下发不会让游戏重排）。
   * @returns 状态确实变了就是真。
   */
  function applyFill(next) {
    if (fillMode === next) return false;
    fillMode = next;
    fillBtn.setAttribute("aria-pressed", next ? "true" : "false");
    screen.setAttribute("data-fill", next ? "true" : "false");
    if (!next) restoreDesign();
    fitStage();
    return true;
  }

  function applyOrientation(next) {
    orientation = next;
    // 壳体比例取真机常量；设计分辨率只用于游戏画面，二者彻底解耦。
    screen.setAttribute("data-orientation", next);
    screen.style.setProperty("--cw-ratio", String(CONFIG.frame[next]));
    landscapeBtn.setAttribute("aria-pressed", next === "landscape" ? "true" : "false");
    portraitBtn.setAttribute("aria-pressed", next === "portrait" ? "true" : "false");
    fitStage();
  }

  // -- 运行时时间控制 -----------------------------------------------------------

  /**
   * 时间缩放的上下限。
   *
   * 下界 0.05（慢放 20 倍）够看清一帧里发生了什么；上界 4 够跳过一段等待。
   * 再往上引擎的 dt 累加会失真（物理步长被拉得太大，碰撞开始穿模），报给模型的
   * 数字就不再是「同一场游戏跑快了」，所以宁可挡住。
   */
  var TIME_SCALE_MIN = 0.05;
  var TIME_SCALE_MAX = 4;

  /** 现在是否被 agent 暂停着。 */
  var paused = false;
  /** 现在的时间缩放；1 表示原速。 */
  var timeScale = 1;

  /**
   * 把暂停与时间缩放真正下发到引擎。
   *
   * director.pause() 只停游戏逻辑，不停渲染与事件——这正是这里要的：暂停后画面
   * 还在，截图能拿到定格的那一帧。真正要停渲染的是 game.pause，那会让画布变黑，
   * 对「停下来看清楚」没有帮助。
   *
   * 时间缩放走 scheduler.setTimeScale：director.tick 收到的 dt 会先被它乘一遍，
   * 于是组件 update、tween、动画计时器全都按缩放后的时间走，改一处全生效。
   * 引擎没起来时静默跳过——壳刚加载、cc 还没挂上是常态，不是错误。
   */
  function applyTimeControl() {
    var cc = activeEngine();
    if (cc === null) return;
    try {
      var director = cc.director;
      if (director === undefined || director === null) return;
      if (paused) director.pause();
      else director.resume();
      // 时间缩放挂在 scheduler 上；有的构建把它叫 scheduler，有的叫 _scheduler。
      var scheduler = typeof director.getScheduler === "function" ? director.getScheduler() : director._scheduler;
      if (scheduler !== undefined && scheduler !== null && typeof scheduler.setTimeScale === "function") {
        scheduler.setTimeScale(timeScale);
      }
    } catch (error) {
      // 引擎正在换场景时会抛；下一帧再试没有意义，如实记一条日志即可。
      pushLog("warn", ["time control failed: " + logText(error)]);
    }
  }

  /**
   * 桌面壳没有方向这回事：屏幕固定 16:9，横竖两个按钮已经隐藏。
   *
   * 单独一个函数而不是在 applyOrientation 里分支，是因为初始化和运行时都要用它，
   * 而 applyOrientation 还要维护那两个按钮的按下态——桌面壳里它们根本不存在。
   */
  function applyDesktopChrome() {
    document.body.setAttribute("data-chrome", "desktop");
    screen.setAttribute("data-orientation", "landscape");
    screen.style.setProperty("--cw-ratio", String(CONFIG.desktopRatio));
    fitStage();
  }

  landscapeBtn.addEventListener("click", function () {
    if (guard()) return;
    applyOrientation("landscape");
  });
  portraitBtn.addEventListener("click", function () {
    if (guard()) return;
    applyOrientation("portrait");
  });

  fillBtn.addEventListener("click", function () {
    if (guard()) return;
    applyFill(!fillMode);
  });

  // ---------------------------------------------------------------- status bar

  function setStatus(state, text) {
    dot.setAttribute("data-state", state);
    statusEl.setAttribute("data-state", state);
    statusText.textContent = text;
  }

  function stopTicker() {
    if (ticker !== null) {
      clearInterval(ticker);
      ticker = null;
    }
  }

  function startTicker(label) {
    stopTicker();
    buildStartedAt = Date.now();
    ticker = setInterval(function () {
      var seconds = Math.floor((Date.now() - buildStartedAt) / 1000);
      statusText.textContent = label + " " + seconds + "s";
    }, 500);
  }

  // ---------------------------------------------------------------- 性能指标

  /*
   * 引擎自带的统计（画在游戏左下角那一块）不是 DOM 覆盖层：Profiler 建的是
   * 持久根节点 + MeshRenderer，由管线在 beforeDraw 里用 clip 坐标画进游戏 canvas，
   * 所以 CSS 既遮不住也挪不走。壳的做法是运行时把它关掉，再用 director 的阶段事件
   * 在自己的状态条里重报一遍——数字口径与内置统计一致（同一套 director 节点）。
   */
  var perf = {
    frameAt: 0,
    frameMs: 0,
    logicAt: 0,
    logicMs: 0,
    physicsAt: 0,
    physicsMs: 0,
    renderAt: 0,
    renderMs: 0,
    presentAt: 0,
    presentMs: 0
  };

  /** 换帧后旧数字作废，等新引擎的第一帧重新攒。 */
  function resetPerf() {
    perf.frameAt = 0;
    perf.frameMs = 0;
    perf.logicMs = 0;
    perf.physicsMs = 0;
    perf.renderMs = 0;
    perf.presentAt = 0;
    perf.presentMs = 0;
  }

  /**
   * 关掉画在 canvas 里的内置统计。
   *
   * 时机很关键：统计节点是在 EVENT_ENGINE_INITED 上才创建进管线的，在那之前调
   * hideStats() 只会把 _showFPS 置假，随后 generateNode 照样把节点建出来，
   * 于是永远关不掉。所以等到它真的进了管线（pipeline.profiler 非空）再关。
   */
  function hideBuiltinStats(cc) {
    try {
      var profiler = cc.profiler;
      if (profiler === undefined || profiler === null) return;
      if (typeof profiler.isShowingStats === "function" && !profiler.isShowingStats()) return;
      var root = cc.director.root;
      var pipeline = root === undefined || root === null ? null : root.pipeline;
      if (pipeline === undefined || pipeline === null) return;
      if (pipeline.profiler === undefined || pipeline.profiler === null) return;
      if (typeof profiler.hideStats === "function") profiler.hideStats();
      else if (typeof cc.setDisplayStats === "function") cc.setDisplayStats(false);
    } catch (error) {
      /* 版本差异、字段不在：内置统计留着，指标照常显示 */
    }
  }

  /** 取不到就画 —，不要拿 0 冒充。 */
  function metricValue(value, digits, suffix) {
    if (typeof value !== "number" || !isFinite(value)) return "—";
    return (digits === 0 ? String(Math.round(value)) : value.toFixed(digits)) + (suffix || "");
  }

  function deviceOf(engine) {
    try {
      return engine.cc.director.root.device;
    } catch (error) {
      return null;
    }
  }

  /**
   * 一帧的可观测指标，单一数据源：左下角状态条与报给 agent 的 shell 都从这里取。
   *
   * 以前状态条能画出物理耗时、DrawCall、纹理占用，agent 却只看得到 fps——数据采了
   * 但没接出去，模型于是只能猜「为什么卡」。
   *
   * 0 一律折算成 null：perf 的耗时初值就是 0，表示「换帧后还没攒到第一帧」，
   * 报 0 会让 agent 以为这一帧真的没花时间。metricValue 把 null 画成 —。
   *
   * 注意：本文件从 SCRIPT 到其 .trim() 是一段模板字符串，函数体内的注释不要用反引号，
   * 否则会把字符串提前闭合。
   */
  function metricsOf(engine) {
    var device = engine === null ? null : deviceOf(engine);
    var memory = device === null ? null : device.memoryStatus;
    var positive = function (value) {
      return typeof value === "number" && isFinite(value) && value > 0 ? value : null;
    };
    var toMb = function (bytes) {
      return typeof bytes === "number" && isFinite(bytes) ? bytes / (1024 * 1024) : null;
    };
    var pick = function (name) {
      if (device === null) return null;
      var value = device[name];
      return typeof value === "number" && isFinite(value) ? value : null;
    };
    return {
      frameMs: positive(perf.frameMs),
      logicMs: positive(perf.logicMs),
      physicsMs: positive(perf.physicsMs),
      renderMs: positive(perf.renderMs),
      presentMs: positive(perf.presentMs),
      drawCalls: pick("numDrawCalls"),
      dispatches: pick("numDispatches"),
      instances: pick("numInstances"),
      triangles: pick("numTris"),
      textureMb: toMb(memory === null ? undefined : memory.textureSize),
      bufferMb: toMb(memory === null ? undefined : memory.bufferSize)
    };
  }

  /** 一组指标，顺序照抄内置统计：取不到的项单独画 —。 */
  function metricLines(engine) {
    var m = metricsOf(engine);
    var fps = engine !== null && agent.fps > 0 ? agent.fps : null;
    return [
      "FPS " + metricValue(fps, 0),
      "Draw " + metricValue(m.drawCalls, 0),
      "Disp " + metricValue(m.dispatches, 0),
      "Frame " + metricValue(m.frameMs, 1, "ms"),
      "Inst " + metricValue(m.instances, 0),
      "Tri " + metricValue(m.triangles, 0),
      "Logic " + metricValue(m.logicMs, 1, "ms"),
      "Phys " + metricValue(m.physicsMs, 1, "ms"),
      "Render " + metricValue(m.renderMs, 1, "ms"),
      "Present " + metricValue(m.presentMs, 1, "ms"),
      "Tex " + metricValue(m.textureMb, 1, "M"),
      "Buf " + metricValue(m.bufferMb, 1, "M")
    ];
  }

  function refreshMetrics() {
    var engine = activeEngine();
    if (engine !== null) hideBuiltinStats(engine.cc);
    var lines = metricLines(engine);
    // 行数固定，只改文本：每 500ms 重建节点会让整列闪一下。
    if (metricsEl.childElementCount !== lines.length) {
      metricsEl.textContent = "";
      for (var i = 0; i < lines.length; i += 1) {
        var row = document.createElement("span");
        row.className = "cw-metric";
        metricsEl.appendChild(row);
      }
    }
    for (var j = 0; j < lines.length; j += 1) {
      var cell = metricsEl.children[j];
      if (cell.textContent !== lines[j]) cell.textContent = lines[j];
    }
    var joined = lines.join(" · ");
    if (metricsEl.getAttribute("title") !== joined) metricsEl.setAttribute("title", joined);
  }

  // ---------------------------------------------------------------- dual frame

  function frameFor(slot) { return frames[slot]; }

  /** 换帧的序号：每次 swapTo 自增，延迟清理靠它判断自己是否已经过期。 */
  var swapSeq = 0;

  /** Point the hidden slot at a fresh build, then swap once it has loaded. */
  function swapTo(src) {
    var seq = ++swapSeq;
    var nextSlot = active === "a" ? "b" : "a";
    var nextFrame = frameFor(nextSlot);
    var oldFrame = frameFor(active);

    nextFrame.onload = function () {
      nextFrame.onload = null;
      nextFrame.setAttribute("data-active", "true");
      oldFrame.setAttribute("data-active", "false");
      active = nextSlot;
      attachGame(nextFrame);
      // Blank the retired frame only after the cross-fade, otherwise the visible
      // slot goes black underneath the incoming one.
      setTimeout(function () {
        // 这期间又换过帧：被退役的那一帧可能已经承接了新一次加载，不能再清它的 src，
        // 否则新加载被打断，空白帧的 onload 会让它成为活动帧。
        if (seq === swapSeq && active === nextSlot) {
          oldFrame.removeAttribute("src");
        }
      }, CONFIG.fadeMs + 40);
    };
    nextFrame.setAttribute("src", src);
  }

  /** Load a build into the visible slot without any cross-fade (first load). */
  function loadFirst(src) {
    var frame = frameFor(active);
    frame.onload = function () {
      frame.onload = null;
      frame.setAttribute("data-active", "true");
      attachGame(frame);
    };
    frame.setAttribute("src", src);
  }

  function bust() {
    return CONFIG.gameBase + (CONFIG.gameBase.indexOf("?") === -1 ? "?" : "&") + "v=" + Date.now();
  }

  // ---------------------------------------------------------------- input mapping

  /** 当前活动帧的游戏画布；帧不可达或页面里没有游戏时返回 null。 */
  function activeCanvas() {
    try {
      var doc = frameFor(active).contentDocument;
      return doc === null ? null : doc.getElementById("GameCanvas");
    } catch (error) {
      return null;
    }
  }

  /** 壳正在向游戏派发合成鼠标事件；用来把自己的事件和真实鼠标区分开。 */
  var sending = false;

  /**
   * 向游戏画布派发一个合成键盘事件。
   *
   * 目标是 iframe 里的画布而不是本页面：引擎把键盘监听绑在那里，
   * 派发到本页面的事件它永远收不到。code 与 repeat 原样带过去。
   */
  function sendKey(canvas, type, code, key, repeat) {
    var win = canvas.ownerDocument.defaultView;
    // 和 sendMouse 一样打着 sending 标记：试玩期间的真人拦截靠它放行壳自己的合成事件。
    sending = true;
    try {
      canvas.dispatchEvent(new win.KeyboardEvent(type, {
        code: code,
        key: key,
        bubbles: true,
        cancelable: true,
        repeat: repeat === true,
        composed: true,
        view: win
      }));
    } finally {
      sending = false;
    }
  }

  /** 向游戏画布派发一个合成的左键鼠标事件。 */
  function sendMouse(canvas, type, x, y, buttons, detail) {
    var win = canvas.ownerDocument.defaultView;
    sending = true;
    try {
      canvas.dispatchEvent(new win.MouseEvent(type, {
        button: 0,
        buttons: buttons,
        clientX: x,
        clientY: y,
        detail: detail || 0,
        bubbles: true,
        cancelable: true,
        composed: true,
        view: win
      }));
    } finally {
      sending = false;
    }
  }

  /**
   * 壳有焦点时（比如刚点过工具栏）把按键原样转给游戏，
   * 纯键盘游戏因此不必先点进画面。带修饰键的组合键是留给浏览器和系统的，不转。
   */
  function forwardKey(event) {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    // agent 试玩期间真人的按键不进游戏：试玩的结论只能来自 agent 自己的操作。
    if (agent.active) return;
    var canvas = activeCanvas();
    if (canvas !== null) sendKey(canvas, event.type, event.code, event.key, event.repeat);
  }

  /**
   * WASD → 摇杆。
   *
   * 按住的方向键被合成成游戏画布左下方约定锚点上的一次鼠标拖动：在锚点按下、
   * 朝该方向移动 reach、最后一个键松开时抬起。引擎在派发前会把每个鼠标事件转成
   * 触摸事件，所以不管摇杆监听的是触摸还是鼠标都会被推动。
   * 锚点取手游里固定摇杆常在的位置；悬浮摇杆则按在哪里都行。
   * 屏幕坐标 y 向下，所以 W 对应 dy = -1。
   */
  var STICK = { x: 0.17, y: 0.78, reach: 0.25 };
  var DIRS = { KeyW: [0, -1], KeyA: [-1, 0], KeyS: [0, 1], KeyD: [1, 0] };
  var held = {};
  var stick = { down: false, x: 0, y: 0 };

  /** 按当前按住的方向键重算摇杆：没有键按着就抬起，否则按下并移到目标点。 */
  function updateStick() {
    var canvas = activeCanvas();
    var dx = 0;
    var dy = 0;
    Object.keys(DIRS).forEach(function (code) {
      if (!held[code]) return;
      dx += DIRS[code][0];
      dy += DIRS[code][1];
    });
    var was = stick.down;
    stick.down = false;
    if (dx === 0 && dy === 0) {
      if (was && canvas !== null) sendMouse(canvas, "mouseup", stick.x, stick.y, 0);
      return;
    }
    // 手指正按着：两者共用引擎里的 0 号触点，这时按下摇杆会把手指的拖拽拽回锚点。
    // 先不按；手指抬起时（onTouch 的抬起分支）会再调一次 updateStick 补上。
    if (canvas === null || canvas.clientWidth <= 0 || canvas.clientHeight <= 0 || finger.id !== null) return;
    var ax = STICK.x * canvas.clientWidth;
    var ay = STICK.y * canvas.clientHeight;
    var length = Math.sqrt(dx * dx + dy * dy);
    var reach = STICK.reach * Math.min(canvas.clientWidth, canvas.clientHeight);
    stick.x = ax + dx / length * reach;
    stick.y = ay + dy / length * reach;
    stick.down = true;
    if (!was) sendMouse(canvas, "mousedown", ax, ay, 1);
    sendMouse(canvas, "mousemove", stick.x, stick.y, 1);
  }

  /**
   * 从两个文档跟踪 W/A/S/D：某一时刻只有拿到焦点的那个帧收得到按键。
   * 游戏里的文本框（EditBox）正在输入时不抢按键。
   */
  function trackStickKey(event) {
    // 试玩期间 WASD 只归 agent：真人的方向键不推摇杆。
    if (agent.active) return;
    var target = event.target;
    var typing = target !== null
      && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable === true);
    if (typing || event.repeat === true || !DIRS.hasOwnProperty(event.code)) return;
    held[event.code] = event.type === "keydown";
    updateStick();
  }

  /** 丢掉所有按住的方向：失焦时可能再也等不到某个还按着的键的 keyup。 */
  function releaseStick() {
    held = {};
    updateStick();
  }

  /**
   * 触屏 → 鼠标。
   *
   * 引擎的触摸回调会 preventDefault，浏览器因此不会在点按后补发鼠标事件，
   * 按鼠标写的游戏逻辑在手机上就收不到点击。这里把第一根手指翻译成鼠标：
   * 按下 → mousedown，移动 → mousemove，抬起 → mouseup；
   * 几乎没移动的抬起补一个 click，300 ms 内原地连点两次再补一个 dblclick。
   * 后面的手指不拦，照常作为触摸交给引擎，「左摇杆 + 右开火键」的双指操作因此仍然成立。
   */
  var TAP_SLOP = 10;
  var DOUBLE_TAP_MS = 300;
  var DOUBLE_TAP_SLOP = 30;
  var finger = { id: null, startX: 0, startY: 0, x: 0, y: 0, lastClickAt: 0, lastClickX: 0, lastClickY: 0 };

  /**
   * 监听挂在画布父节点的捕获阶段：先于引擎绑在画布上的触摸监听执行，
   * 又晚于游戏自己挂在 window / document 上的监听，不会误伤它们。
   */
  function attachTouchBridge(canvas) {
    var host = canvas.parentElement;
    if (host === null) return;
    ["touchstart", "touchmove", "touchend", "touchcancel"].forEach(function (type) {
      host.addEventListener(type, function (event) { onTouch(event, canvas); }, { capture: true, passive: false });
    });
  }

  /** 这个事件是否关于第一根手指；她抬起之后，下一根落下的手指重新成为第一根。 */
  function ownTouch(event) {
    var list = event.changedTouches;
    var i;
    if (event.type === "touchstart") {
      // 同一个 touchstart 里落下了不止一根新手指：整包留给引擎。只认领其中一根的话，
      // 整个事件都会被拦下，另一根手指的「按下」就被吞掉了。
      if (finger.id !== null || list.length !== 1) return null;
      return list[0];
    }
    if (finger.id === null) return null;
    for (i = 0; i < list.length; i++) {
      if (list[i].identifier === finger.id) return list[i];
    }
    return null;
  }

  function onTouch(event, canvas) {
    // agent 试玩期间：任何手指都不进游戏，也不让浏览器补发鼠标，只提示无法操作。
    if (agent.active) {
      event.preventDefault();
      event.stopImmediatePropagation();
      noticeLock();
      return;
    }
    var point = ownTouch(event);
    // 不是第一根手指：原样留给引擎。
    if (point === null) return;
    finger.x = point.clientX;
    finger.y = point.clientY;
    if (event.type === "touchstart") {
      finger.id = point.identifier;
      finger.startX = finger.x;
      finger.startY = finger.y;
      sendMouse(canvas, "mousedown", finger.x, finger.y, 1);
    } else if (event.type === "touchmove") {
      sendMouse(canvas, "mousemove", finger.x, finger.y, 1);
    } else {
      finger.id = null;
      sendMouse(canvas, "mouseup", finger.x, finger.y, 0);
      if (event.type === "touchend") tap(canvas);
      // 这次抬起也结束了摇杆在引擎里占着的同一个触点。按住方向键时点一下屏幕，
      // 不重新按下的话摇杆此后只会收到 mousemove，要等按键组合变化才恢复。
      stick.down = false;
      updateStick();
    }
    // 这根手指已经翻译成鼠标：不再让引擎按触摸处理一遍（否则摇杆会锁到模拟出的 0 号触点上），
    // 也不再让浏览器补发鼠标事件（否则点击会重复）。
    event.preventDefault();
    event.stopImmediatePropagation();
  }

  function tap(canvas) {
    if (Math.max(Math.abs(finger.x - finger.startX), Math.abs(finger.y - finger.startY)) > TAP_SLOP) return;
    var twice = Date.now() - finger.lastClickAt < DOUBLE_TAP_MS
      && Math.max(Math.abs(finger.x - finger.lastClickX), Math.abs(finger.y - finger.lastClickY)) < DOUBLE_TAP_SLOP;
    sendMouse(canvas, "click", finger.x, finger.y, 0, twice ? 2 : 1);
    if (twice) sendMouse(canvas, "dblclick", finger.x, finger.y, 0, 2);
    finger.lastClickAt = twice ? 0 : Date.now();
    finger.lastClickX = finger.x;
    finger.lastClickY = finger.y;
  }

  /**
   * 把刚加载好的游戏帧接进输入映射。
   *
   * 监听挂在帧 window 的捕获阶段，先于引擎自己的画布监听执行，但不取代它：
   * 纯键盘游戏照常原生收到按键。
   */
  function attachGame(frame) {
    var win = null;
    var canvas = null;
    try {
      win = frame.contentWindow;
      canvas = frame.contentDocument === null ? null : frame.contentDocument.getElementById("GameCanvas");
    } catch (error) {
      return;
    }
    if (win === null) return;
    win.addEventListener("keydown", trackStickKey, true);
    win.addEventListener("keyup", trackStickKey, true);
    win.addEventListener("blur", releaseStick);
    // 真实鼠标和合成的鼠标共用引擎里的同一个指针：真实鼠标松开时会一并抬起摇杆，
    // 方向键还按着就立刻重新按下。
    win.addEventListener("mouseup", function () {
      if (sending || !stick.down) return;
      stick.down = false;
      updateStick();
    }, true);
    if (canvas !== null) attachTouchBridge(canvas);
    // 桌面壳先剥展示页：这件事不该等场景就绪。web-desktop 的页眉页脚一加载就在，
    // 等游戏起来再处理的话，玩家会先看到一屏带滚动条的错位画面。
    if (CONFIG.chrome === "desktop") fitDesktopFrame(frame);
    attachAgentHooks(win, canvas);
    // 旧帧卸载时不会再送来那根手指的 touchend / touchcancel。不在这里清掉的话
    // finger.id 会一直停在它身上，新帧里所有触摸都不再被认领，触摸转鼠标直到刷新页面都失效。
    finger.id = null;
    // 重建换上来的新游戏没见过"按住的键"对应的那次按下，补一次。
    stick.down = false;
    updateStick();
    // 新帧里的游戏是从头开始的：上一帧攒下的截图和待截图标记都不再作数。
    agent.shot = null;
    agent.wantShot = false;
    // 新引擎用的是项目自己的设计分辨率，上一帧的铺满改动不算数。
    designOverridden = false;
    resetPerf();
    waitScene();
  }

  window.addEventListener("keydown", function (event) {
    // 工具栏按钮拿到焦点后，空格会变成它自己的点击；这个键游戏要用。试玩期间游戏不收真人的键，
    // 空格留给键盘用户按壳里的按钮。
    if (!agent.active && event.code === "Space" && event.target !== null && event.target.tagName === "BUTTON") event.preventDefault();
    forwardKey(event);
    trackStickKey(event);
  });
  window.addEventListener("keyup", function (event) {
    forwardKey(event);
    trackStickKey(event);
  });
  window.addEventListener("blur", releaseStick);

  // ---------------------------------------------------------------- agent playtest

  /**
   * agent 试玩的状态。
   *
   * 只有嵌在工作台里的壳（window.parent !== window）会应答指令：同一时刻只能有一双手在
   * 操作游戏。单独打开的页面只显示 agent 的光标与操作，不应答。
   */
  var agent = {
    id: "shell-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8),
    /**
     * 这个壳属于哪个会话（地址栏 ?sid= 带来的）。空串 = 没有会话归属，比如独立手机页。
     *
     * 一个预览服务器可能同时被两个会话用着（同项目、同平台），指令和锁定态
     * 都靠这一位分清是谁的，否则 A 会话的试玩会落到 B 会话的壳上。
     */
    owner: (function () {
      try {
        var raw = new URLSearchParams(window.location.search).get("sid");
        return raw === null ? "" : raw.slice(0, 128);
      } catch (error) {
        return "";
      }
    })(),
    embedded: false,
    headless: false,
    active: false,
    busy: false,
    // 光标位置，活动画布的归一化坐标。
    x: 0.5,
    y: 0.5,
    down: false,
    // agent 按下的键：code -> "stick"（WASD，走摇杆）或 "key"。
    keys: {},
    trail: [],
    lockTimer: null,
    lastFrameAt: Date.now(),
    frames: 0,
    fpsAt: Date.now(),
    fps: 0,
    wantShot: false,
    shotSide: 480,
    shot: null,
    canCapture: false,
    logs: [],
    logsTruncated: false
  };
  try { agent.embedded = window.parent !== window; } catch (error) { agent.embedded = false; }
  // 后台壳（插件自己拉起的无头浏览器）不在 iframe 里，但它是正经的试玩载体：
  // 地址上带 headless=1 就自认工作台壳，否则它只能看不能操作。
  // 这一位还要单独上报：服务器得知道「这是后台壳」，才能在面板重新可见时把它收掉，
  // 否则两个壳会同时在线，一条指令两边各动一遍。
  if (!agent.embedded) {
    try {
      agent.headless = new URLSearchParams(window.location.search).get("headless") === "1";
      agent.embedded = agent.headless;
    } catch (error) { /* 保持 standalone */ }
  }

  function agentError(code, message) {
    var error = new Error(message);
    error.code = code;
    return error;
  }

  function sleep(ms) {
    return new Promise(function (done) { setTimeout(done, ms); });
  }

  function clamp(value, low, high, fallback) {
    var number = typeof value === "number" && isFinite(value) ? value : fallback;
    return Math.min(high, Math.max(low, number));
  }

  function round(value) { return Math.round(value * 1000) / 1000; }

  /** 活动帧上的引擎；游戏没起来或帧不可达时为 null。 */
  function activeEngine() {
    try {
      var win = frameFor(active).contentWindow;
      var cc = win === null ? null : win.cc;
      if (cc === undefined || cc === null || cc.director === undefined) return null;
      var canvas = activeCanvas();
      return canvas === null ? null : { win: win, cc: cc, canvas: canvas };
    } catch (error) {
      return null;
    }
  }

  function sceneNameOf() {
    var engine = activeEngine();
    if (engine === null) return null;
    try {
      var scene = engine.cc.director.getScene();
      return scene === null || scene === undefined || typeof scene.name !== "string" ? null : scene.name;
    } catch (error) {
      return null;
    }
  }

  /**
   * 页面在不在、引擎有没有场景。
   *
   * 被切到后台或被藏起来时 rAF 会停（引擎跟着暂停），这时观测拿到的是一帧静止的旧画面，
   * 所以「超过 1.5 秒没渲染过」也算不可见。
   */
  function shellStatus() {
    return {
      visible: document.visibilityState !== "hidden" && Date.now() - agent.lastFrameAt < 1500,
      gameReady: sceneNameOf() !== null,
      sceneName: sceneNameOf(),
      // 现在是什么方向。后台壳起来时要照抄面板这一位，否则面板竖屏、后台壳横屏，
      // 同一份游戏在两处摆出两套排布，截图与坐标都对不上。
      orientation: orientation,
      // 画面铺满还是留边。模型据此判断自己拿到的可见尺寸是不是设计分辨率本身：
      // 留边时可见尺寸恒等于设计分辨率，靠它判方向的游戏永远走不到另一套布局。
      fill: fillMode,
      // 暂停与时间缩放：模型要先知道游戏现在停没停，才判断得出「画面没动」是卡死了
      // 还是自己上一轮按了暂停。这两个值是 agent 自己改的，回读一遍才知道生效没有。
      paused: paused,
      timeScale: timeScale
    };
  }

  /**
   * 每份上报都带的身份：谁在报、属于哪个会话、是哪种壳、现在什么状态。
   *
   * survive 只在「页面即将消失」时给 true（bye）：keepalive 的请求体上限是 64KB，
   * 而带截图的回执轻易超过它，浏览器会直接拒发（Failed to fetch），服务端于是等到超时。
   * 实测 64000 字节即失败，50000 字节正常。
   */
  function report(payload, survive) {
    var body = JSON.stringify(Object.assign(
      { shellId: agent.id, role: agent.embedded ? "workbench" : "standalone", owner: agent.owner, headless: agent.headless },
      shellStatus(),
      // 心跳也带运行时数值：注册表里的壳要能回答「现在多少帧、画布多大」，
      // 否则 run 等壳拿到的壳是空的，而 act 拿到的有值，两边对不上。
      runtimeOf(),
      payload
    ));
    var options = { method: "POST", headers: { "content-type": "application/json" }, body: body };
    if (survive === true) options.keepalive = true;
    try {
      fetch(CONFIG.agent, options)
        .catch(function () { /* 服务器不在了就没有谁在等这份上报 */ });
    } catch (error) {
      /* 同上 */
    }
  }

  // -- 看得见的那一半：光标、轨迹、涟漪、锁定提示 ------------------------------

  function placeCursor(x, y) {
    agent.x = clamp(x, 0, 1);
    agent.y = clamp(y, 0, 1);
    // 箭头图的热点在 (2, 1.5)：把它对到目标点上。
    agentCursor.style.transform = "translate(" + (agent.x * stage.clientWidth - 2).toFixed(1) + "px, "
      + (agent.y * stage.clientHeight - 1.5).toFixed(1) + "px)";
  }

  function ripple() {
    // 位置走 left/top，动画独占 transform。
    agentRipple.style.left = (agent.x * stage.clientWidth).toFixed(1) + "px";
    agentRipple.style.top = (agent.y * stage.clientHeight).toFixed(1) + "px";
    agentRipple.setAttribute("data-run", "false");
    // 先撤掉再挂上，连续两次按下才会各放一次动画。
    void agentRipple.offsetWidth;
    agentRipple.setAttribute("data-run", "true");
  }

  function pushTrail() {
    agent.trail.push((agent.x * stage.clientWidth).toFixed(1) + "," + (agent.y * stage.clientHeight).toFixed(1));
    if (agent.trail.length > 40) agent.trail.shift();
    agentTrail.setAttribute("points", agent.trail.join(" "));
  }

  function resetTrail() {
    agent.trail = [];
    agentTrail.setAttribute("points", "");
  }

  /**
   * 真人试图操作被拦下时，让下方那唯一的试玩提示闪一圈琥珀色。
   *
   * 原先这里是在屏幕顶部浮一个气泡，现在提示统一到手机壳下方，所以改成脉冲：
   * 去掉属性再重新加，动画才会重播。
   */
  function noticeLock() {
    if (agent.lockTimer !== null) clearTimeout(agent.lockTimer);
    agentChip.setAttribute("data-pulse", "false");
    // 强制一次重排，否则连续两次点击时同名动画不会重新开始。
    void agentChip.offsetWidth;
    agentChip.setAttribute("data-pulse", "true");
    agent.lockTimer = setTimeout(function () {
      agent.lockTimer = null;
      agentChip.setAttribute("data-pulse", "false");
    }, 900);
  }

  /** 壳自己那些按钮的守门：试玩期间点了只提示，不执行。 */
  function guard() {
    if (!agent.active) return false;
    noticeLock();
    return true;
  }

  function setAgentActive(on) {
    if (agent.active === on) return;
    agent.active = on;
    agentLayer.setAttribute("data-on", on ? "true" : "false");
    agentChip.setAttribute("data-on", on ? "true" : "false");
    screen.setAttribute("data-agent", on ? "on" : "off");
    // 游戏帧不再能被 Tab 进去：真人一旦把焦点挪进游戏，按键就直达引擎，壳拦不住。
    ["a", "b"].forEach(function (slot) {
      if (on) frames[slot].setAttribute("tabindex", "-1");
      else frames[slot].removeAttribute("tabindex");
    });
    if (on) {
      // 真人按着的方向全部放开，免得和 agent 抢引擎里同一个 0 号触点；按着的手指从此不再被认领。
      held = {};
      updateStick();
      finger.id = null;
      // 游戏帧若还带着焦点，真人的按键会直达引擎；拿不走也没关系，壳这一层不再转发。
      try { frameFor(active).contentWindow.blur(); } catch (error) { /* 同上 */ }
      return;
    }
    // 会话结束：agent 按着的一切也放开，不给真人留下一个卡住的触点。
    releaseAgentInput();
    if (agent.lockTimer !== null) {
      clearTimeout(agent.lockTimer);
      agent.lockTimer = null;
    }
    agentChip.setAttribute("data-pulse", "false");
  }

  // -- 真人输入的拦截 ---------------------------------------------------------

  /**
   * 拦在游戏帧 window 的捕获阶段，先于引擎绑在画布上的鼠标监听。
   *
   * 壳自己合成的鼠标事件带着 sending 标记，照常通过。键盘在这里只能收尾：引擎的键盘监听
   * 绑在同一个 window 上且更早，所以真正的防线是试玩开始时拿走游戏帧的焦点。
   */
  function blockHumanMouse(event) {
    if (!agent.active || sending) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (event.type !== "mousemove" && event.type !== "wheel") noticeLock();
  }

  // -- 合成输入：与真人走同一条路 ---------------------------------------------

  function agentMouse(canvas, type, buttons, detail) {
    sendMouse(canvas, type, agent.x * canvas.clientWidth, agent.y * canvas.clientHeight, buttons, detail);
  }

  function agentPress(canvas) {
    agent.down = true;
    agentCursor.setAttribute("data-down", "true");
    ripple();
    agentMouse(canvas, "mousedown", 1);
  }

  function agentRelease(canvas) {
    if (!agent.down) return;
    agent.down = false;
    agentCursor.setAttribute("data-down", "false");
    agentMouse(canvas, "mouseup", 0);
    resetTrail();
  }

  /**
   * 把光标移到画布上的归一化坐标。
   *
   * durationMs 小于一帧时直接跳过去。拖动中每一拍都派发 mousemove，摇杆类游戏才吃得到路径；
   * 悬停移动只在终点派发一次。用 setTimeout 而不是 rAF 推进：页面被切走时 rAF 会停，
   * 那样这次移动永远不会结束；这里能当场报 shell.hidden。
   */
  function agentMove(x, y, durationMs, canvas) {
    var fromX = agent.x;
    var fromY = agent.y;
    var toX = clamp(x, 0, 1);
    var toY = clamp(y, 0, 1);
    var duration = durationMs === undefined ? 120 : durationMs;
    var distance = Math.max(Math.abs(toX - fromX) * canvas.clientWidth, Math.abs(toY - fromY) * canvas.clientHeight);
    if (duration < 20 || distance < 2) {
      placeCursor(toX, toY);
      agentMouse(canvas, "mousemove", agent.down ? 1 : 0);
      if (agent.down) pushTrail();
      return Promise.resolve();
    }
    return new Promise(function (done, fail) {
      var startedAt = Date.now();
      var tick = function () {
        if (document.visibilityState === "hidden") {
          fail(agentError("shell.hidden", "The workbench preview was hidden while the agent was moving."));
          return;
        }
        var t = Math.min(1, (Date.now() - startedAt) / duration);
        // ease-out：起步快、到点前减速，像是在瞄准。
        var eased = 1 - (1 - t) * (1 - t);
        placeCursor(fromX + (toX - fromX) * eased, fromY + (toY - fromY) * eased);
        if (agent.down || t >= 1) agentMouse(canvas, "mousemove", agent.down ? 1 : 0);
        if (agent.down) pushTrail();
        if (t < 1) setTimeout(tick, 16);
        else done();
      };
      setTimeout(tick, 16);
    });
  }

  /**
   * 场景里第一个 Canvas 节点的世界包围盒。
   *
   * design 坐标以它的左下角为原点、y 向上，与 UI 节点的世界位置是同一套数。
   */
  function uiBoxOf() {
    var fallback = { x: 0, y: 0, w: CONFIG.design.w, h: CONFIG.design.h };
    var engine = activeEngine();
    if (engine === null) return fallback;
    try {
      var cc = engine.cc;
      var found = null;
      var walk = function (node) {
        if (found !== null) return;
        if (node.getComponent !== undefined && node.getComponent("cc.Canvas") !== null) { found = node; return; }
        (node.children || []).forEach(walk);
      };
      var scene = cc.director.getScene();
      if (scene !== null) walk(scene);
      if (found === null) return fallback;
      var box = found.getComponent("cc.UITransform").getBoundingBoxToWorld();
      return { x: box.x, y: box.y, w: box.width > 0 ? box.width : fallback.w, h: box.height > 0 ? box.height : fallback.h };
    } catch (error) {
      return fallback;
    }
  }

  /** 一步里的坐标换成画布的归一化坐标；缺任何一个分量时返回 null。 */
  function pointOf(step, space, uiBox) {
    if (typeof step.x !== "number" || typeof step.y !== "number" || !isFinite(step.x) || !isFinite(step.y)) return null;
    if (space === "design") {
      return { x: (step.x - uiBox.x) / uiBox.w, y: 1 - (step.y - uiBox.y) / uiBox.h };
    }
    return { x: step.x, y: step.y };
  }

  var KEY_NAMES = {
    Space: " ", Enter: "Enter", Escape: "Escape", Tab: "Tab", Backspace: "Backspace",
    ArrowUp: "ArrowUp", ArrowDown: "ArrowDown", ArrowLeft: "ArrowLeft", ArrowRight: "ArrowRight",
    ShiftLeft: "Shift", ShiftRight: "Shift", ControlLeft: "Control", ControlRight: "Control",
    AltLeft: "Alt", AltRight: "Alt"
  };

  function keyOf(code) {
    if (/^Key[A-Z]$/.test(code)) return code.slice(3).toLowerCase();
    if (/^Digit[0-9]$/.test(code)) return code.slice(5);
    if (/^Numpad[0-9]$/.test(code)) return code.slice(6);
    return KEY_NAMES.hasOwnProperty(code) ? KEY_NAMES[code] : code;
  }

  /** 按下或抬起一个键。W/A/S/D 与真人按键一样：既进键盘事件，也推动摇杆。 */
  function agentKey(code, down) {
    var canvas = activeCanvas();
    if (canvas === null) return;
    if (DIRS.hasOwnProperty(code)) {
      held[code] = down;
      updateStick();
    }
    if (down) agent.keys[code] = DIRS.hasOwnProperty(code) ? "stick" : "key";
    else delete agent.keys[code];
    sendKey(canvas, down ? "keydown" : "keyup", code, keyOf(code), false);
  }

  /** 会话结束时把 agent 按着的一切放开。 */
  function releaseAgentInput() {
    var canvas = activeCanvas();
    if (canvas !== null) agentRelease(canvas);
    Object.keys(agent.keys).forEach(function (code) {
      if (canvas !== null) sendKey(canvas, "keyup", code, keyOf(code), false);
      if (DIRS.hasOwnProperty(code)) held[code] = false;
    });
    agent.keys = {};
    agent.down = false;
    agentCursor.setAttribute("data-down", "false");
    if (canvas !== null) updateStick();
    resetTrail();
  }

  /** 一步的时长；缺省 120ms。 */
  function durationOf(step) {
    return clamp(step.durationMs, 0, 5000, 120);
  }

  function stepNeedsPoint(type) {
    return Promise.reject(agentError("step.invalid", '"' + type + '" needs numeric x and y.'));
  }

  function applyAgentStep(step, canvas, space, uiBox) {
    if (step === null || typeof step !== "object") {
      return Promise.reject(agentError("step.invalid", "A step must be an object."));
    }
    var point = pointOf(step, space, uiBox);
    // down / up 不带坐标时就在原地按下或抬起。
    var target = point === null ? { x: agent.x, y: agent.y } : point;
    switch (step.type) {
      case "move":
        if (point === null) return stepNeedsPoint("move");
        return agentMove(point.x, point.y, durationOf(step), canvas);
      case "down":
        return agentMove(target.x, target.y, 0, canvas).then(function () { agentPress(canvas); });
      case "drag":
        if (point === null) return stepNeedsPoint("drag");
        if (!agent.down) agentPress(canvas);
        return agentMove(point.x, point.y, durationOf(step), canvas);
      case "up":
        return agentMove(target.x, target.y, 0, canvas).then(function () { agentRelease(canvas); });
      case "click": {
        if (point === null) return stepNeedsPoint("click");
        var count = step.count === 2 ? 2 : 1;
        var chain = agentMove(point.x, point.y, durationOf(step), canvas);
        var round = 0;
        var once = function () {
          round += 1;
          agentPress(canvas);
          return sleep(40).then(function () {
            agentRelease(canvas);
            agentMouse(canvas, "click", 0, round);
            return sleep(60);
          });
        };
        for (var index = 0; index < count; index += 1) chain = chain.then(once);
        if (count === 2) chain = chain.then(function () { agentMouse(canvas, "dblclick", 0, 2); });
        return chain;
      }
      case "key": {
        if (typeof step.code !== "string" || step.code === "") {
          return Promise.reject(agentError("step.invalid", '"key" needs a code such as "Space" or "KeyR".'));
        }
        if (step.down === undefined) {
          // 省略 down：按下、停一下、抬起。
          agentKey(step.code, true);
          return sleep(clamp(step.holdMs, 0, 5000, 60)).then(function () { agentKey(step.code, false); });
        }
        agentKey(step.code, step.down === true);
        return Promise.resolve();
      }
      case "wait":
        return sleep(clamp(step.ms, 0, 20000, 0));
      default:
        return Promise.reject(agentError("step.invalid", 'Unknown step type "' + String(step.type) + '".'));
    }
  }

  // -- 观测：截图、日志、场景摘要 ---------------------------------------------

  /**
   * 在引擎画完一帧的回调里截一张。
   *
   * 只能在那里截：引擎没有开 preserveDrawingBuffer，出了这个回调画布读出来就是黑的。
   *
   * 只缩不放：源比目标小时放大只是插值，不会多出像素，反而让 JPEG 更大更糊。
   * 所以要更清楚的截图，得让画布本身更大——后台壳那边靠窗口尺寸与 DPR 解决。
   */
  function capture(canvas) {
    try {
      var scale = Math.min(1, agent.shotSide / Math.max(canvas.width, canvas.height));
      var off = document.createElement("canvas");
      off.width = Math.max(1, Math.round(canvas.width * scale));
      off.height = Math.max(1, Math.round(canvas.height * scale));
      var context = off.getContext("2d");
      // 缩小的时候用高质量重采样，默认的低质量插值会把细小的字和格子糊成一团。
      if (scale < 1) {
        context.imageSmoothingEnabled = true;
        context.imageSmoothingQuality = "high";
      }
      context.drawImage(canvas, 0, 0, off.width, off.height);
      var url = off.toDataURL("image/jpeg", 0.92);
      return url.indexOf("data:image/jpeg;base64,") === 0 ? { dataUrl: url, width: off.width, height: off.height } : null;
    } catch (error) {
      return null;
    }
  }

  var LOG_CAP = 300;

  /** 对象只报构造类名，不展开：展开一个节点或场景能把上报撑到几 MB。 */
  function logText(value) {
    if (value === null || value === undefined) return String(value);
    if (typeof value === "object") {
      return value.constructor !== undefined && typeof value.constructor.name === "string"
        ? "[object " + value.constructor.name + "]"
        : "[object]";
    }
    return typeof value === "string" ? value.slice(0, 300) : String(value);
  }

  function pushLog(level, args) {
    var text = "";
    for (var index = 0; index < args.length; index += 1) text += (index === 0 ? "" : " ") + logText(args[index]);
    agent.logs.push({ level: level, text: text.slice(0, 300) });
    if (agent.logs.length > LOG_CAP) {
      agent.logs.shift();
      agent.logsTruncated = true;
    }
  }

  /** 取走攒下的日志；之后的新日志留给下一次观测。 */
  function takeLogs() {
    var lines = [];
    var errors = [];
    agent.logs.forEach(function (entry) {
      (entry.level === "error" ? errors : lines).push(entry.text);
    });
    agent.logs = [];
    var truncated = agent.logsTruncated;
    agent.logsTruncated = false;
    if (lines.length > 60) { lines = lines.slice(-60); truncated = true; }
    if (errors.length > 30) { errors = errors.slice(-30); truncated = true; }
    return { lines: lines, errors: errors, truncated: truncated };
  }

  function classNameOf(cc, component) {
    if (cc.js !== undefined && cc.js !== null && typeof cc.js.getClassName === "function") {
      try {
        var name = cc.js.getClassName(component);
        if (typeof name === "string" && name !== "") return name;
      } catch (error) { /* 退回构造函数名 */ }
    }
    return component.constructor !== undefined && component.constructor !== null ? component.constructor.name : "?";
  }

  /** 对象上自己的、不带下划线的基础类型字段。只读数据属性，不触发 getter。 */
  function plainFields(value, limit) {
    var out = null;
    var seen = 0;
    try {
      Object.keys(value).every(function (key) {
        if (key.charCodeAt(0) === 95) return true;
        var descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (descriptor === undefined || descriptor.get !== undefined) return true;
        var field = descriptor.value;
        if (typeof field === "number" || typeof field === "boolean") {
          out = out || {};
          out[key] = field;
          seen += 1;
        } else if (typeof field === "string") {
          out = out || {};
          out[key] = field.slice(0, 80);
          seen += 1;
        } else if (Array.isArray(field)) {
          out = out || {};
          out[key + "Length"] = field.length;
          seen += 1;
        }
        return seen < limit;
      });
    } catch (error) {
      /* 读不了就少一个字段 */
    }
    return out;
  }

  var COMPONENT_FIELDS = {
    "cc.Label": ["string"],
    "cc.RichText": ["string"],
    "cc.EditBox": ["string"],
    "cc.ProgressBar": ["progress"],
    "cc.Button": ["interactable"],
    "cc.Animation": ["playing"],
    "cc.Slider": ["progress"]
  };

  /**
   * 一个组件值得带给 agent 的只读字段。
   *
   * 引擎自带组件只挑几个有名的（Label 的文字、进度条的进度……）；游戏自己的组件给一层基础
   * 字段，再给一层对象里的数值（player.x / player.y 这类），分数、生命值就在这里。
   */
  function fieldsOf(component, name) {
    if (COMPONENT_FIELDS.hasOwnProperty(name)) {
      var picked = null;
      COMPONENT_FIELDS[name].forEach(function (key) {
        var value = component[key];
        if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
          picked = picked || {};
          picked[key] = typeof value === "string" ? value.slice(0, 200) : value;
        }
      });
      return picked;
    }
    if (name.slice(0, 3) === "cc.") return null;
    var fields = plainFields(component, 8);
    if (fields === null) return null;
    try {
      Object.keys(component).forEach(function (key) {
        if (key.charCodeAt(0) === 95) return;
        var descriptor = Object.getOwnPropertyDescriptor(component, key);
        if (descriptor === undefined || descriptor.get !== undefined) return;
        var value = descriptor.value;
        if (value === null || typeof value !== "object" || Array.isArray(value)) return;
        var inner = plainFields(value, 4);
        var numeric = inner !== null && Object.keys(inner).some(function (field) { return typeof inner[field] === "number"; });
        if (numeric) fields[key] = inner;
      });
    } catch (error) {
      /* 同上 */
    }
    return fields;
  }

  var SCENE_MAX_ROWS = 40;
  var SCENE_MAX_DEPTH = 6;

  /**
   * 场景树里活动节点的摘要。
   *
   * rect 是带 UITransform 的节点在画布上的归一化包围盒 [x, y, w, h]（y 向下），
   * 中心点就是点它时该用的坐标。
   */
  function sceneSummary() {
    var engine = activeEngine();
    if (engine === null) return [];
    var cc = engine.cc;
    var box = uiBoxOf();
    var rows = [];
    var walk = function (node, path, depth) {
      if (rows.length >= SCENE_MAX_ROWS || node.activeInHierarchy === false) return;
      var row = { path: path + "/" + node.name };
      var components = [];
      var transform = null;
      (node.components || []).forEach(function (component) {
        var name = classNameOf(cc, component);
        components.push(name);
        if (name === "cc.UITransform") transform = component;
        var fields = fieldsOf(component, name);
        if (fields !== null) row[name] = fields;
      });
      row.components = components;
      if (transform !== null) {
        try {
          var rect = transform.getBoundingBoxToWorld();
          if (rect.width > 0 && rect.height > 0) {
            row.rect = [
              round((rect.x - box.x) / box.w),
              round(1 - (rect.y + rect.height - box.y) / box.h),
              round(rect.width / box.w),
              round(rect.height / box.h)
            ];
          }
        } catch (error) {
          /* 没有包围盒就不报 */
        }
      }
      // 场景根节点自己不占一行：它的名字已经在 shell.sceneName 里。
      if (depth > 0) rows.push(row);
      if (depth >= SCENE_MAX_DEPTH) return;
      (node.children || []).forEach(function (child) { walk(child, row.path, depth + 1); });
    };
    try {
      var scene = cc.director.getScene();
      if (scene !== null) walk(scene, "", 0);
    } catch (error) {
      /* 走不动就返回已经走到的 */
    }
    return rows;
  }

  /**
   * 当前画面来自哪一次构建。
   *
   * 只给版本戳本身：以前正则匹配不上时回退成整条 src，于是同一个字段一会儿是
   * "1796350433519"、一会儿是 "/__device/game/?v=..."，模型没法判断「换没换」。
   * 读不到就明确给 null。
   */
  function buildStamp() {
    var src = frameFor(active).getAttribute("src") || "";
    var match = /[?&]v=(\d+)/.exec(src);
    return match === null ? null : match[1];
  }

  /**
   * 壳的运行时数值：帧率、构建戳、画布与可见尺寸。
   *
   * 单列出来是因为它有两个消费者：观测结果里的 shell 字段，以及心跳上报——注册表里的
   * 壳也得带着这些值，否则 run 等壳拿到的壳永远是空壳（fps / 尺寸全 0），模型据此
   * 以为游戏没在渲染，转头就去绕开插件。
   */
  function runtimeOf() {
    var engine = activeEngine();
    var canvas = activeCanvas();
    var size = engine !== null && engine.cc.view !== undefined ? engine.cc.view.getVisibleSize() : null;
    return {
      fps: Math.round(agent.fps),
      buildStamp: buildStamp(),
      canvasWidth: canvas === null ? 0 : canvas.clientWidth,
      canvasHeight: canvas === null ? 0 : canvas.clientHeight,
      visibleWidth: size === null ? CONFIG.design.w : size.width,
      visibleHeight: size === null ? CONFIG.design.h : size.height,
      // 逐帧指标与状态条同源。null = 这一帧还没攒到（换帧后）或引擎没报，不是 0。
      // 帧不推进时（visible 为 false）这些值是最后一帧的，模型据此判断画面是否真的在动。
      metrics: metricsOf(engine)
    };
  }

  function observeGame(observe) {
    var engine = activeEngine();
    var out = {
      shell: Object.assign({ id: agent.id }, shellStatus(), runtimeOf())
    };
    if (observe.scene === true) out.scene = sceneSummary();
    if (observe.logs === true) out.logs = takeLogs();
    if (observe.screenshot === true) out.screenshot = agent.canCapture ? agent.shot : null;
    // 游戏自己给 agent 留的出口：返回什么由游戏决定（分数、关卡……）。
    if (engine !== null && typeof engine.win.__cocosAgentProbe === "function") {
      try {
        out.probe = engine.win.__cocosAgentProbe();
      } catch (error) {
        out.probe = { error: String(error && error.message ? error.message : error) };
      }
    }
    return out;
  }

  /** 执行一条指令的步骤，再观测。任何一步出错都停在那里，把已执行的数据带回去。 */
  function runAgentSteps(command) {
    var switched = false;
    // 先切方向：下面量画布、算坐标都以切换后的布局为准，切晚了截图与坐标都会对不上。
    // 同一个方向再设一次是空操作，不会让画面重排。
    if (command.orientation === "portrait" || command.orientation === "landscape") {
      if (command.orientation !== orientation) {
        applyOrientation(command.orientation);
        switched = true;
      }
    }
    // 铺满也是布局开关：不铺满时画面按设计比例留边，靠可见尺寸判方向的游戏永远走不到
    // 横屏分支（可见尺寸恒等于设计分辨率）。所以铺满必须在量坐标之前切好。
    if (typeof command.fill === "boolean") {
      if (applyFill(command.fill)) switched = true;
    }
    // 时间控制是状态不是动作：paused 给 true 之后每一步输入都在暂停态下执行，
    // 直到显式给 false。想「定格看一眼某个坐标现在是什么」时，这正是要的——
    // 输入完再恢复，画面不会在这期间跑掉。
    if (typeof command.paused === "boolean") paused = command.paused;
    if (typeof command.timeScale === "number" && isFinite(command.timeScale)) {
      timeScale = clamp(command.timeScale, TIME_SCALE_MIN, TIME_SCALE_MAX, 1);
    }
    applyTimeControl();
    // 切过布局就等两帧再量：改壳体比例会让 iframe 重新布局，引擎收到 resize 后要下一帧
    // 才按新尺寸重排。立刻量到的是旧布局，design 坐标会整体偏掉。
    return (switched ? afterLayout() : Promise.resolve()).then(function () { return runAgentStepsIn(command); });
  }

  /** 等布局稳定：两帧 rAF 之后再继续，引擎的 resize 处理才有机会跑完。 */
  function afterLayout() {
    return new Promise(function (done) {
      if (typeof window.requestAnimationFrame !== "function") { setTimeout(done, 32); return; }
      window.requestAnimationFrame(function () {
        window.requestAnimationFrame(function () { setTimeout(done, 16); });
      });
    });
  }

  /** {@link runAgentSteps} 的主体：方向已经切好、布局已经稳定。 */
  function runAgentStepsIn(command) {
    var canvas = activeCanvas();
    if (!shellStatus().visible) {
      return Promise.reject(agentError("shell.hidden", "The workbench preview is hidden, so the game is paused."));
    }
    if (canvas === null || canvas.clientWidth <= 0 || !shellStatus().gameReady) {
      return Promise.reject(agentError("shell.reloading", "The game is still loading in the workbench shell; wait and retry."));
    }
    var space = command.space === "design" ? "design" : "normalized";
    var uiBox = space === "design" ? uiBoxOf() : null;
    var steps = Array.isArray(command.steps) ? command.steps.slice(0, 64) : [];
    var observe = command.observe !== null && typeof command.observe === "object" ? command.observe : {};
    // 截图默认给到画布原尺寸（1440 以内）：以前默认 480，后台壳那点画布一缩就只剩
    // 一百多像素，字和格子都糊成一团。上限同时是解码与带宽的护栏。
    var shotSide = clamp(observe.maxSide, 160, 1440, 1440);
    agent.shotSide = shotSide;
    agent.shot = null;
    // 先挂上标记：settle 的这几百毫秒里引擎画过的那一帧就是截图。
    agent.wantShot = observe.screenshot === true && agent.canCapture;
    var applied = 0;
    var chain = Promise.resolve();
    steps.forEach(function (step) {
      chain = chain.then(function () {
        return applyAgentStep(step, canvas, space, uiBox).then(function () { applied += 1; });
      });
    });
    var settle = clamp(command.settleMs, 0, 5000, 120);
    // 截图要等引擎真的画过一帧：至少留 150ms。
    if (observe.screenshot === true && agent.canCapture && settle < 150) settle = 150;
    return chain.then(function () {
      return sleep(settle).then(function () {
        agent.wantShot = false;
        if (!shellStatus().visible) {
          throw agentError("shell.hidden", "The workbench preview was hidden while the agent was playing.");
        }
        return Object.assign({ applied: applied }, observeGame(observe));
      });
    });
  }

  // -- 指令入口与游戏帧上的挂钩 -------------------------------------------------

  function onAgentCommand(command) {
    if (command === null || typeof command !== "object") return;
    if (command.control === "start") { setAgentActive(true); return; }
    if (command.control === "stop") { setAgentActive(false); return; }
    if (!agent.embedded) return;
    if (agent.busy) {
      report({ type: "result", seq: command.seq, ok: false, code: "agent.busy", message: "Another agent command is still running." });
      return;
    }
    setAgentActive(true);
    agent.busy = true;
    runAgentSteps(command).then(function (result) {
      agent.busy = false;
      report(Object.assign({ type: "result", seq: command.seq, ok: true }, result));
    }, function (error) {
      agent.busy = false;
      report({
        type: "result",
        seq: command.seq,
        ok: false,
        code: error && error.code ? error.code : "agent.failed",
        message: error && error.message ? error.message : String(error)
      });
    });
  }

  /**
   * 把刚加载好的游戏帧接进 agent 桥：真人输入的拦截、日志、错误、帧回调。
   *
   * 每个游戏帧各挂一套，帧被换掉时随它的 window 一起消失。
   */
  function attachAgentHooks(win, canvas) {
    agent.canCapture = false;
    ["mousedown", "mouseup", "mousemove", "click", "dblclick", "contextmenu", "wheel", "keydown", "keyup"]
      .forEach(function (type) { win.addEventListener(type, blockHumanMouse, true); });

    if (win.console !== undefined && win.console !== null) {
      ["log", "warn", "error"].forEach(function (level) {
        var native = win.console[level];
        if (typeof native !== "function") return;
        win.console[level] = function () {
          pushLog(level, arguments);
          return native.apply(win.console, arguments);
        };
      });
    }
    win.addEventListener("error", function (event) {
      pushLog("error", [String(event.message || "Error") + (event.filename ? " (" + event.filename + ":" + event.lineno + ")" : "")]);
    });
    win.addEventListener("unhandledrejection", function (event) {
      pushLog("error", ["Unhandled promise rejection: " + logText(event.reason)]);
    });

    hookEngine(win, canvas, 0);
  }

  /**
   * 引擎相关的那一半挂钩：包住 cc.log，挂上帧回调。
   *
   * 帧的 load 事件早于引擎模块执行，这时 win.cc 多半还没有：没等到就过 100ms 再看，
   * 最多等 20 秒。挂上了就不再试，所以不会重复挂；帧被换掉了就不再等它。
   */
  function hookEngine(win, canvas, tries) {
    var cc = win.cc;
    if (cc === undefined || cc === null || cc.director === undefined || typeof cc.director.on !== "function") {
      try {
        if (frameFor(active).contentWindow !== win) return;
      } catch (error) {
        return;
      }
      if (tries < 200) setTimeout(function () { hookEngine(win, canvas, tries + 1); }, 100);
      return;
    }
    // 两件事都只做这一次：重来一遍会把 cc.log 包两层，同一条日志记两遍。
    // 游戏脚本里的 cc.log 不经过 console.log（它启动时就绑好了），得单独包一层。
    ["log", "warn", "error"].forEach(function (level) {
      var native = cc[level];
      if (typeof native !== "function") return;
      try {
        cc[level] = function () {
          pushLog(level, arguments);
          return native.apply(cc, arguments);
        };
      } catch (error) {
        /* 只读就不管 */
      }
    });
    // 阶段耗时：与内置统计同一套口径（frame = before_update → after_draw，
    // logic = before_update → after_update，render = before_draw → after_render，
    // present = after_render → after_draw）。常量名照抄 Director，缺失时用字面量。
    var stageName = function (constant, fallback) {
      if (cc.Director !== undefined && cc.Director !== null && typeof cc.Director[constant] === "string") {
        return cc.Director[constant];
      }
      return fallback;
    };
    try {
      cc.director.on(stageName("EVENT_BEFORE_UPDATE", "director_before_update"), function () {
        var now = performance.now();
        perf.frameAt = now;
        perf.logicAt = now;
      });
      cc.director.on(stageName("EVENT_AFTER_UPDATE", "director_after_update"), function () {
        if (perf.logicAt > 0) perf.logicMs = performance.now() - perf.logicAt;
      });
      cc.director.on(stageName("EVENT_BEFORE_PHYSICS", "director_before_physics"), function () {
        perf.physicsAt = performance.now();
      });
      cc.director.on(stageName("EVENT_AFTER_PHYSICS", "director_after_physics"), function () {
        if (perf.physicsAt > 0) perf.physicsMs = performance.now() - perf.physicsAt;
      });
      cc.director.on(stageName("EVENT_BEFORE_DRAW", "director_before_draw"), function () {
        perf.renderAt = performance.now();
      });
      cc.director.on(stageName("EVENT_AFTER_RENDER", "director_after_render"), function () {
        var now = performance.now();
        if (perf.renderAt > 0) perf.renderMs = now - perf.renderAt;
        perf.presentAt = now;
      });
    } catch (error) {
      /* 阶段事件缺失：对应项保持 — */
    }
    // 实测这个值是 "director_after_draw"；cc.Director 上读不到时直接用字面量。
    var afterDraw = cc.Director !== undefined && cc.Director !== null ? cc.Director.EVENT_AFTER_DRAW : "director_after_draw";
    try {
      cc.director.on(afterDraw, function () {
        var drawnAt = performance.now();
        if (perf.frameAt > 0) perf.frameMs = drawnAt - perf.frameAt;
        if (perf.presentAt > 0) perf.presentMs = drawnAt - perf.presentAt;
        agent.frames += 1;
        var now = Date.now();
        if (now - agent.fpsAt >= 1000) {
          agent.fps = agent.frames * 1000 / (now - agent.fpsAt);
          agent.frames = 0;
          agent.fpsAt = now;
        }
        if (agent.wantShot) {
          agent.wantShot = false;
          agent.shot = capture(canvas);
        }
      });
      agent.canCapture = true;
    } catch (error) {
      agent.canCapture = false;
    }
  }

  /** 游戏帧加载后等引擎把场景立起来，再向 Host 报一声就绪；cocos_game run 等的就是它。 */
  /**
   * 把 web-desktop 产物自带的展示页外壳剥掉，让画面铺满整个屏幕。
   *
   * web-desktop 的模板（cocos-cli 的 static/build-templates/web-desktop/index.ejs）会写死
   * 一个标题、一个页脚，并把 GameDiv 与 canvas 固定成构建时的 previewWidth x previewHeight
   * （本机实测 1280x960），同时 cc_exact_fit_screen="false"。这意味着：
   *   1. 页面文档比视口大，出现滚动条，画面只露左上角；
   *   2. 引擎走 SubFrame 分支，只按 GameDiv 的 clientWidth/clientHeight 算可见尺寸，
   *      不会跟随窗口。
   *
   * 所以不能只注入 CSS——screenAdapter 只在 GameDiv 的 style 真的变了才发 window-resize，
   * 而 window-resize 才是引擎重设 canvas 位图与可见尺寸的入口。这里两件事都做：
   * 注入样式隐藏页眉页脚，并把 GameDiv 的 style 直接改成视口尺寸。
   *
   * 幂等：尺寸没变就什么都不做，避免每次 resize 都让游戏重排。
   */
  function fitDesktopFrame(frame) {
    var win = null;
    var doc = null;
    try {
      win = frame.contentWindow;
      doc = frame.contentDocument;
    } catch (error) {
      return;
    }
    if (win === null || doc === null) return;
    var gameDiv = doc.getElementById("GameDiv");
    if (gameDiv === null) return;
    if (doc.getElementById("cw-desktop-fit") === null) {
      var style = doc.createElement("style");
      style.id = "cw-desktop-fit";
      // overflow 必须一起收掉：只隐藏页眉页脚，body 仍按文档高撑开，滚动条还在。
      style.textContent = ".header,.footer{display:none!important}" +
        "html,body{margin:0!important;padding:0!important;overflow:hidden!important;" +
        "width:100%!important;height:100%!important;display:block!important}";
      doc.head.appendChild(style);
    }
    var width = win.innerWidth;
    var height = win.innerHeight;
    if (width <= 0 || height <= 0) return;
    // 直接比 style 里的字符串：clientWidth 会被当前 style 反过来影响，比它没有意义。
    var want = width + "px";
    var wantHeight = height + "px";
    if (gameDiv.style.width === want && gameDiv.style.height === wantHeight) return;
    gameDiv.style.width = want;
    gameDiv.style.height = wantHeight;
    // screenAdapter 的 _updateContainer 靠 style 变化发 window-resize，view 收到才重设
    // 设计分辨率与 canvas 位图。少了这一发，画面会被拉伸变形（位图仍是旧尺寸）。
    win.dispatchEvent(new win.Event("resize"));
  }

  function waitScene() {
    var tries = 0;
    var poll = function () {
      if (sceneNameOf() !== null) {
        // 游戏刚起来时引擎还没按容器适配过，铺满模式要在这里补一次，
        // 否则第一帧仍是按原设计比例画的。
        if (fillMode) fitStage();
        report({ type: "ready" });
        return;
      }
      tries += 1;
      if (tries < 160) setTimeout(poll, 250);
    };
    poll();
  }

  agentStop.addEventListener("click", function () {
    setAgentActive(false);
    report({ type: "abort" });
  });

  // 渲染心跳：被切到后台或被藏起来时 rAF 会停，这是「页面不可见」的判据。
  (function beat() {
    agent.lastFrameAt = Date.now();
    window.requestAnimationFrame(beat);
  })();

  // ---------------------------------------------------------------- events

  function onEvent(payload) {
    if (payload === null || typeof payload !== "object") return;
    var type = payload.type;
    if (type === "building") {
      setStatus("building", "");
      startTicker("__BUILDING__");
      return;
    }
    if (type === "rebuilt") {
      stopTicker();
      setStatus("ready", "__READY__");
      swapTo(bust());
      return;
    }
    if (type === "failed") {
      stopTicker();
      // Deliberately no swap: the last good build stays on screen so the user can
      // see what the broken code replaced.
      setStatus("failed", "__FAILED__" + (payload.errorLine ? ": " + payload.errorLine : ""));
      return;
    }
    if (type === "activity") {
      setRunning(payload.running === true);
      return;
    }
  }

  /*
   * 工作区有没有会话在跑 → 描边转不转。
   *
   * 只在真的翻转时动 DOM：一个工作区开着几个会话，agent/status 就会来几次，
   * 每次都重设 attribute 会让浏览器反复重启动画，看起来反而像卡顿。
   */
  var running = false;
  function setRunning(next) {
    if (next === running) return;
    running = next;
    document.body.setAttribute("data-running", next ? "true" : "false");
  }

  function connect() {
    // 带上 sid 与 shellId 连流：服务器靠这两个把指令和锁定态发给对的会话、对的壳。
    // 一个会话可能同时有两个壳在线（面板 iframe 与后台壳），只带 sid 会让两边都收到。
    var query = [];
    if (agent.owner !== "") query.push("sid=" + encodeURIComponent(agent.owner));
    query.push("shellId=" + encodeURIComponent(agent.id));
    var events = CONFIG.events + (CONFIG.events.indexOf("?") === -1 ? "?" : "&") + query.join("&");
    var source = null;
    try {
      source = new EventSource(events);
    } catch (error) {
      source = null;
    }
    if (source === null) {
      setStatus("ready", "__READY__");
      return;
    }
    // 连上就自报家门：Host 据此知道工作台壳在不在、可不可见。
    source.onopen = function () {
      report({ type: "hello" });
    };
    // 流断了 Host 就到不了这里：先解锁。重连成功后 Host 会把进行中的会话补发回来。
    source.onerror = function () {
      setAgentActive(false);
    };
    // Both shapes are handled: a named event (event: rebuilt) and a single
    // message carrying {"type":"rebuilt"}. The server side is free to use
    // either without this page needing to change.
    source.onmessage = function (message) {
      try {
        onEvent(JSON.parse(message.data));
      } catch (error) {
        /* not JSON; ignore */
      }
    };
    ["building", "rebuilt", "failed", "agent", "ping", "activity"].forEach(function (name) {
      source.addEventListener(name, function (message) {
        if (name === "ping") {
          // 顺手的续命，Host 靠它知道这个壳还活着。
          report({ type: "ping" });
          return;
        }
        if (message.data) {
          try {
            var payload = JSON.parse(message.data);
            if (name === "agent") {
              onAgentCommand(payload !== null && typeof payload === "object" ? payload.command : null);
              return;
            }
            onEvent(payload);
            return;
          } catch (error) {
            /* fall through to the bare name */
          }
        }
        if (name !== "agent") onEvent({ type: name });
      });
    });
  }

  // ---------------------------------------------------------------- buttons

  refreshBtn.addEventListener("click", function () {
    if (guard()) return;
    if (active === "a" || active === "b") swapTo(bust());
  });

  // ---------------------------------------------------------------- phone link

  /*
   * The QR viewbox is derived from the path data, not hard-coded. qrPath() emits
   * one 1x1 square per dark module with its coordinates already shifted by 4, so
   * the highest coordinate seen is (size - 1) + 4; adding one more for the
   * trailing edge of that module and four for the quiet zone gives size + 9 - 1.
   * A fixed viewBox would clip the code as soon as the URL grew a few characters,
   * which it does whenever the port or the token changes length.
   */
  function qrViewBox(pathData) {
    var max = -1;
    var pattern = /M(-?[0-9]+)[ ](-?[0-9]+)/g;
    var match;
    while ((match = pattern.exec(pathData)) !== null) {
      var x = Number(match[1]);
      var y = Number(match[2]);
      if (x > max) max = x;
      if (y > max) max = y;
    }
    if (max < 0) return "0 0 1 1";
    var side = max + 5;
    return "0 0 " + side + " " + side;
  }

  function renderQr(pathData) {
    // Built with createElementNS so the <path> really is an SVG element in the
    // SVG namespace. Assigning innerHTML with an svg string produces markup that
    // renders in most browsers but is not reliably an element tree, and the
    // assertion for this feature asks for the element, not for the string.
    while (lanQr.firstChild !== null) lanQr.removeChild(lanQr.firstChild);
    var ns = "http://www.w3.org/2000/svg";
    var svg = document.createElementNS(ns, "svg");
    svg.setAttribute("viewBox", qrViewBox(pathData));
    svg.setAttribute("shape-rendering", "crispEdges");
    svg.setAttribute("aria-hidden", "true");
    var path = document.createElementNS(ns, "path");
    path.setAttribute("d", pathData);
    path.setAttribute("fill", "#101318");
    svg.appendChild(path);
    lanQr.appendChild(svg);
  }

  function showLan(state, title, message) {
    lanPanel.setAttribute("data-state", state);
    // 面板一露头，指标列就得从「向上浮」切回「留在状态条里」，否则它盖住二维码。
    statusEl.setAttribute("data-lan", state === "open" || state === "failed" ? "true" : "false");
    lanTitle.textContent = title;
    lanLink.textContent = "";
    lanLink.removeAttribute("href");
    lanMessage.textContent = message === undefined ? "" : message;
  }

  function clearLan() {
    lanPanel.removeAttribute("data-state");
    statusEl.setAttribute("data-lan", "false");
    lanTitle.textContent = "";
    lanLink.textContent = "";
    lanLink.removeAttribute("href");
    lanMessage.textContent = "";
    while (lanQr.firstChild !== null) lanQr.removeChild(lanQr.firstChild);
    deviceBtn.removeAttribute("data-pending");
    deviceBtn.setAttribute("aria-pressed", "false");
  }

  function readJson(response) {
    return response.text().then(function (body) {
      try {
        return JSON.parse(body);
      } catch (error) {
        return { ok: false, message: "The preview server answered with something that is not JSON (HTTP " + response.status + ")." };
      }
    });
  }

  function openLan() {
    deviceBtn.setAttribute("data-pending", "true");
    showLan("pending", "__LAN_OPENING__", "");
    fetch(CONFIG.lan, { method: "POST", headers: { "accept": "application/json" } })
      .then(function (response) {
        return readJson(response).then(function (body) { return { status: response.status, body: body }; });
      })
      .then(function (result) {
        var body = result.body;
        if (body !== null && body.ok === true && typeof body.url === "string") {
          renderQr(typeof body.qr === "string" ? body.qr : "");
          deviceBtn.removeAttribute("data-pending");
          deviceBtn.setAttribute("aria-pressed", "true");
          lanPanel.setAttribute("data-state", "open");
          // 成功这条路径不走 showLan()，所以指标让位这一位要在这里自己置上。
          statusEl.setAttribute("data-lan", "true");
          lanTitle.textContent = "__LAN_OPEN__";
          lanLink.textContent = body.url;
          lanLink.setAttribute("href", body.url);
          return;
        }
        // A 409 with code lan.unavailable is a state the user can fix (wrong
        // network), so its own message is the useful thing to show - not a
        // generic failure line that hides the reason.
        var message = body !== null && typeof body.message === "string" && body.message !== ""
          ? body.message
          : "HTTP " + result.status;
        deviceBtn.removeAttribute("data-pending");
        showLan("failed", "__LAN_FAILED__", message);
      })
      .catch(function (error) {
        deviceBtn.removeAttribute("data-pending");
        showLan("failed", "__LAN_FAILED__", String(error && error.message ? error.message : error));
      });
  }

  function closeLan() {
    showLan("pending", "__LAN_OPENING__", "");
    fetch(CONFIG.lanStop, { method: "POST", headers: { "accept": "application/json" } })
      .then(function (response) { return readJson(response); })
      .then(function () { clearLan(); })
      .catch(function () { clearLan(); });
  }

  deviceBtn.addEventListener("click", function () {
    if (guard()) return;
    if (lanPanel.getAttribute("data-state") === "open" || lanPanel.getAttribute("data-state") === "failed") closeLan();
    else openLan();
  });

  lanClose.addEventListener("click", function () {
    if (guard()) return;
    closeLan();
  });

  // ---------------------------------------------------------------- theme

  /**
   * 主题。工作台（父窗口）把当前 colorScheme 和白名单语义 token 推过来；壳只写 CSS 变量，
   * 不碰 frame、不重载页面——重载会把正在跑的游戏和 agent 试玩一起重置。只认父窗口发来的
   * 消息：单独打开的页面没有父窗口，保留 :root 里的深色默认值。
   */
  var THEME_TYPE = "dsh-cocos-workbench:theme";
  var THEME_VARS = {
    labelPrimary: "--cw-label-primary",
    labelSecondary: "--cw-label-secondary",
    labelTertiary: "--cw-label-tertiary",
    bgBase: "--cw-bg-base",
    bgLayer2: "--cw-bg-layer-2",
    borderL1: "--cw-border-l1",
    borderL2: "--cw-border-l2",
    brandPrimary: "--cw-brand-primary",
    interactiveBgHover: "--cw-interactive-bg-hover",
    stateSuccess: "--cw-state-success",
    stateWarn: "--cw-state-warn",
    stateError: "--cw-state-error",
    fontFamily: "--cw-font-family"
  };

  function applyTheme(data) {
    var tokens = data.tokens;
    if (tokens === null || typeof tokens !== "object") return;
    var root = document.documentElement;
    for (var key in THEME_VARS) {
      if (!Object.prototype.hasOwnProperty.call(THEME_VARS, key)) continue;
      var value = tokens[key];
      if (typeof value === "string" && value !== "") root.style.setProperty(THEME_VARS[key], value);
    }
    if (typeof data.colorScheme === "string" && data.colorScheme !== "") root.style.colorScheme = data.colorScheme;
  }

  window.addEventListener("message", function (event) {
    if (event.source !== window.parent) return;
    var data = event.data;
    if (data === null || typeof data !== "object" || data.type !== THEME_TYPE) return;
    applyTheme(data);
  });

  // ---------------------------------------------------------------- boot

  // 初始方向：工作台可以用地址参数指定（面板「游戏」页的「方向」下拉框选了竖屏时带上
  // ?orientation=portrait），壳就按竖屏起来；不带参数或值不认识时是默认的横屏。
  // 桌面壳没有方向可言，直接把屏幕定成 16:9，两个方向按钮由 CSS 隐藏。
  if (CONFIG.chrome === "desktop") {
    applyDesktopChrome();
  } else {
    var wantedOrientation = new URLSearchParams(window.location.search).get("orientation");
    applyOrientation(wantedOrientation === "portrait" ? "portrait" : "landscape");
  }
  requestAnimationFrame(fitStage);
  window.addEventListener("resize", fitStage);
  if (typeof ResizeObserver !== "undefined") {
    new ResizeObserver(fitStage).observe(screen);
  }
  // 桌面壳没有旋转按钮，但面板宽度会变（拖拽分栏、窗口缩放）。stage 换了尺寸后
  // iframe 自己的视口也变了，页内那个写死的 GameDiv 得跟着改，否则画面又只露一角。
  if (CONFIG.chrome === "desktop" && typeof ResizeObserver !== "undefined") {
    new ResizeObserver(function () {
      fitDesktopFrame(frames[active]);
    }).observe(stage);
  }
  setStatus("ready", "__READY__");
  // 500ms 一次：与内置统计的 500ms 平均窗口同量级，也顺便兜住"游戏自己又打开统计"
  // 和换帧后新引擎的情况。
  refreshMetrics();
  setInterval(refreshMetrics, 500);
  loadFirst(bust());
  connect();

  window.addEventListener("pagehide", function () {
    stopTicker();
    // 走的时候说一声：Host 马上就知道工作台壳不在了，在途的 agent 请求不用等到超时。
    // 这条必须用 keepalive：页面已经在销毁途中，普通 fetch 会被直接掐掉。
    report({ type: "bye" }, true);
  });

  // 可见性一变就报一声：被切走的时刻 Host 就知道，而不是等下一次 ping。
  document.addEventListener("visibilitychange", function () {
    report({ type: "ping" });
  });
})();
`.trim()

/**
 * Render the phone-shell page.
 *
 * The returned document is self-contained: no external stylesheet, no module
 * loader, no imports. It is meant to be served as `text/html` at the preview
 * server's `/__device/` path, with {@link DevicePageOptions.gameBasePath} pointing
 * at wherever the build output is mounted.
 *
 * @param options Frame geometry, mount points and language.
 * @returns A complete HTML document.
 */
export function renderDevicePage(options: DevicePageOptions): string {
  const width = Number.isFinite(options.designWidth) && options.designWidth > 0
    ? Math.round(options.designWidth)
    : 960
  const height = Number.isFinite(options.designHeight) && options.designHeight > 0
    ? Math.round(options.designHeight)
    : 640
  const gameBase = options.gameBasePath ?? DEFAULT_GAME_BASE_PATH
  const events = options.eventsPath ?? DEFAULT_EVENTS_PATH
  const lan = options.lanPath ?? DEFAULT_LAN_PATH
  const lanStop = options.lanStopPath ?? DEFAULT_LAN_STOP_PATH
  const agentPath = options.agentPath ?? DEFAULT_AGENT_PATH
  const locale = options.locale === 'en' ? 'en' : 'zh'
  const chrome = options.chrome === 'desktop' ? 'desktop' : 'phone'
  const text = TEXT[locale]

  const script = SCRIPT
    .replace('__GAME_BASE__', JSON.stringify(gameBase))
    .replace('__EVENTS__', JSON.stringify(events))
    .replace('__LAN__', JSON.stringify(lan))
    .replace('__LAN_STOP__', JSON.stringify(lanStop))
    .replace('__AGENT_PATH__', JSON.stringify(agentPath))
    .replace('__FADE_MS__', String(FADE_MS))
    .replace('__DESIGN_W__', String(width))
    .replace('__DESIGN_H__', String(height))
    .replace('__PHONE_RATIO_PORTRAIT__', PHONE_FRAME_RATIO.portrait.toFixed(4))
    .replace('__PHONE_RATIO_LANDSCAPE__', PHONE_FRAME_RATIO.landscape.toFixed(4))
    .replace('__CHROME__', JSON.stringify(chrome))
    .replace('__DESKTOP_RATIO__', DESKTOP_FRAME_RATIO.toFixed(4))
    .replace(/"__BUILDING__"/g, JSON.stringify(text.building))
    .replace(/"__READY__"/g, JSON.stringify(text.ready))
    .replace(/"__FAILED__"/g, JSON.stringify(text.failed))
    .replace(/"__LAN_OPENING__"/g, JSON.stringify(text.lanOpening))
    .replace(/"__LAN_OPEN__"/g, JSON.stringify(text.lanOpen))
    .replace(/"__LAN_FAILED__"/g, JSON.stringify(text.lanFailed))

  return `<!DOCTYPE html>
<html lang="${locale === 'en' ? 'en' : 'zh-CN'}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no,viewport-fit=cover">
<title>${attr(text.title)}</title>
<style>
${STYLE}
</style>
</head>
<body data-running="false">
<div class="cw-toolbar">
  <button type="button" class="cw-btn" id="cw-landscape" aria-pressed="true">${attr(text.landscape)}</button>
  <button type="button" class="cw-btn" id="cw-portrait" aria-pressed="false">${attr(text.portrait)}</button>
  <button type="button" class="cw-btn" id="cw-fill" aria-pressed="false" title="${attr(text.fillHint)}">${attr(text.fill)}</button>
  <span class="cw-spacer"></span>
  <button type="button" class="cw-btn" id="cw-refresh">${attr(text.refresh)}</button>
  <button type="button" class="cw-btn" id="cw-device">${attr(text.device)}</button>
</div>
<div class="cw-shell" id="cw-shell">
  <div class="cw-phone">
    <div class="cw-screen" id="cw-screen" data-orientation="landscape" data-fill="false" style="--cw-ratio:${PHONE_FRAME_RATIO.landscape.toFixed(4)}; --cw-game-ratio:${(width / height).toFixed(4)}">
      <div class="cw-stage" id="cw-stage">
        <iframe class="cw-frame" data-slot="a" title="game" allow="autoplay; fullscreen"></iframe>
        <iframe class="cw-frame" data-slot="b" title="game" allow="autoplay; fullscreen"></iframe>
        <!-- agent 光标层：盖在活动帧上面，自己不接收指针事件。 -->
        <div class="cw-agent-layer" id="cw-agent" data-on="false" aria-hidden="true">
          <svg class="cw-agent-trail"><polyline id="cw-agent-trail" points=""></polyline></svg>
          <div class="cw-agent-cursor" id="cw-agent-cursor" data-down="false">
            <svg class="cw-agent-arrow" viewBox="0 0 20 24" width="20" height="24" focusable="false">
              <path d="M2 1.5 L17.5 13 L10.5 14.2 L14.2 22 L11 23.4 L7.4 15.4 L2 20 Z" fill="#fbbf24" stroke="#ffffff" stroke-width="1.5" stroke-linejoin="round"></path>
            </svg>
            <span class="cw-agent-tag">Agent</span>
          </div>
          <div class="cw-agent-ripple" id="cw-agent-ripple"></div>
        </div>
      </div>
      <div class="cw-camera" aria-hidden="true"><span class="cw-camera-lens"></span></div>
    </div>
  </div>
  <!-- 试玩提示：紧贴手机壳正下方、水平居中，是试玩期间唯一的文字提示。 -->
  <div class="cw-agent-chip" id="cw-agent-chip" data-on="false">
    <span>${attr(text.agentChip)}</span>
    <button type="button" class="cw-btn" id="cw-agent-stop">${attr(text.agentStop)}</button>
  </div>
</div>
<div class="cw-lan" id="cw-lan">
  <div class="cw-lan-title" id="cw-lan-title"></div>
  <div class="cw-lan-body">
    <div class="cw-qr" id="cw-qr"></div>
    <a class="cw-lan-link" id="cw-lan-link" href="#" target="_blank" rel="noreferrer"></a>
  </div>
  <div class="cw-lan-message" id="cw-lan-message"></div>
  <button type="button" class="cw-btn" id="cw-lan-close">${attr(text.lanClose)}</button>
</div>
<div class="cw-status" id="cw-status" data-state="ready" data-lan="false">
  <span class="cw-dot" id="cw-dot" data-state="ready"></span>
  <span id="cw-status-text">${attr(text.ready)}</span>
  <span class="cw-metrics" id="cw-metrics">—</span>
</div>
<script>
${script}
</script>
</body>
</html>
`
}
