/**
 * The asynchronous build task manager.
 *
 * `cocos_build` must return in milliseconds while a build takes minutes, so the
 * work is owned by this registry: the tool hands in a request, gets a task
 * handle, and the manager drives the build in the background and announces the
 * outcome through a {@link NoticeSink}.
 *
 * Only one build per project runs at a time — the Cocos builder serialises
 * internally anyway, and a second concurrent attempt would just burn a minute
 * before reporting `BUILD_BUSY` (37).
 *
 * @module dsh-cocos-workbench/build/manager
 */

import { EventEmitter } from 'node:events'
import { join } from 'node:path'

import { logger } from './logger.js'
import { findLatestLog, logDirectoryOf, readLogDiagnosis, type LogDiagnosis } from './log.js'
import { directorySize, formatBytes, formatDuration, resolveProjectUrl } from './fs.js'
import { describeExitCode, type BuildFailureCode, type BuildVerdict } from './outcome.js'
import { mcpBuildAvailable, runMcpBuild } from './transport-mcp.js'
import { runCliBuild } from './transport-cli.js'
import { BUILD_NOTICE_SOURCE } from './notice-source.js'
import type { BuildPhase, BuildRequest, BuildTask, BuildTransport, NoticeSink } from './types.js'

/** Ten minutes: a cold `web-mobile` build measures 2m41s, native ones take longer. */
export const DEFAULT_BUILD_TIMEOUT_MS = 10 * 60 * 1000

/** How many settled tasks to keep for `cocos_build status`. */
const HISTORY_LIMIT = 20

/** Upper bound for a single log-diagnosis pass. */
const LOG_READ_LIMIT_BYTES = 8 * 1024 * 1024

/** Events emitted by the manager. */
export interface BuildManagerEvents {
  start: (task: BuildTask) => void
  finish: (task: BuildTask) => void
}

/** Options for {@link BuildManager}. */
export interface BuildManagerOptions {
  /** Default time budget; overridable per request. */
  timeoutMs?: number
  /** Injected clock, for tests. */
  now?: () => number
}

/** Thrown when a request cannot be accepted. */
export class BuildRejectedError extends Error {
  readonly code: string
  readonly taskId?: string

  constructor(code: string, message: string, taskId?: string) {
    super(message)
    this.name = 'BuildRejectedError'
    this.code = code
    if (taskId !== undefined) this.taskId = taskId
  }
}

function projectKey(projectPath: string): string {
  return projectPath.replace(/[\\/]+$/, '').replace(/\\/g, '/').toLowerCase()
}

let taskCounter = 0

function nextTaskId(now: number): string {
  taskCounter = (taskCounter + 1) % 1000
  return `build-${now.toString(36)}-${taskCounter.toString(36).padStart(2, '0')}`
}

/**
 * Owns every running and recently finished build.
 *
 * One instance lives per plugin activation and is disposed with the plugin, so
 * a plugin reload cannot leave a background build writing into a dead process.
 */
export class BuildManager {
  readonly #options: BuildManagerOptions
  readonly #now: () => number
  readonly #running = new Map<string, BuildTask>()
  readonly #byProject = new Map<string, string>()
  readonly #history: BuildTask[] = []
  readonly #controllers = new Map<string, AbortController>()
  readonly #events = new EventEmitter()
  #disposed = false

  constructor(options: BuildManagerOptions = {}) {
    this.#options = options
    this.#now = options.now ?? Date.now
  }

  /** Subscribe to lifecycle events; returns an unsubscribe function. */
  on<K extends keyof BuildManagerEvents>(event: K, listener: BuildManagerEvents[K]): () => void {
    this.#events.on(event, listener as (...args: unknown[]) => void)
    return () => {
      this.#events.off(event, listener as (...args: unknown[]) => void)
    }
  }

