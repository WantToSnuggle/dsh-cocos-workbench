/**
 * Workbench run-orchestration verification (stage W3).
 *
 * What this proves, and why each check exists:
 *
 * - **`/run` never blocks.** The first call must answer `{ phase: 'building' }`
 *   in well under a second, because the panel's click handler is what calls it.
 *   A route that awaited the build would look identical in a screenshot and be
 *   useless in practice, so the assertion is on wall time, not on the body.
 * - **The two-phase handshake works end to end.** Building → poll `/build/status`
 *   → second `/run` answers `ready` with a URL that actually serves the game.
 *   Each of those three is a separate contract with the client.
 * - **A missing build is built, an existing one is reused.** The freshness rule
 *   is the whole reason `/run` is not just "build then preview": the second call
 *   must be fast because it skipped the build.
 * - **`force` overrides freshness.** The panel's "rebuild" button has to work on
 *   a project that is already up to date.
 * - **All three documented `/run` states are reachable.** `building`, `ready`
 *   and `failed` are frozen in the route contract; a `failed` state that can
 *   only be produced by unit-testing `runProject()` is not the state the client
 *   will ever see, so this drives a real failing build through HTTP.
 * - **The anti-loop rule holds.** Re-running a project whose assets have not
 *   changed since the failure must report the failure instead of rebuilding it
 *   forever — design §9's "the spinner never stops" in its other form.
 * - **Errors keep their codes.** `run.no-project`, `preview.no-build` and
 *   `assets.not-found` are what the client branches on.
 *
 * Run with the DSH-bundled Node (the ABI the Cocos native modules are built for):
 *
 *     source scripts/env.sh && node24 scripts/verify-wb-run.mjs
 *
 * 项目边界：拷 `projects/MyCocos4Game`（COCOS_RUN_PROJECT 可覆盖）到 `test-projects/WbRun`
 * 再测，真实项目不动（删 build/、写 assets/、常驻 daemon 都发生在副本上）；副本换新 uuid，
 * 跑完连同 `run-broken-project` 一起删掉。
 *
 * @module dsh-cocos-workbench/scripts/verify-wb-run
 */

import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join, relative, resolve } from 'node:path'

import { Context, Service } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { ToolRuntime } from '@deepseek-ai/dsh-tools'

import * as plugin from '../lib/index.js'
import {
  CLI_ROOT as CLI_ROOT_FROM_INSTALL,
  ENGINE_ROOT as ENGINE_ROOT_FROM_INSTALL,
} from './shared/install.mjs'
import { ROUTE_PREFIX } from '../lib/workbench/routes.js'
import { RUN_CODES } from '../lib/workbench/routes-run.js'
import { WB_CODES, WORKBENCH_PLATFORMS } from '../lib/workbench/types.js'
import { getBuildManager } from '../lib/build/manager.js'
import { getMcpService } from '../lib/mcp.js'
import { getPreviewManager, isPlatformId } from '../lib/preview/manager.js'

const here = dirname(fileURLToPath(import.meta.url))
const pluginRoot = resolve(here, '..')
const workspace = resolve(pluginRoot, '..')

/** 拷贝的来源：真实项目，已经有场景和一次构建。 */
const SOURCE_PROJECT = process.env.COCOS_RUN_PROJECT ?? join(workspace, 'projects', 'MyCocos4Game')
const TEST_PROJECTS = process.env.COCOS_TEST_PROJECTS ?? join(workspace, 'test-projects')
// 路径统一由 shared/install.mjs 从生产代码的安装根目录解析推导，不再写死 ../cocos-cli-main。
const CLI_ROOT = CLI_ROOT_FROM_INSTALL
const ENGINE_ROOT = ENGINE_ROOT_FROM_INSTALL
const PLATFORM = process.env.COCOS_RUN_PLATFORM ?? 'web-mobile'

/**
 * 本次运行用的项目副本。这个脚本会删 build/、往 assets/ 里写文件、为它常驻一个 daemon，
 * 都不该落在真实项目上：拷一份到 test-projects/ 下，跑完删掉。
 */
const PROJECT = join(TEST_PROJECTS, 'WbRun')

const BUILD_ROOT = join(PROJECT, 'build', PLATFORM)

// 平台 id 会被拼进路径再做递归删除（build/<platform>）：带分隔符或以点开头的值不是平台，
// 而是一条通往项目之外的路；不在清单里的值也会让后面每一条 platform 断言对不上。
if (!isPlatformId(PLATFORM) || !WORKBENCH_PLATFORMS.includes(PLATFORM)) {
  console.error(`verify-wb-run: COCOS_RUN_PLATFORM="${PLATFORM}" is not a platform the workbench offers `
    + `(${WORKBENCH_PLATFORMS.join(', ')}).`)
  process.exit(2)
}

/** A project that cannot build: no scene, so the builder rejects `startScene`. */
const BROKEN_PROJECT = join(pluginRoot, '.dsh-verify', 'run-broken-project')

