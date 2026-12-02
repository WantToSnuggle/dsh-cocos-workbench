/**
 * Shapes shared by the gate, the workspace store and the workbench route that
 * writes the switch.
 *
 * Kept separate from the implementations so a route can describe a state
 * without importing the code that installs restrictions (which would drag the
 * tool runtime into a pure wire projection).
 *
 * @module dsh-cocos-workbench/gating/types
 */

/**
 * 一个工作区的开关位置。
 *
 * 这是「最终位置」：文件里记录的是它，`config.hidden` 给出的缺省也是它。未记录的工作区没有
 * 自己的值，而是跟随配置——两者要分开表达，否则「跟随配置」和「恰好等于配置」没法区分。
 */
export type GateMode = 'visible' | 'hidden'

/** 决策从哪来。面板的来源说明与 `verify-gating.mjs` 都按它分支。 */
export type GateSource = 'workspace' | 'config'

/**
 * gate 对一个 agent 的决定，以及为什么。
 *
 * 由 `decisionFor()` 返回：面板据此解释「为什么现在是这个状态」，测试据此断言决策本身
 * 而不是断言副作用。
 */
export interface GateDecision {
  /** `true` 时这 15 个工具必须对该 agent 遮挡。 */
  readonly hidden: boolean
  /**
   * `workspace`：记录文件里有这个工作区的显式记录。
   * `config`：没有记录，或者无法确定工作区——两种情况都跟随 `config.hidden`。
   */
  readonly source: GateSource
  /** 规范化后的工作区键（见 `store.ts` 的 `workspaceKey`）；`null` 表示无法确定工作区。 */
  readonly workspace: string | null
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
