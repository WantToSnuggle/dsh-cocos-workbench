/**
 * `cocos_build` — the asynchronous build tool.
 *
 * A `web-mobile` build measures 2m41s on this machine, so the tool cannot wait
 * for the result: it accepts the request, returns a task handle, and the outcome
 * arrives later as a message in the conversation. `action: "status"` and
 * `action: "cancel"` make the handle useful while the build runs.
 *
 * The work itself goes through {@link BuildManager}, which prefers the resident
 * MCP daemon (`builder-build`) and falls back to `node <cli> build` when no
 * daemon is available.
 *
 * @module dsh-cocos-workbench/tools/build-tools
 */

import { existsSync, statSync } from 'node:fs'

import { defineTool } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-tools'
import type { Context } from '@deepseek-ai/cordis'

import { formatBytes, formatDuration } from '../build/fs.js'
import { COCOS_BUILD } from '../gating/names.js'
import { failureHint } from '../prompt.js'
import { selectionOf } from '../workbench/project-selection.js'
import { NO_PROJECT_REASON, normalizeWorkspaceKey, resolveProjectPath, workspaceKeyOfAgent } from './project.js'
import {
  BuildRejectedError,
  DEFAULT_BUILD_TIMEOUT_MS,
  formatNotice,
  requireBuildManager,
} from '../build/manager.js'
import type { BuildTask, NoticeSink } from '../build/types.js'

/** Platforms the Cocos CLI declares a literal schema for. */
const KNOWN_PLATFORMS = [
  'web-mobile',
  'web-desktop',
  'windows',
  'mac',
  'ios',
  'android',
  'ohos',
  'harmonyos-next',
  'google-play',
  'huawei-agc',
] as const

const DEFAULT_PLATFORM = 'web-mobile'

/**
 * Compact per-task summary embedded in the status view.
 *
 * Declared as a type alias (not an interface) so TypeScript gives it an implicit
 * index signature and it satisfies the tool runtime's `JsonValue` requirement.
 */
type TaskSummary = {
  taskId?: string
  status?: string
  platform?: string
  transport?: string
  project?: string
  dest?: string
  outputDir?: string
  sizeBytes?: number
  durationMs?: number
  exitCode?: number
  errorLine?: string
  logPath?: string
  reason?: string
}

/** Shape handed back to the model; see {@link BUILD_OUTPUT_SCHEMA}. */
interface BuildView {
  ok: boolean
  action: string
  status: string
  text: string
  taskId?: string
  platform?: string
  project?: string
  transport?: string
  dest?: string
  outputDir?: string
  sizeBytes?: number
  durationMs?: number
  exitCode?: number
  errorLine?: string
  logPath?: string
  reason?: string
  notes?: string[]
  tasks?: TaskSummary[]
  succeeded?: boolean
}

const BUILD_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: {
      type: 'boolean',
      required: true,
      description: 'Whether the outcome is good: false when the request was rejected OR the build failed; true while a build is still running.',
    },
    succeeded: {
      type: 'boolean',
      description: 'True only when the build finished with exit code 0 (or the legacy 36). Use this, not `ok`, to test for success.',
    },
    action: { type: 'string', required: true, description: 'The action that produced this view.' },
    status: { type: 'string', required: true, description: 'Task phase: "running", "success", "failed", or "idle".' },
    taskId: { type: 'string', description: 'Handle for `action: "status"` / `"cancel"`.' },
    platform: { type: 'string', description: 'Platform identifier being built.' },
    project: { type: 'string', description: 'Absolute project path the build targets.' },
    transport: { type: 'string', description: '"mcp" (resident daemon) or "cli" (cold path).' },
    dest: { type: 'string', description: 'Build output address reported by the builder, e.g. project://build/web-mobile.' },
    outputDir: { type: 'string', description: 'Build output resolved to a directory on disk.' },
    sizeBytes: { type: 'integer', description: 'Recursive byte size of the output directory.' },
    durationMs: { type: 'integer', description: 'Wall-clock duration once the task settled.' },
    exitCode: { type: 'integer', description: 'Builder exit code: 0/36 success, 32 bad parameters, 34 build error, 37 busy, 38 compile error.' },
    errorLine: { type: 'string', description: 'The single most useful error line lifted out of the builder log.' },
    logPath: { type: 'string', description: 'Absolute path of the builder log for this task.' },
    reason: { type: 'string', description: 'Human-readable failure reason, or a note when the task is still running.' },
    notes: { type: 'array', items: { type: 'string' }, description: 'Diagnostics: transport fallbacks, approximate sizes, timeouts.' },
    tasks: { type: 'array', items: { type: 'json' }, description: 'Task summaries for `action: "status"` without a taskId.' },
    text: { type: 'string', required: true, description: 'The rendered summary.' },
  },
} as const

