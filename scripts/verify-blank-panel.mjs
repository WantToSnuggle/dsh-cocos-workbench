/**
 * Blank-panel regression verification (the "environment deleted" path).
 *
 * What this proves, and why each check exists:
 *
 * - **The deleted-environment payload renders instead of throwing.** Every
 *   other verify script feeds a healthy `/state`; with `engine.path` and
 *   `cli.path` both reported, `InstallPrompt` never mounts, so nothing in this
 *   repository ever exercised it. The shipped 0.0.2-dev.1 bug lived exactly in
 *   that unexercised branch: `useConversation()` was called with no selector,
 *   the real hook is `<S>(sel, eq?) => S`, and every render threw
 *   `TypeError: selector is not a function`. The host's SlotErrorBoundary
 *   swallows non-`SlotAssemblyError` into an empty `<div>`, so the user saw a
 *   titled tab with a blank body. Case A renders that payload against the real
 *   bundle and asserts it neither throws nor goes empty.
 * - **The stub hook is strict, and the standard props are injected.** A lenient
 *   stub would have kept the original bug green, and a stub that omits
 *   `useInput`/`useConversation` would never call the hook at all. The tab body
 *   therefore gets the real contract (`SnapshotSelectorHook`, selector
 *   mandatory) through `strictSelectorHook`, and case C proves the stub really
 *   is strict. Case G is the negative control: the pre-fix call shape
 *   (`readConversation()`) is re-rendered through the same pipeline and must go
 *   red. A regression test that cannot fail on the old code is not a
 *   regression test.
 * - **The empty state is actionable, not just non-blank.** The task requires
 *   "未检测到 Cocos 环境" + the install root + a one-click install guide. Case A
 *   asserts all three, because a page that renders "something went wrong" in
 *   place of the install button would still be a dead end.
 * - **A half-missing environment names the half.** Case E: with only
 *   `cocos-cli` absent the button must say so (`让 agent 补装 cocos-cli`), not
 *   the generic sentence — the label is the user's contract with the prompt.
 * - **The healthy path is unchanged.** Case B asserts the original sentence and
 *   the original legend still appear verbatim and that the install offer is
 *   absent, so fixing the broken path did not reflow the working one.
 * - **Our own error boundary contains a throwing child.** The host boundary is
 *   not enough: it renders nothing. Case D throws from a `/state` field getter
 *   and asserts the panel degrades to a visible message plus a retry button,
 *   with no exception escaping the tab body.
 * - **The install root is not always the preferred drive.** The resolver now
 *   walks the other drives when the preferred drive's root is missing, so
 *   `/state` can report a root on C: and set `enumerated`. Case H feeds all
 *   four reachable shapes (moved + absent, moved + found, unchanged + present,
 *   unchanged + absent) and asserts the prompt's install-root line each time:
 *   the reason is appended, never substituted, and the host that never
 *   enumerates reads exactly as before.
 * - **`lib/client.js` is the bundle that shipped.** Case F compares the two
 *   files byte-for-byte, because every assertion above reads `src/` while the
 *   desktop profile loads `lib/`.
 * - **The switch is the master switch.** The panel has four zones: switch,
 *   actions, content, status bar. Off: only the environment card and, while a
 *   half is missing, 「开启并让 agent 安装环境」 — which turns the switch on
 *   first, because the install prompt needs tools that sit behind it (case A
 *   and A′). On: the project card (B), the action bar and the tabs (J). Nothing
 *   project-related is drawn while off (A.3, A.6, J.12).
 * - **The run controls mean what they say.** Turning the switch off takes a
 *   running preview with it (I.17), 「重新运行」 really rebuilds (I.18), 「构建」
 *   builds without a preview (I.19) and 「取消」 aborts (I.20).
 *
 * The bundle cannot be imported: it calls `window.__ModuleLoader__.load` at
 * module scope and `require('react')` only resolves inside a booted page. This
 * script therefore supplies a small React stand-in (the bundle uses only
 * `createElement`, `useState`, `useEffect`, `useCallback`, `useRef` and `Component`) plus
 * a `fetch` that answers with the real `/state` envelope. Nothing here touches
 * the network, the filesystem outside the repo, or a GUI.
 *
 * Run after `npm run build` (the verify chain does this):
 *
 *     node scripts/verify-blank-panel.mjs
 *
 * @module dsh-cocos-workbench/scripts/verify-blank-panel
 */

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const pluginRoot = resolve(here, '..')
const SRC_CLIENT = resolve(pluginRoot, 'src', 'client.js')
const LIB_CLIENT = resolve(pluginRoot, 'lib', 'client.js')
const ROUTE_PREFIX = '/plugins/dsh-cocos-workbench'

const checks = []
const skips = []

function check(label, ok, detail) {
  checks.push({ label, ok: ok === true, detail: detail === undefined ? '' : String(detail) })
  const mark = ok === true ? 'ok  ' : 'FAIL'
  const tail = detail === undefined || detail === '' ? '' : ` — ${detail}`
  console.log(`  ${mark}  ${label}${tail}`)
}

// ---------------------------------------------------------------------------
// A React stand-in, small but faithful to the parts the bundle uses.
//
// Re-render driven: `setState` marks the runtime dirty and `settle()` re-runs
// the tree until it stops changing. Hook storage is keyed by render position,
// which is exactly how React keeps hook slots alive across renders.
// ---------------------------------------------------------------------------

let CURRENT_RUNTIME = null

function depsEqual(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b)) return false
  if (a.length !== b.length) return false
  for (let index = 0; index < a.length; index += 1) if (!Object.is(a[index], b[index])) return false
  return true
}

function currentFunctionInstance(apiName) {
  const runtime = CURRENT_RUNTIME
  if (runtime === null || runtime.current === null) {
    throw new Error(`${apiName} called outside a rendering component`)
  }
  return runtime.current
}

function useState(initial) {
  const instance = currentFunctionInstance('useState')
  const index = instance.hookIndex
  instance.hookIndex += 1
  let slot = instance.hooks[index]
  if (slot === undefined) {
    slot = { kind: 'state', value: typeof initial === 'function' ? initial() : initial }
    instance.hooks[index] = slot
  }
  const runtime = CURRENT_RUNTIME
  const setState = (next) => {
    const value = typeof next === 'function' ? next(slot.value) : next
    if (Object.is(value, slot.value)) return
    slot.value = value
    runtime.dirty = true
  }
  return [slot.value, setState]
}

function useEffect(run, deps) {
  const instance = currentFunctionInstance('useEffect')
  const index = instance.hookIndex
  instance.hookIndex += 1
  const previous = instance.hooks[index]
  if (previous !== undefined && depsEqual(previous.deps, deps)) return
  const runtime = CURRENT_RUNTIME
  instance.hooks[index] = { kind: 'effect', deps: deps === undefined ? undefined : deps.slice() }
  runtime.pendingEffects.push(() => {
    const previousCleanup = previous !== undefined && typeof previous.cleanup === 'function'
      ? previous.cleanup
      : null
    if (previousCleanup !== null) previousCleanup()
    const cleanup = run()
    const slot = instance.hooks[index]
    if (slot !== undefined && typeof cleanup === 'function') slot.cleanup = cleanup
  })
}

function useCallback(fn, deps) {
  const instance = currentFunctionInstance('useCallback')
  const index = instance.hookIndex
  instance.hookIndex += 1
  const previous = instance.hooks[index]
  if (previous !== undefined && depsEqual(previous.deps, deps)) return previous.fn
  instance.hooks[index] = { kind: 'callback', deps: deps === undefined ? undefined : deps.slice(), fn }
  return fn
}

// 面板用 useRef 记「在途启动的代数」和「/state 请求的序号」：跨渲染保持同一个对象。
function useRef(initial) {
  const instance = currentFunctionInstance('useRef')
  const index = instance.hookIndex
  instance.hookIndex += 1
  let slot = instance.hooks[index]
  if (slot === undefined) {
    slot = { kind: 'ref', value: { current: initial } }
    instance.hooks[index] = slot
  }
  return slot.value
}

class Component {
  constructor(props) {
    this.props = props
    this.state = {}
    this.__runtime = null
  }

  setState(next) {
    const patch = typeof next === 'function' ? next(this.state) : next
    if (patch === null || patch === undefined) return
    this.state = Object.assign({}, this.state, patch)
    const runtime = this.__runtime === null ? CURRENT_RUNTIME : this.__runtime
    if (runtime !== null && runtime !== undefined) runtime.dirty = true
  }
}

Component.prototype.isReactComponent = {}

function createElement(type, props, ...children) {
  const next = {}
  if (props !== null && props !== undefined) {
    for (const key of Object.keys(props)) next[key] = props[key]
  }
  // Always an array, so child paths are index-qualified and stable.
  next.children = children
  return { $$element: true, type, props: next }
}

const ReactStub = { createElement, useState, useEffect, useCallback, useRef, Component }

