/**
 * Verification of the static preview server (`cocos_preview`).
 *
 * Four layers, all against the real build output of the test project:
 *
 *   A. pure functions — MIME lookup and byte-range parsing;
 *   B. the plugin — a real Cordis context, the real tool registry, and real HTTP
 *      requests against the served `build/web-mobile` directory: index.html,
 *      the SystemJS bundles under `src/`, the engine under `cocos-js/`, range
 *      requests on the 33 MB engine bundle, directory redirects, traversal
 *      attempts, 404/405/HEAD behaviour;
 *   C. the missing-build path — the exact error a caller sees before building;
 *   D. unload cleanup — the socket must be closed, not just dereferenced.
 *
 * Run with: npm run verify:preview
 */

import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { createServer } from 'node:net'
import { dirname, join, resolve, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { ToolRuntime } from '@deepseek-ai/dsh-tools'

import * as plugin from '../lib/index.js'
import { contentTypeFor, DEFAULT_MIME } from '../lib/preview/mime.js'
import { DEFAULT_PREVIEW_PORT, parseRange, PreviewServer } from '../lib/preview/server.js'
import { getPreviewManager, requirePreviewManager } from '../lib/preview/manager.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = resolve(HERE, '..')
const TEST_PROJECT = process.env.COCOS_TEST_PROJECT
  ?? 'E:\\A08_AIGC\\game\\OpenCocos\\test-projects\\HelloCocos'
const PLATFORM = process.env.COCOS_PREVIEW_PLATFORM ?? 'web-mobile'
const BUILD_ROOT = join(TEST_PROJECT, 'build', PLATFORM)

const checks = []
function check(label, ok, detail) {
  checks.push({ label, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail === undefined ? '' : ` — ${detail}`}`)
}

function textOf(result) {
  return result.content.map((block) => (block.type === 'text' ? block.text : `[${block.type}]`)).join('\n')
}

async function runTool(ctx, name, args, options = {}) {
  const startedAt = Date.now()
  const result = await ctx.tools.execute({
    callId: `verify-preview-${Math.random().toString(36).slice(2)}`,
    name,
    arguments: args,
    signal: AbortSignal.timeout(options.timeoutMs ?? 120_000),
  })
  return {
    result,
    text: textOf(result),
    isError: result.isError === true,
    elapsedMs: Date.now() - startedAt,
    value: JSON.parse(JSON.stringify(result.value ?? {})),
  }
}

/** `true` when nothing is listening on the port. */
function isPortFree(port) {
  return new Promise((resolveProbe) => {
    const probe = createServer()
    probe.unref()
    probe.once('error', () => resolveProbe(false))
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolveProbe(true)))
  })
}

/** Issue a raw request; redirects are never followed, so 301s stay observable. */
async function httpGet(url, options = {}) {
  const response = await fetch(url, {
    redirect: 'manual',
    ...(options.method === undefined ? {} : { method: options.method }),
    ...(options.headers === undefined ? {} : { headers: options.headers }),
  })
  const buffer = options.method === 'HEAD'
    ? Buffer.alloc(0)
    : Buffer.from(await response.arrayBuffer())
  return {
    status: response.status,
    headers: Object.fromEntries(response.headers.entries()),
    body: buffer,
    text: buffer.toString('utf8'),
  }
}

/** 一个带着指定 `Host` 的 GET：fetch 不让改这个头，所以走 `node:http`。 */
function requestWithHost(url, host) {
  return new Promise((resolveRequest, reject) => {
    const target = new URL(url)
    const request = httpRequest({
      host: target.hostname,
      port: target.port,
      path: target.pathname,
      method: 'GET',
      headers: { host },
    }, (response) => {
      const chunks = []
      response.on('data', (chunk) => chunks.push(chunk))
      response.on('end', () => {
        resolveRequest({ status: response.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') })
      })
      response.on('error', reject)
    })
    request.on('error', reject)
    request.end()
  })
}

// ============================================================ A. pure functions
console.log('\n--- A. MIME lookup and range parsing\n')

check('index.html is HTML', contentTypeFor('.html') === 'text/html; charset=utf-8', contentTypeFor('.html'))
check('the page file itself resolves too', contentTypeFor(join(BUILD_ROOT, 'index.html')) === 'text/html; charset=utf-8')
check('a SystemJS bundle is JavaScript', contentTypeFor('src/polyfills.bundle.js') === 'text/javascript; charset=utf-8', contentTypeFor('src/polyfills.bundle.js'))
check('.mjs is JavaScript', contentTypeFor('.mjs') === 'text/javascript; charset=utf-8')
check('.wasm is application/wasm', contentTypeFor('.wasm') === 'application/wasm', contentTypeFor('.wasm'))
check('.json is JSON', contentTypeFor('assets/main/config.json') === 'application/json; charset=utf-8')
check('.css is CSS', contentTypeFor('style.css') === 'text/css; charset=utf-8')
check('.png is image/png', contentTypeFor('assets/main/textures/a.png') === 'image/png')
check('.jpg and .jpeg agree', contentTypeFor('.jpg') === 'image/jpeg' && contentTypeFor('.jpeg') === 'image/jpeg')
check('.ttf is a font', contentTypeFor('.ttf') === 'font/ttf', contentTypeFor('.ttf'))
check('.bin falls back to octet-stream', contentTypeFor('.bin') === 'application/octet-stream')
check('an unknown extension is octet-stream', contentTypeFor('.qqq') === DEFAULT_MIME, contentTypeFor('.qqq'))
check('an extensionless path is octet-stream', contentTypeFor('Makefile') === DEFAULT_MIME)
check('uppercase extensions still match', contentTypeFor('.PNG') === 'image/png')

check('no Range header serves the whole file', parseRange(undefined, 100) === undefined)
check('an empty Range header is ignored', parseRange('   ', 100) === undefined)
check('a non-byte unit is ignored', parseRange('items=0-10', 100) === undefined)
check('bytes=0-9 is the first ten bytes', JSON.stringify(parseRange('bytes=0-9', 100)) === '{"start":0,"end":9}', JSON.stringify(parseRange('bytes=0-9', 100)))
check('an open-ended range runs to EOF', JSON.stringify(parseRange('bytes=90-', 100)) === '{"start":90,"end":99}')
check('a suffix range is the last N bytes', JSON.stringify(parseRange('bytes=-10', 100)) === '{"start":90,"end":99}', JSON.stringify(parseRange('bytes=-10', 100)))
check('a range past EOF is clamped', JSON.stringify(parseRange('bytes=90-500', 100)) === '{"start":90,"end":99}')
check('a start past EOF is invalid', parseRange('bytes=100-', 100) === 'invalid')
check('an inverted range is invalid', parseRange('bytes=50-10', 100) === 'invalid')
check('a zero-length suffix is invalid', parseRange('bytes=-0', 100) === 'invalid')

check('the test project has a web-mobile build to serve', existsSync(join(BUILD_ROOT, 'index.html')), BUILD_ROOT)

/**
 * Find the engine bundle to range-request, without assuming its content hash.
 *
 * A Cocos web build emits the engine as `cocos-js/_virtual_cc-<hash>.js`, where
 * `<hash>` is derived from the bundle's contents. Rebuilding the project changes
 * it, so a hardcoded name turns every range assertion red the first time anyone
 * rebuilds — the script would report a broken server when the server is fine.
 *
 * The hash suffix is also what makes this bundle the right one to test: it is by
 * far the largest file in the build (~24–34 MB), which is what proves the server
 * streams a range instead of reading the whole file into memory. So pick by
 * prefix, and when several candidates exist prefer the largest — that is the
 * real engine bundle rather than a small sibling chunk.
 *
 * @param buildRoot The served build directory.
 * @returns `{relative, bytes}` for the URL path and the file size, or null.
 */
function findEngineBundle(buildRoot) {
  const engineDir = join(buildRoot, 'cocos-js')
  let entries
  try {
    entries = readdirSync(engineDir, { withFileTypes: true })
  } catch {
    return null
  }
  const candidates = []
  for (const entry of entries) {
    if (!entry.isFile()) continue
    if (!entry.name.startsWith('_virtual_cc-') || !entry.name.endsWith('.js')) continue
    const absolute = join(engineDir, entry.name)
    let bytes
    try {
      bytes = statSync(absolute).size
    } catch {
      continue
    }
    candidates.push({ name: entry.name, bytes })
  }
  if (candidates.length === 0) return null
  candidates.sort((left, right) => right.bytes - left.bytes)
  const chosen = candidates[0]
  return { relative: `cocos-js/${chosen.name}`, bytes: chosen.bytes, count: candidates.length }
}

const engineBundle = findEngineBundle(BUILD_ROOT)
check('the engine bundle is discovered at run time, not by a hardcoded hash',
  engineBundle !== null,
  engineBundle === null ? `no _virtual_cc-*.js under ${join(BUILD_ROOT, 'cocos-js')}` : `${engineBundle.relative} (${engineBundle.bytes} bytes, ${engineBundle.count} candidate(s))`)

// The point of choosing this file is its size: a multi-megabyte body is what
// makes a ranged read meaningful. Guard against the assertion quietly degrading
// to a small chunk if the build layout ever changes.
check('the discovered bundle is large enough to prove streaming',
  engineBundle !== null && engineBundle.bytes > 1_000_000,
  engineBundle === null ? 'none' : `${engineBundle.bytes} bytes`)

// ================================================ A2. document root normalisation
// The containment test compares the resolved candidate against the root. If the
// root were compared as written, a root spelled with a trailing separator, with
// mixed separators, or with a `..` segment would not be a textual prefix of the
// resolved candidate and a plainly-inside file would be refused. Each spelling
// below names the same directory, so all three must serve `index.html` and must
// still refuse an escape.
console.log('\n--- A2. an oddly spelled document root still contains what it names\n')

const rootSpellings = [
  ['trailing separator', `${BUILD_ROOT}${sep}`],
  ['mixed separators', `${BUILD_ROOT.replace(/\\/g, '/')}/`],
  // 按字面拼，不过 `join`：`join` 会把 `..` 规范化掉，这条就和没有 `..` 的原路径一模一样，
  // 用例看着在跑，其实什么也没测。
  ['dot-dot segment', `${BUILD_ROOT}${sep}..${sep}${PLATFORM}`],
]
for (const [label, root] of rootSpellings) {
  const server = new PreviewServer({ projectPath: TEST_PROJECT, platform: PLATFORM, root, port: 0 })
  let served
  let escaped
  let stopped
  try {
    await server.start()
    served = await httpGet(`${server.url}index.html`)
    // An encoded slash survives URL normalisation, so the escape really reaches
    // the server instead of being rewritten to `/package.json` by the client.
    escaped = await httpGet(`${server.url}..%2fpackage.json`)
  } finally {
    await server.stop()
    stopped = server.status().state === 'closed'
  }
  check(`a ${label} root still serves a file inside it`, served.status === 200 && served.text.includes('GameCanvas'), `${served.status} ${JSON.stringify(root)}`)
  check(`a ${label} root still refuses an escape`, escaped.status === 403 || escaped.status === 404, `${escaped.status} ${JSON.stringify(root)}`)
  check(`a ${label} root closes cleanly`, stopped === true)
}

// ============================================================== B. real server
console.log('\n--- B. the plugin serves the real build output\n')

const ctx = new Context()
await ctx.plugin(SystemPrompt)
await ctx.plugin(ToolRuntime)
const fiber = await ctx.plugin(plugin, { enabled: true, projectPath: TEST_PROJECT })

check('cocos_preview is registered', ctx.tools.get('cocos_preview') !== undefined)
check(
  'cocos_preview is visible to the model',
  ctx.tools.schemas().some((schema) => schema.name === 'cocos_preview'),
  ctx.tools.schemas().filter((schema) => schema.name.startsWith('cocos_')).map((schema) => schema.name).join(', '),
)

const started = await runTool(ctx, 'cocos_preview', { action: 'start', platform: PLATFORM })
check('start succeeds', started.isError === false && started.value.ok === true, started.text.split('\n')[0])
check('start returns a loopback URL', typeof started.value.url === 'string' && started.value.url.startsWith('http://127.0.0.1:') && started.value.url.endsWith('/'), started.value.url)
check('start returns the build dest', started.value.dest === `project://build/${PLATFORM}`, started.value.dest)
check('start reports the document root', started.value.root === BUILD_ROOT, started.value.root)
check('start reports a listening state', started.value.status === 'listening', started.value.status)
check('start reports a port', Number.isInteger(started.value.port) && started.value.port > 0, String(started.value.port))
check('start is fast (no build, just a socket)', started.elapsedMs < 5_000, `${started.elapsedMs}ms`)
check('the URL is rendered for the model', started.text.includes(started.value.url), started.text.split('\n')[0])

const base = started.value.url
const port = started.value.port

const indexResponse = await httpGet(base)
check('GET / is 200', indexResponse.status === 200, String(indexResponse.status))
check('GET / is HTML', indexResponse.headers['content-type'] === 'text/html; charset=utf-8', indexResponse.headers['content-type'])
check('GET / is the real index.html', indexResponse.text.includes('Cocos Creator | HelloCocos') && indexResponse.text.includes('System.import(\'./index.js\')'), `${indexResponse.body.length} bytes`)
check('index.html advertises its length', indexResponse.headers['content-length'] === String(indexResponse.body.length), indexResponse.headers['content-length'])
check('the preview is never cached', (indexResponse.headers['cache-control'] ?? '').includes('no-store'), indexResponse.headers['cache-control'])
check('sniffing is disabled', indexResponse.headers['x-content-type-options'] === 'nosniff')

// DNS 重绑定：一个把别人的域名解析到 127.0.0.1 的页面读不到 /__device/*（那边认 Host），
// 但以前读得走构建产物本身。静态路径现在也认 Host，而且只认 Host：iframe、<img>、
// <script> 加载静态资源时都可能带着别的 Origin，那不是攻击。
const foreignHost = await requestWithHost(base, 'evil.example:7456')
check(
  'a static request whose Host names another server is refused',
  foreignHost.status === 403 && /Host/.test(foreignHost.text) && !foreignHost.text.includes('Cocos Creator'),
  `${foreignHost.status} ${foreignHost.text.trim()}`,
)
const ownHost = await requestWithHost(base, `127.0.0.1:${port}`)
check(
  'a static request naming the server itself is served',
  ownHost.status === 200 && ownHost.text.includes('Cocos Creator'),
  String(ownHost.status),
)
const localName = await requestWithHost(base, `localhost:${port}`)
check('localhost is an accepted Host for a loopback listener', localName.status === 200, String(localName.status))

// The four resource classes a web-mobile build actually loads.
const styleResponse = await httpGet(`${base}style.css`)
check('style.css is served as CSS', styleResponse.status === 200 && styleResponse.headers['content-type'] === 'text/css; charset=utf-8', `${styleResponse.status} ${styleResponse.headers['content-type']}`)
check('style.css content is real', styleResponse.text.includes('#GameDiv') || styleResponse.text.includes('body'), `${styleResponse.body.length} bytes`)

const polyfills = await httpGet(`${base}src/polyfills.bundle.js`)
check('a src/ bundle is served as JavaScript', polyfills.status === 200 && polyfills.headers['content-type'] === 'text/javascript; charset=utf-8', `${polyfills.status} ${polyfills.headers['content-type']}`)
check('the src/ bundle has content', polyfills.body.length > 1_000, `${polyfills.body.length} bytes`)

const importMap = await httpGet(`${base}src/import-map.json`)
check('the SystemJS import map is served as JSON', importMap.status === 200 && importMap.headers['content-type'] === 'application/json; charset=utf-8', `${importMap.status} ${importMap.headers['content-type']}`)
check('the import map parses', (() => { try { JSON.parse(importMap.text); return true } catch { return false } })(), `${importMap.body.length} bytes`)

const appJs = await httpGet(`${base}application.js`)
check('application.js is served', appJs.status === 200 && appJs.text.includes('Application'), `${appJs.body.length} bytes`)

// The engine bundle is ~24-34 MB: this is the request that proves streaming and
// range support rather than a whole-file read into memory. The file name carries
// a content hash that changes on every rebuild, so it is discovered above.
const enginePath = engineBundle?.relative ?? ''
const engineResponse = await httpGet(`${base}${enginePath}`, {
  headers: { Range: 'bytes=0-1023' },
})
check('a ranged request on the engine bundle is 206', engineResponse.status === 206, `${engineResponse.status} ${enginePath}`)
check('the range response is exactly 1024 bytes', engineResponse.body.length === 1_024, `${engineResponse.body.length} bytes`)
check('the range response declares its span', /^bytes 0-1023\/\d+$/.test(engineResponse.headers['content-range'] ?? ''), engineResponse.headers['content-range'])
check('the engine bundle is served as JavaScript', engineResponse.headers['content-type'] === 'text/javascript; charset=utf-8', engineResponse.headers['content-type'])
check('ranges are advertised', engineResponse.headers['accept-ranges'] === 'bytes', engineResponse.headers['accept-ranges'])

const unsatisfiable = await httpGet(`${base}${enginePath}`, {
  headers: { Range: 'bytes=999999999-' },
})
check('an unsatisfiable range is 416', unsatisfiable.status === 416, String(unsatisfiable.status))

// An asset bundle JSON lives three levels deep; relative references inside the
// page must keep working, which is what the trailing-slash redirect protects.
const nestedAsset = await httpGet(`${base}assets/internal/import/02/0289935b6.json`)
check('a nested asset bundle is served as JSON', nestedAsset.status === 200 && nestedAsset.headers['content-type'] === 'application/json; charset=utf-8', `${nestedAsset.status} ${nestedAsset.body.length} bytes`)

const directoryRedirect = await httpGet(`${base}assets`)
check('a directory without a slash redirects', directoryRedirect.status === 301, String(directoryRedirect.status))
check('the redirect keeps the directory and adds a slash', directoryRedirect.headers.location === '/assets/', directoryRedirect.headers.location)

const nestedRedirect = await httpGet(`${base}assets/internal`)
check('a nested directory redirects with its full path', nestedRedirect.status === 301 && nestedRedirect.headers.location === '/assets/internal/', nestedRedirect.headers.location)

const withSlash = await httpGet(`${base}assets/internal/`)
check('a directory with a slash but no index.html is 404', withSlash.status === 404, String(withSlash.status))

const headResponse = await httpGet(`${base}index.html`, { method: 'HEAD' })
check('HEAD returns the headers without a body', headResponse.status === 200 && headResponse.body.length === 0, `${headResponse.status} ${headResponse.body.length} bytes`)
check('HEAD still reports the length', headResponse.headers['content-length'] === indexResponse.headers['content-length'], headResponse.headers['content-length'])

const postResponse = await httpGet(`${base}index.html`, { method: 'POST' })
check('POST is refused as read-only', postResponse.status === 405, String(postResponse.status))
check('the refusal names the allowed methods', (postResponse.headers.allow ?? '') === 'GET, HEAD', postResponse.headers.allow)

const missing = await httpGet(`${base}does-not-exist.js`)
check('a missing file is 404', missing.status === 404, String(missing.status))

// Traversal, in every shape a browser or an attacker can produce.
const traversals = [
  ['/../package.json', 'dot-dot'],
  ['/..%2fpackage.json', 'encoded slash'],
  ['/%2e%2e/package.json', 'encoded dots'],
  ['/%2e%2e%2fpackage.json', 'encoded dot-dot-slash'],
  ['/assets/../../package.json', 'nested dot-dot'],
  ['/..\\package.json', 'backslash'],
  ['/%2e%2e%5cpackage.json', 'encoded backslash'],
  ['/....//package.json', 'double dots trick'],
  ['/index.html%00.png', 'NUL byte'],
  ['/C:/Windows/win.ini', 'drive-absolute'],
  ['//server/share/x', 'UNC'],
]
for (const [path, label] of traversals) {
  const response = await httpGet(`${base.slice(0, -1)}${path}`)
  const refused = response.status === 403 || response.status === 404 || response.status === 400
  const leaked = response.text.includes('"name"') && response.text.includes('HelloCocos')
  check(`traversal refused: ${label}`, refused && !leaked, `${response.status} ${JSON.stringify(path)}`)
}

// Idempotent start: a second start must reuse the same server, not leak a port.
const second = await runTool(ctx, 'cocos_preview', { action: 'start', platform: PLATFORM })
check('a second start reuses the running server', second.value.url === base && second.value.port === port, second.value.url)

// An explicit port is honoured. A running server is reused by design, so stop first.
await runTool(ctx, 'cocos_preview', { action: 'stop', platform: PLATFORM })
check('stop closes the running server', (await httpGet(base).then(() => 'open', () => 'closed')) === 'closed', base)
check('the default port is free after stop', await isPortFree(port), `port ${port}`)

const explicitPort = await (async () => {
  const probe = createServer()
  const free = await new Promise((resolveProbe) => {
    probe.once('error', () => resolveProbe(undefined))
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address()
      probe.close(() => resolveProbe(address.port))
    })
  })
  return free
})()
const explicit = await runTool(ctx, 'cocos_preview', { action: 'start', platform: PLATFORM, port: explicitPort })
check('an explicit port is honoured', explicit.value.port === explicitPort, `${explicit.value.port} (asked ${explicitPort})`)
check('the explicit port is not the default port', explicit.value.port !== port, `${explicit.value.port} vs ${port}`)
check('the explicit-port server answers', (await httpGet(explicit.value.url)).status === 200)
await runTool(ctx, 'cocos_preview', { action: 'stop', platform: PLATFORM })
check('stop closes every server for the platform', (await httpGet(explicit.value.url).then(() => 'open', () => 'closed')) === 'closed')

const statusAfterStop = await runTool(ctx, 'cocos_preview', { action: 'status' })
check('status reports nothing running after stop', statusAfterStop.value.status === 'idle' && statusAfterStop.value.previews.length === 0, statusAfterStop.text)
check('the explicit port is free again', await isPortFree(explicitPort), `port ${explicitPort}`)

// Restart works after a stop.
const restarted = await runTool(ctx, 'cocos_preview', { action: 'start', platform: PLATFORM })
check('preview restarts after being stopped', restarted.value.status === 'listening' && (await httpGet(restarted.value.url)).status === 200, restarted.value.url)

const runningStatus = await runTool(ctx, 'cocos_preview', { action: 'status' })
check('status lists the running server', runningStatus.value.previews.length === 1 && runningStatus.value.previews[0].url === restarted.value.url, runningStatus.text.split('\n')[0])
check('status counts the requests a fresh server served', runningStatus.value.previews[0].requests >= 1, String(runningStatus.value.previews[0].requests))
await httpGet(`${restarted.value.url}style.css`)
const statusAfterHit = await runTool(ctx, 'cocos_preview', { action: 'status' })
check('status counts requests as they arrive', statusAfterHit.value.previews[0].requests === runningStatus.value.previews[0].requests + 1, `${runningStatus.value.previews[0].requests} -> ${statusAfterHit.value.previews[0].requests}`)
check('status reports bytes served', statusAfterHit.value.previews[0].bytesServed > 1_000, String(statusAfterHit.value.previews[0].bytesServed))

// ========================================================= C. missing build
console.log('\n--- C. a project without a build fails clearly\n')

const NO_BUILD_PLATFORM = 'windows'
const noBuild = await runTool(ctx, 'cocos_preview', { action: 'start', platform: NO_BUILD_PLATFORM })
check('a missing build output is rejected, not served', noBuild.value.ok === false && noBuild.isError === false, noBuild.text)
check('the rejection names the missing directory', noBuild.text.includes(join(BUILD_ROOT, '..', NO_BUILD_PLATFORM)) || noBuild.text.includes(`build${process.platform === 'win32' ? '\\' : '/'}${NO_BUILD_PLATFORM}`), noBuild.text.split('\n')[0])
check('the rejection tells the caller to build first', /cocos_build/.test(noBuild.text), noBuild.text.split('\n')[0])
check('the rejection reports the code', noBuild.value.reason?.includes('No build output') === true, noBuild.value.reason)

const unknownPlatform = await runTool(ctx, 'cocos_preview', { action: 'start', platform: 'nope-not-a-platform' })
check('an unknown platform is rejected the same way', unknownPlatform.value.ok === false && unknownPlatform.text.includes('No build output'), unknownPlatform.text.split('\n')[0])

const noProject = await runTool(ctx, 'cocos_preview', { action: 'start', platform: PLATFORM, project: 'Z:\\nope\\nope' })
check('a nonexistent project is rejected', noProject.value.ok === false && /does not exist/i.test(noProject.text), noProject.text.split('\n')[0])

const badPort = await runTool(ctx, 'cocos_preview', { action: 'start', platform: PLATFORM, port: 99_999 })
check('an out-of-range port is rejected', badPort.value.ok === false && /port/i.test(badPort.text), badPort.text.split('\n')[0])

const badStop = await runTool(ctx, 'cocos_preview', { action: 'stop', platform: NO_BUILD_PLATFORM })
check('stopping a platform that was never served is a harmless no-op', badStop.value.ok === true && /No preview was running/.test(badStop.text), badStop.text)

// ============================================================ D. unload cleanup
console.log('\n--- D. unload closes the socket\n')

const liveUrl = restarted.value.url
const livePort = restarted.value.port
check('the server is reachable before unload', (await httpGet(liveUrl)).status === 200, liveUrl)

await fiber.dispose()
check('dispose unregisters cocos_preview', ctx.tools.get('cocos_preview') === undefined)
check('dispose removes the preview manager', getPreviewManager() === undefined)
check('the port is free after unload', await isPortFree(livePort), `port ${livePort}`)
check(
  'the served URL no longer answers',
  await httpGet(liveUrl).then(() => false, () => true),
  liveUrl,
)
check(
  'the manager refuses to start once unloaded',
  (() => {
    try {
      requirePreviewManager()
      return false
    } catch (error) {
      return error?.code === 'preview.unavailable'
    }
  })(),
  'requirePreviewManager throws preview.unavailable',
)

// ===================================== E. the discovery is not a lucky guess
console.log('\n--- E. discovery works on a bundle name this build never had\n')

// Section A already proved the real build is discovered. That would still pass
// if the prefix happened to match a single known file, so this section builds a
// throwaway build whose hash the script has never seen. A hardcoded name cannot
// find it; the run-time discovery must.
const scratchRoot = join(tmpdir(), `dsh-cocos-workbench-preview-${process.pid}-${Date.now()}`)
const scratchEngineDir = join(scratchRoot, 'cocos-js')
const scratchHash = 'Zz9UnseenHash'
try {
  mkdirSync(scratchEngineDir, { recursive: true })
  writeFileSync(join(scratchEngineDir, `_virtual_cc-${scratchHash}.js`), 'x'.repeat(1_200_000))
  writeFileSync(join(scratchEngineDir, 'small-chunk.js'), 'tiny')
  const scratch = findEngineBundle(scratchRoot)
  check('a bundle with an unknown hash is still discovered', scratch?.relative === `cocos-js/_virtual_cc-${scratchHash}.js`, String(scratch?.relative))
  check('the discovered scratch bundle reports its real size', scratch?.bytes === 1_200_000, String(scratch?.bytes))
  check('a file outside the _virtual_cc- prefix is not counted', scratch?.count === 1, String(scratch?.count))
  const emptyRoot = join(scratchRoot, 'empty')
  mkdirSync(join(emptyRoot, 'cocos-js'), { recursive: true })
  check('a build with no engine bundle reports null rather than guessing', findEngineBundle(emptyRoot) === null)
} finally {
  rmSync(scratchRoot, { recursive: true, force: true })
}
check('the scratch directory is cleaned up', existsSync(scratchRoot) === false, scratchRoot)

const failed = checks.filter((entry) => !entry.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`)
if (failed.length > 0) {
  console.error('FAILED:', failed.map((entry) => entry.label).join('; '))
  process.exitCode = 1
}