function compact<T extends Record<string, unknown>>(source: T): T {
  const result: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined) result[key] = value
  }
  return result as T
}

/** Accept a JSON object passed either literally or as a JSON string. */
function normaliseOptions(raw: unknown): Record<string, unknown> {
  if (raw === undefined || raw === null) return {}
  if (typeof raw === 'string') {
    if (raw.trim() === '') return {}
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error('`options` must be a JSON object of Cocos build options.')
    }
    return parsed as Record<string, unknown>
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('`options` must be a JSON object of Cocos build options.')
  }
  return raw as Record<string, unknown>
}

function projectProblem(projectPath: string): string | undefined {
  if (!existsSync(projectPath)) return `Project directory does not exist: ${projectPath}`
  try {
    if (!statSync(projectPath).isDirectory()) return `Project path is not a directory: ${projectPath}`
  } catch (error) {
    return `Cannot inspect project directory ${projectPath}: ${error instanceof Error ? error.message : String(error)}`
  }
  return undefined
}

/**
 * 这个构建任务在这个工作区可见吗？
 *
 * 构建管理器是进程级的：`running()` / `settled()` 返回全进程的任务。以前 `status`
 * 会把它们全部列出来、`cancel` 能取消任何一个，于是 A 工作区的构建出现在 B 工作区
 * 的任务列表里，B 还能把它掐掉。
 *
 * 判据有两条，任一成立即可：
 *
 * 1. 任务是这个工作区**自己发起**的（`start` 时记下的工作区键）。`start` 的项目来自
 *    `resolveProjectPath`：显式 `project` 参数、配置里的默认项目都可以，两者都不在工作区
 *    的记录里。只按记录比的话，工作区没在面板里选过项目时，发起者自己都查不到、也取消
 *    不了自己刚起的构建。
 * 2. 任务的 `projectPath` 与本工作区记着的项目相同（大小写/分隔符归一后比较）。
 *
 * 拿不到工作区（旧壳、脚本）时全部可见，与改造前一致；有工作区但既没记着项目、也不是
 * 自己发起的任务**什么都看不见**——那时没有任何项目属于这个工作区。
 */
export function visibleTo(task: BuildTask, workspace: string | undefined): boolean {
  if (workspace === undefined) return true
  if (task.workspace !== undefined && task.workspace === workspace) return true
  const own = selectionOf(workspace)
  if (own === undefined || own === null) return false
  return normalizeWorkspaceKey(task.projectPath) === normalizeWorkspaceKey(own)
}

/** Summarise one task for the model. */
function taskView(task: BuildTask): TaskSummary {
  return compact({
    taskId: task.taskId,
    status: task.phase,
    platform: task.platform,
    transport: task.transport,
    project: task.projectPath,
    dest: task.dest,
    outputDir: task.outputDir,
    sizeBytes: task.sizeBytes,
    durationMs: task.durationMs,
    exitCode: task.exitCode,
    errorLine: task.errorLine,
    logPath: task.logPath,
    reason: task.reason,
  })
}