/**
 * The real DSH contract, made strict on purpose:
 * `SnapshotSelectorHook<T> = <S>(sel: (s: T) => S, eq?: (a: S, b: S) => boolean) => S`.
 * A missing selector is not defaulted — it throws, which is what made the
 * 0.0.2-dev.1 panel blank.
 */
function strictSelectorHook(readSnapshot) {
  return function useSnapshotSelector(selector, isEqual) {
    if (typeof selector !== 'function') {
      throw new TypeError('selector is not a function')
    }
    const instance = currentFunctionInstance('useSnapshotSelector')
    const index = instance.hookIndex
    instance.hookIndex += 1
    const value = selector(readSnapshot())
    const previous = instance.hooks[index]
    if (previous !== undefined && typeof isEqual === 'function' && isEqual(previous.value, value)) {
      return previous.value
    }
    instance.hooks[index] = { kind: 'selector', value }
    return value
  }
}

// ---------------------------------------------------------------------------
// Render driver.
// ---------------------------------------------------------------------------

function expand(node, path, runtime) {
  if (node === null || node === undefined || typeof node === 'boolean') return null
  if (typeof node === 'string' || typeof node === 'number') return { text: String(node) }
  if (Array.isArray(node)) {
    const out = []
    for (let index = 0; index < node.length; index += 1) {
      const child = expand(node[index], `${path}/${index}`, runtime)
      if (child !== null) out.push(child)
    }
    return out
  }
  if (node.$$element !== true) return null

  const type = node.type
  const elementPath = `${path}|${typeof type === 'string' ? type : (type && type.name) || 'anon'}`

  if (typeof type === 'string') {
    const children = expand(node.props.children, elementPath, runtime)
    return {
      tag: type,
      props: node.props,
      children: children === null ? [] : Array.isArray(children) ? children : [children],
    }
  }
  if (typeof type === 'function') {
    if (type.prototype !== undefined && type.prototype.isReactComponent !== undefined) {
      return expandClass(node, elementPath, runtime)
    }
    return expandFunction(node, elementPath, runtime)
  }
  return null
}

function expandFunction(node, path, runtime) {
  let instance = runtime.instances.get(path)
  if (instance === undefined) {
    instance = { kind: 'function', props: null, hooks: [], hookIndex: 0 }
    runtime.instances.set(path, instance)
  }
  instance.props = node.props
  instance.hookIndex = 0

  const previousCurrent = runtime.current
  runtime.current = instance
  let output
  try {
    output = node.type(node.props)
  } finally {
    runtime.current = previousCurrent
  }
  return expand(output, `${path}#out`, runtime)
}

/**
 * Class components get React's two-phase catch: a synchronous throw from
 * `render()` and a throw from anywhere in the expanded subtree both land here,
 * and a `getDerivedStateFromError` implementation turns either into one retry.
 */
function expandClass(node, path, runtime) {
  const type = node.type
  let entry = runtime.instances.get(path)
  if (entry === undefined) {
    const instance = new type(node.props)
    instance.__runtime = runtime
    entry = { kind: 'class', instance }
    runtime.instances.set(path, entry)
  } else {
    entry.instance.props = node.props
    entry.instance.__runtime = runtime
  }
  const instance = entry.instance
  const isBoundary = typeof type.getDerivedStateFromError === 'function'

  const catchInto = (error) => {
    if (!isBoundary) return false
    const patch = type.getDerivedStateFromError(error)
    if (patch !== null && patch !== undefined) instance.state = Object.assign({}, instance.state, patch)
    if (typeof instance.componentDidCatch === 'function') {
      instance.componentDidCatch(error, { componentStack: '' })
    }
    return true
  }

  const renderOnce = () => {
    const previousCurrent = runtime.current
    // A class body cannot call hooks; keep the enclosing function slot intact.
    runtime.current = null
    let output
    try {
      output = instance.render()
    } finally {
      runtime.current = previousCurrent
    }
    return expand(output, `${path}#out`, runtime)
  }

  let rendered
  try {
    rendered = renderOnce()
  } catch (error) {
    if (!catchInto(error)) throw error
    return renderOnce()
  }
  return rendered
}

async function settle(runtime, maxRounds = 80) {
  let tree = null
  for (let round = 0; round < maxRounds; round += 1) {
    CURRENT_RUNTIME = runtime
    runtime.current = null
    runtime.dirty = false
    tree = expand(runtime.rootElement, 'root', runtime)
    runtime.tree = tree
    runtime.current = null

    let ranEffect = false
    while (runtime.pendingEffects.length > 0) {
      const queued = runtime.pendingEffects.splice(0, runtime.pendingEffects.length)
      for (const task of queued) {
        task()
        ranEffect = true
      }
    }

    // `api()` awaits `response.text()`; two macrotask turns let the whole
    // promise chain land before the tree is judged final.
    await new Promise((resolveTurn) => setImmediate(resolveTurn))
    await new Promise((resolveTurn) => setImmediate(resolveTurn))

    if (!runtime.dirty && !ranEffect) {
      await new Promise((resolveTurn) => setImmediate(resolveTurn))
      if (!runtime.dirty) return tree
    }
  }
  runtime.unsettled = true
  return tree
}

// ---------------------------------------------------------------------------
// Tree queries.
// ---------------------------------------------------------------------------

function collectText(node, into) {
  if (node === null || node === undefined) return into
  if (Array.isArray(node)) {
    for (const child of node) collectText(child, into)
    return into
  }
  if (typeof node === 'string') {
    into.push(node)
    return into
  }
  if (node.text !== undefined) {
    into.push(node.text)
    return into
  }
  if (node.children !== undefined) collectText(node.children, into)
  return into
}

const textOf = (tree) => collectText(tree, []).join('')

function collectNodes(node, into) {
  if (node === null || node === undefined) return into
  if (Array.isArray(node)) {
    for (const child of node) collectNodes(child, into)
    return into
  }
  if (typeof node !== 'object' || node.$$element === true) return into
  if (node.tag !== undefined) {
    into.push(node)
    collectNodes(node.children, into)
  }
  return into
}

const nodesOf = (tree) => collectNodes(tree, [])
const matching = (tree, predicate) => nodesOf(tree).filter(predicate)

function propIs(node, key, value) {
  const props = node.props
  return props !== null && props !== undefined && props[key] === value
}

function hasClass(tree, className) {
  return matching(tree, (node) => {
    const props = node.props
    if (props === null || props === undefined || typeof props.className !== 'string') return false
    return props.className.split(/\s+/).includes(className)
  }).length > 0
}

function buttonLabelled(tree, needle) {
  return matching(tree, (node) => node.tag === 'button'
    && collectText(node.children, []).join('').includes(needle))
}

const installButtons = (tree) => matching(tree, (node) => propIs(node, 'data-install-prompt', 'true'))

function installButtonText(tree) {
  const found = installButtons(tree)
  if (found.length === 0) return null
  return collectText(found[0].children, []).join('')
}

/** 「创建项目」按钮，与安装按钮靠同一个约定找到。 */
const createButtons = (tree) => matching(tree, (node) => propIs(node, 'data-create-prompt', 'true'))

/** 开关区里的「更多」：它展开后才出现「停止引擎」。 */
const menuTriggers = (tree) => matching(tree, (node) => node.tag === 'button' && propIs(node, 'aria-haspopup', 'true'))

/** 第一个 `className` 恰为该值的元素的第一个子元素：用来断言「谁画在最上面」。 */
function firstElementChild(tree, className) {
  const parents = matching(tree, (node) => propIs(node, 'className', className))
  if (parents.length === 0) return null
  const children = parents[0].children
  return Array.isArray(children) && children.length > 0 ? children[0] : null
}

const switchBars = (tree) => matching(tree, (node) => typeof node.props['data-cw-tools'] === 'string')
const switches = (tree) => matching(tree, (node) => node.props.role === 'switch')
const alerts = (tree) => matching(tree, (node) => node.props.role === 'alert')

const stateCalls = (rendered) => rendered.fetchStub.calls
  .filter((call) => call.startsWith(ROUTE_PREFIX + '/state'))

/** 发往某条路由的 POST：方法与请求体。「发了什么」正是开关和运行那几组要证明的东西。 */
const postsTo = (rendered, path) => rendered.fetchStub.requests
  .filter((entry) => entry.url === ROUTE_PREFIX + path && entry.init !== undefined && entry.init.method === 'POST')
  .map((entry) => ({ method: entry.init.method, body: JSON.parse(entry.init.body) }))

// 点击 → 等它落地 → 返回**新的**树：`renderTab` 交出的 `tree` 永远是点击前那一棵，
// 之后每次重画都要从 `settle()` 的返回值里读。
const clickAndSettle = async (node, rendered) => {
  await node.props.onClick()
  return settle(rendered.runtime)
}

// ---------------------------------------------------------------------------
// Loading the real bundle.
// ---------------------------------------------------------------------------

