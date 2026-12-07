/**
 * Vocabulary for project scaffolding.
 *
 * `cocos_create` is the one tool that produces a *buildable* project from
 * nothing, so its intermediate steps are modelled explicitly: the CLI scaffold
 * (`cocos create`) and the initial scene (`scene-create` through MCP) fail for
 * different reasons and must be reported separately. A project without a scene
 * is not buildable — `cocos build` rejects it with
 * `Build parameter startScene("") validation failed` and exit code 34.
 *
 * @module dsh-cocos-workbench/create/types
 */

/** Project flavours the CLI understands; anything else is coerced to `3d`. */
export type ProjectType = '2d' | '3d'

/** Scene templates the Cocos asset manager can instantiate. */
export type SceneTemplate = '2d' | '3d' | 'quality'

/** What the caller asked for. */
export interface CreateRequest {
  /** Absolute target directory. Created if missing; never overwritten. */
  projectPath: string
  /** Project flavour; defaults to `3d`, matching the CLI default. */
  type: ProjectType
  /** Base name of the initial scene, without the `.scene` extension. */
  sceneName: string
  /** Scene template; defaults to {@link CreateRequest.type}. */
  templateType: SceneTemplate
  /** Skip the scene step (the project will not be buildable). */
  skipScene: boolean
  /** Budget for the `cocos create` process. */
  timeoutMs: number
  /** Budget for the `scene-create` call; a cold MCP bootstrap dwarfs the scaffold. */
  sceneTimeoutMs: number
  /** Cancels both child processes. */
  signal?: AbortSignal
  /**
   * 工作区键（`workspaceKey`）。新项目只记到这个工作区名下，别的会话的工作台
   * 打开时仍然是「新建项目」页。
   */
  workspace?: string
}

/** Outcome of the `cocos create` scaffold step. */
export interface ScaffoldResult {
  ok: boolean
  /** Process exit code; `null` when the child could not be spawned. */
  exitCode: number | null
  /** Path to `package.json` that the CLI wrote, when it did. */
  packageJson?: string
  /** Failure reason lifted from the CLI output. */
  reason?: string
  /** Absolute `package.json` existed before the run. */
  existed: boolean
  durationMs: number
  /** Trimmed tail of stdout/stderr, for diagnostics. */
  output: string[]
}

/** Outcome of the initial-scene step. */
export interface SceneResult {
  ok: boolean
  assetName?: string
  assetUrl?: string
  assetUuid?: string
  /** Business status code from the Cocos envelope (200 = success). */
  code?: number
  reason?: string
  durationMs: number
}

/**
 * Outcome of the `scene-open` step.
 *
 * A scene on disk is not a scene the MCP server has *opened*, and every
 * node-level tool (`scene-create-node-by-type`, `scene-query-current`,
 * `scene-query-node`, `scene-save`) reads the open scene. Creating the file and
 * leaving it closed makes the documented pipeline
 * (create → scene_* → build → preview) fail on its second step with
 * `Failed to create node: the scene is not opened.`, so opening is part of
 * `cocos_create` rather than something the caller has to discover.
 */
export interface SceneOpenResult {
  ok: boolean
  /** Business status code from the Cocos envelope (200 = success). */
  code?: number
  reason?: string
  durationMs: number
}

/** What `cocos_create` hands back to the model. */
export interface CreateOutcome {
  ok: boolean
  message: string
  projectPath: string
  type: ProjectType
  /** False when the project already existed and nothing was written. */
  created: boolean
  sceneName: string
  sceneUrl?: string
  sceneUuid?: string
  /** Absolute path of the scene file, when it is on disk. */
  sceneFile?: string
  /**
   * True only when a scene exists on disk, which is what the builder needs for
   * its `startScene` default. Verified by stat, not assumed.
   */
  buildable: boolean
  /**
   * True only when the MCP server has that scene open, which is what the
   * node-level tools need. Always false when `skipScene` was set, because there
   * is no scene to open.
   */
  sceneOpened: boolean
  /** Why the scene is not open, when it is not. */
  sceneOpenReason?: string
  nodePath?: string
  cliPath?: string
  enginePath?: string
  durationMs: number
  warnings: string[]
  reason?: string
}
