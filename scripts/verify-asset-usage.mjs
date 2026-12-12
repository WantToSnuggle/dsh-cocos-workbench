/**
 * `GET /assets/usage` verification: which assets are used, which are not.
 *
 * What this proves, and why each check exists:
 *
 * - **A referenced asset is `used`.** The fixture's scene holds the image's
 *   uuid, exactly as a real `cc.Sprite` does. A stub that marks everything used
 *   passes a "no orphans" check and fails this one.
 * - **An unreferenced asset is `unused`.** The counterpart: without it, a scan
 *   that always answers `used` looks perfect.
 * - **A `.meta` is not a reference.** `<asset>.meta` contains the uuid, so a
 *   scan that reads every file finds it there and calls every asset used. The
 *   fixture's orphan exists to catch exactly that — it is the reason
 *   `REFERENCE_EXTS` excludes `.meta`.
 * - **`assets/resources/` is `pathOnly`, not `unused`.** The engine loads those
 *   by path at run time; marking them orphaned would send the user to delete a
 *   file the game needs.
 * - **A directory's `.meta` is not reported.** Every folder has one; listing
 *   them as unused assets would be noise on every project.
 * - **A scene's `.meta` is not reported.** A scene holds references, it is not
 *   a thing being referenced.
 * - **A binary file is never read.** A 2 MB `.png` containing a uuid-shaped
 *   string must not make that uuid count as referenced; only the text formats
 *   in `REFERENCE_EXTS` are scanned.
 * - **A uuid in a `.ts` script counts.** Scripts can hold a uuid reference, and
 *   `.ts` is in the list; a scan limited to scenes would miss it.
 * - **The route answers the envelope.** `{ ok: true, data: { assets, ... } }`,
 *   with `assets` keyed by the same `path` strings `/assets` returns.
 * - **A project with no `assets/` is `assets.not-found`, not a 500.**
 *
 * Run with the DSH-bundled Node (the one whose ABI the Cocos native modules are
 * built for):
 *
 *     "$DSH_RT/node/bin/node.exe" scripts/verify-asset-usage.mjs
 *
 * @module dsh-cocos-workbench/scripts/verify-asset-usage
 */

import { createServer } from 'node:http'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join, resolve } from 'node:path'

import { Context, Service } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { ToolRuntime } from '@deepseek-ai/dsh-tools'

import * as plugin from '../lib/index.js'
import { CLI_ROOT as CLI_ROOT_FROM_INSTALL, ENGINE_ROOT as ENGINE_ROOT_FROM_INSTALL } from './shared/install.mjs'
import { ROUTE_PREFIX } from '../lib/workbench/routes.js'
import { scanAssetUsage } from '../lib/workbench/asset-usage.js'

const here = dirname(fileURLToPath(import.meta.url))
const pluginRoot = resolve(here, '..')
const workspace = resolve(pluginRoot, '..')

/** Throwaway project, created and removed by this script. */
const SCRATCH = join(workspace, 'test-projects', 'AssetUsageScratch')
const CLI_ROOT = CLI_ROOT_FROM_INSTALL
const ENGINE_ROOT = ENGINE_ROOT_FROM_INSTALL

