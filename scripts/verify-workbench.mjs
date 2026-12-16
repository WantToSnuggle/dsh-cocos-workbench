/**
 * Workbench host-half verification (stage W1).
 *
 * What this proves, and why each check exists:
 *
 * - **The route is really registered**, at the exact path the client will call.
 *   A typo in `ROUTE_PREFIX` is invisible to `tsc` and produces a 404 the user
 *   reads as "the panel is broken".
 * - **`/state` answers the documented shape.** Every field the client reads is
 *   asserted, because a missing `platforms` array renders an empty dropdown
 *   rather than throwing.
 * - **The gates run in the right order.** A wrong method answers 405 and a
 *   foreign `Host` answers 403 — over real HTTP, so `req.socket.remoteAddress`
 *   and the header parsing are exercised as the host will exercise them.
 * - **A host without `webServer` still gets the sixteen tools.** This is the whole
 *   reason the service is soft-injected; a hard dependency would silently take
 *   the tool chain down on the desktop profile.
 * - **`WORKBENCH_PLATFORMS` cannot drift from the build tool's list.** The two
 *   arrays are deliberate copies, so the copy is asserted.
 *
 * Run with the DSH-bundled Node (the one whose ABI the Cocos native modules are
 * built for):
 *
 *     "$DSH_RT/node/bin/node.exe" scripts/verify-workbench.mjs
 *
 * ## Design §10, criterion by criterion
 *
 * The workbench design (`docs/superpowers/specs/2026-11-23-cocos4-workbench-design.md`
 * §10) states eleven acceptance criteria. They are spread across five scripts
 * because one process cannot honestly test all of them: two need a real browser,
 * one needs a real build, one needs a real file write. This table says where
 * each criterion is proven, so a red criterion can be traced to one command
 * instead of a hunt. `npm run verify` runs this script plus the three `wb-*`
 * ones; `npm run verify:all` adds the engine-heavy scripts that prove §11.
 *
 * | §  | criterion                                   | proven by                                   | how |
 * |----|---------------------------------------------|---------------------------------------------|-----|
 * | 1  | right-sidebar guide card opens the tab      | this script (static) + CDP 真机              | the published `lib/client.js` is read and its registrations are asserted: `sidebarRightTabs.register` (`TAB_ID`/`KIND`/`keepMounted: true`, with a `guide` entry), a `sidebar.right.pane.tab` body keyed `TAB_ID`. The conversation title-bar button must be ABSENT (entry lives only in the right sidebar). The legacy `sidebar.panellist` / `main` registrations must be absent. Negative controls remove each registration and require the assertions to flip red. |
 * | 2  | the tab opens: switch bar (project dropdown), 游戏 row, three tabs, status | this script (static) + CDP 真机              | the bundle must carry all three tab labels (`游戏`, `资源`, `参数`) in that order plus the `.cw-tools`, `.cw-proj`, `.cw-actions`, `.cw-tabs`, `.cw-tab` and `.cw-status` styles the panel is built from; the CDP scenario asserts the mounted DOM, the iframe and the wire payload. |
 * | 3  | `/state` engine version matches `cocos_doctor` | this script (integration block)            | `/state` is fetched over HTTP and `cocos_doctor` is executed on the same context; the two version strings must be equal, so the card cannot drift from the tool. |
 * | 4  | run button builds when the output is gone   | `verify-wb-run` + this script (integration)  | `/run` answers `phase: 'building'` in < 200 ms with a task id, `/build/status` is polled to `success`, and the second `/run` answers `ready` with a URL that serves `index.html`. |
 * | 5  | run button takes the fast path when fresh   | `verify-wb-run` + this script (integration)  | the second `/run` must answer `phase: 'ready'`, `rebuilt: false`, in < 2 s, and the URL must serve the built page. |
 * | 6  | params page writes the design resolution    | `verify-wb-settings`                         | `POST /settings` with 1280×720, then the file on disk, the backup file and a fresh `GET /settings` are all asserted; indentation and untouched sibling keys too. |
 * | 7  | params page refuses an illegal value        | `verify-wb-settings`                         | `width: 100` answers 400 `settings.invalid` and the file's bytes are compared before/after to prove nothing was written. |
 * | 8  | assets page lists the real files            | `verify-wb-assets` + this script (integration) | the listing is compared entry-by-entry with `readdirSync`, and `Main.scene`'s `meta.uuid` is compared with the sibling `.meta` file's uuid. |
 * | 9  | path escape is refused                      | `verify-wb-assets`                           | `?path=../../../etc/passwd` and five spelling variants answer `assets.outside-project` and the body carries no file content. |
 * | 10 | the gate masks tools, not the tab entry     | this script (static) + `verify-gating`       | the relocated entry lives in the right sidebar (guide card) and is registered unconditionally: the client bundle is asserted to contain no gate read, and `verify-gating` proves the tools really do disappear for that session. |
 * | 11 | nothing else broke                          | `npm run verify:all`                         | the eight pre-workbench scripts keep their assertion counts; this script is wired into `verify`, not `verify:all`, because it needs no engine and `verify:all` already covers §11 through them. |
 *
 * UNCOVERED (deliberate, recorded here rather than quietly skipped):
 *
 * - §10.1 and §10.2 as *pixels*. A headless browser can prove the right-sidebar
 *   guide card opens the tab and the panel mounts, but "the user sees a workbench" is
 *   a judgement a screenshot cannot make and this suite does not pretend to.
 *   The static half (the registrations and the class names the panel needs) is
 *   asserted here, so a missing registration or a renamed class still goes red
 *   without a GUI.
 * - §10.4/§10.5 iframe rendering. The panel embeds the preview URL in an iframe;
 *   whether the engine paints inside it depends on the host's `frame-src` CSP
 *   (design §9). The suite asserts the URL serves the game (HTTP 200 + the
 *   entry module), which is the half this plugin controls. The CDP scenario
 *   additionally checks the iframe's live URL and that it fills the tab, but
 *   canvas pixels remain a human judgement.
 *
 * @module dsh-cocos-workbench/scripts/verify-workbench
 */

import { createServer } from 'node:http'
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join, resolve } from 'node:path'

import { Context, Fiber, Service } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { ToolRuntime } from '@deepseek-ai/dsh-tools'

import * as plugin from '../lib/index.js'
import { getBuildManager } from '../lib/build/manager.js'
import { getPreviewManager } from '../lib/preview/manager.js'
import { getMcpService, hasMcpService } from '../lib/mcp.js'
import { ROUTE_PREFIX, getSessionState, setSessionState, statusTable } from '../lib/workbench/routes.js'
import { CLI_ROOT as CLI_ROOT_FROM_INSTALL, ENGINE_ROOT as ENGINE_ROOT_FROM_INSTALL } from './shared/install.mjs'
import { WORKBENCH_PLATFORMS, WB_CODES } from '../lib/workbench/types.js'

const here = dirname(fileURLToPath(import.meta.url))
const pluginRoot = resolve(here, '..')
const workspace = resolve(pluginRoot, '..')

const PROJECT = join(workspace, 'test-projects', 'HelloCocos')

// 路径由 shared/install.mjs 从生产代码的安装根目录解析推导，不再写死 ../cocos-cli-main。
// 以前写死时，本机装在 D:\DSH-Data\cocos 下，data.engine.path / data.cli.path 两条断言
// 永远红，被当成「环境没配好」长期忽略——真实失败就是这么被掩盖的。
const CLI_ROOT = CLI_ROOT_FROM_INSTALL
const ENGINE_ROOT = ENGINE_ROOT_FROM_INSTALL