/**
 * Route-aware fetch stub: always the real `{ok:true,data}` envelope.
 *
 * `options.failTools` 让 `POST /tools` 回一个 409 的失败信封，用来断言面板把 Host 的
 * 拒绝原样显示出来。`fetchStub.requests` 记下每次调用的 `init`：「发了什么」（method 与
 * body）正是开关那组断言要证明的东西，光看 URL 不够。
 */
function makeFetch(statePayload, options = {}) {
  const calls = []
  const requests = []
  /** 最近一次 `POST /tools` 翻出来的开关视图；`null` 表示还没翻过。 */
  let toolsOverride = null
  /** 最近一次 `POST /project` 之后的整份状态；没选过项目时就是最初的载荷。 */
  let current = statePayload
  const answered = (data) => ({
    status: 200,
    ok: true,
    async text() { return JSON.stringify({ ok: true, data }) },
  })
  const refused = (status, code, message, hint) => ({
    status,
    ok: false,
    async text() { return JSON.stringify({ ok: false, code, message, hint }) },
  })
  const fetchStub = async (url, init) => {
    const target = String(url)
    calls.push(target)
    requests.push({ url: target, init })
    // `/state` 自工作区级工具开关起带 `?sid=<会话 id>`：Host 靠它解析工作区。
    // 开关翻过之后 `/state` 要说同样的语言（真实 Host 读的是同一份记录），所以记住
    // 最近一次 `/tools` 的结果；否则关掉开关后预览收尾时再拉一次 `/state`，面板会被
    // 桩拉回「开」。
    if (target.startsWith(ROUTE_PREFIX + '/state')) {
      return answered(toolsOverride === null ? current : Object.assign({}, current, { tools: toolsOverride }))
    }
    // 开关：响应就是新的 `/state`，`tools` 按 body 里的 `enabled` 翻过来——与真实路由
    // 回的东西同一个形状，面板才可能拿它直接重画。
    if (target.startsWith(ROUTE_PREFIX + '/tools')) {
      if (options.failTools === true) {
        return refused(409, 'tools.no-workspace', 'No session has the id "session-under-test".',
          'Open a conversation in this workspace, then switch again from the Cocos workbench.')
      }
      let body = {}
      try { body = JSON.parse(init && init.body) || {} } catch { body = {} }
      toolsOverride = Object.assign({}, statePayload.tools, { enabled: body.enabled === true, source: 'workspace' })
      return answered(Object.assign({}, statePayload, { tools: toolsOverride }))
    }
    // 运行与构建：默认什么都答不出来（`{}`），用例按需给一个确定的答复。
    if (target.startsWith(ROUTE_PREFIX + '/run')) return answered(options.runAnswer === undefined ? {} : options.runAnswer)
    if (target.startsWith(ROUTE_PREFIX + '/build/status')) {
      return answered(options.statusAnswer === undefined ? {} : options.statusAnswer)
    }
    if (target.startsWith(ROUTE_PREFIX + '/build/cancel')) {
      let body = {}
      try { body = JSON.parse(init && init.body) || {} } catch { body = {} }
      return answered({ taskId: body.taskId, cancelled: options.cancelRefuses !== true })
    }
    if (target.startsWith(ROUTE_PREFIX + '/build')) {
      return answered(options.buildAnswer === undefined ? {} : options.buildAnswer)
    }
    if (target.startsWith(ROUTE_PREFIX + '/preview/stop')) return answered({ stopped: 1 })
    if (target.startsWith(ROUTE_PREFIX + '/preview')) {
      return answered(options.previewAnswer === undefined ? {} : options.previewAnswer)
    }
    if (target.startsWith(ROUTE_PREFIX + '/engine/stop')) {
      return answered({ daemons: 1, previews: 0, blockedBy: [], text: STOP_TEXT })
    }
    if (target.startsWith(ROUTE_PREFIX + '/projects')) {
      return answered(options.projectsAnswer === undefined
        ? { projects: [], root: null, rootSource: 'none', truncated: false, reason: null }
        : options.projectsAnswer)
    }
    // `/projects` 在前面已经接走，这里只剩 POST /project：它回的是新的 /state，之后的
    // `/state` 也要说同一件事（真实 Host 读的是它刚记下的选择）。
    if (target.startsWith(ROUTE_PREFIX + '/project')) {
      current = Object.assign({}, current, options.projectAnswer === undefined ? {} : options.projectAnswer)
      return answered(current)
    }
    if (target.startsWith(ROUTE_PREFIX + '/settings')) {
      return answered({ readOnly: null, editable: null, envDefaults: null })
    }
    if (target.startsWith(ROUTE_PREFIX + '/assets')) return answered({ path: '', entries: [] })
    return answered({})
  }
  fetchStub.calls = calls
  fetchStub.requests = requests
  return fetchStub
}

/** `POST /engine/stop` 的答复原文，与 `src/reclaim.ts` 的 `describeReclaim()` 同一句。 */
const STOP_TEXT = 'Stopped 1 MCP daemon(s) and 0 preview server(s); the next Cocos tool call '
  + 'that needs the engine will start it again.'

/**
 * Boot the real plugin and register it against a stub host context.
 *
 * The bundle's only module dependency is `react`, and it obtains `fetch`,
 * `window` and `document` from the globals of the realm it runs in — so those
 * four are injected as parameters instead of being patched onto `globalThis`.
 * Each load then starts from a clean slate even though the bundle keeps
 * module-level state (`hostContext`).
 */
function bootPlugin(source, statePayload, options = {}) {
  const loaded = []
  const windowStub = { __ModuleLoader__: { load(spec) { loaded.push(spec) } } }
  const documentStub = {
    head: { appendChild() {} },
    getElementById() { return null },
    createElement() { return { setAttribute() {}, textContent: '' } },
  }
  const requireStub = (id) => {
    if (id === 'react') return ReactStub
    throw new Error(`unexpected require(${id})`)
  }
  const fetchStub = makeFetch(statePayload, options)

  const runModule = new Function('window', 'document', 'require', 'fetch', source)
  runModule(windowStub, documentStub, requireStub, fetchStub)

  if (loaded.length !== 1) throw new Error(`expected one module registration, saw ${loaded.length}`)
  const spec = loaded[0]
  if (spec.id !== 'dsh-cocos-workbench') throw new Error(`unexpected module id ${spec.id}`)
  const exports = spec.factory(requireStub)

  const captured = { tabBody: null, tabType: null, locale: null }
  const context = {
    effect(fn) { return fn() },
    locale: {
      register(namespace, dictionary) { captured.locale = { namespace, dictionary } },
      bind() { return () => '' },
    },
    sidebarRightTabs: {
      register(definition) { captured.tabType = definition; return () => {} },
    },
    slots: {
      inject(name, factory) {
        if (name !== 'sidebar.right.pane.tab') throw new Error(`unexpected slot ${name}`)
        return factory()
      },
      register(target, component) {
        captured.tabBody = { target, component }
        return () => {}
      },
    },
    uiWorkspace: { async chooseDirectory() { return null } },
    get() { return null },
  }
  exports.apply(context)
  if (captured.tabBody === null) throw new Error('the plugin registered no tab body')
  return { captured, fetchStub }
}

/**
 * Render one workbench tab body to completion, with the standard session props
 * the host would supply. `useInput`/`useConversation` are the strict contract —
 * omitting them here would make this whole script unable to reproduce the bug.
 */
async function renderTab(source, statePayload, options) {
  const settings = options === undefined ? {} : options
  const { captured, fetchStub } = bootPlugin(source, statePayload, settings)
  // Case D flips this to a snapshot that throws on read, which is how "a child
  // component throws mid-render" is reproduced without a contrived payload: the
  // payload stays the real deleted-environment `/state`, and the throw comes
  // from the standard props exactly like a third-party hook would.
  const inputState = settings.poisonInput === true
    ? poisonInputState()
    : { phase: 'plain', draft: '', busy: false }
  const conversationSnapshot = { views: { get: () => undefined, grouped: () => undefined }, activeTargets: new Set() }
  // Case H reads the prompt the button builds, so the composer actions are
  // injectable; every other case keeps the accepting-and-discarding sink.
  const inputActions = settings.inputActions !== undefined ? settings.inputActions : {
    setDraft() { return true },
    insertText() { return true },
    async requestDraftInitialization() { return true },
  }
  const props = {
    // I 组要证明「没有会话就不画开关」，所以 sid 可注入；其余用例保持原值。
    sid: settings.sid === undefined ? 'session-under-test' : settings.sid,
    t: (key) => key,
    useInput: strictSelectorHook(() => inputState),
    useConversation: strictSelectorHook(() => conversationSnapshot),
    inputActions,
  }
  const runtime = {
    rootElement: createElement(captured.tabBody.component, props),
    instances: new Map(),
    current: null,
    pendingEffects: [],
    dirty: false,
    tree: null,
    unsettled: false,
  }
  let failure = null
  let tree = null
  try {
    tree = await settle(runtime)
  } catch (error) {
    failure = error
  } finally {
    CURRENT_RUNTIME = null
  }
  return { tree, failure, runtime, fetchStub, inputState }
}