  /** Every task still running, in start order. */
  running(): BuildTask[] {
    return [...this.#running.values()]
  }

  /** Recently settled tasks, newest first. */
  settled(): BuildTask[] {
    return [...this.#history]
  }

  /** Find a task by id, running or settled. */
  get(taskId: string): BuildTask | undefined {
    return this.#running.get(taskId) ?? this.#history.find(task => task.taskId === taskId)
  }

  /** The task currently running for a project, if any. */
  activeFor(projectPath: string): BuildTask | undefined {
    const taskId = this.#byProject.get(projectKey(projectPath))
    return taskId === undefined ? undefined : this.#running.get(taskId)
  }

  /**
   * Accept a build request and start it in the background.
   *
   * @param request - What to build.
   * @param sink - Where the completion notice goes; may be `undefined` in
   *   non-agent contexts (verification scripts), in which case the result is
   *   only observable through {@link get}.
   * @returns The running task, whose `phase` is `'running'`.
   * @throws {BuildRejectedError} when the request cannot be accepted.
   */
  start(request: BuildRequest, sink?: NoticeSink): BuildTask {
    if (this.#disposed) {
      throw new BuildRejectedError('build.disposed', 'The build manager has been disposed; the plugin was unloaded.')
    }

    const key = projectKey(request.projectPath)
    const active = this.activeFor(request.projectPath)
    if (active) {
      throw new BuildRejectedError(
        'build.busy',
        `A build is already running for this project (${active.taskId}, ${active.platform}). Wait for it to finish.`,
        active.taskId,
      )
    }

    const startedAt = this.#now()
    const task: BuildTask = {
      taskId: nextTaskId(startedAt),
      projectPath: request.projectPath,
      platform: request.platform,
      transport: mcpBuildAvailable() ? 'mcp' : 'cli',
      phase: 'running',
      startedAt,
      notes: [],
      workspace: request.workspace,
    }

    this.#running.set(task.taskId, task)
    this.#byProject.set(key, task.taskId)
    this.#controllers.set(task.taskId, new AbortController())
    this.#emit('start', task)

    // Deliberately not awaited: the tool returns the handle immediately.
    void this.#execute(task, request, sink)

    return task
  }

  /** Abort a running build. Returns whether anything was running. */
  cancel(taskId: string): boolean {
    const controller = this.#controllers.get(taskId)
    if (!controller) return false
    controller.abort(new Error('Build cancelled by the user'))
    return true
  }

  /** Abort everything and refuse further work. */
  async dispose(): Promise<void> {
    this.#disposed = true
    for (const controller of this.#controllers.values()) {
      controller.abort(new Error('The plugin was unloaded'))
    }
    // Give the aborted builds a moment to unwind so their children die with us.
    const pending = [...this.#running.values()]
    if (pending.length === 0) return
    const deadline = Date.now() + 5_000
    while (this.#running.size > 0 && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 50))
    }
  }

  async #execute(task: BuildTask, request: BuildRequest, sink?: NoticeSink): Promise<void> {
    const timeoutMs = request.timeoutMs ?? this.#options.timeoutMs ?? DEFAULT_BUILD_TIMEOUT_MS
    const controller = this.#controllers.get(task.taskId)
    const signal = controller?.signal
    const logPath = joinLogPath(request.projectPath, task.platform)
    task.logPath = logPath

    try {
      await this.#runTransports(task, request, logPath, timeoutMs, signal)
    } catch (error) {
      task.phase = 'failed'
      task.reason = error instanceof Error ? error.message : String(error)
    } finally {
      this.#settle(task)
      this.#emit('finish', task)
      await this.#announce(task, sink)
    }
  }

  /**
   * 发一个生命周期事件；监听器抛错只记一行日志，不往外传。
   *
   * 监听器是插件外面挂进来的，它抛错不能连累构建本身：`start` 那里抛错，任务已经登记
   * 却永远不会执行（项目从此一直判忙，控制器也漏掉）；`finish` 那里抛错，会跳过完成
   * 通知，并变成一个没人接的 rejection。
   */
  #emit(event: keyof BuildManagerEvents, task: BuildTask): void {
    try {
      this.#events.emit(event, task)
    } catch (error) {
      logger.warn(
        'build %s: a "%s" listener threw: %s',
        task.taskId,
        event,
        error instanceof Error ? error.message : String(error),
      )
    }
  }

  async #runTransports(
    task: BuildTask,
    request: BuildRequest,
    logPath: string,
    timeoutMs: number,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    const options = request.options ?? {}
    const shared = {
      projectPath: request.projectPath,
      platform: request.platform,
      options,
      logDest: logPath,
      timeoutMs,
      ...(signal ? { signal } : {}),
    }

    if (mcpBuildAvailable()) {
      const attempt = await runMcpBuild(shared)
      if (attempt.available && attempt.verdict) {
        this.#applyVerdict(task, attempt.verdict)
        if (task.phase === 'success') return
        // A real build failure is final: the CLI would fail the same way and
        // only cost another three minutes. Only transport trouble falls back.
        if (attempt.verdict.code !== 'build.no-result' && attempt.verdict.code !== 'build.tool-error') {
          // The MCP path reports no stderr, so the log is the only place the
          // real reason exists (e.g. "startScene(...) validation failed").
          const fromLog = this.#diagnose(task, request.projectPath)
          if (fromLog?.errorLine !== undefined) task.errorLine = fromLog.errorLine
          return
        }
        task.notes.push(`MCP build reported no usable result (${attempt.verdict.reason ?? 'no reason'}); retrying on the CLI.`)
      } else {
        task.transport = 'cli'
        task.notes.push(`MCP path unavailable (${attempt.unavailableReason ?? 'unknown reason'}); falling back to the CLI.`)
      }
    } else {
      task.transport = 'cli'
      task.notes.push('No MCP daemon is configured; using the cold CLI path.')
    }

    // 请求已被取消时不再回退：CLI 路径拿到的是同一个已中止的 signal，只会再报一次
    // aborted，却要先跑一遍环境探测、写一个临时构建配置。
    if (signal?.aborted === true) {
      this.#applyVerdict(task, { ok: false, code: 'build.aborted', reason: 'The build was cancelled.' })
      return
    }

    const attempt = await runCliBuild(shared)
    this.#applyVerdict(task, attempt.verdict)
    if (!attempt.verdict.ok) {
      const fromLog = this.#diagnose(task, request.projectPath)
      const errorLine = attempt.errorLine ?? fromLog?.errorLine
      if (errorLine !== undefined) task.errorLine = errorLine
    }
  }

