/**
 * The session switch itself: one deny mask per agent scope, and the hooks that
 * keep it in step with the conversation's decision.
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
 * - Every agent gets its own mask, subagents included. Their scope is NOT a
 *   child of the parent's: `@deepseek-ai/dsh-agent-presets` parents both agent
 *   scopes to the preset's standing composition (`mount()`/`composeFrom()`
 *   call `bindScopeParent(agentKey, standing.key)`), so a parent's restriction
 *   and its child's are siblings. Measured: with the parent masked the child
 *   still saw the tool. Inheritance therefore has to be re-derived per agent
 *   from the session lineage, not left to the scope chain.
 *
 * @module dsh-cocos-workbench/gating/gate
 */

import type { Context } from '@deepseek-ai/cordis'
import { forget, readMode, writeMode } from './ledger.js'
import { GATEABLE_TOOLS } from './names.js'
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
    }
  }
}

/** What one agent's scope offers, once we have looked. */
interface ScopedTools {
  readonly restrict?: (filter: { deny?: readonly string[] }) => () => void
}

/** Options the plugin hands the gate. */
export interface GateOptions {
  /** Config default: `true` hides the tools in every session that does not decide. */
  readonly hidden: boolean
  /** Where warnings go; the plugin passes its logger. */
  readonly warn?: (message: string) => void
}

/** The gate, as the rest of the plugin sees it. */
export interface Gate {
  /** Recompute and install (or remove) the mask for one agent. */
  applyToAgent(agent: unknown): void
  /** Drop the mask and the record for one agent. */
  release(agent: unknown): void
  /** Recompute for one agent, or for every agent we know about. */
  reapply(agent?: unknown): void
  /** What this agent's session resolves to, and why. */
  decisionFor(agent: unknown): GateDecision
  /** Whether the Cocos prompt section should be suppressed for this scope. */
  isHidden(scope: unknown): boolean
  /** Record a session position; `undefined` returns the session to the config default. */
  setMode(agent: unknown, mode: GateMode | undefined): void
  /** The config default as a mode. */
  defaultMode(): GateMode
  /** Allow masking; called once every tool name is registered. */
  markReady(): void
  /** Remove every mask and every hook. */
  dispose(): void
}

/** A subagent does not decide; it inherits from the agent that spawned it. */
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
 * @param ctx — the plugin context (used for events and the logger).
 * @param options — the config default and the warning sink.
 * @returns the gate handle used by `apply`, the command and the prompt section.
 */
export function installGate(ctx: Context, options: GateOptions): Gate {
  const warn = options.warn ?? (() => {})

  /** The mask installed on each agent scope, keyed by the agent object. */
  const applied = new WeakMap<object, AppliedGate>()
  /** Every agent we have seen, so `tools/change` can recompute all of them. */
  const live = new Set<object>()
  /** Session id → agent, for resolving a subagent's parent. */
  const bySession = new Map<string, object>()
  /** Set once `apply` has registered all eleven names. */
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

  /** This agent's own position, ignoring inheritance. */
  function ownMode(agent: object): { mode: GateMode; source: 'config' | 'session' } {
    const recorded = readMode(agent)
    if (recorded === undefined) return { mode: defaultMode, source: 'config' }
    return { mode: recorded, source: 'session' }
  }

  /** Find the agent object for a session id, if we have seen it. */
  function agentForSession(id: string | undefined): object | undefined {
    if (id === undefined) return undefined
    return bySession.get(id)
  }

  /**
   * Resolve one agent's effective decision, following subagents to their parent.
   *
   * A subagent carries no decision of its own: the conversation that spawned it
   * owns the switch, so hiding the parent hides the child and showing it shows
   * the child. Walking up rather than copying at spawn time is what makes
   * "spawn a subagent, then flip the switch" land on the child's next step.
   */
  function decisionFor(agent: unknown): GateDecision {
    if (agent === null || typeof agent !== 'object') {
      return { hidden: defaultMode === 'hidden', source: 'config', inherited: false }
    }
    const seen = new Set<object>()
    let current: object = agent
    let inherited = false
    for (;;) {
      const like = current as AgentLike
      if (!isSubagent(like)) {
        const own = ownMode(current)
        return { hidden: own.mode === 'hidden', source: own.source, inherited }
      }
      inherited = true
      if (seen.has(current)) {
        // A cycle cannot happen through a real session tree; if it ever does,
        // fall back to the config default rather than looping in a step.
        return { hidden: defaultMode === 'hidden', source: 'config', inherited: true }
      }
      seen.add(current)
      const parent = agentForSession(parentSessionOf(like))
      if (parent === undefined) {
        // The parent is gone (or was never tracked): the config default is the
        // only defensible answer, and it is the one a fresh session gets too.
        return { hidden: defaultMode === 'hidden', source: 'config', inherited: true }
      }
      current = parent
    }
  }

  /** Remove the mask for one agent, if any. */
  function release(agent: unknown): void {
    if (agent === null || typeof agent !== 'object') return
    const previous = applied.get(agent)
    applied.delete(agent)
    forget(agent)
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

    // A subagent does not *decide* — decisionFor() walks its lineage instead —
    // but it still needs a mask of its own, because its scope is a sibling of
    // its parent's (see the module comment) and the parent's mask cannot reach
    // it. The mask is keyed to this agent and released with it, so nothing is
    // left behind when the parent switches back on.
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
   * Record a session position and apply it immediately.
   *
   * Every live agent is recomputed rather than just this one: a subagent's
   * decision is derived from its parent's, so flipping the parent's switch has
   * to move the children in the same call — waiting for their next pre-step
   * would leave a window where the tool list and the command output disagree.
   */
  function setMode(agent: unknown, mode: GateMode | undefined): void {
    if (agent === null || typeof agent !== 'object') return
    writeMode(agent, mode)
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
    // Safety net for an agent created before this plugin loaded, and for a
    // parent whose switch flipped after its subagent was spawned.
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
    setMode,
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
        forget(candidate)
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
