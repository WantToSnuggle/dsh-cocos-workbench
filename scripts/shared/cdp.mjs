/**
 * 验证脚本共用的最小 CDP 客户端：一条 socket、扁平会话、每个命令一个 Promise，外加事件订阅。
 *
 * 各脚本里原先那几份副本的差别只有一处，但那一处会让脚本挂死：socket 一旦关闭或出错，
 * 这里会让所有还没回话的命令立即以错误结束，每个命令另带超时。原来的写法在浏览器掉线后
 * 把 Promise 永远悬着，`finally` 里的 kill 也执行不到，脚本不报错也不退出。
 *
 * @module dsh-cocos-workbench/scripts/shared/cdp
 */

/** 一条命令默认等多久；超过它多半是页面已经不响应了。 */
const DEFAULT_COMMAND_TIMEOUT_MS = 60_000

export class Cdp {
  #socket
  #nextId = 1
  #pending = new Map()
  /** 事件订阅：方法名 → 监听器列表。 */
  #listeners = new Map()
  #commandTimeoutMs
  /** socket 关闭或出错后记下原因；之后的命令直接拒绝。 */
  #gone = null

  constructor(socket, { commandTimeoutMs = DEFAULT_COMMAND_TIMEOUT_MS } = {}) {
    this.#socket = socket
    this.#commandTimeoutMs = commandTimeoutMs
    socket.addEventListener('message', (event) => {
      let payload
      try {
        payload = JSON.parse(typeof event.data === 'string' ? event.data : event.data.toString())
      } catch {
        return
      }
      if (payload.id === undefined) {
        // 不带 id 的是事件（控制台输出、页面异常、日志），按方法名送给订阅者；没人订阅的就丢掉。
        if (typeof payload.method === 'string') {
          // 复制一份再遍历：监听器可以在回调里取消订阅。
          for (const listener of [...(this.#listeners.get(payload.method) ?? [])]) listener(payload.params ?? {})
        }
        return
      }
      const entry = this.#pending.get(payload.id)
      if (entry === undefined) return
      this.#pending.delete(payload.id)
      clearTimeout(entry.timer)
      if (payload.error !== undefined) entry.reject(new Error(payload.error.message))
      else entry.resolve(payload.result)
    })
    const drop = (reason) => {
      if (this.#gone !== null) return
      this.#gone = reason
      for (const [id, entry] of this.#pending) {
        this.#pending.delete(id)
        clearTimeout(entry.timer)
        entry.reject(new Error(`CDP socket ${reason} before "${entry.method}" answered`))
      }
    }
    socket.addEventListener('close', () => drop('closed'), { once: true })
    socket.addEventListener('error', () => drop('errored'), { once: true })
  }

  /** 连到一个 DevTools 地址（浏览器级，或某个页面的 webSocketDebuggerUrl）。 */
  static async attach(wsUrl, options) {
    const socket = new WebSocket(wsUrl)
    await new Promise((done, fail) => {
      socket.addEventListener('open', done, { once: true })
      socket.addEventListener('error', () => fail(new Error(`CDP socket failed: ${wsUrl}`)), { once: true })
    })
    return new Cdp(socket, options)
  }

  /**
   * 订阅一个 CDP 事件（`Runtime.consoleAPICalled`、`Runtime.exceptionThrown`、`Log.entryAdded` ……）。
   *
   * @param {string} method - 事件名。
   * @param {(params: object) => void} listener - 收到该事件时调用，参数是消息里的 `params`。
   * @returns {() => void} 取消订阅。
   */
  on(method, listener) {
    const list = this.#listeners.get(method) ?? []
    list.push(listener)
    this.#listeners.set(method, list)
    return () => {
      const current = this.#listeners.get(method)
      if (current === undefined) return
      const at = current.indexOf(listener)
      if (at !== -1) current.splice(at, 1)
    }
  }

  /**
   * 发一条命令。socket 已经没了就立即拒绝，而不是把帧丢进一个不会再回话的连接。
   *
   * @param {string} method - CDP 方法名。
   * @param {object} params - 参数。
   * @param {string} [sessionId] - 扁平会话的 id；浏览器级命令不传。
   */
  send(method, params = {}, sessionId) {
    if (this.#gone !== null) {
      return Promise.reject(new Error(`CDP socket ${this.#gone}; "${method}" was not sent`))
    }
    const id = this.#nextId++
    const promise = new Promise((done, fail) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id)
        fail(new Error(`CDP command timed out after ${this.#commandTimeoutMs}ms: ${method}`))
      }, this.#commandTimeoutMs)
      this.#pending.set(id, { resolve: done, reject: fail, method, timer })
    })
    // 不吞掉 Promise 的拒绝：调用方 await 到它时才处理。
    promise.catch(() => {})
    const frame = sessionId === undefined ? { id, method, params } : { id, method, params, sessionId }
    try {
      this.#socket.send(JSON.stringify(frame))
    } catch (error) {
      const entry = this.#pending.get(id)
      if (entry !== undefined) {
        this.#pending.delete(id)
        clearTimeout(entry.timer)
        entry.reject(new Error(`CDP send failed (${method}): ${error instanceof Error ? error.message : String(error)}`))
      }
    }
    return promise
  }

  /** 在页面里求值并返回结果；页面里抛了异常就在这里抛错。 */
  async evaluate(sessionId, expression) {
    const result = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    }, sessionId)
    if (result.exceptionDetails !== undefined) {
      const description = result.exceptionDetails.exception?.description
      throw new Error(description ?? result.exceptionDetails.text ?? 'evaluate threw')
    }
    return result.result.value
  }

  /** 不带会话的求值（直接连到某个页面时用）。 */
  eval(expression) {
    return this.evaluate(undefined, expression)
  }

  /** 还有没有命令在等回话。 */
  get pendingCount() {
    return this.#pending.size
  }

  close() {
    try {
      this.#socket.close()
    } catch {
      /* 已经关了 */
    }
  }
}

/**
 * 把地址里的访问令牌抹掉再写进日志。GUI 的 `?token=` 与设备页的 `?k=` 都只在内存里用，
 * 不该出现在控制台、`report.json` 或截图文件名里。
 *
 * @param {string} text - 可能带着令牌的地址或一段文本。
 */
export function redactSecrets(text) {
  return String(text).replace(/([?&#](?:token|k)=)[^\s&#'"]+/gi, '$1***')
}
