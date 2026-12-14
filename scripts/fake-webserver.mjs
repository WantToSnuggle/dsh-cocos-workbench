/**
 * 验证脚本共用的宿主服务替身：`webServer`、`sessions`，加一个发真实 HTTP 的 `request()`，
 * 以及把它们装到一起的 `bootHost()`。
 *
 * 工作台路由是软依赖：`ctx.inject(['webServer'], …)` 给不出这个服务时一条路由都不注册，
 * 所以凡是想经 HTTP 触达插件的脚本都要先把它装上。这里只放「宿主有什么就模仿什么」的
 * 部分，业务断言留在各个脚本里。
 *
 * 访问校验模仿 DSH 0.3 起的契约：认证在**路由层**完成，注册时给 `auth`，未授权的请求
 * 在进 handler 之前就被拒。替身照此实现，于是「路由声明了 required」这件事是被真的执行
 * 的，而不只是被读出来。
 *
 * `webServer` 用真实的 `node:http` 而不是手搓的请求对象：回环闸门读的是
 * `req.socket.remoteAddress` 和 `req.headers.host`，手搓对象只会断言我自己的假设。
 *
 * 路由表放在模块级、按端口分键的 Map 里，而不是 `#private` 字段：Cordis 经 Proxy 交回
 * `ctx.get('webServer')`，方法里的 `this` 不是构造函数注册的那个实例。
 *
 * @module dsh-cocos-workbench/scripts/fake-webserver
 */

import { createServer } from 'node:http'

import { Context, Service } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { ToolRuntime } from '@deepseek-ai/dsh-tools'

const routeTables = new Map()
const registerCounts = new Map()

/**
 * 替身对「凭据」的判定：带这个头的请求算已认证。
 *
 * 真实宿主认的是登录 Cookie / API 凭据，验签逻辑归 `connection.authentication`；
 * 这里只需要一个能区分「有凭据」和「没凭据」的开关。
 */
const CREDENTIAL_HEADER = 'x-fake-peer'

/** 置为 401/403 时，替身像宿主一样直接拒掉每一条需要认证的路由。 */
let authRejection

export class FakeWebServer extends Service {
  constructor(ctx) {
    super(ctx, 'webServer')
    this.boundPort = 0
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
  }

  async [Service.init]() {
    await new Promise((done) => this.httpServer.listen(0, '127.0.0.1', done))
    this.boundPort = this.httpServer.address().port
    routeTables.set(this.boundPort, new Map())
    registerCounts.set(this.boundPort, new Map())
    // 销毁走 `ctx.effect` 的 disposer，监听套接字不会活过 fiber。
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
    // 宿主的 `WebServer.register` 对重复的 `(kind, path)` 直接抛——这里照抛，
    // 好让「同一路由注册了两次」在发请求之前就红。
    if (routes.has(route.path)) throw new Error(`duplicate route ${route.path}`)
    routes.set(route.path, { handler: route.handler, auth: route.auth })
    return () => {
      routes.delete(route.path)
    }
  }

  paths() {
    const routes = routeTables.get(this.boundPort)
    return routes === undefined ? [] : [...routes.keys()].sort()
  }

  /** 每条已注册路由声明的 `auth`，给「都声明了 required」这类断言用。 */
  authOf() {
    const routes = routeTables.get(this.boundPort)
    return routes === undefined ? {} : Object.fromEntries([...routes].map(([path, route]) => [path, route.auth]))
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

/**
 * 宿主 `sessions` 服务的替身：一张会话 id → 会话对象的表。
 *
 * 会话对象只带 `header`，因为路由只读 `header.cwd`——宿主的 `workingDirectory.get(session)`
 * 投影的也是它。不要在这里「顺手」多提供别的方法：替身要镜像真实表面，而不是方便的表面。
 */
export class FakeSessions extends Service {
  constructor(ctx, options = {}) {
    super(ctx, 'sessions')
    this.rows = new Map()
    for (const row of options.rows ?? []) this.add(row.id, row.cwd)
  }

  get(id) {
    return this.rows.get(id)
  }

  list() {
    return [...this.rows.values()]
  }

  /** 登记一个只带 `cwd` 的会话头。 */
  add(id, cwd) {
    this.rows.set(id, { id, header: { id, cwd } })
  }
}

/** One HTTP request with full control over method, headers and body. */
export async function request(port, path, options = {}) {
  const { request: httpRequest } = await import('node:http')
  // 没有超时的话，一个永不应答的路由会让验证脚本永远挂着——不报错，也不退出。
  const timeoutMs = options.timeoutMs ?? 60_000
  // 默认带凭据头：这些脚本断言的是路由自己的行为，不是宿主怎么认人。调用方给的
  // headers 是**叠加**的（Host 那几条要自己指定 host），`anonymous: true` 才是
  // 「这条请求没有凭据」。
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
      agent: false,
      timeout: timeoutMs,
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
      res.on('error', fail)
      res.on('aborted', () => fail(new Error(`response for ${options.method ?? 'GET'} ${path} was cut off`)))
    })
    call.on('timeout', () => {
      call.destroy(new Error(`${options.method ?? 'GET'} ${path} did not answer within ${timeoutMs}ms`))
    })
    call.on('error', fail)
    if (options.body !== undefined) call.write(options.body)
    call.end()
  })
}

/** A POST helper that stringifies the body the way the client will. */
export function post(port, path, payload) {
  return request(port, path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', [CREDENTIAL_HEADER]: 'owner' },
    body: JSON.stringify(payload),
  })
}

/**
 * 起一个带齐替身服务的上下文，并在其上加载插件。
 *
 * @param plugin - 插件模块（`../lib/index.js`）。
 * @param config - 写进插件那一行的 config；`enabled: true` 已含。
 * @param options - `sessions`：`FakeSessions` 的初始会话；`extraServices`：要在插件之前
 *   加载的其它服务类。
 */
export async function bootHost(plugin, config = {}, options = {}) {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  for (const service of options.extraServices ?? []) await ctx.plugin(service)
  const webServerFiber = await ctx.plugin(FakeWebServer)
  // 挂在 webServer 的 fiber 下，随它一起销毁（子 fiber 的 disposer 注册在父 fiber 上）。
  await webServerFiber.ctx.plugin(FakeSessions, options.sessions ?? {})
  const fiber = await ctx.plugin(plugin, { enabled: true, ...config })
  return { ctx, fiber, webServerFiber, port: ctx.get('webServer').port, sessions: ctx.get('sessions') }
}