// ---------------------------------------------------------------------------
// Payloads. Shapes mirror `WorkbenchState` in src/workbench/types.ts.
// ---------------------------------------------------------------------------

const INSTALL_ROOT = 'D:/DSH-Data/cocos'

function baseState() {
  return {
    project: null,
    projectName: null,
    platform: 'win32',
    debug: false,
    platforms: ['win32'],
    installRoot: { path: INSTALL_ROOT, exists: false, drive: 'D', scope: 'drive', enumerated: false },
    engine: { version: null, path: null },
    cli: { version: null, path: null },
    lastBuild: null,
    preview: null,
    buildOutput: null,
  }
}

/** The deleted / never-installed environment: both halves unresolved. */
function missingEnvironmentState() {
  return baseState()
}

/** Both halves resolved: the path every existing verify script already covers. */
function healthyEnvironmentState() {
  const state = baseState()
  state.installRoot = { path: INSTALL_ROOT, exists: true, drive: 'D', scope: 'drive', enumerated: true }
  state.engine = { version: '3.8.6', path: 'D:/Cocos/Creator/3.8.6' }
  state.cli = { version: '1.0.2', path: INSTALL_ROOT + '/cocos-cli/cocos-cli.exe' }
  return state
}

function halfMissingState() {
  const state = healthyEnvironmentState()
  state.cli = { version: null, path: null }
  return state
}

/** A standard-props getter that throws while a descendant renders. */
function poisonInputState() {
  return Object.defineProperty({}, 'phase', {
    enumerable: true,
    configurable: true,
    get() { throw new Error('boom-from-child') },
  })
}
/**
 * The deleted environment with the install root the resolver actually chose.
 *
 * `enumerated` is carried as given, because the two are independent: a full
 * walk that finds nothing keeps the preferred path *and* sets the flag, so a
 * payload cannot be assumed to "switched" just because it enumerates.
 */
function switchedRootState(path, exists, drive, enumerated) {
  const state = baseState()
  state.installRoot = { path: path, exists: exists, drive: drive, scope: 'drive', enumerated: enumerated }
  return state
}

/** 给一份 `/state` 载荷配上工具开关的视图；`toolsView()` 缺省是「关」。 */
const withTools = (state, tools) => Object.assign({}, state, { tools })
const toolsView = (over) => Object.assign(
  { enabled: false, workspace: 'e:/work/game-a', cwd: 'E:/work/game-a', source: 'config', persisted: true }, over)
const toolsOn = () => toolsView({ enabled: true, source: 'workspace' })

/** 已选项目、环境完整、开关开启：动作区所在的状态。 */
function projectState() {
  const state = withTools(healthyEnvironmentState(), toolsOn())
  state.project = 'E:/work/game-a/MyGame'
  state.projectName = 'MyGame'
  state.platforms = ['web-mobile', 'web-desktop', 'android']
  state.platform = 'web-mobile'
  return state
}

/** `POST /run` 在产物新鲜时的答复。 */
const READY = { phase: 'ready', url: 'http://127.0.0.1:7456/', port: 7456, platform: 'web-mobile', rebuilt: false }

/** 一个已经成功落定的构建任务。 */
const SETTLED = {
  taskId: 'build-1', platform: 'web-mobile', phase: 'success', startedAt: 1, finishedAt: 2,
  durationMs: 34000, sizeBytes: 12345678, exitCode: 0, errorLine: null, logPath: null,
}

// ---------------------------------------------------------------------------
// Cases.
// ---------------------------------------------------------------------------

const srcSource = readFileSync(SRC_CLIENT, 'utf8')
const libSource = readFileSync(LIB_CLIENT, 'utf8')

// --- A: the deleted-environment payload with the switch off — the state a
// brand-new user sees first. The panel must render the environment card and the
// install CTA, and nothing project-related.
{
  console.log('\nA. missing environment, switch off (the shipped blank-panel bug, and the default state)')
  const result = await renderTab(srcSource, withTools(missingEnvironmentState(), toolsView()))
  check('A.1 rendering the missing-environment payload throws nothing', result.failure === null,
    result.failure === null ? '' : `${result.failure && result.failure.name}: ${result.failure && result.failure.message}`)
  const tree = result.tree
  check('A.2 the tab body rendered something at all', tree !== null && textOf(tree).length > 0)
  const first = firstElementChild(tree, 'cw-root')
  check('A.3 the switch is the first thing drawn, and it is off',
    first !== null && propIs(first, 'data-cw-tools', 'off'),
    first === null ? 'no .cw-root' : `first=${String(first.props.className)} tools=${String(first.props['data-cw-tools'])}`)
  const text = textOf(tree)
  check('A.4 the environment card names the missing environment',
    text.includes('未检测到 Cocos 环境'), text.slice(0, 160))
  check('A.5 the environment card shows the install root', text.includes(INSTALL_ROOT))
  check('A.6 the switch being off means no project chrome: no top bar, no tabs, no picker, no run button',
    !hasClass(tree, 'cw-topbar') && !hasClass(tree, 'cw-tabs') && !hasClass(tree, 'cw-pick')
      && buttonLabelled(tree, '运行').length === 0,
    `cw-topbar=${hasClass(tree, 'cw-topbar')} cw-tabs=${hasClass(tree, 'cw-tabs')} cw-pick=${hasClass(tree, 'cw-pick')}`)
  check('A.7 the install button says it will turn the switch on',
    installButtonText(tree) === '开启并让 agent 安装环境', 'label=' + String(installButtonText(tree)))
  check('A.8 no `selector is not a function` anywhere in the render',
    !text.includes('selector is not a function'))
  check('A.9 the panel did not fall back to the error boundary',
    !text.includes('工作台渲染出错了'))
  check('A.10 the render settled (no runaway re-render loop)', result.runtime.unsettled !== true)
  // `/state` 自工作区级工具开关起带 `?sid=<会话 id>`，所以按前缀匹配。
  check('A.11 the host was asked for /state', result.fetchStub.calls.some(call => call.startsWith(ROUTE_PREFIX + '/state')),
    result.fetchStub.calls.join(', '))
  check('A.12 the status bar is still there', hasClass(tree, 'cw-status'))
}

// --- A′: the same missing environment with the switch on, and the round trip
// that the off-state button makes: switch on first, prompt into the composer.
{
  console.log('\nA′. missing environment, switch on — the install button needs no switch')
  const on = await renderTab(srcSource, withTools(missingEnvironmentState(), toolsOn()))
  check("A′.1 with the switch on the button keeps the plain label", on.failure === null
    && installButtonText(on.tree) === '让 agent 安装环境', 'label=' + String(installButtonText(on.tree)))
  const onText = textOf(on.tree)
  check("A′.2 the project card is back: title, create button (disabled until the environment exists) and folder picker",
    onText.includes('未选择项目') && createButtons(on.tree).length === 1
      && createButtons(on.tree)[0].props.disabled === true && onText.includes('选择文件夹…'),
    onText.slice(0, 200))
  const pickers = matching(on.tree, (node) => propIs(node, 'className', 'cw-pick'))
  check("A′.3 the picker is drawn exactly once (the top strip is gone)", pickers.length === 1,
    `cw-pick=${pickers.length}`)
  check("A′.4 the two manual routes are folded away behind 手动指定",
    onText.includes('手动指定（高级）') && onText.includes('cordis.patch.yml')
      && onText.includes('projectPath: <项目绝对路径>'), onText.slice(0, 200))

  // 关闭态点「开启并让 agent 安装环境」= 先 POST /tools 开启，再把提示词放进输入框。
  const drafts = []
  const sink = {
    setDraft(text) { drafts.push(String(text)); return true },
    insertText() { return true },
    async requestDraftInitialization() { return true },
  }
  const off = await renderTab(srcSource, withTools(missingEnvironmentState(), toolsView()), { inputActions: sink })
  const stateCallsBefore = stateCalls(off).length
  const after = await clickAndSettle(installButtons(off.tree)[0], off)
  check("A′.5 clicking it turns the switch on first: POST /tools { sid, enabled: true }",
    JSON.stringify(postsTo(off, '/tools')) === JSON.stringify([
      { method: 'POST', body: { sid: 'session-under-test', enabled: true } },
    ]),
    JSON.stringify(postsTo(off, '/tools')))
  check("A′.6 then the prompt lands in the composer, once, and it no longer names a deleted command",
    drafts.length === 1 && drafts[0].includes('请帮我把 Cocos 的 Engine SDK 和 cocos-cli 装好')
      && !drafts[0].includes('/cocos on') && drafts[0].includes('「Cocos AI 工具」开关打开'),
    `drafts=${drafts.length}`)
  check("A′.7 the panel repaints to the on state from the /tools answer, without another /state",
    switchBars(after)[0] !== undefined && switchBars(after)[0].props['data-cw-tools'] === 'on'
      && textOf(after).includes('未选择项目') && stateCalls(off).length === stateCallsBefore,
    `tools=${String(switchBars(after)[0] && switchBars(after)[0].props['data-cw-tools'])} `
    + `/state calls ${stateCallsBefore}->${stateCalls(off).length}`)
  check("A′.8 the button's own confirmation survives the flip (its slot does not move)",
    installButtonText(after) === '已填入输入框', 'label=' + String(installButtonText(after)))
}

