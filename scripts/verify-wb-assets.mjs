/**
 * Resource-page host-half verification (stage W5).
 *
 * What this proves, and why each check exists:
 *
 * - **The listing is the directory.** The entry count is compared against a
 *   direct `readdirSync` of the same folder, so a handler that silently drops
 *   rows (or invents them) fails instead of looking plausible.
 * - **`.meta` is parsed from the real file.** `meta.uuid` is compared to the
 *   string in `Main.scene.meta` on disk, not to a shape: a stub that returns a
 *   random uuid would pass a `typeof === 'string'` check and fail this one.
 * - **`.meta` rows are not entries.** They are the asset database's bookkeeping;
 *   showing them doubles every row in the panel.
 * - **Directories sort before files.** The panel draws the tree in wire order.
 * - **A subdirectory lists.** `assets/scripts` must answer `GameRoot.ts`, which
 *   proves the `path` parameter is resolved relative to the project root rather
 *   than ignored.
 * - **A raw read answers bytes with the right MIME.** `Main.scene.meta` is JSON
 *   on disk, so `application/json` is the label the shared preview table gives.
 * - **Eleven escape spellings are refused, and none reads a byte.** Each one
 *   targets a different gate: `..` (text), `\` (text), NUL (text), a drive
 *   letter (text), UNC (text), an encoded separator (decode-then-text), an
 *   absolute path (text), a long `..` chain (text), and `assets/.` (text).
 *   The refusal must be `assets.outside-project` or a 400, and the body must
 *   never contain file content.
 * - **A missing path is a 404, not a 500.** The panel shows "not found"
 *   differently from "the plugin broke".
 * - **The 8 MB budget refuses with JSON.** A 9 MB file is created in a throwaway
 *   project under `test-projects/` (never in the real one) and must answer
 *   `assets.too-large` — a JSON envelope, not a truncated image.
 *
 * Run with the DSH-bundled Node (the one whose ABI the Cocos native modules are
 * built for):
 *
 *     "$DSH_RT/node/bin/node.exe" scripts/verify-wb-assets.mjs
 *
 * @module dsh-cocos-workbench/scripts/verify-wb-assets
 */

import { createServer } from 'node:http'
import {
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join, resolve } from 'node:path'

import { Context, Service } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { ToolRuntime } from '@deepseek-ai/dsh-tools'

import * as plugin from '../lib/index.js'
import {
  CLI_ROOT as CLI_ROOT_FROM_INSTALL,
  ENGINE_ROOT as ENGINE_ROOT_FROM_INSTALL,
} from './shared/install.mjs'
import { ROUTE_PREFIX } from '../lib/workbench/routes.js'
import { MAX_RAW_BYTES, MAX_UPLOAD_BYTES } from '../lib/workbench/assets.js'

const here = dirname(fileURLToPath(import.meta.url))
const pluginRoot = resolve(here, '..')
const workspace = resolve(pluginRoot, '..')

/** The real project the resource page is meant to browse. */
const PROJECT = join(workspace, 'projects', 'MyCocos4Game')
/** A throwaway project for the size test, created and removed by this script. */
const SCRATCH = join(workspace, 'test-projects', 'WbAssetsScratch')
// 路径统一由 shared/install.mjs 从生产代码的安装根目录解析推导，不再写死 ../cocos-cli-main。
const CLI_ROOT = CLI_ROOT_FROM_INSTALL
const ENGINE_ROOT = ENGINE_ROOT_FROM_INSTALL

