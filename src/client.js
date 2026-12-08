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
    const useMemo = React.useMemo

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
    const GUIDE_DESC = '构建并实时预览当前 Cocos 项目：参数、资源、运行状态都在右侧栏里。需先在这里开启 Cocos AI 工具。'
    const COPY = {
      tabTitle: TAB_TITLE,
      guideTitle: TAB_TITLE,
      guideDesc: GUIDE_DESC,
      // Cocos AI 工具开关（工作区级）。它是整个工作台的总闸：关闭时面板只剩环境和安装入口。
      toolsTitle: 'Cocos AI 工具',
      toolsOff: '未开启。打开右侧的开关，就能在这里选择项目、构建和预览；本工作区的会话也能调用 15 个 cocos_* 工具。',
      toolsOn: '已开启，对本工作区的所有会话生效；正在进行的会话从下一步起就能看到工具。',
      toolsNoWorkspace: '无法确定本会话所属的工作区，暂不能开启。',
      toolsNotPersisted: '这个选择只在本次运行中有效，重启 DSH 后需要重新开启。',
      toolsTurnOn: '开启 Cocos AI 工具',
      toolsTurnOff: '关闭 Cocos AI 工具',
      more: '更多操作',
      stopEngine: '停止引擎',
      stopping: '停止中…',
      stopEngineTitle: '停掉后台的 Cocos 引擎进程（MCP daemon 与预览服务器）；下一次需要引擎的操作要重新冷启动。',
      // agent 试玩：进行中面板的操作区锁住，只留一个出口。
      playtestLocked: 'Agent 试玩中，无法操作',
      playtestIdleNote: 'agent 60 秒无操作会自动结束',
      playtestStop: '停止 Agent 试玩',
      playtestBadge: 'Agent 试玩中',
      playtestEnded: 'Agent 试玩已结束',
    }

    /** Poll cadence while a build is in flight (design §8.6). */
    const POLL_MS = 2000

    /**
     * 工作台可见时对账的节奏。
     *
     * 面板与 Host 之间没有推送：agent 自己起的预览、它开始或结束试玩，Host 都只在 `/state` 里说。
     * 定时问一次，面板才能自动切到预览、显示角标，并在会话结束时解锁。
     */
    const AGENT_POLL_MS = 2000

    /**
     * 没选项目时对账的节奏。「创建项目」只是把提示词放进输入框，项目是 agent 在对话里
     * 建出来的，面板收不到推送，只能定时问 Host 一次。
     */
    const NO_PROJECT_POLL_MS = 5000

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

    /**
     * `/build/status` 连续这么多次请求都失败，才把这次构建判成失败。
     *
     * 一次请求失败不等于构建失败：宿主重启的半秒钟、一次网络抖动都会让 fetch 抛。以前失败
     * 一次面板就停止轮询、把构建标成失败，而构建其实还在跑。
     */
    const STATUS_FAILURES = 3

    /**
     * 定时器适配层：面板里的定时器一律从这里拿。
     *
     * 宿主有 timer 服务（`ctx.get('timer')`，不进 inject 清单——它不是硬依赖）就用它的：定时器
     * 挂在插件上下文上，插件卸载时宿主一起释放。宿主没有这个服务、或 `apply` 还没跑，就回落
     * 到全局的 setTimeout / setInterval。两种句柄长得不一样（宿主的是一个释放函数），所以
     * 清理也必须走这里。
     */
    const timers = {
      setTimeout: (fn, ms) => {
        const service = hostTimer()
        return service === null ? setTimeout(fn, ms) : service.timeout(fn, ms)
      },
      clearTimeout: (handle) => {
        if (typeof handle === 'function') handle()
        else clearTimeout(handle)
      },
      setInterval: (fn, ms) => {
        const service = hostTimer()
        return service === null ? setInterval(fn, ms) : service.interval(fn, ms)
      },
      clearInterval: (handle) => {
        if (typeof handle === 'function') handle()
        else clearInterval(handle)
      },
      /** 全局定时器在测试宿主里是 Node 的 Timeout：不 unref 会拖住进程退出。宿主的释放函数没有这一说。 */
      unref: (handle) => {
        if (handle !== null && typeof handle === 'object' && typeof handle.unref === 'function') handle.unref()
      },
    }

    /** 宿主的 timer 服务；没有、或拿不到，就是 `null`。 */
    function hostTimer() {
      try {
        const service = hostContext !== null && typeof hostContext.get === 'function' ? hostContext.get('timer') : null
        return service !== null && service !== undefined
          && typeof service.timeout === 'function' && typeof service.interval === 'function'
          ? service
          : null
      } catch (error) {
        return null
      }
    }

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
      // 正文与字体跟随宿主：颜色只取语义 token，兜底用 inherit，宿主换主题时同一个 DOM 直接变。
      '.cw-root { display: flex; flex-direction: column; min-height: 0; height: 100%; font-size: 13px; color: var(--dsw-alias-label-primary, inherit); font-family: var(--dsw-font-family, inherit); container-type: inline-size; }',
      // agent 试玩期间的锁定遮罩。只盖面板自己的操作区（开关、动作行、tab），不盖预览 iframe：
      // 画面里的输入由壳自己拦并提示「无法操作」，壳里的「停止」按钮也因此点得到。
      // 透明底、不遮画面；颜色沿用面板的淡琥珀提示色，明暗两套主题都可读。
      '.cw-agent-chrome { position: relative; display: flex; flex-direction: column; flex: 0 0 auto; }',
      '.cw-agent-lock { position: absolute; inset: 0; z-index: 5; cursor: not-allowed; }',
      '.cw-agent-banner { display: flex; align-items: center; gap: 8px; padding: 8px 14px; border-bottom: 1px solid color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d99a2b) 55%, transparent); background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d99a2b) 12%, transparent); font-size: 12px; flex: 0 0 auto; flex-wrap: wrap; cursor: default; transition: background 160ms ease; }',
      '.cw-agent-banner[data-flash="true"] { background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d99a2b) 30%, transparent); }',
      // 说明文字走 secondary 层级：和按钮禁用态的 opacity 语义不同，这里只是「次要正文」。
      '.cw-agent-note { color: var(--dsw-alias-label-secondary, inherit); }',
      '.cw-dot-agent { background: var(--dsw-alias-state-warn-primary, #d99a2b); }',
      // 唯一的出口要一眼看到：中性实底（cw-btn-primary）加一圈琥珀边。
      '.cw-agent-stop { border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d99a2b) 80%, transparent); font-weight: 600; }',
      '.cw-tag-agent { border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d99a2b) 60%, transparent); opacity: 1; }',
      // 「游戏」页的那一行：没运行时是运行 / 构建 / 平台 / 方向，运行中是重新运行 / 停止。
      '.cw-actions { display: flex; align-items: center; gap: 8px; padding: 6px 14px 10px; border-bottom: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.25)); flex: 0 0 auto; flex-wrap: wrap; }',
      '.cw-runline { display: flex; align-items: center; gap: 8px; padding: 8px 14px; border-bottom: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.25)); flex: 0 0 auto; flex-wrap: wrap; font-size: 12px; }',
      '.cw-runstate { font-size: 12px; white-space: nowrap; }',
      // 原生折叠块（「详情」「手动指定」「环境」明细）：不引入任何主题变量，跟随正文字色。
      '.cw-details { font-size: 12px; }',
      '.cw-details > summary { cursor: pointer; opacity: .75; }',
      '.cw-details[open] > summary { margin-bottom: 6px; }',
      '.cw-title { font-weight: 600; font-size: 14px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }',
      // 文本层级只用语义 token 表达（primary / secondary / caption），不再靠 opacity 压暗：
      // opacity 会把字色和背景一起变淡，宿主换主题时同一层级读出来的对比度并不一致。
      '.cw-title-dim { font-weight: 400; color: var(--dsw-alias-label-secondary, inherit); }',
      '.cw-spacer { flex: 1 1 auto; min-width: 8px; }',
      '.cw-btn { display: inline-flex; align-items: center; gap: 6px; height: 28px; padding: 0 12px; border-radius: 6px; border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.35)); background: transparent; color: inherit; font: inherit; cursor: pointer; white-space: nowrap; }',
      '.cw-btn:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.15)); }',
      // 主 CTA 的悬停要留在品牌色系里：基规则的中性悬停底会把淡底刷掉，所以单独加深。
      '.cw-btn-run:hover:not(:disabled) { background: color-mix(in srgb, var(--dsw-alias-brand-primary, var(--dsw-alias-label-primary, #5686fe)) 22%, transparent); }',
      '.cw-btn:disabled { opacity: .45; cursor: default; }',
      '.cw-btn-primary { border-color: transparent; background: var(--dsw-alias-bg-layer-2, rgba(128,128,128,.22)); }',
      // 次要按钮：同色描边 + 同色文字 + 同色淡底，和主 CTA 并排时明确退一档。
      // 宿主 primitives 的 Button 只有 primary / ghost / outline 三档，没有 secondary 语义
      // （outline 的描边是 `--dsw-alias-border-l3`，深色下 rgba(255,255,255,.16)，几乎看不见）。
      // 这里借 `--dsw-alias-state-idle-primary` 当 secondary 语义色：它表示「非激活状态」，
      // 语义最接近，且随主题自动切换（深色 neutral-600、浅色 neutral-300），不写死颜色。
      // 兜底链走 label-secondary → border-l3，token 缺失时仍是一条可见的次要描边。
      '.cw-btn-secondary { --cw-secondary-color: var(--dsw-alias-state-idle-primary, var(--dsw-alias-label-secondary, var(--dsw-alias-border-l3, #888))); border-color: color-mix(in srgb, var(--cw-secondary-color) 70%, transparent); background: color-mix(in srgb, var(--cw-secondary-color) 18%, transparent); color: var(--cw-secondary-color); }',
      '.cw-btn-secondary:hover:not(:disabled) { background: color-mix(in srgb, var(--cw-secondary-color) 28%, transparent); border-color: var(--cw-secondary-color); }',
      // 「▶ 运行」的主 CTA：品牌色淡底 + 同色描边 + 同色文字，和标签下划线、开关轨道同源。
      // 只给这一个按钮用，其它 cw-btn-primary（关闭、跳过等）保持中性，免得侧栏里出现一堆彩块。
      // 兜底不用 currentColor：本规则要改 color，在 color-mix 里引用它会取到自己。
      '.cw-btn-run { border-color: color-mix(in srgb, var(--dsw-alias-brand-primary, var(--dsw-alias-label-primary, #5686fe)) 55%, transparent); background: color-mix(in srgb, var(--dsw-alias-brand-primary, var(--dsw-alias-label-primary, #5686fe)) 14%, transparent); color: var(--dsw-alias-brand-primary, inherit); font-weight: 500; }',
      '.cw-btn-sm { height: 24px; padding: 0 8px; font-size: 12px; }',
      '.cw-tabs { display: flex; gap: 4px; padding: 8px 14px 0; border-bottom: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.25)); flex: 0 0 auto; }',
      // 标签的下边框不压容器分界线：两条线上下紧贴但各自独立，激活时是「主题色下划线」
      // 紧挨「灰色分界线」，不会糊成一条粗线。
      '.cw-tab { display: inline-flex; align-items: center; gap: 6px; height: 28px; padding: 0 12px; border: 0; border-bottom: 2px solid transparent; background: transparent; color: inherit; font: inherit; cursor: pointer; opacity: .65; }',
      // 激活态：文字与下划线一起切到 brand-primary，与开态开关轨道同一个主题色；
      // 兜底用 currentColor 保证主题没定义该 token 时仍能看见。
      '.cw-tab-on { opacity: 1; color: var(--dsw-alias-brand-primary, currentColor); border-bottom-color: var(--dsw-alias-brand-primary, currentColor); }',
      '.cw-body { flex: 1 1 auto; min-height: 0; overflow: auto; padding: 14px; }',
      // A flush body holds the preview iframe, so it must be a flex column of
      // its own. Without that context the child `.cw-frame` has `flex: 1 1 auto`
      // but no flex parent, so its height collapses to `auto` and the engine
      // builds a 300x150 canvas from that viewport — measured, not guessed.
      '.cw-body-flush { padding: 0; display: flex; flex-direction: column; min-height: 0; overflow: hidden; }',
      '.cw-row { display: flex; align-items: center; gap: 8px; margin-bottom: 10px; flex-wrap: wrap; }',
      '.cw-label { display: inline-flex; align-items: center; gap: 6px; opacity: .8; min-width: 76px; }',
      '.cw-input { height: 26px; width: 92px; padding: 0 8px; border-radius: 6px; border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.4)); background: transparent; color: inherit; font: inherit; }',
      '.cw-select { height: 26px; padding: 0 6px; border-radius: 6px; border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.4)); background: transparent; color: inherit; font: inherit; }',
      // 原生 <select> 的弹出列表由浏览器独立绘制，不继承 .cw-select 的透明底与文字色：
      // Chromium 在 Windows 上默认铺系统白底，而文字色仍按深色主题取浅色，
      // 结果未选中的选项成了白底浅字，几乎看不清。给 option 显式指定 DSH 的
      // 层级底色和正文色，弹出列表才会跟着当前主题一起变。
      '.cw-select option { background-color: var(--dsw-alias-bg-layer-2, #ffffff); color: var(--dsw-alias-label-primary, #000000); }',
      '.cw-select:disabled { opacity: .45; cursor: default; }',
      '.cw-fieldset { border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.25)); border-radius: 8px; padding: 12px; margin: 0 0 14px; }',
      '.cw-legend { padding: 0 6px; font-size: 12px; color: var(--dsw-alias-label-secondary, inherit); }',
      '.cw-kv { display: grid; grid-template-columns: max-content 1fr; gap: 4px 12px; font-size: 12px; }',
      '.cw-kv-k { color: var(--dsw-alias-label-secondary, inherit); }',
      '.cw-kv-v { word-break: break-all; font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace); }',
      // 状态条永远贴底：上面没有撑满高度的正文时（关闭态）也如此。
      '.cw-status { display: flex; align-items: center; gap: 10px; padding: 8px 14px; border-top: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.25)); font-size: 12px; opacity: .85; flex: 0 0 auto; flex-wrap: wrap; margin-top: auto; }',
      '.cw-dot { width: 8px; height: 8px; border-radius: 50%; flex: 0 0 auto; background: var(--dsw-alias-label-caption, rgba(128,128,128,.6)); }',
      '.cw-dot-building { background: var(--dsw-alias-state-warn-primary, #d99a2b); }',
      '.cw-dot-ready { background: var(--dsw-alias-state-success-primary, #3aa76d); }',
      '.cw-dot-failed { background: var(--dsw-alias-state-error-primary, #d9534f); }',
      '.cw-err { border: 1px solid color-mix(in srgb, var(--dsw-alias-state-error-primary, #d9534f) 55%, transparent); background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #d9534f) 10%, transparent); border-radius: 8px; padding: 10px 12px; margin-bottom: 12px; font-size: 12px; }',
      '.cw-err-code { font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace); color: var(--dsw-alias-state-error-primary, inherit); margin-right: 6px; }',
      // 错误详情：标题行是错误态红，hint 退到 secondary；markdown 记忆区另起 .cw-md。
      // 两条规则分工：.cw-err-hint 只管外边距（:796/:3134/:3139 那三处是纯文字，不套 .cw-md）；
      // 叠在渲染区上时（div.cw-md.cw-err-hint）颜色必须由 .cw-md.cw-err-hint 决定——
      // 特异性 (0,2,0) 才压得过后面的 `.cw-md`，否则同特异性下 .cw-md 靠顺序胜出，
      // hint 会继承 label-primary，浅色主题里比 error.message 还亮，层级整个颠倒。
      '.cw-err-hint { margin-top: 4px; }',
      '.cw-md.cw-err-hint { color: var(--dsw-alias-label-secondary, inherit); }',
      '.cw-tree { font-size: 12px; }',
      '.cw-node { display: flex; align-items: center; gap: 6px; height: 24px; padding-right: 8px; border-radius: 4px; cursor: default; }',
      '.cw-node:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.15)); }',
      '.cw-node-dir { cursor: pointer; }',
      '.cw-caret { width: 12px; flex: 0 0 auto; opacity: .6; font-size: 10px; text-align: center; }',
      '.cw-node-name { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
      '.cw-node-size { color: var(--dsw-alias-label-caption, inherit); font-variant-numeric: tabular-nums; white-space: nowrap; }',
      '.cw-tag { font-size: 10px; padding: 0 5px; border-radius: 4px; border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.4)); opacity: .75; white-space: nowrap; }',
      '.cw-meta { color: var(--dsw-alias-label-caption, inherit); font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace); white-space: nowrap; }',
      '.cw-split { display: flex; min-height: 0; height: 100%; }',
      '.cw-split-tree { flex: 1 1 55%; min-width: 0; overflow: auto; }',
      '.cw-split-preview { flex: 0 0 40%; border-left: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.25)); padding: 10px; display: flex; flex-direction: column; gap: 8px; min-width: 0; overflow: auto; }',
      // ── 文档页 ────────────────────────────────────────────────────────────
      // 左列比资源页窄一些：文档名通常只有几个字，正文才是要看的东西。
      '.cw-docs { display: flex; min-height: 0; height: 100%; }',
      '.cw-docs-list { flex: 0 0 28%; min-width: 100px; display: flex; flex-direction: column; min-height: 0; border-right: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.25)); }',
      '.cw-docs-list-head { display: flex; align-items: center; gap: 4px; padding: 8px 8px 6px; flex: 0 0 auto; }',
      '.cw-docs-items { flex: 1 1 auto; min-height: 0; overflow: auto; padding: 0 4px 8px; }',
      '.cw-docs-item { display: flex; align-items: center; gap: 4px; width: 100%; padding: 5px 6px; border: 0; border-radius: 6px; background: transparent; color: inherit; font: inherit; text-align: left; cursor: pointer; }',
      // 悬停用 interactive-bg-hover 而不是 bg-layer-2：后者亮色下是纯白，
      // 压在白侧栏上等于没有悬停反馈。
      '.cw-docs-item:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.12)); }',
      '.cw-docs-item-on { background: color-mix(in srgb, var(--dsw-alias-brand-primary, var(--dsw-alias-label-primary, #5686fe)) 14%, transparent); color: var(--dsw-alias-brand-primary, inherit); font-weight: 600; }',
      '.cw-docs-name { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
      // 新建那一行：外形照抄列表项，只把文件名换成输入框。内边距和圆角沿用
      // `.cw-docs-item`，所以它看起来就是「列表里多了一行」，不是弹出来的表单。
      '.cw-docs-item-naming { cursor: text; background: color-mix(in srgb, var(--dsw-alias-brand-primary, var(--dsw-alias-label-primary, #5686fe)) 10%, transparent); }',
      // 输入框本身要「不像输入框」：无边框、透明底、继承字号和颜色，只留一条
      // 下划线提示「这里可以打字」。做成标准输入框的话，这一行会明显比别的
      // 列表项高，看起来像两套东西拼在一起。
      // 输入框不再 `width: 100%`：右边要给常驻的 `.md` 让出位置，`flex: 1 1 auto`
      // 加 `min-width: 0` 就够了（`100%` 会把后缀挤出这一行）。
      '.cw-docs-nameinput { flex: 1 1 auto; width: auto; min-width: 0; padding: 0; border: 0; border-bottom: 1px solid var(--dsw-alias-brand-primary, rgba(128,128,128,.4)); background: transparent; color: inherit; font: inherit; outline: none; }',
      '.cw-docs-nameinput::placeholder { color: var(--dsw-alias-label-caption, inherit); opacity: .7; }',
      // 常驻的 `.md`：不占输入框的位置，紧贴在它右边，字号和颜色跟文件名一致但
      // 稍淡一点，读起来像「这个名字后面固定跟着 .md」而不是一个可编辑的字符。
      '.cw-docs-suffix { flex: 0 0 auto; color: var(--dsw-alias-label-secondary, inherit); font: inherit; user-select: none; }',
      // 就地重命名时，输入框那一行要顶替原来的列表项：外层槽位保持原来的
      // 内边距为零，靠里面的 `.cw-docs-item` 撑开，高度才不会跳。
      '.cw-docs-item-slot { display: block; }',
      // 右键菜单：`position: fixed` 用视口坐标（见 openMenu），所以这里不能
      // 相对任何滚动容器定位。`z-index` 要高过胶囊（6）和工具条。
      '.cw-menu { position: fixed; z-index: 40; min-width: 132px; padding: 4px; border-radius: 8px; border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.25)); background: var(--dsw-alias-bg-layer-2, #fff); box-shadow: 0 8px 24px rgba(0,0,0,.18); display: flex; flex-direction: column; gap: 2px; }',
      '.cw-menu-item { display: block; width: 100%; padding: 6px 10px; border: 0; border-radius: 6px; background: transparent; color: inherit; font: inherit; text-align: left; cursor: pointer; white-space: nowrap; }',
      '.cw-menu-item:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.12)); }',
      '.cw-menu-item:disabled { opacity: .45; cursor: default; }',
      '.cw-menu-item-danger { color: var(--dsw-alias-danger, #d9534f); }',
      '.cw-menu-item-danger:hover:not(:disabled) { background: color-mix(in srgb, var(--dsw-alias-danger, #d9534f) 12%, transparent); }',
      // 未保存标记：一个点，不占宽度，也不跟文件名抢空间。
      '.cw-docs-dot { flex: 0 0 auto; width: 5px; height: 5px; border-radius: 50%; background: var(--dsw-alias-brand-primary, currentColor); }',
      // 「自动」角标：索引是派生的，这一行要一眼看出来跟别的不一样，但也不能
      // 抢走文件的注意力——所以是描边小标签，不是实心色块。
      '.cw-docs-auto { flex: 0 0 auto; padding: 0 4px; border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.4)); border-radius: 4px; font-size: 10px; line-height: 14px; opacity: .7; }',
      '.cw-docs-main { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; min-height: 0; }',
      '.cw-docs-toolbar { display: flex; align-items: center; gap: 6px; padding: 8px; flex: 0 0 auto; border-bottom: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.25)); }',
      '.cw-docs-title { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 600; }',
      // 编辑区的定位上下文：悬浮胶囊按选区坐标绝对定位在它里面。
      // 正文区：胶囊的定位容器。坐标相对它左上角，所以它必须是
      // `position: relative` 且撑满剩余高度。
      '.cw-docs-body { position: relative; flex: 1 1 auto; min-height: 0; display: flex; }',
      // 文档流：整篇的滚动容器。块与块之间不给外边距——间距由 `.cw-md` 里
      // 各自的 margin 决定（h1/h2 上边距更大，p 是 8px），在这里再叠一层会让
      // 标题的间距被翻倍。`padding` 给胶囊留出横向余量。
      '.cw-docs-flow { flex: 1 1 auto; min-height: 0; overflow: auto; padding: 10px 12px; }',
      // 单个块的包裹层。`position: relative` 让块内的绝对定位元素有参照，
      // 也让「点这一块进编辑」有一个明确的命中区域（包括块的外边距）。
      '.cw-docs-slot { position: relative; }',
      // 块内的编辑框：视觉上要尽量贴近渲染结果，否则一进编辑态整页就跳一下。
      // 字体用等宽（编辑源码时要看清 `**`、`|` 这些标记），但左右不留 padding——
      // 外层 `.cw-docs-flow` 已经有 12px，再补一层会让文字横移。
      '.cw-docs-blockeditor { display: block; width: 100%; box-sizing: border-box; resize: none; border: 0; margin: 0; padding: 0; background: transparent; color: inherit; font: inherit; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; line-height: 1.65; tab-size: 2; overflow: hidden; }',
      '.cw-docs-blockeditor:focus { outline: none; }',
      // 编辑中的块按它「此刻是什么块」套排版，而不是一律按正文显示。
      //
      // 这是「敲 `## 标题` 就提升为标题」在 textarea 架构下的实现方式：块内容
      // 一变就重新切块，切出来的 kind 决定这个 textarea 用哪套字号/字重/缩进。
      // 于是用户敲下 `## ` 的那一瞬间，这一块就长得像标题了——不需要退出编辑，
      // 也不需要额外点「设为标题」。标记 `## ` 仍然留在框里，那是必须的：不显示
      // 标记，用户就不知道自己改的是哪一级标题。
      '.cw-docs-blockeditor-h1 { font-family: inherit; font-size: 16px; font-weight: 700; line-height: 1.35; }',
      '.cw-docs-blockeditor-h2 { font-family: inherit; font-size: 14px; font-weight: 700; line-height: 1.35; }',
      '.cw-docs-blockeditor-h3 { font-family: inherit; font-size: 13px; font-weight: 600; line-height: 1.35; }',
      '.cw-docs-blockeditor-h4 { font-family: inherit; font-size: 12px; font-weight: 600; line-height: 1.35; }',
      '.cw-docs-blockeditor-quote { font-family: inherit; padding-left: 10px; border-left: 2px solid var(--dsw-alias-label-caption, currentColor); color: var(--dsw-alias-label-secondary, inherit); }',
      '.cw-docs-blockeditor-code { font-size: 11px; background: var(--dsw-alias-markdown-code-block, transparent); border-radius: 6px; padding: 6px 8px; }',
      // 列表块编辑时整体缩进一格，和渲染出来的 `<ul>` 对齐。
      '.cw-docs-blockeditor-list { padding-left: 20px; }',
      // 正在编辑的块给一层淡底和左侧竖线：让人一眼看出「现在改的是这一段」，
      // 而不是以为整篇都能直接打字。
      '.cw-docs-slot-editing { background: color-mix(in srgb, var(--dsw-alias-label-primary, currentColor) 4%, transparent); border-radius: 4px; box-shadow: inset 2px 0 0 var(--dsw-alias-brand-primary, currentColor); padding: 2px 6px; margin: 0 -6px; }',
      // 空行块：给一个细条当点击目标。不给高度的话它既看不见也点不到，
      // 用户就没法在段落之间插入新内容。hover 时才显形，不打扰阅读。
      '.cw-docs-slot-blank { min-height: 8px; cursor: text; border-radius: 2px; }',
      '.cw-docs-slot-blank:hover { background: color-mix(in srgb, var(--dsw-alias-label-primary, currentColor) 6%, transparent); }',
      // 空文档的落点：整块可点，给足高度。
      '.cw-docs-placeholder { min-height: 120px; display: flex; align-items: center; justify-content: center; cursor: text; border-radius: 6px; border: 1px dashed var(--dsw-alias-border-l2, rgba(128,128,128,.25)); color: var(--dsw-alias-label-caption, inherit); font-size: 12px; }',
      '.cw-docs-placeholder:hover { border-color: var(--dsw-alias-border-l3, rgba(128,128,128,.4)); }',
      // 选区操作做成悬浮胶囊，挂在选中文字的**下方**，水平方向跟着光标走。
      // 外观抄宿主 @deepseek-ai/dsh-message-quotes 的 .action（会话区那个「引用文本」）：
      // 999px 圆角、浮起底、panel 阴影、13px/20px。三项字体分开写而不是套 font 简写——
      // 简写里嵌 var() 一旦取不到值整条声明失效，连继承来的字族也一起丢掉。
      // --dsw-elevation-stroke-color 必须跟着设：panel 阴影里引用了它，不设就是空描边。
      // 亮色下 floating-fill 是纯白，压在白编辑区上只靠这层描边才看得出是个按钮。
      //
      // `left` 不写在基础类里——正常情况由 JS 按光标位置算出内联值，
      // 基础类再写一个 `left: 50%` 只会被内联盖掉，白白让人以为它有用。
      // `translateX(-50%)` 保留：内联给的是胶囊组的中心点，得往回退半个宽度。
      '.cw-quote-anchor { position: absolute; z-index: 6; display: flex; align-items: center; gap: 6px; transform: translateX(-50%); }',
      // 量不出坐标时（无真实 DOM、或选择发生在键盘上而镜像失败）退到编辑区底部居中：
      // 位置不准远好过按钮不见。这里才需要 `left: 50%`。
      '.cw-quote-anchor-fallback { top: auto; bottom: 10px; left: 50%; }',
      '.cw-quote-pill { --dsw-elevation-stroke-color: var(--dsw-alias-border-l3, rgba(128,128,128,.35)); background: var(--dsw-alias-button-floating-fill, var(--dsw-alias-bg-layer-3, #2c2c2e)); color: var(--dsw-alias-label-primary, inherit); font-size: 13px; line-height: 20px; font-family: inherit; cursor: pointer; border: none; border-radius: 999px; padding: 5px 10px; box-shadow: var(--dsw-elevation-panel, 0 0 0 1px rgba(128,128,128,.35), 0 3px 8px rgba(0,0,0,.16)); white-space: nowrap; }',
      '@media (hover: hover) { .cw-quote-pill:hover { background: var(--dsw-alias-button-floating-hover, var(--dsw-alias-bg-layer-3, #3a3a3c)); } }',
      '.cw-quote-pill:focus-visible { background: var(--dsw-alias-button-floating-hover, var(--dsw-alias-bg-layer-3, #3a3a3c)); outline: 2px solid var(--dsw-alias-border-l3, rgba(128,128,128,.4)); outline-offset: 1px; }',
      '.cw-docs-empty { flex: 1 1 auto; display: flex; align-items: center; justify-content: center; padding: 24px; text-align: center; }',
      // 空状态里的主 CTA（「让 agent 帮我写设计文档」）：这块区域只有它一个能点的东西，
      // 所以给足份量——居中、加粗、字号放大到 14px、撑高到 32px、圆角 8px，
      // 文字和边框都切到主题的强调色（brand-primary），和标签激活态、开态开关轨道同源。
      // 基规则 .cw-btn-primary 的 border-color 是 transparent，这里必须显式覆盖，
      // 否则只剩文字变色、看不到框。全部走 var()，换主题自动跟着变。
      // 目录创建失败那个「重试」是 cw-btn-sm、不是 primary，不受这几条影响。
      '.cw-docs-empty .cw-row { justify-content: center; }',
      // 外观走「▶ 运行」那套淡底描边，不用宿主 primary 的实心反色块。
      // 这个按钮不执行任何东西，只是把提示词填进输入框，实心块会给「按下去就发生」
      // 的错误暗示；同一个面板里只有 ▶ 运行 是真正会执行的，两者的视觉重量要分清。
      // 尺寸用宿主 md 档（36px / 14px / 500），空状态里没有别的按钮跟它争，给足体量。
      // 三项字体分开写而不是套 font 简写：简写里嵌 var() 一旦取不到值整条声明失效，
      // 连 .cw-btn 的 font: inherit 也一起丢掉，字体族会退回浏览器默认。
      '.cw-docs-empty .cw-btn-primary { font-size: 14px; font-weight: 500; line-height: 22px; height: 36px; padding: 0 16px; border-radius: var(--dsw-radius-md, 12px); border-color: color-mix(in srgb, var(--dsw-alias-brand-primary, var(--dsw-alias-label-primary, #5686fe)) 55%, transparent); background: color-mix(in srgb, var(--dsw-alias-brand-primary, var(--dsw-alias-label-primary, #5686fe)) 14%, transparent); color: var(--dsw-alias-brand-primary, inherit); }',
      // 悬停加深到 22%，和 .cw-btn-run:hover 同一档，避免两条 CTA 悬停反馈不一致。
      '.cw-docs-empty .cw-btn-primary:hover:not(:disabled) { background: color-mix(in srgb, var(--dsw-alias-brand-primary, var(--dsw-alias-label-primary, #5686fe)) 22%, transparent); }',
      '.cw-thumb { max-width: 100%; max-height: 260px; object-fit: contain; border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.3)); border-radius: 6px; background: var(--dsw-alias-bg-layer-2, rgba(128,128,128,.08)); }',
      // 壳还没画出第一帧时的底色跟宿主正文底一致；壳自己的页面背景由它收到主题消息后决定。
      '.cw-frame { flex: 1 1 auto; min-height: 0; width: 100%; border: 0; background: var(--dsw-alias-bg-base, #fff); }',
      // 待机手机壳：「游戏」页没运行时正文里唯一的东西。外形照 src/preview/device.ts 的真机壳
      // （银边、黑屏、19.5:9；横屏刘海在左，竖屏刘海在顶部居中）。机身是实物，颜色写死，
      // 不跟主题走；它四周的留白跟面板底色。尺寸按容器算（容器查询单位），侧栏多宽多高
      // 都整只放得下，不启动任何进程。圆角、刘海、镜头都按机身高度缩放（--cw-idle-h），
      // 窄侧栏里机身只有一百多像素高时不会缩成一颗药丸；机身够高时和运行起来的壳一样。
      '.cw-idle { flex: 1 1 auto; min-height: 0; display: flex; align-items: center; justify-content: center; container-type: size; padding: 16px; }',
      // 黑色机身 + 一圈渐变描边，与预览页里的手机壳一致（见 src/preview/device.ts 的 .cw-phone）。
      // 描边画在 ::before 上：border 只能一种颜色，画不出渐变。
      '.cw-idle-phone { --cw-idle-ratio: 2.1667; --cw-idle-h: min(calc(560px / var(--cw-idle-ratio)), calc(100cqw / var(--cw-idle-ratio)), 100cqh); --cw-idle-radius: clamp(14px, calc(var(--cw-idle-h) * 0.195), 39px); box-sizing: border-box; width: 100%; width: min(100cqw, calc(100cqh * var(--cw-idle-ratio))); max-width: 560px; aspect-ratio: var(--cw-idle-ratio); border-radius: calc(var(--cw-idle-radius) + 14px); padding: 14px; background: radial-gradient(120% 100% at 18% 0%, #23262d 0%, #14161a 42%, #0a0b0e 100%); box-shadow: 0 18px 48px rgba(0,0,0,.35), inset 0 0 0 1px rgba(255,255,255,.05), inset 0 0 3px 1px rgba(0,0,0,.9); position: relative; }',
      '.cw-idle-phone::before { content: ""; position: absolute; inset: 0; border-radius: inherit; padding: 3px; z-index: 2; background: linear-gradient(150deg, #7fd4ff 0%, #a78bfa 22%, #f472b6 46%, #fbbf24 68%, #34d399 86%, #7fd4ff 100%); -webkit-mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0); -webkit-mask-composite: xor; mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0); mask-composite: exclude; pointer-events: none; }',
      // 会话在跑的时候，机身上再叠一圈蓝色跑马灯——和预览页的手机壳同一套做法（见
      // src/preview/device.ts 的 .cw-phone::after）。转的是 conic-gradient 的角度，
      // 不是伪元素本身：机身是圆角矩形，整体旋转四个角会扫到框外。
      // 这里**不按平台关掉**：桌面待机屏同样要转，判据是会话而不是游戏。
      '@property --cw-idle-ring-angle { syntax: "<angle>"; inherits: false; initial-value: 0deg; }',
      '.cw-idle-phone::after { content: ""; position: absolute; inset: 0; border-radius: inherit; padding: 3px; z-index: 3; background: conic-gradient(from var(--cw-idle-ring-angle, 0deg), rgba(0,90,255,0) 0deg, rgba(0,90,255,0) 270deg, rgba(0,90,255,.85) 320deg, #005aff 342deg, #7ac8ff 354deg, rgba(122,200,255,0) 360deg); -webkit-mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0); -webkit-mask-composite: xor; mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0); mask-composite: exclude; pointer-events: none; opacity: 0; transition: opacity 240ms ease; }',
      '.cw-idle[data-running="true"] .cw-idle-phone::after { opacity: 1; animation: cw-idle-ring-run 2.4s linear infinite; }',
      '@keyframes cw-idle-ring-run { from { --cw-idle-ring-angle: 0deg; } to { --cw-idle-ring-angle: 360deg; } }',
      '@media (prefers-reduced-motion: reduce) { .cw-idle[data-running="true"] .cw-idle-phone::after { animation: none; opacity: 0; } }',
      '.cw-idle-phone[data-orientation="portrait"] { --cw-idle-ratio: 0.4615; max-width: 100%; }',
      // 桌面待机屏：16:9、小圆角、没有刘海和镜头。它代表的是浏览器窗口，不是设备。
      // 与预览页的桌面壳一致：留着 3px 机身内边距让渐变描边露在外面，`background: none`
      // 则去掉手机那种厚机身——桌面壳的「机身」就是那圈描边本身。
      '.cw-idle-desktop { --cw-idle-ratio: 1.7778; --cw-idle-radius: 8px; max-width: 640px; padding: 3px; background: none; box-shadow: 0 18px 48px rgba(0,0,0,.35); }',
      '.cw-idle-desktop::before { background: linear-gradient(120deg, #7fd4ff 0%, #a78bfa 22%, #f472b6 46%, #fbbf24 68%, #34d399 86%, #7fd4ff 100%); }',
      '.cw-idle-screen { position: relative; box-sizing: border-box; width: 100%; height: 100%; border-radius: var(--cw-idle-radius); background: #000; color: #e8eef7; overflow: hidden; display: flex; align-items: center; justify-content: center; }',
      '.cw-idle-camera { position: absolute; z-index: 4; pointer-events: none; background: #050608; border: 1px solid rgba(255,255,255,.10); box-shadow: 0 1px 3px rgba(0,0,0,.65), inset 0 0 0 1px rgba(0,0,0,.8); }',
      '.cw-idle-phone[data-orientation="landscape"] .cw-idle-camera { left: 8px; top: 50%; transform: translateY(-50%); width: clamp(12px, 10%, 22px); height: clamp(24px, 34%, 132px); border-radius: 999px; }',
      '.cw-idle-phone[data-orientation="portrait"] .cw-idle-camera { top: 10px; left: 50%; transform: translateX(-50%); width: clamp(40px, 40%, 140px); height: clamp(14px, 9%, 26px); border-radius: 999px; }',
      '.cw-idle-lens { position: absolute; width: 36%; aspect-ratio: 1; border-radius: 50%; background: radial-gradient(circle at 35% 35%, #26364d 0, #070a10 65%); }',
      '.cw-idle-phone[data-orientation="landscape"] .cw-idle-lens { left: 50%; top: 22%; transform: translateX(-50%); }',
      '.cw-idle-phone[data-orientation="portrait"] .cw-idle-lens { right: 12px; top: 50%; transform: translateY(-50%); }',
      // 占位 logo：一圈缓慢转动的环，中间一个呼吸的播放键（动效在下面的 keyframes 里）。
      // 换成动图文件后画的是 .cw-idle-logo-img，这两个类不再出现。
      '.cw-idle-logo { width: 34%; max-width: 150px; aspect-ratio: 1; display: block; }',
      '.cw-idle-logo-img { max-width: 60%; max-height: 60%; object-fit: contain; }',
      // 构建失败卡排在手机壳上方时自己滚动，不把壳整个挤出画面。
      '.cw-game-note { flex: 0 0 auto; max-height: 45%; overflow: auto; padding: 12px 14px 0; }',
      '.cw-mono { font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace); font-size: 11px; white-space: pre-wrap; word-break: break-all; margin: 0; max-height: 220px; overflow: auto; background: var(--dsw-alias-bg-layer-2, rgba(128,128,128,.1)); border-radius: 6px; padding: 8px; }',
      '.cw-hint { color: var(--dsw-alias-label-secondary, inherit); font-size: 12px; }',
      '.cw-empty { color: var(--dsw-alias-label-secondary, inherit); font-size: 12px; padding: 12px 0; }',
      // Project picker. One component serves the top bar's 切换 strip and the
      // empty state, so the rules are shared: a column of rows, each row a
      // button that names the project and dims the path inside the workspace.
      '.cw-pick { display: flex; flex-direction: column; gap: 8px; min-width: 0; }',
      '.cw-pick-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }',
      '.cw-picks { display: flex; flex-direction: column; gap: 2px; min-width: 0; }',
      '.cw-pick-row { display: flex; align-items: baseline; gap: 8px; padding: 4px 8px; border-radius: 6px; border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.25)); background: transparent; color: inherit; font: inherit; text-align: left; cursor: pointer; min-width: 0; }',
      '.cw-pick-row:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.15)); }',
      '.cw-pick-row:disabled { opacity: .45; cursor: default; }',
      '.cw-pick-name { font-weight: 600; white-space: nowrap; }',
      '.cw-pick-ver { color: var(--dsw-alias-label-caption, inherit); font-size: 11px; white-space: nowrap; }',
      '.cw-pick-path { flex: 1 1 auto; color: var(--dsw-alias-label-caption, inherit); font-size: 11px; font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
      // Cocos AI 工具开关：面板最上面一条常驻 bar，是整个工作台的总闸。关闭态是一张
      // 淡琥珀色的卡片——默认关闭时，用户得先知道「工具去哪了」；开启态没有底色，收成
      // 一行，不跟正文抢注意力。颜色全部取自宿主语义 token：边框用 border、正文用
      // label-primary，关闭态叠一层淡琥珀提示色；明暗两套主题都可读。
      '.cw-tools { display: flex; align-items: center; gap: 10px; padding: 10px 14px; border-bottom: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.25)); flex: 0 0 auto; flex-wrap: wrap; }',
      '.cw-tools-off { background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d99a2b) 8%, transparent); }',
      // 「更多」展开后的那一行。做成原地展开而不是浮层：浮层要不透明底色，而面板只拿得到
      // 语义 token，半透明底色会压住下面的正文。
      '.cw-tools-more { flex: 1 1 100%; }',
      // 环境缺件时的环境卡：与关闭态的开关卡片同一种提示色。
      '.cw-env-missing { background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d99a2b) 8%, transparent); }',
      // 环境卡的外框：关闭态它是唯一的正文，但不撑满——剩下的高度留给状态条下面。
      '.cw-envbody { flex: 0 0 auto; }',
      // 构建日志折在进度行下面时占满一行。
      '.cw-runline-log { flex: 1 1 100%; }',
      '.cw-tools-text { flex: 1 1 200px; min-width: 0; font-size: 12px; line-height: 1.5; }',
      // 标题必须是真正的 h3，而且这里【不能】写 color。
      // DSH 宿主没有 markdown 标题语义 token，标题色只存在于主题插件的元素级规则里：
      //   插件 CSS_RULES: 'body h1,body h2,…,body h6' { color: markdownHeading }
      // 该规则特异性只有 (0,0,2)；只要给 .cw-tools-title 写上任何 color（哪怕 inherit），
      // 类选择器 (0,1,0) 就会把它整条压掉，标题就再也不跟皮肤走了。
      // 所以颜色全部交给插件那条元素规则，这里只锁字号字重。
      // 未装主题插件时标题继承正文色，退化成纯字重层级——这是刻意的降级。
      '.cw-tools-title { margin: 0; font-weight: 600; font-size: 13px; line-height: 1.4; }',
      // 开启态那一行右端还要放下「项目：」下拉框，所以文字块不再撑满；侧栏窄到放不下时
      // 项目下拉通常会换到第二行，开关跟着标题留在上面。
      '.cw-tools[data-cw-tools="on"] .cw-tools-text { flex: 0 1 auto; }',
      // 顶栏右端的项目下拉框。只列项目名，名字过长时省略，完整路径在悬浮提示里。
      '.cw-proj { display: inline-flex; align-items: center; gap: 6px; min-width: 0; max-width: 100%; }',
      '.cw-proj-select { max-width: 200px; min-width: 0; text-overflow: ellipsis; }',
      '.cw-tools-sub { color: var(--dsw-alias-label-secondary, inherit); word-break: break-all; }',
      '.cw-tools-path { color: var(--dsw-alias-label-caption, inherit); font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace); font-size: 11px; }',
      // 开关本体是一个带 role="switch" 的按钮；`aria-checked` 承载状态，读屏软件
      // 不必去解析文案。
      // 关态轨道用 border-l2 实心，开态切到 brand-primary —— 后者由主题决定（宿主原生是
      // 黑/白，dsh-opencode-palette 之类皮肤会把它换成该主题的主色），所以开关颜色跟着
      // 主题走，不再写死某个状态色。
      '.cw-switch { position: relative; display: inline-flex; align-items: center; height: 20px; width: 36px; border-radius: 999px; border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.28)); background: var(--dsw-alias-border-l2, rgba(128,128,128,.28)); color: inherit; cursor: pointer; padding: 0; flex: 0 0 auto; transition: background-color .18s ease, border-color .18s ease; }',
      '.cw-switch[aria-checked="true"] { background: var(--dsw-alias-brand-primary, var(--dsw-alias-label-primary, #5686fe)); border-color: var(--dsw-alias-brand-primary, var(--dsw-alias-label-primary, #5686fe)); }',
      '.cw-switch:disabled { opacity: .45; cursor: default; }',
      // 滑块必须与轨道形成反色：不能像参考实现那样写 #fff —— 宿主原生暗色主题的
      // brand-primary 本身就接近白色，白滑块会整个糊进轨道里。label-primary-inverted
      // 是「压在 label-primary 上的反色」，亮色主题下取白、暗色主题下取深，正好对得上。
      '.cw-switch-knob { position: absolute; top: 2px; left: 2px; width: 14px; height: 14px; border-radius: 50%; background: var(--dsw-alias-label-primary-inverted, #fff); box-shadow: 0 1px 2px rgba(0, 0, 0, .25); transition: left .18s ease; }',
      '.cw-switch[aria-checked="true"] .cw-switch-knob { left: 18px; }',
      '.cw-tools .cw-err { flex: 1 1 100%; margin-bottom: 0; }',
      '.cw-tools-note { flex: 1 1 100%; }',
      // markdown 渲染区（`.cw-md`）：面板里唯一「有层次」的文本块。六类元素各自落到
      // 不同语义层级而不是靠 opacity 压暗——标题与 strong 用 label-primary，em 与引用
      // 标题、强调、斜体、引用这四类文字**不写 color**，交给主题插件上色。
      // 主题插件（dsh-opencode-palette）用裸选择器 `h1,h2,…`、`strong`、`em`、
      // `blockquote`、`code:not(pre code)`、`.markdown a` 给 markdown 元素刷色，
      // 特异性是 0,0,1；我们只要写 `.cw-md strong`（0,1,1）就会把它盖掉，
      // 于是面板里的 markdown 永远是 label-primary 单色，而宿主聊天区是彩色的。
      // 这里只保留字号与字重，颜色继承父级 → 主题插件写在 body 上的裸规则能命中。
      '.cw-md { font-size: 12px; line-height: 1.65; color: var(--dsw-alias-label-primary, inherit); overflow-wrap: anywhere; }',
      '.cw-md > :first-child, .cw-md > .cw-docs-slot:first-child > :first-child { margin-top: 0; }',
      '.cw-md > :last-child, .cw-md > .cw-docs-slot:last-child > :last-child { margin-bottom: 0; }',
      '.cw-md p { margin: 0 0 8px; }',
      // 标题保留字号阶梯：h1 最大且最粗，往后递减，四级的字重仍高于正文。
      '.cw-md h1, .cw-md h2, .cw-md h3, .cw-md h4 { margin: 12px 0 6px; line-height: 1.35; font-weight: 600; }',
      '.cw-md h1 { font-size: 16px; font-weight: 700; }',
      '.cw-md h2 { font-size: 14px; font-weight: 700; }',
      '.cw-md h3 { font-size: 13px; }',
      '.cw-md h4 { font-size: 12px; }',
      '.cw-md strong { font-weight: 600; }',
      '.cw-md em { font-style: italic; }',
      // 引用块除了左边框还给一层极淡底：深色主题下引用与正文同为浅色字，
      // 只靠左边框分不开，加了底才看得出「这一段是引来的」。
      '.cw-md blockquote { margin: 8px 0; padding: 4px 10px; border-left: 2px solid var(--dsw-alias-label-caption, currentColor); border-radius: 0 4px 4px 0; background: color-mix(in srgb, var(--dsw-alias-label-primary, currentColor) 4%, transparent); }',
      // 行内代码同理不写 color：主题插件的 `code:not(pre code)` 会刷成它自己的
      // 行内代码色。底色仍由我们叠——主题插件只上色，不管底。
      '.cw-md code { font-family: var(--dsw-font-markdown-code-font-family, var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace)); font-size: 11px; padding: 1px 4px; border-radius: 4px; border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.25)); background: color-mix(in srgb, var(--dsw-alias-label-primary, currentColor) 8%, transparent); }',
      // 代码块用宿主给的 markdown-code-block：这个 token 亮暗两套差异够大
      // （rgb(249,250,251) / rgb(27,27,28)），本身就跟着主题走。
      '.cw-md pre { margin: 8px 0; padding: 8px; border-radius: 6px; border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.25)); background: var(--dsw-alias-markdown-code-block, transparent); overflow: auto; max-height: 220px; }',
      '.cw-md pre code { padding: 0; border: 0; background: transparent; white-space: pre-wrap; word-break: break-all; }',
      // 链接不写 color：主题插件用 `.markdown a`（0,1,1）刷色，我们的 `.cw-md a`
      // 也是 0,1,1，靠注入顺序决胜——写在插件样式表之后才赢，不可靠。
      // 只留下划线，颜色交给它。
      '.cw-md a { text-decoration: underline; text-underline-offset: 2px; }',
      '.cw-md ul, .cw-md ol { margin: 0 0 8px; padding-left: 20px; }',
      '.cw-md li { margin: 2px 0; }',
      '.cw-md hr { border: 0; border-top: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.25)); margin: 10px 0; }',
      // 表格：侧栏窄，宽表只能横向滑。外层 wrap 单独承担滚动，`width: max-content`
      // 让表格按内容撑开、`min-width: 100%` 让短表铺满容器——两者配合，短表不缩水、
      // 长表不把整页顶宽。单元格允许换行（默认），只有表头不换行，避免表头被挤成竖排。
      '.cw-md-table-wrap { margin: 8px 0; max-width: 100%; overflow-x: auto; }',
      '.cw-md table { border-collapse: collapse; width: max-content; min-width: 100%; font-size: 11px; }',
      '.cw-md th, .cw-md td { padding: 4px 8px; border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.3)); text-align: left; vertical-align: top; }',
      // 表头底与斑马纹同样不能用 bg-layer-2：亮色下它是纯白，表头和白纸没区别。
      // 用 label-primary 反色叠 6% / 3%，亮色得浅灰、深色得深灰，两边都有层次。
      '.cw-md th { font-weight: 600; white-space: nowrap; background: color-mix(in srgb, var(--dsw-alias-label-primary, currentColor) 7%, transparent); color: var(--dsw-alias-label-primary, inherit); }',
      '.cw-md tbody tr:nth-child(even) td { background: color-mix(in srgb, var(--dsw-alias-label-primary, currentColor) 3%, transparent); }',
      // Narrow side pane: stack the resource tree above its preview, give form
      // inputs room to shrink, and reclaim horizontal padding. `.cw-body-flush`
      // and `.cw-frame` are intentionally untouched: they form the flex chain
      // that keeps the live iframe/canvas at full height (see the note above).
      // 占位 logo 的动效：只在系统允许动效时播放。
      '@media (prefers-reduced-motion: no-preference) {'
        + '.cw-idle-ring { animation: cw-idle-spin 7s linear infinite; transform-origin: 48px 48px; }'
        + '.cw-idle-play { animation: cw-idle-pulse 1800ms ease-in-out infinite; transform-origin: 48px 48px; }'
        + '}',
      '@keyframes cw-idle-spin { to { transform: rotate(360deg); } }',
      '@keyframes cw-idle-pulse { 0%, 100% { opacity: 1; } 50% { opacity: .45; } }',
      '@container (max-width: 560px) {'
        + '.cw-tabs, .cw-status, .cw-actions, .cw-runline, .cw-tools { padding-left: 8px; padding-right: 8px; }'
        + '.cw-status { gap: 6px; }'
        + '.cw-split { flex-direction: column; }'
        + '.cw-split-tree, .cw-split-preview { flex: 0 0 auto; width: 100%; max-height: 50%; border-left: 0; }'
        + '.cw-split-tree { border-bottom: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.25)); }'
        // 文档页在窄侧栏里也上下叠：左列压到 40% 高，正文占剩下的。
        + '.cw-docs { flex-direction: column; }'
        + '.cw-docs-list { flex: 0 0 auto; max-height: 38%; border-right: 0; border-bottom: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.25)); }'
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
     * 当前正在显示的那个面板所属的会话 id。
     *
     * 工作台里「选中的项目 / 平台 / 调试开关」是按**工作区**存的，而一个请求属于哪个
     * 工作区只有 Host 能从会话头上解析出来——所以每条路由都得带上 `sid`。以前只有
     * `/state`、`/projects`、`/project` 这几条带，其余（`/build`、`/run`、`/settings`、
     * `/assets`、`/docs`、`/preview`）一律落到进程级默认值，于是 A 工作区打开的项目
     * 会出现在 B 工作区的面板里。
     *
     * 面板跨会话保活，所以这个值跟着「最后渲染的那个面板」走：同时只有一屏是用户
     * 正在看的那一屏，其余面板重新渲染时会自己把它改回来。
     */
    let activeSessionId = null

    /** 把 `sid` 拼进一条路径；已经带了就不重复拼。 */
    function withSid(path, sid) {
      if (typeof sid !== 'string' || sid === '') return path
      if (path.indexOf('sid=') !== -1) return path
      return path + (path.indexOf('?') === -1 ? '?' : '&') + 'sid=' + encodeURIComponent(sid)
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
        response = await fetch(ROUTE_PREFIX + withSid(path, activeSessionId), options)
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
    // markdown 渲染。
    //
    // 面板的说明文字要分层次（标题、加粗、引用、行内代码、链接），但 client builtin 里
    // 没有 markdown 库，也不该为几段提示再拉一个依赖进来。这里的做法是：
    //   - 只解析面板自己会写的那一小撮语法，遇到不懂的字符原样吐出去；
    //   - 一律用 `h()` 构造元素，绝不拼 HTML 字符串（没有 innerHTML，也就没有注入面）；
    //   - 任何畸形输入（未闭合的 ** / 反引号 / ``` 代码块、超长单行、深层嵌套）都必须
    //     走完而不抛异常、不死循环——渲染失败会让整块面板变白，比少画几层严重得多。
    // -----------------------------------------------------------------------

    /** markdown 源文本上界：超出部分截断，避免一段超长文本撑出上万节点。 */
    const MARKDOWN_MAX_CHARS = 20000

    /** 行内嵌套的上限；超过之后剩下的标记按字面量处理，递归不会打穿。 */
    const MARKDOWN_MAX_DEPTH = 8

    /**
     * 链接白名单：只放行明确安全的协议。
     *
     * 面板拿到的 hint 有一部分来自 Host 的错误信息，`javascript:` 之类的链接一旦被当成
     * `<a href>` 渲染就是一个可点的执行入口，所以不放行的 scheme 直接退化成纯文字。
     */
    function isSafeMarkdownUrl(url) {
      const lowered = String(url).replace(/[\u0000-\u0020]/g, '').toLowerCase()
      if (lowered === '') return false
      const scheme = /^([a-z][a-z0-9+.-]*):/.exec(lowered)
      if (scheme === null) return true
      return ['http', 'https', 'mailto'].indexOf(scheme[1]) !== -1
    }

    /**
     * 行内标记：`code`、**strong**、*em*、[text](url)，以及反斜杠转义。
     *
     * 逐字符扫描而不是用正则：未闭合的标记在这里天然退化成字面量（用户看到的是自己
     * 写的星号），不会像贪婪正则那样把后半段文字整段吃掉。
     */
    function renderInline(source, keyPrefix, depth) {
      const text = typeof source === 'string' ? source : ''
      const level = typeof depth === 'number' ? depth : 0
      const prefix = typeof keyPrefix === 'string' ? keyPrefix : 'md'
      let seq = 0
      const nodes = []
      let buffer = ''
      let index = 0
      const nextKey = tag => prefix + ':' + tag + seq++
      const flush = () => {
        if (buffer !== '') {
          nodes.push(buffer)
          buffer = ''
        }
      }
      while (index < text.length) {
        const rest = text.slice(index)
        // 转义只在后面还有字符时生效；末尾的单个反斜杠原样保留。
        if (rest.charAt(0) === '\\' && rest.length > 1) {
          buffer += rest.charAt(1)
          index += 2
          continue
        }
        // 行内代码优先：代码里的星号和方括号都是字面量。
        if (rest.charAt(0) === '`') {
          const end = rest.indexOf('`', 1)
          if (end > 1) {
            flush()
            nodes.push(h('code', { key: nextKey('c') }, rest.slice(1, end)))
            index += end + 1
            continue
          }
        }
        if (level < MARKDOWN_MAX_DEPTH && rest.slice(0, 2) === '**') {
          const end = rest.indexOf('**', 2)
          if (end > 2) {
            flush()
            const inner = renderInline(rest.slice(2, end), nextKey('b'), level + 1)
            nodes.push(h('strong', { key: nextKey('sb') }, inner))
            index += end + 2
            continue
          }
        }
        if (level < MARKDOWN_MAX_DEPTH && rest.charAt(0) === '*') {
          const end = rest.indexOf('*', 1)
          if (end > 1) {
            flush()
            const inner = renderInline(rest.slice(1, end), nextKey('i'), level + 1)
            nodes.push(h('em', { key: nextKey('si') }, inner))
            index += end + 1
            continue
          }
        }
        if (rest.charAt(0) === '[') {
          const close = rest.indexOf(']')
          if (close > 1 && rest.charAt(close + 1) === '(') {
            const end = rest.indexOf(')', close + 2)
            if (end > close + 2) {
              const label = rest.slice(1, close)
              const url = rest.slice(close + 2, end).trim()
              if (isSafeMarkdownUrl(url)) {
                flush()
                const inner = renderInline(label, nextKey('a'), level + 1)
                nodes.push(h('a', {
                  key: nextKey('sa'),
                  href: url,
                  target: '_blank',
                  rel: 'noreferrer noopener',
                }, inner))
                index += end + 1
                continue
              }
            }
          }
        }
        buffer += rest.charAt(0)
        index += 1
      }
      flush()
      return nodes
    }

    /** 这一行是否会开启一个新的块级元素（段落遇到它就要收尾）。 */
    function isMarkdownBlockStart(line) {
      return /^\s*```/.test(line)
        || /^\s{0,3}#{1,4}\s+/.test(line)
        || /^\s{0,3}>/.test(line)
        || /^\s*(?:[-*+]|\d+\.)\s+/.test(line)
        || /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)
    }

    /**
     * 按 `|` 拆一行表格，去掉首尾多余的分隔符。
     *
     * `\|` 是转义的竖线，要还原成普通字符而不是分列——否则单元格里写 `a \| b`
     * 会被多切一刀。只处理 `\|` 这一种转义，其它反斜杠原样留着。
     */
    function splitTableRow(line) {
      let text = line.trim()
      if (text.charAt(0) === '|') text = text.slice(1)
      if (text.charAt(text.length - 1) === '|') text = text.slice(0, -1)
      const cells = []
      let buffer = ''
      let index = 0
      while (index < text.length) {
        const char = text.charAt(index)
        if (char === '\\' && text.charAt(index + 1) === '|') {
          buffer += '|'
          index += 2
          continue
        }
        if (char === '|') {
          cells.push(buffer.trim())
          buffer = ''
        } else {
          buffer += char
        }
        index += 1
      }
      cells.push(buffer.trim())
      return cells
    }

    /** 表格的分隔行：每一格都是 `---`、`:---`、`---:` 或 `:---:`。 */
    function isTableDelimiterRow(line) {
      if (!/^\s*\|?[\s:|-]+\|?\s*$/.test(line)) return false
      const cells = splitTableRow(line)
      if (cells.length === 0) return false
      return cells.every(cell => /^:?-+:?$/.test(cell))
    }

    /**
     * `lines[at]` 是否是一张表的开头——GFM 要求「表头行 + 分隔行」两行连着，
     * 列数还得对得上。只凭一行 `| a | b |` 不认：正文里随手写根竖线不该变成表格。
     */
    function isTableStart(lines, at) {
      if (at + 1 >= lines.length) return false
      if (lines[at].indexOf('|') < 0) return false
      if (!isTableDelimiterRow(lines[at + 1])) return false
      const header = splitTableRow(lines[at])
      const delimiters = splitTableRow(lines[at + 1])
      return header.length > 0 && header.length === delimiters.length
    }

    /** 分隔行里的对齐标记转成 `text-align` 的值；没写就返回 null（走默认左对齐）。 */
    function tableAlign(cell) {
      const left = cell.charAt(0) === ':'
      const right = cell.charAt(cell.length - 1) === ':'
      if (left && right) return 'center'
      if (right) return 'right'
      if (left) return 'left'
      return null
    }

    /**
     * 把文档切成「块」：每块是一段连续的源码行，渲染后是独立的块级元素。
     *
     * 块边界必须和 `renderBlock` 的识别规则**完全一致**，否则会出现「点了
     * 这一段、渲染的却是那一段」。所以这里不另写一套识别规则，而是共用同一组
     * 谓词（`isMarkdownBlockStart` / `isTableStart` / `isTableDelimiterRow`）。
     * 两处要一起改——这是这个方案唯一的维护成本。
     *
     * 返回 `[{ start, end, charStart, charEnd, kind }]`：`start`/`end` 是行号
     * （`end` 不含），`charStart`/`charEnd` 是在源码里的字符偏移（同样不含
     * `charEnd` 处的那个换行符）。块内编辑要用字符偏移去 `slice` 源码、
     * 改完再拼回去，所以两套坐标都给。
     *
     * 空行也是块（`kind: 'blank'`）：它占一个可点击的位置，点它就能在中间插
     * 一个新段落，否则用户想在两段之间加一段时无处可点。
     */
    function docBlocks(text) {
      const lines = String(text === undefined || text === null ? '' : text).replace(/\r\n?/g, '\n').split('\n')
      // 每行在源码里的起始字符偏移。最后一行后面没有换行符，但 `lineStart`
      // 依然按「前面每行长度 +1」算，`charEnd` 用 `lineStart[start + n]` 自然正确。
      const lineStart = []
      let cursor = 0
      for (let i = 0; i < lines.length; i += 1) {
        lineStart.push(cursor)
        cursor += lines[i].length + 1
      }
      const blocks = []
      const push = (start, end, kind) => {
        const charStart = lineStart[start]
        // 不包含行尾那个换行符：`draft.slice(charStart, charEnd)` 就是这一块
        // 的源码原文。含了换行的话，textarea 里会永远多一个空行，而拼回去时
        // 又会被下一个块开头的换行再叠一层。
        const charEnd = lineStart[end - 1] + lines[end - 1].length
        blocks.push({
          start: start,
          end: end,
          charStart: charStart,
          charEnd: charEnd,
          // 源码原文顺便带上：渲染要用它，编辑要用它，调用方不必再切一次。
          source: lines.slice(start, end).join('\n'),
          kind: kind,
        })
      }
      let index = 0
      while (index < lines.length) {
        const start = index
        const line = lines[index]

        if (/^\s*$/.test(line)) {
          push(start, start + 1, 'blank')
          index = start + 1
          continue
        }

        // 代码块：吃到闭合的 ``` 或文末。未闭合时吃到文末——和渲染器一致。
        if (/^\s*```/.test(line)) {
          index += 1
          while (index < lines.length && !/^\s*```/.test(lines[index])) index += 1
          if (index < lines.length) index += 1
          push(start, index, 'code')
          continue
        }

        if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
          push(start, start + 1, 'hr')
          index = start + 1
          continue
        }

        if (/^\s{0,3}#{1,4}\s+/.test(line)) {
          push(start, start + 1, 'heading')
          index = start + 1
          continue
        }

        if (/^\s{0,3}>/.test(line)) {
          index += 1
          while (index < lines.length && /^\s{0,3}>/.test(lines[index])) index += 1
          push(start, index, 'quote')
          continue
        }

        if (/^\s*(?:[-*+]|\d+\.)\s+/.test(line)) {
          index += 1
          while (index < lines.length && /^\s*(?:[-*+]|\d+\.)\s+/.test(lines[index])) index += 1
          push(start, index, 'list')
          continue
        }

        if (isTableStart(lines, index)) {
          index += 2
          while (index < lines.length && lines[index].trim() !== '' && lines[index].indexOf('|') >= 0) index += 1
          push(start, index, 'table')
          continue
        }

        // 段落：先吃掉当前行，再吃到空行或下一个块级开头。
        index = start + 1
        while (index < lines.length) {
          if (/^\s*$/.test(lines[index])) break
          if (isMarkdownBlockStart(lines[index])) break
          if (isTableStart(lines, index)) break
          index += 1
        }
        push(start, index, 'paragraph')
      }
      return blocks
    }

    /**
     * 字符偏移 `caret` 落在第几个块里。
     *
     * 区间用**闭区间** `[charStart, charEnd]`，两端都算这一块。这很重要：用户
     * 在一段末尾打完最后一个字时，光标正好停在 `charEnd` 上，若按开区间算就会
     * 落到下一个块（通常是空行块），表现为「打着打着字，编辑框突然变空了」。
     *
     * 块与块之间至少隔一个换行符，所以 `charEnd` 与下一块的 `charStart` 不会
     * 相同（除非下一块是空块，那时两者的值相差 1），闭区间不会产生歧义。
     *
     * 越界归首/末块：光标在文首之前或文末之后时，总得有个块接着。
     */
    function blockAtOffset(blocks, caret) {
      if (blocks.length === 0) return -1
      for (let i = 0; i < blocks.length; i += 1) {
        if (caret >= blocks[i].charStart && caret <= blocks[i].charEnd) return i
      }
      return caret < blocks[0].charStart ? 0 : blocks.length - 1
    }

    /**
     * 渲染单个块。
     *
     * 支持的块级语法：`#`~`####` 标题、段落、`>` 引用、`-`/`*`/`+` 与 `1.` 列表、
     * ``` 代码块、`---` 分隔线、GFM 表格（表头 + 分隔行 + 数据行）；行内语法见
     * `renderInline`。未闭合的代码块吃到文末，
     * 未闭合的行内标记按字面量保留——两种都是「用户少打了几个字符」，不该变成一个错误。
     *
     * 实测的降级行为（不是理想行为，是刻意不做的取舍；写在这里免得后来者当成 bug 去修）：
     * - 引用块内的列表不解析：`"> 引用\n> - a\n> - b"` 合并成单个 blockquote，正文是
     *   「引用 - a - b」，不产出 ul。引用只剥一层 `>` 再当行内文本排版，不为它另开块级解析。
     * - 嵌套引用 `>>` 退化为字面量：只剥一层标记，多出来的 `>` 原样留在文字里。
     * - 未闭合的 ``` fence 一直吃到文末：后面的标题、正文会整段被吞进同一个 pre。
     *   这是「少打一个 fence」的自然结果，比把它当段落拆开更好解释。
     */
    /**
     * 标题的锚点 id，与后端 `slugifyHeading` 必须逐字符一致。
     *
     * 规则只有一份权威实现（`src/workbench/docs.ts`），这里是**镜像**，因为浏览器半
     * 拿不到后端函数。镜像的风险是漂移，所以 `verify-docs.mjs` 里用同一组样例同时
     * 喂给两边比对——那一条断言就是防漂移的闸。
     *
     * 索引页里的 `文件.md#小节` 之所以能点进去，靠的就是这里的 id 与那边的 slug
     * 是同一个字符串。
     */
    function headingSlug(text) {
      return String(text)
        .trim()
        .toLowerCase()
        .replace(/[`*_~[\]()<>#!?:;,.·、。，；：！？「」『』《》〈〉“”‘’|\\/]/g, '')
        .replace(/\s+/g, '-')
        .replace(/-+/g, '-')
        .replace(/^-|-$/g, '')
    }

    /**
     * 给一份文档的所有标题算出 id，重复的按出现顺序加 `-2`、`-3`。
     *
     * 与后端 `extractHeadings` 同一套规则，包括「围栏代码块里的 # 不算标题」。
     * 这里只需要 id，所以返回的是 slug 数组而不是完整的 heading 对象。
     */
    function headingIds(text) {
      const ids = []
      const seen = new Map()
      let fence = null
      for (const line of String(text).split('\n')) {
        const fenceMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
        if (fenceMatch !== null) {
          const run = fenceMatch[1]
          const info = fenceMatch[2]
          if (fence === null) {
            fence = { marker: run.charAt(0), length: run.length }
            continue
          }
          if (run.charAt(0) === fence.marker && run.length >= fence.length && info.trim() === '') {
            fence = null
            continue
          }
        }
        if (fence !== null) continue
        const match = /^ {0,3}(#{1,6})[ \t]+(.*?)[ \t]*#*[ \t]*$/.exec(line)
        if (match === null) continue
        const base = headingSlug(match[2])
        if (base === '') continue
        const count = seen.get(base) === undefined ? 0 : seen.get(base)
        seen.set(base, count + 1)
        ids.push(count === 0 ? base : base + '-' + (count + 1))
      }
      return ids
    }

    /**
     * 渲染一个块。
     *
     * @param block - `docBlocks` 切出来的块。
     * @param ctx - 可选，跨块共享的渲染上下文。目前只有一个字段 `slugs`：
     *   标题的锚点要去重（第二个「核心循环」是 `核心循环-2`），而去重必须知道
     *   前面出现过什么，单看一块算不出来。调用方按文档顺序传同一个 Map 进来，
     *   块与块之间就共享了这份计数。不给就退化成「每个标题都用自己的 slug」，
     *   即只有重复标题才会撞 id——而重复标题本来就少见。
     */
    function renderBlock(block, ctx) {
      const slugs = ctx === undefined || ctx === null || ctx.slugs === undefined ? null : ctx.slugs
      const key = 'md-b' + block.start
      const slice = block.source.split('\n')
      const prefix = kind => 'md-' + kind + block.start

      if (block.kind === 'blank') return null

      // 代码块：`slice[0]` 是开 fence，闭合时最后一行也是 fence。内容原样保留，
      // 不解析里面的任何标记——这正是代码块的意义。
      if (block.kind === 'code') {
        const closed = slice.length > 1 && /^\s*```/.test(slice[slice.length - 1])
        const body = slice.slice(1, closed ? slice.length - 1 : slice.length)
        return h('pre', { key: key }, h('code', null, body.join('\n')))
      }

      if (block.kind === 'hr') return h('hr', { key: key })

      if (block.kind === 'heading') {
        const match = /^\s{0,3}(#{1,4})\s+(.*)$/.exec(slice[0])
        // 切块谓词和这里用的是同一个正则，匹配不上只可能是两块规则被改歪了。
        // 退回 null（不渲染）比抛异常好：一份文档不该因为一处识别失败整页白掉。
        if (match === null) return null
        const text = match[2].trim()
        const base = headingSlug(text)
        let id = base
        if (slugs !== null && base !== '') {
          const count = slugs.get(base) === undefined ? 0 : slugs.get(base)
          slugs.set(base, count + 1)
          id = count === 0 ? base : base + '-' + (count + 1)
        }
        return h('h' + match[1].length, { key: key, id: id === '' ? undefined : id }, renderInline(text, prefix('h')))
      }

      if (block.kind === 'quote') {
        const quoted = slice.map(line => line.replace(/^\s{0,3}>\s?/, ''))
        return h('blockquote', { key: key }, renderInline(quoted.join(' '), prefix('q')))
      }

      if (block.kind === 'list') {
        const ordered = /^\s*\d+\.\s+/.test(slice[0])
        const items = slice.map(line => {
          const match = /^\s*(?:[-*+]|\d+\.)\s+(.*)$/.exec(line)
          return match === null ? line : match[1]
        })
        const tag = ordered ? 'ol' : 'ul'
        return h(tag, { key: key }, items.map((text, itemIndex) =>
          h('li', { key: 'md-li' + block.start + '-' + itemIndex }, renderInline(text, 'md-li' + block.start + '-' + itemIndex))))
      }

      // 表格：`slice[0]` 表头、`slice[1]` 分隔行、其后是数据行。列数按表头算，
      // 多写的单元格丢掉、少写的补空——这样列不会因为某一行少一根竖线就整体错位。
      // 外层包一层可横向滚动的容器：侧栏很窄，宽表格只能横向滑，不能把整页撑宽。
      if (block.kind === 'table') {
        const header = splitTableRow(slice[0])
        const aligns = splitTableRow(slice[1]).map(tableAlign)
        const rows = slice.slice(2).map(splitTableRow)
        const cellStyle = column => (aligns[column] === null || aligns[column] === undefined
          ? null
          : { textAlign: aligns[column] })
        const cellOf = (tag, text, rowIndex, column) => h(tag, {
          key: 'md-' + tag + block.start + '-' + rowIndex + '-' + column,
          style: cellStyle(column),
        }, renderInline(text, 'md-' + tag + block.start + '-' + rowIndex + '-' + column))
        return h('div', { key: key, className: 'cw-md-table-wrap' },
          h('table', null,
            h('thead', null,
              h('tr', null, header.map((cell, column) => cellOf('th', cell, 0, column)))),
            rows.length === 0
              ? null
              : h('tbody', null, rows.map((row, rowIndex) =>
                h('tr', { key: 'md-tr' + block.start + '-' + rowIndex },
                  header.map((_, column) =>
                    cellOf('td', row[column] === undefined ? '' : row[column], rowIndex + 1, column)))))))
      }

      // 段落：块边界已经把「吃到空行或下一个块级开头」做完了，这里整块就是一段。
      // 行间换行合成一个空格，是 markdown 的软换行。
      return h('p', { key: key }, renderInline(slice.join(' '), prefix('p')))
    }

    /**
     * 渲染一份文档，返回块级元素数组（不含外层 `.cw-md`）。
     *
     * 单独暴露出来是给块级编辑器用的：编辑器要把每个块包进自己的可编辑容器，
     * 只能拿到元素数组自己拼，不能要一个已经包好的 `div.cw-md`。
     */
    function renderMarkdownBlocks(text) {
      const source = text.length > MARKDOWN_MAX_CHARS
        ? text.slice(0, MARKDOWN_MAX_CHARS) + '\n\n（内容过长，后面的部分没有渲染）'
        : text
      const nodes = []
      // 标题 id 的去重计数跨块共享，所以按文档顺序传同一个 Map。
      const ctx = { slugs: new Map() }
      docBlocks(source).forEach(block => {
        const node = renderBlock(block, ctx)
        if (node !== null) nodes.push(node)
      })
      return nodes
    }

    function renderMarkdown(text, extraProps) {
      const extra = extraProps || {}
      // `cw-md` 始终在类名里：调用处只追加自己的类（例如 cw-err-hint 的外边距），
      // 不会因为传了 className 就把作用域样式整个顶掉。
      const root = Object.assign({}, extra, {
        className: extra.className === undefined ? 'cw-md' : 'cw-md ' + extra.className,
      })
      if (typeof text !== 'string' || text === '') return h('div', root)
      return h('div', root, renderMarkdownBlocks(text))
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
        // hint 是「下一步做什么」，Host 的文案里常带 `代码`、**重点** 和链接；
        // 交给 renderMarkdown，让下一步读起来有层次。类名由 renderMarkdown 合并成
        // `cw-md cw-err-hint`：外边距走 .cw-err-hint，颜色层级走 .cw-md.cw-err-hint
        // （secondary），两者分工见样式表里那条注释。
        error.hint ? renderMarkdown(String(error.hint), { className: 'cw-err-hint' }) : null,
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

    /**
     * Run-flow state machine: idle → building → ready | built | failed.
     *
     * `mode` 记着在途任务是「运行」（构建完接着起预览）还是「构建」（只构建），轮询到
     * 成功时才知道该走哪条路。
     */
    function idleRun() {
      return { phase: 'idle', mode: null, taskId: null, platform: null, startedAt: 0, url: null, port: null, exitCode: null, errorLine: null, logPath: null, durationMs: null, sizeBytes: null }
    }

    /** 一个在途任务的初始状态；除了任务本身的四个字段，其余都是空位。 */
    function buildingRun(mode, taskId, platform, startedAt) {
      return Object.assign(idleRun(), { phase: 'building', mode, taskId, platform, startedAt })
    }

    /** Host 报的在途构建：`/state.lastBuild` 在有任务跑着时就是它。 */
    function buildingRunOf(task) {
      return buildingRun('build', task.taskId, task.platform, task.startedAt)
    }

    /** 轮询到失败：把 Host 的任务视图抄成面板的失败卡要的几个字段。 */
    function failedRun(task) {
      return Object.assign(idleRun(), {
        phase: 'failed',
        taskId: task.taskId,
        platform: task.platform,
        exitCode: task.exitCode,
        errorLine: task.errorLine,
        logPath: task.logPath,
      })
    }

    /** 标签页，按画出来的顺序；第一个也是默认停在的那一页。 */
    const TABS = [['game', '游戏'], ['docs', '文档'], ['assets', '资源'], ['params', '参数']]
    /** 游戏页「方向」下拉框的选项。 */
    const ORIENTATIONS = [['landscape', '横屏'], ['portrait', '竖屏']]
    /** 项目下拉框里「选择文件夹…」那一项的值：不会和任何真实路径撞上。 */
    const PICK_FOLDER = '__pick_folder__'

    /**
     * The URL the preview iframe should load.
     *
     * 「运行」就是实时预览，没有模式切换：iframe 固定指向手机壳（`/__device/`），它把游戏
     * 包在两个交替的 iframe 里，负责输入映射，并在资源变化时自动重建。手机壳与预览服务器
     * 同源，不涉及跨域。
     *
     * @param orientation - 游戏页「方向」下拉框的当前值。竖屏时带上 `?orientation=portrait`，
     *   手机壳就按竖屏起来；横屏是它的默认值，不带参数。
     * @param sid - 当前会话 id。同一个项目可能同时开着两个会话，两个面板各自嵌一个壳，
     *   都连同一个预览服务器；带上 sid，壳才知道哪条试玩指令是自己的。
     */
    function previewUrlOf(url, orientation, sid) {
      if (typeof url !== 'string' || url === '') return url
      const base = url.endsWith('/') ? url + '__device/' : url + '/__device/'
      const query = []
      if (orientation === 'portrait') query.push('orientation=portrait')
      if (typeof sid === 'string' && sid !== '') query.push('sid=' + encodeURIComponent(sid))
      return query.length === 0 ? base : base + '?' + query.join('&')
    }

    /**
     * 嵌进来的手机壳 iframe。
     *
     * 主题切换时只往它 postMessage，绝不改 `src`：重载壳等于把正在跑的游戏、agent 试玩和
     * 真机链路全部重置。壳挂载时 React 调用这个 ref，卸载时调用 ref(null)。
     */
    let deviceFrame = null

    /** 主题消息的类型；壳按这个字符串认（见 `src/preview/device.ts` 的 THEME_TYPE）。 */
    const DEVICE_THEME_TYPE = 'dsh-cocos-workbench:theme'

    /**
     * 推给壳的白名单语义 token。
     *
     * 只发壳自己的界面要用的那几个：机身、黑屏、游戏画面、二维码白底都是实物/内容色，不跟
     * 主题走。键名必须和壳里的 THEME_VARS 一一对应。
     */
    const DEVICE_THEME_TOKENS = {
      labelPrimary: '--dsw-alias-label-primary',
      labelSecondary: '--dsw-alias-label-secondary',
      labelTertiary: '--dsw-alias-label-tertiary',
      bgBase: '--dsw-alias-bg-base',
      bgLayer2: '--dsw-alias-bg-layer-2',
      borderL1: '--dsw-alias-border-l1',
      borderL2: '--dsw-alias-border-l2',
      brandPrimary: '--dsw-alias-brand-primary',
      interactiveBgHover: '--dsw-alias-interactive-bg-hover',
      stateSuccess: '--dsw-alias-state-success-primary',
      stateWarn: '--dsw-alias-state-warn-primary',
      stateError: '--dsw-alias-state-error-primary',
      fontFamily: '--dsw-font-family',
    }

    /** 宿主主题服务；注入没到位时是 null。 */
    function themeService() {
      try {
        const service = hostContext !== null ? hostContext.theme : null
        return service !== null && service !== undefined && typeof service.getTheme === 'function' ? service : null
      } catch (error) {
        return null
      }
    }

    /**
     * 给手机壳的主题消息。
     *
     * 只带白名单语义 token，值从 body 的 computed style 现读：内置明暗主题的基础色写在
     * 样式表里，`getTheme().active.tokens` 可能为空。壳不认主题 id，只认 colorScheme。
     */
    function deviceThemeMessage() {
      const message = { type: DEVICE_THEME_TYPE, tokens: {} }
      try {
        const service = themeService()
        const theme = service === null ? null : service.getTheme()
        if (theme !== null && theme !== undefined && theme.active !== null && theme.active !== undefined
          && typeof theme.active.colorScheme === 'string') message.colorScheme = theme.active.colorScheme
      } catch (error) {
        /* 主题服务不可用：只发 token，壳保留默认 */
      }
      let bodyStyle = null
      let rootStyle = null
      try { bodyStyle = document.body !== null ? getComputedStyle(document.body) : null } catch (error) { bodyStyle = null }
      try { rootStyle = getComputedStyle(document.documentElement) } catch (error) { rootStyle = null }
      for (const key of Object.keys(DEVICE_THEME_TOKENS)) {
        const name = DEVICE_THEME_TOKENS[key]
        const value = (bodyStyle !== null ? bodyStyle.getPropertyValue(name) : '').trim()
          || (rootStyle !== null ? rootStyle.getPropertyValue(name) : '').trim()
        if (value !== '') message.tokens[key] = value
      }
      return message
    }

    /** 把当前主题推给壳。壳没挂载、或地址还没定，就什么都不做。 */
    function pushDeviceTheme() {
      const frame = deviceFrame
      if (frame === null) return
      let origin = ''
      try { origin = new URL(String(frame.src || ''), window.location.href).origin } catch (error) { return }
      if (origin === '' || origin === 'null') return
      let win = null
      try { win = frame.contentWindow } catch (error) { win = null }
      if (win === null) return
      try { win.postMessage(deviceThemeMessage(), origin) } catch (error) { /* 文档还没建好：load 后会再发一次 */ }
    }

    /** iframe 的 ref：记下壳，卸载时清掉。 */
    function bindDeviceFrame(node) {
      deviceFrame = node
    }

    /** agent 起了预览或正在试玩时为真：面板据此自己切到预览。 */
    function playtestWantsPreview(data) {
      const playtest = data === null || data === undefined ? null : data.playtest
      return playtest !== null && playtest !== undefined && (playtest.wantsShell === true || playtest.active === true)
    }

    /** 试玩进行中：面板的其余操作锁住，只留「停止 agent 会话」。 */
    function playtestActive(data) {
      return data !== null && data !== undefined && data.playtest !== null && data.playtest !== undefined && data.playtest.active === true
    }

    /** The whole workbench tab body. `sid` identifies the conversation, not the project. */
    function WorkbenchPage(props) {
      const sid = props && props.sid ? props.sid : null
      // 每次渲染都把「当前这一屏」记到模块级：`api()` 用它给每条请求补 `sid`。
      activeSessionId = sid
      const t = typeof props.t === 'function' ? props.t : key => COPY[key] || key
      const [state, setState] = useState(null)
      const [stateError, setStateError] = useState(null)
      // 'game' | 'assets' | 'params'。「游戏」排第一个，也是默认停在的那一页；预览就住在
      // 它的正文里，所以不再有「预览接管整个面板」的视图。
      const [tab, setTab] = useState('game')
      // 游戏页「方向」下拉框的值：决定待机手机壳是横是竖，运行时经地址参数传给手机壳。
      const [orientation, setOrientation] = useState('landscape')
      const [run, setRun] = useState(idleRun)
      const [runError, setRunError] = useState(null)
      const [now, setNow] = useState(Date.now())
      // agent 试玩的锁定态：Host 连不上时（stateFailures）先撤遮罩，别把人锁在面板外。
      const [lockLost, setLockLost] = useState(false)
      const stateFailures = React.useRef(0)
      // -- project picker: candidates listed from this session's workspace --
      // `projects` stays null until the first /projects answer, so the UI can
      // tell "not asked yet" from "asked, found nothing". `projectsError` is a
      // separate slot from `stateError`: a failed listing must not blank out a
      // workbench that is otherwise fine, and vice versa.
      const [projects, setProjects] = useState(null)
      const [projectsError, setProjectsError] = useState(null)
      const [picking, setPicking] = useState(false)
      // 刚被取消的构建 id：Host 那边要过一会儿才把任务标成结束，这期间对账不能再把
      // 它当成在途构建捡回来。
      const [cancelledId, setCancelledId] = useState(null)
      const [platformSaving, setPlatformSaving] = useState(false)

      // 开关是工作台的总闸：没开时下面只画环境，项目、动作、tab 一概不画。
      // 旧版 Host 的 /state 没有 `tools` 字段，那时按关闭处理，开关本身也不画。
      const tools = state !== null && state.tools !== undefined ? state.tools : null
      const toolsOn = tools !== null && tools.enabled === true
      const toolsBlocked = tools !== null && tools.workspace === null
      const toolsReason = tools !== null && typeof tools.reason === 'string' ? tools.reason : ''

      // 在途的「起预览 / 起任务」请求的代数。切项目、关开关、停引擎时自增：请求返回后
      // 发现代数变了，说明它起的是旧项目的预览，而面板已经不等它了——刚起出来就收掉。
      const startEpoch = React.useRef(0)
      // /state 请求的序号。轮询、focus 刷新、切项目后的刷新会并发，只采用最新一次的响应：
      // 旧响应晚到会把面板拉回上一个项目或上一个状态。
      const stateSeq = React.useRef(0)

      // -- 把 Host 报的在途预览接回来 ----------------------------------------
      // 面板不是预览的唯一入口，页面重载、侧栏 tab 重挂载之后它也不记得自己起过的预览。
      // Host 还在跑的预览由 /state.preview 说话：run 空闲时接回来，状态条才会显示
      // 「运行中」并给出「停止」；关着开关时预览本来就该收掉，不接。
      const adoptRun = useCallback((data) => {
        setRun((previous) => {
          if (previous.phase !== 'idle') return previous
          if (data.tools === undefined || data.tools === null || data.tools.enabled !== true) return previous
          const preview = data.preview
          if (preview === null || preview === undefined || typeof preview.url !== 'string' || preview.url === '') return previous
          return Object.assign(idleRun(), {
            phase: 'ready',
            mode: 'run',
            platform: data.platform,
            startedAt: Date.now(),
            url: preview.url,
            port: preview.port,
          })
        })
      }, [])

      // -- /state: the chrome, and the fallback source of truth for preview --
      // 带 `sid`：工具开关是工作区级的，而它属于哪个工作区只有 Host 能从会话头上
      // 解析出来。tab 跨会话保活，换了会话往往就是换了工作区，所以 `sid` 一变就要重拉。
      //
      // agent 起了预览或开始试玩的那一刻，面板自己切到「游戏」页，用户不必再点；只切这一次：
      // 等待期里用户切到别的标签页是有意的，不该被定时轮询无声拉回去。
      const wantsRef = React.useRef(false)
      const notePlaytest = useCallback((data) => {
        const wants = playtestWantsPreview(data)
        if (wants && !wantsRef.current) setTab('game')
        wantsRef.current = wants
      }, [])

      const loadState = useCallback(async () => {
        const seq = ++stateSeq.current
        try {
          const data = await api('/state' + (sid === null ? '' : '?sid=' + encodeURIComponent(sid)))
          if (seq !== stateSeq.current) return null
          setState(data)
          setStateError(null)
          setLockLost(false)
          stateFailures.current = 0
          adoptRun(data)
          notePlaytest(data)
          return data
        } catch (error) {
          if (seq !== stateSeq.current) return null
          setStateError(error)
          // Host 连着三次答不上来：锁可能早就撤了，不能让人对着一块点不动的面板。
          stateFailures.current += 1
          if (stateFailures.current >= 3) setLockLost(true)
          return null
        }
      }, [sid, adoptRun, notePlaytest])

      /** 采用一份由 POST 直接带回的 /state（`/project`、`/tools` 的响应就是它），并作废更早发出的 GET。 */
      const applyState = useCallback((data) => {
        stateSeq.current += 1
        setState(data)
        setStateError(null)
        adoptRun(data)
        notePlaytest(data)
      }, [adoptRun, notePlaytest])

      useEffect(() => {
        installStyles()
        loadState()
      }, [loadState])

      // -- 回到这个窗口时对一次账 --------------------------------------------
      // 同一工作区的另一个窗口翻过开关后，这里收不到推送（浏览器半与 Host 之间只有
      // HTTP）。开关是低频操作，不值得为此轮询；窗口重新获得焦点、或页面重新可见时
      // 刷新一次就够了。工具表本身由 Host 同步到位，这里的滞后只是显示问题。
      useEffect(() => {
        const refresh = () => {
          if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
          void loadState()
        }
        // 逐个能力探测而不是假定宿主环境完整：没有 `window`（极简测试宿主）时这条
        // 刷新路径整个不存在，而 `/state` 的初次加载不受影响。
        const windowTarget = typeof window !== 'undefined' && typeof window.addEventListener === 'function' ? window : null
        const documentTarget = typeof document !== 'undefined' && typeof document.addEventListener === 'function' ? document : null
        if (windowTarget !== null) windowTarget.addEventListener('focus', refresh)
        if (documentTarget !== null) documentTarget.addEventListener('visibilitychange', refresh)
        return () => {
          if (windowTarget !== null) windowTarget.removeEventListener('focus', refresh)
          if (documentTarget !== null) documentTarget.removeEventListener('visibilitychange', refresh)
        }
      }, [loadState])

      // -- agent 试玩的对账 ----------------------------------------------------
      // 没有推送，只能定时问（见 AGENT_POLL_MS）。页面不可见时跳过：切回来时上面那个
      // focus / visibilitychange 监听会对一次账，隐藏期间问也没人看。
      useEffect(() => {
        const timer = timers.setInterval(() => {
          if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
          void loadState()
        }, AGENT_POLL_MS)
        return () => timers.clearInterval(timer)
      }, [loadState])

      // -- POST /playtest/stop：试玩期间面板唯一的出口 --------------------------
      const stopPlaytest = useCallback(async () => {
        setRunError(null)
        try {
          // 带 sid：只停自己这一屏的会话，别把同项目另一个会话的试玩一起收掉。
          await api('/playtest/stop' + (sid === null ? '' : '?sid=' + encodeURIComponent(sid)), { method: 'POST', body: {} })
        } catch (error) {
          setRunError(error)
        }
        loadState()
      }, [loadState, sid])

      // -- 锁定态的收尾 ---------------------------------------------------------
      // 锁住时鼠标点在操作区上只看到 not-allowed，所以点一下让横幅闪一下，说明原因就在那儿。
      const [lockFlash, setLockFlash] = useState(0)
      useEffect(() => {
        if (lockFlash === 0) return undefined
        const timer = timers.setTimeout(() => setLockFlash(0), 700)
        return () => timers.clearTimeout(timer)
      }, [lockFlash])
      const stopRef = React.useRef(null)
      const locked = playtestActive(state) && !lockLost
      /** 遮罩只挡得住鼠标：键盘也得挡。Tab 只去唯一的出口，别的键到了被遮住的操作区就停下。 */
      const guardKeys = (event) => {
        if (!locked) return
        const target = event.target
        const inBanner = target !== null && target !== undefined && typeof target.closest === 'function'
          && target.closest('.cw-agent-banner') !== null
        if (event.key === 'Tab') {
          event.preventDefault()
          if (stopRef.current !== null) stopRef.current.focus()
          return
        }
        if (inBanner) return
        event.preventDefault()
        event.stopPropagation()
      }

      // 试玩结束时在动作行留一句：用户刚被锁了一阵，得知道现在能操作了、为什么解锁。
      const wasActive = React.useRef(false)
      const [endedNote, setEndedNote] = useState(null)
      useEffect(() => {
        const playtest = state !== null && state !== undefined && state.playtest !== null && state.playtest !== undefined ? state.playtest : null
        const active = playtest !== null && playtest.active === true
        if (wasActive.current && !active && playtest !== null) {
          const reason = playtest.lastReason === 'user' ? '（已手动停止）' : playtest.lastReason === 'idle' ? '（agent 已停止操作）' : ''
          setEndedNote(t('playtestEnded') + reason)
          wasActive.current = active
          const timer = timers.setTimeout(() => setEndedNote(null), 6000)
          return () => timers.clearTimeout(timer)
        }
        wasActive.current = active
        return undefined
      }, [state, t])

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

      // -- POST /preview/stop ----------------------------------------------
      // 定义在 chooseProject 之前：换了项目也要用它把旧项目的预览收掉。
      const stopPreview = useCallback(async () => {
        setRunError(null)
        try {
          await api('/preview/stop', { method: 'POST', body: {} })
          setRun(idleRun())
          loadState()
        } catch (error) {
          setRunError(error)
        }
      }, [loadState])

      // -- POST /project: the one write both entry points share -------------
      // The Host decides what counts as a Cocos project and records the choice
      // in session memory; the client only reports what it got back. Refresh
      // /state afterwards so the top bar, the pages and the environment all
      // read the same answer.
      //
      // 换了项目时正在跑的预览属于旧项目：标题换了而预览没换就成了张冠李戴，所以先收掉，
      // 面板回到空闲；在途的构建不取消，让它跑完。
      const chooseProject = useCallback(async (path, session) => {
        if (!path) return null
        // 等响应期间在途的启动都属于旧项目，返回后作废（见 startEpoch）。
        startEpoch.current += 1
        setPicking(true)
        try {
          // 带 `sid`：这条路由的响应就是一份 /state，而工具开关是工作区级的——不带 sid
          // 解析不出工作区，`tools` 为 null，面板会先整个闪成关闭态，再由下一次 /state 拉回来。
          const data = await api('/project' + (session ? '?sid=' + encodeURIComponent(session) : ''), { method: 'POST', body: { path } })
          stateSeq.current += 1
          setState(data)
          setStateError(null)
          adoptRun(data)
          setProjectsError(null)
          if (run.phase !== 'idle') void stopPreview()
          loadState()
          if (session) loadProjects(session)
          return data
        } catch (error) {
          setProjectsError(error)
          return null
        } finally {
          setPicking(false)
        }
      }, [adoptRun, loadProjects, loadState, run.phase, stopPreview])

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

      // -- 项目消失时重新列一次候选 ------------------------------------------
      // Host 现在会把「记住的目录已经不在了」报成未选择项目，于是面板回到无项目卡。
      // 但挂载时取的那份候选里还留着已经被删掉的目录：点它只会换来一条 400。从「有项目」
      // 变成「没有项目」时重问一次，让选择器看到的是磁盘现状（只在状态翻转时发请求）。
      const previousProject = React.useRef(undefined)
      useEffect(() => {
        const current = state === null ? undefined : state.project
        const before = previousProject.current
        previousProject.current = current
        if (before !== undefined && before !== null && current === null && sid !== null) void loadProjects(sid)
      }, [state, sid, loadProjects])

      // -- one-second clock, only while a build is running ------------------
      useEffect(() => {
        if (run.phase !== 'building') return undefined
        const timer = timers.setInterval(() => setNow(Date.now()), 1000)
        return () => timers.clearInterval(timer)
      }, [run.phase])

      // -- serve the fresh build, then switch to the 游戏 tab ----------------
      const openPreview = useCallback(async (platform, epoch) => {
        const data = await api('/preview', { method: 'POST', body: { platform } })
        if (epoch !== startEpoch.current) {
          // 等响应期间切了项目、关了开关或停了引擎：这是旧项目的预览，面板已经不等它了。
          await api('/preview/stop', { method: 'POST', body: {} }).catch(() => undefined)
          return null
        }
        setRun(previous => Object.assign({}, previous, {
          phase: 'ready',
          url: data.url,
          port: data.port,
        }))
        setTab('game')
        loadState()
        return data
      }, [loadState])

      // -- POST /run | /build: start a task; neither route ever blocks --------
      /**
       * 起一次任务。`'run'` 走 `POST /run`：产物新鲜就直接起预览，否则先构建，构建完再
       * 起预览；`'build'` 走 `POST /build`：无条件构建，不起预览。两条路由都只回一个
       * taskId，进度由下面的轮询跟进。
       *
       * @param force - 仅 `'run'` 用：产物再新鲜也重新构建。「重新运行」带它，名字才对得上。
       */
      const startTask = useCallback(async (kind, force) => {
        setRunError(null)
        // The routes are profile-level, but the entry is a conversation tab:
        // without a session there is nothing for the tab to belong to.
        if (sid === null) {
          setRunError(new Error('请先打开一个会话'))
          return
        }
        const epoch = startEpoch.current
        setRun(idleRun())
        setCancelledId(null)
        try {
          if (kind === 'build') {
            const started = await api('/build', { method: 'POST', body: {} })
            if (epoch !== startEpoch.current) return
            setRun(Object.assign(buildingRun('build', started.taskId, started.platform, Date.now()), { epoch }))
            loadState()
            return
          }
          const data = await api('/run', { method: 'POST', body: force === true ? { force: true } : {} })
          if (epoch !== startEpoch.current) {
            // 等响应期间切了项目、关了开关或停了引擎：这次运行属于旧项目，面板不再认它。
            // 起出来的预览收掉；构建不取消，但也不当作本项目的进度显示。
            if (data.phase === 'ready') await api('/preview/stop', { method: 'POST', body: {} }).catch(() => undefined)
            return
          }
          if (data.phase === 'ready') {
            setRun(Object.assign(idleRun(), {
              phase: 'ready',
              mode: 'run',
              epoch,
              platform: data.platform,
              startedAt: Date.now(),
              url: data.url,
              port: data.port,
            }))
            setTab('game')
            loadState()
            return
          }
          if (data.phase === 'building') {
            setRun(Object.assign(buildingRun('run', data.taskId, data.platform, Date.now()), { epoch }))
            loadState()
            return
          }
          setRun(failedRun({
            taskId: data.taskId,
            platform: null,
            exitCode: data.exitCode,
            errorLine: data.errorLine,
            logPath: data.logPath,
          }))
          loadState()
        } catch (error) {
          if (epoch !== startEpoch.current) return
          setRun(idleRun())
          setRunError(error)
        }
      }, [loadState, sid])

      // -- POST /build/cancel ------------------------------------------------
      // 取消后面板立刻回到空闲，不等 Host 把任务标成结束；记下这个 id，对账时跳过它。
      const cancelBuild = useCallback(async () => {
        const taskId = run.taskId
        if (taskId === null) return
        setRunError(null)
        setCancelledId(taskId)
        setRun(idleRun())
        try {
          await api('/build/cancel', { method: 'POST', body: { taskId } })
        } catch (error) {
          // 任务已经结束（刚好建完，或者被别处取消）不算错：用户要的结果已经成立。
          if (error === null || error === undefined || error.code !== 'assets.not-found') setRunError(error)
        }
        loadState()
      }, [run.taskId, loadState])

      // -- 「停止引擎」之后：预览服务器已被 Host 关掉 ------------------------
      // 正在显示的预览 iframe 指向一个已经不存在的服务，所以状态要回到 idle，
      // 与 `stopPreview` 收尾时做的三件事完全一样。
      const afterEngineStop = useCallback(() => {
        // 停引擎前发出的启动请求回来后不该再把预览立起来
        startEpoch.current += 1
        setRun(idleRun())
        loadState()
      }, [loadState])

      // -- 开关从开到关之后 ---------------------------------------------------
      // 关闭态不再画预览，所以正在跑的预览要收掉，否则它成了一个面板看不见的孤儿进程；
      // 构建产物还在，重新开启后点「运行」是秒开。构建不跟着取消，让它跑完，重新开启
      // 时由下面的对账把它接回来。
      const afterTurnedOff = useCallback(() => {
        // 关开关前发出的启动请求回来后不该再把预览立起来
        startEpoch.current += 1
        if (run.phase === 'ready') {
          void stopPreview()
          return
        }
        setRun(idleRun())
      }, [run.phase, stopPreview])

      // -- 关闭态的「开启并让 agent 安装环境」：先为本工作区开启 ------------------
      // 安装提示词要用 cocos_doctor / cocos_fetch / cocos_configure_env，它们都在开关
      // 后面，所以这个按钮先翻开关。响应就是新的 /state，面板据此直接画成开启态。
      const enableTools = useCallback(async () => {
        const next = await api('/tools', { method: 'POST', body: { sid, enabled: true } })
        applyState(next)
      }, [applyState, sid])

      // -- 平台选择 -----------------------------------------------------------
      // 平台是会话级设置（不写进项目文件），所以它和构建、运行放在同一行，选了即生效。
      // 正在跑的预览属于旧平台：先收掉，由用户重新点「运行」。
      const changePlatform = useCallback(async platform => {
        setPlatformSaving(true)
        setRunError(null)
        try {
          await api('/settings', { method: 'POST', body: { platform } })
          if (run.phase === 'ready') await stopPreview()
          else await loadState()
        } catch (error) {
          setRunError(error)
        } finally {
          setPlatformSaving(false)
        }
      }, [run.phase, stopPreview, loadState])

      // -- polling: GET /build/status until the task settles ----------------
      useEffect(() => {
        if (run.phase !== 'building' || run.taskId === null) return undefined
        const taskId = run.taskId
        const mode = run.mode
        // 任务是在哪一代启动的：轮询期间切了项目，构建成功后就不该再起预览
        const epoch = typeof run.epoch === 'number' ? run.epoch : startEpoch.current
        let stopped = false
        let timer = null
        // /build/status 连续失败的次数；请求成功一次就归零。
        let failures = 0

        const tick = async () => {
          let data
          try {
            data = await api('/build/status?taskId=' + encodeURIComponent(taskId))
          } catch (error) {
            if (stopped) return
            failures += 1
            if (failures < STATUS_FAILURES) return
            if (timer !== null) timers.clearInterval(timer)
            setRun(previous => Object.assign({}, previous, {
              phase: 'failed',
              exitCode: null,
              errorLine: `${error.message} (gave up after ${STATUS_FAILURES} consecutive /build/status failures)`,
              logPath: null,
            }))
            return
          }
          if (stopped) return
          failures = 0
          const task = data && data.task ? data.task : null
          if (task === null) return
          if (task.phase === 'running' || task.phase === 'queued') return

          if (timer !== null) timers.clearInterval(timer)
          if (task.phase === 'success') {
            // 「构建」到此为止：只报结果，不起预览。
            if (mode === 'build') {
              setRun(previous => Object.assign({}, previous, {
                phase: 'built',
                durationMs: task.durationMs,
                sizeBytes: task.sizeBytes,
                exitCode: task.exitCode,
                logPath: task.logPath,
              }))
              loadState()
              return
            }
            try {
              await openPreview(task.platform, epoch)
            } catch (error) {
              if (stopped) return
              setRun(previous => Object.assign({}, previous, { phase: 'failed', exitCode: task.exitCode }))
              setRunError(error)
            }
            return
          }
          setRun(failedRun(task))
          loadState()
        }

        timer = timers.setInterval(tick, POLL_MS)
        tick()
        return () => {
          stopped = true
          if (timer !== null) timers.clearInterval(timer)
        }
      }, [run.phase, run.taskId, run.mode, openPreview, loadState])

      // -- keep the badge honest while the preview is live ------------------
      // An asset edit starts a build inside the preview server, which the panel
      // cannot observe directly (no cross-origin SSE). Polling the host's own
      // `/state` is what makes the status bar follow those rebuilds; it stops
      // the moment the preview closes.
      useEffect(() => {
        if (tab !== 'game' || run.phase !== 'ready') return undefined
        let stopped = false
        const timer = timers.setInterval(() => {
          if (!stopped) void loadState()
        }, POLL_MS)
        return () => {
          stopped = true
          timers.clearInterval(timer)
        }
      }, [tab, run.phase, loadState])

      // -- 没选项目时对账 ------------------------------------------------------
      // 「创建项目」只是把提示词放进输入框，项目是 agent 在对话里建出来的，面板收不到
      // 推送（浏览器半与 Host 之间只有 HTTP）。低频问一次 /state，建好后面板自己跟上。
      useEffect(() => {
        if (!toolsOn || state === null || state.project !== null) return undefined
        const timer = timers.setInterval(() => {
          if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
          void loadState()
        }, NO_PROJECT_POLL_MS)
        timers.unref(timer)
        return () => timers.clearInterval(timer)
      }, [toolsOn, state === null ? null : state.project, loadState])

      // -- 把 Host 报的在途构建接回来 -----------------------------------------
      // 面板不是唯一的入口：agent 可以直接调 cocos_build；开关关掉再打开，面板也会
      // 丢掉自己记的那份进度。`/state.lastBuild` 在有任务跑着时就是它，所以每次拿到
      // 新的 /state 都对一次账。刚取消的那个 id 要跳过：Host 要过一会儿才把它标成结束。
      useEffect(() => {
        if (!toolsOn || state === null) return
        if (run.phase === 'building' || run.phase === 'ready') return
        const last = state.lastBuild
        if (last === null || (last.phase !== 'running' && last.phase !== 'queued')) return
        if (last.taskId === cancelledId) return
        setRun(buildingRunOf(last))
      }, [toolsOn, state, run.phase, cancelledId])

      // -- derived chrome ---------------------------------------------------
      // The panel must never subscribe to the preview server's SSE: the panel is
      // served by the DSH host on its own port while the preview listens on
      // another, so an EventSource would be a cross-origin request that the
      // preview's own guards do not allow. Polling the host's `/state` keeps the
      // badge truthful without that dependency.
      const engineVersion = state !== null && state.engine ? state.engine.version : null
      const cliVersion = state !== null && state.cli ? state.cli.version : null
      const enginePath = state !== null && state.engine ? state.engine.path : null
      const cliPath = state !== null && state.cli ? state.cli.path : null
      const outputSize = state !== null && state.buildOutput ? state.buildOutput.sizeBytes : null
      const lastBuild = state !== null ? state.lastBuild : null
      const dotClass = run.phase === 'building'
        ? 'cw-dot cw-dot-building'
        : run.phase === 'ready' || run.phase === 'built'
          ? 'cw-dot cw-dot-ready'
          : run.phase === 'failed'
            ? 'cw-dot cw-dot-failed'
            : 'cw-dot'
      const phaseLabel = run.phase === 'building'
        ? '构建中'
        : run.phase === 'ready'
          ? '运行中'
          : run.phase === 'built'
            ? '已构建'
            : run.phase === 'failed'
              ? '失败'
              : '空闲'

      // One prop bundle for the project dropdown in the top bar and the picker
      // in the empty state. Rebuilt every render on purpose: the callbacks close
      // over the current sid, and the listing is whatever the last /projects
      // answer said.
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

      // 提示词按钮（安装环境、创建项目）共用的几项标准 props，原样透传：tab body 是从
      // 插槽拿到它们的，不在插件自己的 inject 清单里。
      const promptProps = {
        inputActions: props.inputActions,
        useInput: props.useInput,
        useConversation: props.useConversation,
        sessionId: props.sessionId === undefined ? sid : props.sessionId,
      }

      // 开关开启且已选项目：只有这时才有 tab 和「游戏」页的那一行。
      const hasProject = toolsOn && state !== null && state.project !== null
      const onGame = hasProject && tab === 'game'
      // 「游戏」页正在显示预览：正文整块给 iframe，错误条没地方放，改画在上面的槽位里。
      const showPreview = onGame && run.phase === 'ready' && run.url ? true : false
      // 构建是整个面板的事：人切到别的标签页去了，进度行照样要看得见。
      const showGameBar = hasProject && (onGame || run.phase === 'building')

      return h(
        'div',
        // 锁定期间的键盘守门挂在根节点的捕获阶段：焦点落在面板里时，Tab 只去横幅上的出口。
        { className: 'cw-root', onKeyDownCapture: guardKeys },
        // 槽位 0-6 包成一层：agent 试玩期间的锁定遮罩只盖这一层（操作区），不盖预览 iframe。
        h('div', { className: 'cw-agent-chrome' },

          // 下面每个孩子固定占一个位置，没有内容时放 null。这不是为了好看：环境卡要在
          // 开关翻过来时保住自己的状态——「开启并让 agent 安装环境」点了以后，面板从
          // 关闭态变成开启态，安装按钮那句「已填入输入框」得留到那之后。
          //
          // 槽位 0：没有会话。header 按钮只在会话里有，所以这是个边角情况。
          sid === null
            ? h('div', { className: 'cw-empty' }, '请打开一个会话后再使用 Cocos 工作台。')
            : null,

          // 槽位 1：① 开关区。面板最上面，任何状态之下都在：它是工作区级的设置，不属于
          // 「参数」也不属于「资源」。旧版 Host 的 /state 没有 `tools` 字段，那种情况下
          // 什么都不画。
          state !== null && tools !== null
            ? h(ToolsBar, {
              tools: tools,
              sid: sid,
              t: props.t,
              onState: applyState,
              onTurnedOff: afterTurnedOff,
              onStopped: afterEngineStop,
              // 项目栏并进这一行的右端：只在开启且已选项目时画。没选项目时选择器在下面的
              // 无项目卡片里，两处只留一个。
              projectSelect: hasProject
                ? h(ProjectSelect, {
                    projects: projects,
                    picking: picking,
                    sid: sid,
                    currentPath: state.project,
                    currentName: state.projectName === null || state.projectName === undefined ? null : state.projectName,
                    onPick: () => pickFolder(sid),
                    onChoose: path => chooseProject(path, sid),
                  })
                : null,
            })
            : null,

          // 槽位 2：加载态，以及「游戏」页的错误条（那一页的正文是手机壳或整块 iframe，
          // 没地方放）。用不撑满高度的外框：出了错误条，也不能和手机壳平分高度。
          // 已选项目后，项目相关的错误（目录选择器不可用、换项目被 Host 拒绝）没有选择器
          // 可住了，也在这里显示；没选项目时它们显示在无项目卡的选择器里，不重复。
          state === null || ((stateError !== null || runError !== null) && !(hasProject && !onGame))
            || (projectsError !== null && hasProject)
            ? h('div', { className: 'cw-envbody' },
              // 「参数」「资源」两页的正文里已经画了这两条错误条；这时上面只多画项目错误那一条。
              hasProject && !onGame
                ? null
                : h(ErrorBar, { error: stateError, onDismiss: () => setStateError(null) }),
              hasProject && !onGame
                ? null
                : h(ErrorBar, { error: runError, onDismiss: () => setRunError(null) }),
              hasProject
                ? h(ErrorBar, { error: projectsError, onDismiss: () => setProjectsError(null) })
                : null,
              state === null && stateError !== null
                ? h('div', { className: 'cw-empty' }, '工作台数据加载失败，上面的错误说明了原因。')
                : null,
              state === null && stateError === null
                ? h('div', { className: 'cw-empty' }, '加载中…')
                : null,
            )
            : null,

          // 槽位 3：开启但没选项目。选择器只在这里画一次。
          toolsOn && state !== null && state.project === null
            ? h(NoProject, { state: state, picker: pickerProps, prompt: promptProps })
            : null,

          // 槽位 4：环境卡。关闭态它是正文里唯一的东西；开启后只在缺件时出现，有项目
          // 时排在标签行上面——环境坏了，「运行」点了也是失败，得先把安装入口摆出来。
          // 工作区解析不出来时开关开不了（禁用），安装按钮也跟着禁用并说明同一个原因：
          // 它要做的第一件事就是开开关。
          state !== null
            ? h(EnvCard, {
              state: state,
              expanded: !toolsOn,
              prompt: promptProps,
              onEnable: toolsOn || toolsBlocked ? null : enableTools,
              blocked: toolsBlocked ? (toolsReason === '' ? '无法确定本会话所属的工作区，暂不能开启。' : toolsReason) : null,
            })
            : null,

          // 槽位 5：tab。顺序是「游戏」「资源」「参数」。预览就住在「游戏」页里，所以 tab 行
          // 任何状态下都画——不再有「预览接管整个面板」的视图。
          hasProject
            ? h('div', { className: 'cw-tabs' },
                ...TABS.map(([id, label]) => {
                  // 构建失败卡只画在「游戏」页：人停在别的标签页时，标签上给个红点指路。
                  const failedElsewhere = id === 'game' && tab !== 'game' && run.phase === 'failed'
                  return h('button', {
                    key: id,
                    className: tab === id ? 'cw-tab cw-tab-on' : 'cw-tab',
                    type: 'button',
                    title: failedElsewhere ? '构建失败，点开查看原因' : null,
                    onClick: () => setTab(id),
                  }, label, failedElsewhere
                    ? h('span', { className: 'cw-dot cw-dot-failed', 'aria-hidden': 'true' })
                    : null)
                }),
              )
            : null,

          // 槽位 6：「游戏」页的那一行——运行 / 构建 / 平台 / 方向，或运行中的控制。
          // 它排在遮罩范围内（agent 试玩期间这些按钮也点不得）；正文里的手机壳在外面。
          showGameBar
            ? h(GameBar, {
                state: state,
                run: run,
                elapsed: elapsed,
                orientation: orientation,
                platformSaving: platformSaving,
                onRun: () => startTask('run'),
                onBuild: () => startTask('build'),
                onCancel: cancelBuild,
                onRerun: () => startTask('run', true),
                onStop: stopPreview,
                onPlatform: changePlatform,
                onOrientation: setOrientation,
                playtest: state !== null && state.playtest !== null && state.playtest !== undefined ? state.playtest : null,
                endedNote: endedNote,
                t: t,
              })
            : null,

          // agent 试玩期间的锁定遮罩：整块盖住操作区，而不是逐个禁用按钮——面板的操作入口有
          // 十几处，漏一个就是让真人插手 agent 的测试。预览 iframe 不在盖住的范围里：画面里的
          // 输入由壳自己拦并提示，壳里的「停止」也点得到。
          locked
            ? h('div', { className: 'cw-agent-lock', onClick: () => setLockFlash(n => n + 1) },
                h('div', { className: 'cw-agent-banner', role: 'status', 'data-flash': lockFlash === 0 ? 'false' : 'true' },
                  h('span', { className: 'cw-dot cw-dot-agent', 'aria-hidden': 'true' }),
                  h('span', null, t('playtestLocked')),
                  h('span', { className: 'cw-agent-note' }, t('playtestIdleNote')),
                  h('span', { className: 'cw-spacer' }),
                  h('button', { ref: stopRef, className: 'cw-btn cw-btn-sm cw-btn-primary cw-agent-stop', type: 'button', onClick: stopPlaytest }, t('playtestStop'))))
            : null,
        ),

        // 槽位 7：正文。「游戏」页给 iframe 整块高度，没运行时是待机手机壳；「参数」「资源」
        // 两页是表单和文件树。
        onGame
          ? h('div', { className: 'cw-body cw-body-flush' },
              // 构建失败卡排在手机壳上方：运行按钮就在这一页，失败的原因也得在这一页。
              run.phase === 'failed'
                ? h('div', { className: 'cw-game-note' }, h(RunFailure, { run }))
                : null,
              showPreview
                ? h('iframe', {
                    className: 'cw-frame',
                    src: previewUrlOf(run.url, orientation, sid),
                    title: 'Cocos 实时预览',
                    // 主题只经 postMessage 推给壳：记下节点，壳加载完再补发一次；不碰 src。
                    ref: bindDeviceFrame,
                    onLoad: pushDeviceTheme,
                    // `allow-same-origin` is load-bearing: without it the frame gets an
                    // opaque origin, the engine's canvas comes up 0x0 and `cc` never
                    // initialises (measured with headless Edge). Keep it.
                    sandbox: 'allow-scripts allow-same-origin allow-forms allow-popups allow-modals',
                  })
                : h(IdlePhone, {
                    orientation: orientation,
                    chrome: state !== null && state.platform === 'web-desktop' ? 'desktop' : 'phone',
                    // 会话在跑就转描边，与游戏跑没跑无关（见 IdlePhone 的注释）。
                    running: state !== null && state.workspaceRunning === true,
                  }),
            )
          : hasProject
            ? h('div', { className: 'cw-body' },
              h(ErrorBar, { error: stateError, onDismiss: () => setStateError(null) }),
              h(ErrorBar, { error: runError, onDismiss: () => setRunError(null) }),
              // `key` 跟着项目走：换项目时这两页整体重挂载。参数页只在挂载时读一次
              // /settings，资源页缓存着各目录的列表；不重挂载的话，页面上留的还是上一个
              // 项目的值——点「保存」就写进了另一个项目的 project.json。
              tab === 'params'
                ? h(ParamsPage, { key: state.project, state, onChanged: loadState })
                : null,
              tab === 'assets'
                ? h(AssetsPage, { key: state.project, state })
                : null,
              tab === 'docs'
                ? h(DocsPage, { key: state.project, state, prompt: promptProps })
                : null,
            )
            : null,

        // 槽位 8：④ 状态条。
        h('div', { className: 'cw-status' },
          // 会话 id 放进悬浮提示：它是诊断信息，却是这一行里最长的一段。
          h('span', { className: dotClass, 'aria-hidden': 'true', title: sid !== null ? '会话 ' + sid : null }),
          h('span', null, phaseLabel),
          // 版本在状态条里，路径放进悬浮提示：开启且环境完整时环境卡不画，路径得有处可查。
          h('span', { title: enginePath === null ? null : enginePath }, '引擎 ' + (engineVersion === null ? '未知' : engineVersion)),
          h('span', { title: cliPath === null ? null : cliPath }, 'CLI ' + (cliVersion === null ? '未知' : cliVersion)),
          h('span', null, '上次构建 ' + (lastBuild === null
            ? '—'
            : formatDuration(lastBuild.durationMs)
              + (lastBuild.exitCode !== null && lastBuild.exitCode !== 0 ? ' · exit ' + lastBuild.exitCode : ''))),
          outputSize !== null
            ? h('span', null, '产物 ' + formatBytes(outputSize))
            : null,
          run.phase === 'ready' && run.port !== null
            ? h('span', null, '端口 ' + run.port)
            : null,
        ),
      )
    }

    /**
     * Cocos AI 工具开关：工作区级的「要不要把 15 个 cocos_* 工具交给模型」。
     *
     * 它是整个工作台的总闸，所以住在面板最上面：关着的时候页面只画环境卡（见
     * `WorkbenchPage`），开了才有项目下拉框、tab 和「游戏」页。
     *
     * 它只画 Host 算好的 `state.tools`，自己不推导任何一位——`enabled` 是「模型现在
     * 看不看得到」的最终答案，客户端重新推一遍迟早会与 Host 不一致。写入只有两条路：
     * `POST /tools` 翻开关，`POST /engine/stop` 停引擎。两者是分开的两个动作：关掉开关
     * 只是遮挡工具，便宜、随时切；停掉引擎要付 20–30 秒冷启动，所以它不与开关并排，
     * 收在开启态的「更多」里——关掉开关并不会杀掉已经在跑的进程，而关闭态按约定只留
     * 环境和安装入口，要停引擎得先再开一次。
     *
     * 工作区解析不出来时（`tools.workspace === null`）开关禁用，并原样显示 Host 的原因：
     * 这时开不了；猜一个目录开过去更糟。
     *
     * @param props.tools - `/state` 的 `tools` 字段。
     * @param props.sid - 当前会话 id，Host 靠它解析工作区。
     * @param props.t - locale 查找；缺席时退回内置文案。
     * @param props.projectSelect - 这一行右端的「项目：」下拉框（一个元素）。页面只在开启
     *   且已选项目时才传；关闭态这一行只有开关。
     * @param props.onState - 收到新的 `/state` 时调用（`POST /tools` 的响应就是它）。
     * @param props.onTurnedOff - 开关从开到关之后调用：页面据此收掉不再显示的预览。
     * @param props.onStopped - 引擎停掉之后调用，让预览状态回到 idle。
     */
    function ToolsBar(props) {
      const tools = props.tools
      const t = typeof props.t === 'function' ? props.t : key => COPY[key] || key
      // 'switch' | 'stop' | null：同一时刻只允许一个在途请求。
      const [busy, setBusy] = useState(null)
      const [error, setError] = useState(null)
      const [note, setNote] = useState(null)
      const [moreOpen, setMoreOpen] = useState(false)

      const flip = useCallback(async () => {
        setBusy('switch')
        setError(null)
        setNote(null)
        setMoreOpen(false)
        const turningOff = tools.enabled === true
        try {
          // 响应就是新的 /state，直接拿它画，不必再拉一次。
          const next = await api('/tools', {
            method: 'POST',
            body: { sid: props.sid, enabled: !turningOff },
          })
          props.onState(next)
          if (turningOff && typeof props.onTurnedOff === 'function') props.onTurnedOff()
        } catch (failure) {
          setError(failure)
        } finally {
          setBusy(null)
        }
      }, [props.onState, props.onTurnedOff, props.sid, tools])

      const stopEngine = useCallback(async () => {
        setBusy('stop')
        setError(null)
        setNote(null)
        try {
          const data = await api('/engine/stop', { method: 'POST', body: {} })
          setNote(data && typeof data.text === 'string' ? data.text : null)
          props.onStopped()
        } catch (failure) {
          setError(failure)
        } finally {
          setBusy(null)
          setMoreOpen(false)
        }
      }, [props.onStopped])

      // 没有会话就没有工作区可解析：Host 把 `tools` 报成 null，这里什么都不画。
      if (tools === null || tools === undefined) return null
      const on = tools.enabled === true
      const blocked = tools.workspace === null
      const reason = typeof tools.reason === 'string' ? tools.reason : ''
      const hasCwd = typeof tools.cwd === 'string' && tools.cwd !== ''
      return h('div', {
        className: on ? 'cw-tools' : 'cw-tools cw-tools-off',
        'data-cw-tools': on ? 'on' : 'off',
        role: 'group',
        'aria-label': t('toolsTitle'),
      },
        h('div', {
          className: 'cw-tools-text',
          // 开启态收成一行，工作区路径不在正文里重复：它说的是「给哪个工作区开的」，
          // 放进悬浮提示。关闭态它是开之前要看的信息，照常显示。
          title: on && hasCwd ? tools.cwd : null,
        },
          h('h3', { className: 'cw-tools-title' }, t('toolsTitle')),
          h('div', { className: 'cw-tools-sub' },
            blocked
              ? t('toolsNoWorkspace') + (reason === '' ? '' : ' ' + reason)
              : on ? t('toolsOn') : t('toolsOff')),
          !on && hasCwd
            ? h('div', { className: 'cw-tools-sub cw-tools-path' }, tools.cwd)
            : null,
          tools.persisted === false
            ? h('div', { className: 'cw-tools-sub' }, t('toolsNotPersisted'))
            : null,
        ),
        h('button', {
          className: 'cw-switch',
          type: 'button',
          role: 'switch',
          'aria-checked': on ? 'true' : 'false',
          'aria-label': t('toolsTitle'),
          disabled: busy !== null || blocked,
          onClick: flip,
          title: blocked ? reason : (on ? t('toolsTurnOff') : t('toolsTurnOn')),
        }, h('span', { className: 'cw-switch-knob', 'aria-hidden': 'true' })),
        // 「更多」只在开启态出现：里面只有「停止引擎」，对一个还没开过工作台的人
        // 它没有意义。
        on
          ? h('button', {
            className: 'cw-btn cw-btn-sm',
            type: 'button',
            'aria-haspopup': 'true',
            'aria-expanded': moreOpen ? 'true' : 'false',
            'aria-label': t('more'),
            disabled: busy !== null,
            onClick: () => setMoreOpen(open => !open),
            title: t('more'),
          }, '⋯')
          : null,
        // 项目栏并进这一行的右端，和开关隔开。页面只在开启且已选项目时才把它传进来：
        // 项目跟着开关走，关闭态右半边什么都不画。
        props.projectSelect !== null && props.projectSelect !== undefined
          ? h('span', { className: 'cw-spacer' })
          : null,
        props.projectSelect !== null && props.projectSelect !== undefined
          ? props.projectSelect
          : null,
        on && moreOpen
          ? h('div', { className: 'cw-tools-more' },
            h('button', {
              className: 'cw-btn cw-btn-sm',
              type: 'button',
              disabled: busy !== null,
              onClick: stopEngine,
              title: t('stopEngineTitle'),
            }, busy === 'stop' ? t('stopping') : t('stopEngine')))
          : null,
        h(ErrorBar, { error: error, onDismiss: () => setError(null) }),
        note !== null && note !== '' ? h('div', { className: 'cw-hint cw-tools-note' }, note) : null,
      )
    }

    /**
     * The project picker: 「选择文件夹…」 plus the candidates the Host listed.
     *
     * It serves the empty state, before any project is selected; once a project
     * is chosen, switching goes through the top bar's「项目：」dropdown (see
     * `ProjectSelect`). It renders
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
          // `leading` 是排在「选择文件夹…」前面的那一个按钮：无项目时的「创建项目」。
          // 放在这里而不是外面，是为了让两个入口共用同一行。
          props.leading === undefined ? null : props.leading,
          h('button', {
            // 次要按钮：同色描边 + 同色文字 + 同色淡底（`.cw-btn-secondary`），不用
            // `cw-btn-primary` 的中性实底——那一档留给真正的主 CTA，两个都实底会分不出主次。
            className: 'cw-btn cw-btn-secondary',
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
        // Host 的诊断串和候选的出处是技术细节，默认折叠：结论已经在上面那一行里用
        // 中文说过了，英文原文留给要查问题的人。
        reason === null && rootSource === null
          ? null
          : h('details', { className: 'cw-details' },
            h('summary', null, '详情'),
            // A Host that lists nothing still explains why (no workspace to scan).
            reason === null ? null : h('div', { className: 'cw-hint' }, reason),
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
              + (listing.truncated === true ? '，列表已截断' : ''))),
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

    /**
     * The button label says what is missing, so one click is never a surprise.
     *
     * `enableFirst` 是关闭态：安装要用的工具都在开关后面，所以点按钮会先为本工作区开启，
     * 文案如实说出这个副作用。
     */
    function installButtonLabel(missing, enableFirst) {
      const verb = enableFirst === true ? '开启并让 agent' : '让 agent'
      if (missing.length === 1 && missing[0] === 'cli') return verb + ' 补装 cocos-cli'
      if (missing.length === 1 && missing[0] === 'engine') return verb + ' 补装 Engine SDK'
      return verb + ' 安装环境'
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
        '1. 如果你看不到 cocos_doctor 工具，说明本工作区的 Cocos AI 工具没有开启。请让用户打开对话右侧栏的「Cocos 工作台」，把最上面的「Cocos AI 工具」开关打开，然后继续。不要因此改用其它办法。',
        '2. 安装根在工作区之外，每一步写盘都要审批：先请用户把会话权限切到自动批准，再开始。',
        '3. 先调一次 cocos_doctor 看清现状（缺 CLI 还是缺引擎，或两者都缺）：' + missingLine,
        '4. 磁盘：装完实测约 2.2 GB。确认目标盘剩余空间不少于 15 GB。',
        '',
        '## 本机环境的几个坑',
        '- 临时文件、日志、备份都放 ' + root + '/.staging/，不要用 /tmp（会被解析到工作区所在盘的根目录，并不存在）。',
        '- 传给 node.exe 的路径写 D:/... 不写 /d/...（后者会被当成字面路径）。',
        '- bash 里直接敲 npm 会 exit 126：用 DSH 自带的 node.exe 执行系统 Node 的 npm-cli.js，即 "$NODE" "$NPMCLI" <参数>；',
        '  构建时把 DSH 自带 node 所在目录放到 PATH 最前面，否则 npm 脚本里的 node 会解析到系统 Node 25。',
        '- 改第三方源码之前先把原文件 cp 到 .staging/。',
        '- 每条命令往返有约 4 秒固定开销，相关的检查合并成一条。',
        '',
        '## 硬约束',
        '- 不要 git clone。下载归档（zip 或 tar.gz 均可）：不依赖 git 凭据和 SSL 后端。只有归档也失败时才退回 git clone，并在报告里说明。',
        '- 不要装到 ' + root + ' 之外的任何位置。装完不要在别处留第二份。',
        '- 不要修改用户已有的其它 checkout；不要动安装根里已存在的目录，除非它明显是上次失败留下的半成品（缺 package.json 或缺 dist/cli.js）——那种情况先备份再覆盖。',
        '- 不要用全局 npm 包或 PATH 上的 cocos 启动器代替 checkout。',
        '',
        '## 下载规则',
        '- 直连 GitHub 很慢且不稳定（实测 50–60 KB/s，raw.githubusercontent.com 经常拒绝连接）。',
        '- 有 cocos_fetch 工具就一律用它：传地址和目标路径，它自己挑线路、校验、失败换下一个；归档和可执行文件不带 expectedSha256 时它只走直连。',
        '- 没有就先直连；低于 200 KB/s 或连不上时，在地址前加镜像前缀重试，依次换',
        '  https://gh-proxy.com/  https://ghproxy.monkeyray.net/  https://git.tangbai.cc/  https://ghfast.top/',
        '  镜像只认 https://github.com/<owner>/<repo>/archive/refs/tags/<tag>.zip 这种地址，不认 codeload.github.com。',
        '- HTTP 200 不代表完整（镜像可能返回提示页，直连会截断）：zip 要以 PK 开头，单个文件要和 GitHub API 的 size 一致。',
        '',
        '## 步骤 1：准备目录',
        '创建 ' + root + '（如果不存在）和 ' + root + '/.staging/。',
        '',
        '## 步骤 2：下载 cocos-cli（先落暂存目录，再改名，最后移动）',
        '优先 main 分支：https://codeload.github.com/cocos/cocos-cli/zip/refs/heads/main（按「下载规则」）',
        '2a. 解压到暂存目录 ' + root + '/.staging/ —— 不要直接解压到目标位置。',
        '2b. 看解压出来的顶层目录叫什么，把它改名成 cocos-cli-main（不带版本号、不带 ref 后缀）：',
        '      cocos-cli-main/          （分支 main 的归档，通常已经是这个名字）',
        '      cocos-cli-main-<sha>/    （某些归档会带 commit 后缀，同样改成 cocos-cli-main）',
        '2c. 移动到 ' + root + '/cocos-cli-main，然后删掉 .staging 里的残留。',
        '校验：' + root + '/cocos-cli-main/package.json 存在，且 name 为 "cocos-cli"。',
        '',
        '## 步骤 3：决定引擎版本（以 CLI 的声明为准，不要自己猜）',
        '先读 ' + root + '/cocos-cli-main/repo.json：engine.tag 就是这支 CLI 对应的引擎版本，external.tag 是步骤 5b 要用的。',
        '没有 repo.json，再读 ' + root + '/cocos-cli-main/engine-compatibility.json，按它的策略挑 tag；也没有就用内置策略',
        '（稳定版 ~4.0.0；预发布接受 core 4.0.0 且 tag 含 beta）。需要列 tag 时从 https://api.github.com/repos/cocos/cocos4/tags 取。',
        'cocos4 的 tag 不带 v 前缀（4.0.0-beta.3，不是 v4.0.0-beta.3）。',
        '把选中的 tag 与理由写进最终报告。',
        '',
        '## 步骤 4：下载引擎（这一步改名是必须的，别省）',
        'https://codeload.github.com/cocos/cocos4/zip/refs/tags/<选中的 tag>',
        '（90 多 MB，按「下载规则」。慢就放后台，同时做步骤 5a。）',
        '4a. 解压到暂存目录 ' + root + '/.staging/。',
        '4b. 归档的顶层目录叫 cocos4-<tag>（实测 4.0.0-beta.2 的 tarball 顶层就是 cocos4-4.0.0-beta.2/），',
        '    不是 engine-src。把它改名成 engine-src。',
        '4c. 移动到 ' + root + '/engine-src，然后删掉 .staging 里的残留。',
        '校验：' + root + '/engine-src/package.json 存在，name 为 "cocos-creator"，version 是字符串。',
        '如果最终路径是 ' + root + '/cocos4-<tag>，说明漏了 4b——插件只认 engine-src 这个名字。',
        '',
        '## 步骤 5：装依赖并构建（顺序不能换：引擎 → cc-module → CLI）',
        '构建耗内存，必要时加 NODE_OPTIONS=--max-old-space-size=8192。',
        '',
        '5a. CLI 装依赖（引擎下载期间就能先做）：在 cocos-cli-main 跑 npm install --ignore-scripts。',
        '    postinstall 会强制编译引擎，引擎没就位时必然失败，所以跳过它。',
        '',
        '5b. 给引擎补 native/external/emscripten（必需，不是可选项）。归档不含 submodule，这个目录整个不存在，',
        '    而引擎的 tsconfig 与打包脚本都引用它：缺了，npm run build:declaration 会静默失败，npm run build 会报',
        '    Could not load external:emscripten/webgpu/glslang.js。只需要 emscripten/ 子目录（37 个文件，约 14.5 MB），',
        '    不要下整个 cocos-engine-external 仓库，也不要用 npm run update:native-external（会拿 tags/undefined 去 git rev-parse）。',
        '    有 cocos_fetch 工具就一步完成，它按清单里的 size 逐个校验：',
        '    cocos_fetch { tree: { repo: "cocos/cocos-engine-external", ref: <external.tag>, prefix: "emscripten", destDir: "' + root + '/engine-src/native/external" } }',
        '    没有这个工具再手工做：清单 https://api.github.com/repos/cocos/cocos-engine-external/git/trees/<external.tag>?recursive=1',
        '      取 path 以 emscripten/ 开头、type 为 blob 的条目；文件在',
        '      https://raw.githubusercontent.com/cocos/cocos-engine-external/<external.tag>/<path>，存到 engine-src/native/external/<path>，',
        '      每个文件比对清单里的 size，不一致就重下（按「下载规则」走镜像）。',
        '',
        '5c. 把引擎挂进 CLI（junction，不需要管理员权限）：',
        '    "$NODE" -e "require(\'fs\').symlinkSync(\'' + root + '/engine-src\', \'' + root + '/cocos-cli-main/packages/engine\', \'junction\')"',
        '    cocos-cli 的构建脚本按上游约定从 packages/engine 找引擎。不挂联接，npm run build 必然失败',
        '    （tsc 报 Debug Failure、生成声明报 Missing referenced declaration 或 ENOENT），只能靠改 4 个构建脚本绕过去。',
        '    挂上后零改动即可构建，也不需要降级 TypeScript。',
        '',
        '5d. 引擎装依赖并构建：在 engine-src 依次跑 npm install（postinstall 含 build:declaration，可能很久）、',
        '    npm run build（实测约 9 分钟，超时给够）。产出必须是这五个文件：',
        '    bin/.cache/dev-cli/editor/loader.js',
        '    bin/.editor/web-adapter.js',
        '    bin/.editor/engine-adapter.js',
        '    bin/.declarations/cc.d.ts',
        '    bin/.declarations/cc.editor.d.ts',
        '    缺 bin/.editor/* 与 bin/.cache/dev-cli/* 时，在 cocos-cli-main 跑 npm run compiler:engine（两遍 Quick Compile，各 1–2 分钟）。',
        '    缺 bin/.declarations/* 时，在 engine-src 跑 npm run build:declaration 并看 stderr。',
        '',
        '5e. 在 cocos-cli-main 跑 npm run build:cc-module。packages/cc-module/index.js 在归档里是 0 字节占位，',
        '    不先生成，CLI 构建会报几百个 TS2306: .../cc-module/index.js is not a module。它依赖引擎的声明，必须排在 5d 之后。',
        '',
        '5f. 在 cocos-cli-main 跑 npm run build，产出必须是 dist/cli.js（文件）。',
        '',
        '### 步骤 5.1：按产物判定，不看退出码',
        '',
        '1. 平台资产：' + root + '/cocos-cli-main/dist/core/builder/platforms/web-mobile/package.json 必须存在。',
        '   缺失 → 在 cocos-cli-main 跑 npm run build:platform-views（npm run build 会先清空 dist，',
        '   中途失败就留下这个状态，之后所有构建报 "Unsupported platform web-mobile for build command!"）。',
        '2. 声明产物：' + root + '/engine-src/bin/.declarations/cc.d.ts 与 cc.editor.d.ts 必须存在。缺失但退出码是 0，',
        '   重跑 npm run build:declaration 看 stderr。那行 Input file [...] not found. 的最后一项永远是 virtual-cc.d.ts，',
        '   那是误导：在数组里搜 native/external/，搜到的就是缺的文件，回到 5b。',
        '3. npm run build 每次都先清空 dist，中途失败就什么都不剩；修好原因后整条重跑（实测 2–3 分钟）。',
        '',
        '## 步骤 6：不要写 config.local.json',
        '挂了联接之后 ' + root + '/cocos-cli-main/config.local.json 不能存在：它一旦写了 enginePath，构建脚本和 CLI 运行时都会改走那个路径。',
        '插件找引擎用的是固定安装根下的 engine-src，不需要这个文件。',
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
        'warning 里有两条是正常的：engine-sdk.json 缺失（引擎 checkout 不带这个文件）、static/tools 不全（纹理压缩和光照烘焙才用得到）。',
        '没有特别需求就跳过 npm run download-tools 和 npm run pack:engine-sdk：不要自行下载，在报告里列出这两条 warning 即可。',
        '',
        '## 端到端验证（建议做）',
        '用 cocos_create 在 ' + root + '/smoke-test 建临时项目，再 cocos_build web-mobile（首次约 2 分钟）。',
        '全新安装后 daemon 第一次启动要 1–2 分钟，cocos_create 可能返回 daemon.start-failed：先调 cocos_mcp_status { action: "start" } 再重试。',
        '验证完删除临时项目要用显式路径；工作区之外的 rm -rf <目录> 会被安全网拦下，删不掉就保留并说明。',
        '',
        '## 失败时',
        '- 只汇报事实，不要反复重试同一件事超过两次。',
        '- 报告里必须给出：卡在哪一步、原始错误输出的关键行、已经完成了哪些步骤、目标路径上现在有什么。',
        '- 不要为了让它跑起来而改插件源码，或改 profile 里的其它配置。',
        '- 改了 cocos-cli 或引擎的源码时，在报告里逐个列出文件、改动内容和原因。',
        '',
        '## 完成后请报告',
        '1. 引擎 tag 与选择理由；CLI 用的是 main 还是某个 tag。',
        '2. 两个目录的最终绝对路径与各自 package.json 的 version。',
        '3. 构建是否成功、五个产物文件是否都在。',
        '4. cocos_doctor 的 ok / cliSource / engineSource / requiredFilesPass / compatibilityPassed / warnings。',
        '5. 各步骤耗时与总耗时；下载走的是直连还是哪个镜像。',
        '6. 占用空间只统计一次（du 很慢）。',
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
     * 「创建项目」的提示词：交给 agent 去调 cocos_create。
     *
     * 它和安装提示词一样要能独立成文。项目是 agent 建的，建在哪里由它的工作目录决定，
     * 所以这里只说清三件事：建在当前工作区里、不要覆盖已有目录、建好后工作台会自己跟上。
     */
    function buildCreatePrompt(options) {
      const where = typeof options.cwd === 'string' && options.cwd !== ''
        ? options.cwd
        : '当前会话的工作目录'
      return [
        '请帮我在 ' + where + ' 下新建一个 Cocos Creator 项目，并用 dsh-cocos-workbench 插件把它设为当前项目。',
        '',
        '## 开始之前',
        '1. 先调一次 cocos_doctor，确认引擎和 cocos-cli 都可用。缺什么先告诉我，不要自己改用别的办法。',
        '2. 项目名和类型（2d 还是 3d）以我在本条消息里写的为准；我没写就先问我一句，不要替我决定。',
        '',
        '## 步骤',
        '1. 目标目录已经存在时换一个名字，不要覆盖任何已有目录。',
        '2. 调 cocos_create 创建项目，`project` 传 ' + where + ' 下的绝对路径。',
        '3. 创建成功后它会自动成为右侧「Cocos 工作台」的当前项目，不用再手动选择。',
        '',
        '## 完成后请报告',
        '- 项目的绝对路径、类型，以及首个场景是否创建并打开成功。',
        '- 不要修改插件源码或 profile 配置。',
      ].join('\n')
    }

    /**
     * 从光标位置往前找最近的 Markdown 标题。
     *
     * 只认 `#`~`####` 开头的整行：设计文档里 `#` 出现在行中的情况（比如「第 3 关
     * #2」）不该被当成小节名。找不到就返回空串——提示词里少一句「所在小节」比标错
     * 小节名好，标错会让 agent 去改另一节。
     *
     * `caret` 为 null（预览模式：选区在渲染后的 DOM 上，对不上原文下标）时退到
     * 全文第一个标题。这是个粗粒度近似——但比空着强：至少告诉 agent 这份文档的
     * 第一节是哪一节，比让它自己从头扫一遍省事。
     */
    function nearestHeading(text, caret) {
      const upto = caret === null || caret === undefined
        ? text
        : text.slice(0, Math.max(0, Math.min(caret, text.length)))
      const lines = upto.split('\n')
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        const match = /^(#{1,4})\s+(.+?)\s*$/.exec(lines[i])
        if (match !== null) return match[1] + ' ' + match[2]
      }
      return ''
    }

    /**
     * 把一段正文包成 Markdown 引用块。
     *
     * 每行都加 `> `，包括空行（写成单个 `>`）：发送后 `dsh-message-quotes` 会把整块
     * 认成一个引用节点。只给第一行加会把后面的行甩出引用，读起来像是两句不相干的话。
     */
    function quoteBlock(text) {
      return text.split('\n').map(line => (line === '' ? '>' : '> ' + line)).join('\n')
    }

    /**
     * 算胶囊该浮在哪（相对 `bodyEl` 左上角，px）——挂在选中文字的**下方**，
     * 水平方向跟着选区走，而不是钉在编辑区左边。
     *
     * 这里**不建镜像 div** 去精确测量：textarea 里的换行是软换行，镜像要把宽度、
     * 字体、padding、tab-size 全部复刻一遍才准，而任何一处对不上就会偏一整行。
     * 改用行号估算——把 `caret` 之前的文字按 `\n` 切段，每段按「显示宽度 / 每行
     * 可容纳宽度」向上取整得到占用的视觉行数，再乘行高。中文按 2 个字符宽算，
     * 因为等宽字体下中文正好占两格。
     *
     * `caret` 传的是**选区末尾**：胶囊挂在选中文字的下方，不是上方。用起点会
     * 让它压在选中文字的头顶，看着像在问「上面那句要不要引用」。
     *
     * 横向用 `caret` 在它那个视觉行里的偏移量，再以胶囊组中心对齐（CSS 的
     * `translateX(-50%)`）。两头要夹住：胶囊组有宽度，贴到行首会往左溢出、
     * 贴到行尾会往右溢出，所以按半宽收进编辑区内。
     *
     * 第四个参数 `bodyEl` 是胶囊的定位父节点。块内编辑时 textarea 只占文档里的
     * 一小段，用它自己的 rect 当原点会让胶囊跑偏，所以坐标一律换成相对 `bodyEl`。
     *
     * 估偏了也不会出事：胶囊只是浮在附近，点它做的事与位置无关。
     * 量不出来（没有真实 DOM、没有尺寸）时返回 null，调用方退回底部居中。
     */
    function measurePill(textarea, text, caret, bodyEl) {
      try {
        if (textarea === null || textarea === undefined) return null
        const style = typeof window !== 'undefined' && window.getComputedStyle
          ? window.getComputedStyle(textarea)
          : null
        const lineHeight = style === null ? NaN : parseFloat(style.lineHeight)
        const box = typeof textarea.getBoundingClientRect === 'function'
          ? textarea.getBoundingClientRect()
          : null
        if (!(lineHeight > 0) || box === null || !(box.width > 0)) return null
        // 坐标一律相对正文容器算：块内编辑时 textarea 只占文档里的一小段，
        // 它自己的 rect 原点在页面中间，直接当原点会让胶囊跑到错误的位置。
        // 视口坐标相减而不是减 scrollTop：滚动的是外层容器，bodyEl 自己不滚，
        // 视口差值天然带着滚动量。
        const bodyRect = bodyEl !== null && bodyEl !== undefined && typeof bodyEl.getBoundingClientRect === 'function'
          ? bodyEl.getBoundingClientRect()
          : null
        const originTop = bodyRect === null ? 0 : box.top - bodyRect.top
        const originLeft = bodyRect === null ? 0 : box.left - bodyRect.left
        // 纵向夹边界用容器的可视高度：textarea 只有几行高，按它的高度夹会把
        // 胶囊压在文字上。
        const visibleHeight = bodyRect !== null && bodyRect.height > 0 ? bodyRect.height : box.height

        const padTop = style === null ? 0 : parseFloat(style.paddingTop) || 0
        const padLeft = style === null ? 0 : parseFloat(style.paddingLeft) || 0
        const padRight = style === null ? 0 : parseFloat(style.paddingRight) || 0
        // 滚动条宽度算进去，否则行数会被高估一行。
        const usable = box.width - padLeft - padRight - (textarea.offsetWidth - textarea.clientWidth || 0)
        if (!(usable > 0)) return null
        const fontSize = style === null ? 12 : parseFloat(style.fontSize) || 12
        const charWidth = fontSize * 0.6 // 等宽字体下拉丁字符的常见宽度比
        if (!(charWidth > 0)) return null

        const before = text.slice(0, Math.max(0, caret))
        let lines = 0
        // 最后一行已经用掉多少格：横向定位要用它，决定胶囊挂在行的哪个位置。
        let lastLineWidth = 0
        for (const paragraph of before.split('\n')) {
          // 中文与全角标点占两格，其余占一格。用码点判断而不是字节。
          let width = 0
          for (const ch of paragraph) {
            const code = ch.codePointAt(0)
            width += code !== undefined && code > 0x2e80 ? 2 : 1
          }
          const wrapped = Math.max(1, Math.ceil((width * charWidth) / usable))
          lines += wrapped
          // 段内软换行后，最后一行的起点是「总格数 % 每行格数」。整除时说明刚好
          // 写满一整行，光标落到下一行的行首。
          const perLine = Math.max(1, Math.floor(usable / charWidth))
          const rest = width % perLine
          lastLineWidth = rest === 0 && width > 0 ? 0 : rest
        }
        // 胶囊浮在选中文字的**下方**：`lines * lineHeight` 已经是末尾那一行的底边，
        // 再加 6px 让它和文字拉开一点，别贴着下一行。
        const top = originTop + padTop + lines * lineHeight - textarea.scrollTop + 6
        // 选中最后一行时下方没有空间，胶囊会掉出可视区被裁掉。压回可视区内，
        // 宁可盖住一点文字，也不能让它看不见。
        const maxTop = visibleHeight - 32
        const clampedTop = maxTop > padTop ? Math.min(Math.max(padTop, top), maxTop) : Math.max(padTop, top)

        // 横向：光标在最后一行里的位置，再以胶囊组中心对齐（CSS 的 translateX(-50%)）。
        // 夹住两头——胶囊组有宽度，贴到行首会往左溢出、贴到行尾会往右溢出。
        const halfPill = PILL_HALF_WIDTH
        const rawLeft = originLeft + padLeft + lastLineWidth * charWidth
        const minLeft = halfPill
        const maxLeft = (bodyRect === null ? box.width : bodyRect.width) - halfPill
        const left = maxLeft > minLeft ? Math.min(Math.max(minLeft, rawLeft), maxLeft) : rawLeft
        return { top: clampedTop, left: left }
      } catch (error) {
        return null
      }
    }

    /**
     * 预览模式：读浏览器的真实选区，返回选中的文字与胶囊该浮的坐标。
     *
     * 预览区是渲染后的真 DOM（`renderMarkdown` 产出的是元素树），所以这里不需要
     * `measurePill` 那套行号估算——`Range.getClientRects()` 给的是浏览器算好的
     * 真实矩形，软换行、行内代码、表格全都不用操心。
     *
     * 两个元素的角色不同，不能混：
     * - `previewEl` 只用来**判断选区在不在预览区里**，并读出被选中的文字；
     * - `bodyEl` 是胶囊的定位父节点，坐标必须相对它算。
     *
     * 两者都用视口坐标相减（`rect.bottom - bodyRect.top`），不用 `scrollTop`：
     * 预览区自己滚动、bodyEl 不滚动，视口差值天然带上了滚动量，再减一次就错了。
     *
     * 返回 `{ text, at }`：`at` 是相对 bodyEl 的坐标，量不出来时为 null（调用方
     * 退回底部居中）。没有选区、或选区不在预览容器内时返回 `{ text: '' }`。
     *
     * 用 `rangeCount` 而不是只看 `toString()`：后者在有选区但全空白时也会给一串
     * 空格，而「只选了空白」不该弹出胶囊。
     */
    function readPreviewSelection(previewEl, bodyEl) {
      const empty = { text: '' }
      try {
        if (previewEl === null || previewEl === undefined) return empty
        if (bodyEl === null || bodyEl === undefined) return empty
        const selection = typeof window === 'undefined' ? null : window.getSelection()
        if (selection === null || selection === undefined || selection.rangeCount === 0) return empty
        const range = selection.getRangeAt(0)
        const text = String(selection.toString() === undefined ? '' : selection.toString())
        if (text.trim() === '') return empty
        // 选区必须落在预览容器内：用户可能在侧栏或工具栏里选中了别的东西。
        if (typeof previewEl.contains === 'function' && !previewEl.contains(range.commonAncestorContainer)) {
          return empty
        }
        const box = bodyEl.getBoundingClientRect()
        const rects = typeof range.getClientRects === 'function' ? range.getClientRects() : null
        // 取**最后一个**矩形：胶囊挂在选中文字的末尾下方，和编辑模式一致。
        const last = rects !== null && rects.length > 0 ? rects[rects.length - 1] : null
        if (last === null || !(last.width >= 0)) return { text: text }
        const at = {
          top: last.bottom - box.top + 6,
          left: last.right - box.left,
        }
        // 两头夹住：胶囊组有宽度，贴边会溢出。下半部分同理，避免掉出可视区。
        at.left = Math.min(Math.max(PILL_HALF_WIDTH, at.left), Math.max(PILL_HALF_WIDTH, box.width - PILL_HALF_WIDTH))
        at.top = Math.min(Math.max(0, at.top), Math.max(0, box.height - 32))
        return { text: text, at: at }
      } catch (error) {
        return empty
      }
    }

    /** 文档在提示词里的落点：优先用后端给的真实路径，旧后端没有就按约定拼。 */
    function docLocation(doc, name) {
      if (doc !== null && doc !== undefined && typeof doc.path === 'string' && doc.path !== '') return doc.path
      return 'game-design/' + name
    }

    /**
     * 「让 agent 帮我写设计文档」的提示词。
     *
     * 它不描述章节结构：章节由 `game-design` 这个 skill 决定，提示词里再抄一份骨架，
     * 两处就会慢慢对不上。这里只交代三件事——写哪个文件、哪些信息必须问我、什么样
     * 的句子算写完了。`[UNDECIDED]` 的写法也是刻意写进来的：允许留白，比逼 agent 编
     * 一个数字好。
     */
    function buildDesignDocPrompt(options) {
      const where = options.where
      const docName = options.docName
      const hasContent = options.hasContent === true
      return [
        '请用 game-design skill 帮我把这个游戏的设计文档写出来：' + where,
        '',
        '## 开始之前',
        '1. 先读一遍 ' + docName + '。' + (hasContent
          ? '里面已经有内容了，已经写下的结论不要重写，也不要换个说法再写一遍。'
          : '它现在是空的。'),
        '2. 我还没说清的地方，一次问我 3-5 个问题，每个问题都附上你建议的默认答案，我只要说「行」就能往下走。',
        '3. 不要一次抛出十几个问题，也不要替我决定玩法方向——那是我要自己定的事。',
        '',
        '## 写作要求',
        '- 每一条设计决策都要写清四件事：决定了什么、为什么、拒绝了哪些替代方案、具体数字是多少。',
        '- 数字要能追溯。写推导过程（比如「单局 90 秒 × 每分钟约 12 次操作 = 18 次」），不要只丢一个孤立的数值。',
        '- 还没有定下来的地方写成 `[UNDECIDED: 什么信息能定它]`，不要编一个数字填进去。',
        '- 「范围」一节必须写清明确不做什么。',
        '- 只写设计。不要写场景树、脚本清单、开发计划——那是实现阶段的事。',
        '',
        '## 完成后',
        '- 直接改 ' + docName + ' 这个文件，不要新建别的文档。',
        '- 告诉我改了哪几节，以及还有哪些 `[UNDECIDED]` 在等我的回答。',
      ].join('\n')
    }

    /**
     * 「让 agent 补充这一段」的提示词：引用 + 改动范围。
     *
     * 引用的原文和「所在小节」都写进正文，因为 agent 拿不到我屏幕上的选区。范围写成
     * 「只改这一节」而不是「只改这几句」：一句话的改动常常要连带改同一节里的数字，
     * 卡死到句子会让它不敢动那些必须跟着改的地方。
     */
    function buildDocSupplementPrompt(options) {
      const where = options.where
      const heading = options.heading
      const excerpt = options.excerpt
      const lines = [
        '我在设计文档里标出了一段，请把它补充完整。',
        '',
        '文件：' + where,
      ]
      if (heading !== '') lines.push('所在小节：' + heading)
      lines.push('', quoteBlock(excerpt), '')
      lines.push(
        '## 要求',
        '- 只改这一节，文档其他内容保持原样。',
        '- 要补数字就写出推导过程；你拒绝了哪些替代方案也写进去，否则我下次会再问一遍同样的问题。',
        '- 没有依据的地方写 `[UNDECIDED: 什么信息能定它]`，不要编。',
        '- 缺的信息先问我，一次 3-5 个问题，每个都附上你建议的默认答案。',
      )
      return lines.join('\n')
    }

    /**
     * 自动生成的索引文件名，与后端 `DESIGN_INDEX_NAME` 是同一个字符串。
     *
     * 前端要它是因为两件事：列表里要把它标成自动生成（不给改名/删除/复制），
     * 以及打开它时不进编辑态——改了也会被下一次保存覆盖掉。后端也会拒（409
     * `docs.index-generated`），但让用户先看到「这是只读的」比让他改完再挨一
     * 个错误强。
     */
    const DESIGN_INDEX_NAME = '索引.md'

    /**
     * 「引用到对话」的提示词：把整份文档（或它的一个小节）交给 agent。
     *
     * 与 `buildDocSupplementPrompt` 的分工：那个是「我选中了一段，帮我补完这一
     * 段」，带的是选中的原文；这个是「这是我写好的东西，你看一下」，带的是整份
     * 文档或整节。两者的共同点是都**不自动发送**，用户还有机会改口。
     *
     * 正文用引用块而不是直接粘贴：`dsh-message-quotes` 会把引用块认成一个节点，
     * 折叠起来只有一行，不会把输入框撑满，也不会让用户分不清哪些字是自己写的。
     *
     * 正文超过 `QUOTE_BODY_MAX` 就截断。整份文档塞进输入框没有意义——宿主的输入框
     * 有上限，超了会被整段拒绝；而 agent 本来就能自己读文件，路径已经给它了。截断
     * 处写明「已截断」，让它知道自己看到的不是全文。
     *
     * 这个上限写在函数里而不是模块级：它只在这一处用，而放在外面会让回归脚本
     * （`verify-docs-prompt.mjs` 按函数名切源码）拿到一个未定义的标识符。
     */
    function buildDocQuotePrompt(options) {
      const QUOTE_BODY_MAX = 4000
      const where = options.where
      const docName = options.docName
      const heading = options.heading
      const body = options.body
      const trimmed = body.trim() === '' ? '' : body
      let excerpt = trimmed
      if (excerpt.length > QUOTE_BODY_MAX) {
        excerpt = excerpt.slice(0, QUOTE_BODY_MAX) + '\n\n（以上为节选，全文请看 ' + docName + '，已截断 ' + (trimmed.length - QUOTE_BODY_MAX) + ' 字符）'
      }
      const lines = [
        heading === ''
          ? '这是我写好的设计文档，请读一下：' + where
          : '这是我设计文档里的一节，请读一下：' + where + ' → ' + heading,
        '',
      ]
      if (excerpt !== '') lines.push(quoteBlock(excerpt), '')
      lines.push(
        '## 要求',
        '- 先说我这份文档里哪些地方还没定、哪些数字缺依据，不要直接重写。',
        '- 要提改动就指出具体是哪个小节、为什么。',
      )
      return lines.join('\n')
    }

    /**
     * 「让 agent 去做」的按钮：生成一段提示词放进输入框，不自动发送。
     *
     * 安装环境和创建项目共用这一套状态机，提示词正文由 `props.build` 给。它不拥有任何
     * 路由：提示词在这里拼出来，所以对一个没有安装端点的 Host 也能工作。
     *
     * `props.onEnable` 存在时（关闭态的安装按钮），点下去先把它做完——那是「先为本工作区
     * 开启工具」；它抛错就停在那里，提示词不生成。
     *
     * @param props.label - 空闲时的按钮文案。
     * @param props.build - 返回提示词正文的函数。
     * @param props.marker - 给按钮打的数据属性，验证脚本靠它找到按钮。
     * @param props.code - 错误码前缀（`install` / `create`）。
     * @param props.note - 按钮上方的一句说明。
     * @param props.appliedMessage - 提示词放进输入框之后的那句确认；缺省是「可以编辑后发送。」。
     * @param props.compact - 不要上边距：按钮要与别的按钮排在同一行时用。
     */
    function PromptButton(props) {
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

      // ready is a confirmation, not a mode: fall back to idle so the button can
      // be used again without a reload.
      useEffect(() => {
        if (status !== 'ready') return undefined
        const timer = timers.setTimeout(() => setStatus('idle'), 2000)
        return () => timers.clearTimeout(timer)
      }, [status])

      const code = typeof props.code === 'string' ? props.code : 'prompt'
      const run = useCallback(async () => {
        setStatus('loading')
        setError(null)
        setMessage(null)
        try {
          if (typeof props.onEnable === 'function') await props.onEnable()
          const text = props.build()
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
            setMessage(props.appliedMessage !== undefined ? props.appliedMessage : '可以编辑后发送。')
          } else if (result.outcome === 'copied') {
            setStatus('copied')
            setMessage(result.reason === 'draft-exists'
              ? '输入框已有内容，没有覆盖它：提示词已复制到剪贴板，请自行粘贴。'
              : '提示词已复制到剪贴板，请粘贴到输入框并发送。')
          } else {
            setStatus('error')
            setMessage('提示词已生成，见下方。')
            setError(apiError(
              code + '.copy-failed',
              '提示词已经生成，但没能写进输入框，也没能复制到剪贴板。',
              '可以点「复制提示词」重试，或手动选中下面的文字复制。',
              0,
            ))
          }
        } catch (failure) {
          setStatus('error')
          // Host 的拒绝带着稳定的 code 和下一步，原样显示；别的错误才包一层。
          setError(failure !== null && failure !== undefined && typeof failure.code === 'string'
            ? failure
            : apiError(
              code + '.prompt-failed',
              '生成提示词时出错：' + (failure && failure.message ? failure.message : String(failure)),
              '可以重试一次；如果一直失败，把这条错误告诉插件的维护者。',
              0,
            ))
        }
      }, [conversation, draft, inputActions, phase, props, sessionId])

      const label = status === 'loading'
        ? '正在生成…'
        : status === 'ready'
          ? '已填入输入框'
          : props.label
      const marker = props.marker !== null && props.marker !== undefined && typeof props.marker === 'object'
        ? props.marker
        : {}

      return h('div', { style: props.compact === true ? null : { marginTop: '12px' } },
        typeof props.note === 'string'
          ? h('div', { className: 'cw-hint', style: { marginBottom: '6px' } }, props.note)
          : null,
        h('div', { className: 'cw-row', style: { marginBottom: '0' } },
          h('button', Object.assign({
            // 默认是中性实底；调用点要主 CTA 时传 `buttonClass` 换成品牌色（`cw-btn-run`）。
            className: props.buttonClass === undefined ? 'cw-btn cw-btn-primary' : 'cw-btn ' + props.buttonClass,
            type: 'button',
            disabled: status === 'loading' || status === 'ready' || props.disabled === true,
            onClick: run,
            title: props.title,
          }, marker), label),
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

    /**
     * "Let an agent install it": the install button, built on {@link PromptButton}.
     *
     * Rendered only while /state reports a missing half, and only inside the
     * environment card. 没有东西可装时它不出现，那一步由 `EnvCard` 把关。
     *
     * @param props.onEnable - 关闭态传进来：点按钮先为本工作区开启工具。安装提示词要用
     *   cocos_doctor / cocos_fetch / cocos_configure_env，它们都在开关后面。
     * @param props.blocked - 工作区解析不出来时 Host 给的原因：开关开不了，按钮也禁用。
     */
    function InstallPrompt(props) {
      const state = props.state
      const missing = missingHalves(state)
      const root = installRootOf(state)
      const enableFirst = typeof props.onEnable === 'function'
      const blocked = typeof props.blocked === 'string' && props.blocked !== '' ? props.blocked : null

      // `reported` is the difference between "the panel knows where the resolver
      // will look" and "the panel is quoting the product default because /state
      // did not carry a root". Only the first one is a location the agent may
      // install into without a second thought, so the two read differently.
      const rootSentence = root.reported
        ? '可以让 agent 帮你装到 ' + root.path + '：'
        : '可以让 agent 帮你装到 ' + root.path + '（面板没拿到 /state 的安装根，这里显示的是产品默认值）：'

      return h(PromptButton, {
        label: installButtonLabel(missing, enableFirst),
        // 开不了开关时悬浮提示就是原因本身，不再是「先开启」的那句话。
        title: blocked !== null
          ? blocked
          : enableFirst
            ? '先为本工作区开启 Cocos AI 工具，再生成安装步骤填进输入框，不会自动发送'
            : '生成安装步骤填进输入框，不会自动发送',
        disabled: blocked !== null,
        marker: { 'data-install-prompt': 'true' },
        code: 'install',
        onEnable: enableFirst ? props.onEnable : null,
        note: (missing.length === 2
          ? '没有探测到 Engine SDK 和 cocos-cli。'
          : '没有探测到 ' + halfName(missing[0]) + '。')
          + rootSentence,
        build: () => buildInstallPrompt({
          installRoot: root.path,
          drive: root.drive,
          exists: root.exists,
          enumerated: root.enumerated,
          missing: missing,
        }),
        inputActions: props.inputActions,
        useInput: props.useInput,
        useConversation: props.useConversation,
        sessionId: props.sessionId,
      })
    }

    /**
     * 开启但没选项目时的那张卡：标题、一句现状、两个入口（创建项目 / 选择文件夹）、
     * 候选列表，以及折叠起来的手动指定。
     *
     * 这是选择器在无项目时唯一的挂载点——顶部不再另画一条，那会把同一份文字画两遍。
     * 环境的状态不在这里重复：环境卡紧跟在后面，缺件时它自己会展开。
     */
    function NoProject(props) {
      const state = props.state
      // Computed once and reused: the guide sentence and whether 创建项目 is
      // clickable both key off the same answer.
      const missing = missingHalves(state)
      // 引导文案走 markdown：这里唯一要强调的是「下一步」这四个字，其余保持正文层级。
      const environmentHint = missing.length === 0
        ? '引擎和 CLI 已经探测到了，**项目还差一步**：'
        // 缺什么、装在哪里，紧跟在下面的环境卡里已经说了一遍（还带着安装按钮）；
        // 这里只交代先后顺序，不重复那两句。
        : '环境还没装好：先在下面的环境卡里让 agent 安装，装好之后**项目还差一步**：'
      const toolsView = state.tools
      const cwd = toolsView !== null && toolsView !== undefined && typeof toolsView.cwd === 'string'
        ? toolsView.cwd
        : null
      return h('div', { className: 'cw-body' },
        h('div', { className: 'cw-title' }, '未选择项目'),
        // 这段是整页的「下一步」，也是 markdown 渲染区在正常状态下的入口。
        // 外边距交给 renderMarkdown 的 extraProps，避免多套一层 .cw-md 打断结构选择器。
        renderMarkdown(environmentHint, { style: { margin: '4px 0 12px' } }),
        // 「创建项目」排在「选择文件夹…」前面：新工作区里多半还没有项目，建一个新的
        // 是比翻目录更常见的下一步。环境缺件时它不可点——建项目要用到引擎。
        props.picker === undefined
          ? null
          : h(ProjectPicker, Object.assign({}, props.picker, {
            leading: h(PromptButton, {
              label: '＋ 创建项目',
              // 和「▶ 运行」用同一串类名，不是只加 cw-btn-run：两个按钮是同一档主 CTA，
              // 类名不一致的话以后改其中一档样式就会悄悄分叉。
              buttonClass: 'cw-btn-primary cw-btn-run',
              title: missing.length === 0
                ? '生成一段创建项目的提示词填进输入框，不会自动发送'
                : '先让 agent 安装环境，再创建项目',
              disabled: missing.length > 0,
              compact: true,
              marker: { 'data-create-prompt': 'true' },
              code: 'create',
              // 面板在没选项目时每 5 秒对一次账，项目建好后自己会切过去；说一声，免得用户干等。
              appliedMessage: '可以编辑后发送。项目建好之后，这里会自动切到新项目。',
              build: () => buildCreatePrompt({ cwd }),
              inputActions: props.prompt.inputActions,
              useInput: props.prompt.useInput,
              useConversation: props.prompt.useConversation,
              sessionId: props.prompt.sessionId,
            }),
          })),
        // 两条手动路径是给知道自己在做什么的人的：默认折叠，不占首屏。
        h('details', { className: 'cw-details', style: { marginTop: '12px' } },
          h('summary', null, '手动指定（高级）'),
          h('ol', { className: 'cw-hint', style: { margin: '8px 0 0 18px', lineHeight: '1.9' } },
            h('li', null, '在这个 profile 的 ',
              h('code', null, 'cordis.patch.yml'),
              ' 里给 ',
              h('code', null, 'id: cocos4'),
              ' 加上 ',
              h('code', null, 'projectPath: <项目绝对路径>'),
              '；'),
            h('li', null, '或者直接在对话里告诉我项目路径，我会带着 ',
              h('code', null, 'project'),
              ' 参数调用各个工具。'),
          ),
        ),
      )
    }

    /**
     * 环境卡：引擎与 CLI 的探测结果，缺件时带「让 agent 安装环境」。
     *
     * 它只在一个位置上由页面挂载（见 `WorkbenchPage` 的槽位说明），所以开关翻过来的
     * 时候它保得住自己的状态：
     *
     * - 关闭态：它是正文里唯一的东西；安装按钮会先为本工作区开启工具。
     * - 开启、缺件：同样整张展开。没有项目时排在无项目卡后面；有项目时排在标签行
     *   前面——环境坏了，「运行」点了也是失败，得先把安装入口摆出来。
     * - 开启、环境完整：什么都不画。引擎和 CLI 的版本在状态条里已经有了一份。
     */
    function EnvCard(props) {
      const state = props.state
      if (state === null) return null
      const missing = missingHalves(state)
      const prompt = props.prompt === undefined ? {} : props.prompt
      if (props.expanded !== true && missing.length === 0) return null
      // 图例如实说：探测到了就是「环境」，没探测到就说缺了什么。
      const legend = missing.length === 0
        ? '环境'
        : missing.length === 2
          ? '未检测到 Cocos 环境'
          : '未检测到 ' + halfName(missing[0])
      return h('div', { className: 'cw-body cw-envbody' },
        h('fieldset', { className: missing.length === 0 ? 'cw-fieldset' : 'cw-fieldset cw-env-missing' },
          h('legend', { className: 'cw-legend' }, legend),
          h('div', { className: 'cw-kv' },
            h('span', { className: 'cw-kv-k' }, '引擎'),
            h('span', { className: 'cw-kv-v' },
              halfField(null, state.engine, 'version', '未知') + ' · '
              + halfField(null, state.engine, 'path', '—')),
            h('span', { className: 'cw-kv-k' }, 'CLI'),
            h('span', { className: 'cw-kv-v' },
              halfField(null, state.cli, 'version', '未知') + ' · '
              + halfField(null, state.cli, 'path', '—')),
          ),
          // 安装入口只在缺件时出现：环境完整时没有东西可装，这个按钮要么是死的，
          // 要么误导。
          missing.length === 0
            ? null
            : h(InstallPrompt, {
              state: state,
              onEnable: typeof props.onEnable === 'function' ? props.onEnable : null,
              blocked: typeof props.blocked === 'string' ? props.blocked : null,
              inputActions: prompt.inputActions,
              useInput: prompt.useInput,
              useConversation: prompt.useConversation,
              sessionId: prompt.sessionId,
            }),
        ),
      )
    }

    /**
     * 构建进行中的那一行：状态点、已用秒数、看日志、取消。
     */
    function BuildProgress(props) {
      const run = props.run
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

      return h('div', { className: 'cw-runline' },
        h('span', { className: 'cw-dot cw-dot-building', 'aria-hidden': 'true' }),
        h('span', { className: 'cw-runstate' }, '构建中… 已 ' + props.elapsed + 's'),
        h('span', { className: 'cw-hint' }, '构建通常需要 18 秒到数分钟'),
        h('span', { className: 'cw-spacer' }),
        h('button', { className: 'cw-btn cw-btn-sm', type: 'button', onClick: loadLog }, open ? '刷新日志' : '查看日志'),
        h('button', {
          className: 'cw-btn cw-btn-sm',
          type: 'button',
          onClick: props.onCancel,
          title: '中止这次构建',
        }, '取消'),
        h(ErrorBar, { error: logError }),
        open && log !== null
          ? h('pre', { className: 'cw-mono cw-runline-log' }, log.lines.length === 0 ? '（日志为空）' : log.lines.join('\n'))
          : null,
      )
    }

    /**
     * 「游戏」页的那一行，随运行状态换样子：
     *
     * - 构建中：进度 + 看日志 + 取消。
     * - 运行中：运行状态 +「重新运行」「停止」。
     * - 没在跑（靠左排）：「▶ 运行」「构建」，然后是平台和方向两个下拉框。平台是会话级
     *   设置，和这两个按钮直接相关，所以放在同一行，而不是藏在一个要点「保存」的表单里。
     *
     * 只在「开关开启且已选项目」时由页面挂载。构建中的进度行在别的标签页也画（见
     * `WorkbenchPage`）：构建是整个面板的事。
     *
     * @param props.orientation - 「方向」下拉框的当前值，`'landscape'` 或 `'portrait'`。
     */
    function GameBar(props) {
      const state = props.state
      const run = props.run
      const t = typeof props.t === 'function' ? props.t : key => COPY[key] || key
      if (run.phase === 'building') {
        // 进度行自己就是那一行（根元素带 cw-runline），外面不再包一层。
        return h(BuildProgress, { run: run, elapsed: props.elapsed, onCancel: props.onCancel })
      }
      if (run.phase === 'ready' && run.url) {
        return h('div', { className: 'cw-actions' },
          h('span', { className: 'cw-dot cw-dot-ready', 'aria-hidden': 'true' }),
          h('span', { className: 'cw-runstate' }, '运行中' + (run.port !== null ? ' :' + run.port : '')),
          // agent 正在这个预览里试玩：角标说明画面为什么会自己动；刚结束的那几秒则说明已解锁。
          props.playtest !== null && props.playtest.active === true
            ? h('span', { className: 'cw-tag cw-tag-agent' },
                t('playtestBadge') + (props.playtest.step > 0 ? ' · ' + props.playtest.step : ''))
            : props.endedNote
              ? h('span', { className: 'cw-tag cw-tag-agent' }, props.endedNote)
              : null,
          h('span', { className: 'cw-spacer' }),
          // 「重新运行」带着 force：产物再新鲜也重新构建。不带的话它只是重启预览，
          // 和按钮的名字对不上。
          h('button', { className: 'cw-btn', type: 'button', onClick: props.onRerun, title: '重新构建并启动预览' }, '↻ 重新运行'),
          h('button', { className: 'cw-btn', type: 'button', onClick: props.onStop, title: '关闭预览服务器' }, '■ 停止'),
        )
      }

      // 环境缺件时构建必然失败：按钮先禁用，安装入口已经排在上面的环境卡里了。
      const envMissing = missingHalves(state).length > 0
      const busy = props.platformSaving === true
      // 原生平台的产物是工程目录（proj/ + .cconb），没有 index.html 可服务。
      // 之前只靠点下「运行」之后的一句报错，等于让人先点错一次；这里提前禁用。
      const notServable = state !== null && state.previewable === false
      const runTitle = envMissing
        ? '先让 agent 安装环境，再运行'
        : notServable
          ? '该平台的产物是原生工程，无法在浏览器里预览；请切到 web-mobile 或 web-desktop'
          : '构建（如产物过期）并启动手机壳实时预览'
      // 平台清单以 Host 的为准；/state 报的当前平台不在清单里（CLI 认的自定义 id）时
      // 补一项，受控 select 才不会显示成一个空选项。
      const platforms = state !== null && Array.isArray(state.platforms) ? state.platforms.slice() : []
      const current = state !== null && typeof state.platform === 'string' ? state.platform : ''
      if (current !== '' && platforms.indexOf(current) === -1) platforms.unshift(current)

      return h('div', { className: 'cw-actions' },
        h('button', {
          className: 'cw-btn cw-btn-primary cw-btn-run',
          type: 'button',
          disabled: busy || envMissing || notServable,
          onClick: props.onRun,
          title: runTitle,
        }, '▶ 运行'),
        h('button', {
          className: 'cw-btn',
          type: 'button',
          disabled: busy || envMissing,
          onClick: props.onBuild,
          title: envMissing ? '先让 agent 安装环境，再构建' : '只构建，不启动预览',
        }, '构建'),
        h('label', { className: 'cw-label', style: { minWidth: 'auto' } }, '平台',
          h('select', {
            className: 'cw-select',
            value: current,
            disabled: busy,
            'aria-label': '构建平台',
            onChange: event => props.onPlatform(event.target.value),
          }, platforms.map(id => h('option', { key: id, value: id }, id)))),
        // 方向决定待机手机壳是横是竖，运行时经地址参数交给手机壳页面。
        h('label', { className: 'cw-label', style: { minWidth: 'auto' } }, '方向',
          h('select', {
            className: 'cw-select',
            value: props.orientation === 'portrait' ? 'portrait' : 'landscape',
            'aria-label': '手机壳方向',
            onChange: event => props.onOrientation(event.target.value),
          }, ORIENTATIONS.map(([id, label]) => h('option', { key: id, value: id }, label)))),
        run.phase === 'built'
          ? h('span', { className: 'cw-hint' },
              '构建成功 · ' + formatDuration(run.durationMs) + ' · ' + formatBytes(run.sizeBytes)
              + (run.platform !== null && run.platform !== current ? ' · ' + run.platform : ''))
          : null,
      )
    }

    /**
     * 顶栏右端的项目下拉框：工作区里的候选项目，最后一项是「选择文件夹…」。
     *
     * 候选来自 GET /projects，校验在 POST /project，这里不做任何筛选或推断。原生下拉
     * 只放得下项目名：版本和路径不列，当前项目的完整路径放在悬浮提示里。当前项目不在
     * 候选里（比如是用目录选择器选的）时补一项，受控 select 才不会显示成空白。
     *
     * 页面只在已选项目时才挂载它，所以 `currentPath` 一定是一个字符串。
     */
    function ProjectSelect(props) {
      const listing = props.projects
      const candidates = listing !== null && Array.isArray(listing.projects) ? listing.projects : []
      const current = props.currentPath
      const currentName = props.currentName === null || props.currentName === undefined ? current : props.currentName
      const picking = props.picking === true || props.sid === null
      const listed = candidates.some(candidate => candidate.path === current)
      return h('label', { className: 'cw-proj' },
        h('span', { className: 'cw-label', style: { minWidth: 'auto' } }, '项目：'),
        h('select', {
          className: 'cw-select cw-proj-select',
          value: current,
          disabled: picking,
          'aria-label': '项目',
          // package.json 读不出名字时显示的是路径；悬浮提示里始终是完整路径。
          title: current,
          onChange: event => {
            const next = event.target.value
            if (next === PICK_FOLDER) props.onPick()
            else if (next !== current) props.onChoose(next)
          },
        },
          current !== null && !listed
            ? h('option', { value: current, title: current }, currentName)
            : null,
          candidates.map(candidate => h('option', {
            key: candidate.path,
            value: candidate.path,
            title: candidate.path,
          }, candidate.name)),
          h('option', { value: PICK_FOLDER }, picking ? '选择中…' : '选择文件夹…'),
        ),
      )
    }

    /** 以后换成动图文件时，把这里换成那个文件的 data URL；为 null 时画会动的占位。 */
    const IDLE_LOGO_SRC = null

    /**
     * 待机手机壳：没运行游戏时「游戏」页正文里唯一的东西——机身，屏幕里一个会动的 logo。
     * 纯 CSS/SVG，不启动任何进程；外形照 `src/preview/device.ts` 的真机壳（银边、黑屏、
     * 19.5:9），横屏刘海在左，竖屏刘海在顶部居中，和运行起来的那个壳保持一致。
     */
    /**
     * 待机占位：还没运行过预览时「游戏」页正文里唯一的东西。
     *
     * 手机产物套一只真机壳，桌面产物套一块显示器——外形照的是构建目标，
     * 不是装饰：web-desktop 的布局和 web-mobile 是两套，套错壳会让人以为
     * 要测的是另一种尺寸。
     */
    /**
     * 占位机身：游戏还没启动时占着预览区的那一只。
     *
     * `running` 说的是**本工作区的会话在不在跑**，不是游戏在不在跑——游戏没启动、
     * 会话正在答话时，描边也要转起来，那正是这个信号要回答的问题。两种壳都转：
     * 桌面待机屏代表浏览器窗口，不是设备，但它同样代表「这里在干活」。
     */
    function IdlePhone(props) {
      const chrome = props.chrome === 'desktop' ? 'desktop' : 'phone'
      return h('div', { className: 'cw-idle', 'data-running': props.running === true ? 'true' : 'false' },
        h('div', {
          className: chrome === 'desktop' ? 'cw-idle-phone cw-idle-desktop' : 'cw-idle-phone',
          'data-orientation': chrome === 'desktop' ? 'landscape' : (props.orientation === 'portrait' ? 'portrait' : 'landscape'),
        },
          h('div', { className: 'cw-idle-screen' },
            chrome === 'desktop'
              ? null
              : h('div', { className: 'cw-idle-camera', 'aria-hidden': 'true' },
                  h('span', { className: 'cw-idle-lens' })),
            IDLE_LOGO_SRC === null
              ? h(IdleLogo)
              : h('img', { className: 'cw-idle-logo-img', src: IDLE_LOGO_SRC, alt: '' }),
          ),
        ),
      )
    }

    /** 占位 logo：一圈缓慢转动的环，中间一个呼吸的播放键（动效在样式里的 keyframes）。 */
    function IdleLogo() {
      return h('svg', { className: 'cw-idle-logo', viewBox: '0 0 96 96', 'aria-hidden': 'true', focusable: 'false' },
        h('circle', {
          className: 'cw-idle-ring',
          cx: '48', cy: '48', r: '34',
          fill: 'none', stroke: 'currentColor', strokeWidth: '3',
          strokeDasharray: '24 14', strokeLinecap: 'round',
        }),
        h('path', { className: 'cw-idle-play', d: 'M40 32 L66 48 L40 64 Z', fill: 'currentColor' }))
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
        debug: settings !== null && settings !== undefined && settings.debug === true,
      }
    }

    /**
     * The 参数 tab: two numbers, one switch, plus the read-only block.
     *
     * 平台不在这里：它是会话级设置，和「构建」「运行」放在同一行（见 `GameBar`）。
     */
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
        const body = { debug: form.debug }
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

      const readOnly = settings !== null ? settings.readOnly : null

      return h('div', null,
        h(ErrorBar, { error, onDismiss: () => setError(null) }),
        savedNote !== null ? h('div', { className: 'cw-hint', style: { marginBottom: '10px' } }, savedNote) : null,
        // 参数页唯一的说明区，走 markdown：分辨率写进哪个文件、`debug` 影响什么，
        // 都在这一段里分层说清，而不是散成一串同色的 .cw-hint。
        renderMarkdown([
          '**设计分辨率**写进 `settings/v2/packages/project.json`；改完保存后，',
          '下一次构建与预览都按新尺寸来。',
          '',
          '- 宽度、高度都必须是 **320–7680** 之间的整数，只填一个不会写入。',
          '- `debug 构建` 打开后产物不压缩，便于在浏览器里看调用栈。',
        ].join('\n'), { style: { marginBottom: '12px' } }),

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
            h('label', { className: 'cw-label', style: { minWidth: 'auto' } },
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

        // 引擎、CLI 和上次构建不在这里重复：前两个在状态条里，后一个在「游戏」页那一行里。
        h('fieldset', { className: 'cw-fieldset' },
          h('legend', { className: 'cw-legend' }, '只读'),
          h('div', { className: 'cw-kv' },
            h('span', { className: 'cw-kv-k' }, '项目'),
            h('span', { className: 'cw-kv-v' }, state.project === null ? '未选择' : state.project),
            h('span', { className: 'cw-kv-k' }, 'Node'),
            h('span', { className: 'cw-kv-v' },
              // The settings echo's own Node report. Guarded for absence rather
              // than truthiness: `abi: 0` is a real value the resolver emits when
              // the binary could not be executed, and it must still read as 0.
              readOnly === null || !readOnly.node
                ? '—'
                : readOnly.node.version + '（ABI ' + readOnly.node.abi + '）'),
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
    // 文档页
    // -----------------------------------------------------------------------

    /**
     * 切页时保住没保存的草稿。
     *
     * `DocsPage` 在换标签时会被整个卸载（父组件按 tab 决定挂谁），组件内的
     * state 随之消失。用户正在写一段话、顺手点回「游戏」看一眼、再点回来，
     * 丢掉的就是刚写的东西——这是最难让用户原谅的一种丢失，因为它没有任何提示。
     *
     * 键是「项目 + 文件名」：换项目不该把上一个项目的草稿带过去。值里带着
     * 打开时的原文，用来判断草稿到底是不是真的改过（改回原样就该当没改过）。
     */
    const DRAFT_CACHE = new Map()

    /** 草稿的键；项目为空时不缓存（没有项目就没有可写的文件）。 */
    function draftKey(project, name) {
      return project === null || project === '' ? null : project + '\u0000' + name
    }

    /**
     * 两次列表结果是否一样。
     *
     * 用来挡住轮询里的无谓重渲染：每 5 秒拿回的新对象哪怕内容一字不差也是新引用，
     * `setState` 会照样触发重画，预览区随之把整份文档重新解析一遍。比较的是
     * 目录、存在性和每一条的名字/大小/时间——正是列表会显示的全部内容。
     */
    function sameListing(a, b) {
      if (a === b) return true
      if (a === null || b === null) return false
      if (a.dir !== b.dir || a.exists !== b.exists) return false
      const left = a.entries
      const right = b.entries
      if (left.length !== right.length) return false
      for (let i = 0; i < left.length; i += 1) {
        if (left[i].name !== right[i].name) return false
        if (left[i].size !== right[i].size) return false
        if (left[i].mtimeMs !== right[i].mtimeMs) return false
      }
      return true
    }

    /**
     * 文档正文的渲染上限。
     *
     * 比错误提示用的 `MARKDOWN_MAX_CHARS` 高一个数量级：设计文档是用户自己
     * 写的东西，几万字很正常，而错误提示只是几句解释。截断仍然保留——一份
     * 几百 KB 的文档一次画出来会卡住整个面板，而卡住比少画几段糟糕得多。
     */
    const DOC_RENDER_MAX_CHARS = 200000

    /**
     * 胶囊组的一半宽度（px），横向夹边界用。
     *
     * 写死一个近似值而不是去量真实 DOM：两个胶囊是「引用文本」+「让 agent 补充」，
     * 13px 字号下总宽约 180px。量真实宽度需要在渲染后再读一次布局并触发重排，
     * 为这点精度不值得。估大一点——夹过头只是偏内，夹少了会溢出到面板外。
     */
    const PILL_HALF_WIDTH = 100

    /**
     * 文档列表的轮询间隔。
     *
     * 5 秒是「够快」和「别太吵」之间的折中：agent 写完一份文档到它出现在侧栏
     * 之间最多等 5 秒，而一次列表请求只是读目录，代价可以忽略。调小到 1 秒
     * 看不出差别却让请求数翻五倍，调大到 30 秒则失去了替掉「刷新」按钮的意义。
     */
    const DOCS_POLL_MS = 5000

    /**
     * 文档标签页：左边文件名，右边可编辑的正文。
     *
     * 三个状态，互斥：
     * - 没有项目 → 一句提示；
     * - 项目还没有 `game-design/` → 一个「创建」按钮（不偷偷建）；
     * - 有目录 → 左列列表 + 右侧编辑器。
     *
     * 保存是显式的（点按钮或 Ctrl+S），**不自动保存**：自动保存意味着每敲几个字
     * 就写一次盘，而用户对自己的文档有「我按了保存才算」的预期。切页时草稿留在
     * 内存里（`DRAFT_CACHE`），所以不会丢。
     */
    function DocsPage(props) {
      const project = props.state && props.state.project ? props.state.project : null

      const [listing, setListing] = useState(null)
      const [listError, setListError] = useState(null)
      const [creating, setCreating] = useState(false)
      /**
       * 新建正在提交中的同步标记。
       *
       * 必须是 ref 而不是 state：回车和失焦常常在同一帧里连着发生（按完回车
       * 顺手点别处），`setState` 要到下一次渲染才生效，闭包里读到的还是旧值，
       * 闸拦不住第二次提交——那样会连发两个 `POST /docs/create`，第二个撞重名
       * 报错，用户看到一条莫名其妙的失败。
       */
      const namingBusyRef = React.useRef(false)

      const [selected, setSelected] = useState(null)
      const [doc, setDoc] = useState(null)
      const [docError, setDocError] = useState(null)
      const [draft, setDraft] = useState('')
      const [saving, setSaving] = useState(false)
      const [saveError, setSaveError] = useState(null)
      const [notice, setNotice] = useState(null)
      const [newName, setNewName] = useState('')
      /**
       * 正在新建的那一行开着吗。
       *
       * 默认关着。点「新建」后不是弹命名框，而是**在列表最上面直接长出一行
       * 输入框**，光标已经在里面、内容为空，直接打字就是文件名。失焦时定去留：
       * 有名字就建，没名字就当作取消（不落盘）。
       *
       * 之所以不在点下去的那一刻就 `POST /docs/create`：那样每点一次新建都必然
       * 在盘上留一个文件，用户点了又不想建时得手动去删。等失焦再建，一次请求
       * 解决，也没有垃圾文件。
       */
      const [naming, setNaming] = useState(false)
      /**
       * 正在重命名哪一份文档；`null` 表示这一行是**新建**而不是重命名。
       *
       * 新建和重命名共用同一行输入框（同一个手感、同一套 `.md` 后缀），靠这个
       * 字段区分失焦时该发 `/docs/create` 还是 `/docs/rename`。
       */
      const [renameFrom, setRenameFrom] = useState(null)
      const [confirmDelete, setConfirmDelete] = useState(false)
      /**
       * 右键菜单：`{ x, y, name }`，`name` 为 null 表示点在列表空白处。
       *
       * 两种菜单的项不同——点中一行是文件操作（重命名/删除/复制），点空白处
       * 只有「粘贴」（新建一份）。所以名字要存进来，渲染时据此决定菜单内容。
       *
       * `x`/`y` 是视口坐标（`clientX`/`clientY`），菜单是 `position: fixed`：
       * 用相对列表的坐标会让菜单被列表的 `overflow: auto` 裁掉一半。
       */
      const [menu, setMenu] = useState(null)
      /**
       * 剪贴板里那一份「待粘贴的文档名」。
       *
       * 复制不写系统剪贴板，只记下这个名字——这是文件管理器式的复制：粘贴
       * 出来的是这份文档的**副本**，不是它的正文。用 React state 而不是
       * ref，因为「粘贴」这一项要根据它有没有值来决定禁不禁用。
       */
      const [clipboard, setClipboard] = useState(null)
      /**
       * 正在就地编辑的块（`{ index, offset }`），`null` 表示整篇都是渲染态。
       *
       * 一次只编辑一块。这是这个编辑器最核心的约束：块与块之间的边界由
       * `docBlocks` 从源码算出来，只要不在同一块里跨行改动，重新切块的结果就
       * 是可预测的。放开成「多块同时编辑」后，两块各自改了行数，第二次切块时
       * 谁也说不清光标该落在哪。
       *
       * `offset` 是光标在这一块源码里的字符偏移；块被重新切分后（比如敲了
       * `## ` 让段落变成标题），靠它把光标放回原处。
       */
      const [editing, setEditing] = useState(null)
      /**
       * 当前选区在草稿里的位置。
       *
       * 渲染态下选中的是渲染后的文本，没法映射回源码，所以只在块内编辑时
       * 有意义；不在编辑时一律清空，胶囊靠渲染态的 DOM 选区（`previewSel`）出现。
       */
      const [selStart, setSelStart] = useState(0)
      const [selEnd, setSelEnd] = useState(0)
      /** 空状态那个按钮的进行中状态；与「新建文档」的 `creating` 分开，两者不会同时用。 */
      const [seeding, setSeeding] = useState(false)

      /** 编辑框本体：量胶囊位置要用它的滚动与行高。 */
      const editorRef = React.useRef(null)
      // 上一次把光标搬进哪一块。和 `editing.index` 比对，只有换了块才重设光标——
      // 同一个块内打字时不碰 DOM 选区，否则中文输入法的组合过程会被打断。
      const focusKeyRef = React.useRef(null)
      /** 胶囊坐标（相对编辑区左上角，px）；`null` 表示量不出来，退回底部居中。 */
      const [pillAt, setPillAt] = useState(null)
      /**
       * 渲染态的选区。渲染出来的是真 DOM，没有 textarea 的 selectionStart，
       * 只能在 mouseup / keyup 时从 `window.getSelection()` 现读一次存进来。
       * `at` 是同一时刻量到的坐标——留到渲染时再量，选区可能已经被别的东西改掉。
       */
      const [previewSel, setPreviewSel] = useState({ text: '', at: null })
      /** 渲染态的容器：判断选区在不在里面、读出被选中的文字。 */
      const flowRef = React.useRef(null)
      /** 正文定位容器：胶囊的定位父节点，两种形态的坐标都相对它。 */
      const bodyRef = React.useRef(null)

      const prompt = props.prompt === undefined ? null : props.prompt

      /** 重新拉列表；`quiet` 时失败不把页面刷成错误条（轮询用）。 */
      const loadList = useCallback(async (quiet) => {
        if (project === null) return
        try {
          const data = await api('/docs?project=' + encodeURIComponent(project))
          // 内容没变就不 setState：轮询每 5 秒一次，每次都换一个新对象会让整页
          // 重渲染一遍，而预览区会把几万字的 Markdown 重新解析一次。
          // 只有「真的有人动了盘」才值得重画。
          setListing(previous => sameListing(previous, data) ? previous : data)
          setListError(null)
        } catch (error) {
          // 轮询每 5 秒一次，偶发失败把整页刷成错误条比多看几秒旧列表糟糕得多。
          // 用户主动点出来的失败仍然照常报。
          if (quiet === true) return
          setListing(null)
          setListError(error)
        }
      }, [project])

      useEffect(() => {
        loadList()
      }, [loadList])

      /**
       * 每 5 秒重拉一次列表。
       *
       * 原来侧栏有个「刷新」按钮，可这个列表在**别处**被改——agent 写完文档、
       * 用户在资源管理器里改了文件名——按钮就得一次次手点。轮询替掉按钮：
       * 打开文档页就等于「这个列表要跟着盘走」。
       *
       * 只刷列表，不碰正文：正在编辑的草稿在 `draft` 里，`loadList` 只写
       * `listing`，所以轮询不会把用户写了一半的文字冲掉。代价是**别人改过的
       * 同一份文档不会自动出现在编辑框里**——那需要处理冲突，而这一版没有。
       *
       * 页面不可见时跳过：切到别的标签页还每秒打一次接口没有意义。回到可见
       * 时立刻补一次，免得看到的是几分钟前的列表。
       */
      useEffect(() => {
        if (typeof document === 'undefined') return undefined
        const tick = () => {
          if (document.visibilityState === 'hidden') return
          loadList(true)
        }
        const timer = timers.setInterval(tick, DOCS_POLL_MS)
        timers.unref(timer)
        const onVisible = () => {
          if (document.visibilityState === 'visible') loadList(true)
        }
        document.addEventListener('visibilitychange', onVisible)
        return () => {
          timers.clearInterval(timer)
          document.removeEventListener('visibilitychange', onVisible)
        }
      }, [loadList])

      /** 打开一份文档；有草稿就接着草稿，没有就读盘。 */
      const open = useCallback(async name => {
        if (project === null) return
        setSelected(name)
        setDocError(null)
        setSaveError(null)
        setNotice(null)
        setConfirmDelete(false)
        setEditing(null)
        setSelStart(0)
        setSelEnd(0)
        setPreviewSel({ text: '', at: null })
        setPillAt(null)

        const key = draftKey(project, name)
        const cached = key === null ? undefined : DRAFT_CACHE.get(key)
        if (cached !== undefined) {
          setDoc(cached.doc)
          setDraft(cached.text)
          return
        }

        setDoc(null)
        setDraft('')
        try {
          const data = await api('/docs/file?project=' + encodeURIComponent(project) + '&name=' + encodeURIComponent(name))
          setDoc(data)
          setDraft(data.content)
        } catch (error) {
          setDocError(error)
        }
      }, [project])

      /**
       * 跳到文档里的某个锚点：`文件.md#小节`、`文件.md`、`#小节`。
       *
       * 索引页的每一条链接都是这种形式，所以这条函数决定了索引「点得动」还是
       * 「点了没反应」。三件事按顺序做：换文档、等它渲染、再滚过去。
       *
       * 等渲染用 `requestAnimationFrame` 而不是 `setTimeout`：切文档是一次异步
       * 请求，谁也不知道要多久；一帧之后 DOM 里可能还没有目标元素，那时滚了个
       * 空。所以先用 `scrollTo` 的 `getElementById` 判一下，没有就再等一帧，
       * 最多等 30 帧（约半秒）——真的没找到就放弃，不无限重试。
       *
       * 目标元素找不到也算正常：用户可能删掉了那一节，或者标题里带特殊字符导致
       * slug 对不上。这时**至少把文档切过去**，比什么都不做强。
       */
      const jumpToDocLink = useCallback((href) => {
        const raw = String(href)
        const hashAt = raw.indexOf('#')
        const filePart = hashAt === -1 ? raw : raw.slice(0, hashAt)
        const slug = hashAt === -1 ? '' : raw.slice(hashAt + 1)
        const target = filePart === '' ? selected : decodeURIComponent(filePart)
        if (target === null || target === undefined || target === '') return

        const scrollTo = attempt => {
          const id = slug === '' ? '' : decodeURIComponent(slug)
          if (id === '') return
          const node = typeof document === 'undefined' ? null : document.getElementById(id)
          if (node !== null && node !== undefined) {
            try {
              node.scrollIntoView({ block: 'start' })
            } catch (error) {
              /* 老浏览器没有 options 参数，退到无参调用 */
              try { node.scrollIntoView() } catch (inner) { /* 滚不动就算了 */ }
            }
            return
          }
          if (attempt < 30) {
            if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => scrollTo(attempt + 1))
          }
        }

        if (target === selected) {
          scrollTo(0)
          return
        }
        const opened = open(target)
        if (opened !== null && opened !== undefined && typeof opened.then === 'function') {
          opened.then(() => {
            if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => scrollTo(0))
            else scrollTo(0)
          }).catch(() => { /* open 自己会显示错误 */ })
        }
      }, [open, selected])

      /** 把草稿记进缓存，顺带清掉改回原样的那些。 */
      const remember = useCallback((name, original, text) => {
        const key = draftKey(project, name)
        if (key === null) return
        if (original !== null && text === original.content) DRAFT_CACHE.delete(key)
        else DRAFT_CACHE.set(key, { doc: original, text })
      }, [project])

      const dirty = doc !== null && draft !== doc.content

      /**
       * 把 `draft` 切成块。整篇文档只在草稿变化时切一次，不是每次渲染都切——
       * 切块要遍历全文，几万字的文档每帧切一遍会明显卡。
       */
      const blocks = useMemo(() => docBlocks(draft), [draft])
      /**
       * 标题锚点 id 的去重计数，逐块渲染时共享。
       *
       * 每个块各自算自己的 slug 的话，两个同名标题会拿到同一个 id——而索引里
       * 第二个叫 `#核心循环-2`，点它不会有任何反应。
       *
       * 每次渲染都新建一个 Map，**不能**用 `useMemo`：计数要跟着这一趟渲染的
       * 顺序从零开始走，复用同一个 Map 会让第二次渲染从上次留下的计数继续加，
       * id 变成 `-2`、`-3`……越刷越偏。
       */
      const slugCtx = { slugs: new Map() }

      // 「是否正在编辑」的布尔形态。下面几个 effect 的依赖只能写它，不能写
      // `editing` 对象本身：`commitBlock` 每敲一个字都会换一个新对象，拿它当
      // 依赖会让监听器每输入一个字符就摘挂一次。
      const editingActive = editing !== null

      /**
       * 进入某一块的编辑态，光标放到 `offset`（相对这一块源码）。
       *
       * `offset` 缺省时放到块尾——点一段已有文字进入编辑，光标落在末尾比落在
       * 开头更符合预期（继续往下写，而不是从头改）。
       */
      const startEditing = useCallback((index, offset) => {
        // 索引是派生文件：进编辑态改了也会被下一次保存覆盖掉。后端会拒（409
        // `docs.index-generated`），但那要等用户敲完字、点保存才告诉他。这里
        // 直接不进编辑态，顺手说一句为什么。
        if (selected === DESIGN_INDEX_NAME) {
          setNotice('索引.md 是自动生成的，改它会被下一次保存覆盖；要改就改对应的文档')
          return
        }
        const block = blocks[index]
        if (block === undefined) return
        const text = draft.slice(block.charStart, block.charEnd)
        const at = offset === undefined ? text.length : Math.max(0, Math.min(offset, text.length))
        setEditing({ index: index, offset: at })
        setSelStart(at)
        setSelEnd(at)
        setPillAt(null)
        setPreviewSel({ text: '', at: null })
      }, [blocks, draft, selected])

      /** 退出编辑态。块已经渲染回去了，光标位置也就没意义了。 */
      const stopEditing = useCallback(() => {
        setEditing(null)
        setSelStart(0)
        setSelEnd(0)
        setPillAt(null)
        // 清掉「上次把光标放进了哪一块」的记录，否则再点回同一块时
        // `switched` 判定为 false，光标不会被放进去，用户得自己点一下。
        focusKeyRef.current = null
      }, [])

      /**
       * 进编辑态后把光标放到 `editing.offset`。
       *
       * 用 effect 而不是 `autoFocus`：autoFocus 只在挂载时生效，而同一块的
       * textarea 在反复进出编辑态时是复用的，autoFocus 不会再触发。
       *
       * **只在「换了一块」时才重设光标。** `commitBlock` 每敲一个字都会产生新的
       * `editing` 对象（`offset` 跟着变），如果无脑 `setSelectionRange`，每输入
       * 一个字符都要写一次 DOM 选区——中文输入法在组合过程中被这么插一手会直接
       * 断掉（拼音打到一半没了）。普通打字时光标本来就由浏览器管着，不需要我们
       * 插手；只有块切换（点了另一段、回车切出新的下一段、`## ` 让段落变标题后
       * 块被重新切分）才需要把光标搬过去。
       *
       * 高度每次都要跟着内容走：textarea 的 rows 是写死的，块变长时得把高度
       * 撑开，否则多出来的行被滚出可视区，看着像「打字打丢了」。
       */
      useEffect(() => {
        const node = editorRef.current
        if (editing === null || node === null || node === undefined) return
        const switched = focusKeyRef.current !== editing.index
        focusKeyRef.current = editing.index
        if (switched) {
          if (typeof node.focus === 'function') node.focus()
          if (typeof node.setSelectionRange === 'function') {
            try {
              node.setSelectionRange(editing.offset, editing.offset)
            } catch (error) {
              /* 光标放不进去就算了，用户自己点一下也能继续 */
            }
          }
        }
        if (typeof node.scrollHeight === 'number' && node.style !== undefined) {
          node.style.height = 'auto'
          node.style.height = node.scrollHeight + 'px'
        }
      }, [editing])

      /**
       * 点文档区外面就退出编辑。
       *
       * 判据是 `bodyRef`（正文流 + 胶囊），不是 `flowRef`：胶囊挂在 body 下、
       * 不在 flow 里，按 flow 判会让「点胶囊引用这段」先失焦——胶囊当场消失，
       * 用户点了个空。
       *
       * 用 `mousedown` 而不是 `click`：失焦要在手指按下的那一刻发生。等 click
       * 就晚了，如果目标元素本身会因为退出编辑而变样，click 可能根本发不出来。
       *
       * 依赖只取 `editingActive` 这个布尔量，不取 `editing` 对象：`editing` 每敲
       * 一个字都是新对象，那样每输入一个字符就要摘挂一次 document 监听。
       */
      useEffect(() => {
        if (!editingActive) return undefined
        const onMouseDown = event => {
          const body = bodyRef.current
          if (body === null || body === undefined) return
          const target = event === null || event === undefined ? null : event.target
          if (target !== null && target !== undefined && typeof body.contains === 'function' && body.contains(target)) return
          stopEditing()
        }
        document.addEventListener('mousedown', onMouseDown)
        return () => document.removeEventListener('mousedown', onMouseDown)
      }, [editingActive, stopEditing])

      /**
       * 块内容变化：把这一块的新源码拼回整篇，并重新定位光标。
       *
       * 这里**不**直接退出编辑态。用户敲 `## ` 让这一段变成标题时，块会被重新
       * 切分，但那仍然是「同一处在编辑」，只是它现在渲染成标题了。把 `editing`
       * 的 index 换成新的、`offset` 按新块重算，用户接着往下打就行——这正是
       * Typora 的手感。
       *
       * 三种情况的处理：
       * - 新块还是同一块（kind 没变、边界没动）：原地不动，最常见。
       * - 块变短/变长但仍是同一块：`offset` 夹进新长度。
       * - 敲 `## ` 让段落变成标题、或删掉 `-` 让列表变回段落：`kind` 变了，
       *   块数也可能变了。这时按「新光标位置落在哪一块」重新找，找不到就退出。
       */
      const commitBlock = useCallback((index, nextSource, nextOffset) => {
        const block = blocks[index]
        if (block === undefined) return
        const next = draft.slice(0, block.charStart) + nextSource + draft.slice(block.charEnd)
        setDraft(next)
        remember(selected, doc, next)
        setNotice(null)
        const caret = block.charStart + nextOffset
        const nextBlocks = docBlocks(next)
        const hit = blockAtOffset(nextBlocks, caret)
        if (hit < 0) {
          setEditing(null)
          return
        }
        const target = nextBlocks[hit]
        setEditing({ index: hit, offset: Math.max(0, Math.min(caret - target.charStart, target.charEnd - target.charStart)) })
        setSelStart(Math.max(0, caret - target.charStart))
        setSelEnd(Math.max(0, caret - target.charStart))
      }, [blocks, draft, doc, remember, selected])

      /**
       * 在块之间按回车：把这一块从光标处切开，后半段成为新的一块。
       *
       * 这是「在段落中间按回车」最自然的语义——不需要用户先手动插一个空行。
       * 切开后光标落到新块的开头，继续打字就是新段落。
       */
      const splitBlock = useCallback((index, offset) => {
        const block = blocks[index]
        if (block === undefined) return
        const text = draft.slice(block.charStart, block.charEnd)
        const at = Math.max(0, Math.min(offset, text.length))
        const head = text.slice(0, at)
        const tail = text.slice(at)
        const next = draft.slice(0, block.charStart) + head + '\n\n' + tail + draft.slice(block.charEnd)
        setDraft(next)
        remember(selected, doc, next)
        setNotice(null)
        // 光标放到新块的开头：`head` + 两个换行之后。
        const caret = block.charStart + head.length + 2
        const nextBlocks = docBlocks(next)
        const hit = blockAtOffset(nextBlocks, caret)
        if (hit < 0) {
          setEditing(null)
          return
        }
        const target = nextBlocks[hit]
        setEditing({ index: hit, offset: Math.max(0, caret - target.charStart) })
        setSelStart(Math.max(0, caret - target.charStart))
        setSelEnd(Math.max(0, caret - target.charStart))
      }, [blocks, draft, doc, remember, selected])

      const save = useCallback(async () => {
        if (project === null || selected === null || doc === null || saving) return
        setSaving(true)
        setSaveError(null)
        setNotice(null)
        try {
          await api('/docs/file', {
            method: 'POST',
            body: { project, name: selected, content: draft },
          })
          const updated = Object.assign({}, doc, { content: draft, size: draft.length })
          setDoc(updated)
          const key = draftKey(project, selected)
          if (key !== null) DRAFT_CACHE.delete(key)
          setNotice('已保存')
          loadList()
        } catch (error) {
          setSaveError(error)
        } finally {
          setSaving(false)
        }
      }, [project, selected, doc, draft, saving, loadList])

      /**
       * 落定新建：有名字就建，没名字就当作取消。
       *
       * 三条入口都走这里——失焦、回车、点列表别处——所以「有名字才算建」这条
       * 规则只写一遍。
       *
       * `namingBusy` 是必需的：失焦和回车常常一起发生（用户按回车后习惯性
       * 点别处），没有这道闸就会连发两次 `POST /docs/create`，第二次撞重名
       * 报错，用户看到一条莫名其妙的失败。
       */
      /**
       * 把输入框里的名字归一化成真实文件名。
       *
       * 后缀 `.md` 是固定的：输入框里只放名字部分，右边常驻一个 `.md` 标签，
       * 用户永远不用自己打后缀，也永远删不掉它。但粘贴进来的东西可能是完整的
       * `战斗设计.md`，所以这里先剥掉尾部后缀再拼一次——否则会得到
       * `战斗设计.md.md`，服务端倒是会接受，但名字丑且和列表里的其他文件对不上。
       */
      const fileNameOf = useCallback((raw) => {
        const base = raw.trim().replace(/\.md$/i, '').trim()
        return base === '' ? '' : base + '.md'
      }, [])

      /**
       * 落定新建：有名字就建，没名字就当作取消。
       *
       * 三条入口都走这里——失焦、回车、点列表别处——所以「有名字才算建」这条
       * 规则只写一遍。
       *
       * `namingBusyRef` 是必需的：失焦和回车常常一起发生（用户按回车后习惯性
       * 点别处），没有这道闸就会连发两次 `POST /docs/create`，第二次撞重名
       * 报错，用户看到一条莫名其妙的失败。
       */
      const commitNaming = useCallback(async () => {
        if (namingBusyRef.current) return
        const name = fileNameOf(newName)
        if (name === '') {
          // 空名字失焦 = 取消。文件根本没有创建过，所以不需要删任何东西。
          setNaming(false)
          setNewName('')
          return
        }
        if (project === null || creating) return
        namingBusyRef.current = true
        setCreating(true)
        setSaveError(null)
        setNotice(null)
        try {
          await api('/docs/create', { method: 'POST', body: { project, name } })
          setNewName('')
          setNaming(false)
          await loadList()
          await open(name)
        } catch (error) {
          // 失败时留着这一行和已填的名字：重打一遍名字是最没必要的重复劳动。
          setSaveError(error)
        } finally {
          setCreating(false)
          namingBusyRef.current = false
        }
      }, [project, creating, newName, fileNameOf, loadList, open])

      /** 收起新建那一行，清掉填了一半的名字。Esc 走这条。 */
      const cancelNaming = useCallback(() => {
        setNaming(false)
        setNewName('')
      }, [])

      /**
       * 给重命名/复制起一个新名字。
       *
       * 重命名：`名字 2.md`，重名就继续往上加（`名字 3.md`……），最多试到 99。
       * 复制：`名字 副本.md`，同样避重。
       *
       * 两种都只在**已存在的名字**里找，所以不会撞上列表里没有的文件——但列表
       * 可能比磁盘旧（每 5 秒才重拉一次），真正的重名由服务端的 `docs.exists`
       * 兜底，这里只负责给一个大概率能用的默认值。
       */
      const uniqueName = useCallback((base, suffixWord) => {
        const stem = base.replace(/\.md$/i, '')
        const taken = new Set(listing.entries.map(entry => entry.name.toLowerCase()))
        for (let sequence = 1; sequence < 100; sequence += 1) {
          const candidate = sequence === 1
            ? `${stem}${suffixWord}.md`
            : `${stem}${suffixWord} ${sequence}.md`
          if (!taken.has(candidate.toLowerCase())) return candidate
        }
        return `${stem}${suffixWord} 99.md`
      }, [listing])

      /**
       * 右键点中一行：开始重命名。
       *
       * 复用「新建那一行」的那套输入框（`namingRow`），只是初值填成旧名字、
       * 失焦时走的是 rename 而不是 create。这样两种改名是同一个手感，也不用
       * 再写一套就地编辑。
       *
       * 名字输入框里只放名字部分（`.md` 常驻右边），所以这里要把后缀剥掉。
       */
      const startRename = useCallback((name) => {
        setMenu(null)
        setConfirmDelete(false)
        setRenameFrom(name)
        setNewName(name.replace(/\.md$/i, ''))
        setNaming(true)
        setSaveError(null)
      }, [])

      /**
       * 重命名提交。名字没变就直接收起，不发请求。
       *
       * 换名字后要把「当前打开的是哪一份」跟着改：用户重命名的是正在看的文档，
       * 重命名完还停在旧名字上的话，下一页轮询就会报 `docs.not-found`。
       */
      const commitRename = useCallback(async () => {
        if (namingBusyRef.current) return
        const from = renameFrom
        const to = fileNameOf(newName)
        if (from === null) return
        if (to === '' || to === from) {
          setNaming(false)
          setNewName('')
          setRenameFrom(null)
          return
        }
        if (project === null || creating) return
        namingBusyRef.current = true
        setCreating(true)
        setSaveError(null)
        setNotice(null)
        try {
          await api('/docs/rename', { method: 'POST', body: { project, from, to } })
          setNaming(false)
          setNewName('')
          setRenameFrom(null)
          // 草稿缓存跟着搬家，否则改名后未保存的改动会凭空消失。
          const oldKey = draftKey(project, from)
          const oldDraft = oldKey === null ? undefined : DRAFT_CACHE.get(oldKey)
          if (oldKey !== null) DRAFT_CACHE.delete(oldKey)
          if (oldDraft !== undefined) {
            const newKey = draftKey(project, to)
            if (newKey !== null) DRAFT_CACHE.set(newKey, oldDraft)
          }
          if (selected === from) setSelected(to)
          await loadList()
        } catch (error) {
          setSaveError(error)
        } finally {
          setCreating(false)
          namingBusyRef.current = false
        }
      }, [project, creating, renameFrom, newName, fileNameOf, selected, loadList])

      /**
       * 复制一份。默认名是 `名字 副本.md`，重名就往上加号。
       *
       * 复制完不自动打开副本：用户复制通常是想「保留现在这份、另起一份改」，
       * 自动跳过去会把他从正在编辑的地方拽走。列表里多出一行、点一下就进去。
       */
      const copyOne = useCallback(async (name) => {
        setMenu(null)
        if (project === null) return
        const to = uniqueName(name, ' 副本')
        setSaveError(null)
        setNotice(null)
        try {
          await api('/docs/copy', { method: 'POST', body: { project, from: name, to } })
          setNotice(`已复制为 ${to}`)
          await loadList()
        } catch (error) {
          setSaveError(error)
        }
      }, [project, uniqueName, loadList])

      /**
       * 粘贴：把剪贴板里记下的那份文档复制成一个新名字。
       *
       * 名字每次都比上一次多一号（`设计文档 副本.md` → `设计文档 副本 2.md`），
       * 因为剪贴板里存的是**名字**而不是内容——粘贴两次就该得到两份副本。
       */
      const pasteOne = useCallback(async () => {
        setMenu(null)
        if (project === null || clipboard === null) return
        const to = uniqueName(clipboard, ' 副本')
        setSaveError(null)
        setNotice(null)
        try {
          await api('/docs/copy', { method: 'POST', body: { project, from: clipboard, to } })
          setNotice(`已粘贴为 ${to}`)
          await loadList()
        } catch (error) {
          setSaveError(error)
        }
      }, [project, clipboard, uniqueName, loadList])

      /** 右键：记下坐标和被点中的名字（空白处为 null），并收起其他浮层。 */
      const openMenu = useCallback((event, name) => {
        event.preventDefault()
        event.stopPropagation()
        const x = typeof event.clientX === 'number' ? event.clientX : 0
        const y = typeof event.clientY === 'number' ? event.clientY : 0
        setMenu({ x, y, name })
        setConfirmDelete(false)
      }, [])

      /** 关菜单。点菜单外面、按 Esc、选完任意一项都走这条。 */
      const closeMenu = useCallback(() => setMenu(null), [])

      // 菜单开着的时候：点别处 / 按 Esc / 滚动，都收起。挂在 document 上是因为
      // 点击可能落在菜单和列表之外（比如正文区），列表自身的 onClick 收不到。
      useEffect(() => {
        if (menu === null) return undefined
        const onDown = () => setMenu(null)
        const onKey = event => {
          if (event.key === 'Escape') setMenu(null)
        }
        document.addEventListener('mousedown', onDown)
        document.addEventListener('keydown', onKey)
        return () => {
          document.removeEventListener('mousedown', onDown)
          document.removeEventListener('keydown', onKey)
        }
      }, [menu])

      const remove = useCallback(async () => {
        if (project === null || selected === null) return
        try {
          await api('/docs/delete', { method: 'POST', body: { project, name: selected } })
          const key = draftKey(project, selected)
          if (key !== null) DRAFT_CACHE.delete(key)
          setSelected(null)
          setDoc(null)
          setDraft('')
          setConfirmDelete(false)
          setNotice(null)
          await loadList()
        } catch (error) {
          setSaveError(error)
          setConfirmDelete(false)
        }
      }, [project, selected, loadList])

      // Ctrl+S / Cmd+S 保存。挂在 document 上而不是 textarea 上：焦点在编辑框
      // 之外时用户也会按这个组合，而浏览器的「保存网页」对话框一旦弹出来就很烦。
      useEffect(() => {
        if (selected === null || doc === null) return undefined
        const onKeyDown = event => {
          if ((event.ctrlKey || event.metaKey) && (event.key === 's' || event.key === 'S')) {
            event.preventDefault()
            save()
          }
        }
        document.addEventListener('keydown', onKeyDown)
        return () => document.removeEventListener('keydown', onKeyDown)
      }, [selected, doc, save])

      // 离开页面前提醒：只提醒真正改过的那一份。
      useEffect(() => {
        if (typeof window === 'undefined') return undefined
        const onBeforeUnload = event => {
          if (!dirty) return undefined
          event.preventDefault()
          event.returnValue = ''
          return ''
        }
        window.addEventListener('beforeunload', onBeforeUnload)
        return () => window.removeEventListener('beforeunload', onBeforeUnload)
      }, [dirty])

      // 目录还不存在时自己去建，不再让用户点一下。
      //
      // 之前这里是「创建文档目录」按钮，理由是「已有项目里这个目录属于用户，悄悄创建
      // 会让他看到一个没打算有的文件夹」。但整个文档页就是为了这个目录存在的：用户
      // 打开这一页，本身就是想写设计文档。真正需要防的是**替他决定文件名**，所以这里
      // 只建空目录，一份文档都不写，列表随即变成「（还没有文档）」。
      //
      // `ensured` 记的是「这个项目已经试过」而不是「成功了」：建目录失败时（只读盘、
      // 权限不足）不能每个渲染都重试一遍，那会变成一串失败请求。
      //
      // 这个 hook 必须排在下面三个提前 return **之前**：React 按调用顺序对号入座，
      // 放在 return 后面会让「没选项目」和「选了项目」两种渲染的 hook 数量不一样，
      // 直接炸 React #310。
      const ensured = React.useRef(null)
      useEffect(() => {
        if (project === null || listing === null) return undefined
        if (listing.exists === true) return undefined
        if (ensured.current === project) return undefined
        ensured.current = project
        let alive = true
        api('/docs/ensure', { method: 'POST', body: { project } })
          .then(data => { if (alive) { setListing(data); setListError(null) } })
          .catch(error => { if (alive) setSaveError(error) })
        return () => { alive = false }
      }, [project, listing])

      if (project === null) {
        return h('div', { className: 'cw-docs-empty' },
          h('div', { className: 'cw-empty' }, '还没有选择项目。先在「游戏」页选一个 Cocos 项目。'))
      }

      if (listError !== null) {
        return h('div', { className: 'cw-docs-empty' }, h(ErrorBar, { error: listError }))
      }

      if (listing === null) {
        return h('div', { className: 'cw-docs-empty' }, h('div', { className: 'cw-empty' }, '加载中…'))
      }

      // 自动创建失败时的兜底：说明发生了什么，并留一个重试按钮。
      if (listing.exists !== true) {
        return h('div', { className: 'cw-docs-empty' },
          h('div', null,
            h('div', { className: 'cw-empty', style: { marginBottom: '10px' } },
              seeding ? '正在创建 game-design/ 目录…' : '没能创建 game-design/ 目录。'),
            h('button', {
              className: 'cw-btn cw-btn-sm',
              type: 'button',
              disabled: seeding,
              onClick: () => {
                ensured.current = null
                setSeeding(true)
                setSaveError(null)
                api('/docs/ensure', { method: 'POST', body: { project } })
                  .then(data => { setListing(data); setListError(null) })
                  .catch(error => setSaveError(error))
                  .then(() => setSeeding(false))
              },
            }, seeding ? '创建中…' : '重试'),
            saveError !== null ? h(ErrorBar, { error: saveError }) : null,
          ))
      }

      // 新建 / 重命名共用的那一行输入框。
      //
      // 形状刻意做成和普通列表项一样（`cw-docs-item` 那套内边距/圆角），只是把
      // 文件名换成一个铺满的输入框——用户看到的是「列表里多了一行，正在等你
      // 起名字」，而不是「弹出了一个要填的表单」。
      //
      // 后缀 `.md` 常驻在输入框右边，只读：用户只填名字，后缀永远在、删不掉。
      // 这样既不用记住「要带后缀」，也不会得到 `设计.md.md`。
      //
      // 失焦即定去留：新建时「有名字就建，空名字就消失」，重命名时「名字变了就
      // 改，没变就收起」。回车走同一条路（`namingBusyRef` 闸保证连发只提交一次），
      // Esc 直接取消。
      const submitName = renameFrom === null ? commitNaming : commitRename
      const namingRow = h('div', { key: '__naming__', className: 'cw-docs-item cw-docs-item-naming' },
        h('input', {
          className: 'cw-docs-nameinput',
          type: 'text',
          placeholder: '文档名',
          value: newName,
          autoFocus: true,
          'aria-label': renameFrom === null ? '新文档名' : '重命名文档',
          'data-docs-new-input': 'open',
          onChange: event => setNewName(event.target.value),
          onBlur: () => { submitName() },
          onKeyDown: event => {
            if (event.key === 'Enter') {
              event.preventDefault()
              submitName()
            } else if (event.key === 'Escape') {
              event.preventDefault()
              // 先收掉这一行再让输入框失焦，否则 blur 会接着触发一次提交。
              cancelNaming()
              setRenameFrom(null)
            }
          },
        }),
        // 后缀不是输入框的一部分：它是这一行的固定结尾，和旁边的文件名同一套
        // 字号颜色。做成输入框里预先填好的文字的话，用户得先删掉它才能改名，
        // 光标位置也容易落在后缀前面。
        h('span', { className: 'cw-docs-suffix', 'aria-hidden': 'true' }, '.md'),
        )

      // 列表行。右键弹菜单，菜单内容由 `openMenu` 记下的名字决定。
      //
      // 正在重命名的那一行**就地**换成输入框（不是跳到列表顶上）：改名字的时候
      // 眼睛盯着的是原来那一行，把它挪走会让人以为自己点错了文件。
      //
      // `索引.md` 排在最前并带一个「自动」角标：它是其余文档的投影，也是这个目录
      // 的入口——先看到「有哪些文档、各自讲了什么小节」，再决定点开哪一份。
      // 角标和 title 说明它不是用户写的，免得被当成主文档去编辑（点它只会提示）。
      const sorted = listing.entries.slice().sort((a, b) => {
        const ai = a.name === DESIGN_INDEX_NAME ? 0 : 1
        const bi = b.name === DESIGN_INDEX_NAME ? 0 : 1
        if (ai !== bi) return ai - bi
        return 0
      })
      const items = sorted.map(entry => {
        if (naming && renameFrom === entry.name) {
          return h('div', { key: entry.name, className: 'cw-docs-item-slot' }, namingRow)
        }
        const generated = entry.name === DESIGN_INDEX_NAME
        return h('button', {
          key: entry.name,
          type: 'button',
          className: selected === entry.name ? 'cw-docs-item cw-docs-item-on' : 'cw-docs-item',
          title: generated
            ? '索引.md —— 由其余文档自动生成，每次保存都会重写'
            : entry.name,
          'data-docs-generated': generated ? 'index' : undefined,
          onClick: () => open(entry.name),
          onContextMenu: event => openMenu(event, entry.name),
        },
        h('span', { className: 'cw-docs-name' }, entry.name),
        generated ? h('span', { className: 'cw-docs-auto', title: '自动生成' }, '自动') : null,
        selected === entry.name && dirty ? h('span', { className: 'cw-docs-dot', title: '未保存' }) : null,
        )
      })

      const left = h('div', { className: 'cw-docs-list' },
        h('div', { className: 'cw-docs-list-head' },
          h('span', { className: 'cw-hint' }, 'game-design/'),
          h('span', { className: 'cw-spacer' }),
          // 只留「新建」。列表每 5 秒自己重拉（DOCS_POLL_MS），不需要手动刷新；
          // 多一个按钮反而让人以为列表不会自己更新。
          h('button', {
            className: 'cw-btn cw-btn-sm',
            type: 'button',
            title: '新建一份文档',
            'data-docs-new': 'open',
            disabled: creating,
            onClick: () => {
              setNaming(true)
              setNewName('')
              setSaveError(null)
            },
          }, '新建'),
        ),
        // 空白处右键 = 只有「粘贴」。挂在列表容器上而不是整个左栏：标题栏
        // （`game-design/` 和「新建」）上右键弹粘贴菜单没有意义。
        h('div', {
          className: 'cw-docs-items',
          onContextMenu: event => openMenu(event, null),
        },
          // 新建那一行只在**新建**时出现在列表顶上；重命名是就地换行（见 items）。
          naming && renameFrom === null ? namingRow : null,
          items.length === 0
            ? h('div', { className: 'cw-empty', style: { padding: '10px 6px' } }, '（还没有文档）')
            : items,
        ),
      )

      // 右键菜单。`position: fixed` + 视口坐标：用相对列表的坐标会被列表的
      // `overflow: auto` 裁掉一半，而菜单是要盖在正文上的。
      //
      // 两种内容：点中一行是文件操作，点空白处是「新建」「粘贴」。
      // 粘贴项在剪贴板为空时禁用——点了没反应比灰着更让人困惑。
      // 「新建」也放进来：新建是列表级动作，跟空白处右键的心智一致。
      //
      // `onMouseDown` 里 `stopPropagation`：外面那个「点别处就关」的监听挂在
      // document 上，不拦的话菜单会在自己的点击到达之前先被关掉。
      const menuNode = menu === null ? null : h('div', {
        className: 'cw-menu',
        style: { left: menu.x + 'px', top: menu.y + 'px' },
        onMouseDown: event => event.stopPropagation(),
        onContextMenu: event => event.preventDefault(),
      },
      menu.name === null
        ? [
          h('button', {
            key: 'create',
            className: 'cw-menu-item',
            type: 'button',
            onClick: () => {
              setMenu(null)
              setRenameFrom(null)
              setNaming(true)
              setNewName('')
              setSaveError(null)
            },
          }, '新建'),
          h('button', {
            key: 'paste',
            className: 'cw-menu-item',
            type: 'button',
            disabled: clipboard === null,
            title: clipboard === null ? '还没有复制任何文档' : `粘贴「${clipboard}」的副本`,
            onClick: () => pasteOne(),
          }, '粘贴'),
        ]
        : [
          // 「引用到对话」排在最前面：它是这一行唯一一个**不修改**文件的动作，
          // 也是右键菜单里最常用的那个（其余三个都是破坏性或低频操作）。
          h('button', {
            key: 'quote',
            className: 'cw-menu-item',
            type: 'button',
            title: '把这份文档作为引用放进对话输入框',
            'data-docs-quote': menu.name,
            onClick: () => quoteDoc(menu.name),
          }, '引用到对话'),
          h('button', {
            key: 'rename',
            className: 'cw-menu-item',
            type: 'button',
            onClick: () => startRename(menu.name),
          }, '重命名'),
          h('button', {
            key: 'copy',
            className: 'cw-menu-item',
            type: 'button',
            onClick: () => { setClipboard(menu.name); setMenu(null); setNotice(`已复制 ${menu.name}`) },
          }, '复制'),
          h('button', {
            key: 'delete',
            className: 'cw-menu-item cw-menu-item-danger',
            type: 'button',
            onClick: () => {
              // 删除走已有的确认条，不在这里直接删：右键菜单点歪一格就把文档
              // 删掉的风险太高，而确认条本来就在工具栏下面。
              setMenu(null)
              open(menu.name)
              setConfirmDelete(true)
            },
          }, '删除'),
        ],
      )

      // 选中的原文与所在小节。两个按钮都吃这一份，所以在渲染前算一次。
      //
      // 块内编辑时用 textarea 的 selectionStart/End；渲染态没有 textarea，改用
      // 浏览器真实选区（`previewSel` 由 `onMouseUp` 从 DOM Selection 读出来）。
      // 两种都给 `selText` 和 `selCaret`——后者是「选区末尾在原文里的偏移」，
      // 只有块内编辑算得出来（渲染态对不上原文下标），所以渲染态下
      // `selCaret` 为 null，`nearestHeading` 退到全文第一处匹配。
      const selText = editing !== null
        ? (selEnd > selStart ? draft.slice(selStart, selEnd) : '')
        : previewSel.text
      const selCaret = editing !== null ? selStart : null
      const hasSelection = selText.trim() !== ''
      const selectedText = hasSelection ? selText : ''
      const selHeading = hasSelection ? nearestHeading(draft, selCaret) : ''
      // 胶囊在有选区、且确实有输入框可交的时候出现。两种形态都算——渲染态是用户
      // 读文档的地方，恰恰是最想「把这段引用给 agent」的时候。
      const showPill = hasSelection && prompt !== null
      // 坐标来源按形态分：块内编辑是 `measurePill` 的行号估算，渲染态是
      // `readPreviewSelection` 用 Range 量到的真实矩形。两边都是相对正文容器的。
      const pillPos = editing !== null ? pillAt : previewSel.at

      /**
       * 把选区交出去：先试引用，不行就退到剪贴板。
       *
       * `insertQuote` 只在输入框处于 plain 相位、且没有别的引用块时接受，被拒是常态
       * 而不是故障。这里刻意**不**降级到 `setDraft`：那会把用户已经写了一半的消息
       * 整段替换掉，而 `PromptButton` 宁可复制到剪贴板也不覆盖。第二级只有复制。
       *
       * 也不用 `prompt.useInput`：那是 `useSyncExternalStore`，只能在组件顶层调用，
       * 放进事件处理器就违反了 hook 规则。
       */
      /**
       * 把一段引用交出去：先试引用，不行就退到剪贴板。
       *
       * `insertQuote` 只在输入框处于 plain 相位、且没有别的引用块时接受，被拒是常态
       * 而不是故障。这里刻意**不**降级到 `setDraft`：那会把用户已经写了一半的消息
       * 整段替换掉，而 `PromptButton` 宁可复制到剪贴板也不覆盖。第二级只有复制。
       *
       * 也不用 `prompt.useInput`：那是 `useSyncExternalStore`，只能在组件顶层调用，
       * 放进事件处理器就违反了 hook 规则。
       *
       * @param text - 要放进输入框的提示词正文。
       * @param meta - 引用块在输入框里显示成什么：`{ label, title, detail, body }`。
       */
      const quoteInto = async (text, meta) => {
        const actions = prompt === null ? null : prompt.inputActions
        if (actions !== null && actions !== undefined && typeof actions.insertQuote === 'function') {
          try {
            const inserted = actions.insertQuote(text, meta)
            if (inserted === true) {
              setNotice('已放进输入框')
              return
            }
          } catch (error) {
            /* 落到剪贴板 */
          }
        }
        const copied = await copyText(text)
        setNotice(copied
          ? '输入框里有别的内容，引用已复制到剪贴板，请粘贴进输入框'
          : '没能写进输入框，请手动复制下面的文字')
      }

      /** 选中一段文字时的引用：元信息全部来自当前选区。 */
      const handOff = async text => {
        await quoteInto(text, {
          label: selected,
          title: selected,
          detail: selHeading === '' ? '' : selHeading,
          body: selectedText,
        })
      }

      /**
       * 右键菜单里的「引用到对话」：把整份文档交给 agent。
       *
       * 为什么需要它：胶囊只能引用**选中的一段**，而用户经常想说的是「这份文档你
       * 整体看一下」。以前他得自己打开文档、全选、再点胶囊，或者干脆在对话里手打
       * 「去看 game-design/战斗设计.md」——后者让 agent 多花一次读文件的时间，也
       * 让用户不确定它读的到底是哪一份。
       *
       * 正文按需现读：列表里那一行只有文件名和大小，没有内容。已经打开的那一份
       * 直接用草稿（包含未保存的改动，这才是用户眼前看到的东西）；没打开的才去
       * 请求。请求失败就退回「只给路径」——让 agent 自己去读，总比什么都不发生强。
       */
      const quoteDoc = async name => {
        setMenu(null)
        if (project === null) return
        const isOpen = selected === name && doc !== null
        let body = isOpen ? draft : ''
        let where = isOpen ? docLocation(doc, name) : 'game-design/' + name
        if (!isOpen) {
          try {
            const data = await api('/docs/file?project=' + encodeURIComponent(project) + '&name=' + encodeURIComponent(name))
            body = typeof data.content === 'string' ? data.content : ''
            where = docLocation(data, name)
          } catch (error) {
            setNotice('读不到这份文档，只把路径放进输入框')
          }
        }
        const text = buildDocQuotePrompt({ where, docName: name, heading: '', body })
        await quoteInto(text, {
          label: name,
          title: name,
          detail: '整份文档',
          body: body.trim() === '' ? '（空文档）' : body,
        })
      }

      /**
       * 用完就把选区清掉。
       *
       * 不清的话胶囊会赖在原处：点击本身不会触发 `onSelect`/`onMouseUp`，
       * 两种形态的选区状态都还留着，用户会以为「点了没反应」。宿主那个
       * `@deepseek-ai/dsh-message-quotes` 也是点完就 `clearSelection()`。
       *
       * 渲染态还要额外清浏览器选区——否则高亮还在，看着像没点过。
       */
      const clearSelection = () => {
        setSelStart(0)
        setSelEnd(0)
        setPillAt(null)
        setPreviewSel({ text: '', at: null })
        try {
          const selection = typeof window === 'undefined' ? null : window.getSelection()
          if (selection !== null && selection !== undefined && typeof selection.removeAllRanges === 'function') {
            selection.removeAllRanges()
          }
        } catch (error) {
          /* 清不掉就算了，胶囊已经收起来了 */
        }
      }

      let right
      if (selected === null) {
        // 空状态：一份文档都没有，或者一份都没打开。给一条正路——让 agent 按 skill 的
        // 访谈流程写一份，而不是让人对着空白页自己想。目录里已经有文档时这句改成
        // 「选一份」，免得用户以为必须先让 agent 写。
        right = h('div', { className: 'cw-docs-empty' },
          h('div', { style: { maxWidth: '320px' } },
            h('div', { className: 'cw-empty', style: { marginBottom: '10px' } },
              listing.entries.length === 0
                ? 'game-design/ 还是空的。'
                : '选左边的一份文档看内容，或者新建一份。'),
            prompt === null
              ? null
              : h(PromptButton, Object.assign({}, prompt, {
                compact: true,
                label: '让 agent 帮我写设计文档',
                title: '生成一段提示词放进输入框，不自动发送',
                marker: { 'data-design-doc-prompt': 'new' },
                note: listing.entries.length === 0
                  ? '会让 agent 先问清玩法，再按访谈结果写进一份新文档。'
                  : null,
                code: 'design-doc',
                appliedMessage: '提示词已放进输入框，可以编辑后发送。',
                build: () => buildDesignDocPrompt({
                  where: docLocation(null, '设计文档.md'),
                  docName: '设计文档.md',
                  hasContent: false,
                }),
              })),
          ))
      } else if (docError !== null) {
        right = h('div', { className: 'cw-docs-empty' }, h(ErrorBar, { error: docError }))
      } else if (doc === null) {
        right = h('div', { className: 'cw-docs-empty' }, h('div', { className: 'cw-empty' }, '加载中…'))
      } else {
        right = h('div', { className: 'cw-docs-main' },
          h('div', { className: 'cw-docs-toolbar' },
            h('span', { className: 'cw-docs-title', title: selected }, selected),
            dirty ? h('span', { className: 'cw-docs-dot', title: '未保存' }) : null,
            notice !== null ? h('span', { className: 'cw-hint' }, notice) : null,
            h('span', { className: 'cw-spacer' }),
            h('button', {
              className: 'cw-btn cw-btn-sm' + (dirty ? ' cw-btn-run' : ''),
              type: 'button',
              disabled: !dirty || saving,
              title: '保存（Ctrl+S）',
              onClick: () => save(),
            }, saving ? '保存中…' : '保存'),
            h('button', {
              className: 'cw-btn cw-btn-sm',
              type: 'button',
              title: '删除这份文档',
              onClick: () => setConfirmDelete(true),
            }, '删除'),
          ),
          saveError !== null ? h('div', { style: { padding: '0 8px' } }, h(ErrorBar, { error: saveError })) : null,
          confirmDelete
            ? h('div', { className: 'cw-row', style: { padding: '6px 8px', gap: '6px' } },
              h('span', { className: 'cw-hint' }, '确定删除 ' + selected + '？原内容会留在 game-design/.backup/。'),
              h('span', { className: 'cw-spacer' }),
              h('button', { className: 'cw-btn cw-btn-sm', type: 'button', onClick: () => setConfirmDelete(false) }, '取消'),
              h('button', { className: 'cw-btn cw-btn-sm cw-btn-run', type: 'button', onClick: () => remove() }, '确定删除'),
            )
            : null,
          // 正文区：整篇是一个「块级混合编辑器」——默认全部渲染，点哪一块就在
          // 哪一块里改源码，光标移开就渲染回去。没有编辑/预览两种模式。
          //
          // 为什么按块切、而不是整篇一个 contenteditable：整篇可编辑的话，浏览器
          // 会往 DOM 里塞它自己的标签（`<b>`、`<font>`、`<div>`），Markdown 源码
          // 一旦被浏览器改写就再也拼不回来。按块切之后，编辑中的块永远是一个纯
          // textarea，源码就是字符串，完全不经过浏览器的富文本管线。
          h('div', { className: 'cw-docs-body', ref: bodyRef },
            h('div', {
              className: 'cw-docs-flow cw-md',
              ref: flowRef,
              // 渲染态下的选区读法与原来的预览一致：渲染出来的是真 DOM，没有
              // textarea 的 selectionStart 可读，只能现读 window.getSelection()。
              //
              // 用 mouseup 而不是 selectionchange：后者在拖动过程中每动一下就触发，
              // 胶囊会跟着抖。mouseup 是「手松开」那一刻，正是该出现的时候。
              // keyup 补键盘选择（Shift+方向键）。
              onMouseUp: () => {
                if (editing !== null) return
                setPreviewSel(readPreviewSelection(flowRef.current, bodyRef.current))
              },
              onKeyUp: () => {
                if (editing !== null) return
                setPreviewSel(readPreviewSelection(flowRef.current, bodyRef.current))
              },
              // 面板内的文档互链：`文件.md#小节`、`文件.md`、`#小节`。
              //
              // 这三种都不该交给浏览器——`target="_blank"` 会去开一个 404 页，
              // `#小节` 会去改宿主的 URL hash。所以在这里拦下来，换成「切到那份
              // 文档、滚到那一节」。索引页的链接全靠这一条才点得动。
              //
              // 外链（http/https）不受影响：`isSafeMarkdownUrl` 只放行三种 scheme，
              // 而这里只处理没有 scheme 的相对地址，剩下的照旧走浏览器。
              onClickCapture: event => {
                if (editing !== null) return
                const target = event.target
                const anchor = target !== null && target !== undefined && typeof target.closest === 'function'
                  ? target.closest('a')
                  : null
                if (anchor === null || anchor === undefined) return
                const href = anchor.getAttribute('href')
                if (href === null || href === undefined || href === '') return
                if (/^[a-z][a-z0-9+.-]*:/i.test(href)) return
                event.preventDefault()
                event.stopPropagation()
                jumpToDocLink(href)
              },
            },
              // 空文档：整篇没有内容时给一个可点的落点。`docBlocks('')` 会返回
              // 一个空行块，但那个块只有一行高、还不可见，不如给一块明显的区域。
              draft.trim() === '' && editing === null
                ? h('div', {
                  className: 'cw-docs-placeholder',
                  onClick: () => startEditing(0, 0),
                }, '（空文档，点这里开始写）')
                : null,
              blocks.map((block, index) => {
                // 块级渲染也要共享标题去重计数：文档页是逐块渲染的，不共享的话
                // 两个「核心循环」会拿到同一个 id，索引里的 `#核心循环-2` 就点不到。
                // 放在 map 外面算一次，见下方 `slugCtx`。
                // 正在编辑的块：渲染成一个 textarea，样式尽量贴近渲染结果。
                // 其余块正常渲染，点了就切进来。
                if (editing !== null && editing.index === index) {
                  const source = draft.slice(block.charStart, block.charEnd)
                  // 按这一块**此刻**的 kind 套排版：敲下 `## ` 后重新切块得到的
                  // kind 立刻是 heading，于是这一块当场变成标题的字号字重。
                  const kindClass = block.kind === 'heading'
                    ? ' cw-docs-blockeditor-h' + (/^\s{0,3}(#{1,4})/.exec(source) || ['', '#'])[1].length
                    : block.kind === 'quote' ? ' cw-docs-blockeditor-quote'
                      : block.kind === 'code' ? ' cw-docs-blockeditor-code'
                        : block.kind === 'list' ? ' cw-docs-blockeditor-list'
                          : ''
                  return h('div', { key: 'blk-' + index, className: 'cw-docs-slot cw-docs-slot-editing' },
                    h('textarea', {
                      className: 'cw-docs-blockeditor' + kindClass,
                      ref: editorRef,
                      value: source,
                      spellCheck: false,
                      'aria-label': '正在编辑这一段',
                      // 进编辑态就把光标放到位。`useEffect` 而不是 autoFocus：
                      // autoFocus 只在挂载时生效，而同一块反复进出编辑态时
                      // textarea 是复用的，autoFocus 不会再触发。
                      onChange: event => {
                        const target = event.currentTarget
                        commitBlock(index, target.value, target.selectionStart)
                      },
                      // 选区变化就记下来：`select` 覆盖键盘选择、鼠标拖选和
                      // shift+方向键，但不覆盖「光标只是移动」的情况——那时选区
                      // 塌缩，正好该把胶囊收起来。
                      //
                      // 刻意不在 blur 时清空：点胶囊会先让 textarea 失焦，清空
                      // 就等于「一按按钮选区就没了」。
                      // 取 `currentTarget` 而不是 `target`：React 的 select 事件
                      // 会冒泡，`target` 有可能是 document。
                      onSelect: event => {
                        const target = event.currentTarget
                        setSelStart(target.selectionStart)
                        setSelEnd(target.selectionEnd)
                        setPillAt(measurePill(target, target.value, target.selectionEnd, bodyRef.current))
                      },
                      onScroll: event => {
                        const target = event.currentTarget
                        if (selEnd > selStart) {
                          setPillAt(measurePill(target, target.value, target.selectionEnd, bodyRef.current))
                        }
                      },
                      // 回车在块中间就切开这一块；在块尾就新建一个空块。
                      // `Shift+Enter` 插软换行（同一块内换行）。
                      //
                      // 用 `onKeyDown` 而不是 `onChange` 里检测换行：后者拿不到
                      // 「用户是想分块还是想换行」，而 Enter 与 Shift+Enter 的
                      // 区别只有按键事件知道。
                      onKeyDown: event => {
                        if (event.key === 'Escape') {
                          event.preventDefault()
                          stopEditing()
                          return
                        }
                        if (event.key !== 'Enter' || event.shiftKey) return
                        event.preventDefault()
                        splitBlock(index, event.currentTarget.selectionStart)
                      },
                    }),
                  )
                }
                const node = renderBlock(block, slugCtx)
                if (node === null) {
                  // 空行块：渲染成一个细的可点条。不给高度的话它既看不见也点不到，
                  // 用户就没法在段落之间插入新内容。
                  return h('div', {
                    key: 'blk-' + index,
                    className: 'cw-docs-slot cw-docs-slot-blank',
                    onClick: () => startEditing(index, 0),
                  })
                }
                return h('div', {
                  key: 'blk-' + index,
                  className: 'cw-docs-slot',
                  onClick: event => {
                    // 点块内任何位置都进编辑态。`offset` 用 0（块首）还是块尾，
                    // 取决于点的是不是这一块的「空白区域」——但算字符偏移需要
                    // 把点击位置映射到源码，浏览器只给了渲染后的坐标，做不准。
                    // 退到块尾：读文档时点一段，最常见的意图是「在这段后面接着写」。
                    if (typeof window !== 'undefined' && window.getSelection) {
                      const selection = window.getSelection()
                      // 用户正在拖选文字时不抢焦点：那是想引用这一段，不是想改它。
                      if (selection !== null && selection !== undefined
                        && String(selection.toString()).trim() !== '') return
                    }
                    event.preventDefault()
                    startEditing(index, draft.slice(block.charStart, block.charEnd).length)
                  },
                }, node)
              })),
            // 胶囊挂在选中文字的下方，两种形态都出现。
            // 没有输入框可交（prompt 为 null）时不出现——不是禁用：禁用的胶囊
            // 会让人以为「还没准备好」，而它永远不会准备好。
            showPill
              ? h('div', {
                className: 'cw-quote-anchor' + (pillPos === null ? ' cw-quote-anchor-fallback' : ''),
                style: pillPos === null ? undefined : { top: pillPos.top + 'px', left: pillPos.left + 'px' },
              },
              h('button', {
                className: 'cw-quote-pill',
                type: 'button',
                title: '把选中的这段作为引用放进输入框',
                'data-quote-doc': selected,
                onPointerDown: event => { event.preventDefault() },
                onClick: () => {
                  handOff(quoteBlock(selectedText))
                  clearSelection()
                },
              }, '引用文本'),
              h('button', {
                className: 'cw-quote-pill',
                type: 'button',
                title: '引用这段，并让 agent 只补充这一节',
                'data-quote-doc-supplement': selected,
                onPointerDown: event => { event.preventDefault() },
                onClick: () => {
                  handOff(buildDocSupplementPrompt({
                    where: docLocation(doc, selected),
                    heading: selHeading,
                    excerpt: selectedText,
                  }))
                  clearSelection()
                },
              }, '让 agent 补充'),
              )
              : null,
          ),
        )
      }

      // 菜单挂在最外层而不是列表里：列表有 `overflow: auto`，`position: fixed`
      // 的子元素在滚动容器里定位仍然是相对视口，但会被裁掉——放到外面最稳。
      return h('div', { className: 'cw-docs' }, left, right, menuNode)
    }

    // -----------------------------------------------------------------------
    // The plugin face.
    // -----------------------------------------------------------------------

    /** Services this browser half needs before `apply` runs. */
    const inject = ['slots', 'locale', 'sidebarRight', 'sidebarRightTabs', 'uiWorkspace', 'theme']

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

      // 主题跟随：面板自己靠宿主写在 body 上的 CSS 变量即时变，手机壳是另一个文档，只能把
      // colorScheme 和白名单 token 推过去；不重载壳，正在跑的游戏不受影响。
      try {
        ctx.effect(() => ctx.on('theme/change', pushDeviceTheme), 'dsh-cocos-workbench: theme sync')
      } catch (error) {
        console.warn('[dsh-cocos-workbench] theme sync failed:', error)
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
