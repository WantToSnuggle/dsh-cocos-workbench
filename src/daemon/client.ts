/**
 * Minimal JSON-RPC 2.0 client for the Cocos MCP server.
 *
 * Transport facts established by probing the real server (`cocos-cli` 0.2.0-beta.2):
 *
 * - Endpoint is `POST http://127.0.0.1:<port>/mcp`; `GET /mcp` answers 405.
 * - The `Accept` header **must** list both `application/json` and
 *   `text/event-stream`, otherwise the server replies 406 with
 *   `Not Acceptable: Client must accept both application/json and text/event-stream`.
 * - The server is **stateless**: no `mcp-session-id` header is issued, and both
 *   `tools/list` and `tools/call` succeed without a prior `initialize`. The
 *   handshake is still performed once per daemon so a future stateful server
 *   keeps working, and so readiness has a positive signal.
 * - Tool results arrive as `{ content: [{type:'text',text}], structuredContent,
 *   isError }` where `text` is itself the JSON of `{ result: { code, data, reason? } }`.
 * - Argument validation failures are JSON-RPC errors with `code: -32602` whose
 *   `message` embeds the serialised zod issue array. That text is passed through
 *   untouched — it is what tells the model which argument was wrong.
 *
 * @module dsh-cocos-workbench/daemon/client
 */

import { readFileSync } from 'node:fs'

import { McpHttpError, McpRpcError, McpTimeoutError, McpTransportError } from './errors.js'
import type { McpToolInfo, McpToolOutcome } from './types.js'

/**
 * Plugin version for the MCP handshake's `clientInfo`.
 *
 * Read from `package.json` rather than imported from `../index.js`: this module
 * is used by verifiers that import the daemon layer alone, and a back-import
 * would drag the whole plugin (tools, prompt, gating) into that load. The value
 * is informational only — the server ignores it — so a read failure is not worth
 * failing a handshake over.
 */
function pluginVersion(): string {
  try {
    const raw = readFileSync(new URL('../../package.json', import.meta.url), 'utf8')
    const parsed = JSON.parse(raw) as { version?: unknown }
    return typeof parsed.version === 'string' ? parsed.version : '0.0.0'
  } catch {
    return '0.0.0'
  }
}

const PLUGIN_VERSION = pluginVersion()

/** Protocol revision sent in `initialize` (the version the server advertises). */
export const MCP_PROTOCOL_VERSION = '2024-11-05'

/** Headers every request must carry; see the 406 note in the module docs. */
function requestHeaders(): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  }
}

interface JsonRpcResponse {
  jsonrpc?: string
  id?: number | string | null
  result?: unknown
  error?: { code?: number; message?: string; data?: unknown }
}

interface JsonRpcRequest {
  jsonrpc: '2.0'
  id: number
  method: string
  params?: unknown
}

/**
 * JSON-RPC client bound to one MCP endpoint.
 *
 * Instances are cheap; the daemon keeps one per running server process.
 */
export class McpClient {
  /** Full endpoint URL, e.g. `http://127.0.0.1:9527/mcp`. */
  readonly url: string
  /** Default per-request timeout in ms. */
  readonly timeoutMs: number
  /** Monotonic request id counter. */
  #nextId = 1
  /** Cached `tools/list` payload, invalidated by {@link McpClient.invalidateTools}. */
  #tools: McpToolInfo[] | undefined

  constructor(url: string, timeoutMs = 30_000) {
    this.url = url
    this.timeoutMs = timeoutMs
  }

  /** Drop the cached tool list (call after the daemon restarts). */
  invalidateTools(): void {
    this.#tools = undefined
  }

