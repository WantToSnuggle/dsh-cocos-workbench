/**
 * Shared types for the Cocos MCP daemon: lifecycle states, status snapshots and
 * the normalised shape of a tool call.
 *
 * @module dsh-cocos-workbench/daemon/types
 */

/**
 * Lifecycle of one per-project Cocos MCP server process.
 *
 * ```
 * idle → starting → ready → busy → ready → stopping → idle
 *                     ↓
 *                   failed (restartable once)
 * ```
 */
export type DaemonState = 'idle' | 'starting' | 'ready' | 'busy' | 'stopping' | 'failed'

/** Point-in-time view of a daemon, safe to serialise into a tool result. */
export interface DaemonStatus {
  /** Absolute project path this daemon serves. */
  projectPath: string
  /** Current lifecycle state. */
  state: DaemonState
  /** OS pid of the `cocos start-mcp-server` child, when spawned. */
  pid?: number
  /** Port the MCP HTTP endpoint listens on. */
  port?: number
  /** Full MCP endpoint URL, e.g. `http://127.0.0.1:9527/mcp`. */
  url?: string
  /** Automatic restarts performed so far (budget is 1 by default). */
  restarts: number
  /** Tool calls currently in flight; `busy` is derived from this. */
  inflight: number
  /** Epoch ms when the current state was entered. */
  stateSince: number
  /** Last failure message, kept across restarts for diagnostics. */
  lastError?: string
  /** Last few lines of the child's stdout/stderr, ANSI-stripped. */
  logTail: string[]
  /**
   * Time from `spawn` to the `initialize` handshake answering, in ms.
   *
   * Measured per start attempt. The handshake is *not* readiness: it answers as
   * soon as the HTTP server listens, which on this machine is 22-28 s of engine
   * init before the asset database is readable (see {@link readyProbeMs}).
   */
  handshakeMs?: number
  /**
   * Time from the handshake answering to the readiness probe first succeeding,
   * in ms.
   *
   * This is the window the readiness probe exists to cover: a call issued in it
   * would read a half-imported asset database.
   */
  readyProbeMs?: number
  /**
   * How many readiness probes the current/last start needed.
   *
   * `1` means the database was already readable when the handshake returned;
   * `> 1` means the probe retried, i.e. the gap was real and observed.
   */
  readyProbeAttempts: number
}

/** One entry of the MCP `tools/list` result. */
export interface McpToolInfo {
  name: string
  title?: string
  description?: string
  /** JSON Schema for the tool arguments. */
  inputSchema?: unknown
  /** JSON Schema for the tool result, when the server publishes one. */
  outputSchema?: unknown
}

/**
 * Normalised outcome of `tools/call`.
 *
 * Cocos tools answer with `{ result: { code, data, reason? } }`. The client
 * unwraps that envelope so callers can read `code`/`data` directly, while
 * `raw` and `text` keep the untouched server payload for diagnostics.
 */
export interface McpToolOutcome {
  /** Tool name that was called. */
  name: string
  /** True when the tool reported success (`isError !== true` and `code < 400`). */
  ok: boolean
  /** Business status code from the Cocos envelope, when present. */
  code?: number
  /** Business payload from the Cocos envelope, when present. */
  data?: unknown
  /** Human-readable reason from the Cocos envelope, when present. */
  reason?: string
  /** Concatenated text content blocks returned by the server. */
  text: string
  /** Best-effort unwrapped value: `structuredContent.result`, else the parsed text. */
  value: unknown
  /** Untouched `result` object of the JSON-RPC response. */
  raw: unknown
}

/** Per-call overrides. */
export interface McpCallOptions {
  /** Project whose daemon should serve the call; defaults to the configured project. */
  projectPath?: string
  /** Request timeout in ms (builds need minutes). */
  timeoutMs?: number
  /** Caller cancellation. */
  signal?: AbortSignal
}
