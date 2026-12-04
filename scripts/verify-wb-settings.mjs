/**
 * Workbench settings-page verification (stage W4).
 *
 * What this proves, and why each check exists:
 *
 * - **The read path reports the file's real values.** A panel that shows 960x640
 *   because that is the hard-coded default would look correct on exactly one
 *   project and lie on every other.
 * - **A save round-trips through the disk, not through memory.** The check
 *   re-reads `settings/v2/packages/project.json` with `readFileSync` rather than
 *   asking the route again, because a route that echoes its own input would pass
 *   a naive assertion.
 * - **Sibling fields survive the write.** `__version__` and
 *   `script.preserveSymlinks` are asserted byte-for-byte after the save: the
 *   whole reason `settings.ts` merges instead of replacing is that a lost
 *   `__version__` makes the project unopenable in Cocos Creator.
 * - **Every invalid value is refused without touching the file.** Four separate
 *   rejections (below range, above range, fractional, non-numeric) plus a
 *   before/after byte comparison, so "nothing was written" is measured rather
 *   than inferred from the status code.
 * - **Session state does not touch the file.** Saving only `platform` must
 *   report `backupPath: null` *and* leave the bytes identical — the two
 *   assertions catch different bugs (a stray write, and a write that happened to
 *   produce identical output).
 * - **The file is written the way the engine writes it.** The saved document is
 *   asserted to be four-space indented with one trailing newline, because that
 *   is the width Cocos Creator's own `safeOutputJSON` uses. Matching it keeps a
 *   panel save to a one-line diff instead of a whole-file rewrite the next time
 *   the real editor touches the file, and the assertion keeps that from being an
 *   unobserved accident.
 * - **The backup is usable.** The last check copies the backup over the file and
 *   re-reads it, which is the recovery procedure the error hint tells the user to
 *   follow; if it did not work, the hint would be a lie.
 *
 * Runs against a **copy** of the real project. The original is never opened for
 * writing: a verification script that can corrupt the developer's project is a
 * verification script nobody runs twice.
 *
 * Run with the DSH-bundled Node (the one whose ABI the Cocos native modules are
 * built for):
 *
 *     "$DSH_RT/node/bin/node.exe" scripts/verify-wb-settings.mjs
 *
 * @module dsh-cocos-workbench/scripts/verify-wb-settings
 */

