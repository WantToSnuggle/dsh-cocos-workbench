/**
 * 设计文档插图链路验证。
 *
 * 这里验的是「拖一张图进文档」在宿主侧真正发生的事，不是前端长什么样：
 *
 * - **`POST /docs/asset` 把字节落到 `game-design/images/`。** 落盘后直接读回
 *   那个路径比字节，和请求体逐字节相同才算过。只断言「返回 ok」会漏掉
 *   「写了个空文件」或「写到别处去了」。
 * - **重名不覆盖。** 同名第二次上传必须得到 `xxx_1.png`，且**第一份的字节
 *   没变**。覆盖式的实现在这里会改掉第一份，一眼就看出来。
 * - **`GET /docs/image` 原样回字节，且 MIME 正确。** PNG 必须回
 *   `image/png`：回成 `application/octet-stream` 时浏览器会去下载而不是显示。
 * - **`.html` 不是图片。** 面板和 DSH 同源，`docs/image` 若把 `.html` 当
 *   `text/html` 吐出去，等于在面板源里跑任意脚本。这条是安全断言。
 * - **越界一律拒。** `..`、反斜杠、NUL、盘符、UNC、绝对路径、编码过的分隔符、
 *   以及「名字在里面、实体是符号链接」的越界，全部必须被拒且**不吐字节**。
 *   最后一条只有 `realpathSync` 那道闸挡得住，是这道测试的主要目标。
 * - **目录不是文件。** `images/` 自身不能读成一个文件。
 * - **超过 512 KB 拒绝且回 JSON。** 超大 body 不能落盘成半截文件。
 * - **错误回 JSON 而不是图片。** 前端靠这个把 `<img>` 换成占位框；回一段
 *   二进制乱码的话前端只能显示破图。
 *
 * 用 DSH 自带的 Node 跑（Cocos 原生模块的 ABI 对的是它）：
 *
 *     "$DSH_RT/node/bin/node.exe" scripts/verify-wb-doc-images.mjs
 *
 * @module dsh-cocos-workbench/scripts/verify-wb-doc-images
 */

import { createServer } from 'node:http'
import {
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join, resolve } from 'node:path'

import { Context, Service } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { ToolRuntime } from '@deepseek-ai/dsh-tools'

import * as plugin from '../lib/index.js'
import { ROUTE_PREFIX } from '../lib/workbench/routes.js'
import { MAX_DOC_BYTES, DESIGN_IMAGE_DIR } from '../lib/workbench/docs.js'
import {
  CLI_ROOT as CLI_ROOT_FROM_INSTALL,
  ENGINE_ROOT as ENGINE_ROOT_FROM_INSTALL,
} from './shared/install.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const pluginRoot = resolve(here, '..')
const workspace = resolve(pluginRoot, '..')

/** 专门给这道测试造的临时项目，跑完就删。 */
const SCRATCH = join(workspace, 'test-projects', 'WbDocImagesScratch')
const IMAGES = join(SCRATCH, 'game-design', DESIGN_IMAGE_DIR)
const CLI_ROOT = CLI_ROOT_FROM_INSTALL
const ENGINE_ROOT = ENGINE_ROOT_FROM_INSTALL

/** 1×1 透明 PNG。真实文件头，让 MIME 判定走的是真代码路径。 */
const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
)

