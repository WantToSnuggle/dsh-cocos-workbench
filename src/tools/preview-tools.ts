/**
 * `cocos_preview` — serve a build output over loopback HTTP.
 *
 * The counterpart to `cocos_build`: the build produces a static site, and this
 * tool makes it openable. It is synchronous on purpose — binding a socket takes
 * milliseconds, unlike a build — so the URL is in the tool result and can be
 * handed to a browser or webview immediately.
 *
 * @module dsh-cocos-workbench/tools/preview-tools
 */

import { existsSync, statSync } from 'node:fs'

import { defineTool } from '@deepseek-ai/dsh-tools'
import type { Context } from '@deepseek-ai/cordis'

import { formatBytes } from '../build/fs.js'
import { NO_PROJECT_REASON, normalizeWorkspaceKey, resolveProjectPath, workspaceKeyOfAgent } from './project.js'
import { selectionOf } from '../workbench/project-selection.js'
import {
  PreviewRejectedError,
  previewRootOf,
  requirePreviewManager,
} from '../preview/manager.js'
import { DEFAULT_PREVIEW_PORT } from '../preview/server.js'
import type { PreviewStatus } from '../preview/types.js'
import { COCOS_PREVIEW } from '../gating/names.js'

const DEFAULT_PLATFORM = 'web-mobile'

/**
 * Compact server summary embedded in the status view.
 *
 * A `type` alias rather than an `interface`: the tool runtime requires every
 * output value to satisfy `JsonValue`, and only type aliases get the implicit
 * index signature that makes that work.
 */
type ServerSummary = PreviewStatus

/** Shape handed back to the model; see {@link PREVIEW_OUTPUT_SCHEMA}. */
interface PreviewView {
  ok: boolean
  action: string
  status: string
  text: string
  url?: string
  dest?: string
  root?: string
  port?: number
  project?: string
  platform?: string
  requests?: number
  bytesServed?: number
  reason?: string
  notes?: string[]
  previews?: ServerSummary[]
}

const PREVIEW_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean', required: true, description: 'False only when the request itself was rejected.' },
    action: { type: 'string', required: true, description: 'The action that produced this view.' },
    status: {
      type: 'string',
      required: true,
      description: 'Server state: "listening", "starting", "closed", "failed", or "idle" when nothing is running.',
    },
    url: { type: 'string', description: 'Open this: http://127.0.0.1:<port>/ — present only while listening.' },
    dest: { type: 'string', description: 'Build output address in `project://build/<platform>` form.' },
    root: { type: 'string', description: 'Absolute build output directory being served.' },
    port: { type: 'integer', description: 'Bound TCP port (loopback only).' },
    project: { type: 'string', description: 'Absolute project path.' },
    platform: { type: 'string', description: 'Platform whose build output is served.' },
    requests: { type: 'integer', description: 'Requests handled so far, including 404s.' },
    bytesServed: { type: 'integer', description: 'Approximate bytes sent to clients.' },
    reason: { type: 'string', description: 'Why the request was rejected, or why the server failed.' },
    notes: { type: 'array', items: { type: 'string' }, description: 'Diagnostics: port fallbacks, OS-assigned ports.' },
    previews: { type: 'array', items: { type: 'json' }, description: 'Every server, for action "status" without arguments.' },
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

function projectProblem(projectPath: string): string | undefined {
  if (!existsSync(projectPath)) return `Project directory does not exist: ${projectPath}`
  try {
    if (!statSync(projectPath).isDirectory()) return `Project path is not a directory: ${projectPath}`
  } catch (error) {
    return `Cannot inspect project directory ${projectPath}: ${error instanceof Error ? error.message : String(error)}`
  }
  return undefined
}

