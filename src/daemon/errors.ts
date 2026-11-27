/**
 * Error types for the Cocos MCP daemon.
 *
 * The important design rule: **server-side messages are never rewritten.**
 * When the MCP server rejects a tool call (unknown tool, zod validation
 * failure, `isError` result) the caller must see the original text, because
 * the zod issue list is the only thing that tells the model which argument was
 * wrong.
 *
 * @module dsh-cocos-workbench/daemon/errors
 */

/** Base class for every daemon/MCP failure; carries a stable machine code. */
export class DaemonError extends Error {
  /** Stable identifier, e.g. `daemon.start-timeout`, `mcp.rpc-error`. */
  readonly code: string
  /** Extra structured context (never contains credentials). */
  readonly details?: Record<string, unknown>

  constructor(code: string, message: string, details?: Record<string, unknown>, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause })
    this.name = 'DaemonError'
    this.code = code
    if (details !== undefined) this.details = details
  }
}

/** The child process could not be spawned, exited, or never became ready. */
export class DaemonStartError extends DaemonError {
  constructor(message: string, details?: Record<string, unknown>, cause?: unknown) {
    super('daemon.start-failed', message, details, cause)
    this.name = 'DaemonStartError'
  }
}

/** Transport-level failure: connection refused, timeout, malformed payload. */
export class McpTransportError extends DaemonError {
  constructor(message: string, details?: Record<string, unknown>, cause?: unknown) {
    super('mcp.transport-error', message, details, cause)
    this.name = 'McpTransportError'
  }
}

/**
 * A JSON-RPC level error returned by the server.
 *
 * `message` is the server's text verbatim — for argument validation that is a
 * `MCP error -32602: Invalid arguments for tool scene-create: [...]` string
 * whose body is the serialised zod issue array.
 */
export class McpRpcError extends DaemonError {
  /** JSON-RPC error code (e.g. `-32601` unknown method, `-32602` invalid params). */
  readonly rpcCode: number
  /** Optional JSON-RPC `error.data` payload. */
  readonly data?: unknown

  constructor(rpcCode: number, message: string, data?: unknown, details?: Record<string, unknown>) {
    super('mcp.rpc-error', message, details)
    this.name = 'McpRpcError'
    this.rpcCode = rpcCode
    if (data !== undefined) this.data = data
  }
}

/** The HTTP endpoint answered with a non-2xx status. */
export class McpHttpError extends DaemonError {
  readonly status: number
  /** Raw response body, so a 406/500 body is visible to the caller. */
  readonly body: string

  constructor(status: number, body: string, details?: Record<string, unknown>) {
    super('mcp.http-error', `MCP endpoint returned HTTP ${status}: ${body.slice(0, 500)}`, details)
    this.name = 'McpHttpError'
    this.status = status
    this.body = body
  }
}
