/**
 * `cocos_game` — 让 agent 在工作台的预览壳里试玩游戏。
 *
 * 三个动作：`run`（产物过期就构建，起预览，等工作台壳把游戏显示出来）、`act`（按顺序执行
 * 鼠标 / 键盘步骤，然后观测）、`stop`（结束会话，把控制权交还真人）。
 *
 * 输入不是发给另一个浏览器，而是发给用户正在看的那个壳：壳把步骤合成为和真人一样的鼠标 /
 * 键盘事件，画一个 agent 光标，用户看得见它在点哪里。观测（场景摘要、日志、截图）由壳
 * 报回 Host，这里整理成给模型的结果。试玩期间真人输入被壳拦下。
 *
 * @module dsh-cocos-workbench/tools/game-tools
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { defineTool } from '@deepseek-ai/dsh-tools'
import type { JsonValue, ToolOutputDefinition } from '@deepseek-ai/dsh-tools'
import type { Context } from '@deepseek-ai/cordis'

import { COCOS_GAME } from '../gating/names.js'
import { getPreviewManager, requirePreviewManager, PreviewRejectedError } from '../preview/manager.js'
import { AGENT_MESSAGES, AgentRequestError } from '../preview/server.js'
import type { AgentMetrics, AgentObserve, AgentResult, AgentShellInfo, AgentStep, PreviewServer } from '../preview/server.js'
import { runProject, RunRejectedError, resolveRunPlatform } from '../workbench/run.js'
import type { RunView } from '../workbench/run.js'
import { NO_PROJECT_REASON, resolveProjectPath, workspaceKeyOfAgent } from './project.js'

/** 截图落盘的位置：项目 `temp/` 下。绝不能是 `assets/`，那会触发一次重建。 */
const PLAYTEST_DIR = ['temp', 'playtest']

/** 一条指令最多带多少步骤。 */
const MAX_STEPS = 64

/** 步骤时长的总和上限；再长就该拆成几次调用。 */
const MAX_SCRIPT_MS = 20_000

const DEFAULT_WAIT_MS = 15_000
const DEFAULT_TIMEOUT_MS = 15_000

/** 面板壳看不见、后台壳也没顶上时的两种说法：关掉了接管 / 接管也没成功。 */
const HIDDEN_HINT_OFF = 'The workbench tab is throttled and the headless fallback is off (background:false). '
  + 'Retry without background:false to let the plugin drive a headless browser, or ask the user to bring the tab back.'
const HIDDEN_HINT_UNAVAILABLE = 'The workbench tab is throttled and the headless fallback could not start '
  + '(no Chromium browser found, or it failed to load the preview). Ask the user to bring the tab back.'

type Blocks = ReturnType<ToolOutputDefinition['render']>
type ImageBlock = Extract<Blocks[number], { type: 'image' }>

/** `ctx.attachments` 的结构描述：宿主给不出这个服务时截图只落盘、不附图。 */
interface AttachmentStoreLike {
  saveImage(input: { data: Uint8Array; mediaType: 'image/jpeg'; name?: string }): Promise<ImageBlock['attachment']>
}

/** 壳报回的运行状态。类型别名而不是 interface：工具运行时要求输出值满足 JsonValue。 */
type GameShell = {
  id: string
  visible: boolean
  gameReady: boolean
  sceneName: string | null
  fps: number | null
  buildStamp: string | null
  canvasWidth: number
  canvasHeight: number
  visibleWidth: number
  visibleHeight: number
  /** 壳现在的方向；模型据此知道自己看到的画面是横的还是竖的。 */
  orientation: 'landscape' | 'portrait'
  /** 画面铺满还是留边；留边时可见尺寸恒等于设计分辨率。 */
  fill: boolean
  /** 逐帧指标；`null` 项表示取不到，不是 0。 */
  metrics: AgentMetrics | null
  /** 游戏逻辑是否被暂停着；分不清这一位，会把「自己按了暂停」当成卡死。 */
  paused: boolean
  /** 当前时间缩放，1 是原速。 */
  timeScale: number
}

/** Shape handed back to the model; see {@link GAME_OUTPUT_SCHEMA}. */
type GameView = {
  ok: boolean
  action: string
  status: string
  text: string
  code?: string
  reason?: string
  hint?: string
  project?: string
  platform?: string
  taskId?: string
  url?: string
  applied?: number
  shell?: GameShell
  scene?: JsonValue[]
  probe?: JsonValue
  logs?: { lines: string[]; errors: string[]; truncated: boolean }
  screenshot?: { path: string; width: number; height: number; attached: boolean; attachment?: JsonValue }
}