// --- B: the healthy path, with the switch on.
{
  console.log('\nB. healthy environment, switch on (regression guard for the working path)')
  const result = await renderTab(srcSource, withTools(healthyEnvironmentState(), toolsOn()))
  check('B.1 the healthy payload renders', result.failure === null && result.tree !== null,
    result.failure === null ? '' : String(result.failure && result.failure.message))
  const text = textOf(result.tree)
  check('B.2 the healthy sentence says the project is the remaining step',
    text.includes('引擎和 CLI 已经探测到了，项目还差一步：'))
  check('B.3 the project card is drawn, with an enabled 创建项目',
    text.includes('未选择项目') && createButtons(result.tree).length === 1
      && createButtons(result.tree)[0].props.disabled === false,
    `create buttons=${createButtons(result.tree).length}`)
  check('B.4 no install offer when nothing is missing', installButtons(result.tree).length === 0,
    'buttons=' + installButtons(result.tree).length)
  check('B.5 no 未检测到 wording on the healthy path', !text.includes('未检测到'))
  check('B.6 the resolved versions are shown, and the environment card is not repeated',
    text.includes('3.8.6') && text.includes('1.0.2') && !hasClass(result.tree, 'cw-envbody'))
  check('B.7 InstallPrompt never mounted, so its hooks were never called',
    result.inputState.draft === '')

  // 关闭态 + 环境完整：只有一张环境卡，没有安装按钮——没有东西可装。
  const off = await renderTab(srcSource, withTools(healthyEnvironmentState(), toolsView()))
  const offText = textOf(off.tree)
  check('B.8 switch off + healthy: the environment card is the whole body, with no install button',
    off.failure === null && hasClass(off.tree, 'cw-envbody') && installButtons(off.tree).length === 0
      && offText.includes('3.8.6') && !hasClass(off.tree, 'cw-topbar') && !offText.includes('未选择项目'),
    offText.slice(0, 160))
}

// --- C: the stub hook really is strict (otherwise A and B prove nothing).
{
  console.log('\nC. the strict selector hook is the guard that catches the original bug')
  const hook = strictSelectorHook(() => ({ views: null, activeTargets: new Set() }))
  let caught = null
  try {
    hook()
  } catch (error) {
    caught = error
  }
  check('C.1 calling the hook with no selector throws TypeError',
    caught !== null && caught.name === 'TypeError', caught === null ? 'no throw' : String(caught.message))
  check('C.2 the message is the one the user saw in the console',
    caught !== null && String(caught.message) === 'selector is not a function')
}

// --- D: our own boundary contains a throwing child.
//
// The throw has to come from a *descendant of the boundary*, not from the
// payload: a throwing getter on the `/state` object would explode inside
// `JSON.stringify` in the fetch stub, which is upstream of the boundary and
// would only prove that a bad host response becomes an error card. A throwing
// standard prop reaches `InstallPrompt` at render time, which is the real
// "third-party child blew up" shape.
{
  console.log('\nD. a child that throws degrades to a visible message + retry')
  const quiet = console.error
  const logged = []
  console.error = (...args) => { logged.push(args) }
  let result
  try {
    result = await renderTab(srcSource, missingEnvironmentState(), { poisonInput: true })
  } finally {
    console.error = quiet
  }
  check('D.1 the exception does not escape the tab body', result.failure === null,
    result.failure === null ? '' : String(result.failure && result.failure.message))
  const text = textOf(result.tree)
  check('D.2 the degraded card is visible', text.includes('工作台渲染出错了'), text.slice(0, 120))
  check('D.3 the failure is marked for support',
    matching(result.tree, (node) => propIs(node, 'data-render-failed', 'true')).length === 1)
  check('D.4 the original message is surfaced', text.includes('boom-from-child'))
  check('D.5 a retry button is offered', buttonLabelled(result.tree, '重试').length === 1,
    'buttons=' + buttonLabelled(result.tree, '重试').length)
  check('D.6 the failure was reported to the console, not swallowed',
    logged.some((entry) => String(entry[0]).includes('workbench render failed')))
}

// --- E: a half-missing environment names the half, in both switch states.
{
  console.log('\nE. only cocos-cli missing')
  const result = await renderTab(srcSource, withTools(halfMissingState(), toolsView()))
  check('E.1 the half-missing payload renders', result.failure === null,
    String(result.failure && result.failure.message))
  const text = textOf(result.tree)
  check('E.2 the legend names the missing half', text.includes('未检测到 cocos-cli'), text.slice(0, 160))
  check('E.3 the hint still shows the install root', text.includes(INSTALL_ROOT))
  check('E.4 the button names the half, and says it will turn the switch on',
    installButtonText(result.tree) === '开启并让 agent 补装 cocos-cli',
    'label=' + String(installButtonText(result.tree)))
  check('E.5 the engine row still shows the detected version', text.includes('3.8.6'))
  const on = await renderTab(srcSource, withTools(halfMissingState(), toolsOn()))
  check('E.6 with the switch on the label is the plain one', installButtonText(on.tree) === '让 agent 补装 cocos-cli',
    'label=' + String(installButtonText(on.tree)))
}

// --- F: the shipped bundle is the tested source.
{
  console.log('\nF. lib/client.js is the built copy of src/client.js')
  const srcHash = createHash('sha256').update(readFileSync(SRC_CLIENT)).digest('hex')
  const libHash = createHash('sha256').update(readFileSync(LIB_CLIENT)).digest('hex')
  check('F.1 the two bundles are byte-identical', srcSource === libSource,
    `src=${srcHash.slice(0, 12)} lib=${libHash.slice(0, 12)}`)
  check('F.2 the fix is present in the loaded source',
    srcSource.includes('readConversation(selectConversation)'))
}

// --- G: negative control — the old call shape must still go red.
{
  console.log('\nG. negative control: the pre-fix call shape still goes red')
  const brokenSource = srcSource.replace('readConversation(selectConversation)', 'readConversation()')
  check('G.1 the mutation applied', brokenSource !== srcSource)
  const quiet = console.error
  console.error = () => {}
  let result
  try {
    result = await renderTab(brokenSource, missingEnvironmentState())
  } finally {
    console.error = quiet
  }
  // Either the throw escapes or the boundary catches it — what matters is that
  // the broken shape is *detected*, so this test cannot pass by accident.
  const escaped = result.failure === null ? '' : String(result.failure && result.failure.message)
  const rendered = result.tree === null ? '' : textOf(result.tree)
  const detected = escaped.includes('selector is not a function') || rendered.includes('selector is not a function')
  check('G.2 the old call shape is caught, not silently accepted', detected,
    escaped !== '' ? `escaped: ${escaped}` : 'boundary rendered: ' + rendered.slice(0, 120))
  check('G.3 with the bug present the install button is unreachable',
    result.failure !== null || installButtons(result.tree).length === 0)
}