  /**
   * Perform the `initialize` handshake followed by `notifications/initialized`.
   *
   * @param timeoutMs — handshake timeout; cold start is the slow part, so the
   *   daemon passes its full readiness budget here.
   */
  async initialize(timeoutMs = this.timeoutMs): Promise<{ serverInfo?: unknown; protocolVersion?: string }> {
    const result = await this.#request(
      'initialize',
      {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'dsh-cocos-workbench', version: PLUGIN_VERSION },
      },
      timeoutMs,
    )
    await this.#notify('notifications/initialized')
    const shaped = result as { serverInfo?: unknown; protocolVersion?: string } | undefined
    return shaped ?? {}
  }

  /**
   * `tools/list` — also used as the daemon health probe.
   *
   * @param force — bypass the cache and hit the server.
   */
  async listTools(force = false): Promise<McpToolInfo[]> {
    if (!force && this.#tools !== undefined) return this.#tools
    const result = await this.#request('tools/list', {})
    const tools = (result as { tools?: unknown })?.tools
    const list = Array.isArray(tools) ? (tools as McpToolInfo[]) : []
    this.#tools = list
    return list
  }

  /**
   * Call one MCP tool and normalise the Cocos result envelope.
   *
   * Throws {@link McpRpcError} for JSON-RPC errors (unknown tool, invalid
   * arguments) with the server's message intact, and {@link McpHttpError} for
   * non-2xx responses.
   *
   * @param name — MCP tool name, e.g. `scene-create`.
   * @param args — tool arguments; pass `{}` when the tool takes none.
   * @param options — per-call timeout and cancellation.
   */
  async callTool(
    name: string,
    args: Record<string, unknown> = {},
    options: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<McpToolOutcome> {
    const result = await this.#request(
      'tools/call',
      { name, arguments: args },
      options.timeoutMs ?? this.timeoutMs,
      options.signal,
    )
    return normaliseToolResult(name, result)
  }

  /** Send a JSON-RPC notification (no id, no response body expected). */
  async #notify(method: string, params?: unknown): Promise<void> {
    const body: Record<string, unknown> = { jsonrpc: '2.0', method }
    if (params !== undefined) body.params = params
    await this.#post(body, this.timeoutMs, undefined, true)
  }

  /** Send a JSON-RPC request and return its `result`, or throw on `error`. */
  async #request(
    method: string,
    params: unknown,
    timeoutMs: number = this.timeoutMs,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const request: JsonRpcRequest = { jsonrpc: '2.0', id: this.#nextId++, method }
    if (params !== undefined) request.params = params
    const payload = await this.#post(request, timeoutMs, signal, false)
    if (payload === undefined) {
      throw new McpTransportError(`MCP request "${method}" returned an empty body`, { url: this.url, method })
    }
    const response = payload as JsonRpcResponse
    if (response.error !== undefined && response.error !== null) {
      const rpcCode = typeof response.error.code === 'number' ? response.error.code : -32603
      // Message is passed through verbatim on purpose: zod issue arrays live here.
      const message = typeof response.error.message === 'string'
        ? response.error.message
        : JSON.stringify(response.error)
      throw new McpRpcError(rpcCode, message, response.error.data, { url: this.url, method })
    }
    return response.result
  }

  /** POST one JSON-RPC envelope and decode the response body (JSON or SSE). */
  async #post(
    body: unknown,
    timeoutMs: number,
    signal: AbortSignal | undefined,
    notification: boolean,
  ): Promise<unknown> {
    const timeout = AbortSignal.timeout(timeoutMs)
    const composed = signal === undefined ? timeout : AbortSignal.any([timeout, signal])

    let response: Response
    let text: string
    try {
      response = await fetch(this.url, {
        method: 'POST',
        headers: requestHeaders(),
        body: JSON.stringify(body),
        signal: composed,
      })
      // 读正文也放在同一个保护里：超时或取消恰好落在这一段时，抛出的仍是同一种
      // transport 错误，调用方不用再区分「等响应头时超时」和「读正文时超时」。
      text = await response.text()
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      // 等到超时才断开，和连接被拒、进程死掉不是一回事：服务端多半还活着（构建还在跑）。
      // 调用方主动取消的不算超时。
      if (timeout.aborted && signal?.aborted !== true) {
        const method = typeof (body as { method?: unknown }).method === 'string'
          ? (body as { method: string }).method
          : 'request'
        throw new McpTimeoutError(
          `MCP request "${method}" to ${this.url} did not answer within ${timeoutMs}ms`,
          { url: this.url, method, timeoutMs },
          error,
        )
      }
      throw new McpTransportError(
        `MCP request to ${this.url} failed: ${reason}`,
        { url: this.url, timeoutMs },
        error,
      )
    }

    if (!response.ok) {
      throw new McpHttpError(response.status, text, { url: this.url })
    }
    if (notification && text.trim() === '') return undefined
    if (text.trim() === '') return undefined

    return decodeBody(text, response.headers.get('content-type') ?? '', this.url)
  }
}