const GAME_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: {
      type: 'boolean',
      required: true,
      description: 'False when the request was rejected, the shell could not be reached, or the shell refused the steps.',
    },
    action: { type: 'string', required: true, description: 'The action that produced this view.' },
    status: {
      type: 'string',
      required: true,
      description: '"ready" (game shown in the workbench), "building" (a build was started), "stopped", or "failed".',
    },
    code: { type: 'string', description: 'Stable failure code, e.g. "shell.absent", "shell.hidden", "shell.reloading", "agent.stopped", "preview.idle".' },
    reason: { type: 'string', description: 'Why it failed, in one sentence.' },
    hint: { type: 'string', description: 'What to do next.' },
    project: { type: 'string', description: 'Absolute project path.' },
    platform: { type: 'string', description: 'Platform whose build output is played.' },
    taskId: { type: 'string', description: 'Build task handle while status is "building".' },
    url: { type: 'string', description: 'Preview server URL.' },
    applied: { type: 'integer', description: 'Steps executed before the observation.' },
    shell: {
      type: 'json',
      description: 'Runtime state of the workbench shell: sceneName, fps, visible, gameReady, orientation, canvas/visible size, '
        + 'and `metrics` = { frameMs, logicMs, physicsMs, renderMs, presentMs, drawCalls, dispatches, instances, '
        + 'triangles, textureMb, bufferMb }. A `null` metric means "not available right now" (the frame has not been '
        + 'measured since a reload, or the engine did not report it) — it does not mean zero cost. Also `paused` '
        + '(game logic frozen) and `timeScale` (1 = normal speed); check `paused` before concluding a still picture '
        + 'means the game is stuck.',
    },
    scene: {
      type: 'array',
      items: { type: 'json' },
      description: 'Active nodes: path, components, `rect` = [x, y, w, h] in 0-1 of the canvas (y down), and useful component fields.',
    },
    probe: { type: 'json', description: 'Whatever the game\'s window.__cocosAgentProbe() returned, when the game defines it.' },
    logs: { type: 'json', description: '{ lines, errors, truncated } printed by the game since the previous call.' },
    screenshot: {
      type: 'object',
      additionalProperties: false,
      properties: {
        path: { type: 'string', description: 'Saved JPEG under <project>/temp/playtest.' },
        width: { type: 'integer' },
        height: { type: 'integer' },
        attached: { type: 'boolean', description: 'True when the image block was attached to this result.' },
        attachment: { type: 'json', description: 'Host attachment reference; opaque.' },
      },
      description: 'Present only when a screenshot was requested and the engine produced one.',
    },
    text: { type: 'string', required: true, description: 'The rendered summary.' },
  },
} as const

const STEP_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: {
    type: {
      type: 'string',
      enum: ['move', 'down', 'drag', 'up', 'click', 'key', 'wait'],
      required: true,
      description: '"move" hover to x/y; "down"/"up" press/release the left button; "drag" move with the button held; "click" press+release (count 2 = double); "key" press a key; "wait" pause.',
    },
    x: { type: 'number', description: 'Target x in the request\'s coordinate space.' },
    y: { type: 'number', description: 'Target y in the request\'s coordinate space.' },
    durationMs: { type: 'integer', description: 'move/drag/click travel time; default 120.' },
    code: { type: 'string', description: 'key only: KeyboardEvent.code, e.g. "Space", "KeyR", "Enter", "ArrowUp".' },
    down: { type: 'boolean', description: 'key only: true = keydown only, false = keyup only; omit to tap.' },
    holdMs: { type: 'integer', description: 'key only: how long to hold when tapping; default 60.' },
    count: { type: 'integer', description: 'click only: 1 or 2.' },
    ms: { type: 'integer', description: 'wait only: milliseconds.' },
  },
  description: 'One input step.',
} as const

function compact<T extends Record<string, unknown>>(source: T): T {
  const result: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined) result[key] = value
  }
  return result as T
}

