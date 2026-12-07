/**
 * Project-picker verification (stage P1: the shared pure functions).
 *
 * What this proves, and why each check exists:
 *
 * - **A real Cocos project is recognised.** `projects/MyCocos4Game` is the
 *   project the user actually builds; a validator that rejects it is worse than
 *   no validator. Read-only: this script never writes inside it.
 * - **A bare `package.json` is not enough.** The single most likely bug in this
 *   feature is accepting any npm package as a Cocos project. Each rejection is
 *   asserted with the *reason text*, because the reason is what the client
 *   shows as the hint — "invalid" with no noun would leave the user guessing.
 * - **The scan is bounded in all four directions the design names.** Excluded
 *   directory names (`node_modules`, `build`, `engine-src`, …), depth > 3,
 *   `maxItems`, and the wall-clock budget each get their own fixture, so a
 *   scan that "works" by ignoring one bound still goes red.
 * - **The root wins the first slot.** "The session points at a folder, so open
 *   that folder's project" is the behaviour the user asked for; the root is
 *   asserted to be `projects[0]` even when a nested project has a newer
 *   `package.json`.
 * - **The status table covers both new codes.** `project.invalid` must be 400
 *   and `projects.unavailable` must be 409, and every pre-existing wire string
 *   must be unchanged — `WB_CODES` values are the client's vocabulary.
 *
 * Fixtures live in `.qa-artifacts/picker-fixture/` and are removed in `finally`.
 *
 * Run with the DSH-bundled Node (the one whose ABI the Cocos native modules are
 * built for):
 *
 *     node24 scripts/verify-project-picker.mjs
 *
 * @module dsh-cocos-workbench/scripts/verify-project-picker
 */

import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { basename, dirname, join, resolve } from 'node:path'

import { Context, Service } from '@deepseek-ai/cordis'
import { Session, SessionStore } from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { ToolRuntime } from '@deepseek-ai/dsh-tools'

import { Cdp } from './shared/cdp.mjs'
import { launchBrowser, killTree } from './shared/browser.mjs'
import { CLI_ROOT as CLI_ROOT_FROM_INSTALL, ENGINE_ROOT as ENGINE_ROOT_FROM_INSTALL } from './shared/install.mjs'
import * as plugin from '../lib/index.js'
import { environmentDefaults } from '../lib/env/resolver.js'
import { isCocosProjectDir, scanWorkspaceProjects } from '../lib/workbench/project-scan.js'
import { getMcpService, hasMcpService } from '../lib/mcp.js'
import { ROUTE_PREFIX, statusTable } from '../lib/workbench/routes.js'
import { WB_CODES } from '../lib/workbench/types.js'

const here = dirname(fileURLToPath(import.meta.url))
const pluginRoot = resolve(here, '..')
const workspace = resolve(pluginRoot, '..')

/** The real project: read-only input, never written by this script. */
const REAL_PROJECT = join(workspace, 'projects', 'MyCocos4Game')
/** Every fixture this script creates lives under here and is removed at the end. */
const FIXTURE_ROOT = join(pluginRoot, '.qa-artifacts', 'picker-fixture')

const checks = []
function check(label, ok, detail) {
  checks.push({ label, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail === undefined ? '' : ` — ${detail}`}`)
}

function checkEqual(label, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  check(label, ok, ok ? undefined : `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
}

// ---------------------------------------------------------------------------
// Fixture helpers.
// ---------------------------------------------------------------------------

/** A `package.json` body a real Cocos 4 project would carry. */
function cocosPackage(name, creatorVersion = '4.0.0') {
  return { name, type: '3d', version: '4.0.0', creator: { version: creatorVersion, dependencies: {} } }
}

function writeJson(file, value) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(value, null, 2), 'utf8')
}

/** Create a directory that looks like a Cocos project. */
function makeProject(dir, name) {
  writeJson(join(dir, 'package.json'), cocosPackage(name ?? basename(dir)))
  mkdirSync(join(dir, 'assets'), { recursive: true })
  return dir
}

/** Force a distinct mtime so ordering assertions are deterministic. */
function stampMtime(dir, secondsAgo) {
  const when = new Date(Date.now() - secondsAgo * 1000)
  utimesSync(join(dir, 'package.json'), when, when)
}

// ---------------------------------------------------------------------------
// 1. isCocosProjectDir — the shared gate both routes call.
// ---------------------------------------------------------------------------

console.log('--- 1. isCocosProjectDir ---')

{
  const verdict = isCocosProjectDir(REAL_PROJECT)
  check('1.1 real project projects/MyCocos4Game is recognised', verdict.ok === true, JSON.stringify(verdict))
}

const noCreator = join(FIXTURE_ROOT, 'no-creator')
writeJson(join(noCreator, 'package.json'), { name: 'plain-npm-package', version: '1.0.0' })
{
  const verdict = isCocosProjectDir(noCreator)
  check('1.2 a package.json without creator is refused', verdict.ok === false)
  check('1.2b the reason names creator', typeof verdict.reason === 'string' && verdict.reason.includes('creator'),
    verdict.reason)
}

const creatorNotObject = join(FIXTURE_ROOT, 'creator-not-object')
writeJson(join(creatorNotObject, 'package.json'), { name: 'x', creator: '4.0.0' })
{
  const verdict = isCocosProjectDir(creatorNotObject)
  check('1.3 creator that is not an object is refused', verdict.ok === false, verdict.reason)
  check('1.3b the reason names creator', typeof verdict.reason === 'string' && verdict.reason.includes('creator'),
    verdict.reason)
}

const creatorVersionNotString = join(FIXTURE_ROOT, 'creator-version-not-string')
writeJson(join(creatorVersionNotString, 'package.json'), { name: 'x', creator: { version: 4 } })
{
  const verdict = isCocosProjectDir(creatorVersionNotString)
  check('1.4 creator.version that is not a string is refused', verdict.ok === false, verdict.reason)
  check('1.4b the reason names creator.version',
    typeof verdict.reason === 'string' && verdict.reason.includes('creator'), verdict.reason)
}

const noPackage = join(FIXTURE_ROOT, 'no-package')
mkdirSync(noPackage, { recursive: true })
{
  const verdict = isCocosProjectDir(noPackage)
  check('1.5 a directory without package.json is refused', verdict.ok === false)
  check('1.5b the reason names package.json',
    typeof verdict.reason === 'string' && verdict.reason.includes('package.json'), verdict.reason)
}

const badJson = join(FIXTURE_ROOT, 'bad-json')
mkdirSync(badJson, { recursive: true })
writeFileSync(join(badJson, 'package.json'), '{ this is not json', 'utf8')
{
  const verdict = isCocosProjectDir(badJson)
  check('1.6 malformed package.json is refused', verdict.ok === false)
  check('1.6b the reason says invalid',
    typeof verdict.reason === 'string' && verdict.reason.toLowerCase().includes('invalid'), verdict.reason)
}

{
  const verdict = isCocosProjectDir(join(FIXTURE_ROOT, 'does-not-exist'))
  check('1.7 a missing directory is refused without throwing', verdict.ok === false, verdict.reason)
}

// ---------------------------------------------------------------------------
// 2. scanWorkspaceProjects — bounded discovery.
// ---------------------------------------------------------------------------

console.log('--- 2. scanWorkspaceProjects ---')

// Must stay in sync with EXCLUDED_DIRS in src/workbench/project-scan.ts: a name
// missing here is a name nothing proves is skipped. `.dsh-verify` was added late
// (it holds generated fixture projects with a real creator.version, so a scan
// that missed it listed its own test fixtures as user projects).
const EXCLUDED = [
  'node_modules', '.git', 'build', 'library', 'temp', 'dist',
  '.dsh', '.dsh-verify', '.qa-artifacts', 'downloads', 'engine-src', 'cocos-cli-main',
]

const scanRoot = join(FIXTURE_ROOT, 'scan-root')
mkdirSync(scanRoot, { recursive: true })
// Every excluded name gets a real project inside it: an exclusion that is
// merely "skipped because empty" would pass a weaker fixture.
for (const name of EXCLUDED) makeProject(join(scanRoot, name, 'HiddenProject'), `hidden-in-${name}`)
// Depth: level2/proj3 sits at depth 3 (deep=1, level2=2, proj3=3) and is in;
// deep/a/b/depth4-proj sits at depth 4 and must be out.
makeProject(join(scanRoot, 'deep', 'level2', 'Proj3'), 'Proj3')
makeProject(join(scanRoot, 'deep', 'a', 'b', 'depth4-proj'), 'depth4-proj')
// Two siblings whose order is decided by mtime.
makeProject(join(scanRoot, 'ProjOlder'), 'ProjOlder')
makeProject(join(scanRoot, 'ProjNewer'), 'ProjNewer')
stampMtime(join(scanRoot, 'ProjOlder'), 600)
stampMtime(join(scanRoot, 'ProjNewer'), 60)

{
  const result = scanWorkspaceProjects(scanRoot)
  const paths = result.projects.map((entry) => entry.path)
  const normalized = paths.map((entry) => entry.split('\\').join('/'))
  const rootPrefix = scanRoot.split('\\').join('/')

  check('2.1 a plain scan is not truncated', result.truncated === false, String(result.truncated))
  check('2.2 ProjNewer is found', normalized.some((entry) => entry.endsWith('/ProjNewer')))
  check('2.3 ProjOlder is found', normalized.some((entry) => entry.endsWith('/ProjOlder')))
  check('2.4 a depth-3 project is found', normalized.some((entry) => entry.endsWith('/deep/level2/Proj3')))
  check('2.5 a depth-4 project is not found', !normalized.some((entry) => entry.includes('depth4-proj')))

  for (const name of EXCLUDED) {
    // Only segments *below* the scan root count: this script's own fixture
    // lives under `.qa-artifacts/`, so the absolute path always contains that
    // name and a whole-path check would be testing the fixture, not the scan.
    const hit = normalized.some((entry) => entry.slice(rootPrefix.length).split('/').includes(name))
    check(`2.6 ${name} is excluded`, !hit)
  }

  const mt = result.projects.map((entry) => entry.mtimeMs)
  const descending = mt.every((value, index) => index === 0 || mt[index - 1] >= value)
  check('2.7 candidates are ordered by mtime descending', descending, JSON.stringify(mt))

  const newerIndex = normalized.findIndex((entry) => entry.endsWith('/ProjNewer'))
  const olderIndex = normalized.findIndex((entry) => entry.endsWith('/ProjOlder'))
  check('2.8 the newer project comes first', newerIndex !== -1 && olderIndex !== -1 && newerIndex < olderIndex,
    `${newerIndex} < ${olderIndex}`)

  const first = result.projects[0]
  check('2.9 a candidate carries path/name/version/hasAssets/mtimeMs',
    first !== undefined
      && typeof first.path === 'string' && first.path.length > 0
      && typeof first.name === 'string' && first.name.length > 0
      && typeof first.version === 'string' && first.version.length > 0
      && first.hasAssets === true
      && typeof first.mtimeMs === 'number' && Number.isFinite(first.mtimeMs),
    JSON.stringify(first))

  const found = result.projects.find((entry) => entry.path.endsWith('ProjNewer'))
  check('2.10 name comes from package.json', found?.name === 'ProjNewer', found?.name)
  check('2.11 version comes from creator.version', found?.version === '4.0.0', found?.version)
}

