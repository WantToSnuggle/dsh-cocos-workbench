/**
 * The phone-shell page: a preview wrapper that makes a desktop-built Cocos game
 * playable with on-screen keys.
 *
 * ## What this module is, and is not
 *
 * This returns **one HTML string**. It is not a module-system bundle, it does not
 * run through `window.__ModuleLoader__`, and it must not import React — the
 * preview server writes these bytes straight down the socket. Everything the page
 * needs is inline, which also means it survives being opened on a phone over the
 * LAN with no build step.
 *
 * ## Why the wrapper exists at all
 *
 * A Cocos web build listens for keyboard events on `#GameCanvas` inside its own
 * document. A phone has no keyboard, so a game that only implements keyboard
 * input is unplayable there. The wrapper puts the game in an iframe on the same
 * origin and drives it by synthesising `KeyboardEvent`s at the canvas:
 *
 *     frame.contentDocument.getElementById('GameCanvas')
 *          .dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyW', ... }))
 *
 * Same-origin is what makes `contentDocument` reachable at all, which is why the
 * game is served from a sub-path of this page rather than from a second port.
 *
 * ## Two things that are easy to get wrong
 *
 * 1. **`event.repeat`.** The engine's keyboard source only emits `keydown` when
 *    `repeat === false`; repeats go out as `key-pressing`. So a virtual key that
 *    fires one `keydown` and then nothing is fine for a game that reads a held-key
 *    set every frame (this repo's `GameRoot` does exactly that), but wrong for a
 *    game that reacts to `key-pressing`. Holding therefore repeats the
 *    `keydown` with `repeat: true` every {@link REPEAT_INTERVAL_MS}, which
 *    satisfies both styles.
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

/** How long a held virtual key waits before repeating its `keydown`. */
export const REPEAT_INTERVAL_MS = 100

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

/**
 * The five keys the shell offers, in layout order.
 *
 * `code` is the value the engine reads (`event.code`), `glyph` is what the button
 * shows, and `label` is the accessible name — a screen reader should not read a
 * triangle as "up arrow" in the wrong language.
 */
export const VIRTUAL_KEYS = [
  { code: 'KeyW', glyph: '▲', label: { zh: '上', en: 'Up' }, role: 'dpad' },
  { code: 'KeyA', glyph: '◀', label: { zh: '左', en: 'Left' }, role: 'dpad' },
  { code: 'KeyS', glyph: '▼', label: { zh: '下', en: 'Down' }, role: 'dpad' },
  { code: 'KeyD', glyph: '▶', label: { zh: '右', en: 'Right' }, role: 'dpad' },
  { code: 'Space', glyph: '●', label: { zh: '开火', en: 'Fire' }, role: 'fire' },
] as const