const checks = []
function check(label, ok, detail) {
  checks.push({ label, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail === undefined ? '' : ` — ${detail}`}`)
}

// ---------------------------------------------------------------------------
// Web 服务器替身（与 verify-wb-assets.mjs 同形）。
// ---------------------------------------------------------------------------

const routeTables = new Map()

async function dispatch(port, req, res) {
  const routes = routeTables.get(port)
  const pathname = (req.url ?? '/').split('?')[0]
  const handlers = routes === undefined ? undefined : routes.get(pathname)
  if (handlers === undefined || handlers.length === 0) {
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: 'no-route', pathname }))
    return
  }
  for (const handler of handlers) {
    const outcome = await handler(req, res)
    if (outcome === null) continue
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
}

class FakeConnection extends Service {
  constructor(ctx) {
    super(ctx, 'connection')
  }

  requestRejection() {
    return undefined
  }
}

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
    call.end(options.body ?? undefined)
  })
}

async function boot() {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  const webServerFiber = await ctx.plugin(FakeWebServer)
  await webServerFiber.ctx.plugin(FakeConnection)
  const fiber = await ctx.plugin(plugin, {
    enabled: true,
    projectPath: SCRATCH,
    cliPath: CLI_ROOT,
    enginePath: ENGINE_ROOT,
  })
  return { ctx, fiber, webServerFiber }
}

// ---------------------------------------------------------------------------
// 夹具。
// ---------------------------------------------------------------------------

rmSync(SCRATCH, { recursive: true, force: true })
mkdirSync(IMAGES, { recursive: true })
writeFileSync(join(SCRATCH, 'package.json'), JSON.stringify({ name: 'WbDocImagesScratch' }))
writeFileSync(join(SCRATCH, 'game-design', '索引.md'), '# 索引\n')
console.log(`fixture: ${SCRATCH}\n`)

const booted = await boot()
const port = booted.webServerFiber.ctx.webServer.port
const project = encodeURIComponent(SCRATCH)
const assetUrl = `${ROUTE_PREFIX}/docs/asset?project=${project}`
const imageUrl = `${ROUTE_PREFIX}/docs/image?project=${project}`

function upload(name, bytes, contentType = 'image/png') {
  return request(port, `${assetUrl}&name=${encodeURIComponent(name)}`, {
    method: 'POST',
    headers: { 'content-type': contentType, 'content-length': bytes.length },
    body: bytes,
  })
}

function readImage(relativePath) {
  return request(port, `${imageUrl}&path=${encodeURIComponent(relativePath)}`)
}

// ---------------------------------------------------------------------------
// 1. 上传落盘，字节一致。
// ---------------------------------------------------------------------------

const first = await upload('hero.png', PNG_BYTES)
check('POST /docs/asset 返回 ok', first.body?.ok === true, first.text.slice(0, 120))
const saved = first.body?.data
check('返回相对路径在 images/ 下', saved?.relativePath === 'images/hero.png', String(saved?.relativePath))
check('返回 size 与实际一致', saved?.size === PNG_BYTES.length, `${saved?.size} vs ${PNG_BYTES.length}`)
check('首次上传不算改名', saved?.renamed === false, String(saved?.renamed))

const onDisk = join(IMAGES, 'hero.png')
check('文件真的落盘了', statSync(onDisk, { throwIfNoEntry: false }) !== undefined, onDisk)
check('落盘字节与请求体逐字节相同', readFileSync(onDisk).equals(PNG_BYTES))

// ---------------------------------------------------------------------------
// 2. 重名不覆盖。
// ---------------------------------------------------------------------------

const second = await upload('hero.png', PNG_BYTES)
const renamed = second.body?.data
check('重名得到 _1 后缀', renamed?.relativePath === 'images/hero_1.png', String(renamed?.relativePath))
check('重名被标记 renamed=true', renamed?.renamed === true, String(renamed?.renamed))
check('第一份没被覆盖', readFileSync(onDisk).equals(PNG_BYTES))

// ---------------------------------------------------------------------------
// 3. 读回来是原字节 + 正确 MIME。
// ---------------------------------------------------------------------------

const served = await readImage('images/hero.png')
check('GET /docs/image 回 200', served.status === 200, String(served.status))
check('回的是原字节', served.buffer.equals(PNG_BYTES))
check('MIME 是 image/png', served.headers['content-type'] === 'image/png', served.headers['content-type'])
check('带 content-length', served.headers['content-length'] === String(PNG_BYTES.length), served.headers['content-length'])
// 与 /assets/raw 同一个理由：同源直出字节，必须禁止类型嗅探并套 sandbox。
check('禁止类型嗅探', served.headers['x-content-type-options'] === 'nosniff', served.headers['x-content-type-options'])
check('套了 CSP sandbox',
  String(served.headers['content-security-policy']).includes('sandbox'),
  served.headers['content-security-policy'])

// ---------------------------------------------------------------------------
// 4. `.html` 不当图片吐出去（安全断言）。
// ---------------------------------------------------------------------------

const htmlBytes = Buffer.from('<script>alert(1)</script>', 'utf8')
await upload('evil.html', htmlBytes, 'text/html')
const evil = await readImage('images/evil.html')
check('.html 不会回 text/html', evil.headers['content-type'] !== 'text/html', evil.headers['content-type'])
check('.html 回的是 octet-stream', evil.headers['content-type'] === 'application/octet-stream', evil.headers['content-type'])

// ---------------------------------------------------------------------------
// 5. 越界一律拒，且不吐字节。
// ---------------------------------------------------------------------------

// 注意判据：工作台的错误也是 HTTP 200，错误码在 body 里（见 routes.ts 的
// `respond`）。用 `status !== 200` 判断「被拒」会把每一条都判成通过——
// 包括真的越界了的那条。所以这里只认 `body.ok === false`，另外单独断言
// 回的不是文件字节。
const escapes = [
  ['..', 'images/../索引.md'],
  ['NUL', 'images/hero\u0000.png'],
  ['盘符', 'C:/Windows/win.ini'],
  ['UNC', '\\\\server\\share\\a.png'],
  ['绝对路径', '/etc/passwd'],
  ['编码分隔符', 'images%2F..%2F..%2Fpackage.json'],
  ['长 .. 链', '../../../../../../etc/passwd'],
]
for (const [label, evil] of escapes) {
  const answer = await readImage(evil)
  const refused = answer.body?.ok === false
  // 拒了就必须一个字节都没给：JSON 错误信封里不该出现图片内容。
  const noBytes = answer.body !== undefined
  check(`越界被拒：${label}`, refused && noBytes, `HTTP ${answer.status} ${String(answer.body?.code ?? '')}`)
}

// 反斜杠那条要单独说明：`images\\hero.png` 是**合法**的同一路径（Windows
// 分隔符），readDocImage 会先归一成正斜杠，所以它读得到 hero.png。
// 它不该被拒，该被读到——这里验的是「归一化生效」，与越界无关。
{
  const backslash = await readImage('images\\hero.png')
  // 成功时回的是图片字节，没有 JSON body——判据必须比 buffer，
  // 不能看 `body.ok`（那是 JSON 信封才有的事）。
  check('反斜杠路径被归一化后正常读取', backslash.status === 200
    && backslash.headers['content-type'] === 'image/png'
    && backslash.buffer.equals(PNG_BYTES),
  `HTTP ${backslash.status} ${String(backslash.headers['content-type'] ?? '')}`)
}

// 符号链接：名字在 images/ 里，实体指向外面。只有 realpathSync 那道闸挡得住。
const outside = join(SCRATCH, 'secret.txt')
writeFileSync(outside, 'TOP-SECRET-CONTENT')
const linkPath = join(IMAGES, 'sneaky.png')
let linkMade = true
try {
  symlinkSync(outside, linkPath, 'file')
} catch {
  linkMade = false
}
if (linkMade) {
  const viaLink = await readImage('images/sneaky.png')
  const leakedSecret = viaLink.text.includes('TOP-SECRET-CONTENT')
  check('符号链接越界被拒且不吐字节', viaLink.body?.ok === false && !leakedSecret,
    `HTTP ${viaLink.status} code=${String(viaLink.body?.code ?? '')} leaked=${leakedSecret}`)
} else {
  // Windows 上普通用户可能建不了符号链接。跳过要说出来，不能默默算过。
  console.log('SKIP  符号链接越界 — 当前环境建不了 symlink（不算通过）')
}

// ---------------------------------------------------------------------------
// 6. 目录不是文件。
// ---------------------------------------------------------------------------

const dir = await readImage('images')
check('目录被拒', dir.body?.ok === false, `HTTP ${dir.status} ${String(dir.body?.code ?? '')}`)

// ---------------------------------------------------------------------------
// 7. 缺参数 / 不存在。
// ---------------------------------------------------------------------------

const missing = await readImage('images/nope.png')
check('不存在的图回 404 语义', missing.body?.ok === false, `HTTP ${missing.status} ${String(missing.body?.code ?? '')}`)
check('不存在的图回 JSON 而不是二进制', missing.body !== undefined)

const noPath = await request(port, `${imageUrl}`)
check('缺 path 回 JSON 错误', noPath.body?.ok === false, `HTTP ${noPath.status} ${String(noPath.body?.code ?? '')}`)

// ---------------------------------------------------------------------------
// 8. 超限拒绝，且不落半截文件。
// ---------------------------------------------------------------------------

const big = Buffer.alloc(MAX_DOC_BYTES + 4096, 0x61)
const tooBig = await upload('big.png', big)
check('超过 512 KB 被拒', tooBig.body?.ok === false, `HTTP ${tooBig.status} ${String(tooBig.body?.code ?? '')}`)
check('超限的文件没有落盘', statSync(join(IMAGES, 'big.png'), { throwIfNoEntry: false }) === undefined)

// ---------------------------------------------------------------------------
// 9. 方法不对是 405，不是静默成功。
// ---------------------------------------------------------------------------

const wrongMethod = await request(port, `${imageUrl}&path=images%2Fhero.png`, { method: 'POST' })
check('GET 路由拒绝 POST', wrongMethod.status === 405 || wrongMethod.body?.ok === false,
  `HTTP ${wrongMethod.status} ${String(wrongMethod.body?.code ?? '')}`)

const assetGet = await request(port, `${assetUrl}&name=x.png`, { method: 'GET' })
check('POST 路由拒绝 GET', assetGet.status === 405 || assetGet.body?.ok === false,
  `HTTP ${assetGet.status} ${String(assetGet.body?.code ?? '')}`)

// ---------------------------------------------------------------------------
// 收尾。
// ---------------------------------------------------------------------------

await booted.ctx.dispose?.()
rmSync(SCRATCH, { recursive: true, force: true })

const failed = checks.filter((entry) => !entry.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} passed`)
if (failed.length > 0) {
  console.log('FAILED:')
  for (const entry of failed) console.log(`  - ${entry.label}`)
  process.exitCode = 1
}
// 显式退出：FakeWebServer 的 keep-alive socket 有时不让事件循环空掉，
// 那样脚本跑完了却挂在那儿，管道（`| tail`）也一直不 flush。
process.exit(failed.length > 0 ? 1 : 0)