// A root that is itself a project wins the first slot even against a newer child.
const selfRoot = join(FIXTURE_ROOT, 'self-root')
makeProject(selfRoot, 'SelfRoot')
makeProject(join(selfRoot, 'ChildNewer'), 'ChildNewer')
stampMtime(selfRoot, 900)
stampMtime(join(selfRoot, 'ChildNewer'), 10)
{
  const result = scanWorkspaceProjects(selfRoot)
  check('2.12 the root itself is listed first',
    result.projects[0]?.path === selfRoot, result.projects[0]?.path)
  check('2.13 the nested project is still listed',
    result.projects.some((entry) => entry.path === join(selfRoot, 'ChildNewer')))
}

// maxItems caps the list and reports truncation.
const manyRoot = join(FIXTURE_ROOT, 'many-root')
mkdirSync(manyRoot, { recursive: true })
for (let index = 1; index <= 5; index += 1) {
  makeProject(join(manyRoot, `Proj${index}`), `Proj${index}`)
}
{
  const result = scanWorkspaceProjects(manyRoot, { maxItems: 2 })
  check('2.14 maxItems caps the candidate list', result.projects.length === 2, String(result.projects.length))
  check('2.15 hitting maxItems reports truncated', result.truncated === true, String(result.truncated))
}

// The wall-clock budget stops the walk and reports what it already found.
{
  const result = scanWorkspaceProjects(scanRoot, { timeoutMs: 0 })
  check('2.16 an expired budget reports truncated', result.truncated === true, String(result.truncated))
}

// An unreadable root is a quiet empty result, never a throw.
{
  let threw = false
  let result
  try {
    result = scanWorkspaceProjects(join(FIXTURE_ROOT, 'no-such-root'))
  } catch {
    threw = true
  }
  check('2.17 a missing root does not throw', threw === false)
  check('2.18 a missing root returns an empty list', Array.isArray(result?.projects) && result.projects.length === 0)
  check('2.19 a missing root explains itself',
    typeof result?.reason === 'string' && result.reason.length > 0, result?.reason)
}

// maxDepth is honoured when the caller overrides it.
{
  const result = scanWorkspaceProjects(scanRoot, { maxDepth: 1 })
  const normalized = result.projects.map((entry) => entry.path.split('\\').join('/'))
  check('2.20 maxDepth=1 stops at direct children',
    normalized.some((entry) => entry.endsWith('/ProjNewer'))
      && !normalized.some((entry) => entry.includes('Proj3')))
}

// Regression: a workspace root that carries a *plain* `package.json` (an npm
// package, no `creator`) must not be mistaken for a project.
//
// This is the exact shape of the real workspace root of this repo, and the bug
// it caught was a crash, not a wrong answer: an earlier version treated
// "the JSON parsed" as "this is a project", dereferenced `creator.version` on
// the root, and threw `TypeError: Cannot read properties of undefined` inside a
// function documented never to throw. A scan that lists the root as a project
// is the milder half of the same mistake, so both halves are asserted.
const plainRoot = join(FIXTURE_ROOT, 'plain-root')
writeJson(join(plainRoot, 'package.json'), { name: 'just-an-npm-package', version: '1.0.0' })
makeProject(join(plainRoot, 'RealInside'), 'RealInside')
{
  let threw = false
  let result
  try {
    result = scanWorkspaceProjects(plainRoot)
  } catch (error) {
    threw = true
    check('2.21 a root with a plain package.json does not throw', false, String(error))
  }
  if (!threw) {
    check('2.21 a root with a plain package.json does not throw', true)
  }
  check('2.22 a root with a plain package.json is not listed as a project',
    result?.projects.every((entry) => entry.path !== plainRoot) === true,
    JSON.stringify(result?.projects.map((entry) => entry.path)))
  check('2.23 a real project below a plain-package root is still found',
    result?.projects.some((entry) => entry.path === join(plainRoot, 'RealInside')) === true)
}

// The same shape one level down: a plain npm package inside the tree is skipped
// while its sibling project is kept.
{
  const nested = join(FIXTURE_ROOT, 'mixed-root')
  writeJson(join(nested, 'plain-pkg', 'package.json'), { name: 'plain-pkg', version: '2.0.0' })
  makeProject(join(nested, 'RealSibling'), 'RealSibling')
  const result = scanWorkspaceProjects(nested)
  check('2.24 a plain npm package inside the tree is not a candidate',
    result.projects.length === 1 && result.projects[0]?.name === 'RealSibling',
    JSON.stringify(result.projects.map((entry) => entry.name)))
}

// The *default* bounds, with no options passed. This is the anchor the fourth
// negative control attacks: `GET /projects` calls `scanWorkspaceProjects(root)`
// with no options, so a scan that stopped capping at 50 would answer the panel
// with every project in a pathological workspace. 2.25 pins the number rather
// than "some cap exists", because a cap of 10 000 is not the documented promise.
const wideRoot = join(FIXTURE_ROOT, 'wide-root')
mkdirSync(wideRoot, { recursive: true })
for (let index = 1; index <= 60; index += 1) {
  makeProject(join(wideRoot, `Wide${String(index).padStart(2, '0')}`), `Wide${index}`)
}
{
  const result = scanWorkspaceProjects(wideRoot)
  check('2.25 the default item cap is 50', result.projects.length === 50, String(result.projects.length))
  check('2.26 hitting the default cap reports truncated', result.truncated === true, String(result.truncated))
  check('2.27 a workspace under the cap is not truncated',
    scanWorkspaceProjects(join(FIXTURE_ROOT, 'many-root')).truncated === false)
}

// ---------------------------------------------------------------------------
// 3. Error codes and their statuses (three-place sync, place 1 and 2).
// ---------------------------------------------------------------------------

console.log('--- 3. error codes ---')

checkEqual('3.1 WB_CODES.projectInvalid is the wire string project.invalid',
  WB_CODES.projectInvalid, 'project.invalid')
checkEqual('3.2 WB_CODES.projectsUnavailable is the wire string projects.unavailable',
  WB_CODES.projectsUnavailable, 'projects.unavailable')

// Pre-existing wire values must not move: the client switches on them.
checkEqual('3.3 no-project is unchanged', WB_CODES.noProject, 'no-project')
checkEqual('3.4 settings.no-file is unchanged', WB_CODES.settingsNoFile, 'settings.no-file')
checkEqual('3.5 body.invalid-json is unchanged', WB_CODES.bodyInvalid, 'body.invalid-json')
checkEqual('3.6 internal is unchanged', WB_CODES.internal, 'internal')

{
  const table = statusTable()
  checkEqual('3.7 project.invalid maps to 400', table[WB_CODES.projectInvalid], 400)
  checkEqual('3.8 projects.unavailable maps to 409', table[WB_CODES.projectsUnavailable], 409)
  const missing = Object.values(WB_CODES).filter((code) => typeof table[code] !== 'number')
  check('3.9 every WB_CODES member has a status', missing.length === 0, JSON.stringify(missing))
}

// ---------------------------------------------------------------------------
// 4. The two host routes, over real HTTP.
//
// These run against a real `Context` with a stand-in `webServer`, the same way
// `verify-workbench.mjs` does, because the gates (`defineRoute`) and the body
// reader only prove anything when a socket is actually involved. The stand-in
// is deliberately *stricter* than a plain object: it throws on a duplicate
// `path`, which is the host's real failure mode.
//
// The `sessions` / `workingDirectory` services are faked structurally, not
// imported: this plugin never depends on those packages (they are soft-read with
// `ctx.get`), so a fake is the only way to exercise both the present and absent
// cases in one process.
// ---------------------------------------------------------------------------

console.log('--- 4. HTTP routes ---')

const pickerRouteTables = new Map()

