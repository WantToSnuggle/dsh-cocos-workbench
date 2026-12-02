/**
 * `cocos_fetch` 的验证。
 *
 * 用本地 HTTP 桩模拟几种线路：直连返回提示页、最快的镜像会中途断开、正常的镜像、
 * 返回 429 的镜像、大小不对的镜像。把工具的 `fetch` 换成改写到桩服务器的实现，镜像池
 * 换成这几个假前缀，安装根用 `DSH_DATA_ROOT` 指到临时目录——整个过程不碰真实网络。
 *
 * 证明的是：
 *   1. 地址规范化与文件头检查这两个纯函数；
 *   2. 直连不好时会去测镜像，测速通过的排前面；中途断开、提示页、429 被拒后自动换下一条，
 *      失败不留 `.part`；测速快但持续很慢的线路，下载中途也会被放弃；
 *   3. 期望大小不一致、dest 越界、非 GitHub 地址、缺参数都会被拒，且什么都不写；
 *   4. 直连够快、mirror=false、COCOS_FETCH_MIRROR=off 三种情况只走直连；
 *   5. 子目录模式按清单下载并逐个校验大小，重复调用跳过已就位的文件，`..` 路径被过滤；
 *   6. 调用方已取消时一个请求都不发；
 *   7. 信任链：可执行/归档/脚本类文件没有 `expectedSha256` 时只走直连，哈希不符被拒；
 *      流式写入超过期望大小或硬上限即中止；重定向逐跳复查，指向非允许主机的被拒；
 *      内网/环回地址不做镜像；子目录模式的清单固定走直连，每个文件按清单里的 git blob SHA-1 校验。
 *
 * 加 `--live` 会额外对真实 GitHub 跑一次单文件下载（约 94 MB，写到安装根的 `.staging/` 下，
 * 验证后删除），用来确认真实链路；默认不跑。按信任链，不带哈希的归档只走直连。
 *
 * 运行：npm run verify:fetch
 */

import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  BUILTIN_MIRRORS,
  createFetchTool,
  inspectHead,
  isProtectedDest,
  isPublicMirrorHost,
  normalizeGitHubUrl,
  parseMirrorIndex,
} from '../lib/tools/fetch-tools.js'
import { installRootPath, resetInstallRootCache } from '../lib/env/install-root.js'

