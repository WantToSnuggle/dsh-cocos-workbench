/**
 * The `/cocos` slash command: the human side of the session switch.
 *
 * The command is deliberately a *view* of the gate, not a second decision path:
 * it writes the ledger and lets the gate recompute, so a session that flips the
 * switch here and a session whose mask was repaired by `agent/pre-step` end up
 * in the same state.
 *
 * The `commands` service is treated as optional. Registering through
 * `ctx.inject(['commands'], …)` keeps the plugin loadable in hosts and tests
 * that do not provide a command registry (the tool gate is the load-bearing
 * part; the command is convenience), while a host that does provide it gets the
 * command as soon as the service appears.
 *
 * @module dsh-cocos-workbench/gating/command
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Gate } from './gate.js'
import { GATEABLE_TOOLS, GATEABLE_TOOL_COUNT } from './names.js'
import type { GateMode } from './types.js'
import { reclaimEngines, describeReclaim } from '../reclaim.js'

/** The reclaim side effect, injectable so the tests need no real daemon. */
export type Reclaim = () => Promise<string>

/** Default reclaim: kill the engine processes and word the outcome. */
const defaultReclaim: Reclaim = async () => describeReclaim(await reclaimEngines())

/** The command name, without the leading slash. */
export const COMMAND_NAME = 'cocos'

/** One-line description shown in the command discovery UI. */
export const COMMAND_DESCRIPTION =
  'Show, hide or reset the eleven Cocos Creator 4 tools for this session'

/** The `commands` service, described structurally so this file needs no import. */
interface CommandsService {
  register(definition: {
    name: string
    description: string
    /**
     * The argument hint. This field is load-bearing, not cosmetic: the Web GUI's
     * slash source (`dsh-client-ui-commands`) treats a line carrying arguments
     * as plain chat text unless the descriptor declares `input`
     * (`if (desc.input !== void 0) return { claim: leadingClaim(...) }` →
     * `if (!bare) return void 0`). Without it `/cocos off` is sent to the model
     * as a message instead of running the command.
     */
    input?: { hint: string }
    handler: (invocation: { agent: unknown; rawInput: string; signal: AbortSignal }) =>
      | { kind: 'success'; text?: string }
      | { kind: 'error'; text: string }
      | Promise<{ kind: 'success'; text?: string } | { kind: 'error'; text: string }>
  }): () => void
}

/** Accepted spellings for "make the tools visible again". */
const ON_WORDS = new Set(['on', 'show', 'visible', 'enable'])
/** Accepted spellings for "hide the tools in this session". */
const OFF_WORDS = new Set(['off', 'hide', 'hidden', 'disable'])
/** Accepted spellings for "go back to the configured default". */
const RESET_WORDS = new Set(['reset', 'default', 'auto'])
/**
 * Flags that turn `off` into "hide the tools *and* kill the engine processes".
 *
 * Deliberately opt-in: hiding the tools is a per-turn context decision that
 * people flip constantly, while killing the engine costs a 20-30 s cold start the
 * next time a scene tool runs. Making that the default of `off` would punish the
 * common case to serve the rare one.
 */
const STOP_FLAGS = new Set(['--stop', '-s', 'stop', '--kill', 'kill'])

/** The usage line, returned verbatim on an unknown subcommand. */
const USAGE = 'Usage: /cocos [status | on | off [--stop] | reset]'

/** How a mode reads in status output. */
function describeMode(mode: GateMode): string {
  return mode === 'hidden' ? 'hidden' : 'visible'
}

/**
 * Build the status text for one agent.
 *
 * @param gate — the gate that owns the decision.
 * @param agent — the agent whose UI received the command.
 * @returns the status line(s), including why the decision applies.
 */
export function statusText(gate: Gate, agent: unknown): string {
  const decision = gate.decisionFor(agent)
  const configDefault = gate.defaultMode()
  if (decision.inherited) {
    // A subagent cannot decide for itself, so saying "hidden in this session"
    // without saying why would invite the user to retry /cocos on forever.
    return decision.hidden
      ? `cocos tools: hidden in this session — inherited from the parent session `
        + `(${GATEABLE_TOOL_COUNT} tools). The parent decides; /cocos on here cannot override it.`
      : `cocos tools: visible in this session — inherited from the parent session `
        + `(${GATEABLE_TOOL_COUNT} tools). The parent decides.`
  }
  if (decision.hidden) {
    const why = decision.source === 'config'
      ? 'Config default: hidden.'
      : `Config default: ${describeMode(configDefault)}.`
    return `cocos tools: hidden in this session (${GATEABLE_TOOL_COUNT} tools). ${why} `
      + 'Use /cocos on to bring them back.'
  }
  const why = decision.source === 'config'
    ? 'Config default: visible.'
    : `Config default: ${describeMode(configDefault)}.`
  return `cocos tools: visible in this session (${GATEABLE_TOOL_COUNT} tools). ${why}`
}

/**
 * Handle one `/cocos` invocation.
 *
 * @param gate — the gate that owns the decision.
 * @param agent — the agent whose UI received the command.
 * @param rawInput — the text after the command name, including any whitespace.
 * @param reclaim — async hook that stops the engine processes; injectable so the
 *   tests can assert the wiring without spawning a real daemon.
 * @returns the command result the UI renders.
 */
