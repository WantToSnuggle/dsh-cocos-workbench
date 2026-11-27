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
              ? h(NoProject, { state, picker: pickerProps })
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
    function NoProject(props) {
      const state = props.state
      return h('div', null,
        h('div', { className: 'cw-empty', style: { paddingBottom: '4px' } },
          '这个 DSH profile 还没有选定 Cocos 项目，所以工作台没有东西可显示。'),
        // The picker first: it is the one action that needs no typing and no
        // model round-trip, so it belongs above the three manual routes.
        props.picker === undefined
          ? null
          : h('div', { style: { margin: '0 0 14px' } }, h(ProjectPicker, props.picker)),
        h('div', { className: 'cw-hint', style: { marginBottom: '12px' } },
          '引擎和 CLI 已经探测到了（见下方只读信息），项目还差一步：'),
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
          h('legend', { className: 'cw-legend' }, '已探测到的环境'),
          h('div', { className: 'cw-kv' },
            h('span', { className: 'cw-kv-k' }, '引擎'),
            h('span', { className: 'cw-kv-v' },
              (state.engine.version || '未知') + ' · ' + (state.engine.path || '—')),
            h('span', { className: 'cw-kv-k' }, 'CLI'),
            h('span', { className: 'cw-kv-v' },
              (state.cli.version || '未知') + ' · ' + (state.cli.path || '—')),
            h('span', { className: 'cw-kv-k' }, '默认平台'),
            h('span', { className: 'cw-kv-v' }, state.platform),
          ),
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
              (readOnly !== null && readOnly.engine.version ? readOnly.engine.version : (state.engine.version || '未知'))
              + ' · '
              + (readOnly !== null && readOnly.engine.path ? readOnly.engine.path : (state.engine.path || '—'))),
            h('span', { className: 'cw-kv-k' }, 'CLI'),
            h('span', { className: 'cw-kv-v' },
              (readOnly !== null && readOnly.cli.version ? readOnly.cli.version : (state.cli.version || '未知'))
              + ' · '
              + (readOnly !== null && readOnly.cli.path ? readOnly.cli.path : (state.cli.path || '—'))),
            h('span', { className: 'cw-kv-k' }, 'Node'),
            h('span', { className: 'cw-kv-v' },
              readOnly === null ? '—' : readOnly.node.version + '（ABI ' + readOnly.node.abi + '）'),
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
        }, WorkbenchPage)), 'dsh-cocos-workbench: tab body')
      } catch (error) {
        console.error('[dsh-cocos-workbench] workbench tab body failed to register:', error)
      }

    }

    return { inject, apply }
  },
})