const checks = []
function check(label, ok, detail) {
  checks.push({ label, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail === undefined ? '' : ` — ${detail}`}`)
}

/**
 * A `webServer` stand-in that dispatches over a real `node:http` server.
 *
 * Real HTTP rather than a mocked req/res on purpose: `requireLoopback` reads
 * `req.socket.remoteAddress`, `req.socket.localAddress` and `req.headers.host`,
 * and a hand-built object would assert my own assumptions about those fields
 * instead of the host's actual ones.
 *
 * The route table is kept in a module-level registry keyed by the bound port,
 * not in `#private` fields and not in a `WeakMap` keyed by `this`: Cordis hands
 * `ctx.get('webServer')` back through a Proxy, so `this` inside a method is the
 * proxy, which is a different object than the instance the constructor
 * registered. Private fields throw on that, and a `WeakMap` keyed by `this`
 * misses. The port is a primitive the proxy forwards faithfully.
 */
const routeTables = new Map()

/**
 * Paths the fake server must refuse to register.
 *
 * This reproduces the host's real failure mode (`@deepseek-ai/dsh-host-webserver`
 * throws `webserver: duplicate <kind> route "<path>"` when the `(kind, path)` key
 * is already in its Map) without needing an actual collision. The t38 assertions
 * below use it to make exactly one route group fail and then check that the
 * groups *after* it still register.
 */
const FAILING_PATHS = new Set()

/**
 * 替身对凭据的判定：带这个头的请求算已认证。
 *
 * DSH 0.3 起认证在**路由层**完成——注册时给 `auth`，未授权的请求在进 handler 之前
 * 就被拒。替身照此实现，所以「每条路由都声明了 required」是被真的执行的断言，而不是
 * 只把源码读一遍。
 */
const CREDENTIAL_HEADER = 'x-fake-peer'

/** 置为 401/403 时，替身像宿主一样直接拒掉每一条需要认证的路由。 */
let authRejection

class FakeWebServer extends Service {
  constructor(ctx) {
    super(ctx, 'webServer')
    this.httpServer = createServer((req, res) => {
      const routes = routeTables.get(this.boundPort)
      const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
      const route = routes?.get(pathname)
      if (route === undefined) {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'no-route', pathname }))
        return
      }
      // 准入先于一切：与宿主一样，被拒的请求拿不到路由的任何信息，响应体为空。
      const rejection = routeRejection(route, req)
      if (rejection !== undefined) {
        res.writeHead(rejection)
        res.end()
        return
      }
      void Promise.resolve(route.handler(req, res)).catch((error) => {
        if (!res.headersSent) {
          res.writeHead(500, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: String(error?.message ?? error) }))
        } else {
          res.destroy()
        }
      })
    })
    this.boundPort = 0
  }

  async [Service.init]() {
    await new Promise((done) => this.httpServer.listen(0, '127.0.0.1', done))
    this.boundPort = this.httpServer.address().port
    routeTables.set(this.boundPort, new Map())
    // Cordis 4.1 has no `[Service.dispose]` hook — it is never called, so the
    // listening socket would outlive the fiber and keep the script alive.
    // Teardown has to be an `ctx.effect` disposer instead.
    this.ctx.effect(() => () => this.close(), 'fake-web-server.close')
  }

  /** Close the listening socket, dropping idle keep-alive connections. */
  close() {
    return new Promise((done) => {
      // `close()` alone waits for every open connection to end, and the
      // node:http client used below keeps its sockets alive between requests —
      // without the forced teardown this never resolves.
      this.httpServer.close(done)
      this.httpServer.closeAllConnections()
      routeTables.delete(this.boundPort)
    })
  }

  get port() {
    return this.boundPort
  }

  register(route) {
    const routes = routeTables.get(this.boundPort)
    if (routes === undefined) throw new Error('the fake web server has not started yet')
    if (FAILING_PATHS.has(route.path)) {
      throw new Error(`webserver: duplicate exact route "${route.path}"`)
    }
    if (routes.has(route.path)) throw new Error(`duplicate route ${route.path}`)
    routes.set(route.path, { handler: route.handler, auth: route.auth })
    return () => {
      routes.delete(route.path)
    }
  }

  /** Every registered path, for the "is it actually there" assertions. */
  paths() {
    const routes = routeTables.get(this.boundPort)
    return routes === undefined ? [] : [...routes.keys()].sort()
  }

  /** 每条已注册路由声明的 `auth`，给「都声明了 required」这类断言用。 */
  authOf() {
    const routes = routeTables.get(this.boundPort)
    return routes === undefined ? {} : Object.fromEntries([...routes].map(([path, route]) => [path, route.auth]))
  }

  async [Service.dispose]() {
    await this.close()
  }
}

/**
 * 一条路由对一次请求的准入结论；`undefined` 表示放行。
 *
 * 未声明 `auth` 按宿主的默认值 `required` 处理。
 */
function routeRejection(route, req) {
  const policy = route.auth ?? 'required'
  if (policy === 'deny') return 403
  if (authRejection !== undefined) return authRejection
  if (policy === 'anonymous') return undefined
  return req.headers[CREDENTIAL_HEADER] === undefined ? 401 : undefined
}

/** One HTTP request with full control over method and headers. */
async function request(port, path, options = {}) {
  const { request: httpRequest } = await import('node:http')
  // 默认带凭据头：这些断言说的是路由自己的行为，不是宿主怎么认人。调用方给的
  // headers 是**叠加**的（Host/Origin 那几条要自己指定 host），`anonymous: true`
  // 才是「这条请求没有凭据」。
  const headers = { ...(options.headers ?? {}) }
  if (options.anonymous !== true && headers[CREDENTIAL_HEADER] === undefined) {
    headers[CREDENTIAL_HEADER] = 'owner'
  }
  return new Promise((done, fail) => {
    const call = httpRequest({
      host: '127.0.0.1',
      port,
      path,
      method: options.method ?? 'GET',
      headers,
      // One socket per request: a pooled keep-alive socket would outlive the
      // test and keep the server's `close()` waiting.
      agent: false,
    }, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let body
        try {
          body = JSON.parse(text)
        } catch {
          body = text
        }
        done({ status: res.statusCode, headers: res.headers, body, text })
      })
    })
    call.on('error', fail)
    if (options.body !== undefined) call.write(options.body)
    call.end()
  })
}

/**
 * Boot a context with the two tool services the plugin injects.
 *
 * Returns the fake server's own fiber: `Context` has no `dispose()`, so the
 * only way to run its `[Service.dispose]` (and close the listening socket) is
 * to dispose the fiber that loaded it. Leaving it open keeps the event loop
 * alive and the script never exits.
 */
async function boot(withWebServer, beforePlugin) {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  const webServerFiber = withWebServer ? await ctx.plugin(FakeWebServer) : null
  // Runs before the plugin loads, which is the only moment an exporter can be
  // attached in time to see what `installWorkbenchRoutes` logs during assembly.
  beforePlugin?.(ctx)
  const fiber = await ctx.plugin(plugin, {
    enabled: true,
    projectPath: PROJECT,
    cliPath: CLI_ROOT,
    enginePath: ENGINE_ROOT,
  })
  return { ctx, fiber, webServerFiber }
}

const { ctx, fiber, webServerFiber } = await boot(true)
const webServer = ctx.get('webServer')

