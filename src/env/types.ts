/**
 * Shared shapes for the environment probe layer (Env Resolver).
 *
 * The resolver answers three questions before any Cocos tool runs: **which
 * Node**, **which cocos-cli**, **which Engine SDK**. The shapes below are the
 * contract between the probe modules (`node.ts`, `cli.ts`, `engine.ts`,
 * `toolchain.ts`) and the two consumers: the MCP daemon launcher and the
 * `cocos_doctor` tool.
 *
 * Every probe records what it *tried* ({@link Attempt}), not only what it found,
 * so a failed resolution can tell the model exactly which paths were rejected
 * and why — that is the whole point of the doctor tool (design §8.2, §10).
 *
 * @module dsh-cocos-workbench/env/types
 */

import type { InstallRoot } from './install-root.js'

/** One probed candidate path, kept even when it loses, for diagnostics. */
export interface Attempt {
  /** Short machine-readable label for the probe step, e.g. `config.enginePath`. */
  label: string
  /** The absolute path that was tested. */
  candidate: string
  /** True when this candidate was accepted. */
  ok: boolean
  /** Why it was rejected; absent when `ok` is true. */
  reason?: string
  /** Which stage of the probe chain produced this candidate. */
  phase?: ProbePhase
  /** True when the candidate is recorded for diagnosis but was never probed. */
  skipped?: boolean
}

/** Where the Node binary came from. */
export type NodeSource = 'config' | 'dsh-runtime-dir' | 'dsh-install-dir' | 'dsh-node-exe' | 'known-prefix'

/** Where the cocos-cli checkout came from. */
export type CliSource = 'config' | 'local-override' | 'fixed-root' | 'plugin-sibling' | 'known-location'

/** Where the Engine SDK came from — mirrors the CLI's own probe order. */
export type EngineSource =
  | 'config'
  | 'local-override'
  | 'project-settings'
  | 'fixed-root'
  | 'cli-config-local'
  | 'cli-packages'
  | 'common-locations'

/** Engine compatibility profile; each one adds required files on top of the previous. */
export type CompatibilityProfile = 'source' | 'runtime' | 'web'

/** Node runtime resolution result. */
export interface NodeResolution {
  /** Absolute path to the Node executable. */
  path: string
  /** Which probe step produced it. */
  source: NodeSource
  /** `process.version` of that binary, when it could be executed. */
  version?: string
  /** `process.versions.modules` (NODE_MODULE_VERSION) of that binary. */
  abi?: string
  /** Version declared by the DSH runtime manifest, used as the expectation. */
  expectedVersion: string | null
  /** ABI of the DSH-bundled binary, used as the expectation. */
  expectedAbi: string | null
  /** True/false when both ABIs are known; null when it could not be verified. */
  abiMatch: boolean | null
  /** Why the binary could not be executed, if that happened. */
  probeError?: string
  /** Every candidate tested, in order. */
  attempts: Attempt[]
}

/** `<cli>/config.local.json`, the CLI's own engine pointer. */
export interface ConfigLocalStatus {
  /** Absolute path to the file. */
  path: string
  /** True when the file exists. */
  present: boolean
  /** Raw `enginePath` value, resolved to an absolute path when parseable. */
  enginePath?: string
  /** Set when the file exists but is not valid JSON. */
  parseError?: string
}

/** cocos-cli checkout resolution result. */
export interface CliResolution {
  /** Checkout root (the directory holding `dist/` and `package.json`). */
  root: string
  /** Absolute path to `dist/cli.js`. */
  script: string
  /** `version` from the checkout's package.json, when readable. */
  version?: string
  /** Which probe step produced it. */
  source: CliSource
  /** The checkout's own engine pointer. */
  configLocal: ConfigLocalStatus
  /** Every candidate tested, in order. */
  attempts: Attempt[]
}