// --- H: the resolver had to look — the panel explains the drive it names.
//
// `enumerated: true` is the resolver's word for "I did not land on the
// preferred drive by default, I walked the others". It does *not* mean the
// drive moved: when nothing anywhere has the directory the preferred path is
// kept and the flag is still set. All four shapes are reachable, so all four
// are checked here — the panel must say something true in each, and it must say
// nothing extra for the host that never enumerates.
{
  console.log('\nH. switched install root (preferred drive missing)')

  /** Run the install button for one payload and read the prompt it built. */
  async function promptFor(state) {
    const drafts = []
    const sink = {
      setDraft(text) { drafts.push(String(text)); return true },
      insertText() { return true },
      async requestDraftInitialization() { return true },
    }
    const rendered = await renderTab(srcSource, state, { inputActions: sink })
    const buttons = installButtons(rendered.tree)
    if (buttons.length !== 1) return { rendered, drafts, prompt: '', rootLine: '' }
    await buttons[0].props.onClick()
    await settle(rendered.runtime)
    const prompt = drafts.length === 1 ? drafts[0] : ''
    const rootLine = prompt.split('\n').find((line) => line.startsWith('- 安装根：')) || ''
    return { rendered, drafts, prompt, rootLine }
  }

  const switched = await promptFor(switchedRootState('C:/DSH-Data/cocos', false, 'C', true))
  check('H.1 the switched payload renders', switched.rendered.failure === null,
    String(switched.rendered.failure && switched.rendered.failure.message))
  const switchedText = textOf(switched.rendered.tree)
  check('H.2 the panel names the switched root, not the preferred one',
    switchedText.includes('C:/DSH-Data/cocos') && !switchedText.includes('D:/DSH-Data/cocos'),
    switchedText.slice(0, 200))
  check('H.3 the install button is still offered under the generic (switch-off) label',
    installButtonText(switched.rendered.tree) === '开启并让 agent 安装环境',
    'label=' + String(installButtonText(switched.rendered.tree)))
  // 这些载荷没有 `tools` 字段（旧版 Host），按钮照样先发 POST /tools；桩的答复让面板
  // 变成开启态，提示词随后才进输入框。
  check('H.4 the button still builds a prompt', switched.prompt !== '' && switched.rootLine !== '',
    switched.rootLine)
  check('H.5 the prompt is built for the switched root',
    switched.prompt.includes('C:/DSH-Data/cocos') && !switched.prompt.includes('D:/DSH-Data/cocos'),
    switched.rootLine)
  check('H.6 a root that has to be created says so, and says why this drive',
    switched.rootLine === '- 安装根：C:/DSH-Data/cocos  （C 盘，目前不存在，需要新建；首选 D 盘不可用，改用第一个存在的盘来新建）',
    switched.rootLine)
  check('H.7 the prompt does not claim the directory is already there',
    !switched.prompt.includes('第一个有这个目录的盘'), switched.rootLine)
  check('H.8 every fixed path in the prompt is the switched root',
    switched.prompt.includes('不要装到 C:/DSH-Data/cocos 之外的任何位置')
    && switched.prompt.includes('创建 C:/DSH-Data/cocos（如果不存在）'))

  const found = await promptFor(switchedRootState('E:/DSH-Data/cocos', true, 'E', true))
  check('H.9 a root found on another drive explains itself as the first one that has it',
    found.rootLine === '- 安装根：E:/DSH-Data/cocos  （E 盘；首选 D 盘上没有这个目录，第一个有这个目录的盘就是这里）',
    found.rootLine)

  const kept = await promptFor(switchedRootState(INSTALL_ROOT, false, 'D', true))
  check('H.10 a walk that found nothing keeps the preferred path and says so without lying',
    kept.rootLine === '- 安装根：D:/DSH-Data/cocos  （D 盘，目前不存在，需要新建；其它盘上也没有这个目录，仍按首选位置来装）',
    kept.rootLine)
  check('H.11 that wording never claims the machine has no preferred drive',
    !kept.prompt.includes('本机没有') && !kept.prompt.includes('没有 D 盘'))

  const preferredPresent = await promptFor(switchedRootState(INSTALL_ROOT, true, 'D', true))
  check('H.12 an enumeration that landed back on the preferred drive says it is the preferred spot',
    preferredPresent.rootLine === '- 安装根：D:/DSH-Data/cocos  （D 盘；就是首选位置，目录已经在了）',
    preferredPresent.rootLine)

  const quiet = await promptFor(missingEnvironmentState())
  check('H.13 the explanation is gated on `enumerated`, so the usual host reads as before',
    quiet.rootLine === '- 安装根：D:/DSH-Data/cocos  （D 盘，目前不存在，需要新建）', quiet.rootLine)
  check('H.14 nothing about the preferred drive is added when it was never enumerated',
    !quiet.prompt.includes('首选') && !quiet.prompt.includes('其它盘'))

  const inconsistent = await promptFor(switchedRootState('C:/DSH-Data/cocos', false, 'C', false))
  check('H.15 a drive letter alone is not an enumeration: the flag has to say so',
    inconsistent.rootLine === '- 安装根：C:/DSH-Data/cocos  （C 盘，目前不存在，需要新建）', inconsistent.rootLine)
}