function renderStatus(status: PreviewStatus): string {
  const lines: string[] = []
  if (status.state === 'listening') {
    lines.push(`${status.platform} preview is live at ${status.url}`)
    lines.push(`root: ${status.root}`)
    lines.push(`dest: ${status.dest}`)
    lines.push(`served: ${status.requests} request(s), ${formatBytes(status.bytesServed)}`)
    if (status.lastPath !== undefined) lines.push(`last request: ${status.lastPath}`)
    lines.push('It is loopback-only and read-only; stop it with action "stop".')
  } else if (status.state === 'failed') {
    lines.push(`${status.platform} preview failed to start.`)
    if (status.lastError !== undefined) lines.push(`error: ${status.lastError}`)
    lines.push(`root: ${status.root}`)
  } else {
    lines.push(`${status.platform} preview is ${status.state}.`)
    lines.push(`root: ${status.root}`)
  }
  for (const note of status.notes) lines.push(`note: ${note}`)
  return lines.join('\n')
}

function viewOf(status: PreviewStatus, action: string): PreviewView {
  return compact({
    ok: status.state !== 'failed',
    action,
    status: status.state,
    url: status.url === '' ? undefined : status.url,
    dest: status.dest,
    root: status.root,
    port: status.port === 0 ? undefined : status.port,
    project: status.projectPath,
    platform: status.platform,
    requests: status.requests,
    bytesServed: status.bytesServed,
    notes: status.notes.length === 0 ? undefined : [...status.notes],
    text: renderStatus(status),
  }) as PreviewView
}

function rejected(action: string, reason: string, extra: Partial<PreviewView> = {}): PreviewView {
  const view: PreviewView = { ok: false, action, status: 'idle', reason, text: reason, ...extra } as PreviewView
  return view
}

