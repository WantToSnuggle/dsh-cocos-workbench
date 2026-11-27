/**
 * Vocabulary for the static preview server.
 *
 * The preview is deliberately dumb: it serves one build output directory over
 * loopback HTTP and nothing else. It never writes, never proxies, and never
 * leaves the directory tree it was given.
 *
 * @module dsh-cocos-workbench/preview/types
 */

/** Lifecycle of one preview server. */
export type PreviewState = 'starting' | 'listening' | 'closed' | 'failed'

/** What the caller asks for. */
export interface PreviewRequest {
  /** Absolute path to the Cocos project. */
  projectPath: string
  /** Build platform whose output directory is served, e.g. `web-mobile`. */
  platform: string
  /**
   * Explicit TCP port. When omitted the manager tries {@link DEFAULT_PREVIEW_PORT}
   * and a few successors, then lets the OS assign one.
   */
  port?: number
}

/**
 * Observable state of one preview server.
 *
 * Declared as a type alias rather than an interface so it carries an implicit
 * index signature and satisfies the tool runtime's `JsonValue` requirement when
 * embedded in a tool result.
 */
export type PreviewStatus = {
  /** Absolute project path. */
  projectPath: string
  /** Platform whose output is served. */
  platform: string
  /** Build output directory on disk (the document root). */
  root: string
  /** Build output address in the same `project://` form `cocos_build` reports. */
  dest: string
  /** `http://127.0.0.1:<port>/` while listening, otherwise an empty string. */
  url: string
  /** Bound TCP port, or 0 before the socket is listening. */
  port: number
  /** Lifecycle state. */
  state: PreviewState
  /** Epoch ms when the server object was created. */
  startedAt: number
  /** Requests handled so far, including 404s and rejected methods. */
  requests: number
  /** Bytes handed to clients (approximate: counts whole files, not aborted transfers). */
  bytesServed: number
  /** Path of the most recent request, useful to debug a blank page. */
  lastPath?: string
  /** Last transport-level error, e.g. a late `EADDRINUSE`. */
  lastError?: string
  /** Diagnostics: port fallbacks, OS-assigned ports. */
  notes: string[]
}