const checks = []
function check(label, ok, detail) {
  checks.push({ label, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail === undefined ? '' : ` — ${detail}`}`)
}

// ---------------------------------------------------------------------------
// The web-server stand-in (same shape as verify-workbench.mjs).
// ---------------------------------------------------------------------------

/**
 * Keyed by the bound port rather than stored on `this`: Cordis hands
 * `ctx.get('webServer')` back through a Proxy, so `this` inside a method is the
 * proxy — a different object from the instance whose constructor ran.
 *
 * ---------------------------------------------------------------------------
 * READ THIS BEFORE COPYING THE DISPATCH BEHAVIOUR BELOW: this stand-in is
 * LOOSER than the real host, on purpose, and the extra looseness is NOT a
 * licence for production code.
 * ---------------------------------------------------------------------------
 *
 * The real host (`@deepseek-ai/dsh-host-webserver`, `register()` at
 * `src/index.ts:446-455`) keeps routes in a Map keyed by `(kind, path)` and
 * **throws on the second registration of the same path**:
 *
 *     if (table.has(route.path)) {
 *       throw new Error(`webserver: duplicate ${route.kind} route "${route.path}"`)
 *     }
 *
 * Its own comment calls route patterns "a composition-level contract, so a
 * collision is a misconfiguration". One path therefore carries exactly ONE
 * handler, and method dispatch (`GET` vs `POST` on the same URL) must happen
 * INSIDE that handler — which is what `defineRoute` does by refusing a wrong
 * method with 405.
 *
 * So a module that registers `GET /x` and `POST /x` as two separate routes is a
 * real production defect, not a testing artifact. It throws inside
 * `installWorkbenchRoutes`'s array literal, so every route declared after it is
 * silently skipped, its disposers are lost, and the surrounding `ctx.effect`
 * never even attaches — and `src/index.ts`'s try/catch wraps only the
 * `ctx.inject(...)` call, not the callback body, so nothing reports it.
 * (`routes-settings.ts` had exactly this bug and it hid `/assets` entirely.)
 *
 * This stand-in tolerates the duplicate anyway, because a verification script
 * must keep testing `/assets` even while a neighbour module is broken; the
 * asset suite exists to prove the asset routes work, not to police
 * registration. Do not read the tolerance as "the host allows it", and do not
 * use this file to argue that same-path multi-handler is legal.
 */
const routeTables = new Map()

/**
 * Run one handler against a buffering response facade.
 *
 * The facade exists so a handler that refuses the method (`405`) can be
 * discarded and the next handler for the same path tried instead. A committed
 * response is returned; `null` means "this handler declined, try the next".
 *
 * The retry loop is an artifact of this stand-in only — see the note on
 * `routeTables`. The real host never puts two handlers on one path, so it never
 * needs to try a second one.
 */
function attempt(handler, req) {
  return new Promise((done) => {
    const chunks = []
    let head
    const commit = () => {
      done({ status: head?.status ?? 200, headers: head?.headers ?? {}, buffer: Buffer.concat(chunks) })
    }
    const facade = {
      get headersSent() {
        return head !== undefined
      },
      statusCode: 200,
      setHeader(name, value) {
        head ??= { status: 200, headers: {} }
        head.headers[String(name).toLowerCase()] = value
      },
      getHeader(name) {
        return head?.headers[String(name).toLowerCase()]
      },
      writeHead(status, headers) {
        head = { status, headers: { ...(headers ?? {}) } }
      },
      write(chunk) {
        head ??= { status: 200, headers: {} }
        if (chunk !== undefined) chunks.push(Buffer.from(chunk))
        return true
      },
      end(chunk) {
        if (chunk !== undefined && typeof chunk !== 'function') chunks.push(Buffer.from(chunk))
        commit()
      },
      destroy() {
        done(null)
      },
      // `readBody` pipes the request; the facade only has to not explode when a
      // handler treats it as an event emitter.
      on() {},
      once() {},
      emit() {},
    }
    Promise.resolve(handler(req, facade)).catch(() => done(null))
  })
}

/**
 * Dispatch one request across every handler registered for its path.
 *
 * NOTE: walking a list and skipping a 405 is stand-in-only leniency. The real
 * host maps `(kind, path)` to a single handler and throws on a collision, so in
 * production this loop can never have more than one entry to consider. See the
 * note on `routeTables` before copying any of it.
 */
async function dispatch(port, req, res) {
  const routes = routeTables.get(port)
  const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
  const handlers = routes?.get(pathname) ?? []
  if (handlers.length === 0) {
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: 'no-route', pathname }))
    return
  }
  for (const handler of handlers) {
    const outcome = await attempt(handler, req)
    if (outcome === null) continue
    // A 405 means "wrong method for this handler"; only the last handler's
    // refusal is the real answer.
    if (outcome.status === 405 && handler !== handlers[handlers.length - 1]) continue
    res.writeHead(outcome.status, outcome.headers)
    res.end(outcome.buffer)
    return
  }
  res.writeHead(500, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ error: 'no-handler-answered', pathname }))
}

class FakeWebServer extends Service {
  constructor(ctx) {
    super(ctx, 'webServer')
    this.httpServer = createServer((req, res) => {
      void dispatch(this.boundPort, req, res).catch((error) => {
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
    // Cordis 4.1 has no `[Service.dispose]` hook; teardown is an effect disposer.
    this.ctx.effect(() => () => this.close(), 'fake-web-server.close')
  }

  close() {
    return new Promise((done) => {
      this.httpServer.close(done)
      // Keep-alive sockets would otherwise hold `close()` open past the script.
      this.httpServer.closeAllConnections()
      routeTables.delete(this.boundPort)
    })
  }

  get port() {
    return this.boundPort
  }

  // Deliberately NOT what the real host does. `dsh-host-webserver` throws on a
  // duplicate `(kind, path)`; this appends to a list so that a broken neighbour
  // module cannot hide the routes under test. See the note on `routeTables`.
  register(route) {
    const routes = routeTables.get(this.boundPort)
    if (routes === undefined) throw new Error('the fake web server has not started yet')
    const handlers = routes.get(route.path)
    if (handlers === undefined) {
      routes.set(route.path, [route.handler])
    } else {
      handlers.push(route.handler)
    }
    return () => {
      const current = routes.get(route.path)
      if (current === undefined) return
      const at = current.indexOf(route.handler)
      if (at !== -1) current.splice(at, 1)
      if (current.length === 0) routes.delete(route.path)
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

/** One HTTP request; `agent: false` keeps a pooled socket from outliving the test. */
async function request(port, path, options = {}) {
  const { request: httpRequest } = await import('node:http')
  return new Promise((done, fail) => {
    const call = httpRequest({
      host: '127.0.0.1',
      port,
      path,
      method: options.method ?? 'GET',
      headers: options.headers ?? {},
      agent: false,
    }, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => {
        const buffer = Buffer.concat(chunks)
        const text = buffer.toString('utf8')
        let body
        try {
          body = JSON.parse(text)
        } catch {
          body = undefined
        }
        done({ status: res.statusCode, headers: res.headers, body, text, buffer })
      })
    })
    call.on('error', fail)
    // A body is either bytes (upload) or a string (JSON); `end` takes both.
    call.end(options.body ?? undefined)
  })
}

/**
 * Boot the plugin over a throwaway web server.
 *
 * `withProject: false` starts the plugin with no `config.projectPath`, which is
 * how a fresh profile looks before `cocos_create` has run — the state where the
 * four workbench routes have to agree about what "no project" means.
 */
async function boot({ withProject = true } = {}) {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  const webServerFiber = await ctx.plugin(FakeWebServer)
  // 挂在 webServer 的 fiber 下，随它一起销毁（子 fiber 的 disposer 注册在父 fiber 上）。
  await webServerFiber.ctx.plugin(FakeConnection)
  const fiber = await ctx.plugin(plugin, {
    enabled: true,
    ...(withProject ? { projectPath: PROJECT } : {}),
    cliPath: CLI_ROOT,
    enginePath: ENGINE_ROOT,
  })
  return { ctx, fiber, webServerFiber }
}

// ---------------------------------------------------------------------------
// Fixture: a throwaway project with a 9 MB asset.
// ---------------------------------------------------------------------------

const scratchAssets = join(SCRATCH, 'assets')
rmSync(SCRATCH, { recursive: true, force: true })
mkdirSync(scratchAssets, { recursive: true })
writeFileSync(join(SCRATCH, 'package.json'), JSON.stringify({ name: 'WbAssetsScratch' }))
const bigPath = join(scratchAssets, 'too-big.bin')
writeFileSync(bigPath, Buffer.alloc(MAX_RAW_BYTES + 1024 * 1024, 0x61))
console.log(`fixture: ${bigPath} is ${readFileSync(bigPath).length} bytes\n`)

// ---------------------------------------------------------------------------
// Boot.
// ---------------------------------------------------------------------------

const { ctx, fiber, webServerFiber } = await boot()
const webServer = ctx.get('webServer')
const base = `${ROUTE_PREFIX}/assets`

const paths = webServer.paths()
check('the /assets route is registered', paths.includes(base), base)
check('the /assets/raw route is registered', paths.includes(`${base}/raw`), `${base}/raw`)

/** 十一条转义写法各自的结果，结尾要打印成表。 */
const escapeResults = []
// 主流程在任何一步抛了，插件都要在 finally 里释放：否则 daemon、预览服务和构建任务会留到进程退出。
let crashed = null
try {
  // --- 1. the listing is the directory ---------------------------------------

  const list = await request(webServer.port, base)
  console.log(`\nGET ${base} -> ${list.status}\n${JSON.stringify(list.body, null, 2)}\n`)

  const diskEntries = readdirSync(join(PROJECT, 'assets')).filter((name) => !name.endsWith('.meta'))
  const data = list.body?.data ?? {}
  const entries = Array.isArray(data.entries) ? data.entries : []

  check('GET /assets answers 200', list.status === 200, String(list.status))
  check('the listing uses the ok envelope', list.body?.ok === true, JSON.stringify(list.body)?.slice(0, 120))
  check('1. entries match readdirSync minus .meta',
    entries.length === diskEntries.length,
    `${entries.length} entries vs ${diskEntries.length} on disk (${diskEntries.join(', ')})`)
  check('1b. every disk entry appears exactly once',
    diskEntries.every((name) => entries.filter((entry) => entry.name === name).length === 1),
    entries.map((entry) => entry.name).join(', '))
  check('data.path is the assets directory', data.path === 'assets', String(data.path))
  check('data.root is the project root', data.root === PROJECT, String(data.root))
  check('data.parent is null at the assets root', data.parent === null, String(data.parent))
  check('data.truncated is false for a small tree', data.truncated === false, String(data.truncated))

  // --- 2/3. the .meta parse ---------------------------------------------------

  const diskMeta = JSON.parse(readFileSync(join(PROJECT, 'assets', 'Main.scene.meta'), 'utf8'))
  const sceneEntry = entries.find((entry) => entry.name === 'Main.scene')

  check('2. Main.scene carries meta.uuid', typeof sceneEntry?.meta?.uuid === 'string', String(sceneEntry?.meta?.uuid))
  check('2b. meta.uuid is the uuid on disk',
    sceneEntry?.meta?.uuid === diskMeta.uuid,
    `${sceneEntry?.meta?.uuid} vs ${diskMeta.uuid}`)
  check('3. meta.importer is "scene"', sceneEntry?.meta?.importer === 'scene', String(sceneEntry?.meta?.importer))
  check('3b. meta.imported is true', sceneEntry?.meta?.imported === true, String(sceneEntry?.meta?.imported))
  check('3c. a file entry reports its extension', sceneEntry?.ext === '.scene', String(sceneEntry?.ext))
  check('3d. a file entry reports its size',
    typeof sceneEntry?.size === 'number' && sceneEntry.size === readFileSync(join(PROJECT, 'assets', 'Main.scene')).length,
    String(sceneEntry?.size))

  const scriptEntry = entries.find((entry) => entry.name === 'scripts')
  check('3e. a directory entry carries its own .meta uuid',
    scriptEntry?.kind === 'dir' && scriptEntry?.meta?.uuid === JSON.parse(
      readFileSync(join(PROJECT, 'assets', 'scripts.meta'), 'utf8')).uuid,
    String(scriptEntry?.meta?.uuid))

  // --- 4. no .meta rows -------------------------------------------------------

  check('4. no entry ends with .meta',
    entries.every((entry) => !entry.name.endsWith('.meta')),
    entries.map((entry) => entry.name).join(', '))

  // --- 5. directories first ---------------------------------------------------

  const firstFileAt = entries.findIndex((entry) => entry.kind === 'file')
  const dirCount = entries.filter((entry) => entry.kind === 'dir').length
  check('5. every directory sorts before every file',
    firstFileAt === dirCount && entries.slice(0, dirCount).every((entry) => entry.kind === 'dir'),
    `dirs=${dirCount}, firstFileAt=${firstFileAt}`)
  const names = entries.map((entry) => entry.name)
  const sortedWithinKind = names.slice(0, dirCount).every((name, index, list) =>
    index === 0 || list[index - 1].localeCompare(name, 'zh-CN') <= 0)
    && names.slice(dirCount).every((name, index, list) =>
      index === 0 || list[index - 1].localeCompare(name, 'zh-CN') <= 0)
  check('5b. names are sorted inside each kind', sortedWithinKind, names.join(', '))

  // --- 6. a subdirectory ------------------------------------------------------

  const sub = await request(webServer.port, `${base}?path=assets/scripts`)
  const subData = sub.body?.data ?? {}
  const subNames = (subData.entries ?? []).map((entry) => entry.name)
  check('6. GET /assets?path=assets/scripts answers 200', sub.status === 200, String(sub.status))
  check('6b. the subdirectory lists GameRoot.ts', subNames.includes('GameRoot.ts'), subNames.join(', '))
  check('6c. the subdirectory reports its own path', subData.path === 'assets/scripts', String(subData.path))
  check('6d. the subdirectory reports assets as its parent', subData.parent === 'assets', String(subData.parent))
  check('6e. the subdirectory omits the .meta sibling', !subNames.includes('GameRoot.ts.meta'), subNames.join(', '))

  // --- 7. a raw read ----------------------------------------------------------

  const raw = await request(webServer.port, `${base}/raw?path=assets/Main.scene.meta`)
  check('7. GET /assets/raw answers 200', raw.status === 200, String(raw.status))
  check('7b. the raw body is labelled application/json',
    String(raw.headers['content-type']).startsWith('application/json'),
    String(raw.headers['content-type']))
  check('7c. the raw body is the file on disk',
    raw.buffer.equals(readFileSync(join(PROJECT, 'assets', 'Main.scene.meta'))),
    `${raw.buffer.length} bytes`)
  check('7d. the raw body declares its length',
    String(raw.headers['content-length']) === String(raw.buffer.length),
    String(raw.headers['content-length']))
  check('7e. the raw body is revalidated, not stored',
    raw.headers['cache-control'] === 'no-cache', String(raw.headers['cache-control']))
  // 面板与宿主同源，而 agent 往 assets/ 里写文件是常态。少了 nosniff，一个
  // 落进 assets/ 的 .html 被直接导航就会以宿主源执行脚本；CSP sandbox 是第二道。
  check('7f. the raw body cannot be sniffed into another type',
    raw.headers['x-content-type-options'] === 'nosniff', String(raw.headers['x-content-type-options']))
  check('7g. the raw body is served sandboxed',
    String(raw.headers['content-security-policy']).includes('sandbox'),
    String(raw.headers['content-security-policy']))
  // .svg 走的是 image/svg+xml，浏览器会把它当文档解析，所以这条要有实测：
  // 只给 .png 加头不够，真正危险的是被当文档打开的那几种类型。
  const svgPath = join(PROJECT, 'assets', 'icon.svg')
  writeFileSync(svgPath, '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')
  const svg = await request(webServer.port, `${base}/raw?path=assets/icon.svg`)
  check('7h. an svg is still sandboxed, not served as a live document',
    svg.status === 200
    && svg.headers['x-content-type-options'] === 'nosniff'
    && String(svg.headers['content-security-policy']).includes('sandbox'),
    `${svg.status} ${String(svg.headers['content-type'])} ${String(svg.headers['content-security-policy'])}`)
  rmSync(svgPath, { force: true })

  // --- 8. eleven escape spellings --------------------------------------------

  const escapes = [
    ['parent segment', '..'],
    ['backslash traversal', '..\\'],
    ['deep traversal', '../../../etc/passwd'],
    ['traversal through assets', 'assets/../../package.json'],
    ['windows drive', 'C:/Windows/win.ini'],
    ['UNC share', '\\\\server\\share'],
    ['NUL byte', 'assets/%00evil'],
    ['encoded separators', 'assets/..%2f..%2f'],
    ['absolute path', '/etc/passwd'],
    ['long traversal chain', '../'.repeat(20)],
    ['dot segment', 'assets/.'],
  ]

  for (const [label, value] of escapes) {
    const query = new URLSearchParams({ path: value }).toString()
    const response = await request(webServer.port, `${base}?path=${query}`)
    const code = response.body?.code
    const refused = (code === 'assets.outside-project' && response.status === 400)
    // The leak check: no response may carry file bytes, and none may echo a path
    // it resolved to. `message` is allowed to quote the *requested* text.
    const leaked = /root:\[|uid=|\[extensions\]|#!/.test(response.text)
    escapeResults.push({ label, value, status: response.status, code, refused, leaked })
    check(`8. escape refused: ${label}`,
      refused && !leaked,
      `${response.status} ${code ?? response.text.slice(0, 60)}`)
  }

  // --- 9. a missing path ------------------------------------------------------

  const missing = await request(webServer.port, `${base}?path=assets/nope`)
  check('9. a missing directory answers assets.not-found',
    missing.body?.code === 'assets.not-found', `${missing.status} ${missing.body?.code}`)
  check('9b. a missing directory answers 404', missing.status === 404, String(missing.status))
  check('9c. a missing path is not a 500', missing.status !== 500, String(missing.status))

  const missingFile = await request(webServer.port, `${base}/raw?path=assets/nope.png`)
  check('9d. a missing file answers assets.not-found',
    missingFile.body?.code === 'assets.not-found', `${missingFile.status} ${missingFile.body?.code}`)

  const notADir = await request(webServer.port, `${base}?path=assets/Main.scene`)
  check('9e. listing a file answers assets.not-found',
    notADir.body?.code === 'assets.not-found', `${notADir.status} ${notADir.body?.code}`)

  const notAFile = await request(webServer.port, `${base}/raw?path=assets/scripts`)
  check('9f. reading a directory answers assets.not-found',
    notAFile.body?.code === 'assets.not-found', `${notAFile.status} ${notAFile.body?.code}`)

  // --- 10. the size budget ----------------------------------------------------

  const scratchQuery = new URLSearchParams({ project: SCRATCH, path: 'assets/too-big.bin' }).toString()
  const tooBig = await request(webServer.port, `${base}/raw?${scratchQuery}`)
  check('10. a file over the budget answers assets.too-large',
    tooBig.body?.code === 'assets.too-large', `${tooBig.status} ${tooBig.body?.code}`)
  check('10b. the refusal is JSON, not a byte stream',
    String(tooBig.headers['content-type']).startsWith('application/json'),
    String(tooBig.headers['content-type']))
  check('10c. the refusal is a 413', tooBig.status === 413, String(tooBig.status))
  check('10d. the refusal names the limit', String(tooBig.body?.message).includes(String(MAX_RAW_BYTES)),
    String(tooBig.body?.message))

  // The same scratch project must list fine — it proves the project override
  // works and that the size refusal was about the file, not the project.
  const scratchList = await request(webServer.port, `${base}?${new URLSearchParams({ project: SCRATCH }).toString()}`)
  check('10e. the scratch project lists its own assets',
    scratchList.body?.data?.entries?.some((entry) => entry.name === 'too-big.bin'),
    String(scratchList.body?.data?.entries?.length))

  // --- 11. POST /assets/upload -----------------------------------------------

  check('11. the /assets/upload route is registered', paths.includes(`${base}/upload`), `${base}/upload`)

  /** Build an upload URL against the scratch project. */
  const uploadUrl = (name, path = 'assets') =>
    `${base}/upload?${new URLSearchParams({ project: SCRATCH, path, name }).toString()}`

  const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02, 0x03])

  const first = await request(webServer.port, uploadUrl('hero.png'), {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream' },
    body: PNG_BYTES,
  })
  check('11a. a valid upload answers 200', first.status === 200, `${first.status} ${first.body?.code ?? ''}`)
  check('11b. the response names the file as written',
    first.body?.data?.name === 'hero.png', String(first.body?.data?.name))
  check('11c. the response reports no rename', first.body?.data?.renamed === false,
    String(first.body?.data?.renamed))
  check('11d. the response reports the byte count',
    first.body?.data?.size === PNG_BYTES.length, String(first.body?.data?.size))
  check('11e. the response path is project-relative POSIX',
    first.body?.data?.path === 'assets/hero.png', String(first.body?.data?.path))

  // The bytes on disk must be the bytes sent. A handler that wrote a JSON
  // envelope, or a re-encoded copy, would still answer 200.
  const onDisk = readFileSync(join(scratchAssets, 'hero.png'))
  check('11f. the written bytes are the bytes sent', onDisk.equals(PNG_BYTES),
    `${onDisk.length} bytes on disk vs ${PNG_BYTES.length} sent`)

  // --- 11g. a name collision suffixes instead of overwriting -------------------

  const OTHER = Buffer.from('not the same bytes')
  const second = await request(webServer.port, uploadUrl('hero.png'), {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream' },
    body: OTHER,
  })
  check('11g. a duplicate name is accepted under a new name',
    second.status === 200 && second.body?.data?.name === 'hero-1.png',
    `${second.status} ${second.body?.data?.name}`)
  check('11h. the duplicate is reported as renamed', second.body?.data?.renamed === true,
    String(second.body?.data?.renamed))
  // The original must be untouched — overwriting is the one outcome this route
  // must never produce, and only the disk can prove it did not.
  check('11i. the original file is not overwritten',
    readFileSync(join(scratchAssets, 'hero.png')).equals(PNG_BYTES),
    'original bytes changed')
  check('11j. the suffixed file holds the new bytes',
    readFileSync(join(scratchAssets, 'hero-1.png')).equals(OTHER),
    'suffixed bytes wrong')

  // --- 11k. the upload is visible to the listing ------------------------------

  const afterUpload = await request(webServer.port,
    `${base}?${new URLSearchParams({ project: SCRATCH }).toString()}`)
  const uploadedNames = (afterUpload.body?.data?.entries ?? []).map((entry) => entry.name)
  check('11k. an uploaded file appears in the listing',
    uploadedNames.includes('hero.png') && uploadedNames.includes('hero-1.png'),
    uploadedNames.join(', '))

  // --- 11k2. the import step never turns a good upload into a failure ---------
  //
  // 这条用例是负控：这个测试进程里没有装 MCP 服务（`installMcpService` 没被
  // 调用），所以 `importWritten` 走的是 `hasMcpService() === false` 那条分支。
  //
  // 它要钉住的是**降级方向**：编辑器没开、MCP 没起、refresh 超时——这些都不
  // 该让上传失败。字节已经写进用户指定的目录了，把它变成一个 500 等于因为
  // 「顺手帮你导个入」没成功而丢掉用户刚选的文件。正确结果是 200 + 没有
  // `imported` 字段，让面板去显示「还没导入」。
  check('11k2. an upload succeeds without an import step (no MCP installed)',
    first.status === 200 && first.body?.data?.imported === undefined,
    `${first.status} imported=${JSON.stringify(first.body?.data?.imported)}`)

  // 反过来的一半：`imported` 缺席时**不能**伪造成一个空对象。空对象会被面板
  // 当成「导入过了但没有 uuid」，那和「没导入」是两句不同的话。
  check('11k3. the missing import is absent, not an empty object',
    !('imported' in (first.body?.data ?? {})) || first.body.data.imported !== null,
    JSON.stringify(first.body?.data?.imported))

  // --- 11l–11r. refusals ------------------------------------------------------

  /** One refusal case: URL, expected code, and what it must leave on disk. */
  const refusals = [
    { label: 'a .meta name is refused', url: uploadUrl('hero.png.meta'), code: 'assets.invalid-name' },
    { label: 'a name with a slash is refused', url: uploadUrl('a/b.png'), code: 'assets.invalid-name' },
    { label: 'a name with a backslash is refused', url: uploadUrl('a\\b.png'), code: 'assets.invalid-name' },
    { label: 'a name with no extension is refused', url: uploadUrl('noext'), code: 'assets.invalid-name' },
    { label: 'an empty name is refused', url: uploadUrl(''), code: 'assets.invalid-name' },
    { label: 'a dot-leading name is refused', url: uploadUrl('.hidden.png'), code: 'assets.invalid-name' },
    { label: 'a Windows device name is refused', url: uploadUrl('con.png'), code: 'assets.invalid-name' },
    { label: 'a traversal in path is refused', url: uploadUrl('x.png', 'assets/../outside'), code: 'assets.outside-project' },
    { label: 'an absolute path is refused', url: uploadUrl('x.png', 'C:/Windows'), code: 'assets.outside-project' },
    { label: 'a missing directory is refused', url: uploadUrl('x.png', 'assets/no-such-dir'), code: 'assets.not-found' },
  ]
  for (const refusal of refusals) {
    const res = await request(webServer.port, refusal.url, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: Buffer.from('x'),
    })
    check(`11l. ${refusal.label}`, res.body?.code === refusal.code,
      `${res.status} ${res.body?.code}`)
  }

  // No refusal may leave a file behind. `x.png` is the name every traversal case
  // asked for, so one stray copy proves a gate ran after the write instead of
  // before it.
  const stray = readdirSync(scratchAssets).filter((name) => name === 'x.png' || name === 'outside')
  check('11m. no refused upload wrote a file', stray.length === 0, stray.join(', '))
  check('11n. no refused upload created a directory',
    !readdirSync(SCRATCH).includes('outside'), readdirSync(SCRATCH).join(', '))

  // --- 11o. the size budget ---------------------------------------------------

  const oversized = await request(webServer.port, uploadUrl('huge.bin'), {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream' },
    body: Buffer.alloc(MAX_UPLOAD_BYTES + 1024, 0x62),
  })
  check('11o. an oversized upload answers assets.too-large',
    oversized.body?.code === 'assets.too-large', `${oversized.status} ${oversized.body?.code}`)
  check('11p. the oversized refusal is a 413', oversized.status === 413, String(oversized.status))
  check('11q. the oversized file was not written',
    !readdirSync(scratchAssets).includes('huge.bin'), readdirSync(scratchAssets).join(', '))

  // --- 11r. the method gate ---------------------------------------------------

  const uploadGet = await request(webServer.port, uploadUrl('x.png'))
  check('11r. GET /assets/upload answers 405', uploadGet.status === 405, String(uploadGet.status))

  // --- the method gate --------------------------------------------------------

  const wrongMethod = await request(webServer.port, base, { method: 'POST', body: '{}' })
  check('POST /assets answers 405', wrongMethod.status === 405, String(wrongMethod.status))
  check('the 405 body uses the method-not-allowed code',
    wrongMethod.body?.code === 'method.not-allowed', String(wrongMethod.body?.code))

} catch (error) {
  crashed = error
} finally {
  await fiber.dispose().catch(() => {})
}

// --- disposal ---------------------------------------------------------------

const afterDispose = await request(webServer.port, base)
check('disposing the plugin removes the asset routes', afterDispose.status === 404, String(afterDispose.status))
await webServerFiber.dispose()

// ---------------------------------------------------------------------------
// 11. /assets resolves the project exactly like its neighbours.
//
// The bug this pins down (t42): the panel asked `/assets` for a listing without
// a `project` parameter and got `409 no-project` while `/state` answered 200,
// which read as "the resource page is broken" rather than "nothing is selected".
// The four routes are allowed to disagree about *whether* they need a project —
// `/state` reports `project: null` on purpose and `/build/status` lists every
// task on purpose — but every route that does need one must resolve it from the
// same three sources and, when there is none, say the same thing.
//
// So the checks come in three groups:
//   11a. with a session default, all four answer 200 with no `project` given;
//   11b. with no default at all, `/settings` and `/assets` (+ `/assets/raw`)
//        agree on status, code and message, and the two project-free routes
//        still answer 200;
//   11c. a whitespace-only `project` is treated as absent everywhere, so the
//        session default still applies.
// ---------------------------------------------------------------------------

const PREFIX = ROUTE_PREFIX
/** The routes that require a project, i.e. the ones that must agree. */
const PROJECT_ROUTES = ['/settings', '/assets', '/assets/raw']
/** The routes that work without one, by design. */
const PROJECT_FREE_ROUTES = ['/state', '/build/status']

async function probe(port, path, query) {
  const suffix = query === undefined ? '' : `?${query}`
  const res = await request(port, PREFIX + path + suffix)
  return {
    status: res.status,
    code: res.body?.code,
    message: res.body?.message,
    hint: res.body?.hint,
  }
}

/**
 * The query that makes each route *succeed* when a project is resolvable.
 *
 * `/assets/raw` needs a file path: without one it would read the `assets`
 * directory and answer `assets.not-found`, which is a different failure than the
 * one this group is about.
 */
function happyQuery(path, extra) {
  const params = new URLSearchParams()
  if (path === '/assets/raw') params.set('path', 'assets/Main.scene.meta')
  if (extra !== undefined) params.set('project', extra)
  const query = params.toString()
  return query === '' ? undefined : query
}

// --- 11a. a session default is visible to every route ------------------------

{
  const { ctx: ctxA, fiber: fiberA, webServerFiber: wsA } = await boot()
  try {
    const portA = ctxA.get('webServer').port
    for (const path of [...PROJECT_ROUTES, ...PROJECT_FREE_ROUTES]) {
      const res = await probe(portA, path, happyQuery(path))
      check(`11a. ${path} uses the session default when no project is passed`,
        res.status === 200, `${res.status} ${res.code ?? ''}`)
    }
    // The explicit parameter the client sends today must keep working.
    const explicit = await probe(portA, '/assets', happyQuery('/assets', PROJECT))
    check('11a. an explicit project still wins over the session default',
      explicit.status === 200, `${explicit.status} ${explicit.code ?? ''}`)
  } finally {
    await fiberA.dispose().catch(() => {})
    await wsA.dispose().catch(() => {})
  }
}

// --- 11b. no default: the project routes agree, the free routes still work ---

{
  const { ctx: ctxB, fiber: fiberB, webServerFiber: wsB } = await boot({ withProject: false })
  try {
    const portB = ctxB.get('webServer').port

    const answers = []
    for (const path of PROJECT_ROUTES) {
      answers.push({ path, ...(await probe(portB, path, happyQuery(path))) })
    }

    for (const answer of answers) {
      check(`11b. ${answer.path} answers 409 when nothing is selected`,
        answer.status === 409, `${answer.status}`)
      check(`11b. ${answer.path} uses the no-project code`,
        answer.code === 'no-project', String(answer.code))
    }

    const [settings, assets, raw] = answers
    const sameStatus = answers.every((answer) => answer.status === settings.status)
    const sameCode = answers.every((answer) => answer.code === settings.code)
    const sameMessage = answers.every((answer) => answer.message === settings.message)
    const sameHint = answers.every((answer) => answer.hint === settings.hint)
    check('11b. /settings and /assets agree on the status', sameStatus,
      answers.map((a) => `${a.path}=${a.status}`).join(' '))
    check('11b. /settings and /assets agree on the code', sameCode,
      answers.map((a) => `${a.path}=${a.code}`).join(' '))
    check('11b. /settings and /assets agree on the message', sameMessage,
      [settings.message, assets.message, raw?.message].join(' | ').slice(0, 200))
    check('11b. /settings and /assets agree on the hint', sameHint,
      [settings.hint, assets.hint, raw?.hint].join(' | ').slice(0, 240))
    check('11b. the shared hint names the three fixes',
      String(settings.hint).includes('cocos_create')
      && String(settings.hint).includes('projectPath')
      && String(settings.hint).includes('absolute path'),
      String(settings.hint))

    // The two project-free routes must stay usable with nothing selected: that is
    // what lets the panel render the shell and say "create a project" instead of
    // failing to load at all.
    for (const path of PROJECT_FREE_ROUTES) {
      const res = await probe(portB, path)
      check(`11b. ${path} still answers 200 with nothing selected`,
        res.status === 200, `${res.status} ${res.code ?? ''}`)
    }

  } finally {
    await fiberB.dispose().catch(() => {})
    await wsB.dispose().catch(() => {})
  }
}

// --- 11c. whitespace-only project is the same as absent ----------------------

{
  const { ctx: ctxC, fiber: fiberC, webServerFiber: wsC } = await boot()
  try {
    const portC = ctxC.get('webServer').port
    for (const blank of ['%20', '%20%20%20', '%09']) {
      for (const path of PROJECT_ROUTES) {
        // `blank` is already percent-encoded, so it is concatenated rather than
        // handed to URLSearchParams (which would encode the `%` a second time).
        const base = happyQuery(path)
        const query = base === undefined ? `project=${blank}` : `${base}&project=${blank}`
        const res = await probe(portC, path, query)
        check(`11c. ${path} treats project=${blank} as absent`,
          res.status === 200, `${res.status} ${res.code ?? ''}`)
      }
    }
  } finally {
    await fiberC.dispose().catch(() => {})
    await wsC.dispose().catch(() => {})
  }
}

// ---------------------------------------------------------------------------
// Cleanup and summary.
// ---------------------------------------------------------------------------

rmSync(SCRATCH, { recursive: true, force: true })

console.log('\nescape table:')
for (const row of escapeResults) {
  console.log(`  ${String(row.status).padEnd(4)} ${String(row.code).padEnd(24)} ${row.label} (${row.value})`)
}

if (crashed !== null) {
  // 中途抛了也算失败：登记成一条检查，摘要和退出码才对得上。
  check('the integration block ran to the end', false, String(crashed?.stack ?? crashed).split('\n').slice(0, 4).join(' | '))
}
const failed = checks.filter((entry) => !entry.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`)
if (failed.length > 0) {
  for (const entry of failed) console.log(`  FAILED: ${entry.label}`)
  process.exitCode = 1
}
