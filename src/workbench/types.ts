/**
 * The workbench's wire vocabulary: one response envelope, one error-code table,
 * one shape per thing the client draws.
 *
 * The envelope is deliberately flat and total. Every route answers either
 * `{ ok: true, data }` or `{ ok: false, code, message, hint? }`, so the client
 * has exactly one branch to write and cannot accidentally read a half-filled
 * payload: an error response carries no `data` field at all, and a success
 * response carries no `code`. That is why {@link WorkbenchErr} is not
 * `WorkbenchOk<T> & { ok: false }` — a union with disjoint tags is what makes
 * `if (body.ok)` narrow correctly on the client without a cast.
 *
 * `code` is a stable string, never a number and never a localised sentence: the
 * client switches on it, the `message` is what the human reads. Every code here
 * exists because some caller has to branch on it — a code nobody branches on is
 * a `message` in disguise.
 *
 * @module dsh-cocos-workbench/workbench/types
 */

/** A successful route answer. */
export interface WorkbenchOk<T> {
  readonly ok: true
  readonly data: T
}

/**
 * A failed route answer.
 *
 * `message` is the underlying error text passed through verbatim (the route
 * layer never rewrites it); `hint` is the *next action*, which is a different
 * thing from the cause and is the reason both fields exist.
 */
export interface WorkbenchErr {
  readonly ok: false
  readonly code: string
  readonly message: string
  readonly hint?: string
}

/** Everything a workbench route returns. */
export type WorkbenchResult<T> = WorkbenchOk<T> | WorkbenchErr

/**
 * Stable failure codes.
 *
 * Grouped by the prefix before the dot so the HTTP status mapping in
 * `routes.ts` can be read off the name. The values are the strings on the wire;
 * the keys are only for TypeScript callers, so renaming a key is free and
 * changing a value is a breaking change for the client.
 */