function clamp(value: unknown, low: number, high: number, fallback: number): number {
  const number = typeof value === 'number' && Number.isFinite(value) ? value : fallback
  return Math.min(high, Math.max(low, number))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function optionalNumber(step: Record<string, unknown>, key: string): number | undefined {
  const value = step[key]
  if (value === undefined) return undefined
  if (!finite(value)) throw new Error(`Step ${JSON.stringify(step.type)}: \`${key}\` must be a number.`)
  return value
}

/**
 * 校验并整理步骤，只放行每种步骤真正用得到的字段。
 *
 * 在这里拦下 malformed 步骤，不让它白跑一趟壳。
 */
export function normaliseSteps(raw: unknown): AgentStep[] {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) throw new Error('`steps` must be an array of step objects.')
  if (raw.length > MAX_STEPS) throw new Error(`\`steps\` may hold at most ${MAX_STEPS} steps; split the script.`)

  const steps: AgentStep[] = []
  raw.forEach((entry: unknown, index: number) => {
    if (!isRecord(entry)) throw new Error(`steps[${index}] must be an object.`)
    const type = entry.type
    if (typeof type !== 'string' || !['move', 'down', 'drag', 'up', 'click', 'key', 'wait'].includes(type)) {
      throw new Error(`steps[${index}]: \`type\` must be move, down, drag, up, click, key or wait.`)
    }
    const where = `steps[${index}] (${type})`
    const needsPoint = type === 'move' || type === 'drag' || type === 'click'
    const x = optionalNumber(entry, 'x')
    const y = optionalNumber(entry, 'y')
    if (needsPoint && (x === undefined || y === undefined)) throw new Error(`${where}: needs numeric \`x\` and \`y\`.`)
    if ((x === undefined) !== (y === undefined)) throw new Error(`${where}: \`x\` and \`y\` come together.`)

    const step: AgentStep = { type } as AgentStep
    if (x !== undefined && y !== undefined) {
      step.x = x
      step.y = y
    }
    if (type === 'move' || type === 'drag' || type === 'click') {
      const duration = optionalNumber(entry, 'durationMs')
      if (duration !== undefined) step.durationMs = clamp(Math.round(duration), 0, 5000, 120)
    }
    if (type === 'click') {
      const count = optionalNumber(entry, 'count')
      if (count !== undefined) step.count = count === 2 ? 2 : 1
    }
    if (type === 'key') {
      if (typeof entry.code !== 'string' || !/^[A-Za-z][A-Za-z0-9]{0,31}$/.test(entry.code)) {
        throw new Error(`${where}: needs a \`code\` such as "Space" or "KeyR".`)
      }
      step.code = entry.code
      if (entry.down !== undefined) {
        if (typeof entry.down !== 'boolean') throw new Error(`${where}: \`down\` must be a boolean.`)
        step.down = entry.down
      }
      const hold = optionalNumber(entry, 'holdMs')
      if (hold !== undefined) step.holdMs = clamp(Math.round(hold), 0, 5000, 60)
    }
    if (type === 'wait') {
      const ms = optionalNumber(entry, 'ms')
      step.ms = ms === undefined ? 0 : clamp(Math.round(ms), 0, 20_000, 0)
    }
    steps.push(step)
  })

  const total = steps.reduce((sum, step) => {
    if (step.type === 'wait') return sum + (step.ms ?? 0)
    if (step.type === 'key') return sum + (step.down === undefined ? (step.holdMs ?? 60) : 0)
    let cost = step.durationMs ?? 120
    if (step.type === 'click') cost = cost + (step.count === 2 ? 200 : 100)
    return sum + cost
  }, 0)
  if (total > MAX_SCRIPT_MS) throw new Error(`\`steps\` take ${total}ms in total; the limit is ${MAX_SCRIPT_MS}ms. Split them.`)
  return steps
}

/** 观测选项：`scene` 与 `logs` 默认都带，截图默认不带。 */
function observeOf(raw: unknown): AgentObserve {
  if (raw === undefined || raw === null) return { scene: true, logs: true }
  if (!isRecord(raw)) throw new Error('`observe` must be an object such as {"scene":true,"logs":true,"screenshot":false}.')
  const observe: AgentObserve = {}
  if (raw.scene === undefined || raw.scene === true) observe.scene = true
  if (raw.logs === undefined || raw.logs === true) observe.logs = true
  if (raw.screenshot === true) observe.screenshot = true
  if (raw.maxSide !== undefined) {
    if (!finite(raw.maxSide)) throw new Error('`observe.maxSide` must be a number.')
    observe.maxSide = clamp(Math.round(raw.maxSide), 160, 1440, 1440)
  }
  return observe
}

/**
 * 把壳的两种来源统一成对模型的那一种形状。
 *
 * `AgentShellInfo`（注册表，`run` 等壳时拿到）与 `AgentResult.shell`（`act` 的回答）
 * 现在是同一套字段，所以两个分支只差在类型上，数值都照搬。
 *
 * 以前这里用 `'canvasWidth' in info` 判别：注册表从来没有这个字段，于是 `run` 返回的壳
 * 恒为空壳（fps / 画布尺寸全是 null / 0），模型据此以为游戏没在渲染。
 */
function shellOf(info: AgentShellInfo | GameShell): GameShell {
  return {
    id: info.id,
    visible: info.visible,
    gameReady: info.gameReady,
    sceneName: info.sceneName,
    fps: info.fps,
    buildStamp: info.buildStamp,
    canvasWidth: info.canvasWidth,
    canvasHeight: info.canvasHeight,
    visibleWidth: info.visibleWidth,
    visibleHeight: info.visibleHeight,
    orientation: info.orientation,
    fill: info.fill,
    metrics: info.metrics,
    paused: info.paused,
    timeScale: info.timeScale,
  }
}

/**
 * 失败的回答。
 *
 * 与成功的形状保持一致：模型看到 `shell` / `logs` / `scene` 缺席时，会按成功的形状去读
 * （`r.logs.slice(...)`），然后在错误处理里再炸一次。所以这里把「什么都没做」也显式写出来，
 * 而不是留一堆 undefined。
 *
 * @param action - 产生这个回答的动作。
 * @param code - 稳定错误码。
 * @param reason - 一句话说明。
 * @param extra - 调用方已知的上下文（项目、平台、壳状态）。
 */