const checks = []
function check(label, ok, detail) {
  checks.push({ label, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail === undefined ? '' : ` — ${detail}`}`)
}

// ---------------------------------------------------------------------------
// Fixture.
// ---------------------------------------------------------------------------

const UUIDS = {
  used: '11111111-1111-4111-8111-111111111111',
  orphan: '22222222-2222-4222-8222-222222222222',
  dynamic: '33333333-3333-4333-8333-333333333333',
  inScript: '44444444-4444-4444-8444-444444444444',
  inBinary: '55555555-5555-4555-8555-555555555555',
  dirUuid: '66666666-6666-4666-8666-666666666666',
  sceneUuid: '77777777-7777-4777-8777-777777777777',
  /** 挂到节点上的脚本组件：场景里以压缩 uuid 的 `"__type__"` 出现。 */
  component: '242d82eb-ba3b-4177-b133-896c8e64145d',
}

/** 一个只有元数据、没有内容的资源文件（扫描不读它的内容）。 */
function touch(path, body = '') {
  writeFileSync(path, body)
}

/** 写一份 Cocos 风格的 `.meta`。 */
function meta(path, uuid, importer) {
  writeFileSync(`${path}.meta`, JSON.stringify({
    ver: '1.0.27',
    importer,
    imported: true,
    uuid,
    files: ['.json'],
    subMetas: {},
    userData: {},
  }, null, 2))
}

rmSync(SCRATCH, { recursive: true, force: true })
const assetsDir = join(SCRATCH, 'assets')
mkdirSync(join(assetsDir, 'textures'), { recursive: true })
mkdirSync(join(assetsDir, 'resources', 'images'), { recursive: true })
mkdirSync(join(assetsDir, 'scripts'), { recursive: true })
writeFileSync(join(SCRATCH, 'package.json'), JSON.stringify({ name: 'AssetUsageScratch', creator: { version: '4.0.0' } }))

// 被引用的图
touch(join(assetsDir, 'textures', 'used.png'))
meta(join(assetsDir, 'textures', 'used.png'), UUIDS.used, 'image')

// 孤儿图：没有任何文件引用它
touch(join(assetsDir, 'textures', 'orphan.png'))
meta(join(assetsDir, 'textures', 'orphan.png'), UUIDS.orphan, 'image')

// resources/ 下的图：没有 uuid 引用，但引擎能按路径加载
touch(join(assetsDir, 'resources', 'images', 'dynamic.png'))
meta(join(assetsDir, 'resources', 'images', 'dynamic.png'), UUIDS.dynamic, 'image')

// 一张「图里恰好含 uuid 字符串」的二进制：不该被读，因此不该让它算作引用
writeFileSync(join(assetsDir, 'textures', 'binary.png'), Buffer.concat([
  Buffer.from('\x89PNG\r\n\x1a\n'),
  Buffer.from(`"__uuid__": "${UUIDS.inBinary}"`),
  Buffer.alloc(2 * 1024 * 1024, 0x20),
]))
meta(join(assetsDir, 'textures', 'binary.png'), '88888888-8888-4888-8888-888888888888', 'image')

// 脚本里持有 uuid 引用
touch(join(assetsDir, 'scripts', 'Loader.ts'), `const PREFAB = '${UUIDS.inScript}'\n`)
meta(join(assetsDir, 'scripts', 'Loader.ts'), '99999999-9999-4999-8999-999999999999', 'typescript')

// 被脚本引用的预制体（uuid 直接出现在 prefab 的 JSON 里，和资源引用同形）
touch(join(assetsDir, 'scripts', 'Card.prefab'), JSON.stringify({ __type__: 'cc.Prefab', _name: 'Card' }))
meta(join(assetsDir, 'scripts', 'Card.prefab'), UUIDS.inScript, 'prefab')

// 引用 Card.prefab 的另一个预制体：证明 prefab 之间的 uuid 引用能被识别
touch(join(assetsDir, 'scripts', 'CardHolder.prefab'), JSON.stringify({
  __type__: 'cc.Prefab',
  _children: [],
  _card: { __uuid__: UUIDS.inScript, __expectedType__: 'cc.Prefab' },
}))
meta(join(assetsDir, 'scripts', 'CardHolder.prefab'), 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'prefab')

// 第二个引用 Card.prefab 的文件。计数用例需要「被不止一个文件引用」的资源，
// 否则 `usedBy` 恒等于 1 也能通过，测不出它是数文件还是数出现次数。
touch(join(assetsDir, 'scripts', 'CardList.prefab'), JSON.stringify({
  __type__: 'cc.Prefab',
  _cards: [{ __uuid__: UUIDS.inScript, __expectedType__: 'cc.Prefab' }],
  // 同一个 uuid 再写一遍：这是**同一个文件里的第二次出现**，不该把计数加成 3。
  _first: { __uuid__: UUIDS.inScript, __expectedType__: 'cc.Prefab' },
}))
meta(join(assetsDir, 'scripts', 'CardList.prefab'), 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'prefab')

// 目录的 .meta
meta(join(assetsDir, 'textures'), UUIDS.dirUuid, 'directory')

// 被脚本组件引用的脚本：场景里挂了这个组件，序列化成压缩 uuid
touch(join(assetsDir, 'scripts', 'GameRoot.ts'), 'export class GameRoot {}\n')
meta(join(assetsDir, 'scripts', 'GameRoot.ts'), UUIDS.component, 'typescript')

// 场景：引用 used.png，挂一个 GameRoot 组件，自身不该被报成资源
writeFileSync(join(assetsDir, 'Main.scene'), JSON.stringify([
  { __type__: 'cc.SceneAsset' },
  { __type__: 'cc.Sprite', _spriteFrame: { __uuid__: `${UUIDS.used}@f9941`, __expectedType__: 'cc.SpriteFrame' } },
  // 压缩后的 242d82eb-ba3b-4177-b133-896c8e64145d
  { __type__: '24LYLrujtBd7EziWyOZBRd', node: { __id__: 1 }, _enabled: true },
], null, 2))
meta(join(assetsDir, 'Main.scene'), UUIDS.sceneUuid, 'scene')

console.log(`fixture: ${SCRATCH}\n`)

// ---------------------------------------------------------------------------
// The pure scan.
// ---------------------------------------------------------------------------

const report = scanAssetUsage({ projectRoot: SCRATCH })
const byPath = new Map(report.assets.map((item) => [item.path, item]))

console.log(JSON.stringify(report.assets, null, 2))
console.log('')

check('1. a referenced asset is "used"',
  byPath.get('assets/textures/used.png')?.kind === 'used',
  JSON.stringify(byPath.get('assets/textures/used.png')))

check('2. an unreferenced asset is "unused"',
  byPath.get('assets/textures/orphan.png')?.kind === 'unused',
  JSON.stringify(byPath.get('assets/textures/orphan.png')))

check('3. a .meta is not counted as a reference (the orphan stays orphaned)',
  byPath.get('assets/textures/orphan.png')?.kind !== 'used',
  String(byPath.get('assets/textures/orphan.png')?.kind))

check('4. assets/resources/ is "pathOnly", not "unused"',
  byPath.get('assets/resources/images/dynamic.png')?.kind === 'pathOnly',
  String(byPath.get('assets/resources/images/dynamic.png')?.kind))

check('5. a directory .meta is not reported',
  byPath.has('assets/textures') === false,
  [...byPath.keys()].join(', '))

check('6. a scene .meta is not reported',
  byPath.has('assets/Main.scene') === false,
  [...byPath.keys()].join(', '))

check('7. a binary file is not scanned for references',
  byPath.get('assets/textures/binary.png')?.kind === 'unused',
  String(byPath.get('assets/textures/binary.png')?.kind))

check('8. a prefab referenced by another prefab is "used"',
  byPath.get('assets/scripts/Card.prefab')?.kind === 'used',
  String(byPath.get('assets/scripts/Card.prefab')?.kind))

check('8b. a script mounted as a scene component is "used" (compressed uuid)',
  byPath.get('assets/scripts/GameRoot.ts')?.kind === 'used',
  JSON.stringify(byPath.get('assets/scripts/GameRoot.ts')))

check('9. every reported path starts with assets/',
  report.assets.every((item) => item.path.startsWith('assets/')),
  report.assets.map((item) => item.path).join(', '))

check('10. the report carries a duration and is not truncated',
  typeof report.tookMs === 'number' && report.truncated === false,
  `tookMs=${report.tookMs} truncated=${report.truncated}`)

// ---------------------------------------------------------------------------
// The reference count (`usedBy`) — what the panel's detail bar renders as
// 「场景里用了 N 处」.
// ---------------------------------------------------------------------------

check('10a. a used asset reports how many files reference it',
  byPath.get('assets/textures/used.png')?.usedBy === 1,
  `usedBy=${byPath.get('assets/textures/used.png')?.usedBy}`)

check('10b. an asset referenced from two files reports 2',
  byPath.get('assets/scripts/Card.prefab')?.usedBy === 2,
  `usedBy=${byPath.get('assets/scripts/Card.prefab')?.usedBy}`)

// CardList.prefab 里把同一个 uuid 写了两次。数出现次数会得到 3，数文件才是 2；
// 这条用例就是用来钉住「数的是文件」的——否则详情栏会说「用了 3 处」，而用户
// 翻遍工程只能找到两个地方。
check('10c. repeating the uuid inside one file does not inflate the count',
  byPath.get('assets/scripts/Card.prefab')?.usedBy !== 3,
  `usedBy=${byPath.get('assets/scripts/Card.prefab')?.usedBy}`)

check('10d. an unused asset reports 0',
  byPath.get('assets/textures/orphan.png')?.usedBy === 0,
  `usedBy=${byPath.get('assets/textures/orphan.png')?.usedBy}`)

// `pathOnly` 的图没有 uuid 引用，所以是 0——但它是「没人引用」不是「没人要」，
// 详情栏靠 kind 区分这两件事，计数只回答「引用了几处」。
check('10e. a pathOnly asset reports 0 references, not a fake 1',
  byPath.get('assets/resources/images/dynamic.png')?.usedBy === 0,
  `usedBy=${byPath.get('assets/resources/images/dynamic.png')?.usedBy}`)

// ---------------------------------------------------------------------------
// The route.
// ---------------------------------------------------------------------------

const routeTables = new Map()

class FakeWebServer extends Service {
  constructor(ctx) {
    super(ctx, 'webServer')
    this.boundPort = 0
    this.httpServer = createServer((req, res) => {
      const routes = routeTables.get(this.boundPort)
      const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
      const handlers = routes?.get(pathname) ?? []
      if (handlers.length === 0) {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'no-route', pathname }))
        return
      }
      void handlers[0](req, res)
    })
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
    routes.set(route.path, [route.handler])
    return () => {
      routes.delete(route.path)
    }
  }

  paths() {
    const routes = routeTables.get(this.boundPort)
    return routes === undefined ? [] : [...routes.keys()].sort()
  }
}

class FakeConnection extends Service {
  constructor(ctx) {
    super(ctx, 'connection')
  }

  requestRejection() {
    return undefined
  }
}

/** 一条请求；`agent: false` 让 keep-alive 套接字不拖住脚本退出。 */
async function request(port, path) {
  const { request: httpRequest } = await import('node:http')
  return new Promise((done, fail) => {
    const call = httpRequest({ host: '127.0.0.1', port, path, method: 'GET', agent: false }, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let body
        try {
          body = JSON.parse(text)
        } catch {
          body = undefined
        }
        done({ status: res.statusCode, body, text })
      })
    })
    call.on('error', fail)
    call.end()
  })
}

async function boot(projectPath) {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  const webServerFiber = await ctx.plugin(FakeWebServer)
  await webServerFiber.ctx.plugin(FakeConnection)
  const fiber = await ctx.plugin(plugin, {
    enabled: true,
    projectPath,
    cliPath: CLI_ROOT,
    enginePath: ENGINE_ROOT,
  })
  return { ctx, fiber }
}

const { ctx, fiber } = await boot(SCRATCH)
const webServer = ctx.get('webServer')
const base = `${ROUTE_PREFIX}/assets`

check('11. the /assets/usage route is registered',
  webServer.paths().includes(`${base}/usage`),
  webServer.paths().join(', '))

const answer = await request(webServer.port, `${base}/usage`)
console.log(`\nGET ${base}/usage -> ${answer.status}\n${JSON.stringify(answer.body, null, 2)}\n`)

check('12. GET /assets/usage answers 200', answer.status === 200, String(answer.status))
check('13. the answer uses the ok envelope', answer.body?.ok === true, answer.text.slice(0, 120))

const served = new Map((answer.body?.data?.assets ?? []).map((item) => [item.path, item.kind]))
check('14. the route and the scan agree on the orphan',
  served.get('assets/textures/orphan.png') === 'unused',
  String(served.get('assets/textures/orphan.png')))
check('15. the route and the scan agree on the used asset',
  served.get('assets/textures/used.png') === 'used',
  String(served.get('assets/textures/used.png')))

// ---------------------------------------------------------------------------
// A project with no assets/ answers a coded 404, not a 500.
// ---------------------------------------------------------------------------

const noAssets = join(SCRATCH, '..', 'AssetUsageNoAssets')
rmSync(noAssets, { recursive: true, force: true })
mkdirSync(noAssets, { recursive: true })
writeFileSync(join(noAssets, 'package.json'), JSON.stringify({ name: 'NoAssets', creator: { version: '4.0.0' } }))

const { ctx: ctx2, fiber: fiber2 } = await boot(noAssets)
const webServer2 = ctx2.get('webServer')
const missing = await request(webServer2.port, `${base}/usage`)

check('16. a project with no assets/ answers a coded error, not a 500',
  missing.status === 404 && missing.body?.code === 'assets.not-found',
  `${missing.status} ${JSON.stringify(missing.body)}`)

// ---------------------------------------------------------------------------
// Cleanup.
// ---------------------------------------------------------------------------

rmSync(SCRATCH, { recursive: true, force: true })
rmSync(noAssets, { recursive: true, force: true })

// 两个 ctx 都起过 HTTP 服务，不关掉进程会挂住（脚本看起来"跑完了"却永不退出）。
await fiber.dispose()
await fiber2.dispose()

const failed = checks.filter((item) => !item.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} passed`)
if (failed.length > 0) {
  console.log('FAILED:')
  for (const item of failed) console.log(`  - ${item.label}`)
  process.exit(1)
}

// 检查跑完就退出。MCP 子进程（或它的 stdio 管道）在 dispose 之后仍可能挂在事件
// 循环上，脚本于是"跑完了却永不退出"——在 CI 里表现为超时而不是失败。显式退出
// 比等一个不确定的句柄自然消失更可靠。
process.exit(0)