export const WB_CODES = {
  /** No project is selected, so there is nothing to build, serve or list. */
  noProject: 'no-project',
  /** The request body was not valid JSON, or not the object shape expected. */
  bodyInvalid: 'body.invalid-json',
  /** The request body exceeded the size limit. */
  bodyTooLarge: 'body.too-large',
  /** A settings value failed validation; nothing was written. */
  settingsInvalid: 'settings.invalid',
  /** The settings file could not be written; the backup was restored. */
  settingsWriteFailed: 'settings.write-failed',
  /**
   * The project has no `settings/v2/packages/project.json` to edit yet.
   *
   * Answers 409 like the other "there is nothing to edit" outcomes. It lives
   * here rather than in `settings.ts` so the HTTP status mapping has a single
   * table to read; the value is on the wire and cannot change.
   */
  settingsNoFile: 'settings.no-file',
  /** A path argument escaped the project root. */
  assetsOutsideProject: 'assets.outside-project',
  /** A path argument did not exist inside the project. */
  assetsNotFound: 'assets.not-found',
  /** A file is larger than the route is willing to serve. */
  assetsTooLarge: 'assets.too-large',
  /**
   * A name is not one this route will write into `assets/`.
   *
   * Answers 400. Distinct from {@link assetsOutsideProject} on purpose: that one
   * means "the path you sent points somewhere else", this one means "the name is
   * not usable as a file name at all" — a `.meta`, a Windows device name, a name
   * too long for the platform. The two need different advice.
   */
  assetsInvalidName: 'assets.invalid-name',
  /** A file could not be written into `assets/`; the errno is in the message. */
  assetsWriteFailed: 'assets.write-failed',
  /**
   * A document name is not a single, ordinary `.md` file name.
   *
   * Answers 400. The message names the offending character or the missing
   * extension, because "invalid name" alone leaves the user guessing which rule
   * they broke.
   */
  docsInvalidName: 'docs.invalid-name',
  /** A document name resolved outside `game-design/`. */
  docsOutsideProject: 'docs.outside-project',
  /** The named document does not exist. */
  docsNotFound: 'docs.not-found',
  /** The project has no `game-design/` directory yet. */
  docsNoDir: 'docs.no-dir',
  /** A document is larger than the route will read or write. */
  docsTooLarge: 'docs.too-large',
  /** Creating a document whose name is already taken. */
  docsExists: 'docs.exists',
  /** A document could not be written, created or deleted. */
  docsWriteFailed: 'docs.write-failed',
  /**
   * The document is generated from the others and cannot be edited.
   *
   * Answers 409, not 400: the request was well-formed and the file exists, but
   * writing it would be undone by the next save of any other document. Saying so
   * is the difference between a rule the user can act on and an edit that
   * silently disappears.
   */
  docsIndexGenerated: 'docs.index-generated',
  /** The build the run button started ended in a failure. */
  runBuildFailed: 'run.build-failed',
  /** The build the run button started exceeded its time budget. */
  runBuildTimeout: 'run.build-timeout',
  /** There is no build output to preview. */
  previewNoBuild: 'preview.no-build',
  /** The build output exists but carries no `index.html`. */
  previewNoIndex: 'preview.no-index',
  /**
   * The folder the user picked is not a Cocos project.
   *
   * Answers 400: the request named a target the host cannot accept. The
   * `message` carries the specific reason (`no package.json`,
   * `no creator.version`) so the panel's hint can say what is missing instead
   * of "invalid".
   */
  projectInvalid: 'project.invalid',
  /**
   * No workspace root could be resolved, so there is nothing to scan.
   *
   * Answers 409, and is *not* `no-project`: that one means "you have not
   * chosen a project yet", while this one means "the host could not work out
   * which folder to search". The user's next action differs (pick a folder
   * vs. fix the session/workspace), which is why the codes differ.
   */
  projectsUnavailable: 'projects.unavailable',
  /**
   * 请求没带会话 id，或者这个会话解析不出工作区，所以不知道该给哪个工作区开关。
   *
   * 回 409：这是「现在没有东西可操作」，不是请求写错了。不退回宿主默认目录——那会让
   * 「给工作区 A 开」悄悄变成「给 dsh-web 进程目录开」。用户的下一步是回到该工作区的
   * 会话里再点一次，所以它与 `no-project`（还没选项目）不是一回事。
   */
  toolsNoWorkspace: 'tools.no-workspace',
  /** The route exists but not for this method. */
  methodNotAllowed: 'method.not-allowed',
  /** The caller is not the local DSH page. */
  notLoopback: 'request.not-loopback',
  /** Anything unexpected; the message is the raw error text. */
  internal: 'internal',
} as const

/** The union of every {@link WB_CODES} value. */
export type WorkbenchCode = (typeof WB_CODES)[keyof typeof WB_CODES]

/**
 * Platforms the Cocos CLI declares a literal schema for.
 *
 * A deliberate second copy of `src/tools/build-tools.ts:35`: that array is
 * module-private to the build tool, and exporting it would mean the workbench
 * imports the tool layer (which pulls `defineTool` and the whole schema surface
 * into the HTTP path). Ten strings are cheaper to duplicate than that dependency,
 * and `scripts/verify-workbench.mjs` asserts the two lists are identical so they
 * cannot drift apart silently.
 */
