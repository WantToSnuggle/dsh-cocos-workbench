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
 * `createElement`, `useState`, `useEffect`, `useCallback`, `useMemo`, `useRef`
 * and `Component`) plus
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

// Every runtime ever created. A component's effect cleanups live in its hook
// slots, and nothing calls them when a render finishes — React would unmount
// the tree, this stand-in does not. Without an explicit release the polling
// intervals pile up and hold the process open after the last check.
const ALL_RUNTIMES = []

/** Run every effect cleanup this runtime collected, newest render first. */
function releaseRuntime(runtime) {
  const entries = [...runtime.instances.values()].reverse()
  for (const entry of entries) {
    // Function components keep their cleanups in hook slots; class components
    // are `{ kind: 'class', instance }` and have no hook array at all.
    if (entry === null || typeof entry !== 'object' || !Array.isArray(entry.hooks)) continue
    for (const slot of entry.hooks) {
      if (slot !== null && typeof slot === 'object' && typeof slot.cleanup === 'function') {
        try {
          slot.cleanup()
        } catch {
          // 卸载时的清理抛错不该让已经通过的断言失败。
        }
        slot.cleanup = null
      }
    }
  }
}

/** Release every runtime this script created. */
/** 每次 `bootPlugin` 的监听表，收尾时断言它们都被摘干净了。 */
const ALL_LISTENERS = []

function releaseAllRuntimes() {
  for (const runtime of ALL_RUNTIMES.splice(0, ALL_RUNTIMES.length)) releaseRuntime(runtime)
}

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

// 文档页用 useMemo 缓存「把整篇切成块」的结果：切块要遍历全文，
// 几万字的文档每帧切一遍会明显卡。语义与 React 一致——依赖不变就复用上次的值。
function useMemo(factory, deps) {
  const instance = currentFunctionInstance('useMemo')
  const index = instance.hookIndex
  instance.hookIndex += 1
  const previous = instance.hooks[index]
  if (previous !== undefined && depsEqual(previous.deps, deps)) return previous.value
  const value = factory()
  instance.hooks[index] = { kind: 'memo', deps: deps === undefined ? undefined : deps.slice(), value }
  return value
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

const ReactStub = { createElement, useState, useEffect, useCallback, useMemo, useRef, Component }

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

/**
 * `.cw-root` 下第一个真正承载内容的孩子：用来断言「谁画在最上面」。
 *
 * 根节点下面多了一层 `.cw-agent-chrome`（试玩锁定时的遮罩只盖这一层，不盖预览
 * iframe），直接取 children[0] 会拿到那个包裹层，它本身不挂 `data-cw-tools`。
 * 所以包裹层要被穿透一次——断言问的始终是「开关区是不是第一个内容」，
 * 不关心包裹层是否存在。包裹层里可能有 null 占位（槽位 0 没有会话时），一并跳过。
 */
function firstElementChild(tree, className) {
  const parents = matching(tree, (node) => propIs(node, 'className', className))
  if (parents.length === 0) return null
  let node = parents[0]
  // 最多穿透两层，防止坏树里死循环。
  for (let depth = 0; depth < 2 && node !== null; depth++) {
    const children = Array.isArray(node.children) ? node.children.filter((child) => child !== null && child !== undefined) : []
    if (children.length === 0) return null
    const head = children[0]
    if (propIs(head, 'className', 'cw-agent-chrome')) { node = head; continue }
    return head
  }
  return null
}

const switchBars = (tree) => matching(tree, (node) => typeof node.props['data-cw-tools'] === 'string')
const switches = (tree) => matching(tree, (node) => node.props.role === 'switch')
const alerts = (tree) => matching(tree, (node) => node.props.role === 'alert')

const stateCalls = (rendered) => rendered.fetchStub.calls
  .filter((call) => call.startsWith(ROUTE_PREFIX + '/state'))

/**
 * 发往某条路由的 POST：方法与请求体。「发了什么」正是开关和运行那几组要证明的东西。
 *
 * 比的是路径而不是整条 URL：面板会给每条请求补上 `sid`（`api()` 里统一加），
 * 而查询串属于「这条请求属于哪个工作区」，各组要断言的仍是路径与请求体。
 */
const postsTo = (rendered, path) => rendered.fetchStub.requests
  .filter((entry) => entry.url.split('?')[0] === ROUTE_PREFIX + path && entry.init !== undefined && entry.init.method === 'POST')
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
  /**
   * 文档页列表的可变副本。
   *
   * 桩默认回一份固定列表，但 `/docs/copy` 之后页面会重拉列表——真实服务端那时
   * 已经多了一行。桩若不变，「连续粘贴两次得到两个不同名字」就永远测不出来
   * （第二次仍按旧列表算，撞在同一个名字上）。
   */
  let docsListing = options.docsListing === undefined
    ? { dir: 'game-design', exists: true, entries: [{ name: '设计文档.md', size: 6, mtimeMs: 0 }] }
    : options.docsListing
  /** 还要抛掉几次 `/build/status`。 */
  let statusFailuresLeft = options.statusFailures ?? 0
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
    // runRefuses 让 /run 回一个业务错误，用来和项目错误同时出现在面板上。
    if (target.startsWith(ROUTE_PREFIX + '/run')) {
      if (options.runRefuses === true) {
        return refused(409, 'run.build-failed', 'The current project failed to build.',
          'Read the build log, fix the first error, then run again.')
      }
      return answered(options.runAnswer === undefined ? {} : options.runAnswer)
    }
    if (target.startsWith(ROUTE_PREFIX + '/build/status')) {
      // 前 N 次像网络错误一样直接抛掉，用来证明「请求失败 ≠ 构建失败」。
      if (statusFailuresLeft > 0) {
        statusFailuresLeft -= 1
        throw new Error('fetch failed: status blip')
      }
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
    // 原生目录选择器（方案A）：默认模拟「本机宿主，用户取消」——回 supported:true、path:null。
    // 用例可以用 pickFolderAnswer 换成「选中了某个路径」或「宿主不支持，退回应用内弹窗」。
    if (target.startsWith(ROUTE_PREFIX + '/project/pick-folder')) {
      return answered(options.pickFolderAnswer === undefined
        ? { supported: true, path: null }
        : options.pickFolderAnswer)
    }
    // 应用内目录浏览（回退路径）：默认回一份「本会话没有工作区」的说明，用例可换掉。
    if (target.startsWith(ROUTE_PREFIX + '/project/browse')) {
      return answered(options.browseAnswer === undefined
        ? { root: null, path: null, parent: null, dirs: [], reason: '本会话没有可用的工作区目录。' }
        : options.browseAnswer)
    }
    // `/projects` 在前面已经接走，这里只剩 POST /project：它回的是新的 /state，之后的
    // `/state` 也要说同一件事（真实 Host 读的是它刚记下的选择）。
    if (target.startsWith(ROUTE_PREFIX + '/project')) {
      if (options.projectRefuses === true) {
        return refused(400, 'project.invalid', 'E:/work/not-a-project is not a Cocos project.',
          'Pick the folder that contains package.json with a creator.version field.')
      }
      current = Object.assign({}, current, options.projectAnswer === undefined ? {} : options.projectAnswer)
      return answered(current)
    }
    if (target.startsWith(ROUTE_PREFIX + '/settings')) {
      return answered({ readOnly: null, editable: null, envDefaults: null })
    }
    if (target.startsWith(ROUTE_PREFIX + '/assets')) return answered({ path: '', entries: [] })
    // 场景页：列表与树。默认给一份「两个根、一个未激活、一个带贴图」的场景，
    // 场景页的每条断言都从这份载荷出发；个别用例用 options 换掉它。
    if (target.startsWith(ROUTE_PREFIX + '/scene/select')) return answered({ path: 'assets/Main.scene' })
    if (target.startsWith(ROUTE_PREFIX + '/scene/tree')) {
      // 读一个不存在的场景：页面要画错误条，而不是停在「加载中…」。
      if (options.sceneTreeFails === true) {
        return refused(404, 'assets.not-found', 'assets/scenes/Battle.scene does not exist.',
          'Pick another scene from the dropdown.')
      }
      return answered(options.sceneTree === undefined ? SCENE_TREE : options.sceneTree)
    }
    if (target.startsWith(ROUTE_PREFIX + '/scene/list')) {
      return answered(options.sceneList === undefined ? SCENE_LIST : options.sceneList)
    }
    // 文档页：列表回空目录，单文件回空文档。不给这一条的话，切到「文档」页的用例
    // 会拿到 `{}` 然后对着 `undefined.exists` 崩掉——桩要覆盖页面真会发的每个请求。
    if (target.startsWith(ROUTE_PREFIX + '/docs/file')) {
      // 写盘那一路要能自己指定「保存后回什么」，读的那一路用默认正文。
      if (init !== undefined && init.method === 'POST') {
        let body = {}
        try { body = JSON.parse(init.body) || {} } catch { body = {} }
        return answered({ name: body.name, size: String(body.content ?? '').length, backupPath: null })
      }
      // `options.docsContent` 让某一组换成自己造的正文：胶囊坐标是按行号算的，
      // 默认那 6 个字符只有一行，验不出「跟着选区往下走」。
      const body = options.docsContent === undefined ? '# 标题\n' : options.docsContent
      return answered({ name: '设计文档.md', content: body, size: body.length, mtimeMs: 0 })
    }
    if (target.startsWith(ROUTE_PREFIX + '/docs/create')
      || target.startsWith(ROUTE_PREFIX + '/docs/delete')
      || target.startsWith(ROUTE_PREFIX + '/docs/rename')
      || target.startsWith(ROUTE_PREFIX + '/docs/copy')) {
      if (options.docsRefuses === true) {
        return refused(409, 'docs.exists', '设计文档.md already exists.', 'Pick another name.')
      }
      // 写成功的三条都把结果反映到列表里：页面随后会重拉列表，桩不回新行的话
      // 「粘贴两次得到两个名字」这类断言只能测到旧列表算出来的同一个答案。
      let body = {}
      try { body = JSON.parse(init && init.body) || {} } catch { body = {} }
      if (target.includes('/docs/rename')) {
        docsListing = Object.assign({}, docsListing, {
          entries: docsListing.entries.map((entry) => (entry.name === body.from
            ? Object.assign({}, entry, { name: body.to })
            : entry)),
        })
      } else if (target.includes('/docs/create') || target.includes('/docs/copy')) {
        docsListing = Object.assign({}, docsListing, {
          entries: docsListing.entries.concat([{ name: body.to === undefined ? body.name : body.to, size: 6, mtimeMs: 0 }]),
        })
      } else {
        docsListing = Object.assign({}, docsListing, {
          entries: docsListing.entries.filter((entry) => entry.name !== body.name),
        })
      }
      return answered({})
    }
    // 目录自建端点。页面在 `exists:false` 时会自己发这一条，回的是建完之后的列表：
    // 目录在、但里面还是空的。`options.docsEnsureFails` 让它失败，验兜底那条路。
    if (target.startsWith(ROUTE_PREFIX + '/docs/ensure')) {
      if (options.docsEnsureFails === true) {
        return refused(500, 'docs.write-failed', 'Cannot create game-design/.', 'Check folder permissions for the project root.')
      }
      return answered({ dir: 'game-design', exists: true, entries: [] })
    }
    if (target.startsWith(ROUTE_PREFIX + '/docs')) {
      // 默认给一份文档：`exists: true` 且列表非空，页面才会画出左列的条目，
      // 用例才有东西可点。`options.docsListing` 可以让某一组换掉这个形状。
      return answered(docsListing)
    }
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
  // 事件监听也记一笔：文档页会在 `document` 上挂 Ctrl+S、在 `window` 上挂
  // beforeunload，两者都必须能挂上、也必须能被摘掉，否则「切走标签页」就是
  // 一次泄漏。真实浏览器里这两个方法本来就在，桩缺了只能算桩不全。
  const windowListeners = []
  const documentListeners = []
  const listenOn = (into) => ({
    addEventListener(type, handler) { into.push({ type, handler }) },
    removeEventListener(type, handler) {
      const at = into.findIndex((entry) => entry.type === type && entry.handler === handler)
      if (at >= 0) into.splice(at, 1)
    },
  })
  // `options.layout` 提供时给 window 装一个假的 getComputedStyle，返回固定的
  // 行高/内边距/字号。胶囊的坐标是靠这些值算出来的，桩缺了就只能验证「胶囊在
  // 不在」，验证不了「在选中文字的下方」。默认不装：没这个选项的用例行为不变。
  //
  // `options.selection` 提供时给 window 装 `getSelection()`。预览模式的选区只能
  // 从真实 DOM Selection 读，桩缺了这条路径就整条走不到（永远返回空选区）。
  const windowStub = Object.assign(
    { __ModuleLoader__: { load(spec) { loaded.push(spec) } } },
    options.layout === undefined ? {} : { getComputedStyle: () => options.layout },
    options.selection === undefined ? {} : { getSelection: () => options.selection },
    listenOn(windowListeners),
  )
  const documentStub = Object.assign({
    head: { appendChild() {} },
    getElementById() { return null },
    createElement() { return { setAttribute() {}, textContent: '' } },
  }, listenOn(documentListeners))
  const requireStub = (id) => {
    if (id === 'react') return ReactStub
    throw new Error(`unexpected require(${id})`)
  }
  ALL_LISTENERS.push({ window: windowListeners, document: documentListeners })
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
    // 宿主的可选服务：真实宿主没提供 timer 时 `ctx.get('timer')` 就是 undefined。
    get(name) { return name === 'timer' && options.hostTimer !== undefined ? options.hostTimer : null },
  }
  exports.apply(context)
  if (captured.tabBody === null) throw new Error('the plugin registered no tab body')
  return { captured, fetchStub, windowListeners, documentListeners }
}

/**
 * Render one workbench tab body to completion, with the standard session props
 * the host would supply. `useInput`/`useConversation` are the strict contract —
 * omitting them here would make this whole script unable to reproduce the bug.
 */