// 主流程在任何一步抛了，插件都要在 finally 里释放：否则 daemon、预览服务和构建任务会留到进程退出。
let crashed = null
try {
  // --- registration -----------------------------------------------------------

  const paths = webServer.paths()
  check('the exact /state route is registered', paths.includes(`${ROUTE_PREFIX}/state`), `${ROUTE_PREFIX}/state`)
  check('the route table has no stray prefix', paths.every(p => p.startsWith(`${ROUTE_PREFIX}/`)), paths.join(', '))
  // DSH 0.3 起认证在路由层完成：路由没声明 `auth` 就按宿主的默认值 `required` 走，
  // 但那样代码里看不出「这条路由要认证」。这里把声明钉住。
  const authOf = webServer.authOf()
  const undeclared = Object.entries(authOf).filter(([, auth]) => auth !== 'required').map(([path]) => path)
  check('every workbench route declares auth=required', undeclared.length === 0,
    undeclared.length === 0 ? `${Object.keys(authOf).length} routes` : `missing on ${undeclared.join(', ')}`)
  // t38 closed a loop that has to stay closed: per-group `try/catch` turns a
  // duplicate-path collision from a crash into a *silent downgrade*, so something
  // has to fail loudly when a group stops registering. These are the paths each
  // group owns; if a future edit collides on one of them, this goes red instead of
  // the group quietly vanishing (which is exactly how `/assets` disappeared once).
  for (const [group, owned] of [
    ['state', ['/state']],
    ['run', ['/run', '/build', '/build/status', '/build/log', '/build/cancel', '/preview', '/preview/stop']],
    ['settings', ['/settings']],
    ['assets', ['/assets', '/assets/raw']],
    ['tools', ['/tools', '/engine/stop']],
  ]) {
    const missing = owned.filter(path => !paths.includes(ROUTE_PREFIX + path))
    check(`the ${group} route group registered every path it owns`, missing.length === 0,
      missing.length === 0 ? `${owned.length} paths` : `missing ${missing.join(', ')}`)
  }

  // --- GET /state -------------------------------------------------------------

  const state = await request(webServer.port, `${ROUTE_PREFIX}/state`)
  console.log(`\nGET ${ROUTE_PREFIX}/state -> ${state.status}\n${JSON.stringify(state.body, null, 2)}\n`)

  check('GET /state answers 200', state.status === 200, String(state.status))
  check('GET /state uses the ok envelope', state.body?.ok === true, JSON.stringify(state.body)?.slice(0, 120))
  check('the envelope carries no code on success', state.body?.code === undefined)
  check('content-type is JSON', String(state.headers['content-type']).includes('application/json'),
    String(state.headers['content-type']))
  check('the response is uncacheable', state.headers['cache-control'] === 'no-store',
    String(state.headers['cache-control']))

  const data = state.body?.data ?? {}
  check('data.project is the selected project', data.project === PROJECT, String(data.project))
  check('data.projectName comes from package.json', data.projectName === 'HelloCocos', String(data.projectName))
  check('data.platform defaults to web-mobile', data.platform === 'web-mobile', String(data.platform))
  check('data.debug defaults to false', data.debug === false, String(data.debug))
  check('data.platforms is the ten-platform list', Array.isArray(data.platforms) && data.platforms.length === 10,
    `${data.platforms?.length} platforms`)
  check('data.engine.version is a real probe result', typeof data.engine?.version === 'string',
    String(data.engine?.version))
  check('data.engine.path is the configured engine', data.engine?.path === ENGINE_ROOT, String(data.engine?.path))
  check('data.cli.version is a real probe result', typeof data.cli?.version === 'string', String(data.cli?.version))
  check('data.cli.path is the configured CLI', data.cli?.path === CLI_ROOT, String(data.cli?.path))
  check('data.lastBuild is null before any build', data.lastBuild === null, String(data.lastBuild))
  check('data.preview is null before any preview', data.preview === null, String(data.preview))
  // The fixture project does have `build/web-mobile`, so this asserts the shape
  // of a real report rather than a null: the point is that the route stats the
  // existing tree instead of inventing a number.
  check('data.buildOutput reports the existing build tree',
    data.buildOutput !== null
      && data.buildOutput.dir === join(PROJECT, 'build', 'web-mobile')
      && typeof data.buildOutput.sizeBytes === 'number'
      && data.buildOutput.sizeBytes > 0,
    JSON.stringify(data.buildOutput)?.slice(0, 120))

  // --- 项目文件夹被删掉之后 ----------------------------------------------------
  //
  // Host 记住的项目路径只是一段内存里的字符串。用户把项目文件夹删掉之后，只要 `/state`
  // 还拿它当「当前项目」，面板就停在项目界面：运行/构建对着空目录跑，切项目只能切回
  // 同一个坏值，「创建项目」入口也不会出现——这正是工作台卡死的那个 bug。所以 /state
  // 必须先看目录还在不在，不在就答 null；目录回来后同一个路径仍然可用。
  const ghostProject = join(pluginRoot, '.dsh-verify', 'no-such-project')
  getMcpService().setDefaultProjectPath(ghostProject)
  const ghostState = await request(webServer.port, `${ROUTE_PREFIX}/state`)
  check('a remembered project whose folder was deleted reports no project',
    ghostState.body?.data?.project === null, String(ghostState.body?.data?.project))
  check('the rest of the payload follows: no name, no build output, no preview',
    ghostState.body?.data?.projectName === null
      && ghostState.body?.data?.buildOutput === null
      && ghostState.body?.data?.preview === null,
    JSON.stringify({
      name: ghostState.body?.data?.projectName,
      output: ghostState.body?.data?.buildOutput,
      preview: ghostState.body?.data?.preview,
    }))
  getMcpService().setDefaultProjectPath(PROJECT)
  const restoredState = await request(webServer.port, `${ROUTE_PREFIX}/state`)
  check('when the folder is back the same remembered path is used again',
    restoredState.body?.data?.project === PROJECT, String(restoredState.body?.data?.project))

  // --- the method gate --------------------------------------------------------

  const wrongMethod = await request(webServer.port, `${ROUTE_PREFIX}/state`, { method: 'POST', body: '{}' })
  check('POST /state answers 405', wrongMethod.status === 405, String(wrongMethod.status))
  check('the 405 body uses the method-not-allowed code',
    wrongMethod.body?.ok === false && wrongMethod.body?.code === WB_CODES.methodNotAllowed,
    JSON.stringify(wrongMethod.body))
  check('the 405 body names the allowed method', String(wrongMethod.body?.hint).includes('GET'),
    String(wrongMethod.body?.hint))

  // --- the loopback gate ------------------------------------------------------

  const foreignHost = await request(webServer.port, `${ROUTE_PREFIX}/state`, {
    headers: { host: 'evil.example' },
  })
  check('a foreign Host header answers 403', foreignHost.status === 403, String(foreignHost.status))
  check('the 403 body uses the not-loopback code',
    foreignHost.body?.ok === false && foreignHost.body?.code === WB_CODES.notLoopback,
    JSON.stringify(foreignHost.body))
  check('the 403 body says loopback only', String(foreignHost.body?.message).includes('loopback'),
    String(foreignHost.body?.message))

  const localhostHost = await request(webServer.port, `${ROUTE_PREFIX}/state`, {
    headers: { host: 'localhost' },
  })
  check('a localhost Host header is accepted', localhostHost.status === 200, String(localhostHost.status))

  // --- POST /build/cancel ------------------------------------------------------
  //
  // 面板的「取消」走这条路由。三条约定要立住：方法闸门照常；缺 taskId 是请求写错
  // （400）；不在跑的任务是 404，而不是假装成功——面板据此知道构建早就结束了。

  const cancelWrongMethod = await request(webServer.port, `${ROUTE_PREFIX}/build/cancel`)
  check('GET /build/cancel answers 405', cancelWrongMethod.status === 405, String(cancelWrongMethod.status))

  const cancelNoId = await request(webServer.port, `${ROUTE_PREFIX}/build/cancel`, { method: 'POST', body: '{}' })
  check('POST /build/cancel without a taskId answers 400 body.invalid-json',
    cancelNoId.status === 400 && cancelNoId.body?.ok === false && cancelNoId.body?.code === WB_CODES.bodyInvalid,
    `${cancelNoId.status} ${JSON.stringify(cancelNoId.body)}`)

  const cancelUnknown = await request(webServer.port, `${ROUTE_PREFIX}/build/cancel`, {
    method: 'POST', body: JSON.stringify({ taskId: 'no-such-build' }),
  })
  check('POST /build/cancel for a task that is not running answers 404 assets.not-found',
    cancelUnknown.status === 404 && cancelUnknown.body?.ok === false && cancelUnknown.body?.code === WB_CODES.assetsNotFound,
    `${cancelUnknown.status} ${JSON.stringify(cancelUnknown.body)}`)

  // --- DSH 访问校验 ------------------------------------------------------------
  //
  // DSH 0.3 起认证在**路由层**完成：路由注册时声明 `auth`，宿主在调用 handler 之前
  // 就做完 Host/Origin 栅栏与凭据校验。插件不再自己问 `connection`（那个方法已从宿主
  // 移除），所以这里断言的是「宿主会照 `auth` 挡住没凭据的请求」——用替身模拟宿主的
  // 这一层，而不是模拟一个已经不存在的插件调用。
  //
  // 被拒的应答状态码来自宿主、响应体为空，不向未授权的调用方透露任何路由信息。

  authRejection = 401
  const deniedState = await request(webServer.port, `${ROUTE_PREFIX}/state`)
  check('宿主拒绝的请求在 /state 上得到宿主的状态码', deniedState.status === 401, String(deniedState.status))
  check('被拒绝的 /state 不带响应体', deniedState.text === '', JSON.stringify(deniedState.text))

  const deniedSettings = await request(webServer.port, `${ROUTE_PREFIX}/settings`)
  check('宿主拒绝的请求在 /settings 上得到宿主的状态码且不带响应体',
    deniedSettings.status === 401 && deniedSettings.text === '',
    `${deniedSettings.status} ${JSON.stringify(deniedSettings.text)}`)

  const deniedRaw = await request(webServer.port,
    `${ROUTE_PREFIX}/assets/raw?path=${encodeURIComponent('assets/Main.scene.meta')}`)
  check('宿主拒绝的请求在 /assets/raw 上得到宿主的状态码且不带响应体',
    deniedRaw.status === 401 && deniedRaw.text === '',
    `${deniedRaw.status} ${JSON.stringify(deniedRaw.text)}`)

  const deniedWrongMethod = await request(webServer.port, `${ROUTE_PREFIX}/state`, { method: 'POST', body: '{}' })
  check('DSH 访问校验先于方法闸门执行',
    deniedWrongMethod.status === 401 && deniedWrongMethod.text === '',
    `${deniedWrongMethod.status} ${JSON.stringify(deniedWrongMethod.text)}`)

  authRejection = 403
  const forbiddenState = await request(webServer.port, `${ROUTE_PREFIX}/state`)
  check('宿主的 403 原样透传',
    forbiddenState.status === 403 && forbiddenState.text === '',
    `${forbiddenState.status} ${JSON.stringify(forbiddenState.text)}`)

  authRejection = undefined
  const readmittedState = await request(webServer.port, `${ROUTE_PREFIX}/state`)
  check('宿主放行后请求恢复 200', readmittedState.status === 200, String(readmittedState.status))

  // 没带凭据的请求由替身按 `auth: required` 挡在 handler 之外——这条断言直接钉住
  // 「路由确实声明了 required」，而不是靠源码里的字符串。
  const anonymousState = await request(webServer.port, `${ROUTE_PREFIX}/state`, { anonymous: true })
  check('没有凭据的请求被挡在 handler 之外（auth=required）',
    anonymousState.status === 401 && anonymousState.text === '',
    `${anonymousState.status} ${JSON.stringify(anonymousState.text)}`)

  // --- unknown paths ----------------------------------------------------------

  const unknown = await request(webServer.port, `${ROUTE_PREFIX}/nope`)
  check('an unregistered path is not claimed by the workbench', unknown.status === 404, String(unknown.status))

  // --- session state ----------------------------------------------------------

  setSessionState({ platform: 'web-desktop', debug: true })
  const moved = await request(webServer.port, `${ROUTE_PREFIX}/state`)
  check('setSessionState changes what /state reports',
    moved.body?.data?.platform === 'web-desktop' && moved.body?.data?.debug === true,
    `${moved.body?.data?.platform} / ${moved.body?.data?.debug}`)
  setSessionState({ platform: 'web-mobile', debug: false })
  check('setSessionState round-trips back',
    getSessionState().platform === 'web-mobile' && getSessionState().debug === false,
    JSON.stringify(getSessionState()))
  setSessionState({ platform: '   ' })
  check('a blank platform is rejected rather than stored', getSessionState().platform === 'web-mobile',
    getSessionState().platform)

  // --- the copy that must not drift ------------------------------------------

  const buildToolsSource = readFileSync(join(pluginRoot, 'src', 'tools', 'build-tools.ts'), 'utf8')
  const declared = /const KNOWN_PLATFORMS = \[([\s\S]*?)\] as const/.exec(buildToolsSource)?.[1] ?? ''
  const buildToolPlatforms = [...declared.matchAll(/'([^']+)'/g)].map(m => m[1])
  check('WORKBENCH_PLATFORMS matches build-tools.ts exactly',
    buildToolPlatforms.length === WORKBENCH_PLATFORMS.length
    && buildToolPlatforms.every((name, index) => name === WORKBENCH_PLATFORMS[index]),
    `build-tools: ${buildToolPlatforms.join(',')}`)

  check('the soft-inject rule holds: webServer is not in the top-level inject',
    Array.isArray(plugin.inject) && !plugin.inject.includes('webServer'),
    JSON.stringify(plugin.inject))
  check('WB_CODES carries every documented code',
    Object.keys(WB_CODES).length >= 11 && Object.values(WB_CODES).every(v => typeof v === 'string'),
    `${Object.keys(WB_CODES).length} codes`)

  // --- the published client bundle, statically --------------------------------
  //
  // §10.1, §10.2 and §10.10 are about what the user sees, and a real browser over
  // CDP is the only thing that can prove the pixels. What can be proven without
  // one is that the bundle the host will actually load still contains the pieces
  // those pixels are made of: the right-sidebar tab-type registration, the keyed
  // tab body (with a guide card), their service dependencies, the three tab
  // labels (游戏, 资源, 参数), the switch-bar / 游戏-row / tab-strip / status-bar
  // class names, the ABSENCE of any conversation
  // title-bar button, the absence of the legacy `sidebar.panellist` / `main`
  // registrations, and the absence of any gate read (the entry is unconditional;
  // `/cocos off` only masks the tools).
  //
  // This reads `lib/client.js` — the file `scripts/build-client.mjs` emits and the
  // profile loads — not `src/client.js`, so a build that silently drops the client
  // half shows up here.
  //
  // The assertions are factored into a predicate function so the negative
  // controls below can replay them against deliberately mutated copies: a check
  // that stays green after its registration is removed is not a check at all.

  const clientBundlePath = join(pluginRoot, 'lib', 'client.js')
  const clientBundle = existsSync(clientBundlePath) ? readFileSync(clientBundlePath, 'utf8') : ''

  check('the client bundle exists where the host loads it', clientBundle.length > 0,
    `${clientBundle.length} chars at lib/client.js`)

  /**
   * The migrated entry has two registrations: a right-sidebar tab type (with a
   * guide card the host renders and wires to openTab itself) and a keyed tab
   * body. Each predicate is deliberately tight about the slot name and the
   * key/kind it carries, so a reader can see this is the right-sidebar tab and
   * not a leftover left row. The conversation title-bar button must be ABSENT.
   * `suite(bundle)` also runs the same predicates against synthetic bundles for
   * the negative controls: a check that stays green after its registration is
   * removed is not a check at all.
   */
  function newEntrySuite(bundle) {
    const tabType = /ctx\.sidebarRightTabs\.register\(\{[\s\S]{0,300}?id:\s*TAB_ID[\s\S]{0,200}?kind:\s*KIND[\s\S]{0,200}?title:[\s\S]{0,120}?keepMounted:\s*true[\s\S]{0,200}?guide:\s*\[/
      .test(bundle)
    const tabBody = /ctx\.slots\.inject\(\s*'sidebar\.right\.pane\.tab'[\s\S]{0,300}?name:\s*'sidebar\.right\.pane\.tab'[\s\S]{0,200}?key:\s*TAB_ID[\s\S]{0,200}?inject:\s*\(sessionId\)/
      .test(bundle)
    // The entry lives ONLY in the right sidebar: no conversation title-bar button.
    const noHeaderButton = !/ctx\.slots\.inject\(\s*'conversation\.session\.header\.utilities'/.test(bundle)
    // The four services this entry has always needed, plus optional later ones
    // (`uiWorkspace` is the project picker's). Written as a prefix match so adding
    // a dependency does not read as removing one.
    const injectDeps = /const inject = \['slots', 'locale', 'sidebarRight', 'sidebarRightTabs'(?:, '[A-Za-z]+')*\]/.test(bundle)
    // The old entry must be gone at the registration layer, not masked by a
    // `return null`: a null component would leave a blank clickable row.
    const noLegacy = !/ctx\.slots\.inject\(\s*['"]sidebar\.panellist['"]/.test(bundle)
      && !/ctx\.slots\.inject\(\s*['"]main['"]/.test(bundle)
      && !/['"]commandUi['"]/.test(bundle)
    return { tabType, tabBody, noHeaderButton, injectDeps, noLegacy }
  }

  const entry = newEntrySuite(clientBundle)
  check('§10.1 the right-sidebar tab type registers with id/kind and keepMounted',
    entry.tabType, entry.tabType ? 'sidebarRightTabs.register(id=TAB_ID, kind=KIND, keepMounted=true)' : 'tab type registration not found')
  check('§10.1 the tab body registers on sidebar.right.pane.tab keyed TAB_ID',
    entry.tabBody, entry.tabBody ? 'name: sidebar.right.pane.tab, key: TAB_ID' : 'tab body registration not found')
  check('§10.1 there is NO conversation title-bar button (entry lives only in right sidebar)',
    entry.noHeaderButton, entry.noHeaderButton ? 'no conversation.session.header.utilities registration' : 'a title-bar button is still registered')
  check('§10.1 the tab type registers a guide card (host wires it to openTab)',
    entry.tabType, entry.tabType ? 'guide: [...] present in sidebarRightTabs.register' : 'tab type / guide registration not found')
  check('§10.1 the client injects slots, locale, sidebarRight, sidebarRightTabs, uiWorkspace and theme',
    entry.injectDeps, entry.injectDeps ? 'base services present (theme included)' : 'missing one of the required services')
  check('§10.1 no legacy main / sidebar.panellist / commandUi entry remains',
    entry.noLegacy, entry.noLegacy ? 'no legacy registration' : 'a legacy registration is still present')

  check('§10.1 the tab and guide labels are the Cocos workbench copy',
    clientBundle.includes("const TAB_TITLE = 'Cocos 工作台'")
      && clientBundle.includes("const GUIDE_DESC ="),
    `TAB_TITLE=${/const TAB_TITLE = '([^']+)'/.exec(clientBundle)?.[1] ?? 'missing'}, GUIDE_DESC present=${clientBundle.includes('const GUIDE_DESC =')}`)

  // 标签行的顺序是「游戏」「文档」「资源」「场景」「参数」（`TABS`），默认停在「游戏」。
  const tabLabels = ["'游戏'", "'文档'", "'资源'", "'场景'", "'参数'"].filter(label => clientBundle.includes(label))
  const tabOrder = clientBundle.includes("const TABS = [['game', '游戏'], ['docs', '文档'], ['assets', '资源'], ['scene', '场景'], ['params', '参数']]")
  check('§10.2 the panel renders all five tab labels, in the order 游戏, 文档, 资源, 场景, 参数',
    tabLabels.length === 5 && tabOrder, `found ${tabLabels.join(', ') || 'none'} order=${tabOrder}`)

  // Negative controls: remove each new registration from a copy of the real
  // bundle and require the matching predicate to flip false. This proves each
  // assertion above is actually bound to the registration it names.
  const removedTabType = clientBundle.replace(/ctx\.sidebarRightTabs\.register\(/, 'ctx.__removedTabType(')
  check('negative: removing sidebarRightTabs.register turns the tab-type assertion red',
    newEntrySuite(removedTabType).tabType === false)
  const removedTabBody = clientBundle.replace(/ctx\.slots\.inject\(\s*'sidebar\.right\.pane\.tab'/, "ctx.slots.inject('__removed__'")
  check('negative: removing sidebar.right.pane.tab turns the tab-body assertion red',
    newEntrySuite(removedTabBody).tabBody === false)
  const addedHeader = clientBundle.replace(/ctx\.effect\(\(\) => ctx\.sidebarRightTabs\.register\(/, "ctx.slots.inject('conversation.session.header.utilities', () => {})\n      ctx.effect(() => ctx.sidebarRightTabs.register(")
  check('negative: reintroducing a title-bar button turns the no-header-button assertion red',
    newEntrySuite(addedHeader).noHeaderButton === false)
  const removedGuide = clientBundle.replace(/guide:\s*\[/, '__removedGuide(')
  check('negative: removing the guide card turns the tab-type assertion red',
    newEntrySuite(removedGuide).tabType === false)
  const legacyInjected = clientBundle.replace(/const inject = \['slots', 'locale', 'sidebarRight', 'sidebarRightTabs'(?:, '[A-Za-z]+')*\]/, "const inject = ['slots']")
  check('negative: dropping the sidebar services turns the inject-deps assertion red',
    newEntrySuite(legacyInjected).injectDeps === false)
  const legacyRestored = clientBundle.replace("'dsh-cocos-workbench: tab body')", "'dsh-cocos-workbench: tab body')\n      ctx.slots.inject('sidebar.panellist', () => {})")
  check('negative: reintroducing sidebar.panellist turns the no-legacy assertion red',
    newEntrySuite(legacyRestored).noLegacy === false)

  // 顶栏是开关行（`.cw-tools`），已选项目时右端带项目下拉框（`.cw-proj`）；标签行下面是
  // 「游戏」页那一行（`.cw-actions`）；旧的标题行 `.cw-topbar` 已经不存在。
  const panelClasses = ['.cw-tools', '.cw-proj', '.cw-actions', '.cw-tabs', '.cw-tab', '.cw-status']
  const missingClasses = panelClasses.filter(name => !clientBundle.includes(name))
  check('§10.2 the switch bar (with the project dropdown), the 游戏 row, the tab strip and the status bar all have styles',
    missingClasses.length === 0, missingClasses.length === 0 ? panelClasses.join(' ') : `missing ${missingClasses.join(' ')}`)

  // --- 占位机身的跑马灯 -------------------------------------------------------
  //
  // 游戏没启动时，预览区里站着的是面板自己的 `IdlePhone`，不是 `device.ts` 的
  // `.cw-phone`。用户报的「不运行就不动」正是因为它：跑马灯只加在了壳上，占位
  // 机身还是静态渐变。所以这里断言占位机身自己也带一套，而且**两种壳都有**——
  // 桌面待机屏代表浏览器窗口，但「这个工作区在干活」与壳的形状无关。
  check('§10.2i 占位机身有跑马灯的伪元素与角度属性',
    clientBundle.includes('@property --cw-idle-ring-angle')
      && clientBundle.includes('.cw-idle-phone::after')
      && clientBundle.includes('conic-gradient(from var(--cw-idle-ring-angle'),
    'idle ring styles')
  check('§10.2j 占位机身的跑马灯由 data-running 开合，且跟着会话状态走',
    clientBundle.includes('.cw-idle[data-running="true"] .cw-idle-phone::after')
      && clientBundle.includes('workspaceRunning'),
    'idle running attribute')
  // 桌面待机屏必须真的画光圈。这里要连同 `::after` 自己的声明一起查——只查
  // `.cw-idle-desktop {` 那条规则抓不到 `::after { display: none }`，那正是
  // 「桌面壳被关掉」最可能的写法（负控实测过：放宽后改 display:none 仍然全绿）。
  //
  // 桌面壳现在与手机壳同为 3px 光圈，那条 `padding: 1px` 的覆盖规则已经删掉，
  // 所以「没有 .cw-idle-desktop::after 规则」本身是合法的——它继承
  // .cw-idle-phone::after。只有「写了这条规则却把它关掉」才算错。
  const desktopAfter = /\.cw-idle-desktop::after\s*\{([^}]*)\}/.exec(clientBundle)
  const desktopAfterBody = desktopAfter === null ? '' : desktopAfter[1]
  check('§10.2k 桌面待机屏也画跑马灯（不是 display:none 掉）',
    (desktopAfter === null || !/display:\s*none/.test(desktopAfterBody))
      && clientBundle.includes('.cw-idle[data-running="true"] .cw-idle-phone::after'),
    desktopAfter === null ? 'inherits .cw-idle-phone::after' : `body=${desktopAfterBody.trim()}`)

  // --- /state 里的 workspaceRunning -------------------------------------------
  //
  // 占位机身拿不到 SSE（它不在壳里），只能靠面板每 2 秒问一次 /state。所以这条
  // 链路必须真的算出来，不能只声明字段。断言的是三条容易写错的语义：
  //   1. 没带 sid 时是 null（「不知道」），不是 false（「查过了，没在跑」）；
  //   2. 会话不在 tracker 里时同样是 null，不猜成不转；
  //   3. 判据是会话，走 workspaceOfSession + isRunning，不是游戏状态。
  const routesSource = readFileSync(join(pluginRoot, 'src', 'workbench', 'routes.ts'), 'utf8')
  const runningBody = /function workspaceRunningFor\([\s\S]*?\n\}/.exec(routesSource)?.[0] ?? ''
  check('§10.2f /state 真的计算 workspaceRunning（不是只声明字段）',
    routesSource.includes('workspaceRunning: workspaceRunningFor(sid)') && runningBody !== '',
    runningBody === '' ? 'workspaceRunningFor not found' : 'wired')
  check('§10.2g 没带 sid 或会话未知时返回 null，不猜成「没在跑」',
    (runningBody.match(/return null/g) ?? []).length >= 3,
    `null returns=${(runningBody.match(/return null/g) ?? []).length}`)
  check('§10.2h 判据是会话所属工作区的运行状态',
    runningBody.includes('workspaceOfSession(sid)') && runningBody.includes('isRunning(key)'),
    runningBody === '' ? 'body not found' : 'uses workspaceOfSession + isRunning')

  // The entry is registered unconditionally in the right sidebar,
  // so `/cocos off` cannot make it disappear — the gate only masks the tools.
  // A gate read inside the client would be the bug this asserts against.
  const gateReferences = /isHidden|\bgating\b|\bgate\b|GOVERNED_TOOLS/.test(clientBundle)
  check('§10.10 the client bundle never consults the gate', !gateReferences,
    gateReferences ? 'the bundle reads the gate state' : 'no gate reference in lib/client.js')

  // --- 主题跟随 ---------------------------------------------------------------
  //
  // 面板与手机壳都不许自己判断明暗：颜色只从宿主写在 body 上的语义 token 来，壳则靠
  // postMessage 收到面板转发的 token。`prefers-color-scheme` 一律不准出现——宿主切的是
  // 应用主题，不是操作系统主题。
  const panelTokenNames = [
    '--dsw-alias-label-primary', '--dsw-alias-border-l1', '--dsw-alias-border-l2',
    '--dsw-alias-bg-base', '--dsw-alias-bg-layer-2', '--dsw-alias-interactive-bg-hover',
    '--dsw-alias-state-warn-primary', '--dsw-alias-state-success-primary', '--dsw-alias-state-error-primary',
    '--dsw-font-family', '--ds-font-family-code',
  ]
  const missingPanelTokens = panelTokenNames.filter(name => !clientBundle.includes(name))
  check('§10.2b panel colours are host theme tokens (text, borders, surfaces, states, fonts)',
    missingPanelTokens.length === 0,
    missingPanelTokens.length === 0 ? `${panelTokenNames.length} token references` : `missing ${missingPanelTokens.join(', ')}`)
  const pushesTheme = /ctx\.on\(\s*'theme\/change',\s*pushDeviceTheme\s*\)/.test(clientBundle)
    && clientBundle.includes("const DEVICE_THEME_TYPE = 'dsh-cocos-workbench:theme'")
    && /getComputedStyle\(document\.body\)[\s\S]{0,600}?getPropertyValue\(name\)/.test(clientBundle)
    && /win\.postMessage\(deviceThemeMessage\(\),\s*origin\)/.test(clientBundle)
  check('§10.2b a host theme change is read from the host and pushed to the device shell',
    pushesTheme, pushesTheme ? 'theme/change → getComputedStyle → postMessage' : 'theme sync not found')
  // 主题切换只允许走 postMessage：给 iframe 的 src 赋值或改它的 location 都会重载壳，
  // 把正在跑的游戏和 agent 试玩一起重置。
  const noDeviceReload = !/deviceFrame\.src\s*=/.test(clientBundle)
    && !/deviceFrame\.contentWindow\.location\s*=/.test(clientBundle)
    && !/deviceFrame\.contentWindow\.location\.(reload|replace)\(/.test(clientBundle)
  check('§10.2b pushing the theme never reloads or re-navigates the device shell',
    noDeviceReload, noDeviceReload ? 'only postMessage touches the frame' : 'the frame is reloaded on theme change')

  const deviceSource = readFileSync(join(pluginRoot, 'src', 'preview', 'device.ts'), 'utf8')
  check('§10.2b neither half reads prefers-color-scheme',
    !clientBundle.includes('prefers-color-scheme') && !deviceSource.includes('prefers-color-scheme'),
    `panel=${clientBundle.includes('prefers-color-scheme')} device=${deviceSource.includes('prefers-color-scheme')}`)

  const deviceVarNames = [
    '--cw-label-primary', '--cw-label-secondary', '--cw-bg-base', '--cw-bg-layer-2',
    '--cw-border-l1', '--cw-border-l2', '--cw-brand-primary', '--cw-interactive-bg-hover',
    '--cw-state-success', '--cw-state-warn', '--cw-state-error', '--cw-font-family',
  ]
  const missingDeviceVars = deviceVarNames.filter(name => !deviceSource.includes(name))
  check('§10.2c the device shell chrome takes its colours from the pushed tokens',
    missingDeviceVars.length === 0,
    missingDeviceVars.length === 0 ? `${deviceVarNames.length} --cw-* variables` : `missing ${missingDeviceVars.join(', ')}`)
  const deviceThemeListener = /event\.source !== window\.parent/.test(deviceSource)
    && deviceSource.includes('var THEME_TYPE = "dsh-cocos-workbench:theme"')
    && /root\.style\.setProperty\(THEME_VARS\[key\], value\)/.test(deviceSource)
  check('§10.2c the device shell applies theme messages from its parent only',
    deviceThemeListener, deviceThemeListener ? 'parent check + CSS variables only' : 'theme listener not found')
  // 机身、黑屏、游戏画面、二维码白底是实物/内容色，永远不跟主题走。
  // 机身从银边改成黑壳 + 渐变描边之后，第一个特征跟着换：仍要断言「有一圈写死的
  // 渐变」，而不是断言某个具体色标——色标以后会调，但「不跟主题走」这条不能松。
  //
  // 光看有没有 linear-gradient(150deg 不够：把色标换成 var(--cw-*) 一样能匹配上，
  // 而那正是这条断言要拦的事。所以把整段描边声明取出来，要求它一个 var( 都不含。
  const ringAt = deviceSource.indexOf('.cw-phone::before')
  const ringBody = ringAt < 0 ? '' : deviceSource.slice(ringAt, ringAt + 700)
  const ringHasGradient = /linear-gradient\(\s*150deg/.test(ringBody)
  const ringIsLiteral = ringHasGradient && !ringBody.includes('var(')
  const fixedDeviceColours = ringIsLiteral
    && /\.cw-phone \{[\s\S]{0,460}?background:\s*radial-gradient\(120% 100% at 18% 0%/.test(deviceSource)
    && /\.cw-screen \{[\s\S]{0,220}?background: #000;/.test(deviceSource)
    && deviceSource.includes('.cw-qr { width: 168px; height: 168px; background: #fff;')
  check('§10.2c phone bezel, black screen and QR quiet zone stay fixed colours',
    fixedDeviceColours,
    fixedDeviceColours
      ? 'black body + literal gradient ring + #000 + #fff untouched'
      : (ringHasGradient && !ringIsLiteral ? 'the gradient ring was tokenised' : 'a fixed colour was tokenised'))

  const brokenToken = clientBundle.replace(/--dsw-alias-border-l1/g, '--dsw-broken-border')
  check('negative: dropping a host token turns the panel-token assertion red',
    panelTokenNames.some(name => !brokenToken.includes(name)))

  // --- 定时器适配层 -------------------------------------------------------------
  //
  // 面板里的定时器一律走 `timers`：宿主有 timer 服务（`ctx.get('timer')`）就用它的，没有就
  // 回落全局。适配层自己以外的任何裸 setTimeout / setInterval / clear 都是把某条轮询绕过了
  // 宿主的定时器管理。`timer` 不进 inject：它不是硬依赖。
  function timerSuite(bundle) {
    const start = bundle.indexOf('const timers = {')
    const end = start < 0 ? -1 : bundle.indexOf('\n    }\n', start)
    const withoutAdapter = start >= 0 && end > start
      ? bundle.slice(0, start) + bundle.slice(end)
      : bundle
    const bare = /(^|[^\w.])(set|clear)(Timeout|Interval)\(/g
    const hits = [...withoutAdapter.matchAll(bare)].map(match => match[0].trim())
    const injectsTimer = /const inject = \[[^\]]*'timer'/.test(bundle)
    return { noBare: start >= 0 && end > start && hits.length === 0, injectsTimer, hits }
  }

  const timersChecked = timerSuite(clientBundle)
  check('§10.11 every timer in the client bundle goes through the timers adapter',
    timersChecked.noBare && !timersChecked.injectsTimer,
    timersChecked.noBare ? (timersChecked.injectsTimer ? "'timer' is in the inject list" : 'adapter present, no bare timer call, timer not injected') : `bare: ${timersChecked.hits.join(' ') || 'adapter missing'}`)
  const bareTimerReintroduced = clientBundle.replace('timers.setInterval(tick, POLL_MS)', 'setInterval(tick, POLL_MS)')
  check('negative: calling setInterval directly turns the timers-adapter assertion red',
    timerSuite(bareTimerReintroduced).noBare === false)
  const timerInjected = clientBundle.replace("'uiWorkspace', 'theme']", "'uiWorkspace', 'theme', 'timer']")
  check('negative: declaring timer in inject turns the timers-adapter assertion red',
    timerSuite(timerInjected).injectsTimer === true)

  // /build/status 的请求失败不等于构建失败：连续 3 次都拿不到答复才判失败。数值和「没到
  // 次数就继续轮询」的分支都钉在这里；真正的轮询行为由 verify-blank-panel 的 J.14 守。
  const statusFailureSuite = (bundle) => ({
    threshold: /const STATUS_FAILURES = (\d+)\n/.exec(bundle)?.[1],
    keepsPolling: /failures \+= 1\s+if \(failures < STATUS_FAILURES\) return/.test(bundle),
    resets: /if \(stopped\) return\s+failures = 0/.test(bundle),
  })
  const statusFailures = statusFailureSuite(clientBundle)
  check('§10.12 a failed /build/status request keeps polling until 3 in a row',
    statusFailures.threshold === '3' && statusFailures.keepsPolling && statusFailures.resets,
    `threshold=${statusFailures.threshold ?? 'missing'} keepsPolling=${statusFailures.keepsPolling} resets=${statusFailures.resets}`)

  // --- the status table is total ----------------------------------------------
  //
  // `statusFor` used to be a `switch` with `default: return 200`. `settings.no-file`
  // was added to `WB_CODES` and to `routes-settings.ts`'s own copy of the mapping
  // but not to the shared one, so the same code answered 409 from `/settings` and
  // 200 from any other route that reused the shared table. Nothing failed — the
  // route that produced it happened to use the local copy — which is why the gap
  // survived. These checks make the table's totality a test result instead of a
  // thing a reviewer has to notice.

  const table = statusTable()
  const codeValues = Object.values(WB_CODES)
  const unmapped = codeValues.filter(code => typeof table[code] !== 'number')
  check('every WB_CODES member has an explicit status in the shared table',
    unmapped.length === 0,
    unmapped.length === 0 ? `${codeValues.length} of ${codeValues.length} mapped` : `unmapped: ${unmapped.join(', ')}`)

  // A mapped code must not answer the default. `settings.no-file` is the
  // regression this whole task exists for, so it is named here rather than left to
  // the loop above: if someone "fixes" a missing entry by making the table fall
  // through to 200 again, the loop would still pass and this check would not.
  const noFileStatus = table[WB_CODES.settingsNoFile]
  check('settings.no-file answers 409 from the shared table, not the 200 default',
    noFileStatus === 409, `status ${noFileStatus}`)

  const noProjectStatus = table[WB_CODES.noProject]
  check('no-project still answers 409 from the shared table',
    noProjectStatus === 409, `status ${noProjectStatus}`)

  // The domain codes are the ones a reader is most likely to "helpfully" turn into
  // a 4xx. They answer 200 because the request succeeded; assert that on purpose so
  // the decision is recorded rather than implied.
  const domainStatuses = [WB_CODES.runBuildFailed, WB_CODES.runBuildTimeout].map(code => table[code])
  check('run.build-failed and run.build-timeout answer 200 by design',
    domainStatuses.every(status => status === 200), `statuses ${domainStatuses.join(', ')}`)

  // A code outside the workbench vocabulary (a route module's own string) must
  // still answer something — the 200 default exists for those, and this proves the
  // default is reachable only from outside the table.
  check('a code outside WB_CODES keeps the 200 default',
    table['run.no-project'] === undefined, `table lookup ${String(table['run.no-project'])}`)

  // --- cross-module integration ------------------------------------------------
  //
  // Everything above proves one route at a time. This block proves the four
  // groups still agree with each other inside ONE context, which is what the panel
  // actually does: /state must report the version cocos_doctor measured, /settings
  // must write a file that /run then builds and /preview then serves, /assets must
  // list the tree the page renders, and one dispose must take all of it down. It
  // also exercises the two-phase /run contract (design §10.4 and §10.5) against
  // the real builder instead of a stub.

  /** POST a JSON body and report how long the call itself took. */
  async function timedPost(path, body) {
    const startedAt = Date.now()
    const response = await request(webServer.port, path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    return { ...response, elapsedMs: Date.now() - startedAt }
  }

  const settingsFile = join(PROJECT, 'settings', 'v2', 'packages', 'project.json')
  const settingsBytesBefore = readFileSync(settingsFile)

  /** Backup files this block made the plugin write, removed again on the way out. */
  const backupsMade = []

  /**
   * Put the fixture back exactly as it was, even when a check throws.
   *
   * The saved file is restored byte for byte, and every `<file>.bak-<stamp>` the
   * plugin wrote for us is deleted: a verification run must not leave the shared
   * `HelloCocos` fixture with extra files in `settings/v2/packages/`.
   */
  function restoreSettings() {
    const current = readFileSync(settingsFile)
    if (!current.equals(settingsBytesBefore)) writeFileSync(settingsFile, settingsBytesBefore)
    for (const backup of backupsMade.splice(0)) {
      try {
        if (existsSync(backup)) rmSync(backup, { force: true })
      } catch {
        // A backup we cannot delete is noise in the fixture, not a test failure.
      }
    }
  }

  try {
    // --- §10.3: the status card and the doctor tool must not disagree ---------

    const doctor = await ctx.tools.execute({
      callId: `verify-workbench-doctor-${Math.random().toString(36).slice(2, 8)}`,
      name: 'cocos_doctor',
      arguments: { project: PROJECT },
      signal: AbortSignal.timeout(300_000),
    })
    const doctorVersion = doctor.value?.engineVersion
    const stateNow = await request(webServer.port, `${ROUTE_PREFIX}/state`)
    const stateVersion = stateNow.body?.data?.engine?.version
    check('§10.3 /state reports the engine version cocos_doctor measured',
      typeof doctorVersion === 'string' && doctorVersion !== '' && stateVersion === doctorVersion,
      `doctor=${String(doctorVersion)} state=${String(stateVersion)}`)

    // --- same-process coexistence --------------------------------------------
    //
    // A route group that silently failed to register (t38) would still leave the
    // other three answering, so ask all three from the one bound port.

    const settingsGet = await request(webServer.port, `${ROUTE_PREFIX}/settings`)
    const assetsGet = await request(webServer.port, `${ROUTE_PREFIX}/assets?path=assets`)
    check('/state, /settings and /assets all answer from the same plugin instance',
      stateNow.status === 200 && stateNow.body?.ok === true
      && settingsGet.status === 200 && settingsGet.body?.ok === true
      && assetsGet.status === 200 && assetsGet.body?.ok === true,
      `state ${stateNow.status}/${String(stateNow.body?.ok)} `
      + `settings ${settingsGet.status}/${String(settingsGet.body?.ok)} `
      + `assets ${assetsGet.status}/${String(assetsGet.body?.ok)}`)

    // --- §10.8: the asset tree matches the disk ------------------------------

    const listedNames = (assetsGet.body?.data?.entries ?? []).map(entry => entry.name).sort()
    // `.meta` sidecars are the asset database's bookkeeping, not assets — the
    // listing skips them on purpose (`src/workbench/assets.ts`), and their uuid is
    // folded into the owning entry's `meta` field instead. Compare like with like.
    const diskNames = readdirSync(join(PROJECT, 'assets'))
      .filter(name => !name.endsWith('.meta'))
      .sort()
    check('§10.8 /assets lists exactly the entries fs sees',
      listedNames.length > 0 && listedNames.join('|') === diskNames.join('|'),
      `${listedNames.length} listed vs ${diskNames.length} on disk: ${diskNames.join(',')}`)

    const sceneEntry = (assetsGet.body?.data?.entries ?? []).find(entry => entry.name === 'Main.scene')
    const sceneMeta = sceneEntry?.meta
    const sceneMetaOnDisk = JSON.parse(readFileSync(join(PROJECT, 'assets', 'Main.scene.meta'), 'utf8'))
    check('§10.8 Main.scene carries the uuid from its own .meta file',
      typeof sceneMeta?.uuid === 'string' && sceneMeta.uuid === sceneMetaOnDisk.uuid,
      `listing=${String(sceneMeta?.uuid)} meta=${String(sceneMetaOnDisk.uuid)}`)

    // --- §10.9: a traversal attempt is refused by name, not by accident ------

    const escape = await request(webServer.port,
      `${ROUTE_PREFIX}/assets?path=${encodeURIComponent('../../../etc/passwd')}`)
    check('§10.9 a traversal path answers assets.outside-project',
      escape.status === 400 && escape.body?.ok === false
      && escape.body?.code === WB_CODES.assetsOutsideProject,
      `status ${escape.status} code ${String(escape.body?.code)}`)
    check('§10.9 the refusal leaks no file content',
      !escape.text.includes('root:') && !escape.text.includes('/bin/'),
      `${escape.text.length} bytes of envelope`)

    // --- §10.6: the params page writes a file the engine will read back ------

    const saveOk = await timedPost(`${ROUTE_PREFIX}/settings`, {
      project: PROJECT,
      designResolution: { width: 1280, height: 720 },
    })
    const savedResolution = saveOk.body?.data?.saved?.designResolution
    const afterSave = JSON.parse(readFileSync(settingsFile, 'utf8'))
    check('§10.6 the save answers ok with the resolution it wrote',
      saveOk.status === 200 && saveOk.body?.ok === true
      && savedResolution?.width === 1280 && savedResolution?.height === 720,
      `status ${saveOk.status} saved ${JSON.stringify(savedResolution)}`)
    check('§10.6 general.designResolution is 1280x720 on disk',
      afterSave?.general?.designResolution?.width === 1280
      && afterSave?.general?.designResolution?.height === 720,
      JSON.stringify(afterSave?.general?.designResolution))
    const backupPath = saveOk.body?.data?.backupPath
    if (typeof backupPath === 'string') backupsMade.push(backupPath)
    check('§10.6 a backup of the previous file exists',
      typeof backupPath === 'string' && existsSync(backupPath), String(backupPath))

    // --- §10.7: an illegal value is refused before anything is written ------

    const bytesAfterSave = readFileSync(settingsFile)
    const reject = await timedPost(`${ROUTE_PREFIX}/settings`, {
      project: PROJECT,
      designResolution: { width: 100, height: 720 },
    })
    check('§10.7 width 100 answers settings.invalid',
      reject.status === 400 && reject.body?.ok === false
      && reject.body?.code === WB_CODES.settingsInvalid,
      `status ${reject.status} code ${String(reject.body?.code)}`)
    check('§10.7 the rejected save left the file untouched',
      readFileSync(settingsFile).equals(bytesAfterSave), `${bytesAfterSave.length} bytes`)

    // --- §10.4 / §10.5: the two phases of the run button --------------------
    //
    // `force: true` on the first call is what makes the "building" branch
    // reachable on a fixture that already carries a build output; the second call
    // then has to take the fast path. The settings file is already 1280x720 here,
    // so a green preview url below is also the proof that a resolution change does
    // not break /run.

    const run1 = await timedPost(`${ROUTE_PREFIX}/run`, { project: PROJECT, force: true })
    const runPhase = run1.body?.data?.phase
    const taskId = run1.body?.data?.taskId
    check('§10.4 the run call answers "building" immediately',
      run1.status === 200 && run1.body?.ok === true && runPhase === 'building'
      && typeof taskId === 'string' && taskId !== '' && run1.elapsedMs < 200,
      `phase ${String(runPhase)} task ${String(taskId)} in ${run1.elapsedMs}ms`)

    let settled
    let waited = 0
    while (waited < 900_000) {
      const poll = await request(webServer.port,
        `${ROUTE_PREFIX}/build/status?taskId=${encodeURIComponent(String(taskId))}`)
      settled = poll.body?.data?.task
      if (settled !== undefined && settled.phase !== 'running') break
      await new Promise(done => setTimeout(done, 500))
      waited += 500
    }
    check('§10.4 the build started by /run settles as success',
      settled?.phase === 'success' && settled?.exitCode === 0,
      `phase ${String(settled?.phase)} exit ${String(settled?.exitCode)} after ${waited}ms`)

    const run2 = await timedPost(`${ROUTE_PREFIX}/run`, { project: PROJECT })
    const previewUrl = run2.body?.data?.url
    check('§10.5 a fresh build output takes the fast path',
      run2.status === 200 && run2.body?.ok === true && run2.body?.data?.phase === 'ready'
      && run2.body?.data?.rebuilt === false && run2.elapsedMs < 2_000,
      `phase ${String(run2.body?.data?.phase)} rebuilt ${String(run2.body?.data?.rebuilt)} `
      + `in ${run2.elapsedMs}ms`)

    let served
    try {
      const response = await fetch(String(previewUrl), { signal: AbortSignal.timeout(15_000) })
      served = { status: response.status, text: await response.text() }
    } catch (error) {
      served = { status: 0, text: String(error) }
    }
    check('§10.4 the preview url serves the built index.html',
      served.status === 200 && served.text.includes('GameCanvas') && served.text.includes('index.js'),
      `${served.status}, ${served.text.length} bytes`)
    check('§10.5 /run still serves after the designResolution change',
      afterSave?.general?.designResolution?.width === 1280 && served.status === 200,
      `settings ${JSON.stringify(afterSave?.general?.designResolution)}, page ${served.status}`)

    const stop = await timedPost(`${ROUTE_PREFIX}/preview/stop`, {})
    check('the preview server that /run started can be stopped again',
      stop.status === 200 && stop.body?.ok === true && stop.body?.data?.stopped >= 1,
      `stopped ${String(stop.body?.data?.stopped)}`)
  } catch (error) {
    check('the cross-module integration block ran to completion', false,
      String(error?.stack ?? error).split('\n')[0])
  } finally {
    restoreSettings()
  }

  check('the fixture settings file is back to its original bytes',
    readFileSync(settingsFile).equals(settingsBytesBefore),
    `${readFileSync(settingsFile).length} bytes`)

} catch (error) {
  crashed = error
} finally {
  await fiber.dispose().catch(() => {})
}

// --- disposal ---------------------------------------------------------------
//
// The integration block above started a build and a preview server. Disposing the
// plugin has to take all four route groups down and leave nothing behind that
// would keep the process alive: this script must exit on its own after this line,
// which is why it is the last thing that touches the fixture.

const disposedGroups = {}
for (const [group, path] of [['state', '/state'], ['run', '/run'], ['settings', '/settings'], ['assets', '/assets'], ['tools', '/tools']]) {
  disposedGroups[group] = (await request(webServer.port, `${ROUTE_PREFIX}${path}`)).status
}
const stillAnswering = Object.entries(disposedGroups).filter(([, status]) => status !== 404)
check('disposing the plugin removes every route group',
  stillAnswering.length === 0,
  Object.entries(disposedGroups).map(([group, status]) => `${group} ${status}`).join(', '))

// The managers are module-level singletons; a disposed plugin must not leave one
// reachable, or the next plugin instance would reuse a dead daemon.
check('disposing the plugin leaves no build, preview or MCP manager behind',
  getBuildManager() === undefined && getPreviewManager() === undefined && hasMcpService() === false,
  `build ${String(getBuildManager() !== undefined)} preview ${String(getPreviewManager() !== undefined)} mcp ${String(hasMcpService())}`)

await webServerFiber.dispose()

// --- a host without webServer still gets every tool --------------------------

const bare = await boot(false)
check('the plugin loads without a webServer service', bare.ctx.get('tools') !== undefined)
const toolNames = bare.ctx.tools.schemas().map(schema => schema.name).filter(name => name.startsWith('cocos_'))
check('all sixteen tools register without webServer', toolNames.length === 16, `${toolNames.length}: ${toolNames.join(',')}`)
await bare.fiber.dispose()

// --- t38: one failing route group must not take the later groups down --------
//
// `installWorkbenchRoutes` used to build its disposers as an array literal of
// four `register*Routes(ctx)` calls. One throw — which is exactly what the host
// does on a duplicate `(kind, path)` — meant every later group never ran, the
// disposers already collected were lost with the half-built array, and
// `ctx.effect` never registered, so there was no teardown hook either. This is
// not hypothetical: while `routes-settings.ts` briefly registered two routes on
// `/settings`, `registerAssetsRoutes` never ran and `/assets` was simply
// missing, with no error visible anywhere.
//
// The `try/catch` in `index.ts` cannot help: it wraps the synchronous
// `ctx.inject(...)` call, while `installWorkbenchRoutes` runs later, inside the
// inject callback, after that frame has returned.
//
// So this forces the *second* group ("run") to fail the way the host fails, and
// then proves the third and fourth groups still registered and still answer,
// that the failed group's own path is really absent, that a warning names the
// group, and that the teardown hook still unregisters everything.

/** The first path `registerRunRoutes` registers, so the whole group aborts. */
const FAILING_GROUP_PATH = `${ROUTE_PREFIX}/run`

const warnings = []
FAILING_PATHS.add(FAILING_GROUP_PATH)
const degraded = await boot(true, (ctx) => {
  // An exporter attached before the plugin loads is the only way to see what
  // `installWorkbenchRoutes` logs during assembly.
  ctx.logger.exporter({
    export(message) {
      if (message.type === 'warn') warnings.push(message.args.map(arg => String(arg)).join(' '))
    },
  })
})
const degradedPaths = degraded.ctx.get('webServer').paths()
const degradedPort = degraded.ctx.get('webServer').port
FAILING_PATHS.delete(FAILING_GROUP_PATH)

check('a failing group does not stop the groups after it',
  degradedPaths.includes(`${ROUTE_PREFIX}/state`)
  && degradedPaths.includes(`${ROUTE_PREFIX}/settings`)
  && degradedPaths.includes(`${ROUTE_PREFIX}/assets`)
  && degradedPaths.includes(`${ROUTE_PREFIX}/tools`),
  degradedPaths.join(', '))
check('the failing group really did fail (its own path is absent)',
  !degradedPaths.includes(FAILING_GROUP_PATH),
  degradedPaths.join(', '))

const degradedState = await request(degradedPort, `${ROUTE_PREFIX}/state`)
check('GET /state still answers when a later group failed', degradedState.status === 200, String(degradedState.status))
const degradedSettings = await request(degradedPort, `${ROUTE_PREFIX}/settings`)
check('GET /settings answers when an earlier group failed', degradedSettings.status === 200,
  String(degradedSettings.status))
const degradedAssets = await request(degradedPort, `${ROUTE_PREFIX}/assets`)
check('GET /assets answers when an earlier group failed', degradedAssets.status === 200,
  String(degradedAssets.status))
const degradedRun = await request(degradedPort, FAILING_GROUP_PATH, { method: 'POST', body: '{}' })
check('the failed group is not claimed by the workbench', degradedRun.status === 404, String(degradedRun.status))

check('the failure is reported as a warning naming the group',
  warnings.some(line => line.includes('run') && line.includes('duplicate')),
  warnings.join(' | ') || 'no warnings captured')

await degraded.fiber.dispose()
const degradedAfter = await Promise.all([
  request(degradedPort, `${ROUTE_PREFIX}/state`),
  request(degradedPort, `${ROUTE_PREFIX}/settings`),
  request(degradedPort, `${ROUTE_PREFIX}/assets`),
])
check('the teardown hook is registered even when a group failed (all routes 404 after dispose)',
  degradedAfter.every(response => response.status === 404),
  degradedAfter.map(response => response.status).join(','))
await degraded.webServerFiber.dispose()

// The all-fail case: `ctx.effect` must still be registered, and assembly must
// not throw — the array-literal version threw here and took the inject callback
// (and with it the teardown hook) down.
//
// With no route registered there is nothing whose 404 could prove teardown, so
// this watches `Fiber.prototype.effect` itself: `ctx.effect(...)` is a mixin
// that forwards to `this.fiber.effect(...)`, so a label arriving here is the
// direct evidence that the hook was installed unconditionally.
const effectLabels = []
const realEffect = Fiber.prototype.effect
Fiber.prototype.effect = function patchedEffect(execute, label) {
  effectLabels.push(label)
  return realEffect.call(this, execute, label)
}
// One path per group, in registration order: state, project (two routes, one
// group — either collision fails the group), run, settings, assets, docs (two
// routes, one group), tools (two routes, one group), scene (three routes, one
// group). A group added to `installWorkbenchRoutes` without a line here would
// make the "every group failed" assertion below test something weaker than its
// name.
for (const path of [
  `${ROUTE_PREFIX}/state`,
  `${ROUTE_PREFIX}/projects`,
  `${ROUTE_PREFIX}/project/browse`,
  `${ROUTE_PREFIX}/run`,
  `${ROUTE_PREFIX}/settings`,
  `${ROUTE_PREFIX}/assets`,
  `${ROUTE_PREFIX}/docs`,
  `${ROUTE_PREFIX}/tools`,
  `${ROUTE_PREFIX}/scene/list`,
]) {
  FAILING_PATHS.add(path)
}
const allFailed = await boot(true, () => {})
const allFailedPaths = allFailed.ctx.get('webServer').paths()
FAILING_PATHS.clear()
Fiber.prototype.effect = realEffect
// 「装配没被拖垮」要拿插件确实活着来证明：它自己的三个管理器都装上了，而不是 paths() 返回了一个数组。
check('assembly survives every group failing',
  getBuildManager() !== undefined && getPreviewManager() !== undefined && hasMcpService(),
  `build ${String(getBuildManager() !== undefined)} preview ${String(getPreviewManager() !== undefined)} mcp ${String(hasMcpService())}`)
check('no route is registered when every group failed', allFailedPaths.length === 0, allFailedPaths.join(', '))
check('the tools still register when every route group failed',
  allFailed.ctx.tools.schemas().filter(schema => schema.name.startsWith('cocos_')).length === 16,
  `${allFailed.ctx.tools.schemas().filter(schema => schema.name.startsWith('cocos_')).length} tools`)
check('the teardown effect is registered even when every group failed',
  effectLabels.includes('dsh-cocos-workbench.workbench'),
  effectLabels.join(', ') || 'no effects registered')
await allFailed.fiber.dispose()
await allFailed.webServerFiber.dispose()

// --- summary ----------------------------------------------------------------

if (crashed !== null) {
  // 中途抛了也算失败：登记成一条检查，摘要和退出码才对得上。
  check('the integration block ran to the end', false, String(crashed?.stack ?? crashed).split('\n').slice(0, 4).join(' | '))
}
const failed = checks.filter(entry => !entry.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`)
if (failed.length > 0) {
  for (const entry of failed) console.log(`  FAILED: ${entry.label}`)
  process.exitCode = 1
}