function failed(
  action: string,
  code: string,
  reason: string,
  extra: Partial<GameView> = {},
): GameView {
  const view: GameView = {
    ok: false,
    action,
    status: 'failed',
    code,
    reason,
    text: reason,
    // 什么都没执行：显式给 0，别让模型从缺失里推断。
    applied: 0,
    logs: { lines: [], errors: [], truncated: false },
    ...extra,
  }
  return view
}

function describeShell(shell: GameShell): string {
  const parts = [
    `scene ${shell.sceneName ?? '(none)'}`,
    `fps ${shell.fps ?? '?'}`,
    shell.visible ? 'visible' : 'HIDDEN',
    shell.gameReady ? 'game ready' : 'game NOT ready',
  ]
  if (shell.canvasWidth > 0) parts.push(`canvas ${shell.canvasWidth}x${shell.canvasHeight}`)
  // 可见尺寸与画布尺寸不同才值得写：留边时它就是设计分辨率，写出来反而误导。
  if (shell.visibleWidth > 0 && (shell.visibleWidth !== shell.canvasWidth || shell.visibleHeight !== shell.canvasHeight)) {
    parts.push(`visible ${shell.visibleWidth}x${shell.visibleHeight}`)
  }
  parts.push(shell.fill ? 'fill' : 'letterbox')
  parts.push(shell.orientation)
  // 暂停与变速只在生效时写：原速未暂停是绝大多数情况，写进摘要只是噪声。
  // 但一旦生效就必须写，否则模型看到画面不动会当成卡死。
  if (shell.paused) parts.push('PAUSED')
  if (shell.timeScale !== 1) parts.push(`time x${shell.timeScale}`)
  if (shell.buildStamp !== null) parts.push(`build ${shell.buildStamp}`)
  // 帧耗时与 DrawCall 是「为什么卡」的两个首要判据，写进摘要模型才不用另开一次观测。
  // 取不到的项不写：留空比写 `—` 更不容易被当成 0。
  const metrics = shell.metrics
  if (metrics !== null) {
    const timings = [
      metrics.frameMs === null ? null : `frame ${metrics.frameMs.toFixed(1)}ms`,
      metrics.logicMs === null ? null : `logic ${metrics.logicMs.toFixed(1)}ms`,
      metrics.physicsMs === null ? null : `phys ${metrics.physicsMs.toFixed(1)}ms`,
      metrics.renderMs === null ? null : `render ${metrics.renderMs.toFixed(1)}ms`,
    ].filter((part): part is string => part !== null)
    if (timings.length > 0) parts.push(timings.join(' '))
    if (metrics.drawCalls !== null) parts.push(`${metrics.drawCalls} draw calls`)
  }
  return parts.join(' · ')
}

function describeScene(scene: readonly unknown[]): string[] {
  const lines = [`scene (${scene.length} node(s); rect = [x, y, w, h] in 0-1 of the canvas, y down):`]
  for (const entry of scene) {
    if (!isRecord(entry)) continue
    const path = typeof entry.path === 'string' ? entry.path : '?'
    const parts = [`  ${path}`]
    if (Array.isArray(entry.rect)) parts.push(`rect [${entry.rect.join(', ')}]`)
    const components = Array.isArray(entry.components) ? entry.components.map(String) : []
    for (const name of components) {
      const fields = entry[name]
      if (name === 'cc.UITransform' || name === 'cc.Canvas' || name === 'cc.Widget') continue
      if (isRecord(fields)) parts.push(`${name} ${JSON.stringify(fields)}`)
      else parts.push(name)
    }
    lines.push(parts.join('  '))
  }
  return lines
}

function renderView(view: GameView): string {
  const lines: string[] = []
  if (view.action === 'run' && view.status === 'building') {
    lines.push(`The build output was stale, so build ${view.taskId ?? '?'} (${view.platform ?? ''}) was started.`)
    lines.push('The workbench preview switches to the new build by itself when the build settles; then call cocos_game again.')
    return lines.join('\n')
  }
  if (view.action === 'stop') {
    lines.push(view.code === undefined ? 'The agent playtest session is over; the user can play again.' : (view.text ?? ''))
    return lines.join('\n')
  }
  if (view.action === 'run' && view.shell === undefined) {
    lines.push(view.text ?? '')
    return lines.join('\n')
  }
  // run 不执行任何步骤：写「applied 0 step(s)」会让人以为步骤丢了。
  const head = view.action === 'run'
    ? `run · ${view.shell !== undefined ? describeShell(view.shell) : 'no shell report'}`
    : `${view.action} applied ${view.applied ?? 0} step(s) · ${view.shell !== undefined ? describeShell(view.shell) : 'no shell report'}`
  lines.push(head)
  if (view.reason !== undefined) lines.push(view.reason)
  if (view.scene !== undefined) lines.push(...describeScene(view.scene))
  if (view.probe !== undefined) lines.push(`probe: ${JSON.stringify(view.probe).slice(0, 2000)}`)
  if (view.logs !== undefined) {
    const logs = view.logs
    lines.push(`logs (${logs.lines.length} line(s), ${logs.errors.length} error(s)${logs.truncated ? ', truncated' : ''}):`)
    for (const line of logs.lines.slice(-20)) lines.push(`  ${line}`)
    for (const line of logs.errors) lines.push(`  ! ${line}`)
  }
  if (view.screenshot !== undefined) {
    lines.push(`screenshot: ${view.screenshot.path} (${view.screenshot.width}x${view.screenshot.height}${view.screenshot.attached ? ', attached' : ''})`)
  }
  return lines.join('\n')
}