const checks = []
function check(label, ok, detail) {
  checks.push({ label, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`)
}

const ZIP_HEAD = Buffer.from([0x50, 0x4b, 0x03, 0x04])
const KB = 1024
/** 以 zip 魔数开头、其余填充的字节串。 */
function zipBytes(count) {
  const body = Buffer.alloc(count, 0x41)
  ZIP_HEAD.copy(body, 0)
  return body
}

/** 一段字节的 SHA-256（小写十六进制），给 `expectedSha256` 用。 */
function sha256Hex(body) {
  return createHash('sha256').update(body).digest('hex')
}

/** git 对一个 blob 的 SHA-1：`"blob <size>\0"` 加内容，和 git/trees 清单里的 `sha` 同一口径。 */
function gitBlobSha(body) {
  return createHash('sha1').update(`blob ${body.length}\0`).update(body).digest('hex')
}

// ---------------------------------------------------------------------------
// 桩服务器
// ---------------------------------------------------------------------------

/** 收到的每一个请求：走的哪条线路、目标地址。 */
const hits = []
/** 直连的行为，按用例切换。 */
let directMode = 'html'
/** 子目录模式的清单，按用例切换。 */
let treeListing = null

const FILE_BODIES = new Map([
  ['/emscripten/a.d.ts', Buffer.from('declare x: number\n')],
  ['/emscripten/sub/b.wasm', zipBytes(2048)],
  ['/emscripten/bad.d.ts', Buffer.from('short!!')],
])

function respond(res, status, headers, body) {
  res.writeHead(status, headers)
  res.end(body)
}

/** raw 线路上一个路径的桩内容；清单之外的 `.d.ts` 一律给 a.d.ts 的内容，好让大小对得上。 */
function rawBody(path) {
  const key = path.slice(path.indexOf('/emscripten/'))
  return FILE_BODIES.get(key) ?? (key.endsWith('.d.ts') ? FILE_BODIES.get('/emscripten/a.d.ts') : Buffer.from(''))
}

const server = createServer((req, res) => {
  const target = new URL(req.url, 'http://stub').searchParams.get('url') ?? ''
  let route = ''
  let host = ''
  let path = ''
  try {
    const outer = new URL(target)
    if (['github.com', 'codeload.github.com', 'raw.githubusercontent.com', 'api.github.com'].includes(outer.hostname)) {
      // 直连：target 本身就是 GitHub 地址。
      route = 'direct'
      host = outer.hostname
      path = outer.pathname
    } else {
      // 镜像：线路是前缀的主机，内容按前缀后面那个 GitHub 地址的路径来定。
      route = outer.hostname
      const inner = new URL(target.replace(/^https?:\/\/[^/]+\//, ''))
      host = inner.hostname
      path = inner.pathname
    }
  } catch {
    route = ''
  }
  hits.push({ route, target })

  if (route === 'direct' && directMode === 'html') {
    respond(res, 200, { 'content-type': 'text/html; charset=utf-8' }, '<html>rate limited, use a mirror</html>')
    return
  }
  if (route === 'direct' && directMode === 'good') {
    const body = zipBytes(KB)
    respond(res, 200, { 'content-type': 'application/zip', 'content-length': String(body.length) }, body)
    return
  }
  // 清单只能从直连拿到：直连在 listing 模式下对 api.github.com 给真清单。
  if (route === 'direct' && directMode === 'listing' && host === 'api.github.com') {
    const body = Buffer.from(JSON.stringify(treeListing))
    respond(res, 200, { 'content-type': 'application/json', 'content-length': String(body.length) }, body)
    return
  }
  if (route === 'limited.test') {
    respond(res, 429, { 'content-type': 'text/plain' }, 'slow down')
    return
  }
  if (route === 'wrongsize.test') {
    const body = zipBytes(1000)
    respond(res, 200, { 'content-type': 'application/zip', 'content-length': String(body.length) }, body)
    return
  }
  if (route === 'truncate.test') {
    // 声明 200 KB + 4 KB，写到 100 KB 就断开连接：测速只读 64 KB，发现不了。
    const body = zipBytes(200 * KB)
    res.writeHead(200, { 'content-type': 'application/zip', 'content-length': String(body.length + 4 * KB) })
    res.write(body.subarray(0, 100 * KB))
    setTimeout(() => res.destroy(), 20)
    return
  }
  if (route === 'slow.test') {
    // 前 70 KB 一次给足（测速只看前 64 KB，会被它骗过），之后只以约 80 KB/s 持续写。
    res.writeHead(200, { 'content-type': 'application/zip', 'content-length': String(5 * 1024 * 1024) })
    res.write(zipBytes(70 * KB))
    const timer = setInterval(() => res.write(Buffer.alloc(2 * KB, 0x42)), 25)
    req.on('close', () => clearInterval(timer))
    return
  }
  if (route === 'ok.test') {
    let body = zipBytes(40 * KB)
    // 镜像对清单请求只会给出一份空清单：谁经镜像取清单，谁就下不到东西。
    if (host === 'api.github.com') body = Buffer.from(JSON.stringify({ tree: [], stub: 'mirror-listing' }))
    else if (host === 'raw.githubusercontent.com') body = rawBody(path)
    // 比 truncate.test 慢一点，测速排在它后面。
    setTimeout(() => {
      respond(res, 200, { 'content-type': host === 'api.github.com' ? 'application/json' : 'application/zip', 'content-length': String(body.length) }, body)
    }, 30)
    return
  }
  if (route === 'huge.test') {
    // 比 `expectedBytes` 大得多的一份正常响应：上限必须在写入途中就把它截住。
    const body = zipBytes(300 * KB)
    respond(res, 200, { 'content-type': 'application/zip', 'content-length': String(body.length) }, body)
    return
  }
  // 重定向用例。out 指向桩服务器自己的"内网"地址，不该被跟随；in 指回 GitHub，可以跟随；
  // loop 每一跳都回到自己，用来验证跳数上限。
  if (route === 'redirout.test') {
    respond(res, 302, { location: `http://127.0.0.1:${port}/secret?from=${route}` }, '')
    return
  }
  if (route === 'redirin.test') {
    respond(res, 302, { location: target.replace(/^https?:\/\/[^/]+\//, '') }, '')
    return
  }
  if (route === 'redirloop.test') {
    respond(res, 302, { location: target }, '')
    return
  }
  respond(res, 500, { 'content-type': 'text/plain' }, `unexpected route ${route}`)
})

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port

const realFetch = globalThis.fetch
/** 把任何地址都改写到桩服务器，其余选项（signal、headers）原样透传。 */
function stubFetch(input, init) {
  const target = typeof input === 'string' ? input : input.url
  return realFetch(`http://127.0.0.1:${port}/fetch?url=${encodeURIComponent(target)}`, init)
}

const MIRRORS = {
  truncate: 'https://truncate.test/',
  slow: 'https://slow.test/',
  ok: 'https://ok.test/',
  limited: 'https://limited.test/',
  wrongsize: 'https://wrongsize.test/',
  huge: 'https://huge.test/',
  redirout: 'https://redirout.test/',
  redirin: 'https://redirin.test/',
  redirloop: 'https://redirloop.test/',
}
const routesOf = (names) => names.map((name) => MIRRORS[name])
const exec = (signal = new AbortController().signal) => ({ signal })
const hitsOn = (name) => hits.filter((hit) => hit.route === name).length
/** 40 KB 那份桩内容的 SHA-256：单文件用例的 `expectedSha256`。 */
const SHA_40K = sha256Hex(zipBytes(40 * KB))
const ARCHIVE_URL = 'https://github.com/cocos/cocos4/archive/refs/tags/x.zip'

// ---------------------------------------------------------------------------
// 安装根指到临时目录
// ---------------------------------------------------------------------------

const scratch = mkdtempSync(join(tmpdir(), 'dsh-cocos-fetch-'))
const savedDataRoot = process.env.DSH_DATA_ROOT
const savedMirrorEnv = process.env.COCOS_FETCH_MIRROR
process.env.DSH_DATA_ROOT = join(scratch, 'layout')
resetInstallRootCache()
const root = installRootPath()
/** 真实用例（`--live`）写到真实安装根的落点；没跑就是 null，`finally` 据此清理。 */
let liveFile = null

try {
  // 1. 纯函数。
  check(
    'codeload 的 zip 地址被改写成镜像认识的 archive 地址',
    normalizeGitHubUrl('https://codeload.github.com/cocos/cocos4/zip/refs/tags/4.0.0-beta.3')
      === 'https://github.com/cocos/cocos4/archive/refs/tags/4.0.0-beta.3.zip',
    normalizeGitHubUrl('https://codeload.github.com/cocos/cocos4/zip/refs/tags/4.0.0-beta.3'),
  )
  check(
    'codeload 的 tar.gz 地址被改写成 .tar.gz',
    normalizeGitHubUrl('https://codeload.github.com/cocos/cocos-cli/legacy.tar.gz/refs/heads/main')
      === 'https://github.com/cocos/cocos-cli/archive/refs/heads/main.tar.gz',
  )
  check(
    'raw 与 api 地址原样通过',
    normalizeGitHubUrl('https://raw.githubusercontent.com/cocos/cocos-engine-external/v4.0.0-10/emscripten/a.d.ts') !== null
      && normalizeGitHubUrl('https://api.github.com/repos/cocos/cocos4/git/trees/v4.0.0-10?recursive=1') !== null,
  )
  check('http 地址被拒', normalizeGitHubUrl('http://github.com/a/b/archive/refs/heads/main.zip') === null)
  check('非 GitHub 主机被拒', normalizeGitHubUrl('https://example.com/a.zip') === null)
  check('codeload 下不认识的路径被拒', normalizeGitHubUrl('https://codeload.github.com/a/b/zipball/v1') === null)

  check('zip 魔数正确时通过', inspectHead(zipBytes(16), 'x.zip') === null)
  check('zip 魔数不对时拒绝', (inspectHead(Buffer.from('not a zip'), 'x.zip') ?? '').includes('zip'))
  check('gzip 魔数正确时通过', inspectHead(Buffer.from([0x1f, 0x8b, 0, 0]), 'x.tar.gz') === null)
  check('gzip 魔数不对时拒绝', inspectHead(zipBytes(4), 'x.tgz') !== null)
  check('HTML 页面无论扩展名都被拒绝', (inspectHead(Buffer.from('  <!DOCTYPE html><html>'), 'x.d.ts') ?? '').includes('HTML'))
  check('合法 JSON 通过', inspectHead(Buffer.from('{"tree":[]}'), 'x.json') === null)
  check('不是 JSON 的内容被拒绝', inspectHead(Buffer.from('rate limited'), 'x.json') !== null)

  const page = '<button><span class="min-w-0 break-all font-mono text-sm">https://gh-proxy.net/</span></button>'
    + '<span class="font-mono">https://ghfast.top</span><span class="font-mono">https://example.com</span>'
    + `<span class="font-mono">${BUILTIN_MIRRORS[0]}</span>`
  const parsed = parseMirrorIndex(page)
  check(
    '节点页解析：补全末尾斜杠，去掉示例地址、非镜像主机与内置已有的',
    JSON.stringify(parsed) === JSON.stringify(['https://gh-proxy.net/']),
    JSON.stringify(parsed),
  )

  // 1b. 信任链的纯函数部分。
  check(
    '内网、环回、链路本地地址不能做镜像',
    ['127.0.0.1', 'localhost', '10.0.0.5', '169.254.169.254', '[::1]', '192.168.1.2', '0.0.0.0'].every((host) => !isPublicMirrorHost(host)),
    ['127.0.0.1', 'localhost', '10.0.0.5', '169.254.169.254', '[::1]', '192.168.1.2', '0.0.0.0'].filter((host) => isPublicMirrorHost(host)).join(','),
  )
  check('公网域名与公网地址可以做镜像', isPublicMirrorHost('gh-proxy.net') && isPublicMirrorHost('8.8.8.8'))
  check(
    '节点页里的内网地址被丢弃',
    JSON.stringify(parseMirrorIndex(
      '<span class="font-mono">https://127.0.0.1/</span>'
      + '<span class="font-mono">https://gh-proxy.net/</span>'
      + '<span class="font-mono">https://169.254.169.254/latest/meta-data/</span>',
    )) === JSON.stringify(['https://gh-proxy.net/']),
  )
  check(
    '可执行、归档、脚本类扩展名受保护',
    ['a.zip', 'a.tar.gz', 'a.tgz', 'a.exe', 'a.dll', 'a.node', 'a.wasm', 'a.js', 'a.ts', 'a.ps1', '.d.ts'].every((name) => isProtectedDest(name)),
    ['a.zip', 'a.tar.gz', 'a.tgz', 'a.exe', 'a.dll', 'a.node', 'a.wasm', 'a.js', 'a.ts', 'a.ps1', '.d.ts'].filter((name) => !isProtectedDest(name)).join(','),
  )
  check('数据与文本文件不受保护', ['a.json', 'a.txt', 'a.png', 'a.md', 'a.bin', 'noext'].every((name) => !isProtectedDest(name)))

  // 2. 直连不好 → 测镜像 → 最快的截断被拒 → 正常的镜像成功。
  {
    directMode = 'html'
    hits.length = 0
    const tool = createFetchTool({ fetch: stubFetch, mirrors: routesOf(['truncate', 'ok', 'limited']) })
    const dest = join(root, '.staging', 'cocos4.zip')
    const result = await tool.execute(
      { url: 'https://codeload.github.com/cocos/cocos4/zip/refs/tags/4.0.0-beta.3', dest, expectedBytes: 40 * KB, expectedSha256: SHA_40K, timeoutMs: 8000 },
      exec(),
    )
    check('单文件：最终成功', result.ok === true, result.message)
    check('单文件：走的是正常的那条镜像', result.mirror === 'ok.test', String(result.mirror))
    check(
      '单文件：最快的镜像先被试、超出期望大小即被拒',
      result.attempts.length === 2 && result.attempts[0].mirror === 'truncate.test'
        && /size mismatch|terminated|fetch failed|socket/i.test(result.attempts[0].verdict),
      JSON.stringify(result.attempts),
    )
    check('单文件：字节与期望一致', existsSync(dest) && statSync(dest).size === 40 * KB && readFileSync(dest).equals(zipBytes(40 * KB)))
    check('单文件：没有留下 .part', !existsSync(`${dest}.part`))
    check('单文件：直连被改写成了 archive 地址', hits.some((hit) => hit.target === 'https://github.com/cocos/cocos4/archive/refs/tags/4.0.0-beta.3.zip'))
  }

  // 2b. 测速很快、持续很慢的线路：下载中途因太慢被放弃，换下一条。
  {
    directMode = 'html'
    const tool = createFetchTool({ fetch: stubFetch, mirrors: routesOf(['slow', 'ok']), slowAfterMs: 1000 })
    const dest = join(root, '.staging', 'slow-then-ok.zip')
    const started = Date.now()
    const result = await tool.execute(
      { url: 'https://github.com/cocos/cocos4/archive/refs/tags/x.zip', dest, expectedSha256: SHA_40K, timeoutMs: 8000 },
      exec(),
    )
    check('太慢的线路先被试、因速度太低被放弃', result.attempts.length === 2 && result.attempts[0].mirror === 'slow.test' && (result.attempts[0].verdict ?? '').includes('too slow'), JSON.stringify(result.attempts))
    check('放弃慢线路后下一条成功', result.ok === true && result.mirror === 'ok.test', result.message)
    check('放弃慢线路没有多等（1 秒判断 + 余量）', Date.now() - started < 3000, `${Date.now() - started}ms`)
    check('被放弃的线路没有留下 .part', !existsSync(`${dest}.part`))
  }

  // 3. 各种拒绝。
  {
    directMode = 'html'
    const tool = createFetchTool({ fetch: stubFetch, mirrors: routesOf(['wrongsize']) })
    const dest = join(root, '.staging', 'wrong.zip')
    const mismatch = await tool.execute(
      { url: 'https://github.com/cocos/cocos4/archive/refs/tags/x.zip', dest, expectedBytes: 999, expectedSha256: sha256Hex(zipBytes(1000)), timeoutMs: 8000 },
      exec(),
    )
    check('期望大小不一致时被拒', mismatch.ok === false && (mismatch.attempts[0]?.verdict ?? '').includes('size mismatch'), JSON.stringify(mismatch.attempts))
    check('被拒时目标文件不存在', !existsSync(dest) && !existsSync(`${dest}.part`))
    const right = await tool.execute(
      { url: 'https://github.com/cocos/cocos4/archive/refs/tags/x.zip', dest, expectedBytes: 1000, expectedSha256: sha256Hex(zipBytes(1000)), timeoutMs: 8000 },
      exec(),
    )
    check('负控：大小一致时同一校验通过', right.ok === true && right.mirror === 'wrongsize.test', right.message)

    const outside = join(scratch, 'outside.bin')
    const escaped = await tool.execute({ url: 'https://github.com/a/b/archive/refs/tags/x.zip', dest: outside, timeoutMs: 8000 }, exec())
    check('dest 在安装根之外时被拒', escaped.ok === false && escaped.message.includes('install root'), escaped.message)
    check('越界的目标没有被写', !existsSync(outside))

    const foreign = await tool.execute({ url: 'https://example.com/a.zip', dest: join(root, 'a.zip'), timeoutMs: 8000 }, exec())
    check('非 GitHub 地址被拒', foreign.ok === false && foreign.message.includes('Only GitHub URLs'), foreign.message)

    const relative = await tool.execute({ url: 'https://github.com/a/b/archive/refs/tags/x.zip', dest: 'a.zip', timeoutMs: 8000 }, exec())
    check('相对路径被拒', relative.ok === false && relative.message.includes('install root'), relative.message)

    const missing = await tool.execute({ url: 'https://github.com/a/b/archive/refs/tags/x.zip', timeoutMs: 8000 }, exec())
    check('缺 dest 时被拒', missing.ok === false && missing.message.includes('Pass either'), missing.message)
  }

  // 3b. 信任链：哈希、上限、重定向。
  {
    directMode = 'html'
    hits.length = 0
    const tool = createFetchTool({ fetch: stubFetch, mirrors: routesOf(['ok']) })

    // 归档没有哈希：只走直连，并且把原因说给模型听。
    const noHash = await tool.execute(
      { url: ARCHIVE_URL, dest: join(root, '.staging', 'nohash.zip'), expectedBytes: 40 * KB, timeoutMs: 8000 },
      exec(),
    )
    check(
      '归档没有 expectedSha256 时只试直连',
      noHash.ok === false && noHash.attempts.length === 1 && noHash.attempts[0]?.mirror === 'direct',
      JSON.stringify(noHash.attempts),
    )
    check('归档没有 expectedSha256 时说明原因', (noHash.message ?? '').includes('expectedSha256'), noHash.message)
    check('归档没有 expectedSha256 时一个镜像请求都没发', hitsOn('ok.test') === 0, `mirror hits=${hitsOn('ok.test')}`)

    // 哈希不符：这条线路被拒，什么都不落盘；哈希相符才成功。
    const hashed = join(root, '.staging', 'hashed.zip')
    const badHash = await tool.execute(
      { url: ARCHIVE_URL, dest: hashed, expectedBytes: 40 * KB, expectedSha256: '0'.repeat(64), timeoutMs: 8000 },
      exec(),
    )
    check(
      'expectedSha256 不符时被拒',
      badHash.ok === false && badHash.attempts.some((entry) => (entry.verdict ?? '').includes('sha256 mismatch')),
      JSON.stringify(badHash.attempts),
    )
    check('哈希不符时目标文件不存在', !existsSync(hashed) && !existsSync(`${hashed}.part`))
    const goodHash = await tool.execute(
      { url: ARCHIVE_URL, dest: hashed, expectedBytes: 40 * KB, expectedSha256: SHA_40K, timeoutMs: 8000 },
      exec(),
    )
    check('expectedSha256 一致时经镜像成功', goodHash.ok === true && goodHash.mirror === 'ok.test', goodHash.message)
    const malformed = await tool.execute(
      { url: ARCHIVE_URL, dest: hashed, expectedSha256: 'abc', timeoutMs: 8000 },
      exec(),
    )
    check('expectedSha256 不是 64 位十六进制时被拒', malformed.ok === false && (malformed.message ?? '').includes('expectedSha256'), malformed.message)

    // 上限：写入途中超过期望大小即中止；没有期望大小时受硬上限约束。
    const over = join(root, '.staging', 'over.zip')
    const capped = await createFetchTool({ fetch: stubFetch, mirrors: routesOf(['huge']) }).execute(
      { url: ARCHIVE_URL, dest: over, expectedBytes: 40 * KB, expectedSha256: SHA_40K, timeoutMs: 8000 },
      exec(),
    )
    check(
      '写入途中超过期望大小即中止',
      capped.ok === false && (capped.attempts[0]?.verdict ?? '').includes('size mismatch'),
      JSON.stringify(capped.attempts),
    )
    check('超限的线路没有留下文件', !existsSync(over) && !existsSync(`${over}.part`))
    // 上限按"读到的整块"计，一块最多一百多 KB；300 KB 的响应必须在远小于全文处停下。
    check('超限时读到的字节没有远超上限', (capped.attempts[0]?.bytes ?? Infinity) < 40 * KB + 256 * KB, String(capped.attempts[0]?.bytes))
    const hardCapped = await createFetchTool({ fetch: stubFetch, mirrors: routesOf(['huge']), maxBytes: 50 * KB }).execute(
      { url: ARCHIVE_URL, dest: over, expectedSha256: SHA_40K, timeoutMs: 8000 },
      exec(),
    )
    check(
      '没有 expectedBytes 时受硬上限约束',
      hardCapped.ok === false && (hardCapped.attempts[0]?.verdict ?? '').includes('size cap'),
      JSON.stringify(hardCapped.attempts),
    )

    // 重定向：逐跳复查。
    hits.length = 0
    const redirectedOut = await createFetchTool({ fetch: stubFetch, mirrors: routesOf(['redirout']) }).execute(
      { url: ARCHIVE_URL, dest: over, expectedBytes: 40 * KB, expectedSha256: SHA_40K, timeoutMs: 8000 },
      exec(),
    )
    check(
      '指向非允许主机的重定向被拒',
      redirectedOut.ok === false && /redirect/i.test(redirectedOut.attempts.at(-1)?.verdict ?? ''),
      JSON.stringify(redirectedOut.attempts),
    )
    check(
      '被拒的重定向目标没有被请求',
      !hits.some((hit) => hit.target.includes('/secret')),
      JSON.stringify(hits.filter((hit) => hit.target.includes('/secret'))),
    )
    const looped = await createFetchTool({ fetch: stubFetch, mirrors: routesOf(['redirloop']) }).execute(
      { url: ARCHIVE_URL, dest: over, expectedBytes: 40 * KB, expectedSha256: SHA_40K, timeoutMs: 8000 },
      exec(),
    )
    check(
      '重定向循环在跳数上限处停下',
      looped.ok === false && /redirect/i.test(looped.attempts.at(-1)?.verdict ?? ''),
      JSON.stringify(looped.attempts),
    )
    hits.length = 0
    const redirectedIn = await createFetchTool({ fetch: stubFetch, mirrors: routesOf(['redirin']) }).execute(
      { url: ARCHIVE_URL, dest: over, expectedBytes: 40 * KB, expectedSha256: SHA_40K, timeoutMs: 8000 },
      exec(),
    )
    check(
      '指回 GitHub 的重定向被跟随',
      redirectedIn.ok === false
        && !/redirect/i.test(redirectedIn.attempts.at(-1)?.verdict ?? '')
        && hits.some((hit) => hit.route === 'direct' && hit.target.startsWith('https://github.com/')),
      JSON.stringify(redirectedIn.attempts),
    )
    directMode = 'html'
  }

  // 4. 只走直连的三种情况。
  {
    directMode = 'good'
    hits.length = 0
    const tool = createFetchTool({ fetch: stubFetch, mirrors: routesOf(['ok']) })
    const fast = await tool.execute(
      { url: 'https://github.com/cocos/cocos4/archive/refs/tags/x.zip', dest: join(root, '.staging', 'fast.zip'), timeoutMs: 8000 },
      exec(),
    )
    check('直连够快时直接用直连', fast.ok === true && fast.mirror === 'direct' && fast.attempts.length === 1, JSON.stringify(fast.attempts))
    check('直连够快时不请求任何镜像', hitsOn('ok.test') === 0, `mirror hits=${hitsOn('ok.test')}`)

    directMode = 'html'
    hits.length = 0
    const forced = createFetchTool({ fetch: stubFetch, mirrors: routesOf(['ok']) })
    const direct = await forced.execute(
      { url: 'https://github.com/cocos/cocos4/archive/refs/tags/x.zip', dest: join(root, '.staging', 'forced.zip'), mirror: false, timeoutMs: 8000 },
      exec(),
    )
    check('mirror=false 时只试直连', direct.ok === false && direct.attempts.length === 1 && direct.attempts[0].mirror === 'direct', JSON.stringify(direct.attempts))
    check('mirror=false 时一个镜像请求都没发', hitsOn('ok.test') === 0, `mirror hits=${hitsOn('ok.test')}`)

    process.env.COCOS_FETCH_MIRROR = 'off'
    hits.length = 0
    const envOff = await createFetchTool({ fetch: stubFetch, mirrors: routesOf(['ok']) }).execute(
      { url: 'https://github.com/cocos/cocos4/archive/refs/tags/x.zip', dest: join(root, '.staging', 'env.zip'), timeoutMs: 8000 },
      exec(),
    )
    delete process.env.COCOS_FETCH_MIRROR
    check('COCOS_FETCH_MIRROR=off 时只试直连', envOff.ok === false && envOff.attempts.length === 1 && envOff.attempts[0].mirror === 'direct', JSON.stringify(envOff.attempts))
  }

  // 5. 调用方已取消：一个请求都不发。
  {
    hits.length = 0
    const controller = new AbortController()
    controller.abort()
    const cancelled = await createFetchTool({ fetch: stubFetch, mirrors: routesOf(['ok']) }).execute(
      { url: 'https://github.com/cocos/cocos4/archive/refs/tags/x.zip', dest: join(root, '.staging', 'never.zip'), timeoutMs: 8000 },
      exec(controller.signal),
    )
    check('已取消的调用返回失败', cancelled.ok === false, cancelled.message)
    check('已取消的调用没有发出任何请求', hits.length === 0, `hits=${hits.length}`)
    check('已取消的调用没有写文件', !existsSync(join(root, '.staging', 'never.zip')))
  }

  // 6. 子目录模式。
  {
    // 清单只能从直连拿；每个 blob 带上 git 的 SHA-1，下载后逐个校验。
    directMode = 'listing'
    const bodyA = FILE_BODIES.get('/emscripten/a.d.ts')
    const bodyB = FILE_BODIES.get('/emscripten/sub/b.wasm')
    const bodyBad = FILE_BODIES.get('/emscripten/bad.d.ts')
    treeListing = {
      sha: 'abc',
      truncated: false,
      tree: [
        { type: 'blob', path: 'emscripten/a.d.ts', size: bodyA.length, sha: gitBlobSha(bodyA) },
        { type: 'tree', path: 'emscripten/sub', size: 0 },
        { type: 'blob', path: 'emscripten/sub/b.wasm', size: 2048, sha: gitBlobSha(bodyB) },
        { type: 'blob', path: 'other/x.bin', size: 5, sha: 'f'.repeat(40) },
        { type: 'blob', path: 'emscripten/../escape.bin', size: 3, sha: 'e'.repeat(40) },
        { type: 'blob', path: 'emscripten/bad.d.ts', size: 999, sha: gitBlobSha(bodyBad) },
        // 大小对得上、哈希对不上：镜像完全可能给出同样大小的别的内容。
        { type: 'blob', path: 'emscripten/tampered.d.ts', size: bodyA.length, sha: '0'.repeat(40) },
        // 清单里缺 sha 的条目：没法校验，不下。
        { type: 'blob', path: 'emscripten/nosha.d.ts', size: bodyA.length },
      ],
    }
    hits.length = 0
    const tool = createFetchTool({ fetch: stubFetch, mirrors: routesOf(['ok']) })
    const destDir = join(root, 'engine-src', 'native', 'external')
    const first = await tool.execute(
      { tree: { repo: 'cocos/cocos-engine-external', ref: 'v4.0.0-10', prefix: '/emscripten/', destDir }, timeoutMs: 8000 },
      exec(),
    )
    check('子目录：两个大小一致的文件成功、三个不可信的失败', first.filesOk === 2 && first.filesFailed === 3 && first.ok === false, first.message)
    check(
      '子目录：大小相同但哈希不符的文件被拒且不落盘',
      first.files?.some((file) => file.path.endsWith('tampered.d.ts') && file.ok === false && (file.verdict ?? '').includes('sha'))
        && !existsSync(join(destDir, 'tampered.d.ts')),
      JSON.stringify(first.files),
    )
    check('子目录：清单里缺 sha 的条目被拒', first.files?.some((file) => file.path.endsWith('nosha.d.ts') && file.ok === false))
    check(
      '子目录：文件落在 destDir 下对应的相对路径',
      existsSync(join(destDir, 'a.d.ts')) && readFileSync(join(destDir, 'a.d.ts')).equals(FILE_BODIES.get('/emscripten/a.d.ts'))
        && existsSync(join(destDir, 'sub', 'b.wasm')) && statSync(join(destDir, 'sub', 'b.wasm')).size === 2048,
    )
    check('子目录：大小不对的文件没有落盘', !existsSync(join(destDir, 'bad.d.ts')) && !existsSync(join(destDir, 'bad.d.ts.part')))
    check('子目录：前缀之外的文件没有被下载', !existsSync(join(destDir, 'other')) && !hits.some((hit) => hit.target.includes('/other/')))
    check('子目录：.. 路径被过滤', !existsSync(join(destDir, '..', 'escape.bin')) && !existsSync(join(root, 'engine-src', 'native', 'escape.bin')))
    check(
      '子目录：清单走直连，镜像碰不到 api.github.com',
      first.mirror === 'direct'
        && hits.some((hit) => hit.route === 'direct' && hit.target.includes('api.github.com/repos/cocos/cocos-engine-external/git/trees/v4.0.0-10'))
        && !hits.some((hit) => hit.route === 'ok.test' && hit.target.includes('api.github.com')),
      JSON.stringify(hits.filter((hit) => hit.target.includes('api.github.com')).map((hit) => hit.route)),
    )
    check('子目录：清单里缺 sha 的文件没有发出请求', !hits.some((hit) => hit.target.endsWith('/emscripten/nosha.d.ts')))

    // 清单改对后再跑：b.wasm 已就位且哈希相符，不再下载；a.d.ts 在磁盘上被改成同样大小的
    // 别的内容，必须被识别出来重下；bad.d.ts 补齐。
    treeListing.tree = treeListing.tree.slice(0, 3).concat([
      { type: 'blob', path: 'emscripten/bad.d.ts', size: bodyBad.length, sha: gitBlobSha(bodyBad) },
    ])
    writeFileSync(join(destDir, 'a.d.ts'), Buffer.alloc(bodyA.length, 0x5a))
    hits.length = 0
    const second = await tool.execute(
      { tree: { repo: 'cocos/cocos-engine-external', ref: 'v4.0.0-10', prefix: 'emscripten', destDir }, timeoutMs: 8000 },
      exec(),
    )
    check('子目录：重复调用补齐缺失的文件', second.ok === true && second.filesOk === 3 && second.filesFailed === 0, second.message)
    check(
      '子目录：已就位且哈希相符的文件标记为 existing 且不再请求',
      second.files?.filter((file) => file.mirror === 'existing').length === 1
        && !hits.some((hit) => hit.target.endsWith('/emscripten/sub/b.wasm')),
      JSON.stringify((second.files ?? []).map((file) => [file.path.split(/[\\/]/).pop(), file.mirror])),
    )
    check(
      '子目录：磁盘上大小相同但内容不符的文件被重新下载',
      readFileSync(join(destDir, 'a.d.ts')).equals(bodyA)
        && second.files?.some((file) => file.path.endsWith('a.d.ts') && file.mirror === 'ok.test'),
    )

    const narrowed = await tool.execute(
      { tree: { repo: 'a/b', ref: 'main', prefix: '../x', destDir }, timeoutMs: 8000 },
      exec(),
    )
    check('子目录：prefix 含 .. 时被拒', narrowed.ok === false, narrowed.message)
    const badRepo = await tool.execute(
      { tree: { repo: 'not a repo', ref: 'main', prefix: 'x', destDir }, timeoutMs: 8000 },
      exec(),
    )
    check('子目录：repo 不是 owner/name 时被拒', badRepo.ok === false, badRepo.message)
    const outsideDir = await tool.execute(
      { tree: { repo: 'a/b', ref: 'main', prefix: 'x', destDir: join(scratch, 'outside-tree') }, timeoutMs: 8000 },
      exec(),
    )
    check('子目录：destDir 在安装根之外时被拒', outsideDir.ok === false && outsideDir.message.includes('install root'), outsideDir.message)
  }

  // 7. 真实链路（可选）。
  if (process.argv.includes('--live')) {
    resetInstallRootCache()
    delete process.env.DSH_DATA_ROOT
    resetInstallRootCache()
    const liveRoot = installRootPath()
    liveFile = join(liveRoot, '.staging', 'verify-live-cocos4.zip')
    const started = Date.now()
    const live = await createFetchTool().execute(
      {
        url: 'https://codeload.github.com/cocos/cocos4/zip/refs/tags/4.0.0-beta.3',
        dest: liveFile,
        expectedBytes: 93786346,
        timeoutMs: 300000,
      },
      exec(),
    )
    const seconds = ((Date.now() - started) / 1000).toFixed(1)
    check(`真实网络：94 MB 归档下载并校验通过（${seconds}s）`, live.ok === true, live.message)
  } else {
    console.log('SKIP  真实网络用例（加 --live 才跑）')
  }
} finally {
  // 真实用例的落点在真实安装根下，成败都要清掉，失败留下的 .part 也一并删。
  if (liveFile !== null) {
    rmSync(liveFile, { force: true })
    rmSync(`${liveFile}.part`, { force: true })
  }
  await new Promise((resolve) => server.close(resolve))
  if (savedDataRoot === undefined) delete process.env.DSH_DATA_ROOT
  else process.env.DSH_DATA_ROOT = savedDataRoot
  if (savedMirrorEnv === undefined) delete process.env.COCOS_FETCH_MIRROR
  else process.env.COCOS_FETCH_MIRROR = savedMirrorEnv
  resetInstallRootCache()
  rmSync(scratch, { recursive: true, force: true })
}

// 汇总。
const failed = checks.filter((entry) => !entry.ok)
console.log('')
console.log(`${checks.length - failed.length}/${checks.length} checks passed`)
if (failed.length > 0) {
  console.log('')
  for (const entry of failed) console.log(`FAILED: ${entry.label}${entry.detail ? ` — ${entry.detail}` : ''}`)
  process.exitCode = 1
}