/** `cocos_preview`: start, inspect, or stop the static preview server. */
const previewTool = defineTool({
  name: COCOS_PREVIEW,
  description:
    'Serve a Cocos build output as a local static site and return its URL. Call it after '
    + '`cocos_build` succeeds: it serves <project>/build/<platform>/ over http://127.0.0.1:<port>/ '
    + 'so the game can be opened in a browser or webview.\n'
    + '- action "start" (default): start (or reuse) the preview for a platform and return the URL.\n'
    + '- action "status": report the running server(s).\n'
    + '- action "stop": close the server(s) of one project. A project is required (the argument, '
    + 'the session default or the plugin config): with none it is rejected rather than closing every preview.\n'
    + 'The server is loopback-only, read-only, serves index.html for directory URLs, sends real '
    + 'MIME types for .js/.wasm/.json/.css/.png and friends, supports single byte ranges, and refuses '
    + 'any path that escapes the build output directory. It is closed automatically when the plugin unloads.\n'
    + 'If the build output is missing it fails with the exact directory and tells you to build first.',
  parameters: {
    action: {
      type: 'string',
      enum: ['start', 'status', 'stop'],
      description: 'What to do: "start" (default) serves the build, "status" reports it, "stop" closes it.',
    },
    platform: {
      type: 'string',
      description: `Platform whose build output to serve, e.g. "web-mobile", "web-desktop". Defaults to "${DEFAULT_PLATFORM}".`,
    },
    project: {
      type: 'string',
      description: 'Absolute path to the Cocos project. Defaults to the configured session project.',
    },
    port: {
      type: 'integer',
      description: `Explicit port. Omit to use ${DEFAULT_PREVIEW_PORT} (the Cocos editor's preview port) and walk upwards when it is busy.`,
    },
  },
  output: {
    schema: PREVIEW_OUTPUT_SCHEMA,
    render(_args, value) {
      return [{ type: 'text', text: value.text }]
    },
  },
  isConcurrencySafe() {
    // Starting is idempotent per (project, platform) and never blocks on I/O
    // beyond a socket bind, so parallel calls are safe.
    return true
  },
  async execute(args, exec): Promise<PreviewView> {
    const action = args.action ?? 'start'
    // 预览按工作区隔离：A 工作区开着 game 项目的预览，B 工作区的 status 不该看见它。
    const workspace = workspaceKeyOfAgent(exec.agent)

    let manager
    try {
      manager = requirePreviewManager()
    } catch (error) {
      return rejected(action, error instanceof Error ? error.message : String(error))
    }

    if (action === 'status') {
      // 只看本工作区记着的那些项目：预览服务器是进程级的，但「哪些是我的」按工作区算。
      //
      // 三种情况必须分开：
      // - 拿不到工作区（旧壳、脚本）：退回全进程可见，与改造前一致；
      // - 有工作区且记着项目：只看那个项目；
      // - 有工作区但没记着项目（`undefined` / `null`）：**什么都看不见**。早先这里
      //   把后两种并成一种，于是「B 工作区还没打开项目」会列出 A 工作区的预览。
      const own = workspace === undefined ? undefined : selectionOf(workspace)
      const running = workspace === undefined
        ? manager.list()
        : (own === undefined || own === null
          ? []
          : manager.list().filter(status => normalizeWorkspaceKey(status.projectPath) === normalizeWorkspaceKey(own)))
      if (running.length === 0) {
        return { ok: true, action, status: 'idle', previews: [], text: 'No preview is running.' }
      }
      const lines = [`${running.length} preview(s):`]
      for (const status of running) {
        const where = status.url === '' ? `(${status.state})` : status.url
        lines.push(`- ${status.platform} ${where} root ${status.root}`)
      }
      return { ok: true, action, status: running[0]?.state ?? 'idle', previews: running, text: lines.join('\n') }
    }

    if (action === 'stop') {
      const projectPath = resolveProjectPath(args.project, workspace)
      const platform = (args.platform ?? '').trim()
      if (projectPath === undefined) {
        // 没有任何项目可停时必须拒绝：以前这里调用无参的 stop()，把所有项目的预览一起关掉，
        // 而调用方只是忘了传 project。
        return rejected(action, NO_PROJECT_REASON)
      }
      const stopped = await manager.stop(projectPath, platform === '' ? undefined : platform)
      return {
        ok: true,
        action,
        status: 'closed',
        project: projectPath,
        ...(platform === '' ? {} : { platform }),
        text: stopped === 0
          ? `No preview was running for ${platform === '' ? projectPath : `${platform} in ${projectPath}`}.`
          : `Stopped ${stopped} preview server(s) for ${platform === '' ? projectPath : `${platform} in ${projectPath}`}.`,
      }
    }

    // action === 'start'
    const projectPath = resolveProjectPath(args.project, workspace)
    if (projectPath === undefined) {
      return rejected(action, NO_PROJECT_REASON)
    }
    const problem = projectProblem(projectPath)
    if (problem !== undefined) return rejected(action, problem, { project: projectPath })

    const platform = (args.platform ?? DEFAULT_PLATFORM).trim()
    if (platform === '') return rejected(action, '`platform` must not be empty.', { project: projectPath })

    const port = args.port
    if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65_535)) {
      return rejected(action, '`port` must be an integer between 1 and 65535.', { project: projectPath, platform })
    }

    try {
      const status = await manager.start({
        projectPath,
        platform,
        ...(port === undefined ? {} : { port }),
      })
      return viewOf(status, action)
    } catch (error) {
      if (error instanceof PreviewRejectedError) {
        return rejected(action, error.message, compact({
          project: projectPath,
          platform,
          root: previewRootOf(projectPath, platform),
        }) as Partial<PreviewView>)
      }
      const reason = error instanceof Error ? error.message : String(error)
      return rejected(action, `Preview server failed to start: ${reason}`, compact({
        project: projectPath,
        platform,
        root: previewRootOf(projectPath, platform),
      }) as Partial<PreviewView>)
    }
  },
  presentCall(args) {
    const action = args.action ?? 'start'
    const platform = args.platform ?? DEFAULT_PLATFORM
    if (action === 'status') return { card: 'generic', title: 'cocos_preview status', kind: 'read' }
    if (action === 'stop') return { card: 'generic', title: `cocos_preview stop ${platform}`, kind: 'execute' }
    return { card: 'generic', title: `cocos_preview ${platform}`, kind: 'execute' }
  },
})

/** Register `cocos_preview` on a context. */
export function registerPreviewTools(ctx: Context): void {
  ctx.tools.register(previewTool)
}

/** Re-exported for verification scripts and the plugin's load log. */
export { previewTool, DEFAULT_PREVIEW_PORT }