class FakeWebServer extends Service {
  constructor(ctx) {
    super(ctx, 'webServer')
    this.httpServer = createServer((req, res) => {
      const routes = pickerRouteTables.get(this.boundPort)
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
    pickerRouteTables.set(this.boundPort, new Map())
    this.ctx.effect(() => () => this.close(), 'fake-web-server.close')
  }

  close() {
    return new Promise((done) => {
      this.httpServer.close(done)
      this.httpServer.closeAllConnections()
      pickerRouteTables.delete(this.boundPort)
    })
  }

  get port() {
    return this.boundPort
  }

  register(route) {
    const routes = pickerRouteTables.get(this.boundPort)
    if (routes === undefined) throw new Error('the fake web server has not started yet')
    if (routes.has(route.path)) throw new Error(`duplicate route ${route.path}`)
    routes.set(route.path, route.handler)
    return () => {
      routes.delete(route.path)
    }
  }

  paths() {
    const routes = pickerRouteTables.get(this.boundPort)
    return routes === undefined ? [] : [...routes.keys()].sort()
  }
}

/**
 * The `sessions` service, faked to the contract the real host publishes.
 *
 * The real service is `SessionStore` and its lookup is `get(id): Session |
 * undefined` — verified against the live host's method table *and* against
 * `SessionStore.prototype`, which has `get` and no `scope` at all. An earlier
 * version of this fake offered `scope(sid)` and the route used it; the fake
 * passed and the real host answered `rootSource:'default'` for every session,
 * so the check that matters (4.3c) proved nothing about the host. The fake must
 * mirror the real surface, not a convenient one.
 *
 * The returned session carries `header.cwd` because that is what
 * `workingDirectory.get(session)` projects (`init: header => header.cwd ??
 * null`); a session without a header would silently exercise the fallback.
 */
class FakeSessions extends Service {
  constructor(ctx, options) {
    super(ctx, 'sessions')
    this.knownSid = options.knownSid
    this.sessionRoot = options.sessionRoot
    // Optional: live sessions used by the stale-sid fallback. When absent, the
    // fake mirrors a host store with no other sessions and list() stays off.
    this.live = options.live
  }

  get(id) {
    if (id === this.knownSid) return { id, header: { cwd: this.sessionRoot } }
    if (Array.isArray(this.live)) {
      const found = this.live.find((entry) => entry.id === id)
      if (found) return { id, header: { cwd: found.cwd } }
    }
    return undefined
  }

  list() {
    return Array.isArray(this.live)
      ? this.live.map((entry) => ({ id: entry.id, header: { cwd: entry.cwd } }))
      : []
  }
}

/**
 * The two members of `workingDirectory` the route reads.
 *
 * `get(session)` answers the *session's* directory from its header — no
 * filesystem I/O, exactly as the host's projection does. `defaultDirectory` is
 * deliberately a **different** path: when both were the same value (the t4
 * blind spot) a route that always fell back to the default still produced the
 * right root, and the session branch was never actually exercised.
 */
class FakeWorkingDirectory extends Service {
  constructor(ctx, options) {
    super(ctx, 'workingDirectory')
    this.fallbackRoot = options.defaultDirectory
  }

  get(session) {
    const cwd = session?.header?.cwd
    return typeof cwd === 'string' ? cwd : undefined
  }

  get defaultDirectory() {
    return this.fallbackRoot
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
async function pickerRequest(port, path, options = {}) {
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

/**
 * Boot the plugin with a fake web server and optional fake host services.
 *
 * Teardown has to dispose the *fiber* that loaded each service: `Context` has no
 * `dispose()`, and a listening socket left open keeps the process alive.
 */
async function bootPicker({ sessions, workingDirectory } = {}) {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  const webServerFiber = await ctx.plugin(FakeWebServer)
  // 挂在 webServer 的 fiber 下，随它一起销毁（子 fiber 的 disposer 注册在父 fiber 上）。
  await webServerFiber.ctx.plugin(FakeConnection)
  const serviceFibers = []
  if (sessions !== undefined) serviceFibers.push(await ctx.plugin(FakeSessions, sessions))
  if (workingDirectory !== undefined) serviceFibers.push(await ctx.plugin(FakeWorkingDirectory, workingDirectory))
  const fiber = await ctx.plugin(plugin, {
    enabled: true,
    projectPath: REAL_PROJECT,
    cliPath: CLI_ROOT_FROM_INSTALL,
    enginePath: ENGINE_ROOT_FROM_INSTALL,
  })
  return {
    ctx,
    fiber,
    webServerFiber,
    serviceFibers,
    port: ctx.get('webServer').port,
    async dispose() {
      await fiber.dispose()
      for (const serviceFiber of serviceFibers) await serviceFiber.dispose()
      await webServerFiber.dispose()
    },
  }
}

/** Windows-safe path comparison (case and separator insensitive). */
function samePath(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false
  const norm = (value) => resolve(value).split('\\').join('/').replace(/\/+$/, '').toLowerCase()
  return norm(a) === norm(b)
}

const SESSION_ROOT = join(FIXTURE_ROOT, 'session-root')
const SESSION_PROJECT = join(SESSION_ROOT, 'SessionGame')
const DEFAULT_ROOT = join(FIXTURE_ROOT, 'default-root')
const DEFAULT_PROJECT = join(DEFAULT_ROOT, 'DefaultGame')
makeProject(SESSION_PROJECT, 'SessionGame')
makeProject(DEFAULT_PROJECT, 'DefaultGame')

{
  const picker = await bootPicker({
    sessions: { knownSid: 'known-sid', sessionRoot: SESSION_ROOT },
    workingDirectory: { defaultDirectory: DEFAULT_ROOT },
  })
  try {
    // Read *after* boot: the plugin's `apply()` is what configures these
    // defaults, so reading before it would capture `{}` and make 4.7 vacuous.
    const saved = environmentDefaults()
    const routes = picker.ctx.get('webServer').paths()
    check('4.1 GET /projects is registered at the documented path',
      routes.includes(`${ROUTE_PREFIX}/projects`), JSON.stringify(routes))
    check('4.2 POST /project is registered at the documented path',
      routes.includes(`${ROUTE_PREFIX}/project`), JSON.stringify(routes))

    const listed = await pickerRequest(picker.port, `${ROUTE_PREFIX}/projects?sid=known-sid`)
    const listBody = listed.body ?? {}
    check('4.3a GET /projects answers 200', listed.status === 200, String(listed.status))
    check('4.3b the payload is {ok:true}', listBody.ok === true, listed.text.slice(0, 200))
    const list = listBody.data ?? {}
    checkEqual('4.3c a known sid resolves the session root', list.rootSource, 'session')
    check('4.3d the root is the session working directory', samePath(list.root, SESSION_ROOT),
      String(list.root))
    check('4.3e the session root is scanned', Array.isArray(list.projects)
      && list.projects.some((entry) => samePath(entry.path, SESSION_PROJECT)),
      JSON.stringify((list.projects ?? []).map((entry) => entry.name)))
    check('4.3f each candidate carries the five documented fields',
      Array.isArray(list.projects) && list.projects.length > 0
        && list.projects.every((entry) => typeof entry.path === 'string'
          && typeof entry.name === 'string'
          && typeof entry.version === 'string'
          && typeof entry.hasAssets === 'boolean'
          && typeof entry.mtimeMs === 'number'),
      JSON.stringify((list.projects ?? [])[0] ?? null))
    check('4.3g the scan is not truncated', list.truncated === false, JSON.stringify(list.truncated))

    const stateBefore = await pickerRequest(picker.port, `${ROUTE_PREFIX}/state`)
    check('4.4a the plugin starts on the configured project',
      samePath(stateBefore.body?.data?.project, REAL_PROJECT), String(stateBefore.body?.data?.project))

    // §10.3 asks for *two* truth sources, and `GET /state` only shows one of
    // them. The other is the MCP service's default project — what `cocos_build`
    // / `cocos_preview` fall back to when the model passes no `project`. Read it
    // before and after so "it moved" cannot pass for the wrong reason (a service
    // that was never configured at all would also be `undefined` after).
    const mcpBefore = hasMcpService() ? getMcpService().defaultProjectPath : undefined
    check('4.4b the MCP service starts on the configured project', samePath(mcpBefore, REAL_PROJECT),
      String(mcpBefore))

    const accepted = await pickerRequest(picker.port, `${ROUTE_PREFIX}/project`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: SESSION_PROJECT }),
    })
    check('4.5a POST /project accepts a real Cocos project', accepted.status === 200,
      `${accepted.status} ${accepted.text.slice(0, 200)}`)
    checkEqual('4.5b POST /project answers ok:true', accepted.body?.ok, true)
    check('4.5c the answer carries the refreshed state',
      samePath(accepted.body?.data?.project, SESSION_PROJECT),
      String(accepted.body?.data?.project))
    check('4.5d the answer names the project', accepted.body?.data?.projectName === 'SessionGame',
      String(accepted.body?.data?.projectName))

    // 隔离的负控：不带 `sid` 的这次切换只落到进程级保留键上，**不能**改写 MCP 的
    // 进程默认值。改造前这里断言的是相反的事（"默认值跟着动"），而那条约定正是
    // 「A 工作区打开项目，B 工作区跟着变」的成因。现在反过来断言：它不动。
    const mcpAfter = hasMcpService() ? getMcpService().defaultProjectPath : undefined
    check('4.5e POST /project leaves the process-wide MCP default alone',
      samePath(mcpAfter, mcpBefore), `${String(mcpBefore)} -> ${String(mcpAfter)}`)

    const stateAfter = await pickerRequest(picker.port, `${ROUTE_PREFIX}/state`)
    check('4.6 the switch is visible on the next GET /state',
      samePath(stateAfter.body?.data?.project, SESSION_PROJECT),
      String(stateAfter.body?.data?.project))

    // The whole reason `configureEnvironmentDefaults` must be called with the
    // merged defaults: it *replaces* the object, so passing only `projectPath`
    // silently erases the interpreter, CLI and engine paths the tools need.
    // 4.7a guards against this pair going vacuous — if the boot ever stopped
    // configuring those paths, "nothing was lost" would be true for the wrong
    // reason and the assertion below would stop proving anything.
    check('4.7a the boot really configured more than the project path',
      ['projectPath', 'cliPath', 'enginePath'].every((key) => typeof saved[key] === 'string' && saved[key].length > 0),
      JSON.stringify(saved))
    const after = environmentDefaults()
    const lost = Object.keys(saved).filter((key) => key !== 'projectPath' && after[key] !== saved[key])
    check('4.7 every other environment default survives the switch', lost.length === 0,
      `lost: ${JSON.stringify(lost.map((key) => [key, saved[key], after[key]]))}`)
    // 同上：进程级配置里的 `projectPath` 是**配置文件**的那一份，切换项目不该改它。
    check('4.8 the configured project default is left untouched', samePath(after.projectPath, saved.projectPath),
      `${String(saved.projectPath)} -> ${String(after.projectPath)}`)

    const plainDir = join(FIXTURE_ROOT, 'plain-post-target')
    writeJson(join(plainDir, 'package.json'), { name: 'plain-npm-package', version: '1.0.0' })
    const refused = await pickerRequest(picker.port, `${ROUTE_PREFIX}/project`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: plainDir }),
    })
    check('4.9a POST /project refuses a directory that is not a Cocos project',
      refused.status === 400, `${refused.status} ${refused.text.slice(0, 200)}`)
    checkEqual('4.9b the refusal carries project.invalid', refused.body?.code, WB_CODES.projectInvalid)
    check('4.9c the refusal explains itself',
      typeof refused.body?.hint === 'string' && refused.body.hint.includes('creator'),
      String(refused.body?.hint))