/**
 * Decode a response body that is either plain JSON or a `text/event-stream`
 * chunk (the server answers JSON today because it uses `enableJsonResponse`,
 * but a streamed reply must not be mistaken for a parse error).
 */
function decodeBody(text: string, contentType: string, url: string): unknown {
  const trimmed = text.trim()
  if (contentType.includes('text/event-stream') || trimmed.startsWith('event:') || trimmed.startsWith('data:')) {
    const payload = extractSseData(trimmed)
    if (payload === undefined) {
      throw new McpTransportError('MCP SSE response carried no data event', { url, body: trimmed.slice(0, 500) })
    }
    return parseJson(payload, url, trimmed)
  }
  return parseJson(trimmed, url, trimmed)
}

/** Concatenate the `data:` lines of an SSE body into one JSON payload. */
function extractSseData(body: string): string | undefined {
  const chunks: string[] = []
  for (const line of body.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue
    const value = line.slice('data:'.length).trim()
    if (value === '' || value === '[DONE]') continue
    chunks.push(value)
  }
  return chunks.length === 0 ? undefined : chunks.join('')
}

/** Parse JSON, converting a syntax error into a transport error with a body excerpt. */
function parseJson(text: string, url: string, body: string): unknown {
  try {
    return JSON.parse(text)
  } catch (error) {
    throw new McpTransportError(
      `MCP endpoint returned a non-JSON body: ${body.slice(0, 300)}`,
      { url, body: body.slice(0, 2_000) },
      error,
    )
  }
}

/**
 * Unwrap a `tools/call` result into {@link McpToolOutcome}.
 *
 * The Cocos envelope is `{ result: { code, data, reason? } }`. `code === 200`
 * (or absent) means success; the server also sets `isError` for 5xx codes.
 * Nothing is swallowed: `text`, `raw` and `reason` are always populated so a
 * failure can be reported with the server's own wording.
 */
export function normaliseToolResult(name: string, result: unknown): McpToolOutcome {
  const shaped = (result ?? {}) as {
    content?: unknown
    structuredContent?: unknown
    isError?: unknown
  }

  const textBlocks = Array.isArray(shaped.content)
    ? (shaped.content as Array<{ type?: string; text?: unknown }>)
      .filter((block) => block?.type === 'text' && typeof block.text === 'string')
      .map((block) => String(block.text))
    : []
  const text = textBlocks.join('\n')

  // `structuredContent.result` is authoritative when present; otherwise parse the text.
  const structured = shaped.structuredContent as { result?: unknown } | undefined
  let envelope: unknown = structured?.result
  if (envelope === undefined && text !== '') {
    envelope = tryParseEnvelope(text)
  }

  const record = (typeof envelope === 'object' && envelope !== null ? envelope : {}) as {
    code?: unknown
    data?: unknown
    reason?: unknown
  }
  const code = typeof record.code === 'number' ? record.code : undefined
  const reason = typeof record.reason === 'string' ? record.reason : undefined
  const isErrorFlag = shaped.isError === true
  const ok = !isErrorFlag && (code === undefined || code < 400)

  const value = record.data !== undefined ? record.data : envelope

  const outcome: McpToolOutcome = {
    name,
    ok,
    text,
    value,
    raw: result,
  }
  if (code !== undefined) outcome.code = code
  if (record.data !== undefined) outcome.data = record.data
  if (reason !== undefined) outcome.reason = reason
  return outcome
}

/** Parse the `{ result: {...} }` text body of a Cocos tool, tolerating plain JSON. */
function tryParseEnvelope(text: string): unknown {
  try {
    const parsed = JSON.parse(text) as { result?: unknown }
    return parsed?.result ?? parsed
  } catch {
    return text
  }
}