export const WORKBENCH_PLATFORMS = [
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

/**
 * Platform ids whose build output is a web page the panel can preview.
 *
 * The dividing line is `index.html`: `web-mobile` and `web-desktop` both render
 * one from an `index.ejs` template, and every native platform instead writes
 * `build/<platform>/proj` plus `.cconb` assets that only the native engine can
 * deserialise. Keep this in step with {@link WORKBENCH_PLATFORMS}; the panel
 * disables 运行 for anything not listed here.
 */
export const PREVIEWABLE_PLATFORMS: readonly string[] = ['web-mobile', 'web-desktop']

/** Whether a platform's build output can be served to a browser. */
export function isPreviewable(platform: string): boolean {
  return PREVIEWABLE_PLATFORMS.includes(platform.toLowerCase())
}

/** Engine identity as the status card shows it. */
export interface WorkbenchEngineView {
  readonly version: string | null
  readonly path: string | null
}

/** CLI identity as the status card shows it. */
export interface WorkbenchCliView {
  readonly version: string | null
  readonly path: string | null
}

/**
 * One build task, projected down to what the status card and the run flow use.
 *
 * The projection is not laziness: `BuildTask` carries `projectPath`, `notes`,
 * `transport` and the resolved `outputDir`, all of which the client either
 * already knows or would only misrender. Sending the whole task would also make
 * the wire shape change every time the build layer grows a diagnostic field.
 */
export interface WorkbenchBuildView {
  readonly taskId: string
  readonly platform: string
  /** `queued` | `running` | `success` | `failed` (see `BuildPhase`). */
  readonly phase: string
  readonly startedAt: number
  readonly finishedAt: number | null
  readonly durationMs: number | null
  readonly sizeBytes: number | null
  readonly exitCode: number | null
  readonly errorLine: string | null
  readonly logPath: string | null
}

/** The preview server, when one exists for the selected project + platform. */
export interface WorkbenchPreviewView {
  readonly url: string | null
  readonly port: number | null
  /** `starting` | `listening` | `closed` | `failed` (see `PreviewState`). */
  readonly state: string
}

/** The build output directory on disk, as far as it exists. */
export interface WorkbenchBuildOutputView {
  readonly dir: string | null
  readonly sizeBytes: number | null
  /**
   * Mtime of `<dir>/index.html` when it exists, else of the directory itself.
   * This is the stamp the run flow compares against `assets/` to decide whether
   * a rebuild is needed, so it is the *servable* file's time, not the tree's.
   */
  readonly mtimeMs: number | null
}

/**
 * The fixed install root, mirrored from `src/env/install-root.ts`.
 *
 * Declared here instead of imported: the workbench layer reads this shape but
 * must not depend on the probe layer's module graph. The copy is not free —
 * `statePayload()` assigns `describeInstallRoot()` to this field, so the two
 * shapes drifting apart is a compile error there rather than a silently widened
 * contract here.
 */
export interface WorkbenchInstallRootView {
  /** Absolute path. Present even when the directory does not exist. */
  readonly path: string
  /** True when that directory exists right now. */
  readonly exists: boolean
  /** Windows drive letter the path was derived from, or null off Windows. */
  readonly drive: string | null
  /** Which rule produced the path. */
  readonly scope: 'env' | 'drive' | 'home'
  /** True when deciding the path looked at drives other than the preferred one. */
  readonly enumerated: boolean
}

/** The whole `/state` payload: one round trip for the entire status card. */
export interface WorkbenchState {
  /** Absolute project root, or null when nothing is selected. */
  readonly project: string | null
  /** `name` from `<project>/package.json`, or null when unreadable. */
  readonly projectName: string | null
  /** Platform the client last selected; the build/run routes read this. */
  readonly platform: string
  /** Debug switch the client last selected. */
  readonly debug: boolean
  /** Platform ids the Cocos CLI declares a literal schema for. */
  readonly platforms: readonly string[]
  /**
   * Whether the selected platform's build output is a web page the panel can
   * show.
   *
   * Only `web-mobile` and `web-desktop` produce an `index.html`; every other
   * platform emits a native project (`build/<platform>/proj`, `.cconb` assets)
   * that no browser can load. The panel greys out 运行 for those instead of
   * letting the user press it and read a rejection afterwards — the rejection
   * is correct, but it arrives one click too late.
   *
   * Host-side because the answer is a property of the platform, not of the
   * client: a second client must not be able to disagree with it.
   */
  readonly previewable: boolean
  /**
   * Where the fixed install root is, as a single `stat` sees it.
   *
   * The panel renders on every poll, so this must never search the drives. It
   * picks one — testing the preferred drive's root, and the other roots in order
   * only when that one is missing — then stats the path itself. It is here
   * because the install guide names a location: a guide that points at a
   * directory the resolver will not probe is worse than one that points nowhere.
   */
  readonly installRoot: WorkbenchInstallRootView
  readonly engine: WorkbenchEngineView
  readonly cli: WorkbenchCliView
  /** Newest build task — the running one when a build is in flight. */
  readonly lastBuild: WorkbenchBuildView | null
  readonly preview: WorkbenchPreviewView | null
  /**
   * agent 试玩会话的摘要；没有预览服务器时为 null。
   *
   * 面板据此画角标与锁定遮罩，并在 `wantsShell` 为真时切到预览视图。
   */
  readonly playtest: import('../preview/server.js').AgentSessionView | null
  readonly buildOutput: WorkbenchBuildOutputView | null
  /**
   * 工具开关在本会话所属工作区的状态。
   *
   * 请求没带 `sid` 时为 `null`：没有会话就没有工作区可解析，面板据此收起开关，而不是猜一个。
   */
  readonly tools: WorkbenchToolsView | null
  /**
   * 本会话所属工作区里有没有会话在跑。
   *
   * 面板的占位机身（游戏还没启动时显示的那一只）靠它决定描边转不转：判据是
   * **会话**，不是游戏——游戏没跑会话在跑，光圈照样转。请求没带 `sid` 时为
   * `null`：没有会话就没有工作区，此时面板按「不转」画，不猜。
   */
  readonly workspaceRunning: boolean | null
}

/**
 * Cocos AI 工具开关在一个工作区里的状态，画在面板最上面那条 bar 上（它是工作台的总闸）。
 *
 * 面板只画这个视图，不自己推导任何一位：`enabled` 是「模型现在看不看得到工具」的最终
 * 答案，`source` 解释它从哪来，两者都由 Host 算好——客户端重新推一遍迟早会与 gate 不一致。
 */
export interface WorkbenchToolsView {
  /** 本工作区的 Cocos 工具当前是否对模型可见。 */
  readonly enabled: boolean
  /** 规范化后的工作区键（见 `gating/store.ts` 的 `workspaceKey`）；`null` 表示无法确定工作区。 */
  readonly workspace: string | null
  /** 会话头上的原始 `cwd`，面板原样显示；`workspace` 为 `null` 时也是 `null`。 */
  readonly cwd: string | null
  /** `workspace`：记录文件里有这个工作区的显式条目；`config`：没有条目，跟随 `config.hidden`。 */
  readonly source: 'workspace' | 'config'
  /** 写入是否会跨重启保留；`false` 表示只在本次进程有效。 */
  readonly persisted: boolean
  /** `workspace` 为 `null` 时说明原因，面板原样显示。 */
  readonly reason?: string
}

/** `POST /engine/stop` 的载荷：停掉了什么，或者被哪个构建拒绝。 */
export interface WorkbenchEngineStopView {
  /** 被杀掉进程树的 MCP daemon 数量。 */
  readonly daemons: number
  /** 被关闭的预览 HTTP 服务数量。 */
  readonly previews: number
  /** 阻止了这次回收的构建 task id；回收成功时为空。 */
  readonly blockedBy: readonly string[]
  /** 给人读的结果，与工具侧的措辞一致。 */
  readonly text: string
}

/**
 * The per-process session state the workbench keeps in memory.
 *
 * Deliberately not persisted: it mirrors what the user picked in the panel this
 * run, and `cocos_build`'s own default (`web-mobile`, no debug flags) is the
 * right value after a restart. Persisting it would create a second source of
 * truth next to `settings/v2/packages/project.json`, which only holds the design
 * resolution.
 */
export interface WorkbenchSessionState {
  platform: string
  debug: boolean
}