/** Parsed `<engine>/engine-sdk.json`, the marker produced by `pack:engine-sdk`. */
export interface EngineSdkRecord {
  schemaVersion?: number
  kind?: string
  engineVersion?: string
  revision?: string
  capabilities?: string[]
}

/** Engine SDK resolution result. */
export interface EngineResolution {
  /** Absolute engine root, or null when nothing usable was found. */
  path: string | null
  /** `package.json` version of the engine. */
  version: string | null
  /** `engine-sdk.json` revision; null for a source tree that was never packed. */
  revision: string | null
  /** Parsed `engine-sdk.json`, when present and well-formed. */
  sdk: EngineSdkRecord | null
  /** Which probe step won. */
  source: EngineSource | null
  /** Every candidate tested, in order. */
  attempts: Attempt[]
  /** Non-fatal problems found on the winning candidate (bad package.json, bad SDK record). */
  problems: string[]
}

/** The CLI's compatibility policy, read from `<cli>/engine-compatibility.json`. */
export interface CompatibilityPolicy {
  /** `stable` semver range, e.g. `~4.0.0`. */
  stable: string
  /** Pre-release windows, verbatim from the CLI policy file. */
  prereleases: Array<{
    core: string
    tag: string
    min: number
    max?: number
    experimental: boolean
  }>
  /** Required engine files per profile, relative to the engine root. */
  requiredFiles: Record<CompatibilityProfile, string[]>
  /** Where the policy was read from, or null when the built-in copy was used. */
  path: string | null
  /** `cli` when read from the checkout, `builtin` when the checkout had none. */
  origin: 'cli' | 'builtin'
}

/** One required engine file and whether it is on disk. */
export interface RequiredFileCheck {
  /** Profile that requires it. */
  profile: CompatibilityProfile
  /** Path relative to the engine root. */
  file: string
  /** Absolute path that was tested. */
  absolute: string
  /** True when the path exists and is a file. */
  present: boolean
}

/** `<cli>/static/tools` toolchain status. */
export interface ToolchainCheck {
  /** Absolute path to `static/tools`. */
  root: string
  /** Absolute path to `static/tools/manifest.json`. */
  manifestPath: string
  /** True when `manifest.json` exists. */
  manifestPresent: boolean
  /** Essential tool directories/files that exist. */
  installed: string[]
  /** Essential tool directories/files that are missing. */
  missing: string[]
  /** The essential set used for this platform. */
  essential: string[]
  /** Non-essential extras that are present, for information only. */
  extras: string[]
  /** True when every essential tool is present. */
  complete: boolean
}

/** A concrete repair step: a command plus the directory it must run in. */
export interface FixSuggestion {
  /** What is wrong, in one line. */
  problem: string
  /** Directory the command must run in. */
  cwd: string
  /** Human-facing command line (already quoted for the platform's shell). */
  command: string
  /** Argument vector for the same command, when it can be expressed safely. */
  argv?: string[]
  /** Extra context: why this command, or what to do afterwards. */
  note?: string
  /**
   * 紧跟在文本摘要 `fix:` 行后面的一行说明：这条命令做什么、什么时候才值得做。
   *
   * 只给可选修复用。文本里每条修复默认只有一行命令，模型看到 `fix:` 就会照着跑；
   * 可选项必须把“为什么可以不做”写在命令旁边，否则 agent 会自行去下载或重打包。
   */
  hint?: string
  /**
   * The tool call that performs this repair, when one exists.
   *
   * A suggestion that only prints YAML asks the user to leave the conversation,
   * edit a file and reload the profile. `cocos_configure_env` performs the same
   * two writes and re-probes in a single call, so a fix that can be expressed as
   * a tool call says so. The text stays: a user who wants to see the file for
   * themselves must still be able to.
   */
  agentAction?: {
    /** The tool to call. */
    tool: 'cocos_configure_env'
    /** Its arguments; `<…>` marks a value the model has to supply. */
    args: { cliPath?: string | null; enginePath?: string | null }
    /** One sentence on what the call will change. */
    effect: string
  }
}