    const missing = await pickerRequest(picker.port, `${ROUTE_PREFIX}/project`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
    check('4.10a POST /project without a path answers 400', missing.status === 400, String(missing.status))
    checkEqual('4.10b a missing path is project.invalid', missing.body?.code, WB_CODES.projectInvalid)

    const ghost = await pickerRequest(picker.port, `${ROUTE_PREFIX}/project`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: join(FIXTURE_ROOT, 'does-not-exist') }),
    })
    check('4.11a POST /project refuses a path that is not there', ghost.status === 400, String(ghost.status))
    checkEqual('4.11b a missing directory is project.invalid', ghost.body?.code, WB_CODES.projectInvalid)

    const wrongMethod = await pickerRequest(picker.port, `${ROUTE_PREFIX}/project`)
    check('4.12a GET /project answers 405', wrongMethod.status === 405, String(wrongMethod.status))
    checkEqual('4.12b the method gate answers method.not-allowed',
      wrongMethod.body?.code, WB_CODES.methodNotAllowed)

    const foreign = await pickerRequest(picker.port, `${ROUTE_PREFIX}/projects?sid=known-sid`, {
      headers: { host: 'evil.example' },
    })
    check('4.13a a foreign Host is refused on /projects', foreign.status === 403, String(foreign.status))
    checkEqual('4.13b the loopback gate answers request.not-loopback',
      foreign.body?.code, WB_CODES.notLoopback)
  } finally {
    await picker.dispose()
  }
}