function viewOf(task: BuildTask, action: string): BuildView {
  const base: BuildView = {
    // `ok` answers "did this end well", not "was the request accepted": a build
    // that failed is a failed outcome even though the tool call itself succeeded.
    // A running task is not a failure yet, so it stays true until it settles.
    ok: task.phase !== 'failed',
    action,
    status: task.phase,
    taskId: task.taskId,
    platform: task.platform,
    project: task.projectPath,
    transport: task.transport,
    text: '',
  }
  if (task.dest !== undefined) base.dest = task.dest
  if (task.outputDir !== undefined) base.outputDir = task.outputDir
  if (task.sizeBytes !== undefined) base.sizeBytes = task.sizeBytes
  if (task.durationMs !== undefined) base.durationMs = task.durationMs
  if (task.exitCode !== undefined) base.exitCode = task.exitCode
  if (task.errorLine !== undefined) base.errorLine = task.errorLine
  if (task.logPath !== undefined) base.logPath = task.logPath
  if (task.reason !== undefined) base.reason = task.reason
  if (task.notes.length > 0) base.notes = [...task.notes]
  // `succeeded` is the unambiguous success flag: it is only true for a settled
  // success, so a model that reads it can never mistake a failure for a win.
  base.succeeded = task.phase === 'success'
  base.text = renderTask(base)
  return base
}

function renderTask(view: BuildView): string {
  const lines: string[] = []
  const label = view.platform === undefined ? 'build' : `${view.platform} build`

  if (view.status === 'running') {
    lines.push(`${label} is running (task ${view.taskId ?? '?'}, via ${view.transport ?? 'unknown transport'}).`)
    lines.push(`It takes minutes; the result will be pushed into this conversation when it settles.`)
    if (view.logPath !== undefined) lines.push(`log: ${view.logPath}`)
    lines.push(`Check with action "status" taskId "${view.taskId ?? '<id>'}".`)
  } else if (view.status === 'success') {
    lines.push(`${label} succeeded (task ${view.taskId ?? '?'}).`)
    if (view.dest !== undefined) lines.push(`dest: ${view.dest}`)
    if (view.outputDir !== undefined) lines.push(`output: ${view.outputDir}`)
    if (view.sizeBytes !== undefined) lines.push(`size: ${formatBytes(view.sizeBytes)} (${view.sizeBytes} bytes)`)
    if (view.durationMs !== undefined) lines.push(`duration: ${formatDuration(view.durationMs)}`)
  } else {
    lines.push(`${label} failed (task ${view.taskId ?? '?'}).`)
    if (view.exitCode !== undefined) lines.push(`exitCode: ${view.exitCode}`)
    if (view.errorLine !== undefined) lines.push(`error: ${view.errorLine}`)
    if (view.reason !== undefined) lines.push(`reason: ${view.reason}`)
    if (view.logPath !== undefined) lines.push(`log: ${view.logPath}`)
    // A recognised failure mode carries its own repair command, so the model
    // does not have to re-read the system prompt to know what to do next.
    const hint = failureHint([view.errorLine, view.reason].filter(Boolean).join(' '))
    if (hint !== '') lines.push(hint)
  }

  if (view.notes !== undefined && view.notes.length > 0) {
    for (const note of view.notes) lines.push(`note: ${note}`)
  }
  return lines.join('\n')
}

function rejected(action: string, reason: string, extra: Partial<BuildView> = {}): BuildView {
  const view: BuildView = { ok: false, succeeded: false, action, status: 'idle', reason, text: reason, ...extra }
  return view
}

/**
 * Build the notice sink for one tool call.
 *
 * `exec.agent` is the only durable channel back into the conversation: the build
 * outlives this tool call, so the agent reference is captured and used minutes
 * later. A missing agent (verification scripts, non-agent hosts) simply means
 * the result is only observable through `action: "status"`.
 */
function noticeSinkOf(agent: unknown): NoticeSink | undefined {
  if (typeof agent !== 'object' || agent === null) return undefined
  const candidate = agent as {
    status?: string
    followup?: (message: unknown) => void
    inject?: (message: unknown) => void
  }
  if (typeof candidate.followup !== 'function' || typeof candidate.inject !== 'function') return undefined
  return {
    // A getter, not a snapshot: the agent's state at delivery time is what
    // decides whether the notice may wake it.
    get status() {
      return candidate.status
    },
    followup(message) {
      candidate.followup?.(message)
    },
    inject(message) {
      candidate.inject?.(message)
    },
  }
}