/**
 * Which stage of the probe chain produced a candidate.
 *
 * Kept as an explicit tag because a failed resolution is read end to end: it is
 * what tells a reader that a row came from an operator's `cliPath` rather than
 * from a convention, without decoding the label.
 */
export type ProbePhase =
  | 'override'
  | 'local-override'
  | 'project'
  | 'fixed-root'
  | 'cli-derived'
  | 'convention'

/** Everything the probe layer knows about the current machine + project. */
export interface EnvironmentSnapshot {
  /** When this snapshot was computed (ms epoch). */
  createdAt: number
  /** How long the probe took (ms). */
  durationMs: number
  /** Project path used for the project-settings probe, when known. */
  project: string | null
  /** Node resolution; null when no candidate existed at all. */
  node: NodeResolution | null
  /** Why Node resolution failed outright. */
  nodeError: string | null
  /** CLI resolution; null when no candidate existed at all. */
  cli: CliResolution | null
  /** Why CLI resolution failed outright. */
  cliError: string | null
  /**
   * Every CLI candidate tested, in probe order.
   *
   * Kept on the snapshot rather than only on {@link cli} because the interesting
   * case is the *miss*: when nothing is found, `cli` is null and its own
   * `attempts` array is unreachable, which used to leave a failed probe with no
   * record of what it looked at.
   */
  cliAttempts: Attempt[]
  /** Engine resolution (never null; `path` is null when nothing was found). */
  engine: EngineResolution
  /** Compatibility policy in force. */
  compatibility: CompatibilityPolicy
  /** Required-file checks for the resolved engine (empty when no engine). */
  requiredFiles: RequiredFileCheck[]
  /** True when every required file for every profile is present. */
  requiredFilesPass: boolean
  /**
   * The product-level install root the fixed-root stage probes.
   *
   * Always present: it is the path a repair instruction has to name when nothing
   * resolved, so "where should this go?" never becomes a guess. `exists: false`
   * is the normal state on a machine installed elsewhere.
   */
  installRoot: InstallRoot
  /** Toolchain status; null when no CLI was found. */
  toolchain: ToolchainCheck | null
  /** Non-fatal issues worth telling the model about. */
  warnings: string[]
  /** Fatal issues: the environment cannot run Cocos tooling as-is. */
  errors: string[]
  /** Concrete repair commands, ordered by severity. */
  fixes: FixSuggestion[]
  /** True when no fatal issue was recorded. */
  ok: boolean
  /** Whether this snapshot came from the process cache. */
  cache: 'fresh' | 'cached'
}

/** Inputs for {@link resolveEnvironment} (declared here to avoid import cycles). */
export interface ResolveEnvironmentOptions {
  /** Project root used for the `settings/cocos.config.json` probe. */
  projectPath?: string
  /** Explicit cocos-cli checkout root or `dist/cli.js` path. */
  cliPath?: string
  /** Explicit engine root; wins over every other engine probe. */
  enginePath?: string
  /**
   * 按「profile 本地覆盖文件将要持有的值」探测，而不是读那份文件。
   *
   * `cocos_configure_env` 在写入之前用它做兼容性校验：`null` 表示覆盖文件里这一项是空的，
   * 解析会落到行、环境变量、固定安装根等其它候选上。带上它的探测既不读也不写进程缓存——
   * 那是一份「还没发生的答案」，不能顶掉当前环境的缓存。
   */
  pendingOverride?: { cliPath: string | null; enginePath: string | null }
  /** Explicit Node binary; wins over the DSH-bundled runtime. */
  nodePath?: string
  /** Directory holding this plugin, used for sibling probing. */
  pluginRoot?: string
  /** Bypass the process cache. */
  refresh?: boolean
  /** Cancellation from the tool runtime. */
  signal?: AbortSignal
  /** Per-probe timeout for spawned commands, in ms. */
  timeoutMs?: number
}
