/**
 * Per-session record of the switch position.
 *
 * A `WeakMap` keyed by the agent object, deliberately: the switch is a property
 * of one conversation, so it must not outlive that conversation and must not be
 * visible to a sibling. Keying by `agent.id` would leak — a resumed session
 * reuses its id, and a disposed entry would then hand the new agent the old
 * position.
 *
 * An absent entry means "the config default decides", which is what `/cocos
 * reset` restores. Storing the default eagerly would make a config change (a
 * plugin reload) invisible to sessions that never touched the switch.
 *
 * @module dsh-cocos-workbench/gating/ledger
 */

import type { GateMode } from './types.js'

/** What the ledger knows about one agent. */
interface Entry {
  /** `undefined` means "follow the config default". */
  mode: GateMode | undefined
}

const entries = new WeakMap<object, Entry>()

/** Read the recorded position, or `undefined` when the session never decided. */
export function readMode(agent: object): GateMode | undefined {
  return entries.get(agent)?.mode
}

/** Record a position for one agent (`undefined` clears it back to the default). */
export function writeMode(agent: object, mode: GateMode | undefined): void {
  if (mode === undefined) {
    entries.delete(agent)
    return
  }
  entries.set(agent, { mode })
}

/** Drop every record for one agent; called when the agent is disposed. */
export function forget(agent: object): void {
  entries.delete(agent)
}
