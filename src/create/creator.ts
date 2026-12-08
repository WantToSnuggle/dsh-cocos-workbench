/**
 * `cocos_create` orchestration: scaffold → initial scene → open the scene.
 *
 * The steps exist because a project the CLI just created is **not buildable**:
 * `cocos create` writes `package.json` and `settings/` only, so the builder's
 * default `startScene` is `""` and `cocos build` fails with
 * `Build parameter startScene("") validation failed` (exit code 34). Creating one
 * scene through the MCP server is what turns the scaffold into something
 * `cocos_build` accepts.
 *
 * The scene is then **opened**, because `scene-create` writes the asset without
 * making it the current scene, and every node-level tool reads the open scene.
 * Leaving it closed made the documented second step fail with
 * `Failed to create node: the scene is not opened.`, which is not a state the
 * caller should have to discover and repair by hand.
 *
 * Order matters in four places:
 *
 * - The Env Resolver runs first, because both steps need the same Node 24 / CLI
 *   pair and a wrong Node fails much later with an opaque
 *   `NODE_MODULE_VERSION 137 vs 141`.
 * - The session default project is updated **right after the scaffold**, before
 *   the scene step, so a scene failure still leaves the model pointed at the
 *   project it just made.
 * - The scene budget is separate from the scaffold budget: `cocos create`
 *   measures ~2.6 s, while the first `scene-create` pays a cold MCP bootstrap
 *   (22-40 s) plus engine init.
 * - Opening happens **after** the file is confirmed on disk: opening a scene that
 *   does not exist would only replace a clear failure with a confusing one, and
 *   an open failure is a warning rather than a failed create.
 *
 * No daemon restart is required: MCP servers are per project and this project's
 * server is started lazily by the first call that needs it.
 *
 * @module dsh-cocos-workbench/create/creator
 */

import { isAbsolute, resolve } from 'node:path'

import { resolveLaunchFromEnvironment } from '../env/resolver.js'
import { getMcpService, hasMcpService } from '../mcp.js'
import { rememberSelection } from '../workbench/project-selection.js'
import { stopUnusedPreviews } from '../workbench/preview-lifecycle.js'
import {
  AGENTS_DOC_NAME,
  DESIGN_DIR,
  GITIGNORE_NAME,
  assetSkeletonDirs,
  ensureAgentsDoc,
  ensureAssetSkeleton,
  ensureGameDesignDir,
  ensureGitRepo,
  ensureGitignore,
  isCocosProject,
  packageJsonOf,
  runScaffold,
} from './scaffold.js'
import { openScene, runScene, sceneFileOf } from './scene.js'
import type { CreateOutcome, CreateRequest, ProjectType, SceneTemplate } from './types.js'

/** Scaffold budget: the CLI measures ~2.6 s here, so 120 s is generous. */
export const DEFAULT_CREATE_TIMEOUT_MS = 120_000

/**
 * Scene budget: the first `scene-create` pays a cold MCP server bootstrap
 * (22-40 s on this machine) plus engine init, so it needs its own budget.
 */
export const DEFAULT_SCENE_TIMEOUT_MS = 300_000

/** Default scene name; also what the CLI's own templates use. */
export const DEFAULT_SCENE_NAME = 'Main'

/** Coerce any caller spelling onto the two values the CLI actually honours. */
export function normaliseType(value: string | undefined): ProjectType {
  return value === '2d' ? '2d' : '3d'
}

/** Coerce the template; anything unknown falls back to the project type. */
export function normaliseTemplate(value: string | undefined, type: ProjectType): SceneTemplate {
  if (value === '2d' || value === '3d' || value === 'quality') return value
  return type
}