function finish(view: GameView): GameView {
  view.text = renderView(view)
  return view
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => {
    const timer = setTimeout(resolveSleep, ms)
    timer.unref?.()
  })
}

/**
 * 等工作台壳把游戏显示出来；超时或调用被取消时返回 `undefined`。
 *
 * @param owner - 发起这次试玩的会话。只等它自己的壳：同一个项目上另开一个会话时，
 *   等别人的壳等于把游戏在别人面板里点起来。
 */
async function waitForShell(
  server: PreviewServer,
  waitMs: number,
  signal: AbortSignal | undefined,
  owner: string,
  background = true,
): Promise<AgentShellInfo | undefined> {
  const deadline = Date.now() + waitMs
  server.setAgentWantsShell(true, owner)
  try {
    for (;;) {
      const remaining = deadline - Date.now()
      const shell = await server.prepareShell(owner, background, Math.max(1000, remaining), signal)
      if (shell !== undefined && shell.visible && shell.gameReady) return shell
      if (signal?.aborted === true || Date.now() >= deadline) return undefined
      await sleep(250)
    }
  } finally {
    // 带上 owner：等壳是这一屏的事，结束时只清自己那一位置，别把别的会话的等待一起清掉。
    server.setAgentWantsShell(false, owner)
  }
}

/**
 * `shell.hidden` 该给什么建议：关掉了接管、还是接管本身起不来，是两件事。
 *
 * @param background - 这次调用有没有允许后台壳接管。
 */
function hiddenHint(background: boolean): string {
  return background ? HIDDEN_HINT_UNAVAILABLE : HIDDEN_HINT_OFF
}

/** The plugin context, captured at registration: the attachment store is read off it per call. */
let pluginContext: Context | undefined

function attachmentStoreOf(): AttachmentStoreLike | undefined {
  const ctx = pluginContext
  if (ctx === undefined) return undefined
  try {
    const store = ctx.get('attachments') as unknown
    if (typeof store === 'object' && store !== null && typeof (store as AttachmentStoreLike).saveImage === 'function') {
      return store as AttachmentStoreLike
    }
  } catch {
    // 宿主没有这个服务：截图照样落盘，只是不附图。
  }
  return undefined
}

/** 把壳截的图落盘，并在宿主支持时登记成附件，随结果带给模型。 */
async function saveScreenshot(
  projectPath: string,
  shot: { dataUrl: string; width: number; height: number },
): Promise<NonNullable<GameView['screenshot']>> {
  const dir = join(projectPath, ...PLAYTEST_DIR)
  mkdirSync(dir, { recursive: true })
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)
  const path = join(dir, `shot-${stamp}-${Date.now() % 1000}.jpg`)
  const base64 = shot.dataUrl.slice(shot.dataUrl.indexOf(',') + 1)
  const bytes = Buffer.from(base64, 'base64')
  writeFileSync(path, bytes)
  const view: NonNullable<GameView['screenshot']> = { path, width: shot.width, height: shot.height, attached: false }
  const store = attachmentStoreOf()
  if (store !== undefined) {
    try {
      view.attachment = await store.saveImage({ data: new Uint8Array(bytes), mediaType: 'image/jpeg', name: `playtest-${stamp}.jpg` }) as unknown as JsonValue
      view.attached = true
    } catch {
      // 登记失败不影响试玩：路径已经在结果里。
    }
  }
  return view
}

function buildFailureOf(view: Extract<RunView, { phase: 'failed' }>, action: string, project: string, platform: string): GameView {
  return {
    ok: false,
    action,
    status: 'failed',
    project,
    platform,
    taskId: view.taskId,
    reason: view.errorLine ?? 'The previous build of this exact content failed; nothing changed since.',
    text: `Build ${view.taskId} failed: ${view.errorLine ?? '(no error line)'}`
      + (view.logPath === null ? '' : `\nlog: ${view.logPath}`),
  }
}