// ---------------------------------------------------------------------------
// 工作区隔离（用户报的那个 bug 的回归）
// ---------------------------------------------------------------------------
//
// 用户原话：「我在 game 工作区会话下打开了 cocos ai 工具，并打开了项目，我换其他工作区的
// 会话打开 cocos 工作台的 cocos AI 工具，却还是打开显示 game 工作区的项目，并没有看到
// 新建项目页面。」
//
// 成因是三处**进程级单例**：`/state` 不认会话、`McpService.#defaultProjectPath` 全进程
// 一份、`environmentDefaults().projectPath` 全进程一份。这一组逐条钉住修好后的行为，
// 每一条都设计成「改造前必然失败」：
//
// - 5.1 在 A 工作区打开项目后，A 自己看得到（否则 5.2 是空过）。
// - 5.2 B 工作区看不到 A 的项目——**这就是用户报的那一条**。
// - 5.3 B 工作区看到的是「没有项目」，不是 A 的路径。
// - 5.4 反向：在 B 工作区打开项目后，A 仍然看得到自己那个（隔离是双向的）。
// - 5.5 平台选择也按工作区：A 选 android，B 还是 web-mobile。
// - 5.6 不带 sid 的老调用方仍然落到进程级保留键，行为与改造前一致（不能把老壳弄坏）。
{
  const workspaceA = join(FIXTURE_ROOT, 'ws-a')
  const workspaceB = join(FIXTURE_ROOT, 'ws-b')
  const projectA = join(workspaceA, 'GameA')
  const projectB = join(workspaceB, 'GameB')
  makeProject(projectA, 'GameA')
  makeProject(projectB, 'GameB')
  // POST /settings 要写 settings/v2/packages/project.json，缺它就直接 409 settings.no-file，
  // 那样这一组测的就不是「平台按工作区隔离」而是「没有 settings 文件」。
  for (const dir of [projectA, projectB]) {
    writeJson(join(dir, 'settings', 'v2', 'packages', 'project.json'), {
      __version__: '1.0.0',
      general: { designResolution: { width: 960, height: 640, fitWidth: false, fitHeight: true } },
    })
  }

  const picker = await bootPicker({
    sessions: {
      knownSid: 'sid-a',
      sessionRoot: workspaceA,
      live: [
        { id: 'sid-a', cwd: workspaceA },
        { id: 'sid-b', cwd: workspaceB },
      ],
    },
    workingDirectory: { defaultDirectory: DEFAULT_ROOT },
  })
  try {
    const stateOf = async (sid) => {
      const answer = await pickerRequest(picker.port,
        `${ROUTE_PREFIX}/state${sid === undefined ? '' : '?sid=' + encodeURIComponent(sid)}`)
      return answer.body?.data ?? {}
    }
    const openIn = async (sid, projectPath) => pickerRequest(picker.port,
      `${ROUTE_PREFIX}/project${sid === undefined ? '' : '?sid=' + encodeURIComponent(sid)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: projectPath }),
      })

    // A 打开自己的项目。
    const opened = await openIn('sid-a', projectA)
    check('5.0 the workspace A switch is accepted', opened.status === 200,
      `${opened.status} ${opened.text.slice(0, 200)}`)

    const stateA = await stateOf('sid-a')
    check('5.1 workspace A sees the project it opened', samePath(stateA.project, projectA),
      String(stateA.project))

    // ★ 用户报的那一条。
    const stateB = await stateOf('sid-b')
    check('5.2 workspace B does not inherit the project opened in workspace A',
      !samePath(stateB.project, projectA), String(stateB.project))
    // B 自己没选过项目时，回退的是插件配置里的全局默认项目（`config.projectPath`，
    // 也就是 `environmentDefaults().projectPath`）——而不是 A 的选择。这是有意的：
    // 全局默认是用户给插件设的，不属于任何工作区。
    check('5.3 workspace B falls back to the configured default, not to workspace A',
      samePath(stateB.project, REAL_PROJECT), String(stateB.project))

    // 隔离是双向的：B 打开项目之后，A 不该被顶掉。
    await openIn('sid-b', projectB)
    const afterB = await stateOf('sid-b')
    check('5.4a workspace B sees the project it opened', samePath(afterB.project, projectB),
      String(afterB.project))
    const afterAB = await stateOf('sid-a')
    check('5.4b workspace A keeps its own project after B switches', samePath(afterAB.project, projectA),
      String(afterAB.project))

    // 平台是同一个存储里的另一个字段，走同一套判据。
    const settingsAnswer = await pickerRequest(picker.port,
      `${ROUTE_PREFIX}/settings?sid=sid-a`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ project: projectA, platform: 'android' }),
      })
    check('5.5a workspace A stores its platform', settingsAnswer.status === 200,
      `${settingsAnswer.status} ${settingsAnswer.text.slice(0, 200)}`)
    const platformB = (await stateOf('sid-b')).platform
    check('5.5 the platform chosen in workspace A does not leak into workspace B',
      platformB === 'web-mobile', String(platformB))
    const platformA = (await stateOf('sid-a')).platform
    check('5.5b workspace A really did store its platform', platformA === 'android', String(platformA))

    // 不带 sid 的调用方：落到进程级保留键，与改造前一致。
    const legacy = await openIn(undefined, DEFAULT_PROJECT)
    check('5.6a a request without sid is still accepted', legacy.status === 200, String(legacy.status))
    const legacyState = await stateOf(undefined)
    check('5.6b a request without sid lands on the process-wide scope',
      samePath(legacyState.project, DEFAULT_PROJECT), String(legacyState.project))
    const stillA = await stateOf('sid-a')
    check('5.6c the process-wide scope does not disturb workspace A',
      samePath(stillA.project, projectA), String(stillA.project))
    const stillB = await stateOf('sid-b')
    check('5.6d the process-wide scope does not disturb workspace B',
      samePath(stillB.project, projectB), String(stillB.project))
  } finally {
    await picker.dispose()
  }
}

{
  // No `sessions` service at all: the route must fall back, not throw.
  const picker = await bootPicker({
    workingDirectory: { defaultDirectory: DEFAULT_ROOT },
  })
  try {
    const listed = await pickerRequest(picker.port, `${ROUTE_PREFIX}/projects?sid=whatever`)
    const list = listed.body?.data ?? {}
    check('4.14a a host without sessions still answers 200', listed.status === 200, String(listed.status))
    checkEqual('4.14b the fallback root is labelled default', list.rootSource, 'default')
    check('4.14c the fallback root is the working directory default', samePath(list.root, DEFAULT_ROOT),
      String(list.root))
    check('4.14d the fallback root is scanned', Array.isArray(list.projects)
      && list.projects.some((entry) => samePath(entry.path, DEFAULT_PROJECT)),
      JSON.stringify((list.projects ?? []).map((entry) => entry.name)))
  } finally {
    await picker.dispose()
  }
}

{
  // Neither service: an empty list with a reason, never a thrown 500.
  const picker = await bootPicker()
  try {
    const listed = await pickerRequest(picker.port, `${ROUTE_PREFIX}/projects?sid=whatever`)
    const list = listed.body?.data ?? {}
    check('4.15a a host with no root service still answers 200', listed.status === 200, String(listed.status))
    checkEqual('4.15b the absent root is labelled none', list.rootSource, 'none')
    checkEqual('4.15c the project list is empty', list.projects, [])
    checkEqual('4.15d the root is null', list.root, null)
    check('4.15e the empty answer explains itself',
      typeof list.reason === 'string' && list.reason.length > 0, String(list.reason))
  } finally {
    await picker.dispose()
  }
}

{
  // A stale sid (the sidebar tab keeps its mount across sessions) must not leave
  // the panel showing an empty list from the host default directory. With the
  // default root empty, the route should fall back to a live session's workspace
  // that actually contains a Cocos project.
  const LIVE_ROOT = join(FIXTURE_ROOT, 'live-session-root')
  const LIVE_PROJECT = join(LIVE_ROOT, 'LiveGame')
  makeProject(LIVE_PROJECT, 'LiveGame')
  // An empty default directory: the fallback has a reason to kick in.
  const EMPTY_DEFAULT = join(FIXTURE_ROOT, 'empty-default-root')
  mkdirSync(EMPTY_DEFAULT, { recursive: true })

  const picker = await bootPicker({
    sessions: {
      knownSid: 'still-known',
      sessionRoot: SESSION_ROOT,
      // The stale sid the tab holds is NOT in get(), but a live session with a
      // populated workspace is in list() — this is the reported failure.
      live: [{ id: 'current-live', cwd: LIVE_ROOT }],
    },
    workingDirectory: { defaultDirectory: EMPTY_DEFAULT },
  })
  try {
    const stale = await pickerRequest(picker.port,
      `${ROUTE_PREFIX}/projects?sid=session-05062e09-stale`)
    const list = stale.body?.data ?? {}
    check('4.16a a stale sid still answers 200', stale.status === 200, String(stale.status))
    checkEqual('4.16b a stale sid falls back to a live session workspace',
      list.rootSource, 'session')
    check('4.16c the fallback root is the live session cwd', samePath(list.root, LIVE_ROOT),
      String(list.root))
    check('4.16d the live workspace is scanned',
      Array.isArray(list.projects)
        && list.projects.some((entry) => samePath(entry.path, LIVE_PROJECT)),
      JSON.stringify((list.projects ?? []).map((entry) => entry.name)))
    check('4.16e the fallback explains it changed source',
      typeof list.reason === 'string' && list.reason.includes('活动会话'), String(list.reason))

    // The resolvable sid must still win over the fallback — a live session must
    // never hijack a request that named a session the host knows.
    const known = await pickerRequest(picker.port, `${ROUTE_PREFIX}/projects?sid=still-known`)
    const knownList = known.body?.data ?? {}
    checkEqual('4.16f a resolvable sid keeps its own session root',
      knownList.rootSource, 'session')
    check('4.16g a resolvable sid is not redirected to the live fallback',
      samePath(knownList.root, SESSION_ROOT), String(knownList.root))
  } finally {
    await picker.dispose()
  }
}

// ---------------------------------------------------------------------------
// Group 4B — the same route against the *real* host services.
//
// Group 4 fakes `sessions` and `workingDirectory`, so it can only prove the
// route agrees with my reading of their contract. The defect this group exists
// for is exactly the case where my reading was wrong: the route called
// `sessions.scope(sid)`, which the real `SessionStore` does not have, and every
// fake that also offered `scope` agreed with the bug. So this group boots the
// genuine `SessionStore` and a `workingDirectory` whose `get(session)` reads
// `session.header.cwd` — the host's actual projection — and requires the two
// roots to be *different* values.
//
// If `defaultDirectory` and the session cwd were equal (the t4 blind spot), a
// route that always fell back to the default would still answer the right root
// and this group would pass while the feature was dead.
// ---------------------------------------------------------------------------

{
  const REAL_SESSION_ROOT = join(FIXTURE_ROOT, 'real-session-root')
  const REAL_DEFAULT_ROOT = join(FIXTURE_ROOT, 'real-default-root')
  makeProject(join(REAL_SESSION_ROOT, 'RealSessionGame'), 'RealSessionGame')
  makeProject(join(REAL_DEFAULT_ROOT, 'RealDefaultGame'), 'RealDefaultGame')
  check('4B.0 the two candidate roots are different directories',
    !samePath(REAL_SESSION_ROOT, REAL_DEFAULT_ROOT),
    `${REAL_SESSION_ROOT} vs ${REAL_DEFAULT_ROOT}`)

  /** The host's real projection: `init: header => header.cwd ?? null`. */
  class HeaderWorkingDirectory extends Service {
    constructor(ctx, fallback) {
      super(ctx, 'workingDirectory')
      this.fallbackRoot = fallback
    }

    get(session) {
      const cwd = session?.header?.cwd
      return typeof cwd === 'string' && cwd.length > 0 ? cwd : undefined
    }

    get defaultDirectory() {
      return this.fallbackRoot
    }
  }

  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  const webServerFiber = await ctx.plugin(FakeWebServer)
  await webServerFiber.ctx.plugin(FakeConnection)
  const sessionsFiber = await ctx.plugin(SessionStore)
  const workingDirectoryFiber = await ctx.plugin(HeaderWorkingDirectory, REAL_DEFAULT_ROOT)
  const pluginFiber = await ctx.plugin(plugin, {
    enabled: true,
    projectPath: REAL_PROJECT,
    cliPath: CLI_ROOT_FROM_INSTALL,
    enginePath: ENGINE_ROOT_FROM_INSTALL,
  })
  const port = ctx.get('webServer').port

  try {
    // The real store, a real Session, and a header cwd that is not the default.
    const sessions = ctx.get('sessions')
    check('4B.1 the real sessions service exposes get()', typeof sessions?.get === 'function',
      `get=${typeof sessions?.get} scope=${typeof sessions?.scope}`)
    check('4B.2 the real sessions service has no scope()',
      sessions?.scope === undefined, `scope=${typeof sessions?.scope}`)

    const session = sessions.create('real-sid', { meta: { cwd: REAL_SESSION_ROOT } })
    check('4B.3 the real session header carries the cwd',
      samePath(session.header.cwd, REAL_SESSION_ROOT), String(session.header.cwd))

    const workingDirectory = ctx.get('workingDirectory')
    check('4B.4 workingDirectory.get(session) answers the session cwd',
      samePath(workingDirectory.get(session), REAL_SESSION_ROOT), String(workingDirectory.get(session)))
    check('4B.5 the session cwd differs from defaultDirectory',
      !samePath(workingDirectory.get(session), workingDirectory.defaultDirectory),
      `${workingDirectory.get(session)} vs ${workingDirectory.defaultDirectory}`)

    const listed = await pickerRequest(port, `${ROUTE_PREFIX}/projects?sid=real-sid`)
    const list = listed.body?.data ?? {}
    check('4B.6 a real sid is answered 200', listed.status === 200, String(listed.status))
    checkEqual('4B.7 a real sid resolves rootSource=session', list.rootSource, 'session')
    check('4B.8 the root is the real session cwd', samePath(list.root, REAL_SESSION_ROOT),
      String(list.root))
    check('4B.9 the root is NOT the working directory default', !samePath(list.root, REAL_DEFAULT_ROOT),
      String(list.root))
    check('4B.10 the session root is scanned',
      Array.isArray(list.projects) && list.projects.some((entry) => samePath(entry.path,
        join(REAL_SESSION_ROOT, 'RealSessionGame'))),
      JSON.stringify((list.projects ?? []).map((entry) => entry.name)))
    check('4B.11 the default root is not scanned',
      Array.isArray(list.projects)
        && !list.projects.some((entry) => samePath(entry.path, join(REAL_DEFAULT_ROOT, 'RealDefaultGame'))),
      JSON.stringify((list.projects ?? []).map((entry) => entry.path)))

    // An unknown sid must fall back *and say so*, not pretend it found a session.
    const unknown = await pickerRequest(port, `${ROUTE_PREFIX}/projects?sid=no-such-session`)
    const unknownList = unknown.body?.data ?? {}
    check('4B.12 an unknown sid still answers 200', unknown.status === 200, String(unknown.status))
    checkEqual('4B.13 an unknown sid is labelled default', unknownList.rootSource, 'default')
    check('4B.14 an unknown sid explains why it fell back',
      typeof unknownList.reason === 'string' && unknownList.reason.length > 0, String(unknownList.reason))
    check('4B.15 the fallback root is the default directory',
      samePath(unknownList.root, REAL_DEFAULT_ROOT), String(unknownList.root))
  } finally {
    await pluginFiber.dispose()
    await workingDirectoryFiber.dispose()
    await sessionsFiber.dispose()
    await webServerFiber.dispose()
  }
}

// ---------------------------------------------------------------------------
// Group 5 — the browser client, checked as source text.
//
// The client bundle cannot be rendered here: `src/client.js` is loaded by the
// GUI's own module loader and `require('react')` is only satisfied inside a
// booted page (no react package exists in this repo or in the profile). So this
// group pins the wiring that the GUI group then proves live, and it also pins
// the build output byte-for-byte against the source.
// ---------------------------------------------------------------------------

const CLIENT_SRC = join(pluginRoot, 'src', 'client.js')
const CLIENT_LIB = join(pluginRoot, 'lib', 'client.js')
const clientSource = existsSync(CLIENT_SRC) ? readFileSync(CLIENT_SRC, 'utf8') : ''

/** Count non-overlapping occurrences of a literal needle. */
function occurrences(haystack, needle) {
  if (needle.length === 0) return 0
  let count = 0
  let at = haystack.indexOf(needle)
  while (at !== -1) {
    count += 1
    at = haystack.indexOf(needle, at + needle.length)
  }
  return count
}

{
  check('5.1 the client source is present', clientSource.length > 0, `${clientSource.length} bytes`)

  // The tab body receives only `{ sid, t }` through `inject`, so the picker reads
  // `uiWorkspace` off the module-level host context. Both halves are asserted:
  // the declared dependency, and the defensive read that keeps the rest of the
  // workbench working on a host without it.
  const injectLine = /const inject = \[([^\]]*)\]/.exec(clientSource)
  check('5.2 the plugin declares the uiWorkspace dependency',
    injectLine !== null && /'uiWorkspace'/.test(injectLine[1]), injectLine === null ? 'no inject list' : injectLine[1].trim())
  check('5.3 the picker reads uiWorkspace defensively',
    clientSource.includes('host && host.uiWorkspace') && clientSource.includes('typeof workspace.pickDirectory'), null)
  check('5.4 the picker calls pickDirectory()',
    occurrences(clientSource, 'workspace.pickDirectory()') === 1, null)
  check('5.5 a host without a picker surfaces a coded error',
    clientSource.includes("'uiWorkspace.unavailable'"), null)

  // §10.5: cancelling the Host folder dialog must change nothing. The picker
  // resolves to null on cancel, so the only thing that can prove "nothing
  // happened" is the early return sitting *before* the commit — delete it and a
  // cancel would be POSTed as `{"path":null}` and land in the error bar.
  const cancelAt = clientSource.indexOf('if (picked === null || picked === undefined) return null')
  const commitAt = clientSource.indexOf('return await chooseProject(picked, session)')
  check('5.4b a cancelled pick commits nothing',
    cancelAt !== -1 && commitAt !== -1 && cancelAt < commitAt,
    `cancel@${cancelAt} commit@${commitAt}`)

  // Both routes the design requires, called exactly as the Host serves them.
  check('5.6 the client lists candidates through GET /projects?sid=',
    clientSource.includes("api('/projects?sid=' + encodeURIComponent(session)"), null)
  // 带 `sid`：这条路由的响应就是一份 /state，工具开关是工作区级的，不带 sid 解析不出
  // 工作区，面板会先整个闪成关闭态。
  check('5.7 the client commits through POST /project, naming the session',
    clientSource.includes("api('/project' + (session ? '?sid=' + encodeURIComponent(session) : ''), { method: 'POST', body: { path } })"), null)
  check('5.8 the commit refreshes the workbench state',
    /setState\(data\)[\s\S]{0,400}loadProjects\(session\)/.test(clientSource), null)

  // 没选项目时候选选择器（ProjectPicker）只在无项目卡里画一次；已选项目后换项目走顶栏的
  // 项目下拉框（ProjectSelect），候选条和「切换」按钮都没有了。
  check('5.9 one picker for the empty state, one dropdown for the top bar',
    occurrences(clientSource, 'h(ProjectPicker') === 1 && occurrences(clientSource, 'h(ProjectSelect') === 1,
    `picker=${occurrences(clientSource, 'h(ProjectPicker')} select=${occurrences(clientSource, 'h(ProjectSelect')}`)
  // 无项目卡的静态说明：两条手动路径折叠在「手动指定」里；建项目是一个按钮，不再是一句
  // 「让模型调用 cocos_create」。
  check('5.10 the empty state keeps its static instructions',
    clientSource.includes("'未选择项目'")
      && clientSource.includes('手动指定（高级）')
      && clientSource.includes('cordis.patch.yml') && clientSource.includes('projectPath: <项目绝对路径>')
      && clientSource.includes("'＋ 创建项目'"), null)
  check('5.11 the picker offers a folder button', occurrences(clientSource, '选择文件夹…') >= 2,
    String(occurrences(clientSource, '选择文件夹…')))
  // 顶栏的项目下拉框：最后一项固定是「选择文件夹…」，值是不会和真实路径撞上的哨兵。
  check('5.12 a chosen project can be switched from the top bar dropdown',
    clientSource.includes("'aria-label': '项目'") && clientSource.includes("h('option', { value: PICK_FOLDER }")
      && !clientSource.includes("'切换'") && !clientSource.includes("'收起'"), null)
  check('5.13 the candidate row carries its path for the GUI probe',
    clientSource.includes("'data-project-path': candidate.path"), null)

  // Three provenance strings, three cases. The host answers `rootSource:'none'`
  // when it cannot name a workspace at all, and the client used to fall into the
  // `default` branch for it — telling the user the candidates came from the host
  // default directory in the very answer that said no such directory exists.
  // Assert the three literals *and* the nesting, because a chain that lost its
  // `none` arm still contains all three strings somewhere in the file.
  check('5.13a the session provenance has its own sentence',
    clientSource.includes("rootSource === 'session'\n            ? '候选来自本会话的工作目录'")
      || /rootSource === 'session'[\s\S]{0,80}候选来自本会话的工作目录/.test(clientSource), null)
  check('5.13b the default provenance has its own sentence',
    /rootSource === 'default'[\s\S]{0,80}候选来自宿主默认目录/.test(clientSource), null)
  check('5.13c an unknown provenance is not called the default',
    /:\s*'无法确定本会话的工作区目录，请用「选择文件夹…」指定'/.test(clientSource), null)
  check('5.13d the truncation note applies to every provenance',
    /\)\s*\n\s*\+ \(listing\.truncated === true/.test(clientSource), null)

  // Narrow side pane: rows stack, and the path is allowed to wrap instead of
  // being clipped to a useless ellipsis.
  const narrowAt = clientSource.indexOf("'@container (max-width: 560px) {'")
  const narrowBlock = narrowAt === -1 ? '' : clientSource.slice(narrowAt, narrowAt + 1600)
  check('5.14 the narrow pane stacks the picker rows',
    narrowBlock.includes('.cw-pick-row { flex-direction: column'), narrowAt === -1 ? 'no container block' : null)
  check('5.15 the narrow pane lets the path wrap',
    narrowBlock.includes('.cw-pick-path { width: 100%'), null)

  // Anti-goal from the design: the browser never learns a local path from us and
  // never composes one to read a Host file.
  const hardcodedWindows = /(?:^|[^A-Za-z])[A-Za-z]:\\\\/.test(clientSource)
  check('5.16 the client hardcodes no local path',
    !hardcodedWindows && !clientSource.includes('OpenCocos') && !clientSource.includes('A08_AIGC')
      && !clientSource.includes('/Users/') && !clientSource.includes('/home/'), null)

  // build-client.mjs is a byte copy; if these differ, the shipped bundle is stale.
  const srcBytes = existsSync(CLIENT_SRC) ? readFileSync(CLIENT_SRC) : Buffer.alloc(0)
  const libBytes = existsSync(CLIENT_LIB) ? readFileSync(CLIENT_LIB) : Buffer.alloc(0)
  const digest = (buffer) => createHash('sha256').update(buffer).digest('hex')
  check('5.17 lib/client.js is the current build of src/client.js',
    libBytes.length > 0 && digest(srcBytes) === digest(libBytes),
    `src=${digest(srcBytes).slice(0, 12)} lib=${digest(libBytes).slice(0, 12)}`)
}

// ---------------------------------------------------------------------------
// Group 6 — the real GUI, driven through Edge over CDP.
//
// Opt-in on purpose. It needs (a) a live Host that already serves the new routes
// and (b) that Host's token, and it changes that Host's in-memory project — so
// the default chain must never pick a Host on its own. Without `--gui-port` and
// `--gui-token` every check here reports SKIP, which is not a pass.
//
//   node scripts/verify-project-picker.mjs --gui-port 9401 --gui-token <token>
// ---------------------------------------------------------------------------

const skips = []
function skip(label, reason) {
  skips.push({ label, reason })
  console.log(`SKIP  ${label} — ${reason}`)
}

function argValue(name, fallback) {
  const at = process.argv.indexOf('--' + name)
  return at === -1 || at + 1 >= process.argv.length ? fallback : process.argv[at + 1]
}

const EDGE = process.env.COCOS_DEVICE_BROWSER || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

/** 写一张截图到 .qa-artifacts/，带上字节数和 sha256（日志里引用的就是这两个数）。 */
async function shot(cdp, name) {
  const captured = await cdp.send('Page.captureScreenshot', { format: 'png' })
  const bytes = Buffer.from(captured.data, 'base64')
  const target = join(pluginRoot, '.qa-artifacts', name)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, bytes)
  return { name, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }
}

async function waitFor(cdp, expression, ms, label) {
  const deadline = Date.now() + ms
  let last = null
  while (Date.now() < deadline) {
    try {
      last = await cdp.eval(expression)
      if (last) return last
    } catch (error) {
      last = String(error)
    }
    await sleep(300)
  }
  throw new Error(`timeout ${label}; last=${JSON.stringify(last)}`)
}

{
  const guiPort = Number(argValue('gui-port', '0'))
  const guiToken = argValue('gui-token', '')
  const missing = guiPort <= 0 || guiToken === ''
  const guiOrigin = `http://127.0.0.1:${guiPort}`

  // Is this Host actually serving the routes this task added? A Host started
  // before the change answers 404 here, and the GUI would then be testing the
  // old bundle no matter what this repo contains.
  // 宿主的插件路由要认证：先用 GUI token 打开一次入口，拿到它种的 dsh-auth cookie（浏览器
  // 走的就是这条路），后面的探针带着这个 cookie。不带的话一律 401，探针测不到任何东西。
  const authedFetch = async (path) => {
    const entry = await fetch(`${guiOrigin}/?token=${encodeURIComponent(guiToken)}`, { redirect: 'manual' })
    const setCookies = typeof entry.headers.getSetCookie === 'function' ? entry.headers.getSetCookie() : []
    const cookie = setCookies.map((line) => line.split(';')[0]).filter((part) => part.startsWith('dsh-auth-')).join('; ')
    return fetch(`${guiOrigin}${path}`, cookie === '' ? {} : { headers: { cookie } })
  }
  let hostServesProjects = false
  if (!missing) {
    try {
      const probe = await authedFetch(`${ROUTE_PREFIX}/projects?sid=verify-gui`)
      hostServesProjects = probe.status === 200
      check('6.0 the GUI Host serves GET /projects', hostServesProjects, `status ${probe.status}`)
    } catch (error) {
      check('6.0 the GUI Host serves GET /projects', false, String(error.message ?? error))
    }
  }

  if (missing) {
    skip('6.0 the GUI Host serves GET /projects', 'pass --gui-port and --gui-token to run the GUI group')
  } else if (hostServesProjects && !existsSync(EDGE)) {
    skip('6.1 the CDP endpoint is Edge, not a cocos-cli node.js scene worker', `no Edge at ${EDGE}`)
  } else if (hostServesProjects) {
    // A persisted profile restores the previous session, which changes what the
    // workspace list looks like on a second run. Start from an empty one so the
    // script drives the same first-visit path every time. 它是一次性的（%TEMP% 下），
    // 跑完删掉；以前固定用 .qa-artifacts/pick-profile。
    const profile = mkdtempSync(join(tmpdir(), 'dsh-pick-profile-'))
    let browser = null
    let cdp = null
    /** 脚本改动之前用户的工作台设置（开关、已选项目），收尾时放回去。 */
    let guiBefore = null
    try {
      // 浏览器自己挑调试端口：固定端口会被上一个脚本留下的无头浏览器占住，连上去的就是别人的页面。
      browser = await launchBrowser(EDGE, profile, { windowSize: '1440,900', extraArgs: ['--autoplay-policy=no-user-gesture-required'] })
      const cdpPort = Number(new URL(browser.wsUrl).port)
      const info = await (await fetch(`http://127.0.0.1:${cdpPort}/json/version`)).json()
      const browserName = String(info.Browser ?? '')
      check('6.1 the CDP endpoint is Edge, not a cocos-cli node.js scene worker',
        /Edg\//.test(browserName), browserName)
      if (!/Edg\//.test(browserName)) throw new Error('refusing to drive a non-Edge CDP endpoint')

      const opened = await (await fetch(
        `http://127.0.0.1:${cdpPort}/json/new?${encodeURIComponent(`${guiOrigin}/?token=${encodeURIComponent(guiToken)}`)}`,
        { method: 'PUT' })).json()
      cdp = await Cdp.attach(opened.webSocketDebuggerUrl)
      await cdp.send('Page.enable')
      await cdp.send('Runtime.enable')
      await cdp.send('Emulation.setDeviceMetricsOverride',
        { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
      await waitFor(cdp, 'document.readyState === "complete"', 30000, 'page load')
      await sleep(6000)

      // A first visit opens onboarding dialogs that swallow the workspace click.
      // They arrive several seconds after the page reports ready, so a single
      // dismiss attempt right after load races them and leaves a scrim over the
      // whole app; poll instead, and re-check after the workspace expands
      // because a second plugin can stack its own dialog on top.
      const dismissOverlays = async (label) => {
        const until = Date.now() + 20000
        let quiet = 0
        while (Date.now() < until && quiet < 3) {
          const state = await cdp.eval(`(() => {
            const scrims = document.querySelectorAll('.dwmc-scrim,[role="dialog"]').length;
            if (scrims === 0) return 'clear';
            const scope = document.querySelector('.dwmc-dialog,[role="dialog"]');
            const button = scope && Array.from(scope.querySelectorAll('button'))
              .find((node) => /知道了|关闭|close|跳过|skip|^好/.test((node.textContent || '').trim()));
            if (!button) return 'stuck';
            button.click();
            return 'dismissed:' + (button.textContent || '').trim();
          })()`)
          if (state === 'clear') quiet += 1
          else quiet = 0
          if (state === 'stuck') break
          await sleep(600)
        }
        return label
      }
      await dismissOverlays('after load')

      // The project list is expanded through its own label; the workspace row's
      // click target is the project name element, not the row. Wait for each
      // list instead of guessing at a delay: on a cold profile the workspace
      // list and the session list arrive at different times, and a click fired
      // before the row exists is a silent no-op that only shows up as a later
      // timeout on the sidebar guide card.
      const workspaceRow = `Array.from(document.querySelectorAll('[data-row-key^="workspace:"]')).find((node) => (node.textContent || '').includes('OpenCocos'))`
      await waitFor(cdp, `${workspaceRow} !== undefined`, 30000, 'workspace row')
      await cdp.eval(`(() => {
        const row = ${workspaceRow};
        const label = row && Array.from(row.querySelectorAll('*'))
          .find((node) => (node.textContent || '').trim() === 'OpenCocos');
        (label || row)?.click();
      })()`)
      const sessionRow = `Array.from(document.querySelectorAll('[data-row-key^="session:"]')).find((node) => (node.textContent || '').trim().length > 6)`
      await waitFor(cdp, `${sessionRow} !== undefined`, 30000, 'session row')
      await dismissOverlays('after workspace expand')
      await cdp.eval(`(() => { const row = ${sessionRow}; row?.click(); })()`)
      await sleep(4000)

      // The entry lives only in the right sidebar: no header button. Open the
      // right sidebar, then click the "Cocos 工作台" guide card (host wires openTab).
      if (!await cdp.eval(`document.querySelector('.cw-root') !== null`)) {
        for (let i = 0; i < 6; i++) {
          await cdp.eval(`(() => { const b=Array.from(document.querySelectorAll('button,[role="button"]')).find(n=>/打开右侧边栏/i.test(n.getAttribute('aria-label')||'')); if(b) b.click() })()`)
          await sleep(1800)
          const ready = await cdp.eval(`Array.from(document.querySelectorAll('button,[role="button"]')).some(n=>(n.textContent||'').trim()==='Cocos 工作台' && n.getBoundingClientRect().width>10)`)
          if (ready) break
        }
        await cdp.eval(`(() => { const b=Array.from(document.querySelectorAll('button,[role="button"]')).find(n=>(n.textContent||'').trim()==='Cocos 工作台' && n.getBoundingClientRect().width>10); if(b) b.click() })()`)
      }
      await waitFor(cdp, `document.querySelector('.cw-root') !== null`, 25000, 'Cocos tab body')
      await sleep(2500)
      // 断言的是「标签页真的开在右侧栏里」。上面那句 waitFor 超时会抛，所以走得到这里只说明面板
      // 挂上了，不说明它开在了哪儿——以前这里是一条恒真的检查。
      const tabOpened = await cdp.eval(`(() => {
        const root = document.querySelector('.cw-root');
        const sidebar = document.querySelector('[data-slot="rightbar"]');
        return root !== null && sidebar !== null && sidebar.contains(root);
      })()`)
      check('6.2 the Cocos tab opens from the right-sidebar guide card', tabOpened === true, `insideRightbar=${String(tabOpened)}`)

      // 工作区级开关默认关闭，而关闭态只画环境卡。下面每一步都要看到项目相关的界面，
      // 所以先把开关打开：它是面板最上面那一条，点它只发 POST /tools；已经开着就不动。
      await waitFor(cdp, `document.querySelector('.cw-root [data-cw-tools]') !== null`, 25000, 'the switch bar')
      // 改动之前先记下用户的设置（开关此刻的开/关；项目等下面从 /state 读）。
      guiBefore = {
        toolsOn: await cdp.eval(`document.querySelector('.cw-root [data-cw-tools]').getAttribute('data-cw-tools') === 'on'`),
        project: null,
      }
      await cdp.eval(`(() => {
        const toggle = document.querySelector('.cw-root [role="switch"][aria-checked="false"]');
        if (toggle !== null && toggle.disabled === false) toggle.click();
      })()`)
      await waitFor(cdp, `document.querySelector('.cw-root [data-cw-tools="on"]') !== null`, 25000, 'the switch turned on')

      // 「选择文件夹…」和候选必须在同一处。它在哪取决于 /state：没选项目时是无项目卡里的
      // 选择器（`.cw-pick`）——这时唯一画选择器的地方；已经记着项目时是顶栏右端的项目下拉框
      // （`select[aria-label="项目"]`），没有「切换」按钮，也不再有候选条。
      //
      // Either way, wait for `/state` to be reflected in the DOM first: a probe
      // that reads before `/state` lands measures a node that is about to be
      // replaced — which is exactly the 3-in-6 flake this block used to have.
      const listed = await (await authedFetch(`${ROUTE_PREFIX}/state`)).json()
      const stateBefore = listed?.data?.project ?? null
      if (guiBefore !== null) guiBefore.project = stateBefore
      // 已选项目时标题行没有了：项目名是顶栏下拉框当前项的文字，下拉框的 value 和 title
      // 都是项目路径。没选项目时标题仍是「未选择项目」。
      const titleSettled = stateBefore === null
        ? `(document.querySelector('.cw-title')?.textContent || '') === '未选择项目'`
        : `(document.querySelector('.cw-tools select[aria-label="项目"]')?.value || '') === ${JSON.stringify(String(stateBefore))}`
      await waitFor(cdp, titleSettled, 25000, 'title reflects /state')

      const dropdownSelector = '.cw-tools select.cw-proj-select[aria-label="项目"]'
      const pickerSelector = stateBefore === null ? '.cw-pick' : dropdownSelector

      // The picker's settle predicate, defined once and reused by every wait
      // below. It requires the element to BE in the document *and* to have
      // replaced its placeholder with real rows. Written the obvious way —
      // `!/正在列出工作区里的项目/.test(strip?.textContent || '')` — it is
      // vacuously true whenever the picker is absent (`undefined` → `''` → the
      // regex misses → `!false`), so waitFor returns at once and the assertions
      // that follow measure a node that is not in the document. That is the
      // 3-in-6 flake this block had: red 6.3/6.5 on a correct panel, and because
      // 6.6–6.11 sit behind `targetPath !== null`, the flake also silently
      // dropped six checks from the run (150 → 144).
      // 已选项目时下拉框里没有占位文字可看：候选清单没到之前只有当前项目和「选择文件夹…」
      // 两项，所以“列出来了”的标准是出现了一个既不是当前项目、也不是哨兵值的选项。
      const stripSettled = `(() => {
        const strip = document.querySelector(${JSON.stringify(pickerSelector)});
        if (strip === null) return false;
        ${stateBefore === null
          ? `if (/正在列出工作区里的项目/.test(strip.textContent || '')) return false;
        return strip.querySelectorAll('.cw-pick-row').length > 0;`
          : `if (strip.disabled) return false;
        return Array.from(strip.options).some((option) => option.value !== strip.value && option.value !== '__pick_folder__');`}
      })()`

      // 旧结构里已选项目时候选条是收起的，要先点「切换」；新结构里下拉框一直在，没有这一步，
      // 换项目的入口由 6.10 断言。`waitFor` throws on timeout, which lands in the catch
      // below as a failed 6.99 — a dropdown that never appears is a red run, not a skipped one.
      await waitFor(cdp, stripSettled, 25000, 'picker is present and its listing settled')

      // Guard: exactly one picker, right now. A count of 0 means the element is
      // absent and everything below would be measuring nothing; report that as a
      // failure instead of letting the following checks degrade into vacuous
      // passes.
      const stripCount = await cdp.eval(`document.querySelectorAll(${JSON.stringify(pickerSelector)}).length`)
      check('6.3a the picker is in the document exactly once', stripCount === 1, `count=${stripCount}`)

      // 出处说明（候选来自…）只有无项目卡里有；下拉框只放得下项目名和「选择文件夹…」。
      const stripText = String(await cdp.eval(`(document.querySelector(${JSON.stringify(pickerSelector)})?.textContent || '')`))
      check('6.3 the picker offers 选择文件夹… and its candidates in one place',
        stripCount === 1 && stripText.includes('选择文件夹…') && (stateBefore !== null || stripText.includes('候选来自')),
        `count=${stripCount} text=${stripText.slice(0, 80)}`)
      check('6.4 the Host answers /state before the pick',
        listed?.ok === true && (stateBefore === null || typeof stateBefore === 'string'),
        `project=${JSON.stringify(stateBefore)}`)
      // 6.5 must prove rows exist, not merely that reading them did not throw.
      // A strip that renders with an empty candidate list — the shape a broken
      // GET /projects produces — is a failure here, and the row count is part of
      // the evidence so a regression reads as "0 rows", not as a bare [].
      // 已选项目时候选是下拉框的选项：当前项目和「选择文件夹…」各占一项，剩下的才是候选。
      const candidates = await cdp.eval(stateBefore === null
        ? `Array.from(document.querySelectorAll(${JSON.stringify(`${pickerSelector} .cw-pick-row`)}))
          .map((node) => node.getAttribute('data-project-path'))`
        : `(() => { const picker = document.querySelector(${JSON.stringify(pickerSelector)});
          return picker === null ? [] : Array.from(picker.options).map((node) => node.value)
            .filter((value) => value !== picker.value && value !== '__pick_folder__'); })()`)
      check('6.5 the picker lists the workspace candidates',
        stripCount === 1 && Array.isArray(candidates) && candidates.length > 0,
        `count=${stripCount} rows=${JSON.stringify(candidates)}`)
      // The selection lives in Host memory, so a second run of this script starts
      // with the previous pick already applied. Choose a candidate that differs
      // from it: a no-op click on the current project proves nothing.
      const pickable = (candidates ?? []).filter((entry) => stateBefore === null || !samePath(entry, stateBefore))
      const targetPath = pickable.find((entry) => String(entry).endsWith('MyCocos4Game')) ?? pickable[0] ?? null
      const targetName = targetPath === null ? null : basename(targetPath)
      const firstShot = await shot(cdp, 'pick-1-picker.png')

      // 6.11 is asserted after the branch below, not inside it. It used to live
      // in the `else` arm, so whenever the strip failed to settle (and therefore
      // no differing candidate existed) 6.11 was not skipped — it was never
      // emitted at all, and the suite quietly shrank from 150 checks to 144. A
      // lost feature check that looks like a shorter run is worse than a red one.
      // The two shots below are taken inside the arm, so declare them out here.
      let chosenShot = null
      let switchShot = null

      if (targetPath === null) {
        skip('6.6 choosing a candidate selects it', 'no candidate differs from the current project')
        skip('6.7 the Host state carries the selection', 'no candidate to select')
        skip('6.8 the top bar dropdown shows the project name', 'no candidate to select')
        skip('6.9 the 游戏, 资源 and 参数 pages are reachable after the pick', 'no candidate to select')
        skip('6.10 no 切换 button: the top-bar dropdown lists the candidates and ends with 选择文件夹…', 'no candidate to select')
      } else {
        // 没选项目时点无项目卡里的候选行；已选项目时对顶栏下拉框设新值并触发 change，
        // 换项目走的就是这条路（value 是候选的绝对路径）。
        const clicked = await cdp.eval(`(() => {
          ${stateBefore === null
            ? `const row = Array.from(document.querySelectorAll(${JSON.stringify(`${pickerSelector} .cw-pick-row`)}))
            .find((node) => (node.getAttribute('data-project-path') || '') === ${JSON.stringify(targetPath)});
          if (!row) return false;
          row.click();
          return true;`
            : `const picker = document.querySelector(${JSON.stringify(pickerSelector)});
          if (picker === null || Array.from(picker.options).every((node) => node.value !== ${JSON.stringify(targetPath)})) return false;
          picker.value = ${JSON.stringify(targetPath)};
          picker.dispatchEvent(new Event('change', { bubbles: true }));
          return true;`}
        })()`)
        check('6.6 choosing a candidate selects it', clicked === true, targetPath)

        // 等 /state 落到 DOM：下拉框当前项的文字带目标项目名（路径的比较交给下面的 6.7）。
        await waitFor(cdp,
          `(() => { const picker = document.querySelector(${JSON.stringify(dropdownSelector)});
            return picker !== null && ((picker.options[picker.selectedIndex]?.textContent || '')).includes(${JSON.stringify(targetName)}); })()`,
          25000, 'top bar dropdown shows the new project')
        const after = await (await authedFetch(`${ROUTE_PREFIX}/state`)).json()
        const stateAfter = after?.data?.project ?? null
        check('6.7 the Host state carries the selection',
          stateAfter !== null && samePath(stateAfter, targetPath)
            && (stateBefore === null || !samePath(stateBefore, stateAfter)), String(stateAfter))
        // 顶栏下拉框：当前项文字是项目名，value 和 title 都是项目路径（路径以 /state 的为准）。
        const shown = await cdp.eval(`(() => { const picker = document.querySelector(${JSON.stringify(dropdownSelector)});
          return picker === null ? null : { value: picker.value, title: picker.getAttribute('title'),
            text: (picker.options[picker.selectedIndex]?.textContent || '').trim() }; })()`)
        check('6.8 the top bar dropdown shows the project name',
          shown !== null && shown.text.includes(targetName) && shown.value === stateAfter && shown.title === stateAfter,
          JSON.stringify(shown))

        // 标签行的顺序是「游戏」「资源」「参数」，已选项目后任何状态下都在。
        const tabs = await cdp.eval(
          `Array.from(document.querySelectorAll('.cw-tabs button')).map((node) => (node.textContent || '').trim())`)
        check('6.9 the 游戏, 资源 and 参数 pages are reachable after the pick',
          tabs.join(',') === '游戏,资源,参数', JSON.stringify(tabs))
        chosenShot = await shot(cdp, 'pick-2-chosen.png')
        // 换项目的入口就是顶栏的下拉框：没有「切换」「收起」按钮，也不再有候选条（无项目卡的
        // 选择器也不在）。下拉框以当前项目为选中值——选它等于没选，Host 不会被惊动；列出候选，
        // 每一项文字是项目名、value 和 title 都是路径；最后一项固定是「选择文件夹…」。
        const dropdown = await cdp.eval(`(() => {
          const root = document.querySelector('.cw-root');
          const toggle = Array.from(root.querySelectorAll('button'))
            .find((node) => /^(切换|收起)$/.test((node.textContent || '').trim()));
          const picker = document.querySelector(${JSON.stringify(dropdownSelector)});
          if (picker === null) return null;
          const options = Array.from(picker.options)
            .map((node) => ({ value: node.value, title: node.getAttribute('title'), text: (node.textContent || '').trim() }));
          return {
            toggle: toggle !== undefined,
            card: root.querySelector('.cw-pick-strip, .cw-pick') !== null,
            value: picker.value,
            candidates: options.filter((node) => node.value !== picker.value && node.value !== '__pick_folder__'),
            last: options[options.length - 1],
          };
        })()`)
        check('6.10 no 切换 button: the top-bar dropdown lists the candidates and ends with 选择文件夹…',
          dropdown !== null && dropdown.toggle === false && dropdown.card === false
            && samePath(dropdown.value, stateAfter)
            && dropdown.candidates.length > 0
            && dropdown.candidates.every((node) => node.text !== '' && node.title === node.value)
            && dropdown.last.value === '__pick_folder__' && dropdown.last.text === '选择文件夹…',
          JSON.stringify(dropdown))
        switchShot = await shot(cdp, 'pick-3-switch.png')

        for (const shot of [firstShot, chosenShot, switchShot]) {
          console.log(`      screenshot .qa-artifacts/${shot.name} ${shot.bytes} bytes sha256=${shot.sha256}`)
        }
      }

      // The narrow pane is a container query, so it only takes effect at a real
      // narrow width. Shrink the viewport, then read the computed style: a rule
      // that never matches is not a rule. 已选项目后没有候选行可量（候选条没有了），量的
      // 是同一条容器查询对顶栏的作用：`.cw-tools` 的左右内边距收到 8px，下拉框仍完整地
      // 待在面板里。This runs outside the arm above so the check is always emitted:
      // if there is no dropdown to measure, 6.11 goes red with `null`, which is
      // the honest answer.
      await cdp.send('Emulation.setDeviceMetricsOverride',
        { width: 420, height: 900, deviceScaleFactor: 1, mobile: false })
      await sleep(900)
      const narrow = await cdp.eval(`(() => {
        const bar = document.querySelector('.cw-tools');
        const picker = document.querySelector(${JSON.stringify(dropdownSelector)});
        if (bar === null || picker === null) return null;
        const box = picker.getBoundingClientRect();
        const pane = document.querySelector('.cw-root').getBoundingClientRect();
        return { padding: getComputedStyle(bar).paddingLeft, inside: box.width > 0 && box.left >= pane.left - 0.5 && box.right <= pane.right + 0.5 };
      })()`)
      const narrowShot = await shot(cdp, 'pick-4-narrow.png')
      await cdp.send('Emulation.setDeviceMetricsOverride',
        { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
      check('6.11 the narrow pane really tightens the top bar and keeps the dropdown inside it',
        narrow !== null && narrow.padding === '8px' && narrow.inside === true, JSON.stringify(narrow))
      console.log(`      screenshot .qa-artifacts/${narrowShot.name} ${narrowShot.bytes} bytes sha256=${narrowShot.sha256}`)
    } catch (error) {
      check('6.99 the GUI click-through completed', false, String(error.message ?? error))
    } finally {
      // GUI 状态还原：脚本打开了开关、（6.6 起）换过项目，这两样都是用户的设置，跑完放回去；
      // 必须在关掉 CDP 之前做。开关点的是面板自己的那一下（它知道会话 id）。原本没选项目时
      // 没法「清掉」选择（/project 只接受一个存在的项目），如实记一笔。
      if (cdp !== null && guiBefore !== null) {
        const restored = await cdp.eval(`(async () => {
          const post = (path, body) => fetch(${JSON.stringify(ROUTE_PREFIX)} + path, { method: 'POST', headers: { 'content-type': 'application/json' }, credentials: 'same-origin', body: JSON.stringify(body) }).then((response) => response.status, () => -1);
          const out = {};
          const wanted = ${JSON.stringify(guiBefore.project)};
          const current = document.querySelector('.cw-tools select[aria-label="项目"]')?.value || null;
          if (wanted !== null && wanted !== current) out.project = await post('/project', { path: wanted });
          if (wanted === null && current !== null) out.note = 'no project was selected before the run; the selection cannot be cleared';
          if (${guiBefore.toolsOn ? 'false' : 'true'}) {
            const toggle = document.querySelector('.cw-root [role="switch"][aria-checked="true"]');
            if (toggle !== null && toggle.disabled === false) { toggle.click(); out.switchedOff = true; }
          }
          return out;
        })()`).catch((error) => ({ error: `GUI state was NOT restored: ${error instanceof Error ? error.message : String(error)}` }))
        console.log('GUI state restore:', JSON.stringify(restored))
        check('6.12 the GUI state (switch, project) is put back', restored?.error === undefined,
          restored?.error ?? JSON.stringify(restored))
      }
      if (cdp !== null) cdp.close()
      // 整棵进程树一起收：只 kill 主进程会留下渲染子进程。
      if (browser !== null && browser.child.exitCode === null) killTree(browser.child.pid)
      // 浏览器是异步写 profile 的，进程刚收走就删会撞上还被占用的文件。
      await sleep(800)
      try { rmSync(profile, { recursive: true, force: true }) } catch { /* 还被占用：%TEMP% 里的一个目录无害 */ }
    }
  }
}

// `configureEnvironmentDefaults` is process-global; leave it as we found it so a
// later block in this file cannot be poisoned by the switch above.
{
  const { configureEnvironmentDefaults } = await import('../lib/env/resolver.js')
  configureEnvironmentDefaults({})
}

// ---------------------------------------------------------------------------
// Cleanup and summary.
// ---------------------------------------------------------------------------

rmSync(FIXTURE_ROOT, { recursive: true, force: true })
check('0.1 the fixture directory is gone', !existsSync(FIXTURE_ROOT))

const failed = checks.filter((entry) => !entry.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`)
if (failed.length > 0) {
  for (const entry of failed) console.log(`  FAILED: ${entry.label}`)
  process.exitCode = 1
}
// A skipped check is not a pass. Say so out loud so a run that never touched a
// real GUI cannot be mistaken for a fully verified one.
if (skips.length > 0) {
  console.log(`${skips.length} check(s) SKIPPED — not counted as passed:`)
  for (const entry of skips) console.log(`  SKIP: ${entry.label} — ${entry.reason}`)
}