/** `cocos_build`: start a build, inspect it, or cancel it. */
const buildTool = defineTool({
  name: COCOS_BUILD,
  description:
    'Build a Cocos Creator project. This is ASYNCHRONOUS: it returns {taskId, status:"running"} '
    + 'in milliseconds and the outcome is pushed into this conversation when the build finishes '
    + '(a web-mobile build takes about 2m41s; the default budget is 10 minutes).\n'
    + '- action "start" (default): launch a build. One build per project at a time.\n'
    + '- action "status": read a task (pass `taskId`) or every running task plus recent history.\n'
    + '- action "cancel": stop a running task.\n'
    + 'Success requires the builder exit code to be 0 (or the legacy 36). Failures report the one '
    + 'useful error line and the builder log path instead of dumping the log, e.g. '
    + '"Build parameter startScene(\\"\\") validation failed" when the project has no scene.\n'
    + 'Read `succeeded` to test for a good build: it is true only after a build finished with exit '
    + 'code 0 (or the legacy 36). `ok` is false both for a rejected request and for a failed build, '
    + 'and stays true while a build is still running.\n'
    + `Known platforms: ${KNOWN_PLATFORMS.join(', ')} (default "${DEFAULT_PLATFORM}"); other Cocos platform ids pass through.\n`
    + 'Use `options` for Cocos build options such as {"debug":true,"md5Cache":false,"skipCheck":false} '
    + 'or {"packages":{"web-mobile":{"useSplashScreen":false}}}. The build reuses the resident MCP '
    + 'daemon when it is up and falls back to the cold `cocos build` CLI when it cannot be used. '
    + 'A build that runs out of its time budget is reported as a timeout and is not retried on the CLI.',
  parameters: {
    action: {
      type: 'string',
      enum: ['start', 'status', 'cancel'],
      description: 'What to do: "start" (default) launches a build, "status" reads tasks, "cancel" stops one.',
    },
    platform: {
      type: 'string',
      description: `Cocos platform identifier, e.g. ${KNOWN_PLATFORMS.slice(0, 4).map(p => `"${p}"`).join(', ')}. Defaults to "${DEFAULT_PLATFORM}".`,
    },
    project: {
      type: 'string',
      description: 'Absolute path to the Cocos project. Defaults to the configured session project.',
    },
    options: {
      type: 'json',
      description: 'Cocos build options (SchemaBuildOption), passed through as a JSON object.',
    },
    taskId: {
      type: 'string',
      description: 'Task handle for action "status" or "cancel".',
    },
    timeoutMs: {
      type: 'integer',
      description: `Build time budget in milliseconds. Defaults to ${DEFAULT_BUILD_TIMEOUT_MS} (10 minutes).`,
    },
  },
  output: {
    schema: BUILD_OUTPUT_SCHEMA,
    render(_args, value) {
      return [{ type: 'text', text: value.text }]
    },
  },
  isConcurrencySafe() {
    // The tool only enqueues work; the manager serialises builds per project.
    return true
  },
  async execute(args, exec): Promise<BuildView> {
    const action = args.action ?? 'start'
    // 构建任务是进程级的（`manager.running()` / `settled()` 返回全进程），
    // 但「哪些是我的」按工作区算：自己发起的，或者 `projectPath` 与本工作区记着的项目相同。
    const workspace = workspaceKeyOfAgent(exec.agent)
    let manager
    try {
      manager = requireBuildManager()
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      return rejected(action, reason)
    }

    if (action === 'status') {
      const requested = args.taskId
      if (requested !== undefined && requested.trim() !== '') {
        const task = manager.get(requested.trim())
        if (!task) {
          return rejected(action, `No build task with id "${requested}". Use action "status" without a taskId to list recent tasks.`)
        }
        if (!visibleTo(task, workspace)) {
          return rejected(action, `Build task "${task.taskId}" belongs to another workspace; it is not visible here.`)
        }
        return viewOf(task, action)
      }
      const runningTasks = manager.running().filter(task => visibleTo(task, workspace))
      const settledTasks = manager.settled().filter(task => visibleTo(task, workspace))
      const running = runningTasks.map(taskView)
      const settled = settledTasks.map(taskView)
      const lines: string[] = []
      if (running.length === 0) {
        lines.push('No build is running.')
      } else {
        lines.push(`${running.length} build(s) running:`)
        for (const task of runningTasks) {
          lines.push(`- ${task.taskId} ${task.platform} via ${task.transport} since ${formatDuration(Date.now() - task.startedAt)} ago`)
        }
      }
      if (settled.length > 0) {
        lines.push(`Recent: ${settled.length} finished task(s); pass a taskId for detail.`)
      }
      // A listing describes several tasks, so `ok` follows the most recent
      // finished one: polling `status` without a taskId must not read "the
      // query worked" as "the build worked" right after a failure.
      const latest = settled[0]
      const view: BuildView = {
        ok: latest === undefined || latest.status !== 'failed',
        action,
        status: running.length > 0 ? 'running' : 'idle',
        tasks: [...running, ...settled],
        text: lines.join('\n'),
      }
      return view
    }

    if (action === 'cancel') {
      const requested = args.taskId
      if (requested === undefined || requested.trim() === '') {
        return rejected(action, 'action "cancel" requires `taskId`; use action "status" to find one.')
      }
      const task = manager.get(requested.trim())
      if (!task) return rejected(action, `No build task with id "${requested}".`)
      if (!visibleTo(task, workspace)) {
        return rejected(action, `Build task "${task.taskId}" belongs to another workspace; it cannot be cancelled here.`)
      }
      if (task.phase !== 'running') {
        return rejected(action, `Task ${task.taskId} already finished (${task.phase}); nothing to cancel.`, {
          taskId: task.taskId,
          status: task.phase,
        })
      }
      manager.cancel(task.taskId)
      const view = viewOf(task, action)
      view.reason = 'Cancellation requested; the build will settle as failed.'
      view.text = `Cancellation requested for ${task.taskId} (${task.platform}).`
      return view
    }

    // action === 'start'
    // 按工作区解析：A 工作区选中的项目不能被 B 工作区的 build 工具读到。
    const projectPath = resolveProjectPath(args.project, workspaceKeyOfAgent(exec.agent))
    if (projectPath === undefined) {
      return rejected(action, NO_PROJECT_REASON)
    }
    const problem = projectProblem(projectPath)
    if (problem !== undefined) return rejected(action, problem, { project: projectPath })

    const platform = (args.platform ?? DEFAULT_PLATFORM).trim()
    if (platform === '') return rejected(action, '`platform` must not be empty.', { project: projectPath })

    let options: Record<string, unknown>
    try {
      options = normaliseOptions(args.options)
    } catch (error) {
      return rejected(action, error instanceof Error ? error.message : String(error), { project: projectPath })
    }

    // Surface an idle daemon as a hint rather than a surprise: the cold path is
    // three times slower and does not report a preview URL.
    const sink = noticeSinkOf(exec.agent)
    const timeoutMs = args.timeoutMs ?? DEFAULT_BUILD_TIMEOUT_MS
    if (!Number.isFinite(timeoutMs) || timeoutMs < 10_000) {
      return rejected(action, '`timeoutMs` must be at least 10000 (10 seconds).', { project: projectPath })
    }

    try {
      const task = manager.start(
        { projectPath, platform, options, timeoutMs, workspace },
        sink,
      )
      const view = viewOf(task, action)
      if (sink === undefined) {
        view.notes = [...(view.notes ?? []), 'No agent channel is attached, so the result will not be pushed; poll action "status".']
        view.text = `${view.text}\nnote: no agent channel; poll action "status" with taskId "${task.taskId}".`
      }
      return view
    } catch (error) {
      if (error instanceof BuildRejectedError) {
        return rejected(action, error.message, compact({
          project: projectPath,
          platform,
          taskId: error.taskId,
        }) as Partial<BuildView>)
      }
      throw error
    }
  },
  presentCall(args) {
    const action = args.action ?? 'start'
    if (action === 'status') {
      return { card: 'generic', title: 'cocos_build status', kind: 'read' }
    }
    if (action === 'cancel') {
      return { card: 'generic', title: `cocos_build cancel ${args.taskId ?? ''}`.trim(), kind: 'execute' }
    }
    const platform = args.platform ?? DEFAULT_PLATFORM
    return { card: 'generic', title: `cocos_build ${platform}`, kind: 'execute' }
  },
})

/** Register `cocos_build` on a context. */
export function registerBuildTools(ctx: Context): void {
  ctx.tools.register(buildTool)
}

/** Re-exported for the plugin's disposal log and verification scripts. */
export { buildTool, formatNotice, DEFAULT_BUILD_TIMEOUT_MS }