// --- I: 工作区级 Cocos AI 工具开关。
//
// 开关只画 Host 算好的 `tools`，自己不推导任何一位：这里把三种 `/state` 载荷（关、开、
// 工作区解析不出）原样交给面板，断言它照着画；点击必须只发 `POST /tools { sid, enabled }`
// 并拿答复重画；被拒绝时要显示出来，不能吞掉。
//
// 测试宿主的 `t` 返回 key 本身，所以对面板文案的断言查的是 key 名（`toolsOff` 等）。
{
  console.log('\nI. workspace-level Cocos AI tool switch')
  const view = toolsView

  // 旧版 Host：/state 里没有 `tools` 字段。
  const legacy = await renderTab(srcSource, missingEnvironmentState())
  check('I.1 a /state without `tools` draws no switch and renders the environment card only',
    legacy.failure === null && switchBars(legacy.tree).length === 0
      && textOf(legacy.tree).includes('未检测到 Cocos 环境')
      && !hasClass(legacy.tree, 'cw-topbar') && !hasClass(legacy.tree, 'cw-pick'),
    `bars=${switchBars(legacy.tree).length}`)
  const legacyStateCalls = stateCalls(legacy)
  check('I.2 /state is requested with the session id, which is how the Host resolves the workspace',
    legacyStateCalls.length > 0
      && legacyStateCalls.every((call) => call === ROUTE_PREFIX + '/state?sid=session-under-test'),
    legacyStateCalls.join(', '))

  const noSession = await renderTab(srcSource, withTools(missingEnvironmentState(), null), { sid: null })
  check('I.3 `tools: null` (no session) draws no switch and does not throw',
    noSession.failure === null && switchBars(noSession.tree).length === 0
      && textOf(noSession.tree).includes('请打开一个会话后再使用 Cocos 工作台。'),
    `bars=${switchBars(noSession.tree).length}`)
  check('I.4 without a session /state is requested without a sid',
    stateCalls(noSession).length > 0 && stateCalls(noSession).every((call) => call === ROUTE_PREFIX + '/state'),
    stateCalls(noSession).join(', '))

  const off = await renderTab(srcSource, withTools(missingEnvironmentState(), view()))
  const offSwitch = switches(off.tree)[0]
  check('I.5 the off state renders one clickable switch, checked off',
    off.failure === null && switchBars(off.tree).length === 1 && switches(off.tree).length === 1
      && switchBars(off.tree)[0].props['data-cw-tools'] === 'off'
      && offSwitch.props['aria-checked'] === 'false' && offSwitch.props.disabled === false,
    `bars=${switchBars(off.tree).length} switches=${switches(off.tree).length}`)
  check('I.6 the off state says what turning it on does and names the workspace',
    textOf(off.tree).includes('toolsOff') && textOf(off.tree).includes('E:/work/game-a')
      && textOf(off.tree).includes('toolsTitle'),
    textOf(off.tree).slice(0, 200))
  check('I.7 nothing warns about volatility when the Host says the choice persists',
    !textOf(off.tree).includes('toolsNotPersisted'))

  const on = await renderTab(srcSource,
    withTools(missingEnvironmentState(), view({ enabled: true, source: 'workspace' })))
  check('I.8 the on state renders the same switch, checked on, with the on copy',
    on.failure === null && switchBars(on.tree).length === 1 && switches(on.tree)[0].props['aria-checked'] === 'true'
      && switchBars(on.tree)[0].props['data-cw-tools'] === 'on' && textOf(on.tree).includes('toolsOn')
      && !textOf(on.tree).includes('toolsOff'),
    `checked=${String(switches(on.tree)[0] && switches(on.tree)[0].props['aria-checked'])}`)
  check('I.9 停止引擎 is not offered while off (off is environment only) and sits behind 「更多」 while on',
    buttonLabelled(off.tree, 'stopEngine').length === 0 && buttonLabelled(on.tree, 'stopEngine').length === 0
      && menuTriggers(off.tree).length === 0 && menuTriggers(on.tree).length === 1,
    `off=${buttonLabelled(off.tree, 'stopEngine').length} on=${buttonLabelled(on.tree, 'stopEngine').length} `
    + `more on=${menuTriggers(on.tree).length}`)
  check('I.9b the on state is one row: the workspace path moves into the tooltip and is not repeated in the text',
    on.tree !== null && switchBars(on.tree)[0].props['data-cw-tools'] === 'on'
      && !textOf(switchBars(on.tree)[0]).includes('E:/work/game-a'),
    textOf(switchBars(on.tree)[0]).slice(0, 200))

  const blocked = await renderTab(srcSource, withTools(missingEnvironmentState(),
    { enabled: false, workspace: null, cwd: null, source: 'config', persisted: true, reason: 'No session has the id "x".' }))
  check('I.10 an unresolvable workspace disables the switch and shows the Host\'s reason verbatim',
    blocked.failure === null && switches(blocked.tree).length === 1 && switches(blocked.tree)[0].props.disabled === true
      && textOf(blocked.tree).includes('toolsNoWorkspace')
      && textOf(blocked.tree).includes('No session has the id "x".')
      && !textOf(blocked.tree).includes('E:/work/game-a'),
    textOf(blocked.tree).slice(0, 220))

  const volatile = await renderTab(srcSource, withTools(missingEnvironmentState(), view({ persisted: false })))
  check('I.11 a choice the Host cannot persist says so on the bar',
    volatile.failure === null && textOf(volatile.tree).includes('toolsNotPersisted'))

  // 交互：点开关 → 只发一条 POST /tools → 用答复重画。
  const toggle = await renderTab(srcSource, withTools(missingEnvironmentState(), view()))
  const stateCallsBefore = stateCalls(toggle).length
  const afterOn = await clickAndSettle(switches(toggle.tree)[0], toggle)
  check('I.12 clicking the off switch sends exactly POST /tools { sid, enabled: true }',
    JSON.stringify(postsTo(toggle, '/tools')) === JSON.stringify([
      { method: 'POST', body: { sid: 'session-under-test', enabled: true } },
    ]),
    JSON.stringify(postsTo(toggle, '/tools')))
  check('I.13 the panel repaints from the answer and does not ask /state again',
    switchBars(afterOn)[0].props['data-cw-tools'] === 'on'
      && switches(afterOn)[0].props['aria-checked'] === 'true'
      && textOf(afterOn).includes('toolsOn')
      && stateCalls(toggle).length === stateCallsBefore,
    `tools=${String(switchBars(afterOn)[0] && switchBars(afterOn)[0].props['data-cw-tools'])} `
      + `/state calls ${stateCallsBefore}->${stateCalls(toggle).length}`)
  const afterOff = await clickAndSettle(switches(afterOn)[0], toggle)
  check('I.14 clicking the on switch sends enabled: false and repaints off',
    postsTo(toggle, '/tools').length === 2 && postsTo(toggle, '/tools')[1].body.enabled === false
      && switchBars(afterOff)[0].props['data-cw-tools'] === 'off'
      && switches(afterOff)[0].props['aria-checked'] === 'false',
    JSON.stringify(postsTo(toggle, '/tools')[1]))

  // 交互：停止引擎与开关是两个动作。开启态它收在「更多」里，点开才出现。
  const stop = await renderTab(srcSource,
    withTools(missingEnvironmentState(), view({ enabled: true, source: 'workspace' })))
  const opened = await clickAndSettle(menuTriggers(stop.tree)[0], stop)
  check('I.15a 「更多」 reveals 停止引擎 without touching the switch',
    buttonLabelled(opened, 'stopEngine').length === 1 && postsTo(stop, '/tools').length === 0,
    `buttons=${buttonLabelled(opened, 'stopEngine').length}`)
  const afterStop = await clickAndSettle(buttonLabelled(opened, 'stopEngine')[0], stop)
  check('I.15b 停止引擎 sends POST /engine/stop, shows what the Host stopped, and folds itself away',
    JSON.stringify(postsTo(stop, '/engine/stop')) === JSON.stringify([{ method: 'POST', body: {} }])
      && textOf(afterStop).includes(STOP_TEXT)
      && postsTo(stop, '/tools').length === 0 && buttonLabelled(afterStop, 'stopEngine').length === 0,
    `${JSON.stringify(postsTo(stop, '/engine/stop'))} tools posts=${postsTo(stop, '/tools').length}`)

  // 交互：Host 拒绝时显示出来，开关保持原状。
  const refused = await renderTab(srcSource, withTools(missingEnvironmentState(), view()), { failTools: true })
  const afterRefused = await clickAndSettle(switches(refused.tree)[0], refused)
  const alertText = textOf(alerts(afterRefused))
  check('I.16 a refused switch is shown with the Host\'s code and next action; the switch stays off',
    refused.failure === null && alerts(afterRefused).length === 1
      && alertText.includes('tools.no-workspace')
      && alertText.includes('Open a conversation in this workspace')
      && switchBars(afterRefused)[0].props['data-cw-tools'] === 'off'
      && switches(afterRefused)[0].props.disabled === false,
    alertText.slice(0, 200))

  // 交互：关掉开关时预览在跑 → 预览被收掉。关闭态不画它，留着就是一个看不见的孤儿进程。
  const running = await renderTab(srcSource, projectState(), { runAnswer: READY })
  const previewing = await clickAndSettle(buttonLabelled(running.tree, '▶ 运行')[0], running)
  check('I.17a 运行 with a fresh build opens the preview in place',
    hasClass(previewing, 'cw-frame') && buttonLabelled(previewing, '停止').length === 1
      && buttonLabelled(previewing, '‹ 返回').length === 1,
    `frame=${hasClass(previewing, 'cw-frame')}`)
  const back = await clickAndSettle(buttonLabelled(previewing, '‹ 返回')[0], running)
  check('I.17c ‹ 返回 shows the tabs again and offers 回到预览 (the new-tab 打开预览 ↗ stays)',
    hasClass(back, 'cw-tabs') && buttonLabelled(back, '回到预览').length === 1
      && buttonLabelled(back, '‹ 返回').length === 0 && textOf(back).includes('打开预览 ↗'),
    textOf(back).slice(0, 120))
  const turnedOff = await clickAndSettle(switches(previewing)[0], running)
  check('I.17b turning the switch off while the preview runs stops the preview and hides it',
    JSON.stringify(postsTo(running, '/preview/stop')) === JSON.stringify([{ method: 'POST', body: {} }])
      && switchBars(turnedOff)[0].props['data-cw-tools'] === 'off'
      && !hasClass(turnedOff, 'cw-frame') && !hasClass(turnedOff, 'cw-topbar'),
    `${JSON.stringify(postsTo(running, '/preview/stop'))} frame=${hasClass(turnedOff, 'cw-frame')} `
    + `tools=${String(switchBars(turnedOff)[0] && switchBars(turnedOff)[0].props['data-cw-tools'])} `
    + `topbar=${hasClass(turnedOff, 'cw-topbar')} text=${textOf(turnedOff).slice(0, 120)}`)

  // 交互：「重新运行」带 force，产物再新鲜也重新构建——不带的话它只是重启预览。
  const rerun = await renderTab(srcSource, projectState(), { runAnswer: READY })
  const live = await clickAndSettle(buttonLabelled(rerun.tree, '▶ 运行')[0], rerun)
  const again = await clickAndSettle(buttonLabelled(live, '重新运行')[0], rerun)
  const runPosts = postsTo(rerun, '/run')
  check('I.18 运行 posts {} and 重新运行 posts { force: true }',
    runPosts.length === 2 && Object.keys(runPosts[0].body).length === 0 && runPosts[1].body.force === true,
    JSON.stringify(runPosts))
  // 收尾：停掉预览。它活着时面板每 2 秒对一次账，不收掉这个进程就不会自己退出。
  await clickAndSettle(buttonLabelled(again, '停止')[0], rerun)
}

