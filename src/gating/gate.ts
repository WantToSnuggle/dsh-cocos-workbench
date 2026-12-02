/**
 * 工具开关本体：每个 agent scope 一层 deny mask，外加让 mask 与工作区决定保持同步的钩子。
 *
 * The structure follows `dsh-windows-mcp`'s desktop gate, which is the proven
 * implementation of this pattern in the same host. Three of its details are
 * load-bearing rather than stylistic, and each has a comment at the point where
 * it matters:
 *
 * - `applying` breaks the `tools/change` → `reapply()` → `restrict()` →
 *   `tools/change` cycle that otherwise stacks orphan masks forever.
 * - `agent/pre-step` is a Cordis WATERFALL and must hand the chain back.
 * - The scope comes from `agent.ctx`, never from the plugin's own `ctx`; a
 *   restriction placed on the plugin context would mask the tools for every
 *   session in the process.
 * - 每个 agent（含子 agent）各自一层 mask。父子 agent 的 scope **不是**父子关系：
 *   `@deepseek-ai/dsh-agent-presets` 把两者都挂在 preset 的 standing composition 下
 *   （`mount()`/`composeFrom()` 调 `bindScopeParent(agentKey, standing.key)`），互为兄弟，
 *   父的 restriction 到不了子。实测过：父被遮挡时子仍看得到。
 * - 决策的粒度是**工作区**，不是会话。一个 agent 读自己会话头上的 `cwd`，去 `store.ts`
 *   查这个工作区的记录；子 agent 的头上带着与父相同的 `cwd`（实测 414 个全部如此），
 *   所以父子天然一致，不需要再沿 lineage 复制决策。
 *
 * @module dsh-cocos-workbench/gating/gate
 */

import type { Context } from '@deepseek-ai/cordis'
import { GATEABLE_TOOLS } from './names.js'
import { createWorkspaceStore, workspaceKey, type WorkspaceStore } from './store.js'
import type { AppliedGate, GateDecision, GateMode } from './types.js'

/** The slice of a Cordis `Agent` this module reads. */
interface AgentLike {
  readonly ctx?: {
    get?: (name: string) => unknown
    readonly tools?: unknown
  }
  readonly session?: {
    readonly header?: {
      readonly id?: string
      readonly origin?: string
      readonly parentSession?: string
      /** 会话创建时的工作目录；这个会话所属的工作区就是它。 */
      readonly cwd?: string
    }
  }
}

/** What one agent's scope offers, once we have looked. */
interface ScopedTools {
  readonly restrict?: (filter: { deny?: readonly string[] }) => () => void
}

/** Options the plugin hands the gate. */
export interface GateOptions {
  /** 配置默认值：`true` 时记录文件里没有条目的工作区一律隐藏。 */
  readonly hidden: boolean
  /** Where warnings go; the plugin passes its logger. */
  readonly warn?: (message: string) => void
}

/**
 * gate 对外的句柄。
 *
 * 写入只走 `setWorkspaceEnabled()`：面板以及将来的任何入口都不该自己调 `restrict()`，
 * 否则「入口改的」和「`agent/pre-step` 修好的」会落在两个状态上。
 */
export interface Gate {
  /** Recompute and install (or remove) the mask for one agent. */
  applyToAgent(agent: unknown): void
  /** Drop the mask and the record for one agent. */
  release(agent: unknown): void
  /** Recompute for one agent, or for every agent we know about. */
  reapply(agent?: unknown): void
  /** 这个 agent 的工作区解析成什么、可见性如何、决策从哪来。 */
  decisionFor(agent: unknown): GateDecision
  /** Whether the Cocos prompt section should be suppressed for this scope. */
  isHidden(scope: unknown): boolean
  /** 读一个工作区的显式记录；`undefined` 表示未记录（跟随配置）。 */
  workspaceEnabled(key: string): boolean | undefined
  /** 记录一个工作区，并立即对所有已知 agent 全量重算。 */
  setWorkspaceEnabled(key: string, enabled: boolean): void
  /** 记录文件的位置；`null` 表示只在内存里。 */
  storePath(): string | null
  /** 开关是否会跨重启保留。 */
  isPersisted(): boolean
  /** The config default as a mode. */
  defaultMode(): GateMode
  /** Allow masking; called once every tool name is registered. */
  markReady(): void
  /** Remove every mask and every hook. */
  dispose(): void
}