export async function runCommand(
  gate: Gate,
  agent: unknown,
  rawInput: string,
  reclaim: Reclaim = defaultReclaim,
): Promise<{ kind: 'success'; text?: string } | { kind: 'error'; text: string }> {
  const tokens = rawInput.trim().toLowerCase().split(/\s+/).filter((token) => token.length > 0)
  // `/cocos --stop` and `/cocos stop` put the reclaim where a subcommand would
  // be; treat both as "reclaim only, do not touch visibility" rather than
  // emitting usage text at someone who typed something reasonable.
  const leadingStop = tokens.length > 0 && STOP_FLAGS.has(tokens[0]!)
  const [subcommand = '', ...flags] = leadingStop ? ['', ...tokens] : tokens
  const wantsStop = flags.some((flag) => STOP_FLAGS.has(flag))
  const unknownFlag = flags.find((flag) => !STOP_FLAGS.has(flag))

  if (subcommand === '' || subcommand === 'status') {
    if (wantsStop) {
      // `/cocos --stop` is a reasonable thing to type; treat it as "don't change
      // visibility, just reclaim" rather than scolding the user with usage text.
      return { kind: 'success', text: await reclaim() }
    }
    return { kind: 'success', text: statusText(gate, agent) }
  }

  if (unknownFlag !== undefined) {
    return { kind: 'error', text: `Unknown option "${unknownFlag}". ${USAGE}` }
  }
  if (wantsStop && !OFF_WORDS.has(subcommand)) {
    return { kind: 'error', text: `--stop only applies to "off". ${USAGE}` }
  }

  const decision = gate.decisionFor(agent)
  if (decision.inherited && (ON_WORDS.has(subcommand) || OFF_WORDS.has(subcommand))) {
    // Allowed, but it only stacks with the parent's decision: /cocos on under a
    // hidden parent leaves the tools hidden. Saying so is cheaper than letting
    // the user conclude the command is broken.
    gate.setMode(agent, ON_WORDS.has(subcommand) ? 'visible' : 'hidden')
    const after = gate.decisionFor(agent)
    const base = after.hidden
      ? `cocos tools: still hidden — inherited from the parent session. `
        + `This session's own choice is recorded, but the parent decides until it switches on.`
      : `cocos tools: visible in this session (${GATEABLE_TOOL_COUNT} tools).`
    // The reclaim is about processes, not about visibility, so a subagent that
    // cannot decide its own visibility can still ask for the engine to be killed.
    return { kind: 'success', text: wantsStop ? `${base} ${await reclaim()}` : base }
  }

  if (ON_WORDS.has(subcommand)) {
    gate.setMode(agent, 'visible')
    return {
      kind: 'success',
      text: `cocos tools: visible in this session (${GATEABLE_TOOL_COUNT} tools). `
        + 'They are in the tool list from the next step.',
    }
  }
  if (OFF_WORDS.has(subcommand)) {
    gate.setMode(agent, 'hidden')
    const hidden = `cocos tools: hidden in this session (${GATEABLE_TOOL_COUNT} tools). `
      + 'They leave the tool list from the next step; /cocos on brings them back.'
    return { kind: 'success', text: wantsStop ? `${hidden} ${await reclaim()}` : hidden }
  }
  if (RESET_WORDS.has(subcommand)) {
    gate.setMode(agent, undefined)
    const after = gate.decisionFor(agent)
    return {
      kind: 'success',
      text: `cocos tools: ${describeMode(after.hidden ? 'hidden' : 'visible')} again `
        + `— back to the config default (${describeMode(gate.defaultMode())}).`,
    }
  }

  return { kind: 'error', text: `Unknown subcommand "${rawInput.trim()}". ${USAGE}` }
}

/**
 * Register the `/cocos` command when the host provides a command registry.
 *
 * @param ctx — the plugin context.
 * @param gate — the gate that owns the decision.
 * @returns a disposer for the child fiber (safe to call even when the service
 *   never appeared).
 */
export function registerCocosCommand(ctx: Context, gate: Gate): () => void {
  let disposeChild: (() => void) | undefined
  try {
    // `inject` rather than the plugin's own `inject` list: a host without a
    // command registry must still load the tools, and a pending *child* fiber
    // leaves the plugin active.
    const child = ctx.inject(['commands'], (scoped: Context) => {
      const commands = (scoped as unknown as { commands?: CommandsService }).commands
      if (commands === undefined || typeof commands.register !== 'function') return
      commands.register({
        name: COMMAND_NAME,
        description: COMMAND_DESCRIPTION,
        // Required for `/cocos off` to reach the handler at all — see the field
        // doc on `CommandsService.register`.
        input: { hint: '[status | on | off [--stop] | reset]' },
        handler: ({ agent, rawInput }) => runCommand(gate, agent, rawInput),
      })
    })
    if (child !== undefined && typeof (child as { dispose?: () => void }).dispose === 'function') {
      disposeChild = () => {
        try {
          ;(child as unknown as { dispose: () => void }).dispose()
        } catch {
          // The child fiber is already gone.
        }
      }
    }
  } catch {
    // A host without `ctx.inject` simply has no command surface.
  }
  return () => {
    disposeChild?.()
    disposeChild = undefined
  }
}

/** Every tool name the switch governs; exported for the status tests. */
export const GOVERNED_TOOLS = GATEABLE_TOOLS
