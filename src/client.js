/**
 * dsh-cocos-workbench — browser half: the Cocos workbench.
 *
 * A tab on the conversation's right sidebar, opened from its guide card in the
 * right sidebar (there is deliberately no conversation title-bar button).
 * Everything the tab shows comes from this plugin's own
 * HTTP routes under `/plugins/dsh-cocos-workbench` — the browser half cannot reach the
 * Host's services, so the wire is the only channel. The workbench is deliberately
 * NOT registered on `sidebar.panellist` or `main`: a component returning null
 * would still leave a blank, clickable row (see the old dsh-connect-craft note).
 *
 * Shape: a prebuilt module-system bundle, not an ES module. It calls
 * `window.__ModuleLoader__.load({ id, factory })` with this package's npm name
 * and `factory` returns the cordis plugin face. `scripts/build-client.mjs`
 * publishes this file verbatim as `lib/client.js`; there is no transpile step,
 * so it must stay plain browser JavaScript (no JSX, no type annotations).
 *
 * Builtins: only `react` is required. The loader's static seed table is
 * `react`, `react/jsx-runtime`, `react-dom`, `react-dom/client`, `@deepseek-ai/cordis`,
 * `@deepseek-ai/dsh-client-ui-slots`, `@deepseek-ai/dsh-client-web-react`,
 * `@deepseek-ai/dsh-client-ui-primitives`, `@deepseek-ai/dsh-client-ui-attachment`
 * and `@deepseek-ai/dsh-client-schema-form` (read from the shipped loader in
 * `dsh-web-frontend`). Anything else throws "missed the module table", so the
 * stylesheet is installed with a `<style>` element rather than a `styles`
 * service — the same approach the shipped `dsh-windows-mcp` client takes.
 *
 * The header button is session-scoped, so there is no entry at all without a
 * conversation. `keepMounted` keeps the tab's build/preview state while the user
 * switches between right-sidebar tabs in the same session; a new session simply
 * reloads profile-level project state from `/state`.
 *
 * @module dsh-cocos-workbench/client
 */