/** `cocos_game`: run the game in the workbench preview and play it. */
const gameTool = defineTool({
  name: COCOS_GAME,
  description:
    'Play the game in the Cocos workbench preview as the agent: run it, inject mouse and keyboard steps, '
    + 'and read back what happened. The user watches every step on a highlighted agent cursor, and human '
    + 'input is locked while the agent is playing.\n'
    + '- action "run" (default): build if the output is stale, serve it, wait for the workbench preview to '
    + 'show the game. Answers {status:"ready"} or {status:"building", taskId} (it never waits for a build).\n'
    + '- action "act": run `steps` in order, then observe. Without `steps` it only observes.\n'
    + '- action "stop": end the playtest session and hand control back to the user.\n'
    + 'Coordinates are x/y in 0-1 of the game canvas (y down), or `space:"design"` for UI pixels (y up). '
    + '`scene[].rect` tells where a node is on screen: click its center.\n'
    + 'Pass `orientation` ("landscape" or "portrait") to switch the shell before the steps run, so a game that '
    + 'reflows on resize can be checked in both; `shell.orientation` reports where it ended up.\n'
    + 'Pass `fill: true` when the game is letterboxed and you need its other layout: with the default letterbox '
    + '`view.getVisibleSize()` stays pinned to the design resolution, so a game that picks its layout from that '
    + 'size never leaves the one it started in. Filling resets the design resolution, so only use it on games '
    + 'that react to resize; `shell.fill` reports the state back.\n'
    + 'Steps: move {x,y,durationMs?}; down {x,y?}; drag {x,y,durationMs?}; up {x,y?}; click {x,y,count?:1|2}; '
    + 'key {code,down?,holdMs?} (W/A/S/D also drive the virtual stick, exactly as when a person presses them); '
    + 'wait {ms}.\n'
    + 'observe: {scene?, logs?, screenshot?, maxSide?}. scene = active nodes with their rect, Label text and the '
    + 'game components\' own fields (score, lives, positions); logs = console output and uncaught errors since '
    + 'the previous call; screenshot = a JPEG of the canvas saved under <project>/temp/playtest, attached to the '
    + 'result when the host supports image attachments. The screenshot is taken at the canvas\'s own pixel size '
    + '(maxSide defaults to 1440), so it stays readable on a high-density phone shell. scene and logs default to '
    + 'true. If the game defines window.__cocosAgentProbe(), its return value comes back as `probe`.\n'
    + 'Failure codes: "shell.absent" (the workbench preview is not open), "shell.hidden" (its tab is in the '
    + 'background and the headless fallback was disabled), "shell.reloading" (a rebuild just '
    + 'swapped the game), "agent.stopped" (the user pressed stop), "preview.idle" (call action "run" first). '
    + 'When the workbench tab is hidden or throttled the plugin starts its own headless browser on the same '
    + 'device page and keeps playing there, so the user can switch away; pass background:false to disable that. '
    + 'A rebuild restarts the game and resets progress. The session — and the human-input lock — ends by itself '
    + 'after 60 seconds without a cocos_game call, or at once with action "stop"; call "stop" when the test is done. '
    + 'Never call this tool in parallel with itself.',
  parameters: {
    action: {
      type: 'string',
      enum: ['run', 'act', 'stop'],
      description: 'What to do: "run" (default) shows the game in the workbench, "act" plays steps and observes, "stop" ends the session.',
    },
    project: {
      type: 'string',
      description: 'Absolute path to the Cocos project. Defaults to the configured session project.',
    },
    platform: {
      type: 'string',
      description: 'Platform whose build output is played, e.g. "web-mobile". Defaults to the workbench selection.',
    },
    force: { type: 'boolean', description: 'run only: rebuild even when the output looks fresh.' },
    waitMs: { type: 'integer', description: `run only: how long to wait for the workbench preview to show the game. Default ${DEFAULT_WAIT_MS}.` },
    steps: {
      type: 'array',
      items: STEP_SCHEMA,
      description: 'act only: the input script, executed in order before the observation.',
    },
    observe: {
      type: 'object',
      additionalProperties: false,
      properties: {
        scene: { type: 'boolean', description: 'Active nodes with rect and component fields. Default true.' },
        logs: { type: 'boolean', description: 'Console output and uncaught errors since the last call. Default true.' },
        screenshot: { type: 'boolean', description: 'JPEG of the canvas. Default false.' },
        maxSide: { type: 'integer', description: 'Longest side of the screenshot in pixels, up to 1440. Default 1440: the canvas is captured at its own pixel size so text stays readable.' },
      },
      description: 'What to bring back after the steps.',
    },
    space: {
      type: 'string',
      enum: ['normalized', 'design'],
      description: 'Coordinate space of step x/y: "normalized" (0-1 of the canvas, y down, default) or "design" (UI pixels, y up).',
    },
    settleMs: { type: 'integer', description: 'act only: wait this long after the steps before observing. Default 120.' },
    orientation: {
      type: 'string',
      enum: ['landscape', 'portrait'],
      description: 'act only: switch the shell to this orientation before running the steps. Use it to check both layouts of a game that reflows on resize; the shell reports the orientation it ended up in.',
    },
    fill: {
      type: 'boolean',
      description: 'act only: stretch the game across the whole screen instead of letterboxing it at its design ratio. Needed when a game decides its layout from view.getVisibleSize(): with the default letterbox that size stays pinned to the design resolution, so such a game never reaches its other layout. Resets the design resolution, so only correct for games that react to resize; the shell reports the state back as shell.fill.',
    },
    paused: {
      type: 'boolean',
      description: 'act only: pause (true) or resume (false) game logic. This is a state, not a one-shot action — after `paused: true` every later call also runs paused until you pass `paused: false`. Pausing stops logic only, not rendering, so the last frame stays on screen and a screenshot still works. Use it to freeze a moment and inspect node positions or component fields without the scene moving under you; read the state back as shell.paused.',
    },
    timeScale: {
      type: 'number',
      description: 'act only: scale game time, clamped to 0.05–4 (1 = normal speed). Below 1 is slow motion — useful to watch a fast animation or a collision resolve frame by frame; above 1 fast-forwards a wait. Applies to every scheduled callback, tween and animation timer at once. Above 4 physics steps get too coarse and objects start tunnelling, so the cap is deliberate. Read it back as shell.timeScale.',
    },
    timeoutMs: { type: 'integer', description: `act only: give up on the shell after this long. Default ${DEFAULT_TIMEOUT_MS}.` },
    background: {
      type: 'boolean',
      description: 'When the workbench shell cannot run (its tab is hidden or throttled), let the plugin drive a headless browser instead. Default true; pass false to fail with shell.hidden instead.',
    },
  },
  output: {
    schema: GAME_OUTPUT_SCHEMA,
    render(_args, value) {
      const view = value as unknown as GameView
      const blocks: Blocks = [{ type: 'text', text: view.text }]
      if (view.screenshot?.attachment !== undefined && view.screenshot.attachment !== null) {
        blocks.push({ type: 'image', attachment: view.screenshot.attachment as unknown as ImageBlock['attachment'] })
      }
      return blocks
    },
  },
  async execute(args, exec): Promise<GameView> {
    const action = args.action ?? 'run'
    // 会话身份：同一个项目的两个会话共用一台预览服务器，试玩指令必须认人。
    // 没有会话上下文时退化成空串，与老壳（不带 sid）同组，保持旧行为。
    const owner = exec.agent === undefined ? '' : String(exec.agent.id)
    const workspace = workspaceKeyOfAgent(exec.agent)
    const projectPath = resolveProjectPath(args.project, workspace)
    if (projectPath === undefined) {
      return { ok: false, action, status: 'failed', code: 'no-project', reason: NO_PROJECT_REASON, text: NO_PROJECT_REASON }
    }
    let platform: string
    try {
      platform = resolveRunPlatform(args.platform, workspace)
    } catch (error) {
      return failed(action, 'platform.invalid', error instanceof Error ? error.message : String(error), { project: projectPath })
    }

    if (action === 'stop') {
      const server = getPreviewManager()?.serverFor(projectPath, platform)
      // 带上会话：同一个项目的两个会话共用一个服务器，这一句只该结束自己那一屏的试玩。
      // 没有会话上下文（`''`）时按全局结束，保持旧行为。
      const ended = server?.endAgentSession('stop', owner === '' ? undefined : owner) ?? false
      return {
        ok: true,
        action,
        status: 'stopped',
        project: projectPath,
        platform,
        text: ended
          ? 'The agent playtest session is over; control is back with the user.'
          : 'No agent playtest session was running.',
      }
    }

    if (action === 'run') {
      let outcome: RunView
      try {
        outcome = await runProject({ project: projectPath, platform, force: args.force === true, ...(workspace === undefined ? {} : { workspace }) })
      } catch (error) {
        if (error instanceof RunRejectedError || error instanceof PreviewRejectedError) {
          return failed(action, error instanceof RunRejectedError ? error.code : 'preview.failed', error.message, {
            project: projectPath,
            platform,
            ...(error instanceof RunRejectedError && error.hint !== undefined ? { hint: error.hint } : {}),
          })
        }
        throw error
      }
      if (outcome.phase === 'building') {
        return finish({
          ok: true,
          action,
          status: 'building',
          project: projectPath,
          platform: outcome.platform,
          taskId: outcome.taskId,
          text: '',
        })
      }
      if (outcome.phase === 'failed') return finish(buildFailureOf(outcome, action, projectPath, platform))

      const server = requirePreviewManager().serverFor(projectPath, outcome.platform)
      if (server === undefined) {
        return failed(action, 'preview.idle', AGENT_MESSAGES.idle, { project: projectPath, platform: outcome.platform })
      }
      const shell = await waitForShell(
        server,
        clamp(args.waitMs, 1000, 60_000, DEFAULT_WAIT_MS),
        exec.signal,
        owner,
        args.background !== false,
      )
      if (shell === undefined) {
        return {
          ok: false,
          action,
          status: 'ready',
          code: 'shell.absent',
          reason: AGENT_MESSAGES.absent,
          hint: 'The panel switches to the preview on its own; once the game is on screen, call cocos_game again.',
          project: projectPath,
          platform: outcome.platform,
          url: outcome.url,
          text: AGENT_MESSAGES.absent,
        }
      }
      return finish({
        ok: true,
        action,
        status: 'ready',
        project: projectPath,
        platform: outcome.platform,
        url: outcome.url,
        shell: shellOf(shell),
        text: '',
      })
    }

    // action === 'act'
    const server = getPreviewManager()?.serverFor(projectPath, platform)
    if (server === undefined || server.status().state !== 'listening') {
      return failed(action, 'preview.idle', AGENT_MESSAGES.idle, { project: projectPath, platform })
    }
    let steps: AgentStep[]
    let observe: AgentObserve
    try {
      steps = normaliseSteps(args.steps)
      observe = observeOf(args.observe)
    } catch (error) {
      return failed(action, 'steps.invalid', error instanceof Error ? error.message : String(error), { project: projectPath, platform })
    }

    let result: AgentResult
    try {
      result = await server.agentRequest(
        {
          steps,
          observe,
          space: args.space === 'design' ? 'design' : 'normalized',
          settleMs: clamp(args.settleMs, 0, 5000, 120),
          ...(args.orientation === 'portrait' || args.orientation === 'landscape'
            ? { orientation: args.orientation }
            : {}),
          ...(typeof args.fill === 'boolean' ? { fill: args.fill } : {}),
          ...(typeof args.paused === 'boolean' ? { paused: args.paused } : {}),
          // 只接受正数：壳侧会把越界值夹到 0.05–4，但 0 与负数在这里就是无效输入，
          // 放下去会被夹成 0.05，模型看到的是一个自己没要过的速度。
          ...(typeof args.timeScale === 'number' && Number.isFinite(args.timeScale) && args.timeScale > 0
            ? { timeScale: args.timeScale }
            : {}),
        },
        { timeoutMs: clamp(args.timeoutMs, 1000, 60_000, DEFAULT_TIMEOUT_MS), signal: exec.signal, owner, background: args.background !== false },
      )
    } catch (error) {
      if (error instanceof AgentRequestError) {
        const view = failed(action, error.code, error.message, { project: projectPath, platform })
        if (error.code === 'shell.absent' || error.code === 'preview.idle') {
          view.hint = 'Call cocos_game with action "run" and keep the workbench tab visible.'
        }
        if (error.code === 'shell.hidden') view.hint = hiddenHint(args.background !== false)
        return view
      }
      throw error
    }

    const base = { project: projectPath, platform, applied: result.applied, shell: result.shell }
    if (!result.ok) {
      const view = failed(action, result.code ?? 'agent.failed', result.message ?? 'The workbench shell refused the command.', base)
      if (result.code === 'shell.hidden') view.hint = hiddenHint(args.background !== false)
      return view
    }
    if (!result.shell.visible) {
      return failed(action, 'shell.hidden', AGENT_MESSAGES.hidden, { ...base, hint: hiddenHint(args.background !== false) })
    }

    const view = compact({
      ok: true,
      action,
      status: 'ready',
      ...base,
      ...(result.scene === undefined ? {} : { scene: [...result.scene] as JsonValue[] }),
      ...('probe' in result ? { probe: result.probe as JsonValue } : {}),
      ...(result.logs === undefined ? {} : {
        logs: { lines: [...result.logs.lines], errors: [...result.logs.errors], truncated: result.logs.truncated },
      }),
    }) as GameView
    if (result.screenshot !== undefined && result.screenshot !== null) {
      try {
        view.screenshot = await saveScreenshot(projectPath, result.screenshot)
      } catch (error) {
        // 截图落不了盘不该让这次试玩白做：观测结果照常带回，只说明截图没存成。
        view.reason = `The screenshot could not be saved: ${error instanceof Error ? error.message : String(error)}`
      }
    } else if (observe.screenshot === true) {
      view.reason = 'A screenshot was asked for, but the engine rendered no frame in time; retry with a larger settleMs.'
    }
    return finish(view)
  },
  presentCall(args) {
    const action = args.action ?? 'run'
    if (action === 'stop') return { card: 'generic', title: 'cocos_game stop', kind: 'execute' }
    const count = Array.isArray(args.steps) ? args.steps.length : 0
    return {
      card: 'generic',
      title: action === 'run' ? 'cocos_game run' : `cocos_game act (${count} step${count === 1 ? '' : 's'})`,
      kind: 'execute',
    }
  },
})

/** Register `cocos_game` on a context. */
export function registerGameTools(ctx: Context): void {
  pluginContext = ctx
  ctx.tools.register(gameTool)
}

export { gameTool }