/** A subagent is marked by its origin; it is the only kind that may lack its own `cwd`. */
function isSubagent(agent: AgentLike): boolean {
  return agent.session?.header?.origin === 'subagent'
}

/** The session id of one agent, when the session exposes one. */
function sessionIdOf(agent: AgentLike): string | undefined {
  const id = agent.session?.header?.id
  return typeof id === 'string' ? id : undefined
}

/** The session id of this agent's parent, when it has one. */
function parentSessionOf(agent: AgentLike): string | undefined {
  const id = agent.session?.header?.parentSession
  return typeof id === 'string' ? id : undefined
}

/** Narrow an unknown value to something with a callable `restrict`. */
function scopedToolsOf(agent: AgentLike): ScopedTools | undefined {
  const fromService = agent.ctx?.get?.('tools')
  const candidate = (fromService ?? agent.ctx?.tools) as ScopedTools | undefined
  if (candidate === undefined || candidate === null) return undefined
  if (typeof candidate.restrict !== 'function') return undefined
  return candidate
}

/**
 * Build the gate and install its lifecycle hooks.
 *
 * @param ctx — 插件上下文：用于事件、以及给记录文件定位 profile 目录。
 * @param options — 配置默认值与 warning 的去处。
 * @returns `apply`、工作台路由和提示段共用的 gate 句柄。
 */