  #applyVerdict(task: BuildTask, verdict: BuildVerdict): void {
    if (verdict.exitCode !== undefined) task.exitCode = verdict.exitCode
    if (verdict.dest !== undefined) task.dest = verdict.dest
    if (verdict.previewUrl !== undefined) task.previewUrl = verdict.previewUrl

    if (verdict.ok) {
      task.phase = 'success'
      const outputDir = resolveProjectUrl(task.projectPath, verdict.dest)
      if (outputDir !== undefined) {
        task.outputDir = outputDir
        const size = directorySize(outputDir)
        if (size.files > 0) task.sizeBytes = size.bytes
        if (size.truncated) task.notes.push('The output size was measured with a bounded walk and is approximate.')
      }
      return
    }

    task.phase = 'failed'
    const code: BuildFailureCode | undefined = verdict.code
    task.reason = verdict.reason ?? describeExitCode(verdict.exitCode)
    if (code !== undefined) task.failureCode = code
  }

  /** Read the builder log and lift the real reason out of it. */
  #diagnose(task: BuildTask, projectPath: string): LogDiagnosis | undefined {
    const candidates: string[] = []
    if (task.logPath) candidates.push(task.logPath)
    const latest = findLatestLog(projectPath, task.platform)
    if (latest !== undefined && latest !== task.logPath) candidates.push(latest)

    for (const candidate of candidates) {
      const diagnosis = readLogDiagnosis(candidate, { maxBytes: LOG_READ_LIMIT_BYTES })
      if (!diagnosis) continue
      task.logPath = candidate
      if (diagnosis.errorLine !== undefined) task.errorLine = diagnosis.errorLine
      return diagnosis
    }
    return undefined
  }

  #settle(task: BuildTask): void {
    const finishedAt = this.#now()
    task.finishedAt = finishedAt
    task.durationMs = Math.max(0, finishedAt - task.startedAt)
    if (task.phase === 'running') task.phase = 'failed'
    this.#running.delete(task.taskId)
    this.#controllers.delete(task.taskId)
    const key = projectKey(task.projectPath)
    if (this.#byProject.get(key) === task.taskId) this.#byProject.delete(key)

    // A failure is worth a log line even when nobody is listening.
    if (task.phase === 'failed') {
      logger.warn('build %s failed for %s: %s', task.taskId, task.platform, task.reason ?? task.errorLine ?? 'unknown reason')
    } else {
      logger.info(
        'build %s succeeded for %s in %s (%s)',
        task.taskId,
        task.platform,
        formatDuration(task.durationMs),
        task.sizeBytes === undefined ? 'size unknown' : formatBytes(task.sizeBytes),
      )
    }

    this.#history.unshift(task)
    if (this.#history.length > HISTORY_LIMIT) this.#history.length = HISTORY_LIMIT
  }

  async #announce(task: BuildTask, sink: NoticeSink | undefined): Promise<void> {
    if (!sink) return
    try {
      const { createUserMessage } = await import('@deepseek-ai/dsh-llm')
      const message = createUserMessage({
        content: [{ type: 'text', text: formatNotice(task) }],
        source: BUILD_NOTICE_SOURCE,
      })
      // Wake an idle agent so the result is actually acted on; otherwise drop it
      // into the next step so a running turn sees it without being interrupted.
      if (sink.status === 'idle') {
        sink.followup(message)
      } else {
        sink.inject(message)
      }
    } catch (error) {
      // Notification is best-effort: the plugin must work outside DSH too.
      logger.warn(
        'build %s finished but the notice could not be delivered: %s',
        task.taskId,
        error instanceof Error ? error.message : String(error),
      )
    }
  }
}

