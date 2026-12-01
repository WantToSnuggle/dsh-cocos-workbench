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
    ready: '就绪',
    building: '构建中',
    failed: '构建失败',
    noBuild: '还没有构建产物',
    waiting: '等待构建事件',
    lanOpening: '正在开真机链路…',
    lanOpen: '手机扫码打开（同一 Wi-Fi）',
    lanClose: '关闭真机链路',
    lanFailed: '真机链路开不起来',
  },
  en: {
    title: 'Phone shell preview',
    landscape: 'Landscape',
    portrait: 'Portrait',
    refresh: 'Refresh',
    device: 'Device',
    ready: 'Ready',
    building: 'Building',
    failed: 'Build failed',
    noBuild: 'No build yet',
    waiting: 'Waiting for build events',
    lanOpening: 'Opening the phone link…',
    lanOpen: 'Scan on a phone on the same Wi-Fi',
    lanClose: 'Close the phone link',
    lanFailed: 'Could not open the phone link',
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
 * Colours are either `currentColor`, `inherit`, or a translucent grey, so the page
 * follows the browser's own light/dark setting instead of pinning one theme. The
 * screen uses `aspect-ratio` rather than a computed pixel height so the real-device
 * ratio survives any container width, while `.cw-stage` carries the game's own
 * design ratio and is fitted centrally inside the screen (letterbox).
 */
const STYLE = `
*, *::before, *::after { box-sizing: border-box; }
html, body { margin: 0; padding: 0; height: 100%; }
body {
  background: #101318;
  color: #e8eef7;
  font: 13px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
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
  border: 1px solid rgba(128, 128, 128, 0.45);
  background: rgba(128, 128, 128, 0.15);
  color: inherit;
  border-radius: 8px;
  padding: 6px 12px;
  font: inherit;
  cursor: pointer;
}
.cw-btn:hover { background: rgba(128, 128, 128, 0.28); }
.cw-btn[aria-pressed="true"] {
  background: rgba(86, 196, 255, 0.22);
  border-color: rgba(86, 196, 255, 0.6);
}
.cw-shell {
  flex: 1 1 auto;
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 0;
  width: 100%;
}
.cw-phone {
  position: relative;
  border-radius: 44px;
  padding: 5px;
  /* 窄银边金属边框：外圈亮银、内圈暗，模拟参考图的机身边框。 */
  background: linear-gradient(160deg, #e8ecf2 0%, #b9c2cf 18%, #6f7a8a 48%, #aab4c2 76%, #e4e9f0 100%);
  box-shadow:
    0 18px 48px rgba(0, 0, 0, 0.55),
    inset 0 0 0 1px rgba(255, 255, 255, 0.35),
    inset 0 0 2px 1px rgba(0, 0, 0, 0.25);
  max-width: 100%;
  max-height: 100%;
}
.cw-screen {
  position: relative;
  overflow: hidden;
  /* 与外壳同心：44 - padding 5 = 39。 */
  border-radius: 39px;
  background: #000;
  /* 真机比例由 --cw-ratio 决定；宽度受高度约束，避免右侧栏/移动端窄视口塌陷。 */
  width: min(78vw, calc((100vh - 170px) * var(--cw-ratio, 2.1667)));
  width: min(78vw, calc((100dvh - 170px) * var(--cw-ratio, 2.1667)));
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
  border: 1px solid rgba(128, 128, 128, 0.35);
  border-radius: 12px;
  background: rgba(128, 128, 128, 0.08);
}
.cw-lan[data-state="open"] { display: flex; }
.cw-lan[data-state="failed"] { display: flex; border-color: rgba(248, 113, 113, 0.5); }
.cw-lan-title { font-size: 12px; color: rgba(232, 238, 247, 0.75); }
.cw-lan[data-state="failed"] .cw-lan-title { color: #fca5a5; }
.cw-lan-body { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; justify-content: center; }
/* A QR code must stay square and must keep a light quiet zone to scan at all. */
.cw-qr { width: 168px; height: 168px; background: #fff; border-radius: 6px; flex: 0 0 auto; }
.cw-qr svg { display: block; width: 100%; height: 100%; }
.cw-lan-link {
  font-size: 12px;
  color: #8ed0ff;
  word-break: break-all;
  max-width: 300px;
  text-align: center;
}
.cw-lan-message {
  font-size: 12px;
  color: rgba(232, 238, 247, 0.75);
  max-width: 480px;
  text-align: center;
  word-break: break-word;
}
.cw-status {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  color: rgba(232, 238, 247, 0.75);
  min-height: 20px;
}
.cw-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: rgba(128, 128, 128, 0.7);
}
.cw-dot[data-state="ready"] { background: #4ade80; }
.cw-dot[data-state="building"] { background: #fbbf24; }
.cw-dot[data-state="failed"] { background: #f87171; }
.cw-status[data-state="failed"] { color: #fca5a5; }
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
    fadeMs: __FADE_MS__,
    design: { w: __DESIGN_W__, h: __DESIGN_H__ },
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
  var dot = document.getElementById("cw-dot");
  var landscapeBtn = document.getElementById("cw-landscape");
  var portraitBtn = document.getElementById("cw-portrait");
  var refreshBtn = document.getElementById("cw-refresh");
  var deviceBtn = document.getElementById("cw-device");
  var lanPanel = document.getElementById("cw-lan");
  var lanTitle = document.getElementById("cw-lan-title");
  var lanQr = document.getElementById("cw-qr");
  var lanLink = document.getElementById("cw-lan-link");
  var lanMessage = document.getElementById("cw-lan-message");
  var lanClose = document.getElementById("cw-lan-close");

  var active = "a";
  var orientation = "landscape";
  var buildStartedAt = 0;
  var ticker = null;

  // ---------------------------------------------------------------- orientation / letterbox

  /** Fit the game stage inside the real-device screen without stretching. */
  function fitStage() {
    if (stage === null) return;
    var sw = screen.clientWidth;
    var sh = screen.clientHeight;
    if (sw <= 0 || sh <= 0) return;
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

  function applyOrientation(next) {
    orientation = next;
    // 壳体比例取真机常量；设计分辨率只用于游戏画面，二者彻底解耦。
    screen.setAttribute("data-orientation", next);
    screen.style.setProperty("--cw-ratio", String(CONFIG.frame[next]));
    landscapeBtn.setAttribute("aria-pressed", next === "landscape" ? "true" : "false");
    portraitBtn.setAttribute("aria-pressed", next === "portrait" ? "true" : "false");
    fitStage();
  }

  landscapeBtn.addEventListener("click", function () { applyOrientation("landscape"); });
  portraitBtn.addEventListener("click", function () { applyOrientation("portrait"); });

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
    canvas.dispatchEvent(new win.KeyboardEvent(type, {
      code: code,
      key: key,
      bubbles: true,
      cancelable: true,
      repeat: repeat === true,
      composed: true,
      view: win
    }));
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
    // 旧帧卸载时不会再送来那根手指的 touchend / touchcancel。不在这里清掉的话
    // finger.id 会一直停在它身上，新帧里所有触摸都不再被认领，触摸转鼠标直到刷新页面都失效。
    finger.id = null;
    // 重建换上来的新游戏没见过"按住的键"对应的那次按下，补一次。
    stick.down = false;
    updateStick();
  }

  window.addEventListener("keydown", function (event) {
    // 工具栏按钮拿到焦点后，空格会变成它自己的点击；这个键游戏要用。
    if (event.code === "Space" && event.target !== null && event.target.tagName === "BUTTON") event.preventDefault();
    forwardKey(event);
    trackStickKey(event);
  });
  window.addEventListener("keyup", function (event) {
    forwardKey(event);
    trackStickKey(event);
  });
  window.addEventListener("blur", releaseStick);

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
  }

  function connect() {
    var source = null;
    try {
      source = new EventSource(CONFIG.events);
    } catch (error) {
      source = null;
    }
    if (source === null) {
      setStatus("ready", "__READY__");
      return;
    }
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
    ["building", "rebuilt", "failed", "ping"].forEach(function (name) {
      source.addEventListener(name, function (message) {
        if (name === "ping") return;
        if (message.data) {
          try {
            onEvent(JSON.parse(message.data));
            return;
          } catch (error) {
            /* fall through to the bare name */
          }
        }
        onEvent({ type: name });
      });
    });
  }

  // ---------------------------------------------------------------- buttons

  refreshBtn.addEventListener("click", function () {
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
    lanTitle.textContent = title;
    lanLink.textContent = "";
    lanLink.removeAttribute("href");
    lanMessage.textContent = message === undefined ? "" : message;
  }

  function clearLan() {
    lanPanel.removeAttribute("data-state");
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
    if (lanPanel.getAttribute("data-state") === "open" || lanPanel.getAttribute("data-state") === "failed") closeLan();
    else openLan();
  });

  lanClose.addEventListener("click", function () { closeLan(); });

  // ---------------------------------------------------------------- boot

  applyOrientation("landscape");
  requestAnimationFrame(fitStage);
  window.addEventListener("resize", fitStage);
  if (typeof ResizeObserver !== "undefined") {
    new ResizeObserver(fitStage).observe(screen);
  }
  setStatus("ready", "__READY__");
  loadFirst(bust());
  connect();

  window.addEventListener("pagehide", function () {
    stopTicker();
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
  const locale = options.locale === 'en' ? 'en' : 'zh'
  const text = TEXT[locale]

  const script = SCRIPT
    .replace('__GAME_BASE__', JSON.stringify(gameBase))
    .replace('__EVENTS__', JSON.stringify(events))
    .replace('__LAN__', JSON.stringify(lan))
    .replace('__LAN_STOP__', JSON.stringify(lanStop))
    .replace('__FADE_MS__', String(FADE_MS))
    .replace('__DESIGN_W__', String(width))
    .replace('__DESIGN_H__', String(height))
    .replace('__PHONE_RATIO_PORTRAIT__', PHONE_FRAME_RATIO.portrait.toFixed(4))
    .replace('__PHONE_RATIO_LANDSCAPE__', PHONE_FRAME_RATIO.landscape.toFixed(4))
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
<body>
<div class="cw-toolbar">
  <button type="button" class="cw-btn" id="cw-landscape" aria-pressed="true">${attr(text.landscape)}</button>
  <button type="button" class="cw-btn" id="cw-portrait" aria-pressed="false">${attr(text.portrait)}</button>
  <span class="cw-spacer"></span>
  <button type="button" class="cw-btn" id="cw-refresh">${attr(text.refresh)}</button>
  <button type="button" class="cw-btn" id="cw-device">${attr(text.device)}</button>
</div>
<div class="cw-shell" id="cw-shell">
  <div class="cw-phone">
    <div class="cw-screen" id="cw-screen" data-orientation="landscape" style="--cw-ratio:${PHONE_FRAME_RATIO.landscape.toFixed(4)}; --cw-game-ratio:${(width / height).toFixed(4)}">
      <div class="cw-stage" id="cw-stage">
        <iframe class="cw-frame" data-slot="a" title="game" allow="autoplay; fullscreen"></iframe>
        <iframe class="cw-frame" data-slot="b" title="game" allow="autoplay; fullscreen"></iframe>
      </div>
      <div class="cw-camera" aria-hidden="true"><span class="cw-camera-lens"></span></div>
    </div>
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
<div class="cw-status" id="cw-status" data-state="ready">
  <span class="cw-dot" id="cw-dot" data-state="ready"></span>
  <span id="cw-status-text">${attr(text.ready)}</span>
</div>
<script>
${script}
</script>
</body>
</html>
`
}