// --- J: a selected project, switch on — the action bar, the platform, the tabs.
{
  console.log('\nJ. a selected project: the action bar, the platform and the tabs')
  const result = await renderTab(srcSource, projectState())
  const tree = result.tree
  const first = firstElementChild(tree, 'cw-root')
  check('J.1 the switch is still the first thing drawn, even with a project',
    first !== null && propIs(first, 'data-cw-tools', 'on'),
    first === null ? 'no .cw-root' : String(first.props.className))
  const titleRow = matching(tree, (node) => propIs(node, 'className', 'cw-topbar'))[0]
  check('J.2 the title row names the project and offers 切换',
    titleRow !== undefined && textOf(titleRow).includes('MyGame')
      && buttonLabelled(titleRow, '切换').length === 1,
    titleRow === undefined ? 'no .cw-topbar' : textOf(titleRow))
  const actions = matching(tree, (node) => propIs(node, 'className', 'cw-actions'))[0]
  const selects = matching(tree, (node) => node.tag === 'select')
  check('J.3 the action row carries the platform select, 构建 and ▶ 运行',
    actions !== undefined && selects.length === 1 && selects[0].props.value === 'web-mobile'
      && buttonLabelled(actions, '构建').length === 1 && buttonLabelled(actions, '▶ 运行').length === 1,
    actions === undefined ? 'no .cw-actions' : textOf(actions))
  const optionValues = selects.length === 1
    ? matching(selects[0], (node) => node.tag === 'option').map((node) => String(node.props.value))
    : []
  check('J.4 the select is built from the Host platform list',
    optionValues.join(',') === 'web-mobile,web-desktop,android', optionValues.join(','))
  const tabLabels = matching(tree, (node) => propIs(node, 'className', 'cw-tabs'))
    .flatMap((row) => row.children)
    .map((node) => collectText(node.children, []).join(''))
  check('J.5 the tabs are 参数 and 资源 — only now, because a project is selected',
    tabLabels.join(',') === '参数,资源', tabLabels.join(','))
  check('J.6 the environment card is gone (healthy) and the status bar is there',
    !hasClass(tree, 'cw-envbody') && hasClass(tree, 'cw-status'))
  check('J.7 no picker while not switching',
    !hasClass(tree, 'cw-pick-strip') && !hasClass(tree, 'cw-pick'))
  const switched = await clickAndSettle(buttonLabelled(tree, '切换')[0], result)
  check('J.8 切换 opens the picker strip under the title row and reads 收起',
    hasClass(switched, 'cw-pick-strip') && buttonLabelled(switched, '收起').length === 1,
    `strip=${hasClass(switched, 'cw-pick-strip')}`)
  const closed = await clickAndSettle(buttonLabelled(switched, '收起')[0], result)
  check('J.9 收起 closes the strip', !hasClass(closed, 'cw-pick-strip'))

  // D3：平台是会话级设置，选了即生效；参数页里不再有它。
  const before = await settle(result.runtime)
  const select = matching(before, (node) => node.tag === 'select')[0]
  await select.props.onChange({ target: { value: 'android' } })
  await settle(result.runtime)
  check('J.10 changing the platform saves it at once: POST /settings { platform }',
    JSON.stringify(postsTo(result, '/settings')) === JSON.stringify([{ method: 'POST', body: { platform: 'android' } }]),
    JSON.stringify(postsTo(result, '/settings')))
  check('J.11 the 参数 tab has no platform select of its own (the one select is the action row)',
    matching(before, (node) => node.tag === 'select').length === 1
      && textOf(before).includes('设计分辨率'),
    `selects=${matching(before, (node) => node.tag === 'select').length}`)

  // 构建只构建：POST /build → 轮询 → 已构建，不起预览。
  const built = await renderTab(srcSource, projectState(), {
    buildAnswer: { taskId: SETTLED.taskId, phase: 'running', platform: 'web-mobile' },
    statusAnswer: { task: SETTLED },
  })
  const builtTree = await clickAndSettle(buttonLabelled(built.tree, '构建')[0], built)
  check('J.12 构建 builds without a preview: POST /build, polled to success, no /preview call',
    JSON.stringify(postsTo(built, '/build')) === JSON.stringify([{ method: 'POST', body: {} }])
      && postsTo(built, '/preview').length === 0 && !hasClass(builtTree, 'cw-frame')
      && textOf(builtTree).includes('构建成功'),
    `${JSON.stringify(postsTo(built, '/build'))} preview=${postsTo(built, '/preview').length}`)

  // 取消：POST /build/cancel，动作区回到空闲。
  const cancelling = await renderTab(srcSource, projectState(), {
    buildAnswer: { taskId: 'build-2', phase: 'running', platform: 'web-mobile' },
    statusAnswer: { task: { taskId: 'build-2', phase: 'running' } },
  })
  const progress = await clickAndSettle(buttonLabelled(cancelling.tree, '构建')[0], cancelling)
  check('J.13a while building the bar shows the progress line and no run button',
    buttonLabelled(progress, '取消').length === 1 && buttonLabelled(progress, '▶ 运行').length === 0
      && textOf(progress).includes('构建中'))
  const progressRow = matching(progress, (node) => propIs(node, 'className', 'cw-runline'))[0]
  check('J.13c the progress line is one flex row whose first child is its own status dot',
    matching(progress, (node) => propIs(node, 'className', 'cw-runline')).length === 1
      && progressRow !== undefined && progressRow.children[0] !== undefined
      && propIs(progressRow.children[0], 'className', 'cw-dot cw-dot-building'),
    `rows=${matching(progress, (node) => propIs(node, 'className', 'cw-runline')).length}`)
  const cancelledTree = await clickAndSettle(buttonLabelled(progress, '取消')[0], cancelling)
  check('J.13b 取消 posts /build/cancel with the task id and returns the bar to idle',
    JSON.stringify(postsTo(cancelling, '/build/cancel')) === JSON.stringify([
      { method: 'POST', body: { taskId: 'build-2' } },
    ]) && buttonLabelled(cancelledTree, '▶ 运行').length === 1 && !textOf(cancelledTree).includes('构建中'),
    JSON.stringify(postsTo(cancelling, '/build/cancel')))

  // 开关关着：即使已经选了项目，动作区和 tab 也不画。
  const offProject = await renderTab(srcSource, withTools(projectState(), toolsView()))
  check('J.14 the switch off hides the action bar and the tabs even with a project selected',
    offProject.failure === null && !hasClass(offProject.tree, 'cw-topbar') && !hasClass(offProject.tree, 'cw-tabs')
      && !textOf(offProject.tree).includes('MyGame'),
    textOf(offProject.tree).slice(0, 160))

  // Host 的英文诊断串折叠在「详情」里：无项目卡默认只有一句中文结论。
  const explained = await renderTab(srcSource, withTools(healthyEnvironmentState(), toolsOn()), {
    projectsAnswer: {
      projects: [], root: null, rootSource: 'session', truncated: false,
      reason: 'no Cocos project found under E:/work/game-a (searched 3 levels)',
    },
  })
  const details = matching(explained.tree, (node) => node.tag === 'details')
    .map((node) => collectText(node.children, []).join(''))
  check('J.15 the English reason is folded into a details block, next to the one-line Chinese summary',
    explained.failure === null && textOf(explained.tree).includes('工作区里没有找到 Cocos 项目')
      && details.some((text) => text.startsWith('详情') && text.includes('searched 3 levels')),
    details.join(' | ').slice(0, 200))

  // 工作区解析不出来：开关开不了，关闭态的安装按钮要做的第一件事就是开开关，所以它也禁用，
  // 悬浮提示就是 Host 给的原因。
  const blockedInstall = await renderTab(srcSource, withTools(missingEnvironmentState(),
    { enabled: false, workspace: null, cwd: null, source: 'config', persisted: true, reason: 'No session has the id "x".' }))
  const installButton = installButtons(blockedInstall.tree)[0]
  check('J.16 an unresolvable workspace disables the install button too, with the Host\'s reason as its tooltip',
    blockedInstall.failure === null && installButton !== undefined && installButton.props.disabled === true
      && installButton.props.title === 'No session has the id "x".'
      && installButtonText(blockedInstall.tree) === '让 agent 安装环境',
    `label=${String(installButtonText(blockedInstall.tree))} title=${String(installButton && installButton.props.title)}`)

  // 环境缺件但已经选了项目：环境卡排在动作区上面，构建 / 运行先禁用（点了也是失败）。
  const broken = projectState()
  broken.engine = { version: null, path: null }
  broken.cli = { version: null, path: null }
  const brokenRender = await renderTab(srcSource, broken)
  const order = nodesOf(brokenRender.tree)
  const envAt = order.findIndex((node) => typeof node.props.className === 'string'
    && node.props.className.split(/\s+/).includes('cw-envbody'))
  const barAt = order.findIndex((node) => propIs(node, 'className', 'cw-topbar'))
  const runButton = buttonLabelled(brokenRender.tree, '▶ 运行')[0]
  const buildButton = buttonLabelled(brokenRender.tree, '构建')[0]
  check('J.17 environment missing with a project selected: the environment card sits above the action bar, and 构建 / ▶ 运行 are disabled',
    brokenRender.failure === null && envAt !== -1 && barAt !== -1 && envAt < barAt
      && installButtons(brokenRender.tree).length === 1
      && runButton !== undefined && runButton.props.disabled === true
      && buildButton !== undefined && buildButton.props.disabled === true
      && String(buildButton.props.title).includes('安装环境'),
    `env@${envAt} bar@${barAt} run disabled=${String(runButton && runButton.props.disabled)}`)

  // 换项目时预览在跑：旧项目的预览被收掉，面板回到空闲；否则标题换了、iframe 还是旧项目。
  const other = Object.assign(projectState(), { project: 'E:/work/game-a/Other', projectName: 'Other' })
  const swapping = await renderTab(srcSource, projectState(), {
    runAnswer: READY,
    projectsAnswer: {
      projects: [{ name: 'Other', path: 'E:/work/game-a/Other', version: '4.0.0' }],
      root: null, rootSource: 'session', truncated: false, reason: null,
    },
    projectAnswer: other,
  })
  const withPreview = await clickAndSettle(buttonLabelled(swapping.tree, '▶ 运行')[0], swapping)
  const withStrip = await clickAndSettle(buttonLabelled(withPreview, '切换')[0], swapping)
  const row = matching(withStrip, (node) => propIs(node, 'data-project-path', 'E:/work/game-a/Other'))[0]
  const swapped = row === undefined ? null : await clickAndSettle(row, swapping)
  check('J.18 switching to another project while the preview runs stops the old preview',
    swapped !== null && !hasClass(swapped, 'cw-frame') && textOf(swapped).includes('Other')
      && JSON.stringify(postsTo(swapping, '/preview/stop')) === JSON.stringify([{ method: 'POST', body: {} }]),
    `frame=${swapped === null ? 'no row' : hasClass(swapped, 'cw-frame')} `
    + `stop=${JSON.stringify(postsTo(swapping, '/preview/stop'))}`)
}

// ---------------------------------------------------------------------------
// Summary.
// ---------------------------------------------------------------------------

const failed = checks.filter((entry) => !entry.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`)
if (failed.length > 0) {
  for (const entry of failed) console.log(`  FAILED: ${entry.label}`)
  process.exitCode = 1
}
if (skips.length > 0) {
  console.log(`${skips.length} check(s) SKIPPED — not counted as passed:`)
  for (const entry of skips) console.log(`  SKIP: ${entry.label} — ${entry.reason}`)
}