async function renderTab(source, statePayload, options) {
  const settings = options === undefined ? {} : options
  const { captured, fetchStub, windowListeners, documentListeners } = bootPlugin(source, statePayload, settings)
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
  ALL_RUNTIMES.push(runtime)
  let failure = null
  let tree = null
  try {
    tree = await settle(runtime)
  } catch (error) {
    failure = error
  } finally {
    CURRENT_RUNTIME = null
  }
  return { tree, failure, runtime, fetchStub, inputState, windowListeners, documentListeners }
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

/**
 * 一份场景列表，形状与 `GET /scene/list` 的载荷一致（见 src/workbench/scene.ts 的
 * `SceneList`）。`selected` 故意指向**第二个**场景：种子若写错成「列表第一个」，
 * L.2 立刻会红——这条正是验收第 7 条「刷新后还在」在客户端那一半。
 */
const SCENE_LIST = {
  root: 'E:/work/game-a/MyGame',
  selected: 'assets/scenes/Battle.scene',
  truncated: false,
  scenes: [
    { name: 'Main', path: 'assets/Main.scene', dir: '', mtimeMs: 1765000000000 },
    { name: 'Battle', path: 'assets/scenes/Battle.scene', dir: 'scenes', mtimeMs: 1765000000001 },
  ],
}

/**
 * 一份节点树，形状与 `GET /scene/tree` 的载荷一致（见 `SceneTree`）。
 *
 * 特意把四种要画的东西各放一个：两个并列根（不是把 Canvas 编成假根）、一棵两层
 * 子树、一个 `active:false` 的节点、一个带贴图的节点。`Hidden` 挂 5 个可见组件
 * 加 1 个 `cc.UITransform`——「+N」必须数 1 而不是 2，否则几乎每个 UI 节点都会
 * 挂一个毫无意义的角标。
 */
const SCENE_TREE = {
  path: 'assets/scenes/Battle.scene',
  kind: 'scene',
  mtimeMs: 1765000000001,
  sizeBytes: 4096,
  nodeCount: 4,
  truncated: false,
  roots: [
    {
      name: 'Main Camera',
      active: true,
      components: [{ type: 'cc.Camera', enabled: true }],
      children: [],
    },
    {
      name: 'Canvas',
      active: true,
      components: [{ type: 'cc.UITransform', enabled: true }, { type: 'cc.Canvas', enabled: true }],
      children: [
        {
          name: 'Title',
          active: true,
          components: [{ type: 'cc.UITransform', enabled: true }, { type: 'cc.Label', enabled: true }],
          thumbnail: 'assets/textures/title.png',
          children: [],
        },
        {
          name: 'Hidden',
          active: false,
          components: [
            { type: 'cc.Sprite', enabled: true },
            { type: 'cc.Button', enabled: false },
            { type: 'cc.Label', enabled: true },
            { type: 'cc.Animation', enabled: true },
            { type: 'cc.Mask', enabled: true },
            { type: 'cc.UITransform', enabled: true },
          ],
          children: [],
        },
      ],
    },
  ],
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
  check('A.6 the switch being off means no project chrome: no project dropdown, no tabs, no picker, no run button, no phone shell',
    !hasClass(tree, 'cw-proj') && !hasClass(tree, 'cw-tabs') && !hasClass(tree, 'cw-pick') && !hasClass(tree, 'cw-idle')
      && buttonLabelled(tree, '运行').length === 0,
    `cw-proj=${hasClass(tree, 'cw-proj')} cw-tabs=${hasClass(tree, 'cw-tabs')} cw-pick=${hasClass(tree, 'cw-pick')}`)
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
  // 「创建项目」和「▶ 运行」必须是同一档主 CTA（品牌色 `cw-btn-run`），
  // 「选择文件夹…」退到次要档（`cw-btn-secondary`）。两个都实底就分不出主次，
  // 所以这里按类名逐条钉住，而不是只看文字在不在。
  const createBtn = createButtons(result.tree)[0]
  const pickBtn = matching(result.tree, (node) => node.tag === 'button'
    && typeof node.props.className === 'string'
    && node.props.className.split(/\s+/).includes('cw-btn-secondary'))[0]
  check('B.3a 创建项目 carries the same primary CTA class as 运行',
    createBtn !== undefined
      && JSON.stringify(createBtn.props.className.split(/\s+/).sort())
        === JSON.stringify(['cw-btn', 'cw-btn-primary', 'cw-btn-run']),
    `class=${createBtn === undefined ? 'none' : JSON.stringify(createBtn.props.className)}`)
  check('B.3b 选择文件夹… uses the secondary button style',
    pickBtn !== undefined
      && pickBtn.props.className.split(/\s+/).includes('cw-btn')
      && !pickBtn.props.className.split(/\s+/).includes('cw-btn-primary')
      && !pickBtn.props.className.split(/\s+/).includes('cw-btn-run'),
    `class=${pickBtn === undefined ? 'none' : JSON.stringify(pickBtn.props.className)}`)
  // 次要按钮必须是「同色描边 + 同色文字 + 同色淡底」，与 `.cw-btn-run` 的形态对称、只换语义色。
  // 之前写成 `border-l1` 灰色描边，深色下 rgba(255,255,255,.06) 几乎不可见，等于没有次要档。
  const secRule = srcSource.match(/\.cw-btn-secondary \{([^}]*)\}/)
  const secCss = secRule === null ? '' : secRule[1]
  check('B.3c .cw-btn-secondary paints border, text and fill from one semantic colour',
    secCss.includes('--cw-secondary-color: var(--dsw-alias-state-idle-primary')
      && /border-color: color-mix\(in srgb, var\(--cw-secondary-color\)/.test(secCss)
      && /color: var\(--cw-secondary-color\)/.test(secCss)
      && /background: color-mix\(in srgb, var\(--cw-secondary-color\)/.test(secCss),
    secCss === '' ? 'rule not found' : secCss.trim().slice(0, 200))
  check('B.5 no 未检测到 wording on the healthy path', !text.includes('未检测到'))
  check('B.6 the resolved versions are shown, and the environment card is not repeated',
    text.includes('3.8.6') && text.includes('1.0.2') && !hasClass(result.tree, 'cw-envbody'))

  // 关闭态 + 环境完整：只有一张环境卡，没有安装按钮——没有东西可装。
  const off = await renderTab(srcSource, withTools(healthyEnvironmentState(), toolsView()))
  const offText = textOf(off.tree)
  check('B.8 switch off + healthy: the environment card is the whole body, with no install button',
    off.failure === null && hasClass(off.tree, 'cw-envbody') && installButtons(off.tree).length === 0
      && offText.includes('3.8.6') && !hasClass(off.tree, 'cw-proj') && !offText.includes('未选择项目'),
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
      && !hasClass(legacy.tree, 'cw-proj') && !hasClass(legacy.tree, 'cw-pick'),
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
  // 「游戏」页默认停在第一位：没运行时那一行是运行 → 构建 → 平台 → 方向，正文只有待机手机壳。
  const running = await renderTab(srcSource, projectState(), { runAnswer: READY })
  const idleRows = matching(running.tree, (node) => propIs(node, 'className', 'cw-actions'))
  check('I.17e 游戏页 idle: the row reads 运行 → 构建 → 平台 → 方向 from the left, and the body is only the idle phone shell',
    hasClass(running.tree, 'cw-idle') && !hasClass(running.tree, 'cw-frame') && idleRows.length === 1
      && textOf(idleRows[0]).startsWith('▶ 运行构建平台') && textOf(idleRows[0]).includes('方向')
      && buttonLabelled(running.tree, '停止').length === 0 && buttonLabelled(running.tree, '重新运行').length === 0,
    `rows=${idleRows.length} shell=${hasClass(running.tree, 'cw-idle')} `
    + `text=${idleRows.length > 0 ? textOf(idleRows[0]).slice(0, 60) : ''}`)
  const previewing = await clickAndSettle(buttonLabelled(running.tree, '▶ 运行')[0], running)
  // 「运行」就是实时预览：iframe 固定指向手机壳，没有模式开关，也没有另开标签页的入口。
  // `hasClass` 判断的是整棵子树，会连祖先一起算上，所以这里按节点自己的 class 找。
  const frames = matching(previewing, (node) => node.tag === 'iframe'
    && typeof node.props.className === 'string' && node.props.className.split(/\s+/).includes('cw-frame'))
  const frameSrc = frames.length > 0 ? frames[0].props.src : null
  check('I.17a 运行 with a fresh build opens the live phone shell in place, under the tab row',
    hasClass(previewing, 'cw-frame') && frames.length === 1
      // 壳地址现在带 sid：同一个项目可能同时开着两个会话，两个面板各自嵌一个壳，
      // 都连同一个预览服务器，只有带上 sid 壳才知道哪条试玩指令是自己的。
      && frameSrc === READY.url + '__device/?sid=session-under-test'
      && !hasClass(previewing, 'cw-idle') && hasClass(previewing, 'cw-tabs'),
    `frame=${hasClass(previewing, 'cw-frame')} src=${frameSrc}`)
  const readyRows = matching(previewing, (node) => propIs(node, 'className', 'cw-actions'))
  check('I.17c running: the row is 运行中 / 重新运行 / 停止 — no 返回, no 实时, no 打开预览 (the tab row stays)',
    readyRows.length === 1 && textOf(readyRows[0]).includes('运行中')
      && buttonLabelled(readyRows[0], '重新运行').length === 1 && buttonLabelled(readyRows[0], '停止').length === 1
      && buttonLabelled(previewing, '‹ 返回').length === 0 && buttonLabelled(previewing, '回到预览').length === 0
      && buttonLabelled(previewing, '实时').length === 0 && buttonLabelled(previewing, '打开预览').length === 0,
    readyRows.length > 0 ? textOf(readyRows[0]).slice(0, 100) : 'no .cw-actions')
  const turnedOff = await clickAndSettle(switches(previewing)[0], running)
  check('I.17b turning the switch off while the preview runs stops the preview and hides it',
    JSON.stringify(postsTo(running, '/preview/stop')) === JSON.stringify([{ method: 'POST', body: {} }])
      && switchBars(turnedOff)[0].props['data-cw-tools'] === 'off'
      && !hasClass(turnedOff, 'cw-frame') && !hasClass(turnedOff, 'cw-proj')
      && !hasClass(turnedOff, 'cw-idle') && !hasClass(turnedOff, 'cw-tabs'),
    `${JSON.stringify(postsTo(running, '/preview/stop'))} frame=${hasClass(turnedOff, 'cw-frame')} `
    + `tools=${String(switchBars(turnedOff)[0] && switchBars(turnedOff)[0].props['data-cw-tools'])} `
    + `proj=${hasClass(turnedOff, 'cw-proj')} text=${textOf(turnedOff).slice(0, 120)}`)

  // 方向：选竖屏 → 待机壳转成竖屏；再点运行，手机壳地址带上方向参数。
  const facing = await renderTab(srcSource, projectState(), { runAnswer: READY })
  const shellsOf = (tree) => matching(tree, (node) => propIs(node, 'className', 'cw-idle-phone'))
  const direction = matching(facing.tree, (node) => node.tag === 'select' && propIs(node, 'aria-label', '手机壳方向'))[0]
  const turned = direction === undefined ? null : await (async () => {
    await direction.props.onChange({ target: { value: 'portrait' } })
    return settle(facing.runtime)
  })()
  const facingRun = turned === null ? null : await clickAndSettle(buttonLabelled(turned, '▶ 运行')[0], facing)
  const facingFrame = facingRun === null ? undefined : matching(facingRun, (node) => node.tag === 'iframe')[0]
  const facingSrc = facingFrame === undefined ? null : facingFrame.props.src
  check('I.17f 方向 = 竖屏 turns the idle shell portrait and the run loads the shell with ?orientation=portrait',
    shellsOf(facing.tree).length === 1 && shellsOf(facing.tree)[0].props['data-orientation'] === 'landscape'
      && turned !== null && shellsOf(turned).length === 1 && shellsOf(turned)[0].props['data-orientation'] === 'portrait'
      && facingSrc === READY.url + '__device/?orientation=portrait&sid=session-under-test',
    `before=${String(shellsOf(facing.tree)[0] && shellsOf(facing.tree)[0].props['data-orientation'])} `
    + `after=${turned === null ? 'n/a' : String(shellsOf(turned)[0] && shellsOf(turned)[0].props['data-orientation'])} src=${facingSrc}`)
  // 收尾：停掉这一个预览，否则它的对账定时器会拖住进程。
  if (facingRun !== null) await clickAndSettle(buttonLabelled(facingRun, '停止')[0], facing)

  // 交互：「重新运行」带 force，产物再新鲜也重新构建——不带的话它只是重启预览。
  const rerun = await renderTab(srcSource, projectState(), { runAnswer: READY })
  const live = await clickAndSettle(buttonLabelled(rerun.tree, '▶ 运行')[0], rerun)
  const again = await clickAndSettle(buttonLabelled(live, '重新运行')[0], rerun)
  const runPosts = postsTo(rerun, '/run')
  check('I.18 运行 posts {} and 重新运行 posts { force: true }',
    runPosts.length === 2 && Object.keys(runPosts[0].body).length === 0 && runPosts[1].body.force === true,
    JSON.stringify(runPosts))
  // 收尾：停掉预览。它活着时面板每 2 秒对一次账，不收掉这个进程就不会自己退出。
  // 停止后停在「游戏」页：预览没了，待机手机壳回来。
  const againStopped = await clickAndSettle(buttonLabelled(again, '停止')[0], rerun)
  check('I.17d 停止 returns the 游戏 page to the idle phone shell and stays on the tab',
    hasClass(againStopped, 'cw-idle') && !hasClass(againStopped, 'cw-frame') && hasClass(againStopped, 'cw-tabs')
      && buttonLabelled(againStopped, '▶ 运行').length === 1,
    `shell=${hasClass(againStopped, 'cw-idle')} frame=${hasClass(againStopped, 'cw-frame')}`)
}

// --- J: a selected project, switch on — the merged top bar, the 游戏 row, the platform, the tabs.
{
  console.log('\nJ. a selected project: the top bar, the 游戏 row, the platform and the tabs')
  const result = await renderTab(srcSource, projectState())
  const tree = result.tree
  const first = firstElementChild(tree, 'cw-root')
  check('J.1 the switch is still the first thing drawn, even with a project',
    first !== null && propIs(first, 'data-cw-tools', 'on'),
    first === null ? 'no .cw-root' : String(first.props.className))
  // 顶栏：开关和项目在同一个 `.cw-tools` 行里；项目是一个下拉框，「切换」按钮没有了。
  const topBar = matching(tree, (node) => typeof node.props['data-cw-tools'] === 'string')[0]
  const projectSelect = matching(tree, (node) => node.tag === 'select' && propIs(node, 'aria-label', '项目'))[0]
  const projectOptions = projectSelect === undefined ? [] : matching(projectSelect, (node) => node.tag === 'option')
  check('J.2 the top bar is one row: the switch and 项目： with the project in a dropdown, and no 切换 button',
    topBar !== undefined && hasClass(topBar, 'cw-proj') && projectSelect !== undefined
      && projectSelect.props.value === 'E:/work/game-a/MyGame' && projectSelect.props.title === 'E:/work/game-a/MyGame'
      && collectText(projectOptions[0] === undefined ? [] : projectOptions[0].children, []).join('') === 'MyGame'
      && buttonLabelled(tree, '切换').length === 0 && buttonLabelled(tree, '收起').length === 0,
    topBar === undefined ? 'no top bar' : textOf(topBar))
  check('J.2b the dropdown ends with 选择文件夹… (the host folder picker)',
    projectOptions.length === 2 && projectOptions[1].props.value === '__pick_folder__'
      && collectText(projectOptions[1].children, []).join('') === '选择文件夹…',
    projectOptions.map((node) => String(node.props.value)).join(','))
  // agent 试玩期间的锁定遮罩只盖 `.cw-agent-chrome` 这一层：所有能点的操作都得在里面，
  // 待机手机壳（没有可点的东西）在外面。
  const chrome = matching(tree, (node) => propIs(node, 'className', 'cw-agent-chrome'))[0]
  check('J.2c the project dropdown, the tab row and the 游戏 row sit inside the agent-lock chrome; the idle shell stays outside',
    chrome !== undefined && hasClass(chrome, 'cw-proj') && hasClass(chrome, 'cw-tabs') && hasClass(chrome, 'cw-actions')
      && !hasClass(chrome, 'cw-idle'),
    chrome === undefined ? 'no .cw-agent-chrome' : textOf(chrome).slice(0, 80))
  const actions = matching(tree, (node) => propIs(node, 'className', 'cw-actions'))[0]
  const selects = actions === undefined ? [] : matching(actions, (node) => node.tag === 'select')
  check('J.3 the 游戏 row reads 运行 → 构建 → 平台 → 方向 from the left',
    actions !== undefined && textOf(actions).startsWith('▶ 运行构建平台') && selects.length === 2
      && propIs(selects[0], 'aria-label', '构建平台') && selects[0].props.value === 'web-mobile'
      && propIs(selects[1], 'aria-label', '手机壳方向') && selects[1].props.value === 'landscape'
      && buttonLabelled(actions, '构建').length === 1 && buttonLabelled(actions, '▶ 运行').length === 1,
    actions === undefined ? 'no .cw-actions' : textOf(actions))
  const optionValues = selects.length === 2
    ? matching(selects[0], (node) => node.tag === 'option').map((node) => String(node.props.value))
    : []
  check('J.4 the select is built from the Host platform list',
    optionValues.join(',') === 'web-mobile,web-desktop,android', optionValues.join(','))
  const tabLabels = matching(tree, (node) => propIs(node, 'className', 'cw-tabs'))
    .flatMap((row) => row.children)
    .map((node) => collectText(node.children, []).join(''))
  check('J.5 the tabs are 游戏, 文档, 资源, 场景 and 参数 in that order — only now, because a project is selected',
    tabLabels.join(',') === '游戏,文档,资源,场景,参数', tabLabels.join(','))
  const activeTab = matching(tree, (node) => typeof node.props.className === 'string'
    && node.props.className.split(/\s+/).includes('cw-tab-on'))[0]
  check('J.5b 游戏 is the tab in front: the body is the idle phone shell and nothing else',
    hasClass(tree, 'cw-idle') && !hasClass(tree, 'cw-frame') && !textOf(tree).includes('设计分辨率')
      && activeTab !== undefined && collectText(activeTab.children, []).join('') === '游戏',
    `shell=${hasClass(tree, 'cw-idle')} active=${activeTab === undefined ? 'none' : collectText(activeTab.children, []).join('')}`)
  check('J.6 the environment card is gone (healthy) and the status bar is there',
    !hasClass(tree, 'cw-envbody') && hasClass(tree, 'cw-status'))
  check('J.7 a selected project leaves no picker behind: no strip, no candidate list — the dropdown is the way to switch',
    !hasClass(tree, 'cw-pick-strip') && !hasClass(tree, 'cw-pick') && buttonLabelled(tree, '切换').length === 0)
  // 下拉里选「选择文件夹…」：先请插件宿主弹原生目录选择器（初始目录=当前会话工作区）。
  // 替身默认模拟用户取消：项目不变，不发 POST /project，也不画应用内弹窗。
  await projectSelect.props.onChange({ target: { value: '__pick_folder__' } })
  const afterPick = await settle(result.runtime)
  const pickSelect = matching(afterPick, (node) => node.tag === 'select' && propIs(node, 'aria-label', '项目'))[0]
  const nativePickCalls = result.fetchStub.requests
    .filter((entry) => entry.url.split('?')[0] === ROUTE_PREFIX + '/project/pick-folder'
      && entry.init !== undefined && entry.init.method === 'POST')
  check('J.8 choosing 选择文件夹… asks the Host native folder picker first and keeps the current project when cancelled',
    nativePickCalls.length === 1 && postsTo(result, '/project').length === 0
      && !hasClass(afterPick, 'cw-browse')
      && pickSelect !== undefined && pickSelect.props.value === 'E:/work/game-a/MyGame',
    `pickCalls=${nativePickCalls.length} text=${textOf(afterPick).slice(0, 120)}`)

  // 宿主不支持原生选择器（非 Windows、远程访问、旧宿主）时，同一入口退回应用内目录浏览弹窗，
  // 默认列出当前会话的工作区目录；确认后走同一个 POST /project。
  const fallback = await renderTab(srcSource, projectState(), {
    pickFolderAnswer: { supported: false, path: null },
    browseAnswer: {
      root: 'E:/work/game-a', path: 'E:/work/game-a', parent: 'E:/work',
      dirs: [{ name: 'MyGame', path: 'E:/work/game-a/MyGame', isProject: true }],
    },
  })
  const fallbackSelect = matching(fallback.tree, (node) => node.tag === 'select' && propIs(node, 'aria-label', '项目'))[0]
  await fallbackSelect.props.onChange({ target: { value: '__pick_folder__' } })
  const fallbackTree = await settle(fallback.runtime)
  const browseCall = fallback.fetchStub.calls.filter((call) => call.startsWith(ROUTE_PREFIX + '/project/browse'))
  check('J.8b when the native picker is unavailable 选择文件夹… falls back to the in-app browser rooted at the workspace',
    hasClass(fallbackTree, 'cw-browse') && textOf(fallbackTree).includes('选择项目文件夹')
      && textOf(fallbackTree).includes('MyGame') && textOf(fallbackTree).includes('Cocos 项目')
      && textOf(fallbackTree).includes('工作区：E:/work/game-a')
      && browseCall.length === 1 && browseCall[0].includes('sid=session-under-test'),
    `browse=${JSON.stringify(browseCall)} text=${textOf(fallbackTree).slice(0, 140)}`)
  const fallbackAfterChoose = await clickAndSettle(buttonLabelled(fallbackTree, '选择当前文件夹')[0], fallback)
  check('J.8c confirming in the in-app browser selects that folder through POST /project and closes the dialog',
    JSON.stringify(postsTo(fallback, '/project')) === JSON.stringify([{ method: 'POST', body: { path: 'E:/work/game-a' } }])
      && !hasClass(fallbackAfterChoose, 'cw-browse'),
    `posts=${JSON.stringify(postsTo(fallback, '/project'))} dialog=${hasClass(fallbackAfterChoose, 'cw-browse')}`)

  // 原生选择器选中了一个文件夹：直接走 POST /project，不画应用内弹窗。
  const pickedNative = await renderTab(srcSource, projectState(), {
    pickFolderAnswer: { supported: true, path: 'E:/work/game-b/NewGame' },
  })
  const pickedSelect = matching(pickedNative.tree, (node) => node.tag === 'select' && propIs(node, 'aria-label', '项目'))[0]
  await pickedSelect.props.onChange({ target: { value: '__pick_folder__' } })
  const pickedTree = await settle(pickedNative.runtime)
  check('J.8d a folder chosen in the native picker is applied through POST /project without opening the in-app dialog',
    JSON.stringify(postsTo(pickedNative, '/project')) === JSON.stringify([{ method: 'POST', body: { path: 'E:/work/game-b/NewGame' } }])
      && !hasClass(pickedTree, 'cw-browse'),
    `posts=${JSON.stringify(postsTo(pickedNative, '/project'))} dialog=${hasClass(pickedTree, 'cw-browse')}`)

  // D3：平台是会话级设置，选了即生效；参数页里不再有它。
  const before = await settle(result.runtime)
  const select = matching(before, (node) => node.tag === 'select' && propIs(node, 'aria-label', '构建平台'))[0]
  await select.props.onChange({ target: { value: 'android' } })
  await settle(result.runtime)
  check('J.10 changing the platform saves it at once: POST /settings { platform }',
    JSON.stringify(postsTo(result, '/settings')) === JSON.stringify([{ method: 'POST', body: { platform: 'android' } }]),
    JSON.stringify(postsTo(result, '/settings')))
  // 游戏页那一行跟着游戏页走：切到「参数」，平台和方向两个下拉框都不在了。
  const onParams = await clickAndSettle(buttonLabelled(before, '参数')[0], result)
  check('J.11 the 参数 page has no platform or orientation select of its own (both live on the 游戏 page)',
    !hasClass(onParams, 'cw-idle') && textOf(onParams).includes('设计分辨率')
      && matching(onParams, (node) => node.tag === 'select'
        && (propIs(node, 'aria-label', '构建平台') || propIs(node, 'aria-label', '手机壳方向'))).length === 0
      && buttonLabelled(onParams, '▶ 运行').length === 0 && hasClass(onParams, 'cw-tabs'),
    `selects=${matching(onParams, (node) => node.tag === 'select').length}`)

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
  // 构建是整个面板的事：人切到「参数」页去了，进度行照样要看得见。
  const progressAway = await clickAndSettle(buttonLabelled(progress, '参数')[0], cancelling)
  const progressBack = await clickAndSettle(buttonLabelled(progressAway, '游戏')[0], cancelling)
  check('J.13d the build progress row stays on screen while the user is on another tab',
    hasClass(progressAway, 'cw-runline') && buttonLabelled(progressAway, '取消').length === 1
      && !hasClass(progressAway, 'cw-idle') && hasClass(progressBack, 'cw-runline'),
    `away=${hasClass(progressAway, 'cw-runline')} back=${hasClass(progressBack, 'cw-runline')}`)
  const cancelledTree = await clickAndSettle(buttonLabelled(progress, '取消')[0], cancelling)
  check('J.13b 取消 posts /build/cancel with the task id and returns the bar to idle',
    JSON.stringify(postsTo(cancelling, '/build/cancel')) === JSON.stringify([
      { method: 'POST', body: { taskId: 'build-2' } },
    ]) && buttonLabelled(cancelledTree, '▶ 运行').length === 1 && !textOf(cancelledTree).includes('构建中'),
    JSON.stringify(postsTo(cancelling, '/build/cancel')))

  // /build/status 的请求失败不等于构建失败：连续 3 次都拿不到答复才判失败，中间照样轮询。
  // 轮询节奏是 2 秒一次，所以要等真实的定时器。
  const statusCalls = (rendered) => rendered.fetchStub.calls
    .filter((call) => call.startsWith(ROUTE_PREFIX + '/build/status')).length
  const blipped = await renderTab(srcSource, projectState(), {
    buildAnswer: { taskId: 'build-5', phase: 'running', platform: 'web-mobile' },
    statusAnswer: { task: { taskId: 'build-5', phase: 'running' } },
    statusFailures: 1,
  })
  const blippedTree = await clickAndSettle(buttonLabelled(blipped.tree, '构建')[0], blipped)
  check('J.13e one failed /build/status request does not fail the build',
    statusCalls(blipped) === 1 && textOf(blippedTree).includes('构建中') && buttonLabelled(blippedTree, '取消').length === 1,
    `status calls=${statusCalls(blipped)}`)
  await new Promise((wait) => setTimeout(wait, 3_200))
  const polledTree = await settle(blipped.runtime)
  check('J.13f the panel polls /build/status again after a failed request',
    statusCalls(blipped) >= 2 && textOf(polledTree).includes('构建中') && buttonLabelled(polledTree, '取消').length === 1,
    `status calls=${statusCalls(blipped)}`)
  // 这一组的轮询还会一直跑，收尾时取消掉，免得打扰后面的用例。
  await clickAndSettle(buttonLabelled(polledTree, '取消')[0], blipped)

  const unreachable = await renderTab(srcSource, projectState(), {
    buildAnswer: { taskId: 'build-6', phase: 'running', platform: 'web-mobile' },
    statusFailures: Number.MAX_SAFE_INTEGER,
  })
  await clickAndSettle(buttonLabelled(unreachable.tree, '构建')[0], unreachable)
  await new Promise((wait) => setTimeout(wait, 3_200))
  const stillPending = await settle(unreachable.runtime)
  check('J.13g two consecutive failed /build/status requests still leave the build pending',
    statusCalls(unreachable) === 2 && textOf(stillPending).includes('构建中') && buttonLabelled(stillPending, '取消').length === 1,
    `status calls=${statusCalls(unreachable)}`)
  await new Promise((wait) => setTimeout(wait, 3_600))
  const givenUp = await settle(unreachable.runtime)
  check('J.13h three consecutive failed /build/status requests fail the build and stop polling',
    statusCalls(unreachable) === 3 && !textOf(givenUp).includes('构建中') && buttonLabelled(givenUp, '取消').length === 0
      && textOf(givenUp).includes('gave up after 3 consecutive /build/status failures'),
    `status calls=${statusCalls(unreachable)} ${textOf(givenUp).slice(0, 160)}`)

  // 定时器适配层：宿主有 timer 服务（`ctx.get('timer')`），面板的轮询就挂在它上面；没有时
  // 回落到全局定时器。两种句柄不一样，这里分别数宿主服务和全局函数各被叫了几次。
  const timerHost = { intervals: 0, timeouts: 0 }
  const viaHost = await renderTab(srcSource, withTools(projectState(), toolsOn()), {
    hostTimer: {
      timeout(fn, ms) { timerHost.timeouts += 1; const handle = setTimeout(fn, ms); return () => clearTimeout(handle) },
      interval(fn, ms) {
        timerHost.intervals += 1
        const handle = setInterval(fn, ms)
        if (typeof handle.unref === 'function') handle.unref()
        return () => clearInterval(handle)
      },
    },
  })
  check('J.13i with a host timer service the panel schedules its timers through it',
    viaHost.failure === null && timerHost.intervals >= 1 && timerHost.timeouts === 0,
    `host intervals=${timerHost.intervals} timeouts=${timerHost.timeouts}`)
  const realSetInterval = globalThis.setInterval
  let globalIntervals = 0
  globalThis.setInterval = (...args) => { globalIntervals += 1; return realSetInterval(...args) }
  let viaGlobal = null
  try {
    viaGlobal = await renderTab(srcSource, withTools(projectState(), toolsOn()))
  } finally {
    globalThis.setInterval = realSetInterval
  }
  check('J.13j without a host timer service the panel falls back to the global timers',
    viaGlobal !== null && viaGlobal.failure === null && globalIntervals >= 1,
    `global intervals=${globalIntervals}`)

  // 开关关着：即使已经选了项目，项目下拉框、tab、游戏页和待机手机壳也都不画。
  const offProject = await renderTab(srcSource, withTools(projectState(), toolsView()))
  check('J.14 the switch off hides the 游戏 row, the tabs and the project dropdown even with a project selected',
    offProject.failure === null && !hasClass(offProject.tree, 'cw-proj') && !hasClass(offProject.tree, 'cw-tabs')
      && !hasClass(offProject.tree, 'cw-actions') && !hasClass(offProject.tree, 'cw-idle')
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

  // 环境缺件但已经选了项目：环境卡排在「游戏」页那一行上面（运行按钮在那里），构建 / 运行
  // 先禁用（点了也是失败）。
  const broken = projectState()
  broken.engine = { version: null, path: null }
  broken.cli = { version: null, path: null }
  const brokenRender = await renderTab(srcSource, broken)
  const order = nodesOf(brokenRender.tree)
  const envAt = order.findIndex((node) => typeof node.props.className === 'string'
    && node.props.className.split(/\s+/).includes('cw-envbody'))
  const barAt = order.findIndex((node) => propIs(node, 'className', 'cw-actions'))
  const runButton = buttonLabelled(brokenRender.tree, '▶ 运行')[0]
  const buildButton = buttonLabelled(brokenRender.tree, '构建')[0]
  check('J.17 environment missing with a project selected: the environment card sits above the action bar, and 构建 / ▶ 运行 are disabled',
    brokenRender.failure === null && envAt !== -1 && barAt !== -1 && envAt < barAt
      && installButtons(brokenRender.tree).length === 1
      && runButton !== undefined && runButton.props.disabled === true
      && buildButton !== undefined && buildButton.props.disabled === true
      && String(buildButton.props.title).includes('安装环境'),
    `env@${envAt} bar@${barAt} run disabled=${String(runButton && runButton.props.disabled)}`)

  // 换项目时预览在跑：旧项目的预览被收掉，面板回到空闲；否则项目换了、iframe 还是旧项目。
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
  // 换项目走顶栏的下拉框：选另一个候选 → POST /project?sid=… { path }。
  const dropdown = matching(withPreview, (node) => node.tag === 'select' && propIs(node, 'aria-label', '项目'))[0]
  const swapped = dropdown === undefined ? null : await (async () => {
    await dropdown.props.onChange({ target: { value: 'E:/work/game-a/Other' } })
    return settle(swapping.runtime)
  })()
  const projectPosts = swapping.fetchStub.requests
    .filter((entry) => entry.url.startsWith(ROUTE_PREFIX + '/project') && entry.init !== undefined && entry.init.method === 'POST')
    .map((entry) => JSON.parse(entry.init.body))
  check('J.18 switching to another project while the preview runs stops the old preview',
    swapped !== null && !hasClass(swapped, 'cw-frame') && hasClass(swapped, 'cw-idle') && textOf(swapped).includes('Other')
      && JSON.stringify(projectPosts) === JSON.stringify([{ path: 'E:/work/game-a/Other' }])
      && JSON.stringify(postsTo(swapping, '/preview/stop')) === JSON.stringify([{ method: 'POST', body: {} }]),
    `frame=${swapped === null ? 'no dropdown' : hasClass(swapped, 'cw-frame')} `
    + `project=${JSON.stringify(projectPosts)} stop=${JSON.stringify(postsTo(swapping, '/preview/stop'))}`)

  // 没有会话时点运行：错误条画在「游戏」页上方（那一页的正文是手机壳，没地方放）。
  const noSession = await renderTab(srcSource, projectState(), { sid: null })
  const refused = await clickAndSettle(buttonLabelled(noSession.tree, '▶ 运行')[0], noSession)
  const refusedAlerts = matching(refused, (node) => node.props.role === 'alert')
  check('J.19 a refused run shows its error above the 游戏 page and leaves the idle shell in place',
    hasClass(refused, 'cw-idle') && refusedAlerts.length === 1
      && textOf(refusedAlerts[0]).includes('请先打开一个会话'),
    `alerts=${refusedAlerts.length} shell=${hasClass(refused, 'cw-idle')}`)
  // 已选项目后的项目错误也画在那上面；切到「参数」页后两条错误各出现一次，不重复。
  // 运行错误来自 /run 被 Host 拒绝，项目错误来自原生选择器返回的路径被 Host 拒绝：
  // 两条同时存在（sid 正常时下拉框才可操作，这也是真实 UI 里唯一能走到这条路径的情况）。
  const refusedPick = await renderTab(srcSource, projectState(), {
    runRefuses: true,
    pickFolderAnswer: { supported: true, path: 'E:/work/not-a-project' },
    projectRefuses: true,
  })
  const refusedRun = await clickAndSettle(buttonLabelled(refusedPick.tree, '▶ 运行')[0], refusedPick)
  const refusedSelect = matching(refusedRun, (node) => node.tag === 'select' && propIs(node, 'aria-label', '项目'))[0]
  await refusedSelect.props.onChange({ target: { value: '__pick_folder__' } })
  const bothErrors = await settle(refusedPick.runtime)
  const bothOnGame = matching(bothErrors, (node) => node.props.role === 'alert')
  const bothOnParams = await clickAndSettle(buttonLabelled(bothErrors, '参数')[0], refusedPick)
  const paramAlerts = matching(bothOnParams, (node) => node.props.role === 'alert')
  check('J.19b each error shows once: both above the 游戏 page; on the 参数 page the run error moves into the body and the project error stays above',
    bothOnGame.length === 2 && paramAlerts.length === 2
      && textOf(bothOnGame).includes('run.build-failed') && textOf(bothOnGame).includes('not a Cocos project')
      && textOf(paramAlerts).includes('run.build-failed') && textOf(paramAlerts).includes('not a Cocos project'),
    `game=${bothOnGame.length} params=${paramAlerts.length}`)

  // 构建失败：失败卡只画在「游戏」页；人在别的标签页时，标签上用红点指路。
  const failing = await renderTab(srcSource, projectState())
  const failedHere = await clickAndSettle(buttonLabelled(failing.tree, '▶ 运行')[0], failing)
  const failedAway = await clickAndSettle(buttonLabelled(failedHere, '参数')[0], failing)
  const gameTab = matching(failedAway, (node) => node.tag === 'button'
    && collectText(node.children, []).join('').includes('游戏'))[0]
  const failedBack = await clickAndSettle(gameTab, failing)
  check('J.19c a failed run shows its card on the 游戏 page and a red dot on the 游戏 tab while the user is elsewhere',
    hasClass(failedHere, 'cw-idle') && textOf(failedHere).includes('build.failed')
      && !textOf(failedAway).includes('build.failed') && hasClass(gameTab, 'cw-dot-failed')
      && gameTab.props.title === '构建失败，点开查看原因' && textOf(failedBack).includes('build.failed'),
    `away=${textOf(failedAway).slice(0, 60)}`)
}

// ---------------------------------------------------------------------------
// K. 文档页：第四页要能打开、编辑、保存，切走再回来草稿还在。
//
// 每条用例自己开一份渲染：面板的状态全在组件内部，共用一棵树时前一条的副作用
// （保存后清缓存、新建后改选中）会把后一条的前提悄悄换掉——这正是第一版 K.6
// 与 K.10 假失败的原因。
// ---------------------------------------------------------------------------
{
  console.log('\nK. the 文档 tab')

  /** 标签栏里的某页按钮。按 className 认，避免和页内的「创建文档目录」撞名。 */
  const tabButton = (tree, label) => matching(tree, (node) => node.tag === 'button'
    && typeof node.props.className === 'string' && node.props.className.split(/\s+/).includes('cw-tab')
    && collectText(node.children, []).join('').includes(label))[0]

  const docItems = (tree) => matching(tree, (node) => node.tag === 'button'
    && typeof node.props.className === 'string' && node.props.className.split(/\s+/).includes('cw-docs-item'))

  const buttonText = (tree, text) => matching(tree, (node) => node.tag === 'button'
    && collectText(node.children, []).join('') === text)[0]

  /** 渲染 → 切到文档页 → 点开第一份文档。返回这一整套现场。 */
  async function openDocs(state, options) {
    const rendered = await renderTab(srcSource, state, options)
    const onTab = await clickAndSettle(tabButton(rendered.tree, '文档'), rendered)
    const first = docItems(onTab)[0]
    const withDoc = first === undefined ? onTab : await clickAndSettle(first, rendered)
    return { rendered, onTab, withDoc }
  }

  const editorOf = (tree) => matching(tree, (node) => node.tag === 'textarea')[0]

  /** 文档正文里的块槽位（含空行块），按文档顺序。 */
  const docSlots = (tree) => matching(tree, (node) => {
    const props = node.props
    return props !== null && props !== undefined && typeof props.className === 'string'
      && props.className.split(/\s+/).includes('cw-docs-slot')
  })

  /**
   * 点某个块进编辑态。
   *
   * 块槽位的 `onClick` 会调 `event.preventDefault()`（阻止浏览器把这次点击
   * 变成文字选区），桩里得给它一个能调的事件对象。返回点完之后的树和
   * 那块里的 textarea——textarea 现在只存在于「正在编辑的那一块」里。
   */
  const editBlockAt = async (tree, rendered, index) => {
    const slot = docSlots(tree)[index]
    if (slot === undefined) return { tree, editor: undefined }
    await slot.props.onClick({ preventDefault() {} })
    const edited = await settle(rendered.runtime)
    return { tree: edited, editor: editorOf(edited) }
  }

  /**
   * 在块编辑器里打字。
   *
   * 块编辑器的 `onChange` 读 `event.currentTarget`（不是 `target`）：React 的
   * change 事件会冒泡，`target` 有可能是别的节点。`selectionStart` 也一起给，
   * 实现要靠它把光标放回原处。
   */
  const typeInto = async (editor, rendered, value, caret) => {
    if (editor === undefined) return undefined
    await editor.props.onChange({
      currentTarget: {
        value,
        selectionStart: caret === undefined ? value.length : caret,
      },
    })
    return settle(rendered.runtime)
  }

  // --- K.1 / K.2 打开与加载 ---
  {
    const { onTab, withDoc, rendered } = await openDocs(projectState())
    check('K.1 the 文档 tab renders without throwing and shows the left list',
      onTab !== null && hasClass(onTab, 'cw-docs') && textOf(onTab).includes('设计文档.md'),
      `docs=${hasClass(onTab, 'cw-docs')} text=${textOf(onTab).slice(0, 80)}`)
    // 打开一份文档时默认是**全部渲染**，不是全篇一个 textarea——这就是
    // 「只开预览」那一条要求：读文档看到的是成品，不是源码。
    const rendered_ = matching(withDoc, (node) => {
      const props = node.props
      return props !== null && props !== undefined && typeof props.className === 'string'
        && props.className.split(/\s+/).includes('cw-docs-flow')
    })[0]
    const heading = matching(withDoc, (node) => node.tag === 'h1')[0]
    check('K.2 opening a document renders it instead of dropping the raw source into one big editor',
      rendered_ !== undefined && editorOf(withDoc) === undefined
        && heading !== undefined && collectText(heading.children, []).join('') === '标题'
        && docSlots(withDoc).length >= 1,
      `flow=${rendered_ === undefined ? 'none' : 'yes'} textarea=${editorOf(withDoc) === undefined ? 'none' : 'yes'}`
        + ` h1=${heading === undefined ? 'none' : collectText(heading.children, []).join('')}`
        + ` slots=${docSlots(withDoc).length}`)
  }

  // --- K.3 / K.4 编辑与保存 ---
  {
    const { rendered, withDoc } = await openDocs(projectState())
    const { editor } = await editBlockAt(withDoc, rendered, 0)
    // 敲进去的是「一个标题块 + 一个空行 + 一个段落块」。正文末尾那个换行不算
    // 内容：`docBlocks` 切到最后一行是空行块，`charEnd` 停在最后一个非空字符后，
    // 所以草稿会多出一个尾随 `\n`——这是正确的（用户确实敲了它），断言按实际值写。
    await typeInto(editor, rendered, '# 标题改过\n\n新增一段\n')
    const edited = await settle(rendered.runtime)
    const saveButton = buttonText(edited, '保存')
    check('K.3 editing marks the document unsaved and enables 保存',
      hasClass(edited, 'cw-docs-dot') && saveButton !== undefined && saveButton.props.disabled !== true,
      `dot=${hasClass(edited, 'cw-docs-dot')} disabled=${saveButton === undefined ? 'no button' : String(saveButton.props.disabled)}`)

    await saveButton.props.onClick()
    const saved = await settle(rendered.runtime)
    check('K.4 保存 posts the edited text to /docs/file and clears the unsaved mark',
      JSON.stringify(postsTo(rendered, '/docs/file')) === JSON.stringify([
        { method: 'POST', body: { project: 'E:/work/game-a/MyGame', name: '设计文档.md', content: '# 标题改过\n\n新增一段\n\n' } },
      ]) && !hasClass(saved, 'cw-docs-dot'),
      `posts=${JSON.stringify(postsTo(rendered, '/docs/file'))} dot=${hasClass(saved, 'cw-docs-dot')}`)
  }

  // --- K.5 markdown 渲染成真元素，而不是原样吐源码 ---
  {
    const { withDoc } = await openDocs(projectState())
    // 这一条现在是 K.2 的一部分（打开即渲染），保留一条独立的断言来钉住
    // 「标题里的 `#` 不能原样出现在正文里」——它是最容易回归的那一处。
    const flow = matching(withDoc, (node) => {
      const props = node.props
      return props !== null && props !== undefined && typeof props.className === 'string'
        && props.className.split(/\s+/).includes('cw-docs-flow')
    })[0]
    check('K.5 the rendered body shows the heading text without its `#` marker',
      flow !== undefined && textOf(flow).includes('标题') && !textOf(flow).includes('# 标题'),
      flow === undefined ? 'no flow' : textOf(flow).slice(0, 80))
  }

  // --- K.6 切走再回来，未保存的草稿还在 ---
  {
    const { rendered, withDoc } = await openDocs(projectState())
    const { editor } = await editBlockAt(withDoc, rendered, 0)
    await typeInto(editor, rendered, '# 标题\n\n没保存的一段\n')
    await settle(rendered.runtime)
    const onGame = await clickAndSettle(tabButton(await settle(rendered.runtime), '游戏'), rendered)
    const backOnDocs = await clickAndSettle(tabButton(onGame, '文档'), rendered)
    const first = docItems(backOnDocs)[0]
    const reopened = first === undefined ? backOnDocs : await clickAndSettle(first, rendered)
    // 草稿在缓存里，回来时仍然是渲染态；点第一块才看得到它，值必须是改过的。
    const again = await editBlockAt(reopened, rendered, 0)
    check('K.6 leaving and returning to the 文档 tab keeps the unsaved draft',
      again.editor !== undefined && again.editor.props.value === '# 标题',
      again.editor === undefined ? 'no textarea' : JSON.stringify(again.editor.props.value))
  }

  // --- K.7 目录不存在时自己建，不劳用户点按钮 ---
  {
    const rendered = await renderTab(srcSource, projectState(), {
      docsListing: { dir: 'game-design', exists: false, entries: [] },
    })
    const onTab = await clickAndSettle(tabButton(rendered.tree, '文档'), rendered)
    // 只发一次：`ensured` ref 记住试过的项目，重画不该再发一遍。
    check('K.7 a project without game-design/ creates it on its own, exactly once',
      onTab !== null && postsTo(rendered, '/docs/ensure').length === 1
        && textOf(onTab).includes('game-design/ 还是空的'),
      `posts=${JSON.stringify(postsTo(rendered, '/docs/ensure'))} text=${textOf(onTab).slice(0, 90)}`)
    check('K.7b the empty directory offers the design-doc prompt instead of a create button',
      onTab !== null && textOf(onTab).includes('让 agent 帮我写设计文档')
        && postsTo(rendered, '/docs/create').length === 0,
      `text=${textOf(onTab).slice(0, 90)} create=${postsTo(rendered, '/docs/create').length}`)
  }

  // --- K.7c 自建失败时留重试，且不装作成功 ---
  {
    const rendered = await renderTab(srcSource, projectState(), {
      docsListing: { dir: 'game-design', exists: false, entries: [] },
      docsEnsureFails: true,
    })
    const onTab = await clickAndSettle(tabButton(rendered.tree, '文档'), rendered)
    check('K.7c a failed mkdir says so and leaves a retry button',
      onTab !== null && textOf(onTab).includes('没能创建 game-design/ 目录') && buttonText(onTab, '重试') !== undefined,
      textOf(onTab).slice(0, 90))
  }

  // --- K.7d 索引.md 钉在列表第一行 ---
  // 它是其余文档的投影，也是这个目录的入口：先看到「有哪些文档、各讲了什么小节」
  // 再决定点开哪份。位置错了这一行就白给，所以直接钉死行序，不只钉「存在」。
  {
    const rendered = await renderTab(srcSource, projectState(), {
      docsListing: {
        dir: 'game-design',
        exists: true,
        entries: [
          { name: '战斗设计.md', size: 6, mtimeMs: 0 },
          { name: '索引.md', size: 6, mtimeMs: 0 },
          { name: '设计文档.md', size: 6, mtimeMs: 0 },
        ],
      },
    })
    const onTab = await clickAndSettle(tabButton(rendered.tree, '文档'), rendered)
    const names = docItems(onTab).map((node) => {
      const name = matching(node, (child) => child.tag === 'span'
        && typeof child.props.className === 'string'
        && child.props.className.split(/\s+/).includes('cw-docs-name'))[0]
      return name === undefined ? '?' : textOf(name)
    })
    const firstRow = docItems(onTab)[0]
    const badge = firstRow === undefined ? undefined : matching(firstRow, (node) => node.tag === 'span'
      && typeof node.props.className === 'string'
      && node.props.className.split(/\s+/).includes('cw-docs-auto'))[0]
    check('K.7d 索引.md sits on the first row of the list, still carrying the 自动 badge',
      names[0] === '索引.md' && names.length === 3
        && badge !== undefined && textOf(badge) === '自动',
      `names=${JSON.stringify(names)} badge=${badge === undefined ? 'none' : textOf(badge)}`)
  }

  // --- K.8 / K.9 删除要二次确认 ---
  {
    const { rendered, withDoc } = await openDocs(projectState())
    const asked = await clickAndSettle(buttonText(withDoc, '删除'), rendered)
    const beforeConfirm = postsTo(rendered, '/docs/delete').length
    const confirmButton = buttonText(asked, '确定删除')
    check('K.8 删除 asks first and posts nothing until the second click',
      asked !== null && textOf(asked).includes('确定删除') && confirmButton !== undefined && beforeConfirm === 0,
      `confirm=${confirmButton !== undefined} posts=${beforeConfirm}`)
    // 没有确认条时（负控：直接删）不能在这里崩掉——那条已经由 K.8 报过了，
    // K.9 只需要老实说「没得点」。
    if (confirmButton !== undefined) await clickAndSettle(confirmButton, rendered)
    check('K.9 the second click posts the deletion',
      JSON.stringify(postsTo(rendered, '/docs/delete')) === JSON.stringify([
        { method: 'POST', body: { project: 'E:/work/game-a/MyGame', name: '设计文档.md' } },
      ]),
      JSON.stringify(postsTo(rendered, '/docs/delete')))
  }

  // --- K.10 新建：点按钮直接在列表里长出一行空输入框 ---
  //
  // 用户原话：「新建文档按钮，直接在目录下新建，并且文件名是全选状态，可以改名，
  // 鼠标点击其他地方即失焦则新建完成」+「新建后是空名，有名字后失焦新建成功，
  // 没名字后失焦则取消新建」。
  //
  // 所以要点是三条：
  //  ① 不弹命名框，输入框直接长在列表里（和普通列表项同一套外观）；
  //  ② 打开时内容是**空**的，光标已经在里面（autoFocus），直接打字就是名字；
  //  ③ 失焦才定去留——有名字就 POST，没名字就当作取消，不落盘。
  {
    const { rendered, onTab } = await openDocs(projectState())
    // 默认必须是收起的：常驻一个空输入框会让人以为「随时在等你填」。
    const idleInput = matching(onTab, (node) => node.tag === 'input'
      && propIs(node, 'aria-label', '新文档名'))[0]
    check('K.10a the naming row is closed until 新建 is clicked',
      idleInput === undefined,
      idleInput === undefined ? 'closed' : 'an input is already on screen')
    const opened = await clickAndSettle(buttonText(onTab, '新建'), rendered)
    const createInput = matching(opened, (node) => node.tag === 'input'
      && propIs(node, 'aria-label', '新文档名'))[0]
    check('K.10b clicking 新建 opens an empty naming row right in the list',
      createInput !== undefined && createInput.props.value === '' && createInput.props.autoFocus === true,
      createInput === undefined
        ? 'still closed'
        : `value=${JSON.stringify(createInput.props.value)} autoFocus=${String(createInput.props.autoFocus)}`)
    // 这一行必须是列表里的一行（`cw-docs-item` 那套），不是列表外面的表单区。
    const namingRow = matching(opened, (node) => {
      const props = node.props
      return props !== null && props !== undefined && typeof props.className === 'string'
        && props.className.split(/\s+/).includes('cw-docs-item-naming')
    })[0]
    const inItems = namingRow !== undefined && matching(opened, (node) => {
      const props = node.props
      return props !== null && props !== undefined && typeof props.className === 'string'
        && props.className.split(/\s+/).includes('cw-docs-items')
    }).some((box) => box.children.includes(namingRow))
    check('K.10b′ the naming row sits inside the document list, shaped like a list item',
      namingRow !== undefined && inItems,
      `row=${namingRow === undefined ? 'none' : 'yes'} inList=${inItems}`)
    // 没有「创建」「取消」两个按钮了——失焦就是提交。
    check('K.10b″ there is no 创建 / 取消 button next to the naming row',
      buttonText(opened, '创建') === undefined && buttonText(opened, '取消') === undefined,
      `创建=${buttonText(opened, '创建') !== undefined} 取消=${buttonText(opened, '取消') !== undefined}`)

    // `.md` 后缀常驻，且**不在输入框的值里**——用户只填名字，后缀永远在、删不掉。
    const suffix = matching(opened, (node) => {
      const props = node.props
      return props !== null && props !== undefined && typeof props.className === 'string'
        && props.className.split(/\s+/).includes('cw-docs-suffix')
    })[0]
    check('K.10b‴ a fixed .md suffix sits outside the input, so the name never needs it',
      suffix !== undefined && textOf(suffix) === '.md'
        && createInput !== undefined && !String(createInput.props.value).includes('.md'),
      suffix === undefined
        ? 'no suffix'
        : `suffix=${JSON.stringify(textOf(suffix))} value=${JSON.stringify(createInput === undefined ? null : createInput.props.value)}`)

    // 打字之后失焦 = 新建完成。这里只打名字，后缀由 UI 补上。
    if (createInput !== undefined) await createInput.props.onChange({ target: { value: '战斗设计' } })
    const typed = await settle(rendered.runtime)
    const liveInput = matching(typed, (node) => node.tag === 'input' && propIs(node, 'aria-label', '新文档名'))[0]
    if (liveInput !== undefined) await liveInput.props.onBlur()
    await settle(rendered.runtime)
    check('K.10c blurring with a name posts it to /docs/create, with .md appended',
      JSON.stringify(postsTo(rendered, '/docs/create')) === JSON.stringify([
        { method: 'POST', body: { project: 'E:/work/game-a/MyGame', name: '战斗设计.md' } },
      ]),
      JSON.stringify(postsTo(rendered, '/docs/create')))
  }

  // --- K.10c′ 用户自己打了 .md 也不会变成 .md.md ---
  //
  // 粘贴一个完整的文件名是常见动作（从别处复制 `战斗设计.md` 过来）。后缀是
  // 固定的话，直接拼会得到 `战斗设计.md.md`——服务端会接受（它只检查结尾是
  // .md），但名字丑，而且和列表里其他文件对不上。
  {
    const { rendered, onTab } = await openDocs(projectState())
    const opened = await clickAndSettle(buttonText(onTab, '新建'), rendered)
    const input = matching(opened, (node) => node.tag === 'input' && propIs(node, 'aria-label', '新文档名'))[0]
    if (input !== undefined) await input.props.onChange({ target: { value: '战斗设计.md' } })
    const typed = await settle(rendered.runtime)
    const live = matching(typed, (node) => node.tag === 'input' && propIs(node, 'aria-label', '新文档名'))[0]
    if (live !== undefined) await live.props.onBlur()
    await settle(rendered.runtime)
    check('K.10c′ typing a name that already ends in .md does not double the suffix',
      JSON.stringify(postsTo(rendered, '/docs/create')) === JSON.stringify([
        { method: 'POST', body: { project: 'E:/work/game-a/MyGame', name: '战斗设计.md' } },
      ]),
      JSON.stringify(postsTo(rendered, '/docs/create')))
  }

  // --- K.10c″ 只打后缀（或只打空格）等于没填名字 ---
  //
  // 后缀固定之后，「只输入 `.md`」这个动作等价于空名字：剥掉后缀什么都不剩。
  // 如果这里放过去，会去 POST 一个空名字，服务端报错，用户看到莫名其妙的失败。
  {
    const { rendered, onTab } = await openDocs(projectState())
    const opened = await clickAndSettle(buttonText(onTab, '新建'), rendered)
    const input = matching(opened, (node) => node.tag === 'input' && propIs(node, 'aria-label', '新文档名'))[0]
    if (input !== undefined) await input.props.onChange({ target: { value: '.md' } })
    const typed = await settle(rendered.runtime)
    const live = matching(typed, (node) => node.tag === 'input' && propIs(node, 'aria-label', '新文档名'))[0]
    if (live !== undefined) await live.props.onBlur()
    const closed = await settle(rendered.runtime)
    check('K.10c″ typing only ".md" counts as no name: the row closes, nothing is posted',
      matching(closed, (node) => node.tag === 'input' && propIs(node, 'aria-label', '新文档名')).length === 0
        && postsTo(rendered, '/docs/create').length === 0,
      `posts=${JSON.stringify(postsTo(rendered, '/docs/create'))}`)
  }

  // --- K.10d 空名字失焦 = 取消，且不发任何请求 ---
  //
  // 这条是这个交互的安全网：点了新建又不想建，直接点别处就走，盘上不该多出文件。
  {
    const { rendered, onTab } = await openDocs(projectState())
    const opened = await clickAndSettle(buttonText(onTab, '新建'), rendered)
    const input = matching(opened, (node) => node.tag === 'input' && propIs(node, 'aria-label', '新文档名'))[0]
    if (input !== undefined) await input.props.onBlur()
    const closed = await settle(rendered.runtime)
    check('K.10d blurring with an empty name cancels without creating anything',
      matching(closed, (node) => node.tag === 'input' && propIs(node, 'aria-label', '新文档名')).length === 0
        && postsTo(rendered, '/docs/create').length === 0,
      `inputs=${matching(closed, (node) => node.tag === 'input' && propIs(node, 'aria-label', '新文档名')).length}`
      + ` posts=${postsTo(rendered, '/docs/create').length}`)
  }

  // --- K.10e 回车也是提交（不必非要失焦） ---
  //
  // 失焦是主要路径，但用户改完名字顺手按回车是极常见的动作。回车和失焦
  // 常常连着发生（按完回车再点别处），所以还得验「只建一次」。
  //
  // 关键在于**两次触发之间不能 settle**：`commitNaming` 是 async 的，settle
  // 会等它跑完、那一行已经收掉了，第二次触发就永远到不了。真实浏览器里按完
  // 回车再点别处，两次事件本来就是同一瞬间连着来的，所以这里也必须连着调。
  {
    const { rendered, onTab } = await openDocs(projectState())
    const opened = await clickAndSettle(buttonText(onTab, '新建'), rendered)
    const input = matching(opened, (node) => node.tag === 'input' && propIs(node, 'aria-label', '新文档名'))[0]
    if (input !== undefined) await input.props.onChange({ target: { value: '回车建的.md' } })
    const typed = await settle(rendered.runtime)
    const live = matching(typed, (node) => node.tag === 'input' && propIs(node, 'aria-label', '新文档名'))[0]
    let prevented = false
    if (live !== undefined) {
      // 不 await：onKeyDown 里的 `commitNaming()` 本来就是发出去不等（fire-and-forget）。
      live.props.onKeyDown({ key: 'Enter', preventDefault() { prevented = true } })
      // 紧接着失焦——同一个节点、同一个 tick，正是真实用户按完回车再点别处。
      live.props.onBlur()
    }
    await settle(rendered.runtime)
    check('K.10e Enter submits the new document, and the following blur does not post a second time',
      prevented && JSON.stringify(postsTo(rendered, '/docs/create')) === JSON.stringify([
        { method: 'POST', body: { project: 'E:/work/game-a/MyGame', name: '回车建的.md' } },
      ]),
      `prevented=${prevented} posts=${JSON.stringify(postsTo(rendered, '/docs/create'))}`)
  }

  // --- K.10f Esc 取消，不管有没有填名字 ---
  {
    const { rendered, onTab } = await openDocs(projectState())
    const opened = await clickAndSettle(buttonText(onTab, '新建'), rendered)
    const input = matching(opened, (node) => node.tag === 'input' && propIs(node, 'aria-label', '新文档名'))[0]
    if (input !== undefined) await input.props.onChange({ target: { value: '不想建了.md' } })
    const typed = await settle(rendered.runtime)
    const live = matching(typed, (node) => node.tag === 'input' && propIs(node, 'aria-label', '新文档名'))[0]
    if (live !== undefined) await live.props.onKeyDown({ key: 'Escape', preventDefault() {} })
    const closed = await settle(rendered.runtime)
    check('K.10f Esc closes the row even with a name typed, posting nothing',
      matching(closed, (node) => node.tag === 'input' && propIs(node, 'aria-label', '新文档名')).length === 0
        && postsTo(rendered, '/docs/create').length === 0,
      `inputs=${matching(closed, (node) => node.tag === 'input' && propIs(node, 'aria-label', '新文档名')).length}`
      + ` posts=${postsTo(rendered, '/docs/create').length}`)
  }

  // --- K.11 重名新建被拒时错误条要画出来 ---
  {
    const { rendered, onTab } = await openDocs(projectState(), { docsRefuses: true })
    const opened = await clickAndSettle(buttonText(onTab, '新建'), rendered)
    const createInput = matching(opened, (node) => node.tag === 'input'
      && propIs(node, 'aria-label', '新文档名'))[0]
    if (createInput !== undefined) await createInput.props.onChange({ target: { value: '设计文档.md' } })
    const typed = await settle(rendered.runtime)
    const live = matching(typed, (node) => node.tag === 'input' && propIs(node, 'aria-label', '新文档名'))[0]
    if (live !== undefined) await live.props.onBlur()
    const refused = await settle(rendered.runtime)
    check('K.11 a refused 新建 shows the Host error instead of failing silently',
      refused !== null && matching(refused, (node) => node.props.role === 'alert').length >= 1
        && textOf(refused).includes('already exists'),
      textOf(refused).slice(0, 120))
  }

  // --- K.12 列表每 5 秒自己重拉，不用手点刷新 ---
  {
    // 用一个能抓住 interval 回调的假 timer：真等 5 秒会把测试拖成龟速，
    // 而且我们真正要验的是「挂了一个 5 秒的 interval、回调里重拉列表」，
    // 不是「5 秒这个数字准不准」。
    const seen = []
    const fakeTimer = {
      timeout(fn, ms) { return () => {} },
      interval(fn, ms) { seen.push({ fn, ms }); return () => {} },
    }
    const rendered = await renderTab(srcSource, projectState(), { hostTimer: fakeTimer })
    const onTab = await clickAndSettle(tabButton(rendered.tree, '文档'), rendered)
    const poll = seen.find((entry) => entry.ms === 5000)
    check('K.12a the 文档 tab schedules a 5s list poll',
      onTab !== null && poll !== undefined,
      `intervals=${JSON.stringify(seen.map((entry) => entry.ms))}`)
    const before = rendered.fetchStub.calls.filter((call) => call.startsWith(ROUTE_PREFIX + '/docs?')).length
    if (poll !== undefined) await poll.fn()
    const after = rendered.fetchStub.calls.filter((call) => call.startsWith(ROUTE_PREFIX + '/docs?')).length
    check('K.12b firing the poll re-reads the list',
      after === before + 1,
      `before=${before} after=${after}`)
    // 「刷新」按钮已经被轮询替掉：它还在的话，用户会以为列表不会自己更新。
    check('K.12c the manual 刷新 button is gone',
      buttonText(onTab, '刷新') === undefined && buttonText(onTab, '刷新列表') === undefined,
      `refresh=${buttonText(onTab, '刷新') !== undefined}`)
  }

  // --- K.13 轮询不碰正在编辑的草稿 ---
  {
    const seen = []
    const fakeTimer = {
      timeout(fn, ms) { return () => {} },
      interval(fn, ms) { seen.push({ fn, ms }); return () => {} },
    }
    const { rendered, withDoc } = await openDocs(projectState(), { hostTimer: fakeTimer })
    const { editor } = await editBlockAt(withDoc, rendered, 0)
    await typeInto(editor, rendered, '# 改了一半')
    const typed = await settle(rendered.runtime)
    const poll = seen.find((entry) => entry.ms === 5000)
    if (poll !== undefined) await poll.fn()
    const afterPoll = await settle(rendered.runtime)
    const still = editorOf(afterPoll)
    check('K.13 a poll tick leaves the unsaved draft untouched',
      still !== undefined && still.props.value === '# 改了一半',
      still === undefined ? 'no textarea' : JSON.stringify(still.props.value))
    void typed
  }

  // --- K.14 选区操作做成悬浮胶囊，不再占工具栏 ---
  //
  // 宿主会话区那个「引用文本」是 `conversation.chat.text-interaction` 槽位里的
  // 悬浮胶囊（@deepseek-ai/dsh-message-quotes）。这里抄它的形态：选中才出现、
  // 就地浮在选区上方、不占工具栏一行。原来那两个常驻按钮挤在工具栏里，
  // 没选中时还得灰着占位。
  const pillAnchors = (tree) => matching(tree, (node) => {
    const props = node.props
    return props !== null && props !== undefined && typeof props.className === 'string'
      && props.className.split(/\s+/).includes('cw-quote-anchor')
  })
  const pills = (tree) => matching(tree, (node) => {
    const props = node.props
    return props !== null && props !== undefined && typeof props.className === 'string'
      && props.className.split(/\s+/).includes('cw-quote-pill')
  })
  /**
   * 在块编辑器上模拟一次拖选。DOM 桩没有真实选区，只能把 selectionStart/End 喂进去。
   *
   * `box` 提供时给 currentTarget 补上量尺寸的三个成员（getBoundingClientRect /
   * offsetWidth / clientWidth），否则 `measurePill` 拿不到尺寸会直接返回 null，
   * 胶囊退回底部居中，坐标就无从验证。
   *
   * 实现读的是 `event.currentTarget`（React 的 select 事件会冒泡，`target` 可能是
   * document），桩里必须按这个形状给。
   */
  const selectIn = async (editor, rendered, from, to, box) => {
    if (editor === undefined) return undefined
    const target = { selectionStart: from, selectionEnd: to, value: editor.props.value }
    if (box !== undefined) {
      Object.assign(target, {
        getBoundingClientRect: () => box.rect,
        offsetWidth: box.rect.width,
        clientWidth: box.rect.width,
        // 真实 textarea 一定有 scrollTop，桩缺了会让 `top` 算成 NaN——
        // 那种 NaN 是桩不全，不是实现有问题。
        scrollTop: box.scrollTop === undefined ? 0 : box.scrollTop,
      })
    }
    await editor.props.onSelect({ currentTarget: target })
    return settle(rendered.runtime)
  }

  /** 打开文档 → 点第一块进编辑态。K.14 之后的用例都要先走到这一步。 */
  const openAndEditFirst = async (state, options) => {
    const { rendered, withDoc } = await openDocs(state, options)
    const { tree, editor } = await editBlockAt(withDoc, rendered, 0)
    return { rendered, tree, editor }
  }

  {
    const { rendered, tree, editor } = await openAndEditFirst(projectState())
    // 没选中时胶囊不出现：它是对「你选中的东西」做事的控件，
    // 没选中就画出来只会让人以为可以点。
    check('K.14a no selection means no floating pill',
      pillAnchors(tree).length === 0,
      `anchors=${pillAnchors(tree).length}`)
    // 选中之后才浮出来，而且就一个锚点（两个按钮共用它）。
    const picked = await selectIn(editor, rendered, 0, 4)
    check('K.14b selecting text floats the pill into view',
      pillAnchors(picked).length === 1 && pills(picked).length === 2,
      `anchors=${pillAnchors(picked).length} pills=${pills(picked).length}`)
    // 胶囊在正文区里，不在工具栏里——这正是「不占工具栏」的判据。
    const inToolbar = matching(picked, (node) => {
      const props = node.props
      return props !== null && props !== undefined && typeof props.className === 'string'
        && props.className.split(/\s+/).includes('cw-docs-toolbar')
    }).some((bar) => pills(bar).length > 0)
    check('K.14c the pill lives inside the editor area, not the toolbar',
      !inToolbar && pills(picked).length > 0,
      `inToolbar=${inToolbar} pills=${pills(picked).length}`)
    // 文案就是宿主那个「引用文本」。
    check('K.14d the pill is labelled 引用文本, matching the host conversation quote button',
      pills(picked).some((node) => collectText(node.children, []).join('') === '引用文本'),
      `labels=${pills(picked).map((node) => collectText(node.children, []).join('')).join('|')}`)
    // 光标塌缩（只是点了一下，没拖）要把胶囊收回去。
    const collapsed = await selectIn(editorOf(picked), rendered, 2, 2)
    check('K.14e collapsing the caret hides the pill again',
      pillAnchors(collapsed).length === 0,
      `anchors=${pillAnchors(collapsed).length}`)
  }
  // --- K.17 胶囊挂在选中文字的**下方**，横向跟着光标走 ---
  //
  // 这两条是上一版的实际缺陷：位置算成「选区起点那一行的上方」，而且横向没有
  // 内联 left，absolute 退回静态位置，胶囊就钉在编辑区左边。
  //
  // 桩里没有真实布局，所以给 window 装一个固定的 getComputedStyle、给 textarea
  // 补上 getBoundingClientRect，让 measurePill 真的算出一组可预期的数字：
  //   lineHeight 18、paddingTop 8、paddingLeft/Right 10、fontSize 12
  //   charWidth = 12 * 0.6 = 7.2；usable = 400 - 10 - 10 = 380
  //   perLine = floor(380 / 7.2) = 52 个单位（中文 2 个单位、其余 1 个）
  //
  // 正文刻意造成三行、行长差别很大，这样「往下走」和「横向跟着走」才都验得出来。
  {
    const LAYOUT = {
      lineHeight: '18px', paddingTop: '8px', paddingLeft: '10px', paddingRight: '10px', fontSize: '12px',
    }
    const BOX = { width: 400, height: 300 }
    const LONG = '一二三四五六七八九十'.repeat(2) + '一二三四五' // 25 个汉字 = 50 单位
    // 一整段（段落块会把三行合成一块），行与行之间用软换行——块编辑器里
    // `Shift+Enter` 插的就是这种换行。
    const DOC = LONG + '\n短\n这一行明显更长一些吧\n'
    const { rendered, editor } = await openAndEditFirst(projectState(), { layout: LAYOUT, docsContent: DOC })

    /** 读胶囊锚点的内联坐标，按 px 解析成数字（浮点误差在半像素内都算对）。 */
    const anchorAt = (tree) => {
      const anchor = pillAnchors(tree)[0]
      const style = anchor === undefined ? undefined : anchor.props.style
      if (style === undefined) return null
      return { top: parseFloat(style.top), left: parseFloat(style.left) }
    }
    const near = (actual, expected) => Math.abs(actual - expected) < 0.5

    // 选中第一整行（25 个汉字）：行底 = 8 + 1*18 = 26，胶囊 top = 26 + 6 = 32。
    // 26 是选中文字的底边——top 必须比它大才叫「在下方」；上一版给的是 22（在上方）。
    // 横向：50 单位 × 7.2 = 360，加 padLeft 10 是 370，超过右界 400-100=300，夹到 300。
    const first = anchorAt(await selectIn(editor, rendered, 0, 25, { rect: BOX }))
    check('K.17a the pill hangs below the selected line, not above it',
      first !== null && near(first.top, 32),
      `top=${first === null ? 'none' : String(first.top)} (line bottom is 26px, the old above-the-line value was 22px)`)

    // 同一次选区靠右，必须夹进编辑区，不能溢出到面板外。
    check('K.17b a selection at the far right keeps the pill inside the editor',
      first !== null && near(first.left, 300),
      `left=${first === null ? 'none' : String(first.left)}`)

    // 再选到第二行（多一个「短」，2 单位）：行底 = 8 + 2*18 = 44，top = 50。
    // 比上一条大 18，正好是一行的高度。
    const second = anchorAt(await selectIn(editor, rendered, 0, 26, { rect: BOX }))
    check('K.17c a later selection pushes the pill further down',
      second !== null && near(second.top, 50),
      `top=${second === null ? 'none' : String(second.top)}`)

    // 第二行只有 2 单位，横向落到左界 100；与上一条的 300 差得很远，
    // 说明 left 真的按光标算，不是钉在某个固定位置。
    check('K.17d the pill follows the caret horizontally instead of pinning to one edge',
      second !== null && near(second.left, 100) && first !== null && !near(first.left, second.left),
      `first=${first === null ? 'none' : String(first.left)} second=${second === null ? 'none' : String(second.left)}`)

    // 再往下到第三行（10 个汉字 = 20 单位）：行底 = 8 + 3*18 = 62，top = 68；
    // 横向 20 × 7.2 + 10 = 154，落在 [100, 300] 中间，两头都没被夹。
    // caret 传 38 而不是 39：索引 38 才是那行最后一个字之后，39 已经跨到换行符，
    // `split('\n')` 会多出一个空段、把行数算成 4。
    const third = anchorAt(await selectIn(editor, rendered, 0, 38, { rect: BOX }))
    check('K.17e a mid-line selection lands between the two clamps, not snapped to an edge',
      third !== null && near(third.top, 68) && near(third.left, 154),
      `top=${third === null ? 'none' : String(third.top)} left=${third === null ? 'none' : String(third.left)}`)
  }

  // --- K.18 渲染态（不在编辑）也能选中并弹胶囊 ---
  //
  // 渲染出来的是真 DOM，没有 textarea 的 selectionStart 可读，所以实现在
  // mouseup/keyup 时从 window.getSelection() 现读一次。这条路径以前整段走不到
  // （`hasSelection` 里写着 `mode === 'edit'`），渲染态下选文字毫无反应。
  //
  // 桩里给 window 装一个假 Selection，`getRangeAt` 返回的 Range 带 getClientRects，
  // 这样连坐标都能验——坐标必须相对**正文定位容器**算，不是相对正文滚动区。
  {
    const BODY = { top: 100, left: 20, width: 400, height: 300 }
    // 正文滚动区在正文容器内部，还带着 padding（10px 12px）——所以它的视口原点比
    // 容器右下移、右移了一截。两者**必须不同**：一样的话「坐标相对谁算」就测
    // 不出来了，把 bodyEl 换成 flowEl 当原点也不会变红。
    const FLOW = { top: 110, left: 32, width: 376, height: 280 }
    // 选区的最后一个矩形：视口坐标，bottom=260 right=180。
    // 相对 BODY：top = 260-100+6 = 166，left = 180-20 = 160。
    // 若错用 FLOW 当原点：top = 156、left = 148，两个都差 10/12，能被区分开。
    const RECT = { bottom: 260, right: 180, width: 40, height: 16 }
    const FLOW_NODE = { nodeType: 1 }
    const selectionStub = {
      rangeCount: 1,
      toString: () => '选中的一段正文',
      removeAllRanges() { selectionStub.rangeCount = 0 },
      getRangeAt: () => ({
        commonAncestorContainer: FLOW_NODE,
        getClientRects: () => [RECT],
      }),
    }
    const { rendered, withDoc } = await openDocs(projectState(), { selection: selectionStub })
    // 打开就是渲染态，不需要切模式。
    const flowEl = matching(withDoc, (node) => {
      const props = node.props
      return props !== null && props !== undefined && typeof props.className === 'string'
        && props.className.split(/\s+/).includes('cw-docs-flow')
    })[0]
    const bodyEl = matching(withDoc, (node) => {
      const props = node.props
      return props !== null && props !== undefined && typeof props.className === 'string'
        && props.className.split(/\s+/).includes('cw-docs-body')
    })[0]
    check('K.18a the rendered flow and its positioning container both exist',
      flowEl !== undefined && bodyEl !== undefined,
      `flow=${flowEl === undefined ? 'none' : 'yes'} body=${bodyEl === undefined ? 'none' : 'yes'}`)
    check('K.18b no pill is drawn before anything is selected',
      pillAnchors(withDoc).length === 0,
      `anchors=${pillAnchors(withDoc).length}`)

    // 把正文区和定位容器补上量尺寸的能力——真实 DOM 上它们本来就有。
    // `ref` 原样留在 props 上（桩不过滤未知属性），直接取 props.ref.current 即可。
    const refOf = (node) => {
      const ref = node === undefined ? undefined : node.props.ref
      return ref === undefined || ref === null ? undefined : ref
    }
    const flowRef = refOf(flowEl)
    const bodyRef = refOf(bodyEl)
    check('K.18c the flow and body elements are wired to refs the test can fill in',
      flowRef !== undefined && bodyRef !== undefined,
      `flowRef=${flowRef === undefined ? 'none' : 'yes'} bodyRef=${bodyRef === undefined ? 'none' : 'yes'}`)

    const fakeFlow = Object.assign(FLOW_NODE, {
      getBoundingClientRect: () => ({ top: FLOW.top, left: FLOW.left, width: FLOW.width, height: FLOW.height }),
      contains: (other) => other === FLOW_NODE,
      scrollTop: 0,
      scrollLeft: 0,
    })
    const fakeBody = {
      getBoundingClientRect: () => ({ top: BODY.top, left: BODY.left, width: BODY.width, height: BODY.height }),
      scrollTop: 0,
      scrollLeft: 0,
    }
    if (flowRef !== undefined) flowRef.current = fakeFlow
    if (bodyRef !== undefined) bodyRef.current = fakeBody
    // 触发一次正文区的 mouseup——这正是用户在渲染态里松开鼠标时走的路径。
    await flowEl.props.onMouseUp()
    const selected = await settle(rendered.runtime)
    const after = pillAnchors(selected)[0]
    const style = after === undefined ? undefined : after.props.style
    check('K.18d selecting text in the rendered body floats the pill',
      after !== undefined && pills(selected).length === 2,
      `anchors=${pillAnchors(selected).length} pills=${pills(selected).length}`)
    check('K.18e the pill is positioned from the real selection rect, relative to the body container',
      style !== undefined && Math.abs(parseFloat(style.top) - 166) < 0.5 && Math.abs(parseFloat(style.left) - 160) < 0.5,
      style === undefined ? 'no inline style' : `top=${style.top} left=${style.left} (expected 166 / 160)`)

    // 点胶囊之后选区必须清掉，否则胶囊赖着不走，看起来像没点上。
    const quote = matching(selected, (node) => node.tag === 'button'
      && node.props !== null && node.props !== undefined && node.props['data-quote-doc'] !== undefined)[0]
    const cleared = await clickAndSettle(quote, rendered)
    check('K.18f using the pill clears the selection so it does not linger',
      pillAnchors(cleared).length === 0 && selectionStub.rangeCount === 0,
      `anchors=${pillAnchors(cleared).length} rangeCount=${selectionStub.rangeCount}`)
  }

  // --- K.15 胶囊点下去确实把引用交出去 ---
  {
    const inserts = []
    const { rendered, editor } = await openAndEditFirst(projectState(), {
      inputActions: {
        setDraft() { return true },
        insertText() { return true },
        async requestDraftInitialization() { return true },
        insertQuote(text) { inserts.push(text); return true },
      },
    })
    const picked = await selectIn(editor, rendered, 0, 4)
    const quote = pills(picked).find((node) => collectText(node.children, []).join('') === '引用文本')
    if (quote !== undefined) await quote.props.onClick()
    const done = await settle(rendered.runtime)
    check('K.15 clicking the pill hands the selection over as a quote block',
      // 选中 0..4 正好是 `# 标题`（`#`、空格、`标`、`题` 四个字符），
      // 交出去的是这段原文加上 `> ` 前缀，不是整行。
      inserts.length === 1 && inserts[0] === '> # 标题',
      `inserts=${JSON.stringify(inserts)} notice=${textOf(done).slice(0, 80)}`)
  }

  // --- K.16 进编辑态再退出，胶囊必须跟着收起来 ---
  //
  // 原来这条验的是「切到预览把胶囊藏起来」。现在没有模式可切，等价的性质是：
  // 退出编辑态（Escape）后胶囊不能残留——残留的胶囊指向一段已经渲染回去、
  // 没法再引用的选区。
  {
    const { rendered, editor } = await openAndEditFirst(projectState())
    const picked = await selectIn(editor, rendered, 0, 4)
    const beforeEscape = pillAnchors(picked).length
    const blockEditor = editorOf(picked)
    if (blockEditor !== undefined) await blockEditor.props.onKeyDown({ key: 'Escape', preventDefault() {} })
    const left = await settle(rendered.runtime)
    check('K.16 leaving the block editor hides the pill entirely',
      beforeEscape === 1 && pillAnchors(left).length === 0 && editorOf(left) === undefined,
      `before=${beforeEscape} after=${pillAnchors(left).length} editor=${editorOf(left) === undefined ? 'none' : 'still there'}`)
  }

  // --- K.19 敲 `## ` 把段落提升成标题（这是这次改造的核心要求） ---
  //
  // 用户原话：「如果用户敲“## 标题”就默认提升为标题」。
  //
  // 实现是「块内容变了就重新切块」，而编辑中的块是 textarea，DOM 里不会出现
  // `<h2>`——所以不能靠找 h2 来验。要验的是两件能观察到的事：
  // ① 这一块的 textarea 换上了标题那一套排版类（`cw-docs-blockeditor-h2`），
  //    也就是它当场长得像标题了；
  // ② 编辑态没退出，光标还在这一块里——否则敲完就要重新点一次，那就不是
  //    「逐字实时」。
  // 再加一条 ③：退出编辑后，同一段内容渲染出来确实是 `<h2>`。
  {
    const { rendered, withDoc } = await openDocs(projectState(), { docsContent: '普通一段文字\n' })
    const { editor } = await editBlockAt(withDoc, rendered, 0)
    const beforeClass = editor === undefined ? '' : String(editor.props.className)
    // 光标停在最前面，模拟用户在第一行开头敲 `## `。
    const promoted = await typeInto(editor, rendered, '## 普通一段文字', 3)
    const live = editorOf(promoted)
    const liveClass = live === undefined ? '' : String(live.props.className)
    check('K.19a typing `## ` restyles the block as a heading without leaving the editor',
      beforeClass.includes('cw-docs-blockeditor') && !beforeClass.includes('-h')
        && live !== undefined && liveClass.includes('cw-docs-blockeditor-h2'),
      `before=${JSON.stringify(beforeClass)} after=${JSON.stringify(liveClass)}`)
    // 退出编辑，看渲染结果——标记真的被当成标题了，不是只在编辑框里改了字号。
    if (live !== undefined) await live.props.onKeyDown({ key: 'Escape', preventDefault() {} })
    const settled = await settle(rendered.runtime)
    const heading = matching(settled, (node) => node.tag === 'h2')[0]
    check('K.19a′ after leaving the editor the same text renders as a real h2',
      heading !== undefined && collectText(heading.children, []).join('') === '普通一段文字',
      heading === undefined ? 'no h2' : collectText(heading.children, []).join(''))
  }

  // --- K.19b 删掉 `## ` 又退回段落 ---
  //
  // 反方向同样要成立，否则「提升」是不可逆的，用户改错了没法退回来。
  {
    const { rendered, withDoc } = await openDocs(projectState(), { docsContent: '## 本来是个标题\n' })
    const { editor } = await editBlockAt(withDoc, rendered, 0)
    const beforeClass = editor === undefined ? '' : String(editor.props.className)
    const demoted = await typeInto(editor, rendered, '本来是个标题', 0)
    const live = editorOf(demoted)
    const liveClass = live === undefined ? '' : String(live.props.className)
    check('K.19b deleting the `## ` marker drops the block back to plain body styling',
      beforeClass.includes('cw-docs-blockeditor-h2')
        && live !== undefined && !liveClass.includes('cw-docs-blockeditor-h'),
      `before=${JSON.stringify(beforeClass)} after=${JSON.stringify(liveClass)}`)
    if (live !== undefined) await live.props.onKeyDown({ key: 'Escape', preventDefault() {} })
    const settled = await settle(rendered.runtime)
    check('K.19b′ after leaving the editor the same text renders as a paragraph again',
      matching(settled, (node) => node.tag === 'h2').length === 0
        && matching(settled, (node) => node.tag === 'p').length === 1,
      `h2=${matching(settled, (node) => node.tag === 'h2').length} p=${matching(settled, (node) => node.tag === 'p').length}`)
  }

  // --- K.19c 回车在块中间切开，光标落到新块开头 ---
  //
  // 这是「在段落中间按回车」最自然的语义。桩里验的是：块数 +1、内容分成了
  // 两半、编辑态还在（光标在新块里）。
  {
    const { rendered, withDoc } = await openDocs(projectState(), { docsContent: '前半后半\n' })
    const { editor } = await editBlockAt(withDoc, rendered, 0)
    if (editor !== undefined) {
      await editor.props.onKeyDown({
        key: 'Enter',
        shiftKey: false,
        preventDefault() {},
        currentTarget: { selectionStart: 2 },
      })
    }
    const split = await settle(rendered.runtime)
    const still = editorOf(split)
    check('K.19c Enter in the middle of a block splits it and keeps the caret in the new block',
      still !== undefined && still.props.value === '后半',
      still === undefined ? 'editor closed' : JSON.stringify(still.props.value))
  }

  // --- K.19d Shift+Enter 是软换行，不切块 ---
  //
  // 这条是 K.19c 的负控式对照：同一个按键处理里，带 shift 必须直接放行，
  // 否则用户在段落里想换行却把段落切成了两段。
  {
    const { rendered, withDoc } = await openDocs(projectState(), { docsContent: '一段文字\n' })
    const { editor } = await editBlockAt(withDoc, rendered, 0)
    let prevented = false
    if (editor !== undefined) {
      await editor.props.onKeyDown({
        key: 'Enter',
        shiftKey: true,
        preventDefault() { prevented = true },
        currentTarget: { selectionStart: 2 },
      })
    }
    const after = await settle(rendered.runtime)
    check('K.19d Shift+Enter is left to the browser as a soft line break',
      !prevented && editorOf(after) !== undefined && editorOf(after).props.value === '一段文字',
      `prevented=${prevented} value=${editorOf(after) === undefined ? 'closed' : JSON.stringify(editorOf(after).props.value)}`)
  }

  // --- K.19e 点空行块能插进两段之间 ---
  //
  // 空行也是块（kind='blank'）。它必须可点、点了能进编辑态，否则用户想在
  // 两段之间加一段时无处可点——这是块级编辑器最容易漏掉的一处。
  {
    const { rendered, withDoc } = await openDocs(projectState(), { docsContent: '第一段\n\n第三段\n' })
    const blanks = matching(withDoc, (node) => {
      const props = node.props
      return props !== null && props !== undefined && typeof props.className === 'string'
        && props.className.split(/\s+/).includes('cw-docs-slot-blank')
    })
    const clicked = blanks.length === 0 ? undefined : await clickAndSettle(blanks[0], rendered)
    check('K.19e the blank line between two paragraphs is clickable and opens an empty block editor',
      blanks.length >= 1 && clicked !== undefined && editorOf(clicked) !== undefined
        && editorOf(clicked).props.value === '',
      `blanks=${blanks.length} editor=${clicked === undefined ? 'none' : (editorOf(clicked) === undefined ? 'none' : JSON.stringify(editorOf(clicked).props.value))}`)
  }
  // --- K.20 点正文外面就退出编辑态 ---
  //
  // 用户原话：「鼠标点一下文档外面要失焦」。
  //
  // 判据是 `.cw-docs-body`（正文流 + 胶囊）而不是 `.cw-docs-flow`：胶囊挂在
  // body 下、不在 flow 里，按 flow 判会让「点胶囊引用这段」先失焦，胶囊当场
  // 消失，用户点了个空。
  //
  // 用 mousedown 而不是 click：失焦要在手指按下的那一刻发生。等 click 就晚了，
  // 如果目标元素本身会因为退出编辑而变样，click 可能根本发不出来。
  {
    const { rendered, withDoc } = await openDocs(projectState())
    const bodyEl = matching(withDoc, (node) => {
      const props = node.props
      return props !== null && props !== undefined && typeof props.className === 'string'
        && props.className.split(/\s+/).includes('cw-docs-body')
    })[0]
    const inside = { nodeType: 1 }
    const outside = { nodeType: 1 }
    const ref = bodyEl === undefined ? undefined : bodyEl.props.ref
    if (ref !== undefined && ref !== null) {
      ref.current = {
        getBoundingClientRect: () => ({ top: 0, left: 0, width: 400, height: 300 }),
        contains: (other) => other === inside,
        scrollTop: 0,
        scrollLeft: 0,
      }
    }
    const { editor } = await editBlockAt(withDoc, rendered, 0)
    const editing = await settle(rendered.runtime)
    // 挂上之后 document 上必须真有这个监听，否则「点了没反应」就是必然的。
    const handlers = rendered.documentListeners
      .filter((entry) => entry.type === 'mousedown')
      .map((entry) => entry.handler)
    check('K.20a entering a block editor registers a document-level mousedown listener',
      editor !== undefined && handlers.length === 1,
      `editor=${editor === undefined ? 'none' : 'yes'} mousedown=${handlers.length}`)

    // 正文里面按下：继续编辑。这是负控——没有它，「点了就失焦」也能全绿，
    // 但那样用户点自己正在写的那一段都会被打断。
    if (handlers.length === 1) handlers[0]({ target: inside })
    const stillInside = await settle(rendered.runtime)
    check('K.20b pressing inside the document body keeps the editor open',
      editorOf(stillInside) !== undefined,
      `editor=${editorOf(stillInside) === undefined ? 'closed' : 'kept'}`)

    // 正文外面按下：立刻退回渲染态。
    if (handlers.length === 1) handlers[0]({ target: outside })
    const left = await settle(rendered.runtime)
    check('K.20c pressing outside the document body closes the block editor',
      editorOf(left) === undefined && docSlots(left).length >= 1,
      `editor=${editorOf(left) === undefined ? 'closed' : 'still open'} slots=${docSlots(left).length}`)

    // 退出编辑后监听必须摘掉：留在 document 上就是一次泄漏，而且下次渲染态
    // 下随便点哪里都会触发一次无意义的 stopEditing。
    const afterLeft = rendered.documentListeners.filter((entry) => entry.type === 'mousedown')
    check('K.20d leaving the editor removes the listener again',
      afterLeft.length === 0,
      `mousedown=${afterLeft.length}`)
    void editing
  }

  // --- K.21 左列右键菜单：点中一行是文件操作，点空白处只有粘贴 ---
  //
  // 用户原话：「左侧文档列表，选中文档右键，需要弹出重命名、删除、复制这些选项。
  // 右键空白处就是粘贴选项」，并确认复制/粘贴是**文件管理器式**的：复制记下这份
  // 文档的名字，粘贴生成它的副本（不是把正文写进系统剪贴板）。
  const menuNodes = (tree) => matching(tree, (node) => {
    const props = node.props
    return props !== null && props !== undefined && typeof props.className === 'string'
      && props.className.split(/\s+/).includes('cw-menu')
  })
  const menuLabels = (tree) => matching(tree, (node) => {
    const props = node.props
    return props !== null && props !== undefined && typeof props.className === 'string'
      && props.className.split(/\s+/).includes('cw-menu-item')
  }).map((node) => collectText(node.children, []).join(''))
  const menuItem = (tree, label) => matching(tree, (node) => {
    const props = node.props
    return props !== null && props !== undefined && typeof props.className === 'string'
      && props.className.split(/\s+/).includes('cw-menu-item')
      && collectText(node.children, []).join('') === label
  })[0]
  /** 模拟一次右键：实现会调 preventDefault / stopPropagation，读 clientX / clientY。 */
  const rightClick = async (node, rendered, x, y) => {
    // 节点上没有 onContextMenu（实现被改坏了）时不能抛：一抛整个用例文件就崩，
    // 后面每条断言都跑不到，负控会误以为「没变红」。返回空结果，让断言去报。
    if (node === undefined || node === null || node.props.onContextMenu === undefined) {
      return { tree: await settle(rendered.runtime), prevented: false, stopped: false }
    }
    let prevented = false
    let stopped = false
    await node.props.onContextMenu({
      clientX: x === undefined ? 120 : x,
      clientY: y === undefined ? 90 : y,
      preventDefault() { prevented = true },
      stopPropagation() { stopped = true },
    })
    return { tree: await settle(rendered.runtime), prevented, stopped }
  }
  /** 点一个可能不存在的节点：缺了就原样返回，同样是为了不把用例文件打断。 */
  const clickMaybe = async (node, rendered) => {
    if (node === undefined || node === null || node.props.onClick === undefined) {
      return settle(rendered.runtime)
    }
    await node.props.onClick()
    return settle(rendered.runtime)
  }
  const itemsBox = (tree) => matching(tree, (node) => {
    const props = node.props
    return props !== null && props !== undefined && typeof props.className === 'string'
      && props.className.split(/\s+/).includes('cw-docs-items')
  })[0]

  {
    const { rendered, withDoc } = await openDocs(projectState())
    // 没右键之前不该有菜单。
    check('K.21a no menu is drawn before anything is right-clicked',
      menuNodes(withDoc).length === 0,
      `menus=${menuNodes(withDoc).length}`)

    const first = docItems(withDoc)[0]
    const opened = await rightClick(first, rendered, 120, 90)
    check('K.21b right-clicking a document offers 引用到对话 / 重命名 / 复制 / 删除, in that order',
      JSON.stringify(menuLabels(opened.tree)) === JSON.stringify(['引用到对话', '重命名', '复制', '删除']),
      JSON.stringify(menuLabels(opened.tree)))
    // 菜单必须是 fixed + 视口坐标，否则会被列表的 overflow 裁掉一半。
    const menu = menuNodes(opened.tree)[0]
    const menuStyle = menu === undefined ? undefined : menu.props.style
    check('K.21c the menu is positioned at the click point in viewport coordinates',
      menuStyle !== undefined && menuStyle.left === '120px' && menuStyle.top === '90px'
        && opened.prevented && opened.stopped,
      menuStyle === undefined ? 'no inline style' : `left=${menuStyle.left} top=${menuStyle.top}`
        + ` prevented=${opened.prevented} stopped=${opened.stopped}`)

    // 空白处右键：只有粘贴，而且剪贴板还空着，所以禁用。
    const blankMenu = await rightClick(itemsBox(opened.tree), rendered, 40, 200)
    check('K.21d right-clicking the empty area offers 新建 and 粘贴, 粘贴 disabled until something is copied',
      JSON.stringify(menuLabels(blankMenu.tree)) === JSON.stringify(['新建', '粘贴'])
        && menuItem(blankMenu.tree, '粘贴') !== undefined
        && menuItem(blankMenu.tree, '粘贴').props.disabled === true
        && menuItem(blankMenu.tree, '新建').props.disabled !== true,
      `labels=${JSON.stringify(menuLabels(blankMenu.tree))}`
        + ` disabled=${String(menuItem(blankMenu.tree, '粘贴') && menuItem(blankMenu.tree, '粘贴').props.disabled)}`)

    // 点「复制」：记下名字、关菜单、给一句提示。
    const reopened = await rightClick(docItems(blankMenu.tree)[0], rendered)
    const copied = await clickMaybe(menuItem(reopened.tree, '复制'), rendered)
    check('K.21e 复制 remembers the document name, closes the menu and says so',
      menuNodes(copied).length === 0 && textOf(copied).includes('已复制 设计文档.md'),
      `menus=${menuNodes(copied).length} text=${textOf(copied).slice(0, 80)}`)

    // 再右键空白处：粘贴现在可用，点下去是**复制一份**（POST /docs/copy）。
    const pasteMenu = await rightClick(itemsBox(copied), rendered)
    check('K.21f after a copy the 粘贴 item becomes available',
      menuItem(pasteMenu.tree, '粘贴') !== undefined && menuItem(pasteMenu.tree, '粘贴').props.disabled !== true,
      `disabled=${String(menuItem(pasteMenu.tree, '粘贴') && menuItem(pasteMenu.tree, '粘贴').props.disabled)}`)
    const pasted = await clickMaybe(menuItem(pasteMenu.tree, '粘贴'), rendered)
    check('K.21g 粘贴 duplicates the remembered document under a 副本 name',
      JSON.stringify(postsTo(rendered, '/docs/copy')) === JSON.stringify([
        { method: 'POST', body: { project: 'E:/work/game-a/MyGame', from: '设计文档.md', to: '设计文档 副本.md' } },
      ]),
      JSON.stringify(postsTo(rendered, '/docs/copy')))

    // 粘贴第二次要拿到另一个名字，否则第二次必然撞重名。列表桩没变（还是那一份），
    // 所以这里验的是「同一个剪贴板连续粘两次得到两个不同的目标名」。
    const again = await rightClick(itemsBox(pasted), rendered)
    await clickMaybe(menuItem(again.tree, '粘贴'), rendered)
    const copyPosts = postsTo(rendered, '/docs/copy')
    check('K.21h pasting twice produces two different names instead of colliding',
      copyPosts.length === 2 && copyPosts[1].body.to === '设计文档 副本 2.md',
      JSON.stringify(copyPosts.map((entry) => entry.body.to)))
  }

  // --- K.21i 重命名是就地换行，走 /docs/rename，且名字没变就不发请求 ---
  {
    const { rendered, withDoc } = await openDocs(projectState())
    const opened = await rightClick(docItems(withDoc)[0], rendered)
    const renaming = await clickMaybe(menuItem(opened.tree, '重命名'), rendered)
    const input = matching(renaming, (node) => node.tag === 'input'
      && propIs(node, 'aria-label', '重命名文档'))[0]
    check('K.21i 重命名 turns that row into an input prefilled with the name, without the .md suffix',
      input !== undefined && input.props.value === '设计文档'
        && menuNodes(renaming).length === 0,
      input === undefined
        ? 'no input'
        : `value=${JSON.stringify(input.props.value)} menus=${menuNodes(renaming).length}`)

    if (input !== undefined) await input.props.onChange({ target: { value: '战斗设计' } })
    const typed = await settle(rendered.runtime)
    const live = matching(typed, (node) => node.tag === 'input' && propIs(node, 'aria-label', '重命名文档'))[0]
    if (live !== undefined) await live.props.onBlur()
    await settle(rendered.runtime)
    check('K.21j blurring a changed name posts it to /docs/rename, with .md re-appended',
      JSON.stringify(postsTo(rendered, '/docs/rename')) === JSON.stringify([
        { method: 'POST', body: { project: 'E:/work/game-a/MyGame', from: '设计文档.md', to: '战斗设计.md' } },
      ]),
      JSON.stringify(postsTo(rendered, '/docs/rename')))
  }

  {
    // 名字一个字都没改：收起即可，不要发一个把文件改成自己名字的请求。
    const { rendered, withDoc } = await openDocs(projectState())
    const opened = await rightClick(docItems(withDoc)[0], rendered)
    const renaming = await clickMaybe(menuItem(opened.tree, '重命名'), rendered)
    const input = matching(renaming, (node) => node.tag === 'input'
      && propIs(node, 'aria-label', '重命名文档'))[0]
    if (input !== undefined) await input.props.onBlur()
    const closed = await settle(rendered.runtime)
    check('K.21k blurring an unchanged name just closes the row and posts nothing',
      postsTo(rendered, '/docs/rename').length === 0
        && matching(closed, (node) => node.tag === 'input' && propIs(node, 'aria-label', '重命名文档')).length === 0,
      `posts=${JSON.stringify(postsTo(rendered, '/docs/rename'))}`)
  }

  {
    // 菜单里的「删除」走已有的确认条，不是直接删——右键菜单点歪一格的代价太大。
    const { rendered, withDoc } = await openDocs(projectState())
    const opened = await rightClick(docItems(withDoc)[0], rendered)
    const asked = await clickMaybe(menuItem(opened.tree, '删除'), rendered)
    check('K.21l 删除 from the menu still asks for confirmation instead of deleting outright',
      menuNodes(asked).length === 0 && buttonText(asked, '确定删除') !== undefined
        && postsTo(rendered, '/docs/delete').length === 0,
      `confirm=${buttonText(asked, '确定删除') !== undefined} posts=${postsTo(rendered, '/docs/delete').length}`)
  }

  {
    // 点菜单外面 / 按 Esc 都要收起。监听挂在 document 上，因为点击可能落在
    // 列表和菜单之外（正文区）。
    const { rendered, withDoc } = await openDocs(projectState())
    const opened = await rightClick(docItems(withDoc)[0], rendered)
    const handlers = rendered.documentListeners
    const downHandlers = handlers.filter((entry) => entry.type === 'mousedown').map((entry) => entry.handler)
    check('K.21m an open menu registers a document-level mousedown listener',
      menuNodes(opened.tree).length === 1 && downHandlers.length === 1,
      `menus=${menuNodes(opened.tree).length} mousedown=${downHandlers.length}`)
    if (downHandlers.length === 1) downHandlers[0]({ target: { nodeType: 1 } })
    const closed = await settle(rendered.runtime)
    check('K.21n pressing anywhere else closes the menu',
      menuNodes(closed).length === 0,
      `menus=${menuNodes(closed).length}`)

    // --- K.21o 空白处菜单的「新建」直接长出一行输入框，和工具栏按钮同一套 ---
    // 两条路径必须落到同一个 state（`naming=true` + 空名字），否则用户会看到
    // 两种不同的新建手感。
    const createMenu = await rightClick(itemsBox(closed), rendered)
    const afterNew = await clickMaybe(menuItem(createMenu.tree, '新建'), rendered)
    const newInput = matching(afterNew, (node) => node.tag === 'input'
      && propIs(node, 'aria-label', '新文档名'))[0]
    const newRow = matching(afterNew, (node) => {
      const props = node.props
      return props !== null && props !== undefined && typeof props.className === 'string'
        && props.className.split(/\s+/).includes('cw-docs-item-naming')
    })[0]
    check('K.21o 新建 in the empty-area menu opens the same inline naming row as the toolbar button',
      menuNodes(afterNew).length === 0
        && newInput !== undefined
        && newInput.props.value === ''
        && newInput.props.autoFocus === true
        && newRow !== undefined,
      `menus=${menuNodes(afterNew).length} input=${newInput === undefined ? 'none' : JSON.stringify(newInput.props.value)} row=${newRow === undefined ? 'none' : 'yes'}`)
  }
}

// ---------------------------------------------------------------------------
// L. 场景页：只读树、缩略图、单击选中/折叠、双击放大、灯箱滚轮缩放、重新读取、空与错误状态。
//
// 服务端那半由 scripts/verify-scene-tree.mjs 守（它读真的 .scene 文件）；这里守
// 客户端这半——同样的载荷画出来是不是那么回事。载荷用 SCENE_TREE / SCENE_LIST，
// 四种要画的东西各一个：两个并列根、两层子树、一个 active:false、一个带贴图。
// ---------------------------------------------------------------------------
{
  console.log('\nL. the 场景 tab')

  const tabButton = (tree, label) => matching(tree, (node) => node.tag === 'button'
    && typeof node.props.className === 'string' && node.props.className.split(/\s+/).includes('cw-tab')
    && collectText(node.children, []).join('').includes(label))[0]

  /**
   * 单个节点上是否带某个 class。
   *
   * 不能直接用文件里那个 `hasClass(tree, name)`：它收的是一棵树、答的是
   * 「这棵树里有没有」。图标和角标的 className 都带可选后缀（`cw-scene-off`），
   * 也不能用 `propIs` 的严格相等。
   */
  const hasClassOn = (node, className) => {
    const props = node.props
    if (props === null || props === undefined || typeof props.className !== 'string') return false
    return props.className.split(/\s+/).includes(className)
  }

  /** 卡片：className 里带 cw-scene-card 的那个 div。 */
  const cards = (tree) => matching(tree, (node) => typeof node.props.className === 'string'
    && node.props.className.split(/\s+/).includes('cw-scene-card'))

  /** 卡片的节点名（.cw-scene-label 的文字）。 */
  const cardName = (card) => {
    const label = matching(card, (node) => propIs(node, 'className', 'cw-scene-label'))[0]
    return label === undefined ? '' : collectText(label.children, []).join('')
  }

  const cardByLabel = (tree, name) => cards(tree).filter((card) => cardName(card) === name)[0]

  /** 渲染 → 切到场景页。 */
  async function openScene(state, options) {
    const rendered = await renderTab(srcSource, state, options)
    const onTab = await clickAndSettle(tabButton(rendered.tree, '场景'), rendered)
    return { rendered, tree: onTab }
  }

  const sceneMetaText = (tree) => {
    const meta = matching(tree, (node) => propIs(node, 'className', 'cw-scene-meta'))[0]
    return meta === undefined ? '' : collectText(meta.children, []).join('')
  }

  const sceneSelect = (tree) => matching(tree, (node) => node.tag === 'select'
    && propIs(node, 'aria-label', '场景'))[0]

  // --- L.1–L.6 树按层级画出来 ---
  {
    const { rendered, tree } = await openScene(projectState())
    const labels = cards(tree).map(cardName)
    check('L.1 the 场景 tab draws every node of the tree, in file order',
      labels.join(',') === 'Main Camera,Canvas,Title,Hidden', JSON.stringify(labels))
    // 层级不是靠顺序看出来的（摊平后顺序也差不多），要按嵌套深度看：
    // Title / Hidden 必须挂在 Canvas 那一支的 .cw-scene-kids 里，而不是跟它平级。
    // 注意卡片和 kids 是兄弟（.cw-scene-branch 的两个孩子），不是父子——所以
    // 要先找到装着 Canvas 卡片的那一支，再从那一支往下数。
    const canvas = cardByLabel(tree, 'Canvas')
    const canvasBranch = canvas === undefined
      ? undefined
      : matching(tree, (node) => hasClassOn(node, 'cw-scene-branch')
        && matching(node, (inner) => inner === canvas).length === 1)[0]
    const kids = canvasBranch === undefined
      ? []
      : matching(canvasBranch, (node) => hasClassOn(node, 'cw-scene-kid')).map((kid) => {
          const card = cards(kid)[0]
          return card === undefined ? '' : cardName(card)
        })
    check('L.2 Title and Hidden are nested under Canvas, not siblings of it',
      kids.join(',') === 'Title,Hidden', JSON.stringify(kids))
    check('L.3 the scene bar names the node count', sceneMetaText(tree).indexOf('4 个节点') !== -1,
      JSON.stringify(sceneMetaText(tree)))
    // 种子必须用服务端记着的那个（Battle），不是列表第一个（Main）。写反了这条就红。
    const select = sceneSelect(tree)
    check('L.4 the dropdown is seeded from the remembered scene, not from the first entry',
      select !== undefined && select.props.value === 'assets/scenes/Battle.scene',
      select === undefined ? 'no select' : JSON.stringify(select.props.value))
    const options = select === undefined
      ? []
      : matching(select, (node) => node.tag === 'option').map((node) => collectText(node.children, []).join(''))
    check('L.5 the dropdown lists the scenes, subdirectory ones with their folder',
      options.join(',') === 'Main,scenes/Battle', JSON.stringify(options))
    check('L.6 the tree really asked /scene/tree for the remembered scene',
      rendered.fetchStub.calls.some((call) => call.indexOf('/scene/tree') !== -1
        && decodeURIComponent(call).indexOf('path=assets/scenes/Battle.scene') !== -1),
      JSON.stringify(rendered.fetchStub.calls.filter((call) => call.indexOf('/scene/tree') !== -1)))
  }

  // --- L.7–L.10 未激活与缩略图 ---
  {
    const { tree } = await openScene(projectState())
    const hidden = cardByLabel(tree, 'Hidden')
    check('L.7 an inactive node is still drawn, marked with cw-scene-off',
      hidden !== undefined && hidden.props.className.split(/\s+/).includes('cw-scene-off'),
      hidden === undefined ? 'no Hidden card' : hidden.props.className)
    // title 要说明白「为什么它淡」——只看透明度用户会以为是 hover 状态。
    check('L.8 the inactive card explains itself in its title',
      hidden !== undefined && String(hidden.props.title).indexOf('未激活') !== -1,
      hidden === undefined ? 'no card' : JSON.stringify(hidden.props.title))
    const title = cardByLabel(tree, 'Title')
    const shot = title === undefined ? undefined : matching(title, (node) => propIs(node, 'className', 'cw-scene-shot'))[0]
    const img = shot === undefined ? undefined : matching(shot, (node) => node.tag === 'img')[0]
    check('L.9 a node with a sprite frame draws a real thumbnail through /assets/raw',
      img !== undefined
        && decodeURIComponent(String(img.props.src)).indexOf('/assets/raw?path=assets/textures/title.png') !== -1,
      img === undefined ? 'no img' : decodeURIComponent(String(img.props.src)))
    // 没有贴图的节点不能拼一个空 path 去请求，那会挂一张破图。
    const camera = cardByLabel(tree, 'Main Camera')
    const cameraShot = camera === undefined ? undefined : matching(camera, (node) => propIs(node, 'className', 'cw-scene-shot'))[0]
    check('L.10 a node without a sprite frame draws a placeholder glyph, not a broken image',
      cameraShot !== undefined
        && matching(cameraShot, (node) => node.tag === 'img').length === 0
        && matching(cameraShot, (node) => propIs(node, 'className', 'cw-scene-shot-none')).length === 1,
      cameraShot === undefined ? 'no shot' : collectText(cameraShot.children, []).join(''))
  }

  // --- L.11–L.13 组件图标 ---
  {
    const { tree } = await openScene(projectState())
    // 图标和角标的 className 都带可选后缀（`cw-scene-off`），所以只能按
    // 「分词后含这一类」匹配；propIs 是严格相等，会把带后缀的那个漏掉。
    const icons = (name) => {
      const card = cardByLabel(tree, name)
      return card === undefined ? [] : matching(card, (node) => hasClassOn(node, 'cw-scene-icon'))
    }
    const hiddenCard = cardByLabel(tree, 'Hidden')
    const more = hiddenCard === undefined
      ? []
      : matching(hiddenCard, (node) => hasClassOn(node, 'cw-scene-more'))
    // Hidden 挂 5 个可见组件 + 1 个 cc.UITransform：画 4 个，剩 1 个 → 「+1」。
    // 若 rest 从筛之前的 6 算，会变成 +2，角标凭空多一个。
    check('L.11 at most four component icons are drawn, and the remainder is +N',
      icons('Hidden').length === 4
        && more.length === 1 && collectText(more[0].children, []).join('') === '+1',
      'icons=' + icons('Hidden').length + ' more=' + (more.length === 0 ? 'none' : collectText(more[0].children, []).join('')))
    // cc.UITransform 是噪声：Canvas 只挂它和 cc.Canvas，应当只画 1 个图标。
    check('L.12 cc.UITransform is treated as noise and not drawn',
      icons('Canvas').length === 1, icons('Canvas').length + ' icon(s)')
    // 禁用的组件要能分辨：Button 是 enabled:false，它的图标要带 cw-scene-off。
    const buttonIcon = icons('Hidden').filter((icon) => String(icon.props.title).indexOf('cc.Button') === 0)[0]
    check('L.13 a disabled component is marked in both class and title',
      buttonIcon !== undefined
        && buttonIcon.props.className.split(/\s+/).includes('cw-scene-off')
        && String(buttonIcon.props.title).indexOf('已禁用') !== -1,
      buttonIcon === undefined ? 'no Button icon' : JSON.stringify({ cls: buttonIcon.props.className, title: buttonIcon.props.title }))
  }

  // --- L.14–L.17 点卡片折叠子树 ---
  {
    const { rendered, tree } = await openScene(projectState())
    const canvas = cardByLabel(tree, 'Canvas')
    const fold = canvas === undefined ? undefined : matching(canvas, (node) => propIs(node, 'className', 'cw-scene-fold'))[0]
    check('L.14 a node with children carries a fold badge showing how many',
      fold !== undefined && collectText(fold.children, []).join('') === '▾ 2',
      fold === undefined ? 'no fold badge' : collectText(fold.children, []).join(''))
    const collapsed = canvas === undefined ? tree : await clickAndSettle(canvas, rendered)
    const names = cards(collapsed).map(cardName)
    check('L.15 clicking a card collapses its subtree', names.join(',') === 'Main Camera,Canvas',
      JSON.stringify(names))
    const refold = cardByLabel(collapsed, 'Canvas')
    const badge = refold === undefined ? undefined : matching(refold, (node) => propIs(node, 'className', 'cw-scene-fold'))[0]
    check('L.16 the collapsed badge reads ▸ N',
      badge !== undefined && collectText(badge.children, []).join('') === '▸ 2',
      badge === undefined ? 'no badge' : collectText(badge.children, []).join(''))
    // 叶子卡片也有 onClick 了：它只选中、不折叠——点了之后卡片还是那两张，
    // 而且选中框从 Canvas 挪到它身上（一次只有一个选中）。
    const leaf = cardByLabel(collapsed, 'Main Camera')
    const afterLeaf = leaf === undefined ? collapsed : await clickAndSettle(leaf, rendered)
    const picked = cardByLabel(afterLeaf, 'Main Camera')
    const canvasAfter = cardByLabel(afterLeaf, 'Canvas')
    check('L.17 a leaf card is selectable, collapses nothing, and takes the frame from the previous pick',
      leaf !== undefined && leaf.props.onClick !== undefined
        && cards(afterLeaf).map(cardName).join(',') === 'Main Camera,Canvas'
        && picked !== undefined && hasClassOn(picked, 'cw-scene-card-on')
        && canvasAfter !== undefined && !hasClassOn(canvasAfter, 'cw-scene-card-on'),
      `cards=${JSON.stringify(cards(afterLeaf).map(cardName))}`
        + ` leaf=${picked === undefined ? 'none' : picked.props.className}`
        + ` canvas=${canvasAfter === undefined ? 'none' : canvasAfter.props.className}`)
  }

  // --- L.18–L.21 重新读取 ---
  {
    const { rendered, tree } = await openScene(projectState())
    const before = rendered.fetchStub.calls.filter((call) => call.indexOf('/scene/tree') !== -1).length
    const reload = matching(tree, (node) => node.tag === 'button'
      && collectText(node.children, []).join('') === '重新读取')[0]
    check('L.18 the bar has a 重新读取 button', reload !== undefined,
      reload === undefined ? 'no button' : collectText(reload.children, []).join(''))
    const after = reload === undefined ? tree : await clickAndSettle(reload, rendered)
    const later = rendered.fetchStub.calls.filter((call) => call.indexOf('/scene/tree') !== -1).length
    check('L.19 pressing it fetches the tree again', later === before + 1, before + ' → ' + later)
    // 「重新读取」要的是磁盘现在的样子，所以那一次请求得绕过服务端的缩略图
    // 索引缓存；但切场景时不该绕过——缓存正是为了切场景快。
    const reloadCall = rendered.fetchStub.calls.filter((call) => call.indexOf('/scene/tree') !== -1).pop()
    check('L.19b a reload asks the server to rebuild its index, a plain read does not',
      String(reloadCall).indexOf('fresh=1') !== -1,
      String(reloadCall))
    check('L.20 it explains why it exists: unsaved editor changes are invisible',
      reload !== undefined && String(reload.props.title).indexOf('没保存') !== -1,
      reload === undefined ? 'no button' : JSON.stringify(reload.props.title))
    // 重新读取不许把折叠状态一起清掉——用户刚收起来的子树不该自己弹开。
    const canvas = cardByLabel(after, 'Canvas')
    const collapsed = canvas === undefined ? after : await clickAndSettle(canvas, rendered)
    const reload2 = matching(collapsed, (node) => node.tag === 'button'
      && collectText(node.children, []).join('') === '重新读取')[0]
    const again = reload2 === undefined ? collapsed : await clickAndSettle(reload2, rendered)
    check('L.21 a reload keeps the collapsed subtrees collapsed',
      cards(again).map(cardName).join(',') === 'Main Camera,Canvas',
      JSON.stringify(cards(again).map(cardName)))
  }

  // --- L.22–L.23 换场景 ---
  {
    const { rendered, tree } = await openScene(projectState())
    const select = sceneSelect(tree)
    const switched = select === undefined ? tree : await (async () => {
      await select.props.onChange({ target: { value: 'assets/Main.scene' } })
      return settle(rendered.runtime)
    })()
    const posts = rendered.fetchStub.requests
      .filter((entry) => entry.url.split('?')[0] === ROUTE_PREFIX + '/scene/select'
        && entry.init !== undefined && entry.init.method === 'POST')
      .map((entry) => JSON.parse(entry.init.body))
    check('L.22 picking another scene tells the server, so a refresh keeps it',
      posts.length === 1 && posts[0].path === 'assets/Main.scene', JSON.stringify(posts))
    const next = sceneSelect(switched)
    check('L.23 the dropdown follows the pick',
      next !== undefined && next.props.value === 'assets/Main.scene',
      next === undefined ? 'no select' : JSON.stringify(next.props.value))
  }

  // --- L.24–L.25 空场景 ---
  {
    const emptyTree = Object.assign({}, SCENE_TREE, { roots: [], nodeCount: 0 })
    const { tree } = await openScene(projectState(), { sceneTree: emptyTree })
    check('L.24 an empty scene shows a sentence instead of an empty canvas',
      collectText(tree, []).join('').indexOf('这个场景还没有节点') !== -1,
      collectText(tree, []).join('').slice(0, 120))
    check('L.25 an empty scene is not an error: no error bar, no canvas',
      matching(tree, (node) => propIs(node, 'role', 'alert')).length === 0
        && matching(tree, (node) => propIs(node, 'className', 'cw-scene-canvas')).length === 0,
      'alerts=' + matching(tree, (node) => propIs(node, 'role', 'alert')).length)
  }

  // --- L.26 没有 .scene 的项目 ---
  {
    const { tree } = await openScene(projectState(), {
      sceneList: { root: 'E:/work/game-a/MyGame', selected: null, truncated: false, scenes: [] },
    })
    check('L.26 a project with no .scene says so and points at the way out',
      collectText(tree, []).join('').indexOf('还没有 .scene 文件') !== -1,
      collectText(tree, []).join('').slice(0, 140))
  }

  // --- L.27 读不动一个场景 ---
  {
    const { tree } = await openScene(projectState(), { sceneTreeFails: true })
    check('L.27 a scene that cannot be read draws the error bar instead of spinning forever',
      matching(tree, (node) => propIs(node, 'role', 'alert')).length === 1
        && collectText(tree, []).join('').indexOf('加载中') === -1,
      collectText(tree, []).join('').slice(0, 140))
  }

  // --- L.28 截断 ---
  {
    const { tree } = await openScene(projectState(), {
      sceneTree: Object.assign({}, SCENE_TREE, { truncated: true }),
    })
    check('L.28 a truncated tree says so instead of silently dropping nodes',
      collectText(tree, []).join('').indexOf('节点太多') !== -1,
      collectText(tree, []).join('').slice(0, 140))
  }

  // --- L.29–L.33 单击选中/折叠、双击放大、滚轮缩放 ---
  {
    const { rendered, tree } = await openScene(projectState())
    const lightboxes = (target) => matching(target, (node) => propIs(node, 'className', 'cw-lightbox'))
    check('L.29 no lightbox is drawn before a thumbnail is touched',
      lightboxes(tree).length === 0, `lightboxes=${lightboxes(tree).length}`)
    const title = cardByLabel(tree, 'Title')
    const shot = title === undefined ? undefined : matching(title, (node) => propIs(node, 'className', 'cw-scene-shot'))[0]
    const img = shot === undefined ? undefined : matching(shot, (node) => node.tag === 'img')[0]
    // 图片上不能有自己的 onClick：单击要冒泡到卡片，「点卡片选中/折叠」对整张卡片
    // 成立，缩略图也算。
    const single = title === undefined ? tree : await clickAndSettle(title, rendered)
    const pickedTitle = cardByLabel(single, 'Title')
    check('L.30 a single click opens no lightbox, frames the card, and is left to the card',
      img !== undefined && img.props.onClick === undefined
        && lightboxes(single).length === 0
        && pickedTitle !== undefined && hasClassOn(pickedTitle, 'cw-scene-card-on'),
      `img.onClick=${img === undefined ? 'no img' : typeof img.props.onClick}`
        + ` lightboxes=${lightboxes(single).length}`
        + ` title=${pickedTitle === undefined ? 'none' : pickedTitle.props.className}`)
    const zoomed = img === undefined || img.props.onDoubleClick === undefined ? single : await (async () => {
      await img.props.onDoubleClick({})
      return settle(rendered.runtime)
    })()
    const box = lightboxes(zoomed)[0]
    const big = box === undefined ? undefined : matching(box, (node) => propIs(node, 'className', 'cw-lightbox-img'))[0]
    check('L.31 double-clicking a thumbnail opens that image in a lightbox',
      big !== undefined
        && decodeURIComponent(String(big.props.src)).indexOf('/assets/raw?path=assets/textures/title.png') !== -1,
      big === undefined ? 'no lightbox img' : decodeURIComponent(String(big.props.src)))

    // 滚轮缩放：倍率记在灯箱组件自己的 state 里，这里读图片上的 transform。
    const scaleOf = (target) => {
      const lightbox = lightboxes(target)[0]
      const image = lightbox === undefined
        ? undefined
        : matching(lightbox, (node) => propIs(node, 'className', 'cw-lightbox-img'))[0]
      const style = image === undefined ? undefined : image.props.style
      if (style === undefined || style === null || typeof style.transform !== 'string') return null
      const found = /scale\(([^)]+)\)/.exec(style.transform)
      return found === null ? null : Number(found[1])
    }
    const wheelOn = async (target, deltaY) => {
      const lightbox = lightboxes(target)[0]
      if (lightbox === undefined || lightbox.props.onWheel === undefined) return target
      await lightbox.props.onWheel({ deltaY })
      return settle(rendered.runtime)
    }
    const up = await wheelOn(zoomed, -100)
    const upAgain = await wheelOn(up, -100)
    const down = await wheelOn(upAgain, 100)
    check('L.32 the wheel zooms the lightbox image in and out',
      scaleOf(zoomed) === 1 && scaleOf(up) > 1 && scaleOf(upAgain) > scaleOf(up) && scaleOf(down) < scaleOf(upAgain),
      `1 → ${scaleOf(up)} → ${scaleOf(upAgain)} → ${scaleOf(down)}`)
    let biggest = upAgain
    for (let index = 0; index < 20; index += 1) biggest = await wheelOn(biggest, -100)
    let smallest = biggest
    for (let index = 0; index < 45; index += 1) smallest = await wheelOn(smallest, 100)
    check('L.33 zooming stops at both ends instead of running away',
      scaleOf(biggest) === 8 && scaleOf(smallest) === 0.25,
      `max=${scaleOf(biggest)} min=${scaleOf(smallest)}`)
  }

  // 没有项目时进不到这里：标签行只在选了项目后才画（J 组已守），
  // 所以 ScenePage 的 project === null 分支是防御性的，没有可点的入口可以测。
}

// ---------------------------------------------------------------------------
// Summary.
// ---------------------------------------------------------------------------

// 收掉所有渲染留下的定时器，否则轮询会让进程一直挂在这里。
// 这条断言必须排在 summary 之前才算得进总数：漏掉释放时前面 118 条依然全绿，
// 只有进程退不出去，所以「没有遗留定时器」本身也得是一条断言。
releaseAllRuntimes()
const leakedTimers = process.getActiveResourcesInfo().filter((kind) => kind === 'Timeout').length
check('Z.1 releasing the render runtimes leaves no polling timers behind', leakedTimers === 0, `${leakedTimers} still active`)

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
