/**
 * Touch-capability polyfill for Cocos web builds.
 *
 * ## Why this exists
 *
 * The engine decides whether to attach touch listeners by asking the browser if
 * it has a touch surface. `engine-src/pal/system-info/web/system-info.js` reads
 *
 *     const supportTouch = document.documentElement.ontouchstart !== undefined
 *                       || document.ontouchstart !== undefined
 *                       || EDITOR
 *
 * and `engine-src/pal/input/web/touch-input.js` only registers
 * `touchstart`/`touchmove`/`touchend`/`touchcancel` on `#GameCanvas` when
 * `systemInfo.hasFeature(Feature.INPUT_TOUCH)` is true.
 *
 * A desktop browser has no touch surface: measured in headless and headed Edge
 * and Chrome, `document.documentElement.ontouchstart` is `undefined` and
 * `navigator.maxTouchPoints` is `0`. So the engine never subscribes, and a
 * synthetic `TouchEvent` dispatched at the canvas arrives with
 * `defaultPrevented === false` — nothing consumed it. A game that is driven by
 * simulated touch therefore looks dead on a desktop preview even though the
 * same build works on a phone.
 *
 * Defining `document.documentElement.ontouchstart` before the engine boots flips
 * that check: the same synthetic event then arrives with
 * `defaultPrevented === true`, because the touch source is registered and calls
 * `preventDefault()`.
 *
 * ## Why it is done at the response layer
 *
 * The engine reads the capability once, during its own module initialisation, so
 * the property has to exist *before* any engine script runs. A `?touch=1` query
 * parameter handled by client code, or a script appended at the end of the body,
 * is too late. Only rewriting the HTML response is early enough — hence a pure
 * string function here, with the server calling it on the way out.
 *
 * ## Why it is safe
 *
 * - The polyfill is guarded: `if (ontouchstart === undefined)`. On a real phone
 *   the property already exists, so the script does nothing and
 *   `navigator.maxTouchPoints` is untouched.
 * - The injected text is pure ASCII, so inserting it before `<meta charset>`
 *   cannot change how the document is decoded.
 * - Running the function twice is a no-op, which matters because a build may
 *   already carry the polyfill and a response may be transformed more than once.
 *
 * @module dsh-cocos-workbench/preview/inject
 */

/**
 * The injected markup, byte for byte.
 *
 * Assigning `null` rather than `true` mirrors what browsers report for a
 * genuinely touch-capable element (`ontouchstart` is present with a null value),
 * so engine feature detection that looks at the *value* keeps seeing "supported".
 */
export const TOUCH_POLYFILL = '<script>if(document.documentElement.ontouchstart===undefined)document.documentElement.ontouchstart=null;</script>'

/**
 * Substring that proves a document has already been handled.
 *
 * `TOUCH_POLYFILL` itself contains it (`ontouchstart===undefined` begins with
 * `ontouchstart=`), and so does an authored `ontouchstart="..."` attribute. Both
 * mean "this document already declares touch support, leave it alone".
 */
const ALREADY_DECLARED = 'ontouchstart='

/** `<head>` with optional attributes; `</head>` cannot match because of the slash. */
const HEAD_OPEN = /<head(?:\s[^>]*)?>/i

/** Where the first `<script` starts, or `Infinity` when the document has none. */
function firstScriptAt(html: string): number {
  const index = html.toLowerCase().indexOf('<script')
  return index === -1 ? Number.POSITIVE_INFINITY : index
}

/**
 * Return `html` with the touch polyfill in place, or unchanged when it is
 * already there.
 *
 * Placement rules, in order:
 *
 * 1. Already declares touch support (contains `ontouchstart=`) — returned as-is.
 * 2. Has a `<head>` that comes before every `<script>` — inserted immediately
 *    after the `<head>` open tag, so it precedes `<meta charset>` and every
 *    engine script.
 * 3. Has no `<head>`, or a `<script>` somehow precedes its `<head>` (malformed
 *    markup) — prepended, which is the only position that is still before every
 *    script.
 *
 * The function is pure and idempotent: `inject(inject(x))` is byte-identical to
 * `inject(x)`.
 *
 * @param html The HTML document as served by the build output.
 * @returns The document with the polyfill, or the input unchanged.
 */
export function injectTouchPolyfill(html: string): string {
  if (html.includes(ALREADY_DECLARED)) return html

  const head = HEAD_OPEN.exec(html)
  if (head === null) return TOUCH_POLYFILL + html

  const insertAt = head.index + head[0].length
  // A script before <head> means the markup is malformed; inserting after <head>
  // would then land after that script and be too late for it.
  if (firstScriptAt(html) < insertAt) return TOUCH_POLYFILL + html

  return html.slice(0, insertAt) + TOUCH_POLYFILL + html.slice(insertAt)
}