import { createServer } from 'node:http'
import {
  copyFileSync,
  cpSync,
  existsSync,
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
import { ROUTE_PREFIX, getSessionState, setSessionState } from '../lib/workbench/routes.js'
import {
  MAX_SIDE,
  MIN_SIDE,
  mergeResolution,
  settingsFileOf,
  validateResolution,
} from '../lib/workbench/settings.js'
import { WB_CODES } from '../lib/workbench/types.js'

const here = dirname(fileURLToPath(import.meta.url))
const pluginRoot = resolve(here, '..')
const workspace = resolve(pluginRoot, '..')

/** The real project, opened read-only: only ever used as a `cpSync` source. */
const SOURCE_PROJECT = join(workspace, 'projects', 'MyCocos4Game')
/** The throwaway copy every write goes to. */
const PROJECT = join(workspace, 'test-projects', 'WbSettings')
/** 第二个夹具：只有 settings 目录、没有 project.json 的"空项目"。 */
const emptyProject = join(workspace, 'test-projects', 'WbSettingsEmpty')
// 路径统一由 shared/install.mjs 从生产代码的安装根目录解析推导，不再写死 ../cocos-cli-main。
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
 * Real HTTP for the same reason `verify-workbench.mjs` uses it: the loopback
 * gate reads `req.socket.remoteAddress` and `req.headers.host`, and a hand-built
 * request object would assert my assumptions instead of the host's behaviour.
 *
 * The route table lives in a module-level map keyed by the bound port, not in a
 * `#private` field: Cordis hands `ctx.get('webServer')` back through a Proxy, so
 * `this` inside a method is not the instance the constructor registered.
 */
const routeTables = new Map()
/**
 * How many times each path was registered on each port.
 *
 * Kept because "GET and POST share one registration" is the fix for a bug that
 * was invisible at the HTTP level until a client tried POST: DSH's real
 * `WebServer.register` throws on a second registration of the same `(kind,
 * path)`, and the throw was swallowed by the plugin's soft-inject boundary, so
 * the route simply went missing. Counting registrations is the only assertion
 * that fails on the broken shape *before* a request is made.
 */
const registerCounts = new Map()

class FakeWebServer extends Service {
  constructor(ctx) {
    super(ctx, 'webServer')
    this.boundPort = 0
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
  }

  async [Service.init]() {
    await new Promise((done) => this.httpServer.listen(0, '127.0.0.1', done))
    this.boundPort = this.httpServer.address().port
    routeTables.set(this.boundPort, new Map())
    registerCounts.set(this.boundPort, new Map())
    // Cordis 4.1 has no `[Service.dispose]` hook that runs; teardown is an
    // `ctx.effect` disposer so the listening socket does not outlive the fiber.
    this.ctx.effect(() => () => this.close(), 'fake-web-server.close')
  }

  close() {
    return new Promise((done) => {
      this.httpServer.close(done)
      this.httpServer.closeAllConnections()
      routeTables.delete(this.boundPort)
      registerCounts.delete(this.boundPort)
    })
  }

  get port() {
    return this.boundPort
  }

  register(route) {
    const routes = routeTables.get(this.boundPort)
    if (routes === undefined) throw new Error('the fake web server has not started yet')
    const counts = registerCounts.get(this.boundPort)
    counts.set(route.path, (counts.get(route.path) ?? 0) + 1)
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

  /** How many times `path` was registered; 0 when it never was. */
  registrationsOf(path) {
    const counts = registerCounts.get(this.boundPort)
    return counts?.get(path) ?? 0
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

/** One HTTP request with full control over method, headers and body. */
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

/** Boot a context with the two tool services the plugin injects. */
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

/** The raw bytes of the settings file, for "did the disk change" assertions. */
function settingsBytes() {
  return readFileSync(settingsFileOf(PROJECT), 'utf8')
}

/** The parsed settings file, read straight from disk. */
function settingsOnDisk() {
  return JSON.parse(settingsBytes())
}

/** A POST helper that stringifies the body the way the client will. */
function post(port, payload) {
  return request(port, `${ROUTE_PREFIX}/settings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  })
}

// ---------------------------------------------------------------------------
// Fixture: a fresh copy of the real project.
// ---------------------------------------------------------------------------

if (!existsSync(SOURCE_PROJECT)) {
  console.error(`Cannot run: the source project ${SOURCE_PROJECT} does not exist.`)
  process.exit(2)
}
rmSync(PROJECT, { recursive: true, force: true })
mkdirSync(dirname(PROJECT), { recursive: true })
cpSync(SOURCE_PROJECT, PROJECT, { recursive: true })

const originalText = settingsBytes()
const original = JSON.parse(originalText)
const originalResolution = original.general?.designResolution ?? {}
// Captured from the copy at run time, never hard-coded: the indent width of the
// written file is allowed to change (it matches the engine's own 4 spaces), and
// a literal byte count here would turn such a change into a fake failure.
const preWriteBytes = originalText.length
console.log(`\nfixture: ${PROJECT}`)
console.log(`original resolution: ${originalResolution.width}x${originalResolution.height}`)
console.log(`original project.json:\n${originalText}\n`)

const { ctx, fiber, webServerFiber } = await boot()
const webServer = ctx.get('webServer')
const port = webServer.port

// 主流程在任何一步抛了，插件都要在 finally 里释放：否则 daemon、预览服务和构建任务会留到进程退出。
let crashed = null
try {

  check('the /settings route is registered', webServer.paths().includes(`${ROUTE_PREFIX}/settings`),
    webServer.paths().join(', '))

  // The route is registered exactly once even though it serves two methods: the
  // real `webServer` throws on a duplicate `(kind, path)`, so a second
  // registration would remove the route entirely rather than adding a method.
  check('/settings is registered exactly once', webServer.registrationsOf(`${ROUTE_PREFIX}/settings`) === 1,
    `${webServer.registrationsOf(`${ROUTE_PREFIX}/settings`)} registrations`)

  // The two gates `defineRoute` would have applied still run: a wrong method is
  // answered 405 with the allowed method named, and a foreign Host is refused.
  const putAttempt = await request(port, `${ROUTE_PREFIX}/settings`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ debug: true }),
  })
  check('PUT /settings answers 405', putAttempt.status === 405, String(putAttempt.status))
  check('the 405 names both methods the route serves',
    String(putAttempt.body?.hint).includes('GET') && String(putAttempt.body?.hint).includes('POST'),
    String(putAttempt.body?.hint))

  const foreignHost = await request(port, `${ROUTE_PREFIX}/settings`, {
    headers: { host: 'evil.example' },
  })
  check('a foreign Host header answers 403', foreignHost.status === 403, String(foreignHost.status))
  check('the 403 uses the loopback code', foreignHost.body?.code === WB_CODES.notLoopback,
    String(foreignHost.body?.code))

  // ---------------------------------------------------------------------------
  // 1. GET /settings reports the file's real values.
  // ---------------------------------------------------------------------------

  const first = await request(port, `${ROUTE_PREFIX}/settings`)
  console.log(`GET ${ROUTE_PREFIX}/settings -> ${first.status}\n${JSON.stringify(first.body, null, 2)}\n`)

  check('GET /settings answers 200', first.status === 200, String(first.status))
  check('GET /settings uses the ok envelope', first.body?.ok === true, JSON.stringify(first.body)?.slice(0, 120))

  const firstData = first.body?.data ?? {}
  check('data.project is the selected project', firstData.project === PROJECT, String(firstData.project))
  check('data.file is the settings file',
    typeof firstData.file === 'string' && firstData.file.endsWith(join('settings', 'v2', 'packages', 'project.json')),
    String(firstData.file))
  check('data.designResolution is the value on disk',
    firstData.designResolution?.width === originalResolution.width
    && firstData.designResolution?.height === originalResolution.height,
    JSON.stringify(firstData.designResolution))
  check('data.platform is the session platform', firstData.platform === 'web-mobile', String(firstData.platform))
  check('data.debug is the session flag', firstData.debug === false, String(firstData.debug))
  check('data.platforms is the ten-platform list',
    Array.isArray(firstData.platforms) && firstData.platforms.length === 10,
    `${firstData.platforms?.length} platforms`)
  check('data.version is the file __version__', firstData.version === original.__version__, String(firstData.version))
  check('data.readOnly.node carries a version and an abi',
    typeof firstData.readOnly?.node?.version === 'string' && typeof firstData.readOnly?.node?.abi === 'number',
    JSON.stringify(firstData.readOnly?.node))
  check('data.readOnly.engine mirrors the probe',
    firstData.readOnly?.engine?.path === ENGINE_ROOT, String(firstData.readOnly?.engine?.path))
  check('data.readOnly.cli mirrors the probe',
    firstData.readOnly?.cli?.path === CLI_ROOT, String(firstData.readOnly?.cli?.path))
  check('data.readOnly.lastBuild is null before any build',
    firstData.readOnly?.lastBuild === null, String(firstData.readOnly?.lastBuild))

  // ---------------------------------------------------------------------------
  // 2. POST 1280x720 succeeds and leaves a readable backup.
  // ---------------------------------------------------------------------------

  const save = await post(port, { designResolution: { width: 1280, height: 720 } })
  console.log(`POST /settings 1280x720 -> ${save.status}\n${JSON.stringify(save.body, null, 2)}\n`)

  check('POST 1280x720 answers 200', save.status === 200, String(save.status))
  check('POST 1280x720 uses the ok envelope', save.body?.ok === true, JSON.stringify(save.body)?.slice(0, 160))
  check('the response reports the saved resolution',
    save.body?.data?.saved?.designResolution?.width === 1280
    && save.body?.data?.saved?.designResolution?.height === 720,
    JSON.stringify(save.body?.data?.saved))

  const backupPath = save.body?.data?.backupPath
  check('the response names a backup path', typeof backupPath === 'string' && backupPath.length > 0, String(backupPath))
  check('the backup file really exists', typeof backupPath === 'string' && existsSync(backupPath), String(backupPath))
  check('the backup name is <file>.bak-<stamp>',
    typeof backupPath === 'string' && /\.bak-\d{8}-\d{6}(-\d+)?$/.test(backupPath),
    String(backupPath))
  check('the backup holds the pre-write bytes',
    typeof backupPath === 'string' && existsSync(backupPath) && readFileSync(backupPath, 'utf8') === originalText,
    'backup equals the original text')

  // ---------------------------------------------------------------------------
  // 3. GET /settings now reports the new value.
  // ---------------------------------------------------------------------------

  const reread = await request(port, `${ROUTE_PREFIX}/settings`)
  check('GET after the save reports 1280x720',
    reread.body?.data?.designResolution?.width === 1280
    && reread.body?.data?.designResolution?.height === 720,
    JSON.stringify(reread.body?.data?.designResolution))

  // ---------------------------------------------------------------------------
  // 4. The disk really changed, and only the resolution changed.
  // ---------------------------------------------------------------------------

  const afterWrite = settingsOnDisk()
  console.log(`project.json after the write:\n${settingsBytes()}\n`)

  check('the file on disk holds 1280x720',
    afterWrite.general?.designResolution?.width === 1280
    && afterWrite.general?.designResolution?.height === 720,
    JSON.stringify(afterWrite.general?.designResolution))
  check('__version__ is untouched', afterWrite.__version__ === original.__version__,
    `${afterWrite.__version__} vs ${original.__version__}`)
  check('script.preserveSymlinks is untouched',
    afterWrite.script?.preserveSymlinks === original.script?.preserveSymlinks,
    `${afterWrite.script?.preserveSymlinks} vs ${original.script?.preserveSymlinks}`)
  check('the whole script block is untouched',
    JSON.stringify(afterWrite.script) === JSON.stringify(original.script),
    JSON.stringify(afterWrite.script))
  check('the file keeps every top-level key',
    Object.keys(afterWrite).sort().join(',') === Object.keys(original).sort().join(','),
    Object.keys(afterWrite).join(','))
  check('the file keeps every general key',
    Object.keys(afterWrite.general ?? {}).sort().join(',') === Object.keys(original.general ?? {}).sort().join(','),
    Object.keys(afterWrite.general ?? {}).join(','))
  check('the file is written with a four-space indent',
    /^\{\n {4}"/.test(settingsBytes()), JSON.stringify(settingsBytes().slice(0, 24)))
  const leadingSpaces = settingsBytes().split('\n').map((line) => line.length - line.trimStart().length)
  check('the second line is indented by exactly four spaces',
    leadingSpaces[1] === 4, `line 2 has ${leadingSpaces[1]} leading spaces`)
  check('every indented line uses a multiple of four spaces',
    leadingSpaces.every((count) => count % 4 === 0),
    leadingSpaces.join(','))
  check('the nested resolution is indented by twelve spaces',
    settingsBytes().includes('\n            "width": 1280'),
    settingsBytes().split('\n').find((line) => line.includes('"width"')) ?? '(no width line)')
  check('the file ends with exactly one newline',
    settingsBytes().endsWith('}\n') && !settingsBytes().endsWith('}\n\n'),
    JSON.stringify(settingsBytes().slice(-4)))

  // ---------------------------------------------------------------------------
  // 5-7. Three illegal widths, each refused without touching the disk.
  // ---------------------------------------------------------------------------

  const afterWriteText = settingsBytes()

  const tooSmall = await post(port, { designResolution: { width: 100, height: 720 } })
  console.log(`POST width=100 -> ${tooSmall.status}\n${JSON.stringify(tooSmall.body)}\n`)
  check('width=100 answers 400', tooSmall.status === 400, String(tooSmall.status))
  check('width=100 uses the settings.invalid code',
    tooSmall.body?.code === WB_CODES.settingsInvalid, String(tooSmall.body?.code))
  check('width=100 names the value and the range',
    String(tooSmall.body?.message).includes('100') && String(tooSmall.body?.message).includes(String(MIN_SIDE)),
    String(tooSmall.body?.message))
  check('width=100 left the file untouched', settingsBytes() === afterWriteText, 'bytes identical')

  const fractional = await post(port, { designResolution: { width: 1280.5, height: 720 } })
  console.log(`POST width=1280.5 -> ${fractional.status}\n${JSON.stringify(fractional.body)}\n`)
  check('width=1280.5 uses the settings.invalid code',
    fractional.body?.code === WB_CODES.settingsInvalid, String(fractional.body?.code))
  check('width=1280.5 says the value must be an integer',
    String(fractional.body?.message).includes('integer'), String(fractional.body?.message))
  check('width=1280.5 left the file untouched', settingsBytes() === afterWriteText, 'bytes identical')

  const tooBig = await post(port, { designResolution: { width: 8000, height: 720 } })
  console.log(`POST width=8000 -> ${tooBig.status}\n${JSON.stringify(tooBig.body)}\n`)
  check('width=8000 uses the settings.invalid code',
    tooBig.body?.code === WB_CODES.settingsInvalid, String(tooBig.body?.code))
  check('width=8000 names the value and the range',
    String(tooBig.body?.message).includes('8000') && String(tooBig.body?.message).includes(String(MAX_SIDE)),
    String(tooBig.body?.message))
  check('width=8000 left the file untouched', settingsBytes() === afterWriteText, 'bytes identical')

  const notANumber = await post(port, { designResolution: { width: '1280', height: 720 } })
  check('a string width uses the settings.invalid code',
    notANumber.body?.code === WB_CODES.settingsInvalid, String(notANumber.body?.code))
  check('a string width left the file untouched', settingsBytes() === afterWriteText, 'bytes identical')

  // ---------------------------------------------------------------------------
  // 8. Platform-only saves move session state and never touch the file.
  // ---------------------------------------------------------------------------

  const platformOnly = await post(port, { platform: 'android' })
  console.log(`POST platform=android -> ${platformOnly.status}\n${JSON.stringify(platformOnly.body, null, 2)}\n`)

  check('a platform-only save answers 200', platformOnly.status === 200, String(platformOnly.status))
  check('a platform-only save reports backupPath: null',
    platformOnly.body?.data?.backupPath === null, String(platformOnly.body?.data?.backupPath))
  check('a platform-only save echoes the platform',
    platformOnly.body?.data?.saved?.platform === 'android', String(platformOnly.body?.data?.saved?.platform))
  check('a platform-only save changed the session state',
    getSessionState().platform === 'android', JSON.stringify(getSessionState()))
  check('a platform-only save left the file untouched', settingsBytes() === afterWriteText, 'bytes identical')

  const knownPlatform = await post(port, { platform: 'web-mobile' })
  check('a known platform carries no warning',
    knownPlatform.body?.data?.warning === undefined, JSON.stringify(knownPlatform.body?.data))

  const unknownPlatform = await post(port, { platform: 'not-a-cocos-platform' })
  check('an unknown platform is accepted but flagged',
    unknownPlatform.body?.ok === true
    && unknownPlatform.body?.data?.warning === 'platform not in KNOWN_PLATFORMS',
    JSON.stringify(unknownPlatform.body?.data))
  check('an unknown platform still reaches the session state',
    getSessionState().platform === 'not-a-cocos-platform', JSON.stringify(getSessionState()))
  setSessionState({ platform: 'web-mobile' })

  const debugOnly = await post(port, { debug: true })
  check('a debug-only save moves the flag',
    debugOnly.body?.data?.saved?.debug === true && getSessionState().debug === true,
    JSON.stringify(debugOnly.body?.data?.saved))
  check('a debug-only save reports backupPath: null',
    debugOnly.body?.data?.backupPath === null, String(debugOnly.body?.data?.backupPath))
  check('a debug-only save left the file untouched', settingsBytes() === afterWriteText, 'bytes identical')
  setSessionState({ debug: false })

  const emptyBody = await post(port, {})
  check('an empty body is refused as body.invalid',
    emptyBody.body?.code === WB_CODES.bodyInvalid, String(emptyBody.body?.code))

  // ---------------------------------------------------------------------------
  // 9. The backup is usable: restoring it returns the original document.
  // ---------------------------------------------------------------------------

  copyFileSync(backupPath, settingsFileOf(PROJECT))
  const restoredText = settingsBytes()
  console.log(`restored from ${backupPath}:\n${restoredText}\n`)

  check('restoring the backup reproduces the original bytes', restoredText === originalText,
    `${restoredText.length} vs ${preWriteBytes} bytes (pre-write length captured before the save)`)
  check('the restored document parses back to the original resolution',
    JSON.parse(restoredText).general?.designResolution?.width === originalResolution.width,
    String(JSON.parse(restoredText).general?.designResolution?.width))

  const afterRestore = await request(port, `${ROUTE_PREFIX}/settings`)
  check('GET after the restore reports the original resolution',
    afterRestore.body?.data?.designResolution?.width === originalResolution.width
    && afterRestore.body?.data?.designResolution?.height === originalResolution.height,
    JSON.stringify(afterRestore.body?.data?.designResolution))

  // ---------------------------------------------------------------------------
  // Guards on the pieces the routes delegate to.
  // ---------------------------------------------------------------------------

  check('MIN_SIDE is 320 and MAX_SIDE is 7680', MIN_SIDE === 320 && MAX_SIDE === 7680, `${MIN_SIDE}-${MAX_SIDE}`)

  const boundary = validateResolution({ width: MIN_SIDE, height: MAX_SIDE })
  check('the range endpoints are accepted',
    boundary.width === MIN_SIDE && boundary.height === MAX_SIDE, JSON.stringify(boundary))

  const merged = mergeResolution(
    { __version__: '1.0.6', general: { designResolution: { width: 1, height: 2 }, other: 'kept' }, script: { a: 1 } },
    { width: 1280, height: 720 },
  )
  check('mergeResolution keeps sibling keys under general',
    merged.general?.other === 'kept', JSON.stringify(merged.general))
  check('mergeResolution keeps sibling top-level keys',
    merged.__version__ === '1.0.6' && merged.script?.a === 1, JSON.stringify(merged.script))

  // A project with no project.json is refused with settings.no-file, and the
  // message names the real path so the user knows what to create.
  rmSync(emptyProject, { recursive: true, force: true })
  mkdirSync(join(emptyProject, 'settings', 'v2', 'packages'), { recursive: true })
  const missing = await request(port, `${ROUTE_PREFIX}/settings?project=${encodeURIComponent(emptyProject)}`)
  check('a project without project.json answers settings.no-file',
    missing.body?.code === 'settings.no-file', String(missing.body?.code))
  check('settings.no-file is a declared WB_CODES member',
    WB_CODES.settingsNoFile === 'settings.no-file', String(WB_CODES.settingsNoFile))
  check('settings.no-file answers 409 like the other nothing-to-edit outcomes',
    missing.status === 409, String(missing.status))
  check('settings.no-file names the real path',
    String(missing.body?.message).includes('project.json'), String(missing.body?.message))
  check('settings.no-file points at cocos_create',
    String(missing.body?.hint).includes('cocos_create'), String(missing.body?.hint))

  // A project.json without __version__ is refused rather than rewritten: that
  // file was written by something other than Cocos Creator.
  writeFileSync(settingsFileOf(emptyProject), JSON.stringify({ general: { designResolution: { width: 1, height: 1 } } }, null, 2))
  const unrecognised = await request(port, `${ROUTE_PREFIX}/settings?project=${encodeURIComponent(emptyProject)}`)
  check('a project.json without __version__ is refused',
    unrecognised.body?.code === WB_CODES.settingsInvalid, String(unrecognised.body?.code))
  check('the refusal names the missing marker',
    String(unrecognised.body?.message).includes('__version__'), String(unrecognised.body?.message))

  const unrecognisedSave = await post(port, {
    project: emptyProject,
    designResolution: { width: 1280, height: 720 },
  })
  check('a save into an unrecognised project.json is refused',
    unrecognisedSave.body?.code === WB_CODES.settingsInvalid, String(unrecognisedSave.body?.code))
  check('the unrecognised file was not rewritten',
    !readFileSync(settingsFileOf(emptyProject), 'utf8').includes('1280'),
    readFileSync(settingsFileOf(emptyProject), 'utf8'))

  // Two saves in the same second must not overwrite each other's backup.
  const twiceFirst = await post(port, { designResolution: { width: 1024, height: 768 } })
  const twiceSecond = await post(port, { designResolution: { width: 1152, height: 864 } })
  const firstBackup = twiceFirst.body?.data?.backupPath
  const secondBackup = twiceSecond.body?.data?.backupPath
  check('two saves produce two distinct backups',
    typeof firstBackup === 'string' && typeof secondBackup === 'string' && firstBackup !== secondBackup,
    `${firstBackup} | ${secondBackup}`)
  check('both backups exist on disk',
    existsSync(firstBackup) && existsSync(secondBackup), 'both present')

  // A duplicate backup name in the same second gets a sequence suffix rather than
  // clobbering the earlier one.
  const backups = readdirSync(join(PROJECT, 'settings', 'v2', 'packages'))
    .filter(name => name.startsWith('project.json.bak-'))
  check('every backup written during this run survived',
    backups.length >= 3, `${backups.length} backups: ${backups.join(', ')}`)

  // 备份不能无限累积：只留最近 5 份。再保存 6 次，目录里应当正好剩 5 个，且本轮最早那份已被清掉。
  for (let index = 0; index < 6; index += 1) {
    const saved = await post(port, { designResolution: { width: 800 + index, height: 600 } })
    if (saved.body?.ok !== true) throw new Error(`save ${index} failed: ${JSON.stringify(saved.body)}`)
  }
  const pruned = readdirSync(join(PROJECT, 'settings', 'v2', 'packages'))
  .filter(name => name.startsWith('project.json.bak-'))
  .sort()
  check('only the five newest backups are kept',
    pruned.length === 5, `${pruned.length} backups: ${pruned.join(', ')}`)
  check('the backup pruned first is the oldest one',
    backups.length >= 3 && pruned.includes([...backups].sort()[0]) === false,
    `before=${backups.length} after=${pruned.length} oldest=${[...backups].sort()[0]}`)

} catch (error) {
  crashed = error
} finally {
  await fiber.dispose().catch(() => {})
  // 正常路径还要靠这个假服务器验证「路由已消失」（期望 404），由下面的 disposal 段在检查之后关；
  // 主流程抛了就没有下文了，只能在这里收掉，否则监听中的服务器会让进程退不出去。
  if (crashed !== null) await webServerFiber.dispose().catch(() => {})
  // 夹具是这次运行建的，正常跑完、断言中途抛了都要删。
  rmSync(PROJECT, { recursive: true, force: true })
  rmSync(emptyProject, { recursive: true, force: true })
}

// ---------------------------------------------------------------------------
// Disposal.
// ---------------------------------------------------------------------------

const afterDispose = await request(port, `${ROUTE_PREFIX}/settings`)
check('disposing the plugin removes the /settings route',
  afterDispose.status === 404, String(afterDispose.status))
await webServerFiber.dispose()

// ---------------------------------------------------------------------------
// Cleanup + summary.
// ---------------------------------------------------------------------------


if (crashed !== null) {
  // 中途抛了也算失败：登记成一条检查，摘要和退出码才对得上。
  check('the run reached its end', false, String(crashed?.stack ?? crashed).split('\n').slice(0, 4).join(' | '))
}
const failed = checks.filter(entry => !entry.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`)
if (failed.length > 0) {
  for (const entry of failed) console.log(`  FAILED: ${entry.label}`)
  process.exitCode = 1
}