/** Reject scene names the asset manager cannot use as a file name. */
export function validateSceneName(name: string): string | undefined {
  if (name.trim() === '') return 'The scene name must not be empty.'
  if (name.endsWith('.scene')) return 'Pass the scene name without the ".scene" extension.'
  if (/[\\/:*?"<>|]/.test(name)) {
    return `The scene name "${name}" contains a character the asset database cannot use (\\ / : * ? " < > |).`
  }
  return undefined
}

/** Resolve the target directory to an absolute path. */
export function absoluteProjectPath(projectPath: string): string {
  return resolve(projectPath)
}

/**
 * Why a relative `projectPath` is refused, as the message the model reads.
 *
 * A relative path resolves against the DSH process directory, not the session
 * workspace: the model believes it created `<workspace>/Game` and then cannot
 * find it anywhere the tools look.
 */
const RELATIVE_PROJECT_REASON = 'projectPath must be an absolute path'

function relativeProjectRefusal(projectPath: string): string {
  return [
    `cocos_create needs an absolute projectPath; "${projectPath}" is relative.`,
    'A relative path would be created under the DSH process directory rather than the session workspace.',
    'Pass the full path, for example `<workspace>\\MyGame`.',
  ].join('\n')
}

/**
 * Build a project and make it the session default.
 *
 * Failure is reported, never thrown: a half-created project is a normal outcome
 * (the engine may be missing, the MCP server may be down) and the model needs the
 * structured reason plus whatever succeeded.
 */
export async function createProject(request: CreateRequest): Promise<CreateOutcome> {
  const startedAt = Date.now()
  const warnings: string[] = []
  const projectPath = resolve(request.projectPath)

  const base: CreateOutcome = {
    ok: false,
    message: '',
    projectPath,
    type: request.type,
    created: false,
    sceneName: request.sceneName,
    buildable: false,
    sceneOpened: false,
    durationMs: 0,
    warnings,
  }

  // 相对路径会落到 DSH 进程的 cwd 而不是会话工作区，模型却以为建在了工作区下
  if (!isAbsolute(request.projectPath)) {
    return { ...base, reason: RELATIVE_PROJECT_REASON, message: relativeProjectRefusal(request.projectPath) }
  }

  // ── Step 0: the toolchain ────────────────────────────────────────────────
  let nodePath: string
  let cliPath: string
  let enginePath: string | undefined
  try {
    const launch = await resolveLaunchFromEnvironment()
    nodePath = launch.nodePath
    cliPath = launch.cliPath
    enginePath = launch.snapshot.engine?.path ?? undefined
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    const failed: CreateOutcome = {
      ...base,
      reason,
      durationMs: Date.now() - startedAt,
    }
    return {
      ...failed,
      message: [
        `Cannot create a project: the Cocos toolchain could not be resolved.`,
        reason,
        '',
        'Run cocos_doctor to see which part is missing and how to install it.',
      ].join('\n'),
    }
  }
  base.nodePath = nodePath
  base.cliPath = cliPath
  if (enginePath !== undefined) base.enginePath = enginePath
  else warnings.push('No Engine SDK was resolved; `cocos create` fell back to the CLI default engine path.')

  // ── Step 1: the scaffold ─────────────────────────────────────────────────
  // An existing project is never overwritten, but it is not a dead end either:
  // the common failure this tool repairs is "the CLI already made this project
  // and `cocos build` then died on startScene", so the scene step still runs.
  const existedBefore = isCocosProject(projectPath)
  const scaffold = existedBefore
    ? {
        ok: true,
        exitCode: null,
        existed: true,
        durationMs: 0,
        output: [] as string[],
        packageJson: packageJsonOf(projectPath),
      }
    : await runScaffold({
        projectPath,
        type: request.type,
        nodePath,
        cliPath,
        ...(enginePath === undefined ? {} : { enginePath }),
        timeoutMs: request.timeoutMs,
        ...(request.signal === undefined ? {} : { signal: request.signal }),
      })

  if (existedBefore) {
    warnings.push(
      'The directory already held a Cocos project (package.json is present), so `cocos create` was skipped and '
      + 'only the scene step ran. Nothing was overwritten.',
    )
  }

  if (!scaffold.ok) {
    const reason = scaffold.reason ?? 'cocos create failed.'
    const failed: CreateOutcome = {
      ...base,
      created: false,
      reason,
      durationMs: Date.now() - startedAt,
    }
    return {
      ...failed,
      message: [
        `cocos_create failed while scaffolding ${projectPath}.`,
        reason,
        ...(scaffold.output.length > 0
          ? ['', 'CLI output:', ...scaffold.output.map((line) => `  ${line}`)]
          : []),
        '',
        'Nothing was made the session default project.',
      ].join('\n'),
    }
  }

  // The project exists from here on, so it becomes the session default even if
  // the scene step fails: the model can then fix the scene and keep going.
  //
  // 记到**发起它的那个工作区**名下。有工作区上下文时绝不写进程级默认值：那是全进程
  // 一份的，写进去别的会话的工作台就会显示这个刚建的项目，而用户要的恰恰是
  // 「B 工作区打开时看到新建项目页」。
  //
  // 拿不到工作区（直接调用 `createProject` 的脚本、旧壳）时退回旧语义，否则那些
  // 调用方建完项目还得再传一次路径。
  if (request.workspace !== undefined) {
    rememberSelection(request.workspace, projectPath)
  } else if (hasMcpService()) {
    getMcpService().setDefaultProjectPath(projectPath)
  }
  // 会话默认项目换了，工作台跟着换：上一个项目的预览收掉。
  //
  // 但**只**收掉「没有任何工作区记着」的那些，与 `routes-project.ts` 的切项目规则一致。
  // 早先这里调的是 `stopExcept(projectPath)`，那是进程级的「除它以外全关」：A 工作区
  // 建一个项目，就把 B 工作区正在看的预览一起关了——正是这次改造要消灭的串扰。
  await stopUnusedPreviews()

  const scaffolded: CreateOutcome = { ...base, created: !existedBefore }

  // ── Step 1b: the `assets/` skeleton ──────────────────────────────────────
  // 只给刚建的项目补骨架，且必须在场景步骤之前：已存在的项目布局是别人的，不碰；
  // 而场景步骤一启动资源库，就会给这些空目录补上 `.meta`。
  if (!existedBefore) {
    const missing = ensureAssetSkeleton(projectPath, request.type)
    if (missing.length > 0) {
      warnings.push(
        `Could not create these assets/ folders: ${missing.join(', ')}. The project is still buildable; `
        + 'create them when you add assets.',
      )
    }
    // 设计文档目录与 assets/ 平级，同样只给新项目建：已有项目里那是用户的目录，
    // 缺了就由文档页给一个按钮，不在这里替他决定。只建目录、不写文档——第一份
    // 文档的内容取决于访谈结果，脚手架猜不出来，写一份空骨架只会让人先删掉它。
    const missingDesign = ensureGameDesignDir(projectPath)
    if (missingDesign.length > 0) {
      warnings.push(
        `Could not create these design folders: ${missingDesign.join(', ')}. The document tab can create them later.`,
      )
    }
    // 项目约定文档：给没有本插件的助手（Cursor、Copilot 之类）读的编码约束，
    // 也是 DSH 自己每轮注入的项目规则来源。同样只写一次，已有内容不覆盖。
    const missingAgents = ensureAgentsDoc(projectPath)
    if (missingAgents.length > 0) {
      warnings.push(
        `Could not create ${missingAgents.join(', ')}. It holds the project conventions other coding `
        + 'assistants need; the project is unaffected but they will not see the rules.',
      )
    }
    // .gitignore 要在 git init 之前落盘，否则第一次 add 会把 library/ 之类的
    // 生成目录一起收进去，之后再 ignore 也只是「已跟踪但被忽略」，白占仓库体积。
    const missingIgnore = ensureGitignore(projectPath)
    if (missingIgnore.length > 0) {
      warnings.push(`Could not create ${missingIgnore.join(', ')}. Generated folders are not ignored yet.`)
    }
    const gitError = await ensureGitRepo(projectPath)
    if (gitError !== undefined) warnings.push(`${gitError}. Run git init yourself to version the project.`)
  }

  // ── Step 2: the initial scene ────────────────────────────────────────────
  if (request.skipScene) {
    warnings.push(
      'skipScene was set, so no scene was created and none was opened: there is nothing to open. The project is '
      + 'NOT buildable until a scene exists — cocos build fails with `Build parameter startScene("") validation '
      + 'failed` (exit code 34) — and the node-level tools have no scene to address either.',
    )
    const skipped: CreateOutcome = {
      ...scaffolded,
      ok: false,
      buildable: false,
      sceneOpened: false,
      durationMs: Date.now() - startedAt,
    }
    return { ...skipped, message: renderMessage(skipped) }
  }

  const scene = await runScene({
    projectPath,
    sceneName: request.sceneName,
    templateType: request.templateType,
    timeoutMs: request.sceneTimeoutMs,
    ...(request.signal === undefined ? {} : { signal: request.signal }),
  })

  if (!scene.ok) {
    const reason = scene.reason ?? 'scene-create failed.'
    const failed: CreateOutcome = {
      ...scaffolded,
      ok: false,
      buildable: false,
      reason,
      durationMs: Date.now() - startedAt,
    }
    return { ...failed, message: renderMessage(failed) }
  }

  if (scene.reason !== undefined) warnings.push(scene.reason)

  const sceneUrl = scene.assetUrl ?? `db://assets/${request.sceneName}.scene`

  // ── Step 3: open the scene ───────────────────────────────────────────────
  // Creating the asset is not the same as opening it: `scene-create-node-by-type`,
  // `scene-query-current` and `scene-save` all read the *open* scene, so without
  // this the documented create → scene_* → build pipeline fails on its second
  // step with `Failed to create node: the scene is not opened.` A failure here is
  // a warning, never a failed create: the project is still buildable, and the
  // model can open the scene itself with one cocos_mcp_call.
  const opened = await openScene({
    projectPath,
    dbURLOrUUID: sceneUrl,
    timeoutMs: request.sceneTimeoutMs,
    ...(request.signal === undefined ? {} : { signal: request.signal }),
  })

  const done: CreateOutcome = {
    ...scaffolded,
    ok: true,
    buildable: true,
    sceneOpened: opened.ok,
    ...(opened.ok ? {} : { sceneOpenReason: opened.reason ?? 'scene-open was rejected' }),
    sceneUrl,
    sceneFile: sceneFileOf(projectPath, request.sceneName),
    durationMs: Date.now() - startedAt,
    ...(scene.assetUuid === undefined ? {} : { sceneUuid: scene.assetUuid }),
  }
  if (!opened.ok) {
    warnings.push(
      `The scene was created but could not be opened (${done.sceneOpenReason}). Node-level tools `
      + `(cocos_scene_node, cocos_scene_query with target "current") will fail until it is opened: `
      + `cocos_mcp_call { name: "scene-open", arguments: { options: { dbURLOrUUID: "${sceneUrl}" } } }.`,
    )
  }
  return { ...done, message: renderMessage(done) }
}

/** Render the human-readable summary the tool returns as `text`. */
function renderMessage(outcome: CreateOutcome): string {
  const lines: string[] = []
  if (outcome.ok) {
    lines.push(
      outcome.created
        ? `Created a buildable Cocos project at ${outcome.projectPath}.`
        : `Added a buildable scene to the existing Cocos project at ${outcome.projectPath}.`,
    )
  } else {
    lines.push(`Created the project skeleton at ${outcome.projectPath}, but it is NOT buildable yet.`)
    if (outcome.reason !== undefined) lines.push(`reason: ${outcome.reason}`)
  }

  lines.push(`project: ${outcome.projectPath} (${outcome.type})`)
  if (outcome.sceneUrl !== undefined) {
    lines.push(
      `scene: ${outcome.sceneUrl}${outcome.sceneUuid === undefined ? '' : ` (uuid ${outcome.sceneUuid})`}`,
    )
  }
  if (outcome.sceneFile !== undefined) lines.push(`scene file: ${outcome.sceneFile}`)
  // 约定每次都写：新建的项目骨架已经在盘上，已有项目则照着它补目录。
  lines.push(
    `assets layout: ${assetSkeletonDirs(outcome.type).join(', ')} under assets/. Put each new asset in the `
    + 'folder for its kind (scripts = code, textures = images, resources = assets code loads by path at '
    + 'runtime) and create the folder if it is missing.',
  )
  // 设计文档是给「文档」标签页读的，和 assets/ 分开写一行：两者的读者不同，
  // 混在 assets layout 里会让人以为 .md 也该放进资源库。
  lines.push(
    `design docs: ${DESIGN_DIR}/ in the project root (next to assets/, not inside it), created empty. `
    + 'The first document is written from the document tab (or the game-design skill); the tab lists every .md in that folder.',
  )
  // 这三行只在新建项目时出现（已有项目的这些文件是用户自己的，不碰）。
  if (outcome.created) {
    lines.push(
      `conventions: ${AGENTS_DOC_NAME} in the project root. It is read by DSH every turn and by other coding `
      + 'assistants that follow the AGENTS.md convention. Keep it current when the project\'s rules change.',
    )
    lines.push(
      `${GITIGNORE_NAME} excludes library/, temp/, local/, build/ and profiles/ — all regenerated from assets/. `
      + 'assets/ and settings/ stay tracked; a project without them is empty on another machine.',
    )
  }
  lines.push(`buildable: ${outcome.buildable ? 'yes' : 'no'}`)
  lines.push(
    outcome.sceneOpened
      ? 'scene opened: yes — cocos_scene_node and cocos_scene_query (target "current") can address it now'
      : `scene opened: no${outcome.sceneOpenReason === undefined ? '' : ` (${outcome.sceneOpenReason})`}`,
  )
  if (outcome.cliPath !== undefined) lines.push(`cli: ${outcome.cliPath}`)
  if (outcome.enginePath !== undefined) lines.push(`engine: ${outcome.enginePath}`)
  for (const warning of outcome.warnings) lines.push(`warning: ${warning}`)

  lines.push('')
  if (outcome.ok) {
    lines.push(
      'This project is now the session default, so cocos_scene_* and cocos_build target it without a `project` '
      + 'argument. Next: cocos_build (platform "web-mobile" by default) to produce build/web-mobile/index.html.',
    )
    if (outcome.sceneOpened) {
      lines.push(
        'The scene is open, so node edits can start right away: cocos_scene_node { action: "create", '
        + `nodeType: "Label", name: "HelloLabel", path: "${outcome.type === '2d' ? 'Canvas' : '/'}" }.`,
      )
    } else {
      lines.push(
        'The scene exists but is NOT open, so node-level tools will answer "the scene is not opened" until it is. '
        + `Open it with: cocos_mcp_call { name: "scene-open", arguments: { options: { dbURLOrUUID: `
        + `"${outcome.sceneUrl ?? `db://assets/${outcome.sceneName}.scene`}" } } }.`,
      )
    }
    return lines.join('\n')
  }

  lines.push('Next steps:')
  if (outcome.sceneUrl === undefined) {
    lines.push(
      `- the scene is still missing. Retry the scene step with: cocos_scene_create { baseName: "${outcome.sceneName}", `
      + `templateType: "${outcome.type}" }`,
    )
    lines.push(
      '- if the MCP server is what failed, boot it first with: cocos_mcp_status { action: "start" } — the daemon is '
      + 'what runs scene-create, and it starts on demand, so nothing needs restarting once it is healthy.',
    )
    lines.push(
      '- if the daemon itself cannot start, run cocos_doctor: it checks the Node ABI, the CLI, the engine SDK and '
      + 'the static/tools toolchain, and prints the exact command to fix what is missing.',
    )
  } else {
    lines.push(`- the scene was reported but its file is missing: check ${sceneFileHint(outcome)}`)
  }
  return lines.join('\n')
}

/** The scene file a project should have, for diagnostics. */
function sceneFileHint(outcome: CreateOutcome): string {
  return outcome.sceneFile ?? sceneFileOf(outcome.projectPath, outcome.sceneName)
}
