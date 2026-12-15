/**
 * Shared vocabulary for the asynchronous build layer.
 *
 * The build is deliberately modelled as a *task* rather than a call: a
 * `web-mobile` build measures 2m41s on this machine, which is far past any
 * reasonable tool-call budget, so `cocos_build` returns a handle immediately and
 * the outcome is pushed into the conversation when the task settles.
 *
 * @module dsh-cocos-workbench/build/types
 */

/** Lifecycle of one build task. */
export type BuildPhase = 'running' | 'success' | 'failed'

/** Which transport actually produced the result. */
export type BuildTransport = 'mcp' | 'cli'

/** What the caller asked for. */
export interface BuildRequest {
  /** Absolute path to the Cocos project. */
  projectPath: string
  /** Cocos platform identifier (`web-mobile`, `web-desktop`, `android`, …). */
  platform: string
  /** Pass-through `SchemaBuildOption` fields (debug, md5Cache, packages, …). */
  options?: Record<string, unknown>
  /** Wall-clock budget; defaults to {@link DEFAULT_BUILD_TIMEOUT_MS}. */
  timeoutMs?: number
  /** 发起这次构建的工作区键（`workspaceKeyOfAgent`）；拿不到会话时缺席。 */
  workspace?: string
}

/**
 * One build task, mutable while it runs.
 *
 * Every field past `phase` is filled in as the task progresses, so a snapshot
 * taken while `phase === 'running'` legitimately carries only the header.
 */
export interface BuildTask {
  /** Stable id handed to the model (`build-<base36 time>-<n>`). */
  taskId: string
  /** Project the build ran against. */
  projectPath: string
  /** Platform identifier as given by the caller. */
  platform: string
  /** Transport in use; flips to `cli` when the MCP path falls back. */
  transport: BuildTransport
  /** Current lifecycle phase. */
  phase: BuildPhase
  /** Epoch ms when the task was accepted. */
  startedAt: number
  /** 发起这个任务的工作区键；只用于工作区可见性，不进模型视图。 */
  workspace?: string
  /** Epoch ms when the task settled. */
  finishedAt?: number
  /** Wall-clock duration once settled. */
  durationMs?: number
  /** Absolute path of the Cocos builder log for this task. */
  logPath?: string
  /** Build output as reported by the builder (`project://build/web-mobile`). */
  dest?: string
  /** Build output resolved to an absolute directory. */
  outputDir?: string
  /** Recursive byte size of {@link outputDir}, when it could be measured. */
  sizeBytes?: number
  /**
   * `custom.previewUrl` from the build result, when the platform reports one.
   *
   * This is the Cocos editor's own preview server, not something this plugin
   * serves: never hand it to a model as "the preview URL". Serving the output
   * is a separate `cocos_preview` call.
   */
  previewUrl?: string
  /** Builder exit code (0/32/34/36/37/38/50), when one was reported. */
  exitCode?: number
  /** Stable token describing the failure class, for machine branching. */
  failureCode?: string
  /** The single most useful error line parsed out of the builder log. */
  errorLine?: string
  /** Human-readable failure reason (transport or build). */
  reason?: string
  /** Diagnostics worth showing the model (fallbacks, timeouts, …). */
  notes: string[]
}

/**
 * The object handed to `agent.followup` / `agent.inject` for the completion
 * notice. Structurally typed so the build layer never imports `dsh-agent`
 * (which is not a declared dependency of this plugin).
 */
export interface NoticeSink {
  /** `'idle' | 'running'`; anything else is treated as running. */
  readonly status?: string
  /** Queue for the next turn and wake the driver. */
  followup(message: unknown): void
  /** Queue for the next step without waking an idle agent. */
  inject(message: unknown): void
}