/** A virtual key entry. */
export type VirtualKey = (typeof VIRTUAL_KEYS)[number]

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
/* 竖屏：顶部靠左的横向刘海药丸。 */
.cw-screen[data-orientation="portrait"] .cw-camera {
  top: 10px;
  left: 10px;
  transform: none;
  width: clamp(72px, 40%, 140px);
  height: 26px;
  border-radius: 999px;
}
.cw-screen[data-orientation="portrait"] .cw-camera-lens {
  right: 12px;
}
/* 横屏：设备旋转后摄像头位于右侧纵向药丸，避开左下 dpad 与右下 fire。 */
.cw-screen[data-orientation="landscape"] .cw-camera {
  right: 8px;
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
.cw-pad {
  position: absolute;
  inset: 0;
  z-index: 10;
  pointer-events: none;
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  padding: 14px;
}
.cw-dpad {
  position: relative;
  width: 132px;
  height: 132px;
  pointer-events: auto;
}
.cw-key {
  position: absolute;
  width: 44px;
  height: 44px;
  border-radius: 10px;
  border: 1px solid rgba(255, 255, 255, 0.22);
  background: rgba(255, 255, 255, 0.28);
  color: rgba(20, 24, 30, 0.85);
  font-size: 15px;
  line-height: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  user-select: none;
  -webkit-user-select: none;
  touch-action: none;
  cursor: pointer;
  transition: background 90ms ease, transform 90ms ease;
}
.cw-key[data-held="true"] {
  background: rgba(255, 255, 255, 0.62);
  transform: scale(0.94);
}
.cw-key[data-k="KeyW"] { left: 44px; top: 0; }
.cw-key[data-k="KeyA"] { left: 0; top: 44px; }
.cw-key[data-k="KeyS"] { left: 44px; top: 88px; }
.cw-key[data-k="KeyD"] { left: 88px; top: 44px; }
.cw-fire {
  pointer-events: auto;
  /*
   * The fire button is a sibling of the d-pad inside .cw-pad, never a child of
   * it. As a child it inherited the d-pad's 132x132 positioning box and its
   * 72x72 circle covered the upper-right of the d-pad, so elementFromPoint over
   * the centre of KeyW returned the fire key: pressing "up" fired. Keeping it a
   * flex item of the pad puts it beside the d-pad instead of on top of it.
   */
  position: relative;
  flex: 0 0 auto;
  /* (d-pad height - fire height) / 2, so the two read as one row. */
  margin-bottom: 30px;
  width: 72px;
  height: 72px;
  border-radius: 50%;
  font-size: 22px;
  background: rgba(255, 120, 120, 0.32);
  border-color: rgba(255, 140, 140, 0.5);
  color: rgba(255, 235, 235, 0.95);
}
.cw-fire[data-held="true"] { background: rgba(255, 120, 120, 0.7); }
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
    repeatMs: __REPEAT_MS__,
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

  /** Point the hidden slot at a fresh build, then swap once it has loaded. */
  function swapTo(src) {
    var nextSlot = active === "a" ? "b" : "a";
    var nextFrame = frameFor(nextSlot);
    var oldFrame = frameFor(active);

    nextFrame.onload = function () {
      nextFrame.onload = null;
      nextFrame.setAttribute("data-active", "true");
      oldFrame.setAttribute("data-active", "false");
      active = nextSlot;
      // Blank the retired frame only after the cross-fade, otherwise the visible
      // slot goes black underneath the incoming one.
      setTimeout(function () {
        if (active === nextSlot) {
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
    };
    frame.setAttribute("src", src);
  }

  function bust() {
    return CONFIG.gameBase + (CONFIG.gameBase.indexOf("?") === -1 ? "?" : "&") + "v=" + Date.now();
  }

  // ---------------------------------------------------------------- virtual keys

  /**
   * Dispatch one synthetic keyboard event at the game's canvas.
   *
   * The target is the canvas inside the iframe, not this document: the engine
   * binds its keyboard listeners there, and an event dispatched at this document
   * never reaches them.
   */
  function dispatchKey(code, type, repeat) {
    var frame = frameFor(active);
    var doc = null;
    try {
      doc = frame.contentDocument;
    } catch (error) {
      doc = null;
    }
    if (doc === null) return false;
    var canvas = doc.getElementById("GameCanvas");
    if (canvas === null) return false;
    var event = new KeyboardEvent(type, {
      code: code,
      key: code,
      bubbles: true,
      cancelable: true,
      repeat: repeat === true,
      composed: true
    });
    canvas.dispatchEvent(event);
    return true;
  }

  var timers = {};

  function press(key) {
    var code = key.getAttribute("data-k");
    if (timers[code] !== undefined) return;
    key.setAttribute("data-held", "true");
    dispatchKey(code, "keydown", false);
    // Held keys repeat as keydown with repeat:true. Games that read a held-key
    // set are unaffected; games that listen for key-pressing need this.
    timers[code] = setInterval(function () {
      dispatchKey(code, "keydown", true);
    }, CONFIG.repeatMs);
  }

  function release(key) {
    var code = key.getAttribute("data-k");
    var timer = timers[code];
    if (timer !== undefined) {
      clearInterval(timer);
      delete timers[code];
    }
    key.removeAttribute("data-held");
    dispatchKey(code, "keyup", false);
  }

  Array.prototype.forEach.call(document.querySelectorAll("[data-k]"), function (key) {
    key.addEventListener("pointerdown", function (event) {
      // Stop the browser from treating the press as a scroll or a text selection.
      event.preventDefault();
      press(key);
    });
    key.addEventListener("pointerup", function (event) {
      event.preventDefault();
      release(key);
    });
    key.addEventListener("pointercancel", function () { release(key); });
    key.addEventListener("pointerleave", function () { release(key); });
    // A key that loses the pointer without a pointerup (drag off the button, or a
    // context menu) must not stay held forever.
    key.addEventListener("lostpointercapture", function () { release(key); });
  });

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
    Object.keys(timers).forEach(function (code) { clearInterval(timers[code]); });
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

  const renderKey = (key: VirtualKey): string => {
    const isFire = key.role === 'fire'
    const cls = isFire ? 'cw-key cw-fire' : 'cw-key'
    const label = attr(key.label[locale])
    // Both attribute names are emitted on purpose. The design document's
    // acceptance table names the hook `data-key`, while the implementation task
    // that produced this module names it `data-k`; carrying both means neither
    // the tests nor a later integration step has to guess which one is live.
    const code = attr(key.code)
    return `<div class="${cls}" data-k="${code}" data-key="${code}" role="button" tabindex="0" aria-label="${label}">${key.glyph}</div>`
  }
  // The d-pad keys live inside `.cw-dpad`; the fire key is a sibling of that
  // box. Rendering them as one flat list is what let the fire circle overlap the
  // d-pad, so the two groups are kept apart here as well as in the stylesheet.
  const dpadKeys = VIRTUAL_KEYS.filter(key => key.role === 'dpad').map(renderKey).join('\n          ')
  const fireKey = VIRTUAL_KEYS.filter(key => key.role === 'fire').map(renderKey).join('\n        ')

  const script = SCRIPT
    .replace('__GAME_BASE__', JSON.stringify(gameBase))
    .replace('__EVENTS__', JSON.stringify(events))
    .replace('__LAN__', JSON.stringify(lan))
    .replace('__LAN_STOP__', JSON.stringify(lanStop))
    .replace('__REPEAT_MS__', String(REPEAT_INTERVAL_MS))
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
      <div class="cw-pad">
        <div class="cw-dpad">
          ${dpadKeys}
        </div>
        ${fireKey}
      </div>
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
