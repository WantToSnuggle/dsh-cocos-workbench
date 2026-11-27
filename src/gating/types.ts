/**
 * Shapes shared by the gate, the ledger and the `/cocos` command.
 *
 * Kept separate from the implementations so `command.ts` can describe a state
 * without importing the code that installs restrictions (which would drag the
 * tool runtime into a pure string formatter).
 *
 * @module dsh-cocos-workbench/gating/types
 */

/**
 * The switch position for one session.
 *
 * `default` is not a synonym for `visible`: it means "no per-session decision
 * was recorded, so the config decides". Keeping it distinct is what lets
 * `/cocos reset` return to the configured default instead of pinning the
 * current position.
 */
export type GateMode = 'visible' | 'hidden'

/** Where the effective decision came from; quoted by `/cocos status`. */
export type GateSource = 'config' | 'session'

/**
 * What the gate decided for one agent, and why.
 *
 * Returned by the gate so the command can print the reason without re-deriving
 * it, and so the tests can assert on the decision instead of on the side effect.
 */
export interface GateDecision {
  /** `true` when the eleven tools must be masked for this agent. */
  readonly hidden: boolean
  /** `config` when the config default applies, `session` when the agent overrode it. */
  readonly source: GateSource
  /** `true` when the agent is a subagent and therefore inherits instead of deciding. */
  readonly inherited: boolean
}

/**
 * One restriction this gate installed on one agent scope.
 *
 * `key` is the sorted deny list, so an unchanged decision is a string compare
 * instead of a mask rebuild — rebuilding would dispose and re-append the layer
 * on every `agent/pre-step`, which is exactly the churn the re-entrancy guard
 * exists to avoid.
 */
export interface AppliedGate {
  /** Sorted, comma-joined deny list this handle was created for. */
  readonly key: string
  /** The `tools.restrict()` disposer. */
  readonly dispose: () => void
}