export function installGate(ctx: Context, options: GateOptions): Gate {
  const warn = options.warn ?? (() => {})
  const store: WorkspaceStore = createWorkspaceStore({ ctx, warn })

  /** The mask installed on each agent scope, keyed by the agent object. */
  const applied = new WeakMap<object, AppliedGate>()
  /** Every agent we have seen, so `tools/change` can recompute all of them. */
  const live = new Set<object>()
  /** Session id → agent, for resolving a subagent's parent. */
  const bySession = new Map<string, object>()
  /** Set once `apply` has registered every name in {@link GATEABLE_TOOLS}. */
  let ready = false

  /**
   * True while this gate is itself mutating a tool layer.
   *
   * Installing or disposing a restriction runs `ScopedLayers.effect`, which
   * synchronously emits `tools/change`; the listener below would re-enter
   * `reapply()`, which used to stack one more `restrict()` per level. Every
   * level but the outermost lost its disposer (only the last handle is kept),
   * so each orphaned deny mask stayed on the agent scope forever — that is why
   * flipping such a switch back on never brought the tools back.
   */
  let applying = false

  const defaultMode: GateMode = options.hidden ? 'hidden' : 'visible'

  /** Find the agent object for a session id, if we have seen it. */
  function agentForSession(id: string | undefined): object | undefined {
    if (id === undefined) return undefined
    return bySession.get(id)
  }

  /**
   * 这个 agent 所属的工作区目录，取自会话头的 `cwd`。
   *
   * 正常情况下一步就返回：人类会话和子 agent 的头上都带 `cwd`。沿 `parentSession` 上溯只是
   * 兜底——万一某个子 agent 的头上没有，就用父 agent 的，因为子 agent 永远跑在父的工作区里。
   * 人类会话（包括 fork / resume 出来的）没有 `cwd` 就直接算「无法确定」，不借用别的会话。
   */
  function workspaceOf(agent: object): string | undefined {
    const seen = new Set<object>()
    let current: object = agent
    for (;;) {
      const like = current as AgentLike
      const cwd = like.session?.header?.cwd
      if (typeof cwd === 'string' && cwd !== '') return cwd
      if (!isSubagent(like) || seen.has(current)) return undefined
      seen.add(current)
      const parent = agentForSession(parentSessionOf(like))
      if (parent === undefined) return undefined
      current = parent
    }
  }

  /**
   * 解析一个 agent 的有效决策。
   *
   * 工作区有显式记录就用记录；没有记录、或者根本无法确定工作区，都跟随 `config.hidden`。
   * 「无法确定工作区」不另开特例：配置写的是 `hidden: false`（全局可见）时，一个没有 `cwd`
   * 的会话同样应该可见，那正是这个配置的用意——没有工作台可点的宿主靠它放行。
   */
  function decisionFor(agent: unknown): GateDecision {
    const fallback: GateDecision = { hidden: defaultMode === 'hidden', source: 'config', workspace: null }
    if (agent === null || typeof agent !== 'object') return fallback
    const cwd = workspaceOf(agent)
    if (cwd === undefined) return fallback
    const key = workspaceKey(cwd)
    const recorded = store.lookup(key)
    if (recorded === undefined) return { hidden: defaultMode === 'hidden', source: 'config', workspace: key }
    return { hidden: !recorded, source: 'workspace', workspace: key }
  }

  /** Remove the mask for one agent, if any. */
  function release(agent: unknown): void {
    if (agent === null || typeof agent !== 'object') return
    const previous = applied.get(agent)
    applied.delete(agent)
    if (previous !== undefined) {
      try {
        previous.dispose()
      } catch {
        // The agent scope may already be gone; there is nothing left to undo.
      }
    }
    live.delete(agent)
    const id = sessionIdOf(agent as AgentLike)
    if (id !== undefined && bySession.get(id) === agent) bySession.delete(id)
  }

  /**
   * Recompute and apply one agent's mask.
   *
   * @param agent — the agent whose scope should change.
   */
  function applyToAgent(agent: unknown): void {
    // Re-entrancy: see the `applying` comment above.
    if (applying) return
    if (agent === null || typeof agent !== 'object') return
    const like = agent as AgentLike
    live.add(agent)
    const id = sessionIdOf(like)
    if (id !== undefined) bySession.set(id, agent)

    // 子 agent 不自己决定什么——`decisionFor()` 查的是它所在工作区的记录——但它必须有
    // **自己的**一层 mask：它的 scope 与父的是兄弟（见模块注释），父的 mask 到不了它。
    // mask 挂在这个 agent 上并随它释放，所以工作区开关翻回去之后不会留下残留。
    if (!ready) return

    const scoped = scopedToolsOf(like)
    if (scoped === undefined) return

    const decision = decisionFor(agent)
    const key = decision.hidden ? GATEABLE_TOOLS.join(',') : ''
    const previous = applied.get(agent)
    if (previous !== undefined && previous.key === key) return

    applying = true
    try {
      if (previous !== undefined) {
        applied.delete(agent)
        try {
          previous.dispose()
        } catch {
          // Same as release(): a disposed scope has nothing to dispose.
        }
      }
      if (!decision.hidden) return
      try {
        applied.set(agent, { key, dispose: scoped.restrict!({ deny: [...GATEABLE_TOOLS] }) })
      } catch (error) {
        // An unknown name here means the registration and the gate disagree;
        // that must be visible, but it must not break the agent's step.
        warn(`could not hide the Cocos tools: ${String(error)}`)
      }
    } finally {
      applying = false
    }
  }

  /**
   * Recompute for one agent, or for every agent we know about.
   *
   * The lifecycle events are the primary source, but they cannot cover an agent
   * that was already running when this plugin loaded — a reload mid-session, or
   * a mask repaired by `agent/pre-step` after the events were missed. The
   * registry is the authoritative list of live agents, so it is consulted too;
   * it is optional (a bare test host has no `agents` service) and its absence
   * is not an error.
   *
   * @param agent — the one agent to update, or `undefined` for all of them.
   */
  function reapply(agent?: unknown): void {
    if (agent !== undefined) {
      applyToAgent(agent)
      return
    }
    for (const candidate of live) applyToAgent(candidate)
    try {
      const registry = typeof ctx.get === 'function' ? ctx.get('agents') : undefined
      const listed = (registry as { list?: () => unknown } | undefined)?.list?.()
      if (Array.isArray(listed)) for (const candidate of listed) applyToAgent(candidate)
    } catch {
      // The registry is optional; the lifecycle events already track the agents.
    }
  }

  /**
   * 记录一个工作区并立即生效。
   *
   * 对所有已知 agent 重算，而不是只重算某一个：同一个工作区可以同时有多个会话在跑，
   * 用户在面板里翻的是工作区，所有会话都得在这一次调用里跟上，不能留一个
   * 「工具表已经变了、另一个会话还是旧状态」的窗口。
   */
  function setWorkspaceEnabled(key: string, enabled: boolean): void {
    store.write(key, enabled)
    reapply()
  }

  const disposers: Array<() => void> = []
  if (typeof ctx.on === 'function') {
    const hook = (event: string, handler: (...args: any[]) => any): void => {
      try {
        const dispose = ctx.on(event as never, handler as never)
        if (typeof dispose === 'function') disposers.push(dispose as () => void)
      } catch (error) {
        warn(`could not listen for ${event}: ${String(error)}`)
      }
    }

    // The host fuses the agent onto the payload, so read `payload.agent`: the
    // payload object itself has no scope.
    hook('agent/created', (payload: { agent?: unknown }) => {
      applyToAgent(payload?.agent)
    })
    hook('agent/disposed', (payload: { agent?: unknown }) => {
      release(payload?.agent)
    })
    // Safety net for an agent created before this plugin loaded, and for an
    // agent whose workspace switch flipped between two steps.
    //
    // `agent/pre-step` is a Cordis WATERFALL, not a plain notification: the host
    // dispatches it as `waterfall('agent/pre-step', payload, () => ({ kind:
    // 'enter', messages }))` and then reads `decision.kind`. A listener that
    // does not call `next()` vetoes the rest of the chain *including* that
    // built-in, and its own return value becomes the decision — returning
    // `undefined` makes the loop throw "Cannot read properties of undefined
    // (reading 'kind')" and kills every turn before the step starts. Always
    // hand the chain back, whatever happened to the gate.
    hook('agent/pre-step', async (payload: { agent?: unknown }, next?: () => unknown) => {
      try {
        applyToAgent(payload?.agent)
      } catch {
        // A gate failure must never break the step.
      }
      return typeof next === 'function' ? next() : undefined
    })
    // The tools are registered during `apply`, after these hooks exist, so a
    // mask computed from a half-built registry has to be recomputed once the
    // full set is there.
    hook('tools/change', () => {
      reapply()
    })
  }

  return {
    applyToAgent,
    release,
    reapply,
    decisionFor,
    isHidden(scope: unknown): boolean {
      return decisionFor(scope).hidden
    },
    workspaceEnabled(key: string): boolean | undefined {
      return store.lookup(key)
    },
    setWorkspaceEnabled,
    storePath(): string | null {
      return store.file
    },
    isPersisted(): boolean {
      return store.isPersisted()
    },
    defaultMode(): GateMode {
      return defaultMode
    },
    markReady(): void {
      ready = true
      reapply()
    },
    dispose(): void {
      for (const candidate of [...live]) {
        const previous = applied.get(candidate)
        applied.delete(candidate)
        if (previous !== undefined) {
          try {
            previous.dispose()
          } catch {
            // Nothing left to undo.
          }
        }
      }
      live.clear()
      bySession.clear()
      for (const dispose of disposers.splice(0)) {
        try {
          dispose()
        } catch {
          // A listener that is already gone needs no cleanup.
        }
      }
    },
  }
}
