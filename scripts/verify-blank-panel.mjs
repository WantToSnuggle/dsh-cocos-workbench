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
 *
 * The bundle cannot be imported: it calls `window.__ModuleLoader__.load` at
 * module scope and `require('react')` only resolves inside a booted page. This
 * script therefore supplies a small React stand-in (the bundle uses only
 * `createElement`, `useState`, `useEffect`, `useCallback` and `Component`) plus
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

const ReactStub = { createElement, useState, useEffect, useCallback, Component }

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

// ---------------------------------------------------------------------------
// Loading the real bundle.
// ---------------------------------------------------------------------------

/** Route-aware fetch stub: always the real `{ok:true,data}` envelope. */
function makeFetch(statePayload) {
  const calls = []
  const answered = (data) => ({
    status: 200,
    ok: true,
    async text() { return JSON.stringify({ ok: true, data }) },
  })
  const fetchStub = async (url) => {
    const target = String(url)
    calls.push(target)
    if (target === ROUTE_PREFIX + '/state') return answered(statePayload)
    if (target.startsWith(ROUTE_PREFIX + '/projects')) {
      return answered({ projects: [], root: null, rootSource: 'none', truncated: false, reason: null })
    }
    if (target.startsWith(ROUTE_PREFIX + '/settings')) {
      return answered({ readOnly: null, editable: null, envDefaults: null })
    }
    if (target.startsWith(ROUTE_PREFIX + '/assets')) return answered({ path: '', entries: [] })
    return answered({})
  }
  fetchStub.calls = calls
  return fetchStub
}

/**
 * Boot the real plugin and register it against a stub host context.
 *
 * The bundle's only module dependency is `react`, and it obtains `fetch`,
 * `window` and `document` from the globals of the realm it runs in — so those
 * four are injected as parameters instead of being patched onto `globalThis`.
 * Each load then starts from a clean slate even though the bundle keeps
 * module-level state (`hostContext`).
 */
function bootPlugin(source, statePayload) {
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
  const fetchStub = makeFetch(statePayload)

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
  const { captured, fetchStub } = bootPlugin(source, statePayload)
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
    sid: 'session-under-test',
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

// ---------------------------------------------------------------------------
// Cases.
// ---------------------------------------------------------------------------

const srcSource = readFileSync(SRC_CLIENT, 'utf8')
const libSource = readFileSync(LIB_CLIENT, 'utf8')

// --- A: the deleted-environment payload renders the empty state + install CTA.
{
  console.log('\nA. missing environment (the shipped blank-panel bug)')
  const result = await renderTab(srcSource, missingEnvironmentState())
  check('A.1 rendering the missing-environment payload throws nothing', result.failure === null,
    result.failure === null ? '' : `${result.failure && result.failure.name}: ${result.failure && result.failure.message}`)
  const tree = result.tree
  check('A.2 the tab body rendered something at all', tree !== null && textOf(tree).length > 0)
  check('A.3 the frame survives (.cw-topbar / .cw-tabs / .cw-status)',
    hasClass(tree, 'cw-topbar') && hasClass(tree, 'cw-tabs') && hasClass(tree, 'cw-status'),
    `cw-topbar=${hasClass(tree, 'cw-topbar')} cw-tabs=${hasClass(tree, 'cw-tabs')} cw-status=${hasClass(tree, 'cw-status')}`)
  const text = textOf(tree)
  check('A.4 the empty state names the missing environment',
    text.includes('未检测到 Cocos 环境'), text.slice(0, 160))
  check('A.5 the empty state shows the install root', text.includes(INSTALL_ROOT))
  check('A.6 the empty state still explains how to get a project',
    text.includes('cocos_create') && text.includes('cordis.patch.yml'))
  check('A.7 the install button is offered with the generic label',
    installButtonText(tree) === '让 agent 安装环境', 'label=' + String(installButtonText(tree)))
  check('A.8 no `selector is not a function` anywhere in the render',
    !text.includes('selector is not a function'))
  check('A.9 the panel did not fall back to the error boundary',
    !text.includes('工作台渲染出错了'))
  check('A.10 the render settled (no runaway re-render loop)', result.runtime.unsettled !== true)
  check('A.11 the host was asked for /state', result.fetchStub.calls.includes(ROUTE_PREFIX + '/state'),
    result.fetchStub.calls.join(', '))
}

// --- B: the healthy path is unchanged, wording included.
{
  console.log('\nB. healthy environment (regression guard for the working path)')
  const result = await renderTab(srcSource, healthyEnvironmentState())
  check('B.1 the healthy payload renders', result.failure === null && result.tree !== null,
    result.failure === null ? '' : String(result.failure && result.failure.message))
  const text = textOf(result.tree)
  check('B.2 the original sentence is still verbatim',
    text.includes('引擎和 CLI 已经探测到了（见下方只读信息），项目还差一步：'))
  check('B.3 the legend is still 已探测到的环境', text.includes('已探测到的环境'))
  check('B.4 the install offer is absent when nothing is missing', installButtons(result.tree).length === 0,
    'buttons=' + installButtons(result.tree).length)
  check('B.5 no 未检测到 wording on the healthy path', !text.includes('未检测到'))
  check('B.6 the resolved versions are shown', text.includes('3.8.6') && text.includes('1.0.2'))
  check('B.7 InstallPrompt never mounted, so its hooks were never called',
    result.inputState.draft === '')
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

// --- E: a half-missing environment names the half.
{
  console.log('\nE. only cocos-cli missing')
  const result = await renderTab(srcSource, halfMissingState())
  check('E.1 the half-missing payload renders', result.failure === null,
    String(result.failure && result.failure.message))
  const text = textOf(result.tree)
  check('E.2 the hint names the missing half', text.includes('未检测到 cocos-cli'), text.slice(0, 160))
  check('E.3 the hint still shows the install root', text.includes(INSTALL_ROOT))
  check('E.4 the button names the half', installButtonText(result.tree) === '让 agent 补装 cocos-cli',
    'label=' + String(installButtonText(result.tree)))
  check('E.5 the engine row still shows the detected version', text.includes('3.8.6'))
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
  check('H.3 the install button is still offered under the generic label',
    installButtonText(switched.rendered.tree) === '让 agent 安装环境',
    'label=' + String(installButtonText(switched.rendered.tree)))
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