/** How long a real build may take before the script gives up on it. */
const BUILD_WAIT_MS = Number(process.env.COCOS_BUILD_WAIT_MS ?? 900_000)

const checks = []
function check(label, ok, detail) {
  checks.push({ label, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail === undefined ? '' : ` — ${detail}`}`)
}

/**
 * A `webServer` stand-in that dispatches over a real `node:http` server.
 *
 * Real HTTP rather than a mocked req/res: the routes read `req.socket` and the
 * `Host` header, and a hand-built object would assert my assumptions about
 * those fields rather than the host's actual ones.
 *
 * The route table lives in a module-level map keyed by the bound port, not in a
 * `#private` field: Cordis hands `ctx.get('webServer')` back through a Proxy, so
 * `this` inside a method is the proxy, which is not the instance the
 * constructor registered.
 */
const routeTables = new Map()

class FakeWebServer extends Service {
  constructor(ctx) {
    super(ctx, 'webServer')
    this.httpServer = createServer((req, res) => {
      const routes = routeTables.get(this.boundPort)
      const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
      const handler = routes?.get(pathname)
      if (handler === undefined) {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'no-route', pathname }))
        return
      }
      void Promise.resolve(handler(req, res)).catch((error) => {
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
    this.ctx.effect(() => () => this.close(), 'fake-web-server.close')
  }

  close() {
    return new Promise((done) => {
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
    if (routes.has(route.path)) throw new Error(`duplicate route ${route.path}`)
    routes.set(route.path, route.handler)
    return () => {
      routes.delete(route.path)
    }
  }

  paths() {
    const routes = routeTables.get(this.boundPort)
    return routes === undefined ? [] : [...routes.keys()].sort()
  }
}

/**
 * 宿主 `connection` 服务的替身。
 *
 * 工作台路由软依赖它做 DSH 访问校验（`requestRejection`），没有这个服务一条路由都
 * 不注册；这里一律放行，拒绝路径由 `verify-workbench.mjs` 断言。
 */
class FakeConnection extends Service {
  constructor(ctx) {
    super(ctx, 'connection')
  }

  requestRejection() {
    return undefined
  }
}

/** One HTTP request with full control over method and headers. */
async function request(port, path, options = {}) {
  const { request: httpRequest } = await import('node:http')
  return new Promise((done, fail) => {
    const call = httpRequest({
      host: '127.0.0.1',
      port,
      path,
      method: options.method ?? 'GET',
      headers: options.headers ?? {},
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

/** POST a JSON body and time the round trip. */
async function post(port, path, body) {
  const startedAt = Date.now()
  const response = await request(port, path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  })
  return { ...response, elapsedMs: Date.now() - startedAt }
}

/** Plain `fetch` against the preview URL the route handed back. */
async function fetchUrl(url, timeoutMs = 10_000) {
  const startedAt = Date.now()
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
    const text = await response.text()
    return { ok: true, status: response.status, text, elapsedMs: Date.now() - startedAt }
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error), elapsedMs: Date.now() - startedAt }
  }
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

/** Poll `/build/status?taskId=` until the task stops running. */
async function waitForTask(port, taskId, budgetMs) {
  const startedAt = Date.now()
  let last = null
  while (Date.now() - startedAt < budgetMs) {
    const response = await request(port, `${ROUTE_PREFIX}/build/status?taskId=${encodeURIComponent(taskId)}`)
    last = response.body?.data?.task ?? null
    if (last !== null && last.phase !== 'running') {
      return { task: last, waitedMs: Date.now() - startedAt, timedOut: false }
    }
    await sleep(500)
  }
  return { task: last, waitedMs: Date.now() - startedAt, timedOut: true }
}

/** Recursively total a directory, so the reported size can be checked. */
function directorySize(root) {
  if (!existsSync(root)) return 0
  let total = 0
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const full = join(root, entry.name)
    if (entry.isDirectory()) total += directorySize(full)
    else if (entry.isFile()) total += statSync(full).size
  }
  return total
}

/**
 * 拷一份项目到 `to`。`temp/` 不拷（派生目录，daemon 起来会自己重建）。
 *
 * 副本换一个新的 uuid：真实项目的 daemon 可能正在用户自己的会话里跑，两个项目共用一个
 * uuid 会共用 asset-db 缓存目录、互相污染 import（与 `makeBrokenProject` 同一个理由）。
 */
function copyProject(from, to) {
  rmSync(to, { recursive: true, force: true })
  cpSync(from, to, {
    recursive: true,
    filter: (src) => relative(from, src).split(/[\\/]/)[0] !== 'temp',
  })
  const manifest = join(to, 'package.json')
  const raw = JSON.parse(readFileSync(manifest, 'utf8'))
  raw.uuid = randomUUID()
  writeFileSync(manifest, `${JSON.stringify(raw, null, 4)}\n`, 'utf8')
}

/** Build a project that cannot build: settings but no scene. */
function makeBrokenProject() {
  rmSync(BROKEN_PROJECT, { recursive: true, force: true })
  mkdirSync(join(BROKEN_PROJECT, 'assets'), { recursive: true })
  const settings = join(PROJECT, 'settings')
  if (existsSync(settings)) cpSync(settings, join(BROKEN_PROJECT, 'settings'), { recursive: true })
  writeFileSync(join(BROKEN_PROJECT, 'package.json'), `${JSON.stringify({
    name: 'RunBrokenProject',
    type: '3d',
    version: '4.0.0',
    // A distinct uuid on purpose: two projects sharing one would share the
    // asset-db cache directory and pollute each other's imports.
    uuid: '1c0f8f5a-0000-4b1e-9a3d-0000000000b2',
    creator: { version: '4.0.0', dependencies: {} },
  }, null, 2)}\n`, 'utf8')
  return BROKEN_PROJECT
}

async function boot() {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  const webServerFiber = await ctx.plugin(FakeWebServer)
  // 挂在 webServer 的 fiber 下，随它一起销毁（子 fiber 的 disposer 注册在父 fiber 上）。
  await webServerFiber.ctx.plugin(FakeConnection)
  const fiber = await ctx.plugin(plugin, {
    enabled: true,
    projectPath: PROJECT,
    cliPath: CLI_ROOT,
    enginePath: ENGINE_ROOT,
  })
  return { ctx, fiber, webServerFiber }
}

// --- preconditions ----------------------------------------------------------

const sourceReady = existsSync(join(SOURCE_PROJECT, 'package.json')) && existsSync(join(SOURCE_PROJECT, 'assets'))
check('the source project exists', existsSync(join(SOURCE_PROJECT, 'package.json')), SOURCE_PROJECT)
check('the source project has assets to make the freshness check meaningful',
  existsSync(join(SOURCE_PROJECT, 'assets')), join(SOURCE_PROJECT, 'assets'))
if (!sourceReady) {
  console.error('verify-wb-run: nothing to copy, so there is nothing to verify.')
  process.exit(2)
}
copyProject(SOURCE_PROJECT, PROJECT)
check('the project under test is a copy under test-projects/', existsSync(join(PROJECT, 'package.json')), PROJECT)

const { ctx, fiber, webServerFiber } = await boot()
const webServer = ctx.get('webServer')
const port = webServer.port

// 主流程无论在哪一步抛了，释放都要走到：否则 daemon 和预览服务会留到进程退出，副本也留在盘上。
let crashed = null
try {
  // Warm the MCP daemon before the first `/run`.
  //
  // A freshly spawned `start-mcp-server` answers the `initialize` handshake long
  // before its asset-db has finished importing the project, so the very first
  // `builder-build` can fail with `startScene("") validation failed, can not find
  // asset by uuid or url` even though the project has a scene. Measured on a cold
  // daemon: attempt 1 failed in 5.6 s with that error, attempts 2 and 3 succeeded
  // in 30.7 s / 32.3 s. With a warm daemon every attempt succeeds.
  //
  // That is a real cold-start race in the daemon/build layer (t3/t5), not in the
  // run orchestration this script covers, and it is reported to the captain. The
  // warm-up here keeps this script measuring `/run` rather than re-testing it; the
  // assertion records the fact instead of hiding it.
  const warmStartedAt = Date.now()
  const warmStatus = await getMcpService().healthCheck(PROJECT)
  const warmMs = Date.now() - warmStartedAt
  console.log(`  [daemon] warmed in ${warmMs}ms -> state ${warmStatus?.state} pid ${warmStatus?.pid}`)
  check('the MCP daemon is ready before the first build', warmStatus?.state === 'ready',
    `${warmStatus?.state} after ${warmMs}ms`)

  /** Snapshot the route table so a vanished route is visible where it happens. */
  function snapshot(label) {
    const now = webServer.paths()
    console.log(`  [routes] ${label}: ${now.length} -> ${now.map(p => p.slice(ROUTE_PREFIX.length)).join(' ')}`)
  }
  snapshot('after boot')

  // --- registration -----------------------------------------------------------

  const paths = webServer.paths()
  const expected = [
    `${ROUTE_PREFIX}/run`,
    `${ROUTE_PREFIX}/build`,
    `${ROUTE_PREFIX}/build/status`,
    `${ROUTE_PREFIX}/build/log`,
    `${ROUTE_PREFIX}/preview`,
    `${ROUTE_PREFIX}/preview/stop`,
    `${ROUTE_PREFIX}/playtest/stop`,
    // The project picker's two routes are not this script's subject, but they are
    // part of the same table: leaving them out would make the count below wrong
    // again the next time a module is added.
    `${ROUTE_PREFIX}/projects`,
    `${ROUTE_PREFIX}/project`,
    // 文档页新增的目录自建端点。它只建空目录、不写文件，但「老项目打开文档页」
    // 完全靠它，漏注册的话前端会一直停在「正在创建 game-design/ 目录…」。
    `${ROUTE_PREFIX}/docs/ensure`,
    // 场景页的三条。缺 /scene/list 页面停在「加载中…」，缺 /scene/tree 只画得
    // 出下拉框，缺 /scene/select 刷新后选中项退回第一个——三种表现都不是 404 能
    // 直接指认的，所以这里逐条钉住。
    `${ROUTE_PREFIX}/scene/list`,
    `${ROUTE_PREFIX}/scene/tree`,
    `${ROUTE_PREFIX}/scene/select`,
  ]
  for (const path of expected) {
    check(`the exact route ${path} is registered`, paths.includes(path), path)
  }
  // `installWorkbenchRoutes` registers every route module and only then hands
  // their disposers to `ctx.effect`. If any module throws midway the routes it
  // already added stay registered forever, so the count is asserted as well: a
  // short table means the workbench half-installed and disposal cannot clean up.
  // 30 = state 1 + project 2 + tools 2 (/tools, /engine/stop) + run 8
  // (/run, /build, /build/status, /build/log, /build/cancel, /preview,
  // /preview/stop, /playtest/stop) + settings 1 + assets 4 (/assets,
  // /assets/raw, /assets/upload, /assets/usage) + docs 9 (/docs, /docs/file,
  // /docs/create, /docs/ensure, /docs/delete, /docs/rename, /docs/copy,
  // /docs/image, /docs/asset — 前两条按方法分派，各算一个路径) + scene 3
  // (/scene/list, /scene/tree, /scene/select).
  check('the whole workbench route table is installed', paths.length === 30, `${paths.length} routes`)
  check('the route table has no stray prefix', paths.every(p => p.startsWith(`${ROUTE_PREFIX}/`)),
    paths.join(', '))

  // --- the frozen codes -------------------------------------------------------

  check('run.no-project is the code the client was promised',
    RUN_CODES.noProject === 'run.no-project', RUN_CODES.noProject)
  check('run.build-timeout is the code the client was promised',
    RUN_CODES.buildTimeout === 'run.build-timeout', RUN_CODES.buildTimeout)
  check('preview.no-build and preview.no-index still come from WB_CODES',
    WB_CODES.previewNoBuild === 'preview.no-build' && WB_CODES.previewNoIndex === 'preview.no-index',
    `${WB_CODES.previewNoBuild} / ${WB_CODES.previewNoIndex}`)

  // --- freshness decides ------------------------------------------------------

  // Remove the build so the first `/run` has to build. This is the state the panel
  // is in on a fresh clone, and the only state in which the slow path is reachable.
  rmSync(BUILD_ROOT, { recursive: true, force: true })
  check('the build output is gone, so /run must build', !existsSync(BUILD_ROOT), BUILD_ROOT)

  const firstRun = await post(port, `${ROUTE_PREFIX}/run`, {})
  snapshot('after first /run')
  const firstView = firstRun.body?.data ?? {}
  console.log(`\nPOST ${ROUTE_PREFIX}/run -> ${firstRun.status} in ${firstRun.elapsedMs}ms\n${JSON.stringify(firstView, null, 2)}\n`)

  check('POST /run answers 200', firstRun.status === 200, String(firstRun.status))
  check('POST /run uses the ok envelope', firstRun.body?.ok === true, JSON.stringify(firstRun.body)?.slice(0, 120))
  check('the first /run reports phase building', firstView.phase === 'building', String(firstView.phase))
  check('the first /run hands back a task id', typeof firstView.taskId === 'string' && firstView.taskId.length > 0,
    String(firstView.taskId))
  check('the first /run names the platform it builds', firstView.platform === PLATFORM, String(firstView.platform))
  check('the first /run returns without waiting for the build', firstRun.elapsedMs < 200,
    `${firstRun.elapsedMs}ms`)

  // The route must not have answered `ready` by serving a build that is not there.
  const missingPreview = await post(port, `${ROUTE_PREFIX}/preview`, {})
  check('POST /preview without a build answers preview.no-build',
    missingPreview.body?.ok === false && missingPreview.body?.code === WB_CODES.previewNoBuild,
    JSON.stringify(missingPreview.body)?.slice(0, 160))

  // A second /run while the build is in flight must reuse the same task, not queue
  // another one: the manager would reject it, and the panel would show two spinners.
  const secondRun = await post(port, `${ROUTE_PREFIX}/run`, {})
  check('a second /run reuses the in-flight task',
    secondRun.body?.data?.phase === 'building' && secondRun.body?.data?.taskId === firstView.taskId,
    `${secondRun.body?.data?.phase} / ${secondRun.body?.data?.taskId}`)

  // --- the build finishes -----------------------------------------------------

  const settled = await waitForTask(port, firstView.taskId, BUILD_WAIT_MS)
  snapshot('after build settled')
  console.log(`\nbuild settled after ${settled.waitedMs}ms: ${JSON.stringify(settled.task)}\n`)

  check('the build settles within the budget', settled.timedOut === false, `${settled.waitedMs}ms`)
  check('the build succeeded', settled.task?.phase === 'success', String(settled.task?.phase))
  check('the build reports exit code 0', settled.task?.exitCode === 0, String(settled.task?.exitCode))
  check('the build reports the nine projection fields the client reads',
    settled.task !== null
      && typeof settled.task.taskId === 'string'
      && typeof settled.task.platform === 'string'
      && typeof settled.task.phase === 'string'
      && typeof settled.task.startedAt === 'number'
      && typeof settled.task.finishedAt === 'number'
      && typeof settled.task.durationMs === 'number'
      && typeof settled.task.sizeBytes === 'number'
      && typeof settled.task.logPath === 'string',
    Object.keys(settled.task ?? {}).join(','))
  check('the build really wrote index.html', existsSync(join(BUILD_ROOT, 'index.html')),
    join(BUILD_ROOT, 'index.html'))
  const onDisk = directorySize(BUILD_ROOT)
  check('the reported size matches the disk', settled.task?.sizeBytes === onDisk,
    `reported ${settled.task?.sizeBytes} vs disk ${onDisk}`)

  // --- the fast path ----------------------------------------------------------

  const thirdRun = await post(port, `${ROUTE_PREFIX}/run`, {})
  snapshot('after fast /run')
  const readyView = thirdRun.body?.data ?? {}
  console.log(`\nPOST ${ROUTE_PREFIX}/run (fast path) -> ${thirdRun.status} in ${thirdRun.elapsedMs}ms\n${JSON.stringify(readyView, null, 2)}\n`)

  check('the second /run reports phase ready', readyView.phase === 'ready', String(readyView.phase))
  check('the second /run hands back a loopback url',
    typeof readyView.url === 'string' && readyView.url.startsWith('http://127.0.0.1:'), String(readyView.url))
  check('the second /run hands back a port', Number.isInteger(readyView.port) && readyView.port > 0,
    String(readyView.port))
  check('the second /run does not claim it rebuilt', readyView.rebuilt === false, String(readyView.rebuilt))
  check('the second /run skips the build', thirdRun.elapsedMs < 2_000, `${thirdRun.elapsedMs}ms`)

  const served = await fetchUrl(readyView.url)
  check('the preview url serves the game', served.ok && served.status === 200,
    served.ok ? `HTTP ${served.status}` : served.error)
  check('the served document is the build index.html',
    served.ok && typeof served.text === 'string' && served.text.includes('GameCanvas'),
    served.ok ? `${served.text.length} bytes` : served.error)
  const servedAsset = await fetchUrl(new URL('src/import-map.json', readyView.url).href)
  check('a relative asset resolves under the preview url', servedAsset.ok && servedAsset.status === 200,
    servedAsset.ok ? `HTTP ${servedAsset.status}` : servedAsset.error)

  // --- /build/status and /build/log ------------------------------------------

  const list = await request(port, `${ROUTE_PREFIX}/build/status`)
  const listData = list.body?.data ?? {}
  check('GET /build/status answers 200', list.status === 200, String(list.status))
  check('the task list carries the recent tasks', Array.isArray(listData.tasks) && listData.tasks.length >= 1,
    `${listData.tasks?.length} tasks`)
  check('the task list carries no active build', Array.isArray(listData.active) && listData.active.length === 0,
    JSON.stringify(listData.active))
  check('the newest task is first', listData.tasks?.[0]?.taskId === firstView.taskId, String(listData.tasks?.[0]?.taskId))
  check('the task list is capped at ten', (listData.tasks?.length ?? 0) <= 10, `${listData.tasks?.length}`)

  const log = await request(port, `${ROUTE_PREFIX}/build/log?taskId=${encodeURIComponent(firstView.taskId)}&tail=50`)
  const logData = log.body?.data ?? {}
  console.log(`\nGET ${ROUTE_PREFIX}/build/log -> ${log.status}, ${logData.lines?.length}/${logData.total} lines\n`)
  check('GET /build/log answers 200', log.status === 200, String(log.status))
  check('the log has lines', Array.isArray(logData.lines) && logData.lines.length > 0, `${logData.lines?.length} lines`)
  check('the log reports a total at least as large as the tail', (logData.total ?? 0) >= (logData.lines?.length ?? 0),
    `${logData.lines?.length}/${logData.total}`)
  check('the log path is the build log inside the project',
    typeof logData.logPath === 'string' && resolve(logData.logPath).startsWith(resolve(PROJECT)),
    String(logData.logPath))
  check('the tail parameter is honoured', (logData.lines?.length ?? 0) <= 50, `${logData.lines?.length}`)

  const shortLog = await request(port, `${ROUTE_PREFIX}/build/log?taskId=${encodeURIComponent(firstView.taskId)}&tail=3`)
  check('tail=3 returns at most three lines', (shortLog.body?.data?.lines?.length ?? 0) <= 3,
    `${shortLog.body?.data?.lines?.length}`)
  const hugeLog = await request(port, `${ROUTE_PREFIX}/build/log?taskId=${encodeURIComponent(firstView.taskId)}&tail=99999`)
  check('an absurd tail is clamped rather than rejected', hugeLog.status === 200
    && (hugeLog.body?.data?.lines?.length ?? 0) <= 500, `${hugeLog.body?.data?.lines?.length}`)

  const unknownTask = await request(port, `${ROUTE_PREFIX}/build/status?taskId=build-nope-99`)
  check('an unknown task id answers assets.not-found',
    unknownTask.status === 404 && unknownTask.body?.code === WB_CODES.assetsNotFound,
    `${unknownTask.status} ${unknownTask.body?.code}`)

  // `/build` while one is running must be refused by the manager, not queued.
  const busyRun = await post(port, `${ROUTE_PREFIX}/build`, {})
  check('/build while a preview is idle still starts a task or reports busy',
    busyRun.status === 200 || busyRun.body?.ok === false,
    `${busyRun.status} ${JSON.stringify(busyRun.body?.data ?? busyRun.body?.code)}`)
  if (busyRun.status === 200) {
    const busyTask = busyRun.body?.data?.taskId
    check('/build hands back the three documented fields',
      typeof busyTask === 'string'
        && busyRun.body?.data?.phase === 'running'
        && busyRun.body?.data?.platform === PLATFORM,
      JSON.stringify(busyRun.body?.data))
    await waitForTask(port, busyTask, BUILD_WAIT_MS)
  }

  // --- force rebuild ----------------------------------------------------------

  const forced = await post(port, `${ROUTE_PREFIX}/run`, { force: true })
  snapshot('after force /run')
  const forcedView = forced.body?.data ?? {}
  console.log(`\nPOST ${ROUTE_PREFIX}/run {force:true} -> ${forced.status} in ${forced.elapsedMs}ms\n${JSON.stringify(forcedView, null, 2)}\n`)

  check('force rebuild reports phase building', forcedView.phase === 'building', String(forcedView.phase))
  check('force rebuild returns immediately', forced.elapsedMs < 200, `${forced.elapsedMs}ms`)
  check('force rebuild starts a fresh task', forcedView.taskId !== firstView.taskId, String(forcedView.taskId))
  const forcedSettled = await waitForTask(port, forcedView.taskId, BUILD_WAIT_MS)
  check('the forced rebuild also succeeds', forcedSettled.task?.phase === 'success',
    `${forcedSettled.task?.phase} after ${forcedSettled.waitedMs}ms`)

  // --- cancel, then run again --------------------------------------------------
  //
  // 取消不是内容类失败：防循环规则只拦 param-invalid / failed / static-compile-error。
  // 第一次构建被取消之后再点「运行」必须起一个新构建，而不是回显那次「失败」。
  rmSync(BUILD_ROOT, { recursive: true, force: true })
  const cancelRun = await post(port, `${ROUTE_PREFIX}/run`, {})
  const cancelView = cancelRun.body?.data ?? {}
  console.log(`\nPOST ${ROUTE_PREFIX}/run (to be cancelled) -> ${cancelRun.status} in ${cancelRun.elapsedMs}ms\n${JSON.stringify(cancelView, null, 2)}\n`)
  check('a run whose build will be cancelled reports phase building',
    cancelView.phase === 'building' && typeof cancelView.taskId === 'string', `${cancelView.phase} ${cancelView.taskId}`)
  if (typeof cancelView.taskId === 'string') {
    const cancelled = await post(port, `${ROUTE_PREFIX}/build/cancel`, { taskId: cancelView.taskId })
    check('POST /build/cancel reports the task cancelled',
      cancelled.status === 200 && cancelled.body?.data?.cancelled === true,
      `${cancelled.status} ${JSON.stringify(cancelled.body)}`)
    const cancelSettled = await waitForTask(port, cancelView.taskId, 120_000)
    console.log(`\nbuild after cancel: ${JSON.stringify(cancelSettled.task)}\n`)
    check('the cancelled build settles as failed, with the abort code',
      cancelSettled.timedOut === false && cancelSettled.task?.phase === 'failed'
      && getBuildManager()?.get(cancelView.taskId)?.failureCode === 'build.aborted',
      `${cancelSettled.task?.phase} ${getBuildManager()?.get(cancelView.taskId)?.failureCode}`)
    const afterCancel = await post(port, `${ROUTE_PREFIX}/run`, {})
    const afterCancelView = afterCancel.body?.data ?? {}
    console.log(`\nPOST ${ROUTE_PREFIX}/run (after a cancelled build) -> ${afterCancel.status} in ${afterCancel.elapsedMs}ms\n${JSON.stringify(afterCancelView, null, 2)}\n`)
    check('running again after a cancelled build starts a new build',
      afterCancelView.phase === 'building' && typeof afterCancelView.taskId === 'string'
      && afterCancelView.taskId !== cancelView.taskId,
      `${afterCancelView.phase} ${afterCancelView.taskId}`)
    if (afterCancelView.phase === 'building') {
      const afterCancelSettled = await waitForTask(port, afterCancelView.taskId, BUILD_WAIT_MS)
      check('the build started after a cancel succeeds', afterCancelSettled.task?.phase === 'success',
        String(afterCancelSettled.task?.phase))
    }
  }

  // --- preview stop -----------------------------------------------------------

  const previewAgain = await post(port, `${ROUTE_PREFIX}/preview`, {})
  const previewView = previewAgain.body?.data ?? {}
  check('POST /preview answers 200 once a build exists', previewAgain.status === 200, String(previewAgain.status))
  check('POST /preview hands back url, port and state',
    typeof previewView.url === 'string' && Number.isInteger(previewView.port) && typeof previewView.state === 'string',
    JSON.stringify(previewView))
  check('POST /preview reuses the running server', previewView.url === readyView.url, String(previewView.url))

  const stopped = await post(port, `${ROUTE_PREFIX}/preview/stop`, {})
  snapshot('after preview stop')
  check('POST /preview/stop answers 200', stopped.status === 200, String(stopped.status))
  check('POST /preview/stop reports how many servers it closed', stopped.body?.data?.stopped === 1,
    String(stopped.body?.data?.stopped))
  const afterStop = await fetchUrl(previewView.url, 3_000)
  check('the preview url stops answering once stopped', afterStop.ok === false, afterStop.ok ? 'still serving' : afterStop.error)

  // --- the failed state -------------------------------------------------------

  makeBrokenProject()
  const brokenRun = await post(port, `${ROUTE_PREFIX}/run`, { project: BROKEN_PROJECT })
  snapshot('after broken /run')
  const brokenView = brokenRun.body?.data ?? {}
  console.log(`\nPOST ${ROUTE_PREFIX}/run (no scene) -> ${brokenRun.status} in ${brokenRun.elapsedMs}ms\n${JSON.stringify(brokenView, null, 2)}\n`)

  check('a project that cannot build still returns phase building',
    brokenView.phase === 'building', String(brokenView.phase))
  const brokenSettled = await waitForTask(port, brokenView.taskId, BUILD_WAIT_MS)
  check('the failing build settles', brokenSettled.timedOut === false, `${brokenSettled.waitedMs}ms`)
  check('the failing build reports phase failed', brokenSettled.task?.phase === 'failed',
    String(brokenSettled.task?.phase))
  check('the failing build reports a non-zero exit code',
    typeof brokenSettled.task?.exitCode === 'number' && brokenSettled.task.exitCode !== 0,
    String(brokenSettled.task?.exitCode))

  const brokenRerun = await post(port, `${ROUTE_PREFIX}/run`, { project: BROKEN_PROJECT })
  const brokenRerunView = brokenRerun.body?.data ?? {}
  console.log(`\nPOST ${ROUTE_PREFIX}/run (no scene, second call) -> ${brokenRerun.status} in ${brokenRerun.elapsedMs}ms\n${JSON.stringify(brokenRerunView, null, 2)}\n`)

  check('re-running an unchanged failing project reports phase failed',
    brokenRerunView.phase === 'failed', String(brokenRerunView.phase))
  check('the failed state carries the task id', brokenRerunView.taskId === brokenView.taskId,
    String(brokenRerunView.taskId))
  check('the failed state carries the exit code',
    typeof brokenRerunView.exitCode === 'number' && brokenRerunView.exitCode !== 0,
    String(brokenRerunView.exitCode))
  check('the failed state carries the real error line',
    typeof brokenRerunView.errorLine === 'string' && brokenRerunView.errorLine.length > 0,
    String(brokenRerunView.errorLine)?.slice(0, 120))
  check('the failed state carries the log path',
    typeof brokenRerunView.logPath === 'string' && brokenRerunView.logPath.length > 0,
    String(brokenRerunView.logPath))
  check('the anti-loop rule avoided a second build',
    brokenRerun.elapsedMs < 2_000, `${brokenRerun.elapsedMs}ms`)

  // 修好资源之后必须能重建。以前没有 index.html 时 freshness 把 assetsMtime 当 0，失败的
  // finishedAt 恒大于它：新项目首建失败后，无论怎么改资源，点「运行」都只回那次旧失败。
  const touchedAsset = join(BROKEN_PROJECT, 'assets', 'after-fix.ts')
  writeFileSync(touchedAsset, 'export const afterFix = 1\n')
  const brokenThird = await post(port, `${ROUTE_PREFIX}/run`, { project: BROKEN_PROJECT })
  const brokenThirdView = brokenThird.body?.data ?? {}
  console.log(`\nPOST ${ROUTE_PREFIX}/run (no scene, after an asset edit) -> ${brokenThird.status} in ${brokenThird.elapsedMs}ms\n${JSON.stringify(brokenThirdView, null, 2)}\n`)
  check('re-running a failing project after an asset edit starts a rebuild',
    brokenThirdView.phase === 'building' && typeof brokenThirdView.taskId === 'string',
    `${String(brokenThirdView.phase)} ${String(brokenThirdView.taskId)}`)
  if (brokenThirdView.phase === 'building') {
    const third = await waitForTask(port, brokenThirdView.taskId, BUILD_WAIT_MS)
    check('that rebuild settles (still failing: the scene is still missing)',
      third.timedOut === false && third.task?.phase === 'failed', String(third.task?.phase))
  }

  // --- the method gate --------------------------------------------------------

  const wrongMethod = await post(port, `${ROUTE_PREFIX}/build/status`, {})
  check('POST /build/status answers 405', wrongMethod.status === 405, String(wrongMethod.status))
  check('the 405 body uses the method-not-allowed code',
    wrongMethod.body?.code === WB_CODES.methodNotAllowed, String(wrongMethod.body?.code))

  const foreign = await request(port, `${ROUTE_PREFIX}/run`, {
    method: 'POST',
    headers: { host: 'evil.example', 'content-type': 'application/json' },
    body: '{}',
  })
  check('a foreign Host header answers 403', foreign.status === 403, String(foreign.status))

  // 平台 id 会被直接拼成 build/<platform>：带分隔符的值不是平台，而是一条通往项目之外的路径。
  for (const [label, platform] of [
    ['a backslash traversal', '..\\..\\..'],
    ['a slash traversal', '../../elsewhere'],
    ['a leading dot', '.hidden'],
  ]) {
    const badPlatform = await post(port, `${ROUTE_PREFIX}/preview`, { project: PROJECT, platform })
    check(`POST /preview refuses ${label} as a platform`,
      badPlatform.status === 400 && badPlatform.body?.ok === false
      && badPlatform.body?.code === WB_CODES.settingsInvalid,
      `status ${badPlatform.status} code ${String(badPlatform.body?.code)}`)
  }
  const badSetting = await post(port, `${ROUTE_PREFIX}/settings`, { project: PROJECT, platform: '../../x' })
  check('POST /settings refuses a platform that is not a directory name',
    badSetting.status === 400 && badSetting.body?.code === WB_CODES.settingsInvalid,
    `status ${badSetting.status} code ${String(badSetting.body?.code)}`)

} catch (error) {
  crashed = error
} finally {
  // --- disposal ---------------------------------------------------------------

  const buildManagerBefore = getBuildManager() !== undefined
  const previewManagerBefore = getPreviewManager() !== undefined
  const pathsBeforeDispose = webServer.paths().length
  let disposeError = null
  try {
    await fiber.dispose()
  } catch (error) {
    disposeError = error
  }
  const pathsAfterDispose = webServer.paths()
  console.log(`\nroute table: ${pathsBeforeDispose} paths before dispose, `
    + `${pathsAfterDispose.length} after${disposeError === null ? '' : ` (dispose threw: ${String(disposeError?.message ?? disposeError)})`}\n`)
  const afterDispose = await post(port, `${ROUTE_PREFIX}/run`, {})
  check('disposing the plugin does not throw', disposeError === null, String(disposeError?.message ?? 'ok'))
  check('disposing the plugin empties the route table', pathsAfterDispose.length === 0, pathsAfterDispose.join(', '))
  check('disposing the plugin removes the route', afterDispose.status === 404,
    `${afterDispose.status} ${afterDispose.text?.slice(0, 120)}`)
  check('the managers existed before disposal', buildManagerBefore && previewManagerBefore,
    `${buildManagerBefore} / ${previewManagerBefore}`)
  check('the build manager is gone after disposal', getBuildManager() === undefined)
  check('the preview manager is gone after disposal', getPreviewManager() === undefined)
  await webServerFiber.dispose()

  // 副本只服务于这一次运行；daemon 已随插件释放，这时删不会撞上还被占用的文件。
  try {
    rmSync(BROKEN_PROJECT, { recursive: true, force: true })
    rmSync(PROJECT, { recursive: true, force: true })
  } catch (error) {
    console.log(`  [copy] could not remove a test copy: ${error?.code ?? error}`)
  }
}

// --- summary ----------------------------------------------------------------

if (crashed !== null) {
  // 中途抛了也算失败：登记成一条检查，摘要和退出码才对得上。
  check('the script ran to the end', false, String(crashed?.stack ?? crashed).split('\n').slice(0, 4).join(' | '))
}
const failed = checks.filter(entry => !entry.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`)
if (failed.length > 0) {
  for (const entry of failed) console.log(`  FAILED: ${entry.label}`)
  process.exitCode = 1
}