function joinLogPath(projectPath: string, platform: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  // `join` rather than a template literal: the builder compares this path with
  // its own native separators when it decides where to write.
  return join(logDirectoryOf(projectPath), `${platform}-build-${stamp}.log`)
}

/**
 * Render the completion notice pushed into the conversation.
 *
 * Kept short on purpose: a success is four lines, a failure adds the one error
 * line and the log path so the model can ask for more instead of being flooded.
 */
export function formatNotice(task: BuildTask): string {
  const head =
    task.phase === 'success'
      ? `cocos_build: ${task.platform} build succeeded`
      : `cocos_build: ${task.platform} build failed`
  const lines: string[] = [`${head} (task ${task.taskId})`]

  if (task.phase === 'success') {
    if (task.dest !== undefined) lines.push(`dest: ${task.dest}`)
    if (task.outputDir !== undefined) lines.push(`output: ${task.outputDir}`)
    const size = task.sizeBytes === undefined ? 'unknown' : `${formatBytes(task.sizeBytes)} (${task.sizeBytes} bytes)`
    lines.push(`size: ${size}`)
    lines.push(`duration: ${formatDuration(task.durationMs ?? 0)}`)
    // 构建器回的 `custom.previewUrl` 是 Cocos 编辑器自己的预览服务地址（9527 端口），
    // 插件从不启动也不经过它：照抄给模型，模型就会去 fetch 一个必然拒绝连接的地址。
    // 改成指向真正可用的那一步。
    lines.push('preview: not served yet — call cocos_preview to serve this output')
  } else {
    if (task.exitCode !== undefined) lines.push(`exitCode: ${task.exitCode}`)
    if (task.errorLine !== undefined) {
      lines.push(`error: ${task.errorLine}`)
    } else if (task.reason !== undefined) {
      lines.push(`error: ${task.reason}`)
    }
    if (task.reason !== undefined && task.errorLine !== undefined) lines.push(`reason: ${task.reason}`)
    if (task.logPath !== undefined) lines.push(`log: ${task.logPath}`)
    lines.push(`duration: ${formatDuration(task.durationMs ?? 0)}`)
  }

  if (task.notes.length > 0) lines.push(`notes: ${task.notes.join(' ')}`)
  return lines.join('\n')
}

/** Process-wide manager, installed by the plugin and used by the tool. */
let active: BuildManager | undefined

/** Install a manager (replacing any previous one). */
export function installBuildManager(options: BuildManagerOptions = {}): BuildManager {
  const previous = active
  active = new BuildManager(options)
  if (previous) void previous.dispose()
  return active
}

/** The installed manager, or `undefined` outside the plugin. */
export function getBuildManager(): BuildManager | undefined {
  return active
}

/** The installed manager, throwing when the plugin is not loaded. */
export function requireBuildManager(): BuildManager {
  if (!active) {
    throw new BuildRejectedError('build.unavailable', 'The build manager is not installed; the dsh-cocos-workbench plugin is not active.')
  }
  return active
}

/** Dispose and forget the manager. */
export async function disposeBuildManager(): Promise<void> {
  const current = active
  active = undefined
  if (current) await current.dispose()
}