window.__ModuleLoader__.load({
  id: 'dsh-cocos-workbench',
  factory: (require) => {
    const React = require('react')
    const h = React.createElement
    const useState = React.useState
    const useEffect = React.useEffect
    const useCallback = React.useCallback

    // -----------------------------------------------------------------------
    // Wire constants. These mirror `src/workbench/routes.ts`; the client never
    // invents a path, because a typo here reads as "the workbench is broken".
    // -----------------------------------------------------------------------

    /** Prefix every route of this plugin sits under. */
    const ROUTE_PREFIX = '/plugins/dsh-cocos-workbench'

    /** Locale namespace; the bundled copy is registered below, with a literal fallback. */
    const NS = 'dsh-cocos-workbench'

    /** Right-sidebar tab id and openTab kind — one name for both. */
    const TAB_ID = 'cocos4-workbench'
    const KIND = 'cocos4-workbench'

    /** Tab and guide copy. Literals keep first paint dictionary-free. */
    const TAB_TITLE = 'Cocos 工作台'
    const GUIDE_DESC = '构建并实时预览当前 Cocos 项目：参数、资源、运行状态都在右侧栏里。'
    const COPY = {
      tabTitle: TAB_TITLE,
      guideTitle: TAB_TITLE,
      guideDesc: GUIDE_DESC,
    }

    /** Poll cadence while a build is in flight (design §8.6). */
    const POLL_MS = 2000

    /** Extensions the resource page renders as a thumbnail. */
    const IMAGE_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.webp', '.gif']

    /** `<style>` element id, so a re-evaluated bundle rewrites instead of duplicating. */
    const STYLE_ID = 'dsh-cocos-workbench-workbench-styles'

    /**
     * The plugin context, captured by `apply`.
     *
     * The tab body is a plain component: slot `inject` hands it a session id and
     * nothing else, so it cannot receive the context as a prop. The project
     * picker needs exactly one service off it (`uiWorkspace.pickDirectory`), so
     * the context is held here instead of widening the existing inject shape.
     * Reading it defensively — `hostContext && hostContext.uiWorkspace` — keeps
     * a host without that service from breaking the tab.
     */
    let hostContext = null

    // -----------------------------------------------------------------------
    // Styles. Class names carry a `cw-` prefix; colours fall back to
    // `currentColor` / `inherit` / neutral translucent greys so the panel reads
    // correctly on both the dark and the light host theme without knowing which
    // one it is on.
    // -----------------------------------------------------------------------

    const CSS = [
      // The workbench now lives in the conversation's right sidebar. Its width
      // is host-controlled, so the container query below adapts to a narrow pane
      // instead of relying on a viewport media query.
      '.cw-root { display: flex; flex-direction: column; min-height: 0; height: 100%; font-size: 13px; color: inherit; container-type: inline-size; }',
      '.cw-topbar { display: flex; align-items: center; gap: 8px; padding: 10px 14px; border-bottom: 1px solid rgba(128,128,128,.25); flex: 0 0 auto; }',
      '.cw-title { font-weight: 600; font-size: 14px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }',
      '.cw-title-dim { font-weight: 400; opacity: .6; }',
      '.cw-spacer { flex: 1 1 auto; min-width: 8px; }',
      '.cw-btn { display: inline-flex; align-items: center; gap: 6px; height: 28px; padding: 0 12px; border-radius: 6px; border: 1px solid rgba(128,128,128,.35); background: transparent; color: inherit; font: inherit; cursor: pointer; white-space: nowrap; }',
      '.cw-btn:hover:not(:disabled) { background: rgba(128,128,128,.15); }',
      '.cw-btn:disabled { opacity: .45; cursor: default; }',
      '.cw-btn-primary { border-color: transparent; background: rgba(128,128,128,.22); }',
      '.cw-btn-sm { height: 24px; padding: 0 8px; font-size: 12px; }',
      '.cw-link { color: inherit; text-decoration: underline; text-underline-offset: 2px; opacity: .85; font-size: 12px; white-space: nowrap; }',
      '.cw-tabs { display: flex; gap: 4px; padding: 8px 14px 0; border-bottom: 1px solid rgba(128,128,128,.25); flex: 0 0 auto; }',
      '.cw-tab { height: 28px; padding: 0 12px; border: 0; border-bottom: 2px solid transparent; background: transparent; color: inherit; font: inherit; cursor: pointer; opacity: .65; }',
      '.cw-tab-on { opacity: 1; border-bottom-color: currentColor; }',
      '.cw-body { flex: 1 1 auto; min-height: 0; overflow: auto; padding: 14px; }',
      // A flush body holds the preview iframe, so it must be a flex column of
      // its own. Without that context the child `.cw-frame` has `flex: 1 1 auto`
      // but no flex parent, so its height collapses to `auto` and the engine
      // builds a 300x150 canvas from that viewport — measured, not guessed.
      '.cw-body-flush { padding: 0; display: flex; flex-direction: column; min-height: 0; overflow: hidden; }',
      '.cw-row { display: flex; align-items: center; gap: 8px; margin-bottom: 10px; flex-wrap: wrap; }',
      '.cw-label { display: inline-flex; align-items: center; gap: 6px; opacity: .8; min-width: 76px; }',
      '.cw-input { height: 26px; width: 92px; padding: 0 8px; border-radius: 6px; border: 1px solid rgba(128,128,128,.4); background: transparent; color: inherit; font: inherit; }',
      '.cw-select { height: 26px; padding: 0 6px; border-radius: 6px; border: 1px solid rgba(128,128,128,.4); background: transparent; color: inherit; font: inherit; }',
      '.cw-fieldset { border: 1px solid rgba(128,128,128,.25); border-radius: 8px; padding: 12px; margin: 0 0 14px; }',
      '.cw-legend { padding: 0 6px; font-size: 12px; opacity: .7; }',
      '.cw-kv { display: grid; grid-template-columns: max-content 1fr; gap: 4px 12px; font-size: 12px; }',
      '.cw-kv-k { opacity: .6; }',
      '.cw-kv-v { word-break: break-all; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }',
      '.cw-status { display: flex; align-items: center; gap: 10px; padding: 8px 14px; border-top: 1px solid rgba(128,128,128,.25); font-size: 12px; opacity: .85; flex: 0 0 auto; flex-wrap: wrap; }',
      '.cw-dot { width: 8px; height: 8px; border-radius: 50%; flex: 0 0 auto; background: rgba(128,128,128,.6); }',
      '.cw-dot-building { background: #d99a2b; }',
      '.cw-dot-ready { background: #3aa76d; }',
      '.cw-dot-failed { background: #d9534f; }',
      '.cw-err { border: 1px solid rgba(217,83,79,.55); background: rgba(217,83,79,.1); border-radius: 8px; padding: 10px 12px; margin-bottom: 12px; font-size: 12px; }',
      '.cw-err-code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; opacity: .8; margin-right: 6px; }',
      '.cw-err-hint { margin-top: 4px; opacity: .75; }',
      '.cw-tree { font-size: 12px; }',
      '.cw-node { display: flex; align-items: center; gap: 6px; height: 24px; padding-right: 8px; border-radius: 4px; cursor: default; }',
      '.cw-node:hover { background: rgba(128,128,128,.15); }',
      '.cw-node-dir { cursor: pointer; }',
      '.cw-caret { width: 12px; flex: 0 0 auto; opacity: .6; font-size: 10px; text-align: center; }',
      '.cw-node-name { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
      '.cw-node-size { opacity: .55; font-variant-numeric: tabular-nums; white-space: nowrap; }',
      '.cw-tag { font-size: 10px; padding: 0 5px; border-radius: 4px; border: 1px solid rgba(128,128,128,.4); opacity: .75; white-space: nowrap; }',
      '.cw-meta { opacity: .45; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; white-space: nowrap; }',
      '.cw-split { display: flex; min-height: 0; height: 100%; }',
      '.cw-split-tree { flex: 1 1 55%; min-width: 0; overflow: auto; }',
      '.cw-split-preview { flex: 0 0 40%; border-left: 1px solid rgba(128,128,128,.25); padding: 10px; display: flex; flex-direction: column; gap: 8px; min-width: 0; overflow: auto; }',
      '.cw-thumb { max-width: 100%; max-height: 260px; object-fit: contain; border: 1px solid rgba(128,128,128,.3); border-radius: 6px; background: rgba(128,128,128,.08); }',
      '.cw-frame { flex: 1 1 auto; min-height: 0; width: 100%; border: 0; background: #fff; }',
      // The live toggle sits in the preview tab bar; `aria-pressed` carries the
      // state so the label alone never has to be parsed by a reader.
      '.cw-toggle { height: 24px; padding: 0 10px; border-radius: 6px; border: 1px solid rgba(128,128,128,.35); background: transparent; color: inherit; font: inherit; font-size: 12px; cursor: pointer; white-space: nowrap; }',
      '.cw-toggle[aria-pressed="true"] { background: rgba(128,128,128,.22); border-color: transparent; }',
      '.cw-mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; white-space: pre-wrap; word-break: break-all; margin: 0; max-height: 220px; overflow: auto; background: rgba(128,128,128,.1); border-radius: 6px; padding: 8px; }',
      '.cw-hint { opacity: .6; font-size: 12px; }',
      '.cw-empty { opacity: .55; font-size: 12px; padding: 12px 0; }',
      // Project picker. One component serves the top bar's 切换 strip and the
      // empty state, so the rules are shared: a column of rows, each row a
      // button that names the project and dims the path inside the workspace.
      '.cw-pick { display: flex; flex-direction: column; gap: 8px; min-width: 0; }',
      '.cw-pick-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }',
      '.cw-pick-strip { padding: 10px 14px; border-bottom: 1px solid rgba(128,128,128,.25); flex: 0 0 auto; }',
      '.cw-picks { display: flex; flex-direction: column; gap: 2px; min-width: 0; }',
      '.cw-pick-row { display: flex; align-items: baseline; gap: 8px; padding: 4px 8px; border-radius: 6px; border: 1px solid rgba(128,128,128,.25); background: transparent; color: inherit; font: inherit; text-align: left; cursor: pointer; min-width: 0; }',
      '.cw-pick-row:hover:not(:disabled) { background: rgba(128,128,128,.15); }',
      '.cw-pick-row:disabled { opacity: .45; cursor: default; }',
      '.cw-pick-name { font-weight: 600; white-space: nowrap; }',
      '.cw-pick-ver { opacity: .6; font-size: 11px; white-space: nowrap; }',
      '.cw-pick-path { flex: 1 1 auto; opacity: .5; font-size: 11px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
      // Narrow side pane: stack the resource tree above its preview, give form
      // inputs room to shrink, and reclaim horizontal padding. `.cw-body-flush`
      // and `.cw-frame` are intentionally untouched: they form the flex chain
      // that keeps the live iframe/canvas at full height (see the note above).
      '@container (max-width: 560px) {'
        + '.cw-topbar, .cw-tabs, .cw-status { padding-left: 8px; padding-right: 8px; }'
        + '.cw-status { gap: 6px; }'
        + '.cw-split { flex-direction: column; }'
        + '.cw-split-tree, .cw-split-preview { flex: 0 0 auto; width: 100%; max-height: 50%; border-left: 0; }'
        + '.cw-split-tree { border-bottom: 1px solid rgba(128,128,128,.25); }'
        + '.cw-label { min-width: 0; }'
        + '.cw-input { flex: 1 1 72px; min-width: 72px; width: auto; }'
        // Project picker in a narrow pane: stack each candidate's name, version
        // and path instead of letting them fight over one line.
        + '.cw-pick-row { flex-direction: column; align-items: flex-start; gap: 2px; }'
        + '.cw-pick-path { width: 100%; white-space: normal; overflow-wrap: anywhere; }'
        + '}',
    ].join('\n')

    /**
     * Install the stylesheet once, rewriting the node when the CSS changed.
     *
     * Rewrite rather than early-return: a bundle re-evaluated without a page
     * load keeps the previous `<style>` element, and bailing out there would
     * leave new markup wearing old rules. A failure costs polish, never function.
     */
    function installStyles() {
      try {
        if (typeof document === 'undefined') return
        let element = document.getElementById(STYLE_ID)
        if (element === null) {
          element = document.createElement('style')
          element.id = STYLE_ID
          element.setAttribute('data-plugin', 'dsh-cocos-workbench')
          document.head.appendChild(element)
        }
        if (element.textContent !== CSS) element.textContent = CSS
      } catch (error) {
        /* a missing stylesheet only costs polish */
      }
    }

    // -----------------------------------------------------------------------
    // HTTP. One `api()` for every route so the envelope is parsed in one place.
    // -----------------------------------------------------------------------

    /**
     * Build the error a failed route produces.
     *
     * A factory rather than a class: the bundle is loaded through a CJS-shaped
     * factory, and a plain `Error` carrying `code` / `hint` is all the UI reads.
     */
    function apiError(code, message, hint, status) {
      const error = new Error(message)
      error.name = 'ApiError'
      error.code = code
      error.hint = hint === undefined ? null : hint
      error.status = typeof status === 'number' ? status : 0
      return error
    }

    /**
     * Call one workbench route and unwrap its envelope.
     *
     * `ok: true` resolves to `data`; `ok: false` rejects with an error carrying
     * the stable `code`, the Host's verbatim `message` and the `hint` (which is
     * the *next action*, a different thing from the cause).
     */
    async function api(path, init) {
      const options = Object.assign({ credentials: 'same-origin' }, init || {})
      if (options.body !== undefined && typeof options.body !== 'string') {
        options.body = JSON.stringify(options.body)
        options.headers = Object.assign({ 'content-type': 'application/json' }, options.headers || {})
      }

      let response
      try {
        response = await fetch(ROUTE_PREFIX + path, options)
      } catch (cause) {
        throw apiError(
          'network.failed',
          'The workbench could not reach the Host: ' + (cause && cause.message ? cause.message : String(cause)),
          'Check that the DSH Host is still running, then reload this page.',
          0,
        )
      }

      const text = await response.text()
      let body = null
      if (text !== '') {
        try {
          body = JSON.parse(text)
        } catch (cause) {
          throw apiError(
            'response.not-json',
            'The Host answered HTTP ' + response.status + ' with a body that is not JSON.',
            null,
            response.status,
          )
        }
      }

      if (body !== null && body.ok === true) return body.data
      if (body !== null && body.ok === false) {
        throw apiError(
          typeof body.code === 'string' ? body.code : 'internal',
          typeof body.message === 'string' ? body.message : 'HTTP ' + response.status,
          typeof body.hint === 'string' ? body.hint : null,
          response.status,
        )
      }
      throw apiError(
        'response.unexpected',
        'The Host answered HTTP ' + response.status + ' without a workbench envelope.',
        null,
        response.status,
      )
    }

    // -----------------------------------------------------------------------
    // Formatting helpers. Kept local: no dependency, no locale table.
    // -----------------------------------------------------------------------

    /** Bytes as a short human string (`46.2 MB`). */
    function formatBytes(bytes) {
      if (typeof bytes !== 'number' || !isFinite(bytes) || bytes < 0) return '—'
      if (bytes < 1024) return bytes + ' B'
      const units = ['KB', 'MB', 'GB', 'TB']
      let value = bytes / 1024
      let unit = 0
      while (value >= 1024 && unit < units.length - 1) {
        value /= 1024
        unit += 1
      }
      return (value >= 10 ? value.toFixed(0) : value.toFixed(1)) + ' ' + units[unit]
    }

    /** Milliseconds as `18.4s` / `1m 08s` / `420ms`. */
    function formatDuration(ms) {
      if (typeof ms !== 'number' || !isFinite(ms) || ms < 0) return '—'
      if (ms < 1000) return Math.round(ms) + 'ms'
      if (ms < 60_000) return (ms / 1000).toFixed(1) + 's'
      const minutes = Math.floor(ms / 60_000)
      const seconds = Math.round((ms % 60_000) / 1000)
      return minutes + 'm ' + String(seconds).padStart(2, '0') + 's'
    }

    /** Epoch ms as `HH:MM:SS`, or `—`. */
    function formatTime(ms) {
      if (typeof ms !== 'number' || !isFinite(ms) || ms <= 0) return '—'
      const date = new Date(ms)
      return [date.getHours(), date.getMinutes(), date.getSeconds()]
        .map(part => String(part).padStart(2, '0'))
        .join(':')
    }

    /** True when an extension is one the resource page can thumbnail. */
    function isImageExtension(ext) {
      return typeof ext === 'string' && IMAGE_EXTENSIONS.indexOf(ext.toLowerCase()) !== -1
    }

    /**
     * URL of one asset's bytes, encoded so `#` and spaces survive.
     *
     * The project travels in the query string on purpose. The route can fall
     * back to a session default, but that default belongs to whichever agent
     * last ran a tool, while this page is showing the project `/state`
     * reported. Passing it keeps the picture and the bytes describing the same
     * checkout — and it makes the page work when no session default exists yet.
     */
    function rawAssetUrl(path, project) {
      const query = '?path=' + encodeURIComponent(path)
      return ROUTE_PREFIX + '/assets/raw' + query + (project ? '&project=' + encodeURIComponent(project) : '')
    }

    // -----------------------------------------------------------------------
    // Small presentational pieces.
    // -----------------------------------------------------------------------

    /** One failed call, rendered where it happened. Never swallowed. */
    function ErrorBar(props) {
      const error = props.error
      if (error === null || error === undefined) return null
      return h(
        'div',
        { className: 'cw-err', role: 'alert' },
        h('div', null,
          h('span', { className: 'cw-err-code' }, error.code || 'error'),
          h('span', null, error.message || String(error)),
        ),
        error.hint ? h('div', { className: 'cw-err-hint' }, error.hint) : null,
        props.onDismiss
          ? h('div', { className: 'cw-err-hint' },
            h('button', { className: 'cw-btn cw-btn-sm', type: 'button', onClick: props.onDismiss }, '关闭'))
          : null,
      )
    }

    /**
     * The outermost error boundary this plugin owns.
     *
     * The host already wraps every slot body in a boundary, but that one renders
     * a bare empty `<div data-slot-error>` for anything it does not recognise —
     * which is precisely how a render-time TypeError presented itself: the tab's
     * title chip stayed, the body went blank, and nothing on screen said why. A
     * failure below this point must therefore be caught *here* first, where it
     * can still be described, retried, and kept inside a pane that looks like the
     * workbench instead of vanishing.
     *
     * A class, not a hook: React only exposes boundary behaviour through
     * `getDerivedStateFromError` / `componentDidCatch`. `React.Component` is
     * taken off the namespace because this bundle destructures only the three
     * hooks it uses.
     */
    class WorkbenchBoundary extends React.Component {
      constructor(props) {
        super(props)
        this.state = { failure: null }
        this.retry = this.retry.bind(this)
      }

      static getDerivedStateFromError(failure) {
        return {
          failure: failure === null || failure === undefined
            ? new Error('unknown render failure')
            : failure,
        }
      }

      componentDidCatch(failure, info) {
        // Nothing useful to report upward: the host's own boundary would blank
        // the pane, so the console is where a maintainer looks. Never rethrow.
        console.error(
          '[dsh-cocos-workbench] workbench render failed:',
          failure,
          info && info.componentStack ? info.componentStack : '',
        )
      }

      retry() {
        this.setState({ failure: null })
      }

      render() {
        const failure = this.state.failure
        if (failure === null || failure === undefined) return this.props.children
        return h('div', { className: 'cw-root', 'data-render-failed': 'true' },
          h('div', { className: 'cw-body' },
            h('div', { className: 'cw-empty' }, '工作台渲染出错了，这一块没能画出来。'),
            h(ErrorBar, {
              error: apiError(
                'render.failed',
                failure && failure.message ? failure.message : String(failure),
                '可以点「重试」重新渲染；如果一直失败，把这条错误告诉插件的维护者。',
                0,
              ),
            }),
            h('div', { className: 'cw-row', style: { marginBottom: '0' } },
              h('button', {
                className: 'cw-btn cw-btn-primary',
                type: 'button',
                onClick: this.retry,
              }, '重试'),
            ),
          ),
        )
      }
    }

    /** The Cocos glyph: a cube, drawn in one path plus a seam. */
    function PanelIcon(props) {
      const size = props && typeof props.size === 'number' && props.size > 0 ? props.size : 16
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: '2',
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': 'true',
        },
        // A cube: the Cocos Creator project icon, drawn in one path plus a seam.
        h('path', { d: 'M12 2.6 21 7.3v9.4L12 21.4 3 16.7V7.3z' }),
        h('path', { d: 'M3 7.3 12 12l9-4.7' }),
        h('path', { d: 'M12 12v9.4' }),
      )
    }

    // -----------------------------------------------------------------------
    // The page.
    // -----------------------------------------------------------------------

    /** Run-flow state machine: idle → building → ready | failed. */
    function idleRun() {
      return { phase: 'idle', taskId: null, platform: null, startedAt: 0, url: null, port: null, exitCode: null, errorLine: null, logPath: null }
    }

    /**
     * The URL the preview iframe should load.
     *
     * Live mode points at the phone shell (`/__device/`), which wraps the game in
     * two alternating frames, adds virtual keys and rebuilds itself when assets
     * change. Plain mode keeps the raw build output, which is what someone
     * checking "did the build really produce this?" wants. Both live on the same
     * origin as the preview server, so nothing here is cross-origin.
     */
    function previewUrlOf(url, live) {
      if (typeof url !== 'string' || url === '') return url
      if (!live) return url
      return url.endsWith('/') ? url + '__device/' : url + '/__device/'
    }

    /** The whole workbench tab body. `sid` identifies the conversation, not the project. */
    function WorkbenchPage(props) {
      const sid = props && props.sid ? props.sid : null
      const [state, setState] = useState(null)
      const [stateError, setStateError] = useState(null)
      const [tab, setTab] = useState('params')
      const [view, setView] = useState('panel')
      const [run, setRun] = useState(idleRun)
      const [runError, setRunError] = useState(null)
      const [now, setNow] = useState(Date.now())
      // Live mode swaps the iframe onto the phone shell, which adds virtual keys
      // and rebuilds itself when assets change. Off means the plain game page —
      // the escape hatch when someone wants to check the raw build output.
      const [live, setLive] = useState(true)
      // -- project picker: candidates listed from this session's workspace --
      // `projects` stays null until the first /projects answer, so the UI can
      // tell "not asked yet" from "asked, found nothing". `projectsError` is a
      // separate slot from `stateError`: a failed listing must not blank out a
      // workbench that is otherwise fine, and vice versa.
      const [projects, setProjects] = useState(null)
      const [projectsError, setProjectsError] = useState(null)
      const [picking, setPicking] = useState(false)
      // Whether the 切换 strip is expanded under the top bar. Collapsed by
      // default: with a project selected the candidates are a one-off choice,
      // not standing chrome.
      const [switching, setSwitching] = useState(false)

      // -- /state: the chrome, and the fallback source of truth for preview --
      const loadState = useCallback(async () => {
        try {
          const data = await api('/state')
          setState(data)
          setStateError(null)
          return data
        } catch (error) {
          setStateError(error)
          return null
        }
      }, [])

      useEffect(() => {
        installStyles()
        loadState()
      }, [loadState])

      // -- GET /projects: what this session's workspace offers --------------
      // Never clears `projects` on failure: a transient listing error should
      // leave the previous candidates on screen behind the error bar, not make
      // the list flicker empty.
      const loadProjects = useCallback(async session => {
        if (!session) return null
        try {
          const data = await api('/projects?sid=' + encodeURIComponent(session))
          setProjects(data)
          setProjectsError(null)
          return data
        } catch (error) {
          setProjectsError(error)
          return null
        }
      }, [])

      // -- POST /project: the one write both entry points share -------------
      // The Host decides what counts as a Cocos project and records the choice
      // in session memory; the client only reports what it got back. Refresh
      // /state afterwards so the top bar, the pages and the environment all
      // read the same answer.
      const chooseProject = useCallback(async (path, session) => {
        if (!path) return null
        setPicking(true)
        try {
          const data = await api('/project', { method: 'POST', body: { path } })
          setState(data)
          setStateError(null)
          setProjectsError(null)
          // Collapse the 切换 strip: the choice is made, so the candidates go
          // away and the panel shows the pages for the new project.
          setSwitching(false)
          loadState()
          if (session) loadProjects(session)
          return data
        } catch (error) {
          setProjectsError(error)
          return null
        } finally {
          setPicking(false)
        }
      }, [loadProjects, loadState])

      // -- the Host-native folder picker, then the same POST /project -------
      // `pickDirectory()` resolves to null when the user cancels — that is a
      // normal outcome and stays silent. A throw (no picker, no remote access,
      // host refused) is a real failure and goes through the error bar.
      const pickFolder = useCallback(async session => {
        const host = hostContext
        const workspace = host && host.uiWorkspace ? host.uiWorkspace : null
        if (workspace === null || typeof workspace.pickDirectory !== 'function') {
          setProjectsError(apiError(
            'uiWorkspace.unavailable',
            '这个 DSH 宿主没有提供目录选择器。',
            '宿主需要 uiWorkspace 服务（桌面版自带）。可以先手动输入项目路径，或让模型调用 cocos_create。',
            0,
          ))
          return null
        }
        setPicking(true)
        try {
          const picked = await workspace.pickDirectory()
          if (picked === null || picked === undefined) return null
          return await chooseProject(picked, session)
        } catch (error) {
          setProjectsError(error)
          return null
        } finally {
          setPicking(false)
        }
      }, [chooseProject])

      useEffect(() => {
        if (sid !== null) loadProjects(sid)
      }, [loadProjects, sid])

      // -- one-second clock, only while a build is running ------------------
      useEffect(() => {
        if (run.phase !== 'building') return undefined
        const timer = setInterval(() => setNow(Date.now()), 1000)
        return () => clearInterval(timer)
      }, [run.phase])

      // -- serve the fresh build, then switch to the preview ----------------
      const openPreview = useCallback(async platform => {
        const data = await api('/preview', { method: 'POST', body: { platform } })
        setRun(previous => Object.assign({}, previous, {
          phase: 'ready',
          url: data.url,
          port: data.port,
        }))
        setView('preview')
        loadState()
      }, [loadState])

      // -- POST /run: decide, start or serve; never blocks ------------------
      const startRun = useCallback(async () => {
        setRunError(null)
        // The routes are profile-level, but the entry is a conversation tab:
        // without a session there is nothing for the tab to belong to.
        if (sid === null) {
          setRunError(new Error('请先打开一个会话'))
          return
        }
        setRun(idleRun())
        setView('panel')
        try {
          const data = await api('/run', { method: 'POST', body: {} })
          if (data.phase === 'ready') {
            setRun({
              phase: 'ready',
              taskId: null,
              platform: data.platform,
              startedAt: Date.now(),
              url: data.url,
              port: data.port,
              exitCode: null,
              errorLine: null,
              logPath: null,
            })
            setView('preview')
            loadState()
            return
          }
          if (data.phase === 'building') {
            setRun({
              phase: 'building',
              taskId: data.taskId,
              platform: data.platform,
              startedAt: Date.now(),
              url: null,
              port: null,
              exitCode: null,
              errorLine: null,
              logPath: null,
            })
            loadState()
            return
          }
          setRun({
            phase: 'failed',
            taskId: data.taskId,
            platform: null,
            startedAt: Date.now(),
            url: null,
            port: null,
            exitCode: data.exitCode,
            errorLine: data.errorLine,
            logPath: data.logPath,
          })
          loadState()
        } catch (error) {
          setRun(idleRun())
          setRunError(error)
        }
      }, [loadState, sid])

      // -- POST /preview/stop ----------------------------------------------
      const stopPreview = useCallback(async () => {
        setRunError(null)
        try {
          await api('/preview/stop', { method: 'POST', body: {} })
          setRun(idleRun())
          setView('panel')
          loadState()
        } catch (error) {
          setRunError(error)
        }
      }, [loadState])

      // -- polling: GET /build/status until the task settles ----------------
      useEffect(() => {
        if (run.phase !== 'building' || run.taskId === null) return undefined
        const taskId = run.taskId
        let stopped = false
        let timer = null

        const tick = async () => {
          let data
          try {
            data = await api('/build/status?taskId=' + encodeURIComponent(taskId))
          } catch (error) {
            if (stopped) return
            if (timer !== null) clearInterval(timer)
            setRun(previous => Object.assign({}, previous, {
              phase: 'failed',
              exitCode: null,
              errorLine: error.message,
              logPath: null,
            }))
            return
          }
          if (stopped) return
          const task = data && data.task ? data.task : null
          if (task === null) return
          if (task.phase === 'running' || task.phase === 'queued') return

          if (timer !== null) clearInterval(timer)
          if (task.phase === 'success') {
            try {
              await openPreview(task.platform)
            } catch (error) {
              if (stopped) return
              setRun(previous => Object.assign({}, previous, { phase: 'failed', exitCode: task.exitCode }))
              setRunError(error)
            }
            return
          }
          setRun(previous => Object.assign({}, previous, {
            phase: 'failed',
            taskId: task.taskId,
            platform: task.platform,
            exitCode: task.exitCode,
            errorLine: task.errorLine,
            logPath: task.logPath,
          }))
          loadState()
        }

        timer = setInterval(tick, POLL_MS)
        tick()
        return () => {
          stopped = true
          if (timer !== null) clearInterval(timer)
        }
      }, [run.phase, run.taskId, openPreview, loadState])

      // -- keep the badge honest while the preview is live ------------------
      // An asset edit starts a build inside the preview server, which the panel
      // cannot observe directly (no cross-origin SSE). Polling the host's own
      // `/state` is what makes the status bar follow those rebuilds; it stops
      // the moment the preview closes.
      useEffect(() => {
        if (view !== 'preview' || run.phase !== 'ready') return undefined
        let stopped = false
        const timer = setInterval(() => {
          if (!stopped) void loadState()
        }, POLL_MS)
        return () => {
          stopped = true
          clearInterval(timer)
        }
      }, [view, run.phase, loadState])

      // -- derived chrome ---------------------------------------------------
      // The panel must never subscribe to the preview server's SSE: the panel is
      // served by the DSH host on its own port while the preview listens on
      // another, so an EventSource would be a cross-origin request that the
      // preview's own guards do not allow. Polling the host's `/state` keeps the
      // badge truthful without that dependency.
      const projectName = state !== null && state.projectName ? state.projectName : null
      const engineVersion = state !== null && state.engine ? state.engine.version : null
      const outputSize = state !== null && state.buildOutput ? state.buildOutput.sizeBytes : null
      const lastBuild = state !== null ? state.lastBuild : null
      const dotClass = run.phase === 'building'
        ? 'cw-dot cw-dot-building'
        : run.phase === 'ready'
          ? 'cw-dot cw-dot-ready'
          : run.phase === 'failed'
            ? 'cw-dot cw-dot-failed'
            : 'cw-dot'
      const busy = run.phase === 'building'

      // One prop bundle for both picker mounts (top-bar strip and empty state).
      // Rebuilt every render on purpose: the callbacks close over the current
      // sid, and the listing is whatever the last /projects answer said.
      const pickerProps = {
        sid,
        projects,
        projectsError,
        picking,
        currentPath: state !== null ? state.project : null,
        onPick: () => pickFolder(sid),
        onChoose: path => chooseProject(path, sid),
        onDismiss: () => setProjectsError(null),
      }

      const elapsed = run.phase === 'building' && run.startedAt > 0
        ? Math.max(0, Math.round((now - run.startedAt) / 1000))
        : 0

      return h(
        'div',
        { className: 'cw-root' },

        // Empty sid is an edge case: the header button only exists in a session.
        sid === null
          ? h('div', { className: 'cw-empty' }, '请打开一个会话后再使用 Cocos 工作台。')
          : null,

        // Top bar ---------------------------------------------------------
        h('div', { className: 'cw-topbar' },
          h('span', { className: 'cw-title' }, projectName === null ? '未选择项目' : projectName),
          // No project: the picker strip below carries the call to action, so
          // the top bar stays one line. With a project: a small 切换 that opens
          // the very same picker, so both routes share one implementation.
          projectName !== null
            ? h('button', {
              className: 'cw-btn cw-btn-sm',
              type: 'button',
              disabled: picking || sid === null,
              'aria-expanded': switching ? 'true' : 'false',
              onClick: () => setSwitching(open => !open),
              title: '切换到工作区里的另一个 Cocos 项目',
            }, switching ? '收起' : '切换')
            : null,
          h('span', { className: 'cw-spacer' }),
          run.phase === 'ready' && run.url
            ? h('a', { className: 'cw-link', href: previewUrlOf(run.url, live), target: '_blank', rel: 'noreferrer' }, '打开预览 ↗')
            : null,
          h('button', {
            className: 'cw-btn cw-btn-primary',
            type: 'button',
            disabled: busy || state === null,
            onClick: startRun,
            title: '构建（如产物过期）并启动预览服务器',
          }, busy ? '构建中…' : (run.phase === 'ready' ? '重新运行' : '▶ 运行')),
          run.phase === 'ready'
            ? h('button', { className: 'cw-btn', type: 'button', onClick: stopPreview, title: '关闭预览服务器' }, '■ 停止')
            : null,
        ),

        // Picker strip: always visible while nothing is selected, and on demand
        // behind 切换 once something is. Both mount the same component, so the
        // two entry points cannot drift apart.
        projectName === null || switching
          ? h('div', { className: 'cw-pick-strip' }, h(ProjectPicker, pickerProps))
          : null,

        // Tabs / preview toggle -------------------------------------------
        view === 'preview'
          ? h('div', { className: 'cw-tabs' },
            h('button', { className: 'cw-tab cw-tab-on', type: 'button', onClick: () => setView('panel') }, '← 返回'),
            h('button', {
              className: 'cw-toggle',
              type: 'button',
              'aria-pressed': live ? 'true' : 'false',
              onClick: () => setLive(on => !on),
              title: '实时：改资源自动重建，并显示虚拟按键的手机壳',
            }, live ? '实时 开' : '实时 关'),
            h('span', { className: 'cw-spacer' }),
            run.url ? h('span', { className: 'cw-hint' }, previewUrlOf(run.url, live)) : null,
          )
          : h('div', { className: 'cw-tabs' },
            h('button', {
              className: tab === 'params' ? 'cw-tab cw-tab-on' : 'cw-tab',
              type: 'button',
              onClick: () => setTab('params'),
            }, '参数'),
            h('button', {
              className: tab === 'assets' ? 'cw-tab cw-tab-on' : 'cw-tab',
              type: 'button',
              onClick: () => setTab('assets'),
            }, '资源'),
          ),

        // Body ------------------------------------------------------------
        view === 'preview' && run.url
          ? h('div', { className: 'cw-body cw-body-flush' },
            h('iframe', {
              className: 'cw-frame',
              // `key` forces a fresh document when the mode changes: the engine
              // reads its touch capability once at module init, so reusing the
              // element would keep whatever it decided on first load.
              key: live ? 'live' : 'plain',
              src: previewUrlOf(run.url, live),
              title: live ? 'Cocos 实时预览' : 'Cocos preview',
              // `allow-same-origin` is load-bearing: without it the frame gets an
              // opaque origin, the engine's canvas comes up 0x0 and `cc` never
              // initialises (measured with headless Edge). Keep it.
              sandbox: 'allow-scripts allow-same-origin allow-forms allow-popups allow-modals',
            }),
          )
          : h('div', { className: 'cw-body' },
            h(ErrorBar, { error: stateError, onDismiss: () => setStateError(null) }),
            h(ErrorBar, { error: runError, onDismiss: () => setRunError(null) }),
            stateError !== null && state === null
              ? h('div', { className: 'cw-empty' }, '工作台数据加载失败，上面的错误说明了原因。')
              : null,
            state === null && stateError === null
              ? h('div', { className: 'cw-empty' }, '加载中…')
              : null,
            state !== null && state.project === null
              ? h(NoProject, {
                state: state,
                picker: pickerProps,
                // Slot standard props, forwarded unchanged: the install guide
                // needs the composer's action face and its two hooks, and the
                // tab body receives them from the slot, not from the plugin's
                // inject list.
                inputActions: props.inputActions,
                useInput: props.useInput,
                useConversation: props.useConversation,
                sessionId: props.sessionId === undefined ? sid : props.sessionId,
              })
              : null,
            state !== null && state.project !== null && tab === 'params'
              ? h(ParamsPage, { state, onChanged: loadState })
              : null,
            state !== null && state.project !== null && tab === 'assets'
              ? h(AssetsPage, { state })
              : null,
            run.phase === 'building'
              ? h('div', { className: 'cw-hint' }, '构建中… 已 ' + elapsed + 's（构建通常需要 18 秒到数分钟）')
              : null,
            run.phase === 'failed'
              ? h(RunFailure, { run })
              : null,
          ),

        // Status bar ------------------------------------------------------
        h('div', { className: 'cw-status' },
          sid !== null ? h('span', { className: 'cw-meta' }, '会话 ' + sid) : null,
          h('span', { className: dotClass, 'aria-hidden': 'true' }),
          h('span', null, run.phase === 'building'
            ? 'building'
            : run.phase === 'ready'
              ? 'ready'
              : run.phase === 'failed'
                ? 'failed'
                : 'idle'),
          h('span', null, '引擎 ' + (engineVersion === null ? '未知' : engineVersion)),
          h('span', null, '产物 ' + formatBytes(outputSize)),
          h('span', null, '上次构建 ' + (lastBuild === null ? '—' : formatDuration(lastBuild.durationMs))),
          lastBuild !== null && lastBuild.exitCode !== null
            ? h('span', null, 'exit ' + lastBuild.exitCode)
            : null,
          run.phase === 'ready' && run.port !== null
            ? h('span', null, '端口 ' + run.port)
            : null,
        ),
      )
    }

    /**
     * The project picker: 「选择文件夹…」 plus the candidates the Host listed.
     *
     * One component serves both entry points — the top bar's 切换 strip when a
     * project is already selected, and the empty state when none is. It renders
     * what the Host answered and never filters, ranks or resolves anything
     * itself: the candidates come from GET /projects, the validation happens in
     * POST /project, and the choice lives in session memory. Nothing here is
     * persisted, so a reload simply asks the Host again.
     */
    function ProjectPicker(props) {
      const listing = props.projects
      const picking = props.picking === true
      const candidates = listing !== null && Array.isArray(listing.projects) ? listing.projects : []
      const reason = listing !== null && typeof listing.reason === 'string' ? listing.reason : null
      const rootSource = listing !== null && typeof listing.rootSource === 'string' ? listing.rootSource : null
      const current = props.currentPath === undefined ? null : props.currentPath
      const count = candidates.length

      return h('div', { className: 'cw-pick' },
        h('div', { className: 'cw-pick-actions' },
          h('button', {
            className: 'cw-btn cw-btn-primary',
            type: 'button',
            disabled: picking || props.sid === null,
            onClick: () => props.onPick(),
            title: '打开系统目录选择器，选一个含 package.json 的 Cocos 项目文件夹',
          }, picking ? '选择中…' : '选择文件夹…'),
          listing === null
            ? h('span', { className: 'cw-hint' }, '正在列出工作区里的项目…')
            : h('span', { className: 'cw-hint' },
              count === 0
                ? '工作区里没有找到 Cocos 项目'
                : '工作区里找到 ' + count + ' 个 Cocos 项目'),
        ),
        h(ErrorBar, { error: props.projectsError, onDismiss: props.onDismiss }),
        // A Host that lists nothing still explains why (no workspace to scan);
        // repeating that inside the hint line above would read as a failure.
        reason === null ? null : h('div', { className: 'cw-hint' }, reason),
        count === 0 ? null : h('div', { className: 'cw-picks' },
          candidates.map(candidate => h('button', {
            key: candidate.path,
            className: 'cw-pick-row',
            type: 'button',
            disabled: picking || candidate.path === current,
            onClick: () => props.onChoose(candidate.path),
            title: candidate.path,
            'data-project-path': candidate.path,
          },
            h('span', { className: 'cw-pick-name' }, candidate.name),
            candidate.version ? h('span', { className: 'cw-pick-ver' }, 'v' + candidate.version) : null,
            h('span', { className: 'cw-pick-path' }, candidate.path),
          )),
        ),
        rootSource === null ? null : h('div', { className: 'cw-hint' },
          // Three provenance cases, three sentences. `none` used to fall into
          // the "宿主默认目录" branch, which told the user the candidates came
          // from a directory that the host had just said it could not name —
          // and the list is empty in that case, so the line was pure noise on
          // top of an empty pane. Say what is actually wrong instead.
          //
          // The parentheses around the chain are load-bearing: `+` binds
          // tighter than `?:`, so without them the truncation note would only
          // ever reach the last branch.
          (rootSource === 'session'
            ? '候选来自本会话的工作目录'
            : rootSource === 'default'
              ? '候选来自宿主默认目录'
              : '无法确定本会话的工作区目录，请用「选择文件夹…」指定')
          + (listing.truncated === true ? '，列表已截断' : '')),
      )
    }

    /**
     * Shown instead of the tabs when `/state` reports no project.
     *
     * A panel that fires every route and paints three red bars because nothing
     * is selected reads as "the workbench is broken". Nothing *is* broken — the
     * profile simply has no `projectPath` — so this says that once, names the
     * three ways to fix it, and leaves the tabs alone.
     */
    // -----------------------------------------------------------------------
    // The install guide: when the environment is incomplete the panel offers to
    // put a ready-to-run prompt into the composer. Design: docs/env-install-guide-design.md
    // section 4 (the prompt) and section 5 (the button and the three delivery tiers).
    // -----------------------------------------------------------------------

    /** Where the product expects both checkouts when nothing else says. */
    const DEFAULT_INSTALL_ROOT = 'D:/DSH-Data/cocos'

    /** The drive letter a path names, or the preferred drive when it names none. */
    function driveOfPath(path) {
      const match = typeof path === 'string' ? /^([A-Za-z]):/.exec(path) : null
      return match === null ? 'D' : match[1].toUpperCase()
    }

    /**
     * The drive the product prefers, derived from the path above so the two can
     * never drift apart.
     */
    const PREFERRED_INSTALL_DRIVE = driveOfPath(DEFAULT_INSTALL_ROOT)

    /**
     * The install root the panel should name.
     *
     * /state may carry an installRoot segment (the doctor reports one); when it
     * does, that is the answer and it wins over the product default, because it
     * is what the resolver will actually probe. When it does not, the panel
     * still has to name somewhere — a button that says "install it" without
     * saying where is not actionable — so it falls back to the product default
     * and reports exists: null rather than pretending to know.
     *
     * `enumerated` is the resolver's own word for "I did not land on the
     * preferred drive by default, I looked". It is carried through untouched
     * and only ever true when /state said so: the fallback above has no answer,
     * and inventing one here would repeat the very bug the resolver is being
     * fixed to stop — a panel that states a drive as if it knew.
     */
    function installRootOf(state) {
      const reported = state && state.installRoot ? state.installRoot : null
      const path = reported !== null && typeof reported.path === 'string' && reported.path !== ''
        ? reported.path
        : null
      if (path === null) {
        return {
          path: DEFAULT_INSTALL_ROOT,
          drive: PREFERRED_INSTALL_DRIVE,
          exists: null,
          enumerated: false,
          reported: false,
        }
      }
      return {
        path: path,
        drive: driveOfPath(path),
        exists: typeof reported.exists === 'boolean' ? reported.exists : null,
        enumerated: reported.enumerated === true,
        reported: true,
      }
    }

    /** Which halves /state reports as unresolved, in the order the prompt names them. */
    function missingHalves(state) {
      const missing = []
      if (!state || !state.cli || state.cli.path === null || state.cli.path === undefined) missing.push('cli')
      if (!state || !state.engine || state.engine.path === null || state.engine.path === undefined) missing.push('engine')
      return missing
    }

    /** The button label says what is missing, so one click is never a surprise. */
    function installButtonLabel(missing) {
      if (missing.length === 1 && missing[0] === 'cli') return '让 agent 补装 cocos-cli'
      if (missing.length === 1 && missing[0] === 'engine') return '让 agent 补装 Engine SDK'
      return '让 agent 安装环境'
    }

    /** One half, named the way the prompt's report section names it. */
    function halfName(half) {
      return half === 'cli' ? 'cocos-cli' : 'Engine SDK'
    }

    /**
     * One half's version/path text, tolerating a half that is absent altogether.
     *
     * `/state` projects `engine` and `cli` as objects, so `state.engine.version`
     * is normally safe. It is not *always* safe: a projection that omits a half,
     * or a resolver that could not even name one, leaves it undefined — and a
     * render-time TypeError blanks the whole tab through the host's slot error
     * boundary instead of showing the empty state. Every read of a half goes
     * through here so a missing half degrades to 「未知」/「—」 and the install
     * guide still renders. `preferred` is the settings echo, which the 参数 tab
     * shows in place of the live probe whenever it carries a value.
     */
    function halfField(preferred, half, field, placeholder) {
      if (preferred && preferred[field]) return preferred[field]
      if (half && half[field]) return half[field]
      return placeholder
    }

    /**
     * The parenthetical after 「安装根」: which drive, whether it exists yet, and
     * — when the resolver had to go looking — why it is that drive.
     *
     * The last part matters because the drive here is not always the preferred
     * one: on a machine with no D: the resolver lands on the first drive that
     * has the directory, and the prompt would otherwise say 「（C 盘）」 with no
     * explanation. A user who reads that and expects D: reads it as a bug. The
     * wording is appended, never substituted, so the drive-and-exists text is
     * literally unchanged for everyone whose preferred drive answered — that
     * majority sees the same characters as before this change.
     *
     * Only `enumerated === true` earns the sentence. `false` covers both "the
     * preferred drive answered" and "the panel never got /state at all"
     * (`reported: false`), and in the second case the panel does not know which
     * drive it is naming, let alone why — saying anything there would be the
     * panel inventing a fact.
     */
    function installRootNote(options) {
      const base = options.exists === false
        ? '（' + options.drive + ' 盘，目前不存在，需要新建'
        : '（' + options.drive + ' 盘'
      // Nothing enumerated: the words above are the whole answer, character for
      // character as they were before this note existed.
      if (options.enumerated !== true) return base + '）'
      // Enumerating means the preferred path did not answer. What that leaves
      // differs by drive and by whether the directory is already there, and the
      // four cases are all reachable, so each says its own thing rather than a
      // sentence that would be half wrong somewhere.
      const switched = String(options.drive).toUpperCase() !== PREFERRED_INSTALL_DRIVE
      const present = options.exists === true
      const preferredName = '首选 ' + PREFERRED_INSTALL_DRIVE + ' 盘'
      let why
      if (switched && present) {
        // Found on another drive: this is that drive.
        why = preferredName + '上没有这个目录，第一个有这个目录的盘就是这里'
      } else if (switched) {
        // The preferred drive is not usable, so the root is a place to create on
        // the first drive that is. This is the common upgrade case: C exists,
        // C:\DSH-Data\cocos does not yet.
        why = preferredName + '不可用，改用第一个存在的盘来新建'
      } else if (present) {
        why = '就是首选位置，目录已经在了'
      } else {
        // Preferred drive still named, and it enumerated: the other drives were
        // walked and none had the directory, so the preferred path stays the
        // place to install into. Saying "本机没有 D 盘" here would be a lie.
        why = '其它盘上也没有这个目录，仍按首选位置来装'
      }
      return base + '；' + why + '）'
    }

    /**
     * The prompt the button hands to the agent.
     *
     * It has to stand on its own: the agent reads this text and nothing else.
     * Everything the design learned the hard way is in here — the archive's top
     * directory is not engine-src so it must be renamed, cocos4 tags carry no
     * "v", the five runtime files are what "built" means, and the engine's own
     * postinstall is not optional. Paths use forward slashes: Windows accepts
     * them and they survive Markdown without escaping.
     */
    function buildInstallPrompt(options) {
      const root = options.installRoot
      const missing = Array.isArray(options.missing) ? options.missing : []
      const rootNote = installRootNote(options)
      const missingLine = missing.length === 0
        ? '当前 CLI 与引擎都已解析到，本提示词可能不需要执行'
        : '当前缺失：' + missing.map(halfName).join('、')
      const lines = [
        '请帮我把 Cocos 的 Engine SDK 和 cocos-cli 装好，并配置给 dsh-cocos-workbench 插件。',
        '',
        '## 目标位置（固定，不要换地方）',
        '- 安装根：' + root + '  ' + rootNote,
        '- CLI：  ' + root + '/cocos-cli-main',
        '- 引擎： ' + root + '/engine-src',
        '',
        '## 开始之前',
        '1. 如果你看不到 cocos_doctor 工具，说明插件工具当前被隐藏了。请让用户先发送 /cocos on，然后继续。不要因此改用其它办法。',
        '2. 先调一次 cocos_doctor 看清现状（缺 CLI 还是缺引擎，或两者都缺）：' + missingLine,
        '3. 磁盘：两个 checkout 合计约 5.2 GB，装完依赖与构建产物约 15 GB。开始前确认目标盘剩余空间不少于 15 GB。',
        '',
        '## 硬约束',
        '- 不要 git clone。用 codeload 下载 zip：更快，不依赖 git 凭据和 SSL 后端。只有 zip 也失败时才退回 git clone，并在最终报告里说明原因。',
        '- 归档格式不限：codeload 的 zip 与 api.github.com 的 tarball 都可以，解压命令不同、结果一样。本机历史上用的是 tar.gz，两种都要会。',
        '- 不要装到 ' + root + ' 之外的任何位置。装完不要在别处留第二份。',
        '- 不要修改用户已有的其它 checkout；不要动安装根里已存在的目录，除非它明显是上次失败留下的半成品（缺 package.json 或缺 dist/cli.js）——那种情况先备份再覆盖。',
        '- 不要用全局 npm 包或 PATH 上的 cocos 启动器代替 checkout。',
        '',
        '## 步骤 1：准备目录',
        '创建 ' + root + '（如果不存在）。',
        '',
        '## 步骤 2：下载 cocos-cli（先落暂存目录，再改名，最后移动）',
        '优先 main 分支：https://codeload.github.com/cocos/cocos-cli/zip/refs/heads/main',
        '2a. 解压到暂存目录 ' + root + '/.staging/ —— 不要直接解压到目标位置。',
        '2b. 看解压出来的顶层目录叫什么，把它改名成 cocos-cli-main（不带版本号、不带 ref 后缀）：',
        '      cocos-cli-main/          （分支 main 的归档，通常已经是这个名字）',
        '      cocos-cli-main-<sha>/    （某些归档会带 commit 后缀，同样改成 cocos-cli-main）',
        '2c. 移动到 ' + root + '/cocos-cli-main，然后删掉 .staging 里的残留。',
        '校验：' + root + '/cocos-cli-main/package.json 存在，且 name 为 "cocos-cli"。',
        '',
        '## 步骤 3：决定引擎版本（以 CLI 的声明为准，不要自己猜）',
        '读 ' + root + '/cocos-cli-main/engine-compatibility.json：',
        '- 存在且含版本策略：按它的策略挑引擎 tag。',
        '- 不存在：用内置策略，稳定版 ~4.0.0；预发布接受 core 4.0.0 且 tag 含 beta。',
        '无论哪种，都从 https://api.github.com/repos/cocos/cocos4/tags 取实际 tag 列表来挑。',
        '注意 cocos4 的 tag 不带 v 前缀（形如 4.0.0-beta.3，不是 v4.0.0-beta.3）。',
        '把选中的 tag 与理由写进最终报告。',
        '',
        '## 步骤 4：下载引擎（这一步改名是必须的，别省）',
        'https://codeload.github.com/cocos/cocos4/zip/refs/tags/<选中的 tag>',
        '4a. 解压到暂存目录 ' + root + '/.staging/。',
        '4b. 归档的顶层目录叫 cocos4-<tag>（实测 4.0.0-beta.2 的 tarball 顶层就是 cocos4-4.0.0-beta.2/），',
        '    不是 engine-src。把它改名成 engine-src。',
        '4c. 移动到 ' + root + '/engine-src，然后删掉 .staging 里的残留。',
        '校验：' + root + '/engine-src/package.json 存在，name 为 "cocos-creator"，version 是字符串。',
        '如果最终路径是 ' + root + '/cocos4-<tag>，说明漏了 4b——插件只认 engine-src 这个名字。',
        '',
        '## 步骤 5：装依赖并构建（两个目录都要）',
        'cocos-cli-main：npm install，然后 npm run build，产出必须是 dist/cli.js（文件）。',
        'engine-src：npm install，然后 npm run build。',
        '  engine 的 npm install 会跑 postinstall（含 build:declaration），可能很久；',
        '  构建耗内存，必要时加 NODE_OPTIONS=--max-old-space-size=8192。',
        '  产出必须是这五个文件：',
        '    bin/.cache/dev-cli/editor/loader.js',
        '    bin/.editor/web-adapter.js',
        '    bin/.editor/engine-adapter.js',
        '    bin/.declarations/cc.d.ts',
        '    bin/.declarations/cc.editor.d.ts',
        '如果构建后仍缺文件，先试插件给的两条修复命令：',
        '  - 在 cocos-cli-main 里跑 npm run compiler:engine',
        '  - 在 engine-src 里跑 npm run build:declaration',
        '',
        '### 步骤 5.1：三个容易静默失败的检查（都按产物判定，不看退出码）',
        '',
        '1. 平台资产：' + root + '/cocos-cli-main/dist/core/builder/platforms/web-mobile/package.json 必须存在。',
        '   缺失 → 在 cocos-cli-main 跑 npm run build:platform-views（npm run build 会先清空 dist，',
        '   中途失败就留下这个状态，之后所有构建报 "Unsupported platform web-mobile for build command!"）。',
        '2. 声明产物：' + root + '/engine-src/bin/.declarations/cc.d.ts 与 cc.editor.d.ts 必须存在。',
        '   缺失但 npm 退出码是 0 → 说明声明打包器吞了错（它只 console.error），重跑',
        '   npm run build:declaration 并看 stderr。',
        '3. native/external：只有要编原生时才需要。codeload zip 不含 submodule，',
        '   ' + root + '/engine-src/native/external/ 会只剩 emscripten 一项。',
        '   不要用 npm run update:native-external：native/external-config.json 只有 from.checkout',
        '   没有 version，脚本会拿 tags/undefined 去 git rev-parse，且仓库地址是 SSH 的',
        '   git@github.com:cocos-creator/cocos2d-x-lite-external.git。正确做法是从',
        '   cocos-engine-external 的 v4.0.0-10 tag 手动解压到 native/external/。',
        '   web-mobile 不需要它，不要为它阻塞安装。',
        '',
        '## 步骤 6：告诉 CLI 引擎在哪',
        '写 ' + root + '/cocos-cli-main/config.local.json，内容：{ "enginePath": "../engine-src" }',
        '（相对 cocos-cli-main 解析，不要写绝对路径。）',
        '',
        '## 步骤 7：把两个路径告诉插件',
        '插件按这个顺序找路径，先命中的赢：',
        '  1. 工具参数里显式给的 cliPath / enginePath；',
        '  2. 环境变量 COCOS_CLI_PATH / COCOS_CLI_HOME / COCOS_ENGINE_PATH；',
        '  3. <profile>/cocos-env.local.json —— cocos_configure_env 写的本地覆盖，只在它记录的 shadow 与 patch 行仍然一致时生效；',
        '  4. <profile>/cordis.patch.yml 里 id: cocos4 那行的 cliPath / enginePath；手改这一行，第 3 级的覆盖会立刻作废并被删除；',
        '  5. 项目设置 settings/cocos.config.json 的 engineSdk.path（只影响引擎）；',
        '  6. 固定安装根 ' + root + '；',
        '  7. cocos-cli-main/config.local.json 的 enginePath（只影响引擎）；',
        '  8. 用户级约定 <home>/cocos-cli（只影响 CLI）。',
        '装到固定安装根时这一步通常可以跳过：插件会自己去 ' + root + ' 找。只有你换了位置才必须配。',
        '如果换了数据根，设环境变量 DSH_DATA_ROOT 指向新的 DSH-Data 父目录，插件会改去 <DSH_DATA_ROOT>/DSH-Data/cocos 找。',
        '- 要配就调 cocos_configure_env，一次传两个路径：{ "cliPath": ..., "enginePath": ... }。它会先校验两个路径，再写 patch 行与 cocos-env.local.json 两个文件，并在同一次调用里返回新的探测结果；某个值传 null 表示清除它。',
        '- 如果它返回 ok:false，把 message 与 validated 里的原因原样写进报告，不要自己去改 YAML，也不要反复重试。',
        '',
        '## 步骤 8：复验',
        '调 cocos_doctor，确认这四项：ok = true、cliSource / engineSource 不为 null、requiredFilesPass = true、compatibilityPassed = true。',
        '只有 warning 里出现 engine-sdk.json 缺失是正常的（引擎 checkout 不带这个文件）。',
        '',
        '## 失败时',
        '- 只汇报事实，不要反复重试同一件事超过两次。',
        '- 报告里必须给出：卡在哪一步、原始错误输出的关键行、已经完成了哪些步骤、目标路径上现在有什么。',
        '- 不要为了让它跑起来而改插件源码，或改 profile 里的其它配置。',
        '',
        '## 完成后请报告',
        '1. 引擎 tag 与选择理由；CLI 用的是 main 还是某个 tag。',
        '2. 两个目录的最终绝对路径与各自 package.json 的 version。',
        '3. 构建是否成功、五个产物文件是否都在。',
        '4. cocos_doctor 的 ok / cliSource / engineSource / requiredFilesPass / compatibilityPassed / warnings。',
        '5. 总耗时与占用空间。',
      ]
      return lines.join('\n')
    }

    /** Write to the clipboard, reporting success instead of throwing. */
    async function copyText(text) {
      try {
        if (typeof navigator === 'undefined' || !navigator.clipboard) return false
        if (typeof navigator.clipboard.writeText !== 'function') return false
        await navigator.clipboard.writeText(text)
        return true
      } catch (error) {
        return false
      }
    }

    /** Clipboard fallback: one call, one outcome, never a throw. */
    async function copyOutcome(text, copy, reason) {
      let copied = false
      try {
        copied = typeof copy === 'function' ? (await copy(text)) === true : false
      } catch (error) {
        copied = false
      }
      return { outcome: copied ? 'copied' : 'failed', reason: reason, copied: copied }
    }

    /**
     * Put the prompt where the user can see it, in three tiers, and never throw.
     *
     * setDraft replaces the whole draft and is not guarded by the submit phase,
     * so it is used only when the composer is plain and empty: a half-written
     * message belongs to the user, and a draft written during a submission is
     * the one commitDraft drops. Everything else degrades —
     * requestDraftInitialization keeps an existing draft, the clipboard always
     * answers. Nothing here calls submit(): sending stays the user's decision.
     */
    async function deliverInstallPrompt(options) {
      const text = options.text
      const inputActions = options.inputActions === undefined ? null : options.inputActions
      const phase = typeof options.phase === 'string' ? options.phase : 'plain'
      const draft = typeof options.draft === 'string' ? options.draft : ''

      if (inputActions !== null && typeof inputActions.setDraft === 'function') {
        if (phase !== 'plain') return copyOutcome(text, options.copy, 'busy')
        if (draft.trim() !== '') return copyOutcome(text, options.copy, 'draft-exists')
        inputActions.setDraft(text)
        return { outcome: 'applied', reason: 'set-draft', copied: false }
      }

      if (typeof options.requestDraftInitialization === 'function') {
        try {
          const result = await options.requestDraftInitialization(text)
          if (result === 'applied') return { outcome: 'applied', reason: 'request-draft', copied: false }
        } catch (error) {
          /* fall through to the clipboard */
        }
      }

      return copyOutcome(text, options.copy, 'no-input-actions')
    }

    /**
     * The tier-2 writer, or null when this host does not expose one.
     *
     * requestDraftInitialization needs a session binding, which lives on the
     * sessions service. That service is not in the plugin's inject list and the
     * inject list stays as it is, so it is read defensively off the captured
     * context: a Host without it simply skips this tier.
     */
    function requestInitializationOf(conversation, sessionId) {
      try {
        const input = conversation && conversation.input ? conversation.input : null
        if (input === null || typeof input.requestDraftInitialization !== 'function') return null
        if (sessionId === null || sessionId === undefined) return null
        const sessions = hostContext && typeof hostContext.get === 'function' ? hostContext.get('sessions') : null
        const binding = sessions && typeof sessions.binding === 'function' ? sessions.binding(sessionId) : null
        if (binding === null || binding === undefined) return null
        return (text) => input.requestDraftInitialization(binding, { prompt: text, whenDraftExists: 'keep' })
      } catch (error) {
        return null
      }
    }

    // Selectors live at module scope: a fresh closure per render would tear the
    // store subscription down and rebuild it on every keystroke.
    function selectPhase(input) { return input && typeof input.phase === 'string' ? input.phase : 'plain' }
    function selectDraft(input) { return input && typeof input.draft === 'string' ? input.draft : '' }
    // `SnapshotSelectorHook<T> = <S>(sel: (s: T) => S, eq?) => S` — the selector is
    // mandatory. Calling the hook without one throws `selector is not a function`
    // from useSyncExternalStoreWithSelector, so the identity selector is declared
    // here rather than built per render (a fresh closure would tear the
    // subscription down; `Object.is` on the snapshot itself is what we want).
    function selectConversation(snapshot) { return snapshot }

    /**
     * "Let an agent install it": the button, its state machine and the prompt.
     *
     * Rendered only while /state reports a missing half, and only inside the
     * environment fieldset. It owns no route — the prompt is built here, so the
     * panel works against a Host that has no install endpoint at all.
     */
    function InstallPrompt(props) {
      const state = props.state
      const inputActions = props.inputActions === undefined ? null : props.inputActions
      const readInput = props.useInput
      const readConversation = props.useConversation
      const sessionId = props.sessionId === undefined ? null : props.sessionId
      // Two fixed call sites: the host's hook identity is stable for the life of
      // the mounted slot, so the hook order cannot change between renders.
      const phase = typeof readInput === 'function' ? readInput(selectPhase) : 'plain'
      const draft = typeof readInput === 'function' ? readInput(selectDraft) : ''
      const conversation = typeof readConversation === 'function' ? readConversation(selectConversation) : null

      const [status, setStatus] = useState('idle') // idle | loading | ready | copied | error
      const [message, setMessage] = useState(null)
      const [error, setError] = useState(null)
      const [prompt, setPrompt] = useState(null)

      const missing = missingHalves(state)
      const root = installRootOf(state)
      const missingKey = missing.join(',')

      // ready is a confirmation, not a mode: fall back to idle so the button can
      // be used again without a reload.
      useEffect(() => {
        if (status !== 'ready') return undefined
        const timer = setTimeout(() => setStatus('idle'), 2000)
        return () => clearTimeout(timer)
      }, [status])

      const onInstall = useCallback(async () => {
        setStatus('loading')
        setError(null)
        setMessage(null)
        try {
          const text = buildInstallPrompt({
            installRoot: root.path,
            drive: root.drive,
            exists: root.exists,
            enumerated: root.enumerated,
            missing: missingKey === '' ? [] : missingKey.split(','),
          })
          setPrompt(text)
          const result = await deliverInstallPrompt({
            text: text,
            inputActions: inputActions,
            phase: phase,
            draft: draft,
            requestDraftInitialization: requestInitializationOf(conversation, sessionId),
            copy: copyText,
          })
          if (result.outcome === 'applied') {
            setStatus('ready')
            setMessage('可以编辑后发送。')
          } else if (result.outcome === 'copied') {
            setStatus('copied')
            setMessage(result.reason === 'draft-exists'
              ? '输入框已有内容，没有覆盖它：提示词已复制到剪贴板，请自行粘贴。'
              : '提示词已复制到剪贴板，请粘贴到输入框并发送。')
          } else {
            setStatus('error')
            setMessage('提示词已生成，见下方。')
            setError(apiError(
              'install.copy-failed',
              '提示词已经生成，但没能写进输入框，也没能复制到剪贴板。',
              '可以点「复制提示词」重试，或手动选中下面的文字复制。',
              0,
            ))
          }
        } catch (failure) {
          setStatus('error')
          setError(apiError(
            'install.prompt-failed',
            '生成安装提示词时出错：' + (failure && failure.message ? failure.message : String(failure)),
            '可以重试一次；如果一直失败，把这条错误告诉插件的维护者。',
            0,
          ))
        }
      }, [conversation, draft, inputActions, missingKey, phase, root.drive, root.exists, root.path, sessionId])

      const label = status === 'loading'
        ? '正在生成…'
        : status === 'ready'
          ? '已填入输入框'
          : installButtonLabel(missing)

      // `reported` is the difference between "the panel knows where the resolver
      // will look" and "the panel is quoting the product default because /state
      // did not carry a root". Only the first one is a location the agent may
      // install into without a second thought, so the two read differently.
      const rootSentence = root.reported
        ? '可以让 agent 帮你装到 ' + root.path + '：'
        : '可以让 agent 帮你装到 ' + root.path + '（面板没拿到 /state 的安装根，这里显示的是产品默认值）：'

      return h('div', { style: { marginTop: '12px' } },
        h('div', { className: 'cw-hint', style: { marginBottom: '6px' } },
          (missing.length === 2
            ? '没有探测到 Engine SDK 和 cocos-cli。'
            : '没有探测到 ' + halfName(missing[0]) + '。')
          + rootSentence),
        h('div', { className: 'cw-row', style: { marginBottom: '0' } },
          h('button', {
            className: 'cw-btn cw-btn-primary',
            type: 'button',
            disabled: status === 'loading' || status === 'ready',
            onClick: onInstall,
            'data-install-prompt': 'true',
            title: '生成安装步骤填进输入框，不会自动发送',
          }, label),
          status === 'error' && prompt !== null
            ? h('button', {
              className: 'cw-btn cw-btn-sm',
              type: 'button',
              onClick: () => { copyText(prompt) },
            }, '复制提示词')
            : null,
          message !== null ? h('span', { className: 'cw-hint' }, message) : null,
        ),
        h(ErrorBar, {
          error: error,
          onDismiss: () => { setError(null); setStatus('idle') },
        }),
      )
    }

    function NoProject(props) {
      const state = props.state
      // Computed once and reused: the guide sentence, the legend and whether the
      // install offer appears all key off the same answer, and reading it three
      // times risks the three disagreeing.
      const missing = missingHalves(state)
      const root = installRootOf(state)
      const environmentHint = missing.length === 0
        // Both halves resolved: the original sentence, unchanged.
        ? '引擎和 CLI 已经探测到了（见下方只读信息），项目还差一步：'
        // Nothing detected at all: this is the deleted/never-installed
        // environment. Saying "already detected" here would be a lie, and the
        // install root is the one fact the user needs to act on.
        : missing.length === 2
          ? '未检测到 Cocos 环境：Engine SDK 和 cocos-cli 都没有探测到，安装根是 ' + root.path + '。让 agent 装好之后，项目还差一步：'
          : '未检测到 ' + halfName(missing[0]) + '，安装根是 ' + root.path + '。让 agent 装好之后，项目还差一步：'
      return h('div', null,
        h('div', { className: 'cw-empty', style: { paddingBottom: '4px' } },
          '这个 DSH profile 还没有选定 Cocos 项目，所以工作台没有东西可显示。'),
        // The picker first: it is the one action that needs no typing and no
        // model round-trip, so it belongs above the three manual routes.
        props.picker === undefined
          ? null
          : h('div', { style: { margin: '0 0 14px' } }, h(ProjectPicker, props.picker)),
        h('div', { className: 'cw-hint', style: { marginBottom: '12px' } }, environmentHint),
        h('ol', { className: 'cw-hint', style: { margin: '0 0 12px 18px', lineHeight: '1.9' } },
          h('li', null, '让模型调用 ',
            h('code', null, 'cocos_create'),
            ' 新建一个项目——它会成为本会话的默认项目；'),
          h('li', null, '或者在这个 profile 的 ',
            h('code', null, 'cordis.patch.yml'),
            ' 里给 ',
            h('code', null, 'id: cocos4'),
            ' 加上 ',
            h('code', null, 'projectPath: <项目绝对路径>'),
            '；'),
          h('li', null, '或者直接告诉我项目路径，我会带着 ',
            h('code', null, 'project'),
            ' 参数调用各个工具。'),
        ),
        h('fieldset', { className: 'cw-fieldset' },
          // "已探测到的环境" is only true once something was detected; with a
          // half missing this block also carries the "not found" rows.
          h('legend', { className: 'cw-legend' },
            missing.length === 0 ? '已探测到的环境' : '环境探测结果'),
          h('div', { className: 'cw-kv' },
            h('span', { className: 'cw-kv-k' }, '引擎'),
            h('span', { className: 'cw-kv-v' },
              halfField(null, state.engine, 'version', '未知') + ' · '
              + halfField(null, state.engine, 'path', '—')),
            h('span', { className: 'cw-kv-k' }, 'CLI'),
            h('span', { className: 'cw-kv-v' },
              halfField(null, state.cli, 'version', '未知') + ' · '
              + halfField(null, state.cli, 'path', '—')),
            h('span', { className: 'cw-kv-k' }, '默认平台'),
            h('span', { className: 'cw-kv-v' }, state.platform),
          ),
          // The install guide appears only while a half is missing: with both
          // resolved there is nothing to install and the offer would be noise.
          missing.length === 0
            ? null
            : h(InstallPrompt, {
              state: state,
              inputActions: props.inputActions,
              useInput: props.useInput,
              useConversation: props.useConversation,
              sessionId: props.sessionId,
            }),
        ),
      )
    }

    /** The failed-run card: exit code, the log's own error line, and the log. */
    function RunFailure(props) {      const run = props.run
      const [log, setLog] = useState(null)
      const [logError, setLogError] = useState(null)
      const [open, setOpen] = useState(false)

      const loadLog = useCallback(async () => {
        if (run.taskId === null) return
        setLogError(null)
        try {
          const data = await api('/build/log?taskId=' + encodeURIComponent(run.taskId) + '&tail=200')
          setLog(data)
          setOpen(true)
        } catch (error) {
          setLogError(error)
          setOpen(true)
        }
      }, [run.taskId])

      return h('div', { className: 'cw-err' },
        h('div', null,
          h('span', { className: 'cw-err-code' }, 'build.failed'),
          h('span', null, run.errorLine === null ? '构建失败。' : run.errorLine),
        ),
        h('div', { className: 'cw-err-hint' },
          'exitCode ' + (run.exitCode === null ? '—' : run.exitCode)
          + (run.logPath === null ? '（本次构建没有留下日志）' : ' · 日志 ' + run.logPath),
        ),
        run.taskId !== null
          ? h('div', { className: 'cw-err-hint' },
            h('button', { className: 'cw-btn cw-btn-sm', type: 'button', onClick: loadLog },
              open ? '刷新日志' : '查看日志'),
          )
          : null,
        h(ErrorBar, { error: logError }),
        open && log !== null
          ? h('pre', { className: 'cw-mono' }, log.lines.length === 0 ? '（日志为空）' : log.lines.join('\n'))
          : null,
      )
    }

    // -----------------------------------------------------------------------
    // The 参数 tab.
    // -----------------------------------------------------------------------

    /** Read the editable values out of a `/settings` payload. */
    function formFrom(settings) {
      return {
        width: settings && settings.designResolution ? String(settings.designResolution.width) : '',
        height: settings && settings.designResolution ? String(settings.designResolution.height) : '',
        platform: settings && typeof settings.platform === 'string' ? settings.platform : '',
        debug: settings !== null && settings !== undefined && settings.debug === true,
      }
    }

    /** The 参数 tab: two numbers, one platform, one switch, plus the read-only block. */
    function ParamsPage(props) {
      const state = props.state
      const [settings, setSettings] = useState(null)
      const [form, setForm] = useState(formFrom(null))
      const [loading, setLoading] = useState(true)
      const [error, setError] = useState(null)
      const [saving, setSaving] = useState(false)
      const [savedNote, setSavedNote] = useState(null)

      const loadSettings = useCallback(async () => {
        setLoading(true)
        try {
          const data = await api('/settings')
          setSettings(data)
          setForm(formFrom(data))
          setError(null)
        } catch (failure) {
          setError(failure)
        } finally {
          setLoading(false)
        }
      }, [])

      useEffect(() => {
        loadSettings()
      }, [loadSettings])

      const save = useCallback(async () => {
        setSaving(true)
        setError(null)
        setSavedNote(null)
        const width = Number(form.width)
        const height = Number(form.height)
        const body = { platform: form.platform, debug: form.debug }
        // Only send the resolution when both fields are usable numbers: sending
        // `NaN` would turn a typo into a `settings.invalid` the user cannot see
        // the source of.
        if (isFinite(width) && isFinite(height) && form.width !== '' && form.height !== '') {
          body.designResolution = { width, height }
        }
        try {
          const data = await api('/settings', { method: 'POST', body })
          setSavedNote(
            '已保存'
            + (data.backupPath === null ? '（仅会话状态）' : '（备份 ' + data.backupPath + '）')
            + (data.warning ? ' · ' + data.warning : ''),
          )
          await loadSettings()
          if (props.onChanged) props.onChanged()
        } catch (failure) {
          setError(failure)
        } finally {
          setSaving(false)
        }
      }, [form, loadSettings, props])

      const reset = useCallback(() => {
        // 「恢复默认」 reloads the values stored on disk instead of writing any:
        // the plugin has no business overwriting a project's resolution on a
        // button the user pressed to undo a typo.
        setSavedNote(null)
        loadSettings()
      }, [loadSettings])

      const platforms = settings !== null && Array.isArray(settings.platforms) && settings.platforms.length > 0
        ? settings.platforms
        : (state !== null && Array.isArray(state.platforms) ? state.platforms : [])
      const readOnly = settings !== null ? settings.readOnly : null
      const lastBuild = readOnly !== null ? readOnly.lastBuild : null

      return h('div', null,
        h(ErrorBar, { error, onDismiss: () => setError(null) }),
        savedNote !== null ? h('div', { className: 'cw-hint', style: { marginBottom: '10px' } }, savedNote) : null,

        h('fieldset', { className: 'cw-fieldset' },
          h('legend', { className: 'cw-legend' }, '可修改'),
          h('div', { className: 'cw-row' },
            h('span', { className: 'cw-label' }, '设计分辨率'),
            h('input', {
              className: 'cw-input',
              type: 'number',
              min: 320,
              max: 7680,
              step: 1,
              value: form.width,
              disabled: loading || saving,
              'aria-label': '设计分辨率宽',
              onChange: event => setForm(Object.assign({}, form, { width: event.target.value })),
            }),
            h('span', { className: 'cw-hint' }, '×'),
            h('input', {
              className: 'cw-input',
              type: 'number',
              min: 320,
              max: 7680,
              step: 1,
              value: form.height,
              disabled: loading || saving,
              'aria-label': '设计分辨率高',
              onChange: event => setForm(Object.assign({}, form, { height: event.target.value })),
            }),
            h('span', { className: 'cw-hint' }, '320–7680，写入 settings/v2/packages/project.json'),
          ),
          h('div', { className: 'cw-row' },
            h('span', { className: 'cw-label' }, '构建平台'),
            h('select', {
              className: 'cw-select',
              value: form.platform,
              disabled: loading || saving,
              'aria-label': '构建平台',
              onChange: event => setForm(Object.assign({}, form, { platform: event.target.value })),
            }, platforms.map(id => h('option', { key: id, value: id }, id))),
            h('label', { className: 'cw-label', style: { minWidth: 'auto', marginLeft: '12px' } },
              h('input', {
                type: 'checkbox',
                checked: form.debug,
                disabled: loading || saving,
                onChange: event => setForm(Object.assign({}, form, { debug: event.target.checked })),
              }),
              'debug 构建',
            ),
          ),
          h('div', { className: 'cw-row' },
            h('button', {
              className: 'cw-btn cw-btn-primary',
              type: 'button',
              disabled: loading || saving || settings === null,
              onClick: save,
            }, saving ? '保存中…' : '保存'),
            h('button', {
              className: 'cw-btn',
              type: 'button',
              disabled: loading || saving,
              onClick: reset,
              title: '重新读取磁盘上的当前值（不写入）',
            }, '恢复默认'),
            settings !== null
              ? h('span', { className: 'cw-hint' }, settings.file)
              : null,
          ),
        ),

        h('fieldset', { className: 'cw-fieldset' },
          h('legend', { className: 'cw-legend' }, '只读'),
          h('div', { className: 'cw-kv' },
            h('span', { className: 'cw-kv-k' }, '项目'),
            h('span', { className: 'cw-kv-v' }, state.project === null ? '未选择' : state.project),
            h('span', { className: 'cw-kv-k' }, '引擎'),
            h('span', { className: 'cw-kv-v' },
              halfField(readOnly && readOnly.engine, state.engine, 'version', '未知') + ' · '
              + halfField(readOnly && readOnly.engine, state.engine, 'path', '—')),
            h('span', { className: 'cw-kv-k' }, 'CLI'),
            h('span', { className: 'cw-kv-v' },
              halfField(readOnly && readOnly.cli, state.cli, 'version', '未知') + ' · '
              + halfField(readOnly && readOnly.cli, state.cli, 'path', '—')),
            h('span', { className: 'cw-kv-k' }, 'Node'),
            h('span', { className: 'cw-kv-v' },
              // The settings echo's own Node report. Guarded for absence rather
              // than truthiness: `abi: 0` is a real value the resolver emits when
              // the binary could not be executed, and it must still read as 0.
              readOnly === null || !readOnly.node
                ? '—'
                : readOnly.node.version + '（ABI ' + readOnly.node.abi + '）'),
            h('span', { className: 'cw-kv-k' }, '上次构建'),
            h('span', { className: 'cw-kv-v' },
              lastBuild === null
                ? '本次会话还没有构建'
                : formatDuration(lastBuild.durationMs)
                + ' · ' + formatBytes(lastBuild.sizeBytes)
                + ' · exit ' + (lastBuild.exitCode === null ? '—' : lastBuild.exitCode)
                + ' · ' + formatTime(state.lastBuild ? state.lastBuild.startedAt : 0)),
          ),
        ),
      )
    }

    // -----------------------------------------------------------------------
    // The 资源 tab.
    // -----------------------------------------------------------------------

    /** Root of the tree, relative to the project. */
    const ASSETS_ROOT = 'assets'

    /** The 资源 tab: an expandable tree plus a thumbnail pane. */
    function AssetsPage(props) {
      const project = props.state && props.state.project ? props.state.project : null
      const [dirs, setDirs] = useState({})
      const [expanded, setExpanded] = useState({ [ASSETS_ROOT]: true })
      const [selected, setSelected] = useState(null)

      const loadDir = useCallback(async path => {
        setDirs(previous => Object.assign({}, previous, { [path]: { loading: true, listing: null, error: null } }))
        try {
          const suffix = project ? '&project=' + encodeURIComponent(project) : ''
          const listing = await api('/assets?path=' + encodeURIComponent(path) + suffix)
          setDirs(previous => Object.assign({}, previous, { [path]: { loading: false, listing, error: null } }))
        } catch (error) {
          setDirs(previous => Object.assign({}, previous, { [path]: { loading: false, listing: null, error } }))
        }
      }, [project])

      useEffect(() => {
        loadDir(ASSETS_ROOT)
      }, [loadDir])

      const toggle = useCallback(path => {
        setExpanded(previous => {
          const next = Object.assign({}, previous)
          if (next[path]) {
            delete next[path]
          } else {
            next[path] = true
            const known = dirs[path]
            if (known === undefined || known.listing === null) loadDir(path)
          }
          return next
        })
      }, [dirs, loadDir])

      /** One directory level, plus its expanded children. */
      const renderDir = (path, depth) => {
        const entry = dirs[path]
        const rows = []
        if (entry === undefined || (entry.loading && entry.listing === null)) {
          rows.push(h('div', { key: path + ':loading', className: 'cw-empty', style: { paddingLeft: (depth * 14 + 18) + 'px' } }, '加载中…'))
          return rows
        }
        if (entry.error !== null) {
          rows.push(h('div', { key: path + ':error', style: { paddingLeft: (depth * 14 + 18) + 'px' } },
            h(ErrorBar, { error: entry.error })))
          return rows
        }
        const listing = entry.listing
        if (listing.entries.length === 0) {
          rows.push(h('div', { key: path + ':empty', className: 'cw-empty', style: { paddingLeft: (depth * 14 + 18) + 'px' } }, '（空目录）'))
        }
        for (const node of listing.entries) {
          const isDir = node.kind === 'dir'
          const open = isDir && expanded[node.path] === true
          rows.push(h('div', {
            key: node.path,
            className: isDir ? 'cw-node cw-node-dir' : 'cw-node',
            style: { paddingLeft: (depth * 14 + 6) + 'px' },
            onClick: isDir
              ? () => toggle(node.path)
              : () => setSelected(node),
            title: node.path,
          },
          h('span', { className: 'cw-caret' }, isDir ? (open ? '▾' : '▸') : ''),
          h('span', { className: 'cw-node-name' }, node.name),
          node.meta !== undefined
            ? h('span', { className: 'cw-tag' }, node.meta.importer)
            : null,
          node.meta !== undefined
            ? h('span', { className: 'cw-meta' }, node.meta.uuid.slice(0, 8))
            : null,
          node.kind === 'file'
            ? h('span', { className: 'cw-node-size' }, formatBytes(node.size))
            : null,
          node.mtimeMs !== undefined
            ? h('span', { className: 'cw-node-size' }, formatTime(node.mtimeMs))
            : null,
          ))
          if (isDir && open) rows.push(...renderDir(node.path, depth + 1))
        }
        if (listing.truncated) {
          rows.push(h('div', { key: path + ':truncated', className: 'cw-empty', style: { paddingLeft: (depth * 14 + 18) + 'px' } },
            '目录过大，只列出了一部分。'))
        }
        return rows
      }

      return h('div', { className: 'cw-split' },
        h('div', { className: 'cw-split-tree' },
          h('div', { className: 'cw-row', style: { padding: '0 0 8px' } },
            h('span', { className: 'cw-hint' }, '项目 assets/（只读：不重命名、不删除、不导入）'),
            h('span', { className: 'cw-spacer' }),
            h('button', {
              className: 'cw-btn cw-btn-sm',
              type: 'button',
              onClick: () => {
                setDirs({})
                setExpanded({ [ASSETS_ROOT]: true })
                loadDir(ASSETS_ROOT)
              },
            }, '刷新'),
          ),
          h('div', { className: 'cw-tree' }, renderDir(ASSETS_ROOT, 0)),
        ),
        h('div', { className: 'cw-split-preview' },
          selected === null
            ? h('div', { className: 'cw-empty' }, '选一个文件看详情；图片会显示缩略图。')
            : h('div', null,
              h('div', { className: 'cw-kv' },
                h('span', { className: 'cw-kv-k' }, '名称'),
                h('span', { className: 'cw-kv-v' }, selected.name),
                h('span', { className: 'cw-kv-k' }, '路径'),
                h('span', { className: 'cw-kv-v' }, selected.path),
                h('span', { className: 'cw-kv-k' }, '大小'),
                h('span', { className: 'cw-kv-v' }, formatBytes(selected.size)),
                h('span', { className: 'cw-kv-k' }, '修改'),
                h('span', { className: 'cw-kv-v' }, formatTime(selected.mtimeMs)),
                selected.meta !== undefined
                  ? h('span', { className: 'cw-kv-k' }, 'uuid')
                  : null,
                selected.meta !== undefined
                  ? h('span', { className: 'cw-kv-v' }, selected.meta.uuid)
                  : null,
                selected.meta !== undefined
                  ? h('span', { className: 'cw-kv-k' }, 'importer')
                  : null,
                selected.meta !== undefined
                  ? h('span', { className: 'cw-kv-v' }, selected.meta.importer + (selected.meta.imported ? '（已导入）' : '（未导入）'))
                  : null,
              ),
              isImageExtension(selected.ext)
                ? h('img', { className: 'cw-thumb', src: rawAssetUrl(selected.path, project), alt: selected.name })
                : null,
            ),
        ),
      )
    }

    // -----------------------------------------------------------------------
    // The plugin face.
    // -----------------------------------------------------------------------

    /** Services this browser half needs before `apply` runs. */
    const inject = ['slots', 'locale', 'sidebarRight', 'sidebarRightTabs', 'uiWorkspace']

    /** Locale lookup with literals as the fallback, so first paint needs no dictionary. */
    function makeT(ctx) {
      let bound = null
      try { bound = ctx.locale && typeof ctx.locale.bind === 'function' ? ctx.locale.bind(NS) : null } catch (error) { bound = null }
      return (key) => {
        let text = ''
        try { text = bound ? bound(key) : '' } catch (error) { text = '' }
        if (!text || text === key || text === NS + '.' + key) text = COPY[key] || key
        return text
      }
    }

    /**
     * The component the host actually mounts: the page inside our own boundary.
     *
     * Registered instead of `WorkbenchPage` so that a throw anywhere in the page
     * subtree — including inside a child that only mounts when the environment is
     * missing — is caught before the host's slot boundary can blank the pane.
     */
    function WorkbenchTab(props) {
      return h(WorkbenchBoundary, null, h(WorkbenchPage, props))
    }

    /** Register the right-sidebar tab and its body. The entry lives only in the
     * right sidebar (tab list + guide card); there is no conversation title-bar
     * button by design. */
    function apply(ctx) {
      // Hand the context to the tab body, which cannot receive it as a prop.
      // `uiWorkspace` is only needed by the project picker, and reading it
      // defensively keeps a host without that service from breaking the tab.
      hostContext = ctx

      try {
        installStyles()
      } catch (error) {
        /* cosmetic only */
      }

      const t = makeT(ctx)
      try { ctx.effect(() => ctx.locale.register(NS, { zh: COPY, en: COPY }), 'dsh-cocos-workbench: copy') } catch (error) {
        console.warn('[dsh-cocos-workbench] locale registration failed:', error)
      }

      try {
        ctx.effect(() => ctx.sidebarRightTabs.register({
          id: TAB_ID,
          kind: KIND,
          title: () => t('tabTitle'),
          keepMounted: true,
          guide: [{
            id: 'open',
            order: 30,
            title: () => t('guideTitle'),
            description: () => t('guideDesc'),
            icon: PanelIcon,
          }],
        }), 'dsh-cocos-workbench: tab type')
      } catch (error) {
        console.error('[dsh-cocos-workbench] workbench tab failed to register:', error)
      }

      try {
        ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab',
          key: TAB_ID,
          locale: NS,
          inject: (sessionId) => ({ sid: sessionId, t }),
        }, WorkbenchTab)), 'dsh-cocos-workbench: tab body')
      } catch (error) {
        console.error('[dsh-cocos-workbench] workbench tab body failed to register:', error)
      }

    }

    return { inject, apply }
  },
})
